import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  auditTurnChanges, captureWorkspaceSnapshot, collectTurnPatch, createIsolatedWorktree,
  findUnexpectedChangedFiles, parsePorcelainZ, removeIsolatedWorktree, resolveReviewScope, runGitDiffStream,
} from '../scripts/git-audit.mjs';
import { fixture, read, windows, write } from './helpers.mjs';

function repo(t) {
  const f = fixture(t);
  f.init();
  f.seed({ 'src/main.txt': 'before\n', '.gitignore': 'out/\n' });
  const snapshot = (options) => captureWorkspaceSnapshot(f.cwd, options);
  const audit = async (before, options) => auditTurnChanges({
    before, after: await snapshot({ readOnly: before.readOnly, captureBaseline: false }), cwd: f.cwd, ...options,
  });
  return { ...f, snapshot, audit };
}

test('unmanaged worktrees survive --force, dirty managed worktrees survive --force=false', async (t) => {
  const { git, dir, cwd, invoke } = repo(t);
  const other = path.join(dir, 'manual', '.worktree', 'codex-manual-123abc');
  git(['worktree', 'add', '-q', '-b', 'codex/manual', other]);
  write(path.join(other, 'keep'), 'yes');
  assert.match(invoke(['worktree', 'remove', other, '--force'], { code: 1 }).error, /unmanaged/);
  assert.equal(read(path.join(other, 'keep')), 'yes');
  const wt = await createIsolatedWorktree(cwd, 'scope');
  write(path.join(wt.worktreeDir, 'dirty'), 'yes');
  assert.equal(invoke(['worktree', 'remove', wt.worktreeDir, '--force=false'], { code: 1 }).ok, false);
  assert.equal(invoke(['worktree', 'remove', wt.worktreeDir, '--force=no'], { code: 1 }).ok, false);
  assert.ok(fs.existsSync(path.join(wt.worktreeDir, 'dirty')));
  if (!windows) {
    await assert.rejects(removeIsolatedWorktree(cwd, wt.worktreeDir.toUpperCase(), { force: true }), /unmanaged/);
  }
  assert.equal(invoke(['worktree', 'remove', wt.worktreeDir, '--force=true']).ok, true);
  assert.equal(git(['branch', '--list', wt.branch]), '');
});

test('worktree maps original paths, rejects missing HEAD subdir and protects unrelated branches', async (t) => {
  const { git, cwd } = repo(t);
  const missing = path.join(cwd, 'only-local');
  write(path.join(missing, 'new'), 'x');
  await assert.rejects(createIsolatedWorktree(missing), /missing from HEAD/);
  const src = path.join(cwd, 'src');
  const wt = await createIsolatedWorktree(src);
  assert.equal(wt.dirtyBaseWarning, true);
  assert.equal(path.basename(wt.worktreeCwd), 'src');
  assert.deepEqual(findUnexpectedChangedFiles(['src/a', 'other'], [src], wt.worktreeCwd, wt.worktreeDir), ['other']);
  git(['-C', wt.worktreeDir, 'switch', '-c', 'manual']);
  await removeIsolatedWorktree(cwd, wt.worktreeDir, { force: true });
  assert.match(git(['branch', '--list', 'manual']), /manual/);
});

test('relative allowed paths resolve from cwd and invalid boundaries fail closed', (t) => {
  const { cwd } = fixture(t);
  const sub = path.join(cwd, 'src');
  const files = ['shared/ok', 'src/shared/no', 'docs/note'];
  assert.deepEqual(findUnexpectedChangedFiles(files, ['../shared'], sub, cwd), ['docs/note', 'src/shared/no']);
  assert.throws(() => findUnexpectedChangedFiles([], ['../..', ''], sub, cwd), /--allowed-path/);
});

test('non-Git event-only audit retains successful events and checks scope', async (t) => {
  const { cwd } = fixture(t);
  const snapshot = await captureWorkspaceSnapshot(cwd);
  const paths = ['src/a', path.join(cwd, 'other')];
  const result = await auditTurnChanges({
    before: snapshot, after: snapshot, cwd, allowedPaths: ['src'], touchedPathsFromEvents: paths,
  });
  assert.equal(result.coverage, 'non_git_event_only');
  assert.equal(result.status, 'unsupported');
  assert.deepEqual(result.touched_files_from_events, paths);
  assert.deepEqual(result.unexpected_changed_files, ['other']);
});

