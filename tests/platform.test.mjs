import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  chooseCodexSource, discoverCodexBinaries, formatTakeoverCommand, parseWindowsNodeCmdShim, prepareLaunch,
  runHostVerifyCommand, selectCodexBinary, terminateProcessTree,
} from '../scripts/codex-platform.mjs';
import { isProcessAlive } from '../scripts/format-utils.mjs';
import { fixture, read, windows, write } from './helpers.mjs';

test('npm and pnpm shims pass quoted sandbox values directly to Node', (t) => {
  const { dir, bin } = fixture(t);
  const script = path.join(dir, 'node_modules', 'mock', 'cli.mjs');
  write(script, '');
  for (const shim of [
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\mock\\cli.mjs" %*',
    '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe" "%~dp0\\node_modules\\mock\\cli.mjs" %*\r\n) ELSE (\r\n node "%~dp0\\node_modules\\mock\\cli.mjs" %*\r\n)',
    'node "%~dp0node_modules/mock/cli.mjs" %*',
  ]) {
    assert.deepEqual(parseWindowsNodeCmdShim(dir, shim), { program: process.execPath, prefixArgs: [script] });
    if (windows) {
      write(bin, shim);
      const launch = prepareLaunch(bin, ['exec', '-c', 'sandbox_mode="read-only"']);
      assert.equal(launch.program, process.execPath);
      assert.deepEqual(launch.args, [script, 'exec', '-c', 'sandbox_mode="read-only"']);
    }
  }
  assert.equal(parseWindowsNodeCmdShim(dir, '@echo off'), null);
});

test('binary source must match, auto uses sorted candidates and failed probes are excluded', (t) => {
  const cli = { path: 'a', source: 'cli', sources: ['cli'] };
  const both = { path: 'b', source: 'cli', sources: ['cli', 'desktop'] };
  assert.equal(chooseCodexSource([cli], 'desktop').found, false);
  assert.equal(chooseCodexSource([{ sources: ['desktop'] }], 'cli').found, false);
  assert.equal(chooseCodexSource([cli, both], 'desktop').selected.source, 'desktop');
  assert.equal(chooseCodexSource([cli, both], 'auto').selected.path, 'a');
  const { bin } = fixture(t);
  const old = process.env.MOCK_OPTIONS;
  try {
    process.env.MOCK_OPTIONS = '{"badVersion":true}';
    const result = selectCodexBinary({ customBin: bin, customOnly: true });
    assert.equal(result.found, false);
    assert.equal(result.candidates.some((c) => c.path === bin), false);
  } finally {
    if (old === undefined) delete process.env.MOCK_OPTIONS;
    else process.env.MOCK_OPTIONS = old;
  }
});

test('host verification preserves Chinese stdout/stderr and cache environment', async (t) => {
  const { cwd } = fixture(t);
  const cmd = windows
    ? 'Write-Output "中文路径 $env:CARGO_TARGET_DIR"; [Console]::Error.WriteLine("错误详情")'
    : 'echo "中文路径 $CARGO_TARGET_DIR"; echo "错误详情" >&2';
  const result = await runHostVerifyCommand(cmd, cwd, 10_000, { CARGO_TARGET_DIR: '测试缓存' });
  assert.ok(result.passed, result.outputTail);
  assert.match(result.outputTail, /中文路径 测试缓存/);
  assert.match(result.outputTail, /错误详情/);
});

test('takeover command quotes path, executable and session as literals', () => {
  const cmd = formatTakeoverCommand("a'b", 'test$id', "a [x] $b'c");
  if (windows) assert.equal(cmd, "Set-Location -LiteralPath 'a [x] $b''c'; & 'a''b' resume 'test$id'");
  else assert.equal(cmd, "cd 'a [x] $b'\\''c' && 'a'\\''b' resume 'test$id'");
});

