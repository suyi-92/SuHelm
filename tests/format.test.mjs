import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  acquireFileLock, compareSemver, DEFAULT_USER_CONFIG, paginateText, readCodexConfigNonSensitive,
  readJsonStrictForUpdate, truncateMarkdownSafe,
} from '../scripts/format-utils.mjs';
import { fixture, json, read, write } from './helpers.mjs';

test('mode defaults inherit globals and match the example', () => {
  assert.deepEqual(json(new URL('../config.example.json', import.meta.url)), DEFAULT_USER_CONFIG);
  for (const [name, mode] of Object.entries(DEFAULT_USER_CONFIG.modeDefaults)) {
    assert.deepEqual(mode, { model: null, effort: null, sandbox: name === 'dev' ? null : 'read-only' });
  }
});

test('TOML ignores fake keys and sections inside both multiline quote styles', (t) => {
  const { codex } = fixture(t);
  const old = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codex;
  t.after(() => {
    if (old === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = old;
  });
  const file = path.join(codex, 'config.toml');
  write(file, [
    'model = "test#large"#inline', 'other = """text', 'model="invalid"', '[ignored]', '"""#end',
    "another='''", 'model="bad"', "'''", "sandbox_mode='read-only'#comment",
    'model_reasoning_effort="high"#test', 'approval_policy = "never"', '[agents]#section',
    'max_concurrent_threads_per_session=6#value', 'model="no"', 'other="unknown"',
  ].join('\n'));
  assert.deepEqual(readCodexConfigNonSensitive(), {
    path: file, exists: true, model: 'test#large', model_reasoning_effort: 'high', sandbox_mode: 'read-only',
    approval_policy: 'never', max_concurrent_threads_per_session: 6,
  });
});

test('strict reads retry transient errors and only default on ENOENT', (t) => {
  const { sessions } = fixture(t);
  assert.deepEqual(readJsonStrictForUpdate(sessions, {}), {});
  write(sessions, 'bad json');
  assert.throws(() => readJsonStrictForUpdate(sessions), SyntaxError);
  const original = fs.readFileSync;
  const codes = ['EBUSY', 'EPERM', 'EACCES'];
  const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === sessions && codes.length) throw Object.assign(new Error('busy'), { code: codes.shift() });
    return original(file, ...args);
  });
  write(sessions, { slot: 'kept' });
  assert.deepEqual(readJsonStrictForUpdate(sessions), { slot: 'kept' });
  assert.equal(codes.length, 0);
  mock.mock.mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
  assert.throws(() => readJsonStrictForUpdate(sessions), /denied/);
  mock.mock.restore();
  assert.deepEqual(json(sessions), { slot: 'kept' });
});

test('locks protect fresh partial writes, live owners and replacement tokens', (t) => {
  const file = path.join(fixture(t).home, 'test.lock');
  const acquire = () => acquireFileLock(file, { waitMs: 30, staleMs: 1 });
  write(file, '{');
  assert.throws(acquire, /Failed to acquire/);
  assert.equal(read(file), '{');
  fs.utimesSync(file, 1, 1);
  const held = acquire();
  fs.utimesSync(file, 1, 1);
  assert.throws(acquire, /pid=/);
  write(file, { pid: process.pid, token: 'another', createdMs: 1 });
  held.release();
  assert.equal(json(file).token, 'another');
  assert.throws(acquire, /pid=/);
  // Dead stale lock should be recovered even with waitMs: 0.
  write(file, { pid: 99999999, token: 'dead', createdMs: 1 });
  const recovered = acquireFileLock(file, { waitMs: 0 });
  recovered.release();
  assert.equal(fs.existsSync(file), false);
});