test('read-only snapshots skip stash on a dirty tree and detect status changes', async (t) => {
  const { dir, cwd, snapshot, audit } = repo(t);
  const trace = path.join(dir, 'git.trace');
  const old = process.env.GIT_TRACE;
  process.env.GIT_TRACE = trace;
  t.after(() => {
    if (old === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = old;
  });
  write(path.join(cwd, 'src/main.txt'), 'dirty');
  const before = await snapshot({ readOnly: true });
  assert.equal(before.baseline, null);
  assert.deepEqual((await audit(before)).turn_changed_files, []);
  write(path.join(cwd, 'src/main.txt'), 'other content');
  assert.deepEqual((await audit(before)).turn_changed_files, ['src/main.txt']);
  assert.match(read(trace), /--untracked-files=normal/);
  assert.doesNotMatch(read(trace), /stash create/);
});

test('dev detects staging a dirty file without a worktree change', async (t) => {
  const { cwd, snapshot, git, audit } = repo(t);
  write(path.join(cwd, 'src/main.txt'), 'changed\n');
  const before = await snapshot();
  assert.ifError(before.error);
  git(['add', 'src/main.txt']);
  const result = await audit(before);
  assert.equal(result.status, 'clean', result.error);
  assert.deepEqual(result.turn_changed_files, ['src/main.txt']);
  assert.deepEqual(result.staged_changed_files, ['src/main.txt']);
  assert.doesNotMatch(result.turn_patch, /new file mode/);
});

test('MM -> MM index content change is caught in both dev and read-only modes', async (t) => {
  const { cwd, snapshot, git, audit } = repo(t);
  // HEAD = 'before\n', index = 'staged-v1\n', worktree = 'wt-v1\n' => status is MM
  write(path.join(cwd, 'src/main.txt'), 'staged-v1\n');
  git(['add', 'src/main.txt']);
  write(path.join(cwd, 'src/main.txt'), 'wt-v1\n');

  const beforeDev = await snapshot();
  const beforeRo = await snapshot({ readOnly: true });
  // Change index to 'staged-v2\n' while keeping worktree at 'wt-v1\n' => status remains MM!
  write(path.join(cwd, 'src/main.txt'), 'staged-v2\n');
  git(['add', 'src/main.txt']);
  write(path.join(cwd, 'src/main.txt'), 'wt-v1\n');

  const devAudit = await audit(beforeDev, { allowedPaths: ['docs'] });
  assert.equal(devAudit.status, 'clean', devAudit.error);
  assert.deepEqual(devAudit.staged_changed_files, ['src/main.txt']);
  assert.deepEqual(devAudit.turn_changed_files, ['src/main.txt']);
  assert.deepEqual(devAudit.unexpected_changed_files, ['src/main.txt']);

  const roAudit = await audit(beforeRo, { allowedPaths: ['docs'] });
  assert.equal(roAudit.status, 'clean', roAudit.error);
  assert.deepEqual(roAudit.staged_changed_files, ['src/main.txt']);
  assert.deepEqual(roAudit.turn_changed_files, ['src/main.txt']);
  assert.deepEqual(roAudit.unexpected_changed_files, ['src/main.txt']);
});

test('createIsolatedWorktree rolls back directory and branch on post-checkout hook failure without pruning unrelated worktrees', async (t) => {
  const { cwd, dir, git } = repo(t);
  // Register an unrelated worktree and simulate it being offline/missing — rollback must NOT globally prune it.
  const offlineWt = path.join(dir, 'offline-wt');
  git(['worktree', 'add', '-q', '-b', 'offline-branch', offlineWt]);
  fs.rmSync(offlineWt, { recursive: true, force: true });

  const hookPath = path.join(cwd, '.git', 'hooks', 'post-checkout');
  write(hookPath, '#!/bin/sh\nexit 1\n');
  if (!windows) fs.chmodSync(hookPath, 0o755);
  await assert.rejects(createIsolatedWorktree(cwd, 'hookfail'), /Failed to create worktree/);
  const wtRoot = path.join(cwd, '.worktree');
  const leftoverDirs = fs.existsSync(wtRoot) ? fs.readdirSync(wtRoot) : [];
  assert.deepEqual(leftoverDirs, []);
  assert.equal(git(['branch', '--list', 'codex/hookfail-*']), '');
  assert.match(git(['worktree', 'list']), /offline-wt/);
});

test('createIsolatedWorktree avoids path collisions and never deletes pre-existing directories', async (t) => {
  const { cwd } = repo(t);
  const occupied = path.join(cwd, '.worktree', 'codex-col-aabbcc');
  write(path.join(occupied, 'precious.txt'), 'keep-me');
  let calls = 0;
  const origRandom = crypto.randomBytes;
  const mock = t.mock.method(crypto, 'randomBytes', (n) => {
    if (n === 3 && ++calls <= 2) return Buffer.from('aabbcc', 'hex');
    return origRandom(n);
  });
  const wt = await createIsolatedWorktree(cwd, 'col');
  mock.mock.restore();
  assert.notEqual(wt.worktreeDir, occupied);
  assert.equal(read(path.join(occupied, 'precious.txt')), 'keep-me');
  await removeIsolatedWorktree(cwd, wt.worktreeDir, { force: true });
});

test('first HEAD ignores pre-existing files, detects new files and catches remaining staged changes', async (t) => {
  const { cwd, init, seed, git } = fixture(t);
  init();
  write(path.join(cwd, 'existing'), 'same');
  write(path.join(cwd, 'staged'), 'v1\n');
  git(['add', 'staged']);
  write(path.join(cwd, 'staged'), 'v2\n'); // AM status before turn
  const before = await captureWorkspaceSnapshot(cwd);
  git(['add', 'existing']);
  seed({ first: 'new' }); // commits staged=v1, existing, first
  git(['add', 'staged']); // stages v2 relative to new HEAD without changing worktree
  const after = await captureWorkspaceSnapshot(cwd);
  const audit = await auditTurnChanges({ before, after, cwd, allowedPaths: ['first'] });
  assert.equal(audit.status, 'clean', audit.error);
  assert.deepEqual(audit.staged_changed_files, ['staged']);
  assert.deepEqual(audit.turn_changed_files, ['first', 'staged']);
  assert.deepEqual(audit.unexpected_changed_files, ['staged']);
});

test('post-write snapshot skips ls-files --stage when captureStage is false', async (t) => {
  const { cwd, snapshot } = repo(t);
  const snap = await snapshot({ readOnly: false, captureBaseline: false, captureStage: false });
  assert.equal(snap.indexStageHash, null);
  assert.equal(snap.indexStageMap, null);
});

test('removed untracked files and ignored edits outside scope are reported', async (t) => {
  const { cwd, snapshot, audit } = repo(t);
  const file = path.join(cwd, 'note');
  write(file, 'existing');
  const before = await snapshot();
  fs.unlinkSync(file);
  write(path.join(cwd, 'out/file'), 'ignored');
  const result = await audit(before, { allowedPaths: ['src'], touchedPathsFromEvents: ['out/file', 'src/main.txt'] });
  assert.equal(result.status, 'clean', result.error);
  assert.deepEqual(result.removed_untracked_files, ['note']);
  assert.deepEqual(result.edited_ignored_files, ['out/file']);
  assert.deepEqual(result.unexpected_changed_files, ['note', 'out/file']);
  assert.match(result.turn_patch, /removed pre-existing/);
});

test('junction/symlink parents resolve when the edited child is gone', async (t) => {
  const { cwd, dir, snapshot, audit } = repo(t);
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(cwd, 'link'), windows ? 'junction' : 'dir');
  const before = await snapshot();
  const result = await audit(before, { touchedPathsFromEvents: ['link/no/child', 'src/main.txt'] });
  assert.equal(result.status, 'clean', result.error);
  assert.deepEqual(result.outside_repo_edits, [path.join(fs.realpathSync.native(outside), 'no/child')]);
});