test('plain Windows .cmd batch wrapper works with quote-free -c config overrides', (t) => {
  if (!windows) return;
  const { dir, run } = fixture(t);
  const fakeCli = path.resolve(new URL('./fake-cli.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  // Plain forwarding .cmd that intentionally does NOT match npm/pnpm shim regex, forcing cmd.exe fallback.
  const wrapper = path.join(dir, 'custom-codex.cmd');
  write(wrapper, `@echo off\r\n"${process.execPath}" "${fakeCli}" %*\r\n`);
  assert.equal(parseWindowsNodeCmdShim(dir, read(wrapper)), null);
  const auditObj = { verdict: 'APPROVE', summary: 'ok', findings: [], checked_files: [], verification_gaps: [] };
  const result = run(['--codex-bin', wrapper, '--mode=audit', '--effort=high', '--ephemeral'], {
    fake: { text: JSON.stringify(auditObj) },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.structured, auditObj);
});

test('terminateProcessTree kills a real 3-level process tree (parent -> child -> grandchild)', async (t) => {
  const { dir } = fixture(t);
  const pidsFile = path.join(dir, 'tree-pids.json');
  const script = path.join(dir, 'spawn-tree.mjs');
  write(script, `
    import { spawn } from 'node:child_process';
    import fs from 'node:fs';
    const [mode, outFile] = process.argv.slice(2);
    if (mode === 'parent') {
      const child = spawn(process.execPath, [process.argv[1], 'child', outFile], { stdio: 'inherit', windowsHide: true });
      setInterval(() => {}, 1000);
    } else if (mode === 'child') {
      const grand = spawn(process.execPath, [process.argv[1], 'grand'], { stdio: 'inherit', windowsHide: true });
      fs.writeFileSync(outFile, JSON.stringify({ child: process.pid, grand: grand.pid }));
      setInterval(() => {}, 1000);
    } else {
      setInterval(() => {}, 1000);
    }
  `);
  const parent = spawn(process.execPath, [script, 'parent', pidsFile], {
    detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    try { terminateProcessTree(parent.pid, { force: true }); } catch {}
  });
  const deadline = Date.now() + 8000;
  while (!fs.existsSync(pidsFile) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(fs.existsSync(pidsFile), '3-level tree did not boot in time');
  const { child: childPid, grand: grandPid } = JSON.parse(read(pidsFile));
  assert.equal(isProcessAlive(parent.pid), true);
  assert.equal(isProcessAlive(childPid), true);
  assert.equal(isProcessAlive(grandPid), true);

  terminateProcessTree(parent.pid, { force: true });
  const waitDead = Date.now() + 5000;
  while ((isProcessAlive(parent.pid) || isProcessAlive(childPid) || isProcessAlive(grandPid)) && Date.now() < waitDead) {
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.equal(isProcessAlive(parent.pid), false, 'parent still alive');
  assert.equal(isProcessAlive(childPid), false, 'child still alive');
  assert.equal(isProcessAlive(grandPid), false, 'grandchild still alive');
});

test('runHostVerifyCommand settles with terminationUnconfirmed if child never closes after timeout', async (t) => {
  const { cwd } = fixture(t);
  const platformUrl = new URL('../scripts/codex-platform.mjs', import.meta.url).href;
  const suppressClose = 'data:text/javascript,' + encodeURIComponent(`
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const realSpawn = childProcess.spawn;
    childProcess.spawn = (bin, args, opts) => {
      const child = realSpawn(bin, args, opts);
      const emit = child.emit;
      child.emit = (ev, ...rest) => ev !== 'close' && emit.call(child, ev, ...rest);
      return child;
    };
    syncBuiltinESMExports();
  `);
  const cmd = windows ? 'Start-Sleep -Seconds 5' : 'sleep 5';
  const script = `
    import { runHostVerifyCommand } from ${JSON.stringify(platformUrl)};
    const res = await runHostVerifyCommand(${JSON.stringify(cmd)}, ${JSON.stringify(cwd)}, 100);
    console.log(JSON.stringify(res));
  `;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--import', suppressClose, '--input-type=module', '-e', script],
    { cwd, windowsHide: true, timeout: 10_000 },
  );
  const res = JSON.parse(stdout.trim());
  assert.equal(res.passed, false);
  assert.equal(res.timedOut, true);
  assert.equal(res.terminationUnconfirmed, true);
});

test('Desktop cache binary placed on PATH is classified as desktop rather than cli', (t) => {
  const { dir } = fixture(t);
  const fakeCli = path.resolve(new URL('./fake-cli.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  const desktopDir = windows
    ? path.join(dir, 'OpenAI', 'Codex', 'bin', 'abc12345')
    : path.join(dir, '.local', 'share', 'OpenAI', 'Codex', 'bin');
  const binPath = path.join(desktopDir, windows ? 'codex.cmd' : 'codex');
  write(binPath, windows ? `@echo off\r\n"${process.execPath}" "${fakeCli}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${fakeCli}" "$@"\n`);
  if (!windows) fs.chmodSync(binPath, 0o755);
  const oldPath = process.env.PATH;
  const oldLocal = process.env.LOCALAPPDATA;
  process.env.PATH = desktopDir;
  if (windows) process.env.LOCALAPPDATA = dir;
  t.after(() => {
    process.env.PATH = oldPath;
    if (oldLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = oldLocal;
  });
  const list = discoverCodexBinaries();
  const match = list.find((c) => path.resolve(c.path).toLowerCase() === path.resolve(binPath).toLowerCase());
  assert.ok(match, 'expected Desktop candidate on PATH to be discovered');
  assert.equal(match.source, 'desktop');
  assert.deepEqual(match.sources, ['desktop']);
  assert.ok(match.origins.includes('desktop_on_path'));
});