test('concurrent multi-process stale lock recovery preserves mutual exclusion', async (t) => {
  const { home } = fixture(t);
  const lockFile = path.join(home, 'race.lock');
  const activeFile = path.join(home, 'active.log');
  write(lockFile, { pid: 99999999, token: 'dead-owner', createdMs: 1 });
  const workerScript = path.join(home, 'lock-worker.mjs');
  const fmtUrl = new URL('../scripts/format-utils.mjs', import.meta.url).href;
  write(workerScript, `
    import fs from 'node:fs';
    import { acquireFileLock, sleepSync } from ${JSON.stringify(fmtUrl)};
    const [lockFile, activeFile, id] = process.argv.slice(2);
    const lock = acquireFileLock(lockFile, { waitMs: 8000, label: id });
    try {
      fs.appendFileSync(activeFile, 'ENTER:' + id + '\\n');
      sleepSync(60);
      fs.appendFileSync(activeFile, 'EXIT:' + id + '\\n');
    } finally {
      lock.release();
    }
  `);
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  await Promise.all([1, 2, 3, 4].map((i) =>
    promisify(execFile)(process.execPath, [workerScript, lockFile, activeFile, `w${i}`], {
      windowsHide: true, timeout: 15_000,
    }),
  ));
  const lines = read(activeFile).trim().split(/\r?\n/);
  assert.equal(lines.length, 8);
  for (let i = 0; i < lines.length; i += 2) {
    assert.ok(lines[i].startsWith('ENTER:'));
    assert.equal(lines[i + 1], lines[i].replace('ENTER:', 'EXIT:'));
  }
  assert.equal(fs.existsSync(lockFile), false);
});

test('existing recovery guard fails closed instead of recursively deleting it', (t) => {
  const { home } = fixture(t);
  const lockFile = path.join(home, 'guarded.lock');
  const guardFile = `${lockFile}.recover`;
  write(lockFile, { pid: 99999999, token: 'dead', createdMs: 1 });
  write(guardFile, { pid: 99999999, createdMs: 1 });
  assert.throws(() => acquireFileLock(lockFile, { waitMs: 80 }), /recovery guard/);
  assert.equal(fs.existsSync(guardFile), true);
  assert.equal(fs.existsSync(lockFile), true);
});

test('EPERM on stale lock removal backs off and obeys the deadline', (t) => {
  const file = path.join(fixture(t).home, 'stale.lock');
  write(file, '');
  fs.utimesSync(file, 1, 1);
  const original = fs.rmSync;
  let calls = 0;
  const mock = t.mock.method(fs, 'rmSync', (p, ...args) => {
    if (p !== file) return original(p, ...args);
    if (++calls > 5) throw new Error('busy loop');
    throw Object.assign(new Error('busy'), { code: 'EPERM' });
  });
  const start = Date.now();
  assert.throws(() => acquireFileLock(file, { waitMs: 110 }), /within 110ms/);
  assert.ok(calls >= 1 && calls <= 3);
  assert.ok(Date.now() - start < 1500);
  mock.mock.restore();
});

test('semver orders stable, prerelease identifiers and major versions', () => {
  assert.ok(compareSemver('codex-cli 0.177.0', '0.177.0-alpha.5') > 0);
  assert.ok(compareSemver('1.2.3-alpha.9', '1.2.3-alpha.10') < 0);
  assert.ok(compareSemver('1.2.4-alpha', '1.2.3') > 0);
  assert.equal(compareSemver('1.2.4+test', '1.2.4'), 0);
});

test('brief respects tiny limits and both pagination edges preserve surrogate pairs', () => {
  assert.equal(truncateMarkdownSafe('a'.repeat(100), 50).nextOffset, 50);
  const text = 'a😀b🎉末';
  assert.equal(truncateMarkdownSafe(text, 2).text, 'a');
  assert.equal(truncateMarkdownSafe(text, 0).text, '');
  const page = paginateText(text, 2, 4);
  assert.deepEqual(page, { content: '😀b', offset: 1, truncated: true, totalChars: 7, nextOffset: 4 });
  assert.equal(paginateText(text, page.nextOffset, 3).content, '🎉末');
  // Even with maxChars=1 on a surrogate pair, pagination must advance without infinite loop.
  const tiny = paginateText('😀x', 0, 1);
  assert.equal(tiny.content, '😀');
  assert.equal(tiny.nextOffset, 2);
  assert.equal(paginateText('😀x', tiny.nextOffset, 1).content, 'x');
});

test('brief balances the exact open fence and never retreats into a closed fence', () => {
  for (const fence of ['~~~~', '`````']) {
    const s = fence + 'js\nx\n~~~\n```\n' + '字'.repeat(50);
    const brief = truncateMarkdownSafe(s, 28);
    assert.ok(brief.text.endsWith('\n' + fence));
    assert.equal(brief.text, s.slice(0, brief.nextOffset) + '\n' + fence);
    assert.ok(brief.text.length <= 28);
    const complete = fence + '\n' + 'x'.repeat(40) + '\n\nz\n' + fence;
    const end = truncateMarkdownSafe(complete + '\nlong paragraph', complete.length + 4);
    assert.ok(end.text.startsWith(complete));
  }
});