test('nested Git directories are marked without reading their contents', async (t) => {
  const { cwd, git, snapshot, audit } = repo(t);
  const before = await snapshot();
  git(['init', '-q', 'inner']);
  write(path.join(cwd, 'inner', 'file'), 'nested');
  const result = await audit(before);
  assert.deepEqual(result.directory_boundaries, ['inner/']);
  assert.doesNotMatch(result.turn_patch, /nested/);
});

test('review scope rejects bad refs and includes both rename endpoints', async (t) => {
  const { cwd, git } = repo(t);
  assert.deepEqual(parsePorcelainZ('R  new\0old\0').all, ['new', 'old']);
  git(['mv', 'src/main.txt', 'moved']);
  assert.deepEqual((await resolveReviewScope(cwd, 'HEAD')).files, ['moved', 'src/main.txt']);
  await assert.rejects(resolveReviewScope(cwd, 'missing-ref'), /--base-ref/);
  await assert.rejects(resolveReviewScope(cwd, ''), /--base-ref/);
});

test('snapshot, diff, ls-tree and check-ignore errors never report a clean audit', async (t) => {
  const { cwd, snapshot, audit } = repo(t);
  const before = await snapshot();
  const failed = await audit({ ...before, error: 'snapshot failure' });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'snapshot failure');
  write(path.join(cwd, 'src/main.txt'), 'data');
  const result = await audit({ ...before, baseline: 'missing-ref' });
  assert.equal(result.status, 'incomplete');
  assert.match(result.error, /git diff/);
  assert.match(result.error, /ls-tree/);
  assert.doesNotMatch(result.turn_patch, /new file mode/);
  await assert.rejects(collectTurnPatch(cwd, 'bad-ref', ['src/main.txt']), /ls-tree/);
  const badIgnore = await audit(before, { touchedPathsFromEvents: [':(invalid)bad'] });
  assert.equal(badIgnore.status, 'incomplete');
  assert.match(badIgnore.error, /check-ignore/);
});

