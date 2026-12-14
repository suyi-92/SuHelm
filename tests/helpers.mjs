import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tests = fileURLToPath(new URL('.', import.meta.url));
export const runner = path.resolve(tests, '../scripts/suhelm.mjs');
export const legacyRunner = path.resolve(tests, '../scripts/codex-run.mjs');
export const watcher = path.resolve(tests, '../scripts/watch.mjs');
export const windows = process.platform === 'win32';
export const read = (p) => fs.readFileSync(p, 'utf8');
export const json = (p) => JSON.parse(read(p));
export function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
}

export function fixture(t) {
  const dir = fs.mkdtempSync(path.join(tests, '.fixture-'));
  const cwd = path.join(dir, 'workspace');
  const home = path.join(dir, 'runs');
  const codex = path.join(dir, 'codex');
  for (const sub of [cwd, home, codex]) fs.mkdirSync(sub);
  const gitEnv = {
    GIT_CEILING_DIRECTORIES: dir,
    GIT_CONFIG_GLOBAL: path.join(dir, 'empty.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const original = {};
  for (const [key, value] of Object.entries(gitEnv)) {
    original[key] = process.env[key];
    process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    assert.equal(path.dirname(dir), path.resolve(tests));
    assert.match(path.basename(dir), /^\.fixture-[\w-]+$/);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const env = {
    ...process.env, HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, TMP: dir, TEMP: dir, TMPDIR: dir,
    CODEX_ORCH_HOME: home, CODEX_HOME: codex,
  };
  for (const k of Object.keys(env)) {
    if (/^(?:CODEX_ORCH_|SUHELM_)/i.test(k) && k !== 'CODEX_ORCH_HOME') delete env[k];
  }
  const bin = path.join(dir, windows ? 'mock.cmd' : 'mock.mjs');
  const script = windows ? path.join(dir, 'node_modules', 'mock', 'cli.mjs') : bin;
  write(script, read(path.join(tests, 'fake-cli.mjs')));
  if (windows) write(bin, '@ECHO OFF\r\n"%_prog%" "%dp0%\\node_modules\\mock\\cli.mjs" %*\r\n');
  else fs.chmodSync(bin, 0o755);
  env.CODEX_ORCH_CODEX_BIN = bin;
  env.CODEX_ORCH_BACKEND = 'exec';
  const sessions = path.join(home, 'sessions.json');
  const config = path.join(home, 'config.json');
  const git = (args, input) => execFileSync('git', args, {
    cwd, env, input, encoding: 'utf8', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
  const init = () => git(['init', '-q', '-b', 'main']);
  const seed = (files) => {
    for (const [file, content] of Object.entries(files)) write(path.join(cwd, file), content);
    git(['add', '--', ...Object.keys(files)]);
    const tree = git(['write-tree']);
    const who = 'Fixture <fixture@example.invalid> 1700000000 +0000';
    const body = `tree ${tree}\nauthor ${who}\ncommitter ${who}\n\nfixture\n`;
    const sha = git(['hash-object', '-t', 'commit', '-w', '--stdin'], body);
    git(['update-ref', 'HEAD', sha]);
    return sha;
  };
  const invoke = (args, { code = 0, fake = {}, extra = {}, preload } = {}) => {
    const result = spawnSync(process.execPath, [...(preload ? ['--import', preload] : []), runner, ...args], {
      cwd, env: { ...env, MOCK_OPTIONS: JSON.stringify(fake), ...extra },
      timeout: 20_000, windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
    });
    assert.ifError(result.error);
    assert.equal(result.status, code, (result.stdout + result.stderr).slice(0, 2000));
    return JSON.parse(result.stdout);
  };
  const run = (args = [], options) => invoke(['run', '--prompt', 'test', '--cwd', cwd, ...args], options);
  const binding = () => Object.values(json(sessions))[0];
  return { dir, cwd, home, codex, env, bin, sessions, config, git, init, seed, invoke, run, binding };
}