test('patch skips sensitive names and oversized files before opening them', async (t) => {
  const { cwd } = fixture(t);
  const names = [
    '.env', '.env.local', '.npmrc', '.netrc', '_netrc', 'auth.json',
    'id_rsa', 'id_ed25519.pub', 'private.PEM', 'tls.key', 'cert.p12', 'app.secret.json', 'credentials-test', 'big',
  ];
  for (const file of names) write(path.join(cwd, file), 'fixture-placeholder');
  fs.truncateSync(path.join(cwd, 'big'), 3 * 1024 * 1024);
  const open = fs.openSync;
  const mock = t.mock.method(fs, 'openSync', (file, ...args) => {
    assert.ok(!names.includes(path.basename(file)), `unexpected open: ${file}`);
    return open(file, ...args);
  });
  const patch = await collectTurnPatch(cwd, null, names);
  mock.mock.restore();
  assert.match(patch, /metadata-only: 3145728 bytes/);
  assert.doesNotMatch(patch, /fixture-placeholder|credentials|\.env|\.npmrc|\.netrc|id_rsa|id_ed25519|\.p12|\.secret|\.PEM|\.key|auth\.json/);
});

test('patch retains mode, CRLF, missing newline, link target and UTF-8 boundaries', async (t) => {
  const { cwd } = fixture(t);
  const file = path.join(cwd, 'new');
  write(file, '第一\r\n第二');
  if (!windows) fs.chmodSync(file, 0o755);
  const patch = await collectTurnPatch(cwd, null, ['new']);
  assert.match(patch, windows ? /100644/ : /100755/);
  assert.match(patch, /\+第一\r\n\+第二\n\\ No newline at end of file/);
  const target = path.join(cwd, 'target');
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(cwd, 'link'), windows ? 'junction' : 'dir');
  const link = await collectTurnPatch(cwd, null, ['link']);
  assert.match(link, /120000/);
  assert.ok(link.includes(fs.readlinkSync(path.join(cwd, 'link'))));
  write(file, '中文'.repeat(20));
  const bounded = await collectTurnPatch(cwd, null, ['new'], {}, 167);
  assert.ok(Buffer.byteLength(bounded) <= 167);
  assert.match(bounded, /truncated/);
  assert.doesNotMatch(bounded, /\uFFFD/);
});

test('Git stream drains heavy stderr and distinguishes size truncation from timeout', async (t) => {
  const { cwd } = repo(t);
  const stderr = await runGitDiffStream(cwd, ['-c', `alias.noisy=!node -e 'process.stderr.write("x".repeat(300000))'`, 'noisy'], 100);
  assert.ok(stderr.ok, stderr.error);
  write(path.join(cwd, 'src/main.txt'), '字'.repeat(10000));
  const limited = await runGitDiffStream(cwd, ['diff'], 64);
  assert.ok(limited.truncated && !limited.timedOut && limited.ok);
  const timed = await runGitDiffStream(cwd, ['-c', `alias.waitbriefly=!node -e 'setTimeout(()=>{},200)'`, 'waitbriefly'], 100, 30);
  assert.ok(timed.timedOut && !timed.truncated && !timed.ok);
});
