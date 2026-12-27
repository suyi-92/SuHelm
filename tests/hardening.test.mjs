import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { classifyCodexError } from '../scripts/drivers/codex-common.mjs';
import { acquireFileLock, hashKey } from '../scripts/format-utils.mjs';
import { auditTurnChanges, captureWorkspaceSnapshot, chunkPathspecs } from '../scripts/git-audit.mjs';
import { classifyVerifyFailure, decodeProcessOutput, runHostVerifyCommand, selectVerifyShell, terminateProcessTree } from '../scripts/platform.mjs';
import { fixture, json, read, runner, watcher, windows, write } from './helpers.mjs';

const audit = { verdict: 'APPROVE', summary: 'ok', findings: [], checked_files: [], verification_gaps: [] };

test('P0-1: no-op host_verify after new untracked directory produces zero false positives', (t) => {
  const { cwd, init, seed, run } = fixture(t);
  init();
  seed({ 'src/a.txt': 'base\n' });
  const noopCmd = windows ? 'Write-Output "ok"' : 'echo ok';
  const res = run(['--allowed-path=src', '--verify-cmd', noopCmd], {
    fake: { files: { 'src/newdir/nested.txt': 'created\n' } },
  });
  assert.equal(res.ok, true);
  assert.equal(res.scope_ok, true);
  assert.equal(res.deliverable_ok, true);
  assert.deepEqual(res.git_audit.turn_changed_files, ['src/newdir/nested.txt']);
  assert.deepEqual(res.git_audit.host_verify_changed_files, []);
  assert.equal(res.git_audit.host_verify_unexpected_files, undefined);
  assert.equal(res.warnings.some((w) => w.startsWith('host_verify_changed_files')), false);
});

test('P0-2: unknown flags fail fast with typo suggestions instead of silently falling back to cwd', (t) => {
  const { home, invoke } = fixture(t);
  const bad = invoke(['run', '--repo', 'D:\\SomeRepo', '--prompt', 'hi'], { code: 1 });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Unknown flag "--repo"/);
  assert.match(bad.error, /Did you mean --cwd/);
  assert.equal(fs.existsSync(path.join(home, 'jobs')), false);
  assert.match(invoke(['gc', '--bogus'], { code: 1 }).error, /Unknown flag "--bogus"/);
});

test('P0-3: requested vs effective sandbox transparency and read-only escalation block', (t) => {
  const { run } = fixture(t);
  const escalatedDev = run(['--backend=app-server', '--ephemeral'], {
    fake: { reportedSandbox: 'dangerFullAccess' },
  });
  assert.equal(escalatedDev.ok, true);
  assert.equal(escalatedDev.worker.requested_sandbox, 'inherit');
  assert.equal(escalatedDev.worker.effective_sandbox, 'danger-full-access');
  assert.ok(escalatedDev.warnings.includes('effective_sandbox_danger_full_access'));

  const blockedRo = run(['--backend=app-server', '--mode=research', '--ephemeral'], {
    code: 1,
    fake: { reportedSandbox: 'dangerFullAccess' },
  });
  assert.equal(blockedRo.ok, false);
  assert.match(blockedRo.error, /Sandbox escalation blocked/);
});

test('P0-4: deliverable_ok, --strict-scope, and --allow-outside-dir work cleanly', (t) => {
  const { dir, cwd, init, seed, run } = fixture(t);
  init();
  seed({ 'src/a.txt': '1\n', 'other.txt': '2\n' });
  const nonStrict = run(['--allowed-path=src'], { fake: { files: { 'other.txt': 'mod\n' } } });
  assert.equal(nonStrict.ok, true);
  assert.equal(nonStrict.execution_ok, true);
  assert.equal(nonStrict.scope_ok, false);
  assert.equal(nonStrict.deliverable_ok, false);

  seed({ 'src/a.txt': '1\n', 'other.txt': '2\n' });
  const strict = run(['--allowed-path=src', '--strict-scope'], {
    code: 1,
    fake: { files: { 'other.txt': 'mod2\n' } },
  });
  assert.equal(strict.ok, false);
  assert.equal(strict.execution_ok, true);
  assert.equal(strict.scope_ok, false);
  assert.equal(strict.deliverable_ok, false);

  const scratchDir = path.join(dir, 'scratch-out');
  fs.mkdirSync(scratchDir, { recursive: true });
  const scratchFile = path.join(scratchDir, 'note.md');
  write(scratchFile, 'ok');
  const allowedOut = run(
    ['--backend=app-server', '--allowed-path=src', '--allow-outside-dir', scratchDir, '--ephemeral'],
    {
      fake: {
        notifications: [
          { method: 'item/completed', params: { item: { type: 'fileChange', status: 'completed', changes: [{ path: scratchFile }] } } },
        ],
      },
    },
  );
  assert.equal(allowedOut.ok, true);
  assert.equal(allowedOut.scope_ok, true);
  assert.equal(allowedOut.deliverable_ok, true);
  assert.deepEqual(allowedOut.git_audit.outside_repo_edits, []);
  assert.equal(allowedOut.git_audit.allowed_outside_edits.length, 1);
  assert.ok(cwd);
});

test('P0-5: Windows verify shell auto-routing, UTF-16LE/NUL decoding, and syntax error classification', async (t) => {
  const { cwd } = fixture(t);
  // Decode UTF-16LE without NUL bytes
  const utf16 = Buffer.from('wsl: 本地主机代理\r\n', 'utf16le');
  const decoded16 = decodeProcessOutput(utf16);
  assert.equal(decoded16.includes('\0'), false);
  assert.match(decoded16, /wsl:/);

  if (windows) {
    assert.equal(selectVerifyShell('call "C:\\Program Files\\vcvars64.bat" && echo ok', 'auto').shell, 'cmd');
    const chained = await runHostVerifyCommand('echo first && echo second', cwd, 10_000);
    assert.equal(chained.passed, true, chained.outputTail);
    assert.match(chained.outputTail, /first/);
    assert.match(chained.outputTail, /second/);

    const syntaxErr = await runHostVerifyCommand('echo a && echo b', cwd, 10_000, {}, undefined, { shell: 'powershell' });
    assert.equal(syntaxErr.passed, false);
    assert.equal(syntaxErr.failureKind, 'shell_syntax_error');
    assert.equal(syntaxErr.outputTail.includes('\0'), false);
  }
});

test('P0-6: read-only guard distinguishes sibling subdir drift from in-cwd mutation', (t) => {
  const { cwd, init, seed, run } = fixture(t);
  init();
  seed({ 'subA/a.txt': 'a\n', 'subB/b.txt': 'b\n' });
  const subA = path.join(cwd, 'subA');
  const sibFile = path.join(cwd, 'subB', 'b.txt');
  const siblingDrift = run(['--cwd', subA, '--mode=research', '--ephemeral'], {
    fake: { files: { [sibFile]: 'concurrent edit in sibling\n' } },
  });
  assert.equal(siblingDrift.ok, true);
  assert.equal(siblingDrift.deliverable_ok, false);
  assert.equal(siblingDrift.git_audit.baseline_stale, true);
  assert.deepEqual(siblingDrift.git_audit.external_drift_files, ['subB/b.txt']);
  assert.ok(siblingDrift.warnings.includes('external_sibling_workspace_drift:1'));
});

test('P1-1: app-server reconnect/stderr/heartbeat noise does not defeat --idle-timeout', (t) => {
  const { run } = fixture(t);
  const res = run(['--backend=app-server', '--idle-timeout=1', '--ephemeral'], {
    code: 1,
    fake: {
      waitForInterrupt: true,
      notifications: [
        { __delayMs: 400 },
        { method: 'error', params: { error: { message: 'Reconnecting... 1/5' }, willRetry: true } },
        { __delayMs: 400 },
        { method: 'error', params: { error: { message: 'Reconnecting... 2/5' }, willRetry: true } },
        { __delayMs: 600 },
        { method: 'error', params: { error: { message: 'Reconnecting... 3/5' }, willRetry: true } },
      ],
    },
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /Idle timeout exceeded/);
  assert.equal(res.error_detail.termination_reason, 'idle_timeout');
  assert.ok(res.error_detail.reconnect_events >= 2);
});

test('P1-2 & P1-3: policy_refusal circuit breaker, failed-turn edit warning, and error priority', (t) => {
  assert.equal(classifyCodexError('This content was flagged for possible cybersecurity risk. apply for Daybreak access'), 'policy_refusal');
  assert.equal(classifyCodexError('app-server RPC error (-32600): thread abc already has an active writer'), 'thread_active_writer');
  assert.equal(classifyCodexError('app-server RPC error (-32600): no rollout found for thread id abc'), 'missing_rollout');

  const { cwd, init, seed, run, config } = fixture(t);
  init();
  seed({ 'src/a.txt': 'orig\n' });
  write(config, { postTurnGraceSeconds: 0.1 });
  const refused = run(['--backend=app-server', '--ephemeral'], {
    code: 1,
    fake: {
      files: { 'src/a.txt': 'partial\n' },
      fail: { message: 'This content was flagged for possible cybersecurity risk. apply for Daybreak access' },
      linger: 400,
    },
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.circuit_breaker, 'policy_refusal');
  assert.equal(refused.retry_recommended, false);
  // Root error must NOT be masked by post_turn_reaped
  assert.match(refused.error, /cybersecurity risk/);
  assert.equal(refused.error_detail.termination_reason, 'policy_refusal');
  assert.ok(refused.warnings.includes('failed_turn_left_workspace_changes:1'));
  assert.ok(cwd);
});

test('P1-4: ephemeral threads suppress takeover_command and missing_rollout/active_writer protect sessions.json', (t) => {
  const { run, binding } = fixture(t);
  const eph = run(['--backend=app-server', '--ephemeral'], {
    fake: { thread: 'eph-tid-1', threadEphemeral: true, threadPath: null },
  });
  assert.equal(eph.ok, true);
  assert.equal(eph.takeover_command, null);

  // Establish valid binding first
  const okRun = run(['--backend=app-server', '--slot=aw'], { fake: { thread: 'good-tid' } });
  assert.equal(okRun.ok, true);
  assert.equal(binding().threadId, 'good-tid');

  // Active writer RPC failure must trip thread_active_writer and preserve good-tid
  const aw = run(['--backend=app-server', '--slot=aw'], {
    code: 1,
    fake: { threadRpcError: 'thread good-tid already has an active writer' },
  });
  assert.equal(aw.ok, false);
  assert.equal(aw.circuit_breaker, 'thread_active_writer');
  assert.equal(aw.retry_recommended, false);
  assert.equal(binding().threadId, 'good-tid');

  // Missing rollout RPC failure must trip missing_rollout and clear dead threadId
  const mr = run(['--backend=app-server', '--slot=aw'], {
    code: 1,
    fake: { threadRpcError: 'no rollout found for thread id good-tid' },
  });
  assert.equal(mr.ok, false);
  assert.equal(mr.circuit_breaker, 'missing_rollout');
  assert.equal(mr.retry_recommended, false);
  assert.equal(binding().threadId, null);
});

test('P1-5: sessions.json caps dirty files, gc reconciles dead orphans & prunes sessions, lock staleMs works', (t) => {
  const { cwd, home, sessions, init, seed, run, binding, invoke } = fixture(t);
  init();
  seed({ 'base.txt': '0\n' });
  for (let i = 0; i < 215; i++) write(path.join(cwd, `u_${String(i).padStart(3, '0')}.txt`), 'x');
  const r = run(['--slot=capped']);
  assert.equal(r.ok, true);
  const b = binding();
  assert.equal(b.lastDirtyFiles.length, 200);
  assert.equal(b.lastDirtyFilesTruncated, true);
  assert.equal(b.lastDirtyFilesTotal, 215);

  // Create dead-PID orphan job and old session; verify gc reconciles & prunes
  const orphanDir = path.join(home, 'jobs', '20261220-000000-research-dead01');
  write(path.join(orphanDir, 'meta.json'), { job_id: '20261220-000000-research-dead01', status: 'running', pid: 99999999 });
  write(sessions, {
    oldSlot: { sessionKey: 'oldSlot', threadId: null, consecutiveFailures: 2, lastJobId: '20261220-000000-research-dead01', updatedAt: '2020-01-01T00:00:00.000Z' },
  });
  const gcRes = invoke(['gc', '--keep=0', '--days=0', '--prune-sessions']);
  assert.equal(gcRes.ok, true);
  assert.equal(gcRes.pruned_sessions, 1);
  assert.equal(gcRes.reconciled_orphans, 1);
  assert.equal(fs.existsSync(orphanDir), false);

  // Lock must recover when process identity proves PID reuse (mismatched exe / createdMs before process start).
  const reusedLock = path.join(home, 'reused-pid.lock');
  write(reusedLock, { pid: process.ppid, processName: 'completely-different-proc.exe', token: 'reused', createdMs: Date.now() - 120_000 });
  const got = acquireFileLock(reusedLock, { waitMs: 3000, staleMs: 60_000 });
  got.release();
  assert.equal(fs.existsSync(reusedLock), false);
});

test('P2-1..P2-5: compact events, lazy reasoning, real subagent count, no collateral schema warn, full cmd sig, structured trunc flag', (t) => {
  const { run } = fixture(t);
  const longPrefix = 'powershell -NoProfile -Command "$OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); ' + 'x'.repeat(140) + '; ';
  const res = run(['--backend=app-server', '--ephemeral', '--max-repeat-fail=2'], {
    fake: {
      notifications: [
        { method: 'item/started', params: { item: { id: 'm1', type: 'agentMessage' } } },
        { method: 'item/commandExecution/outputDelta', params: { delta: 'noisy-delta-should-be-filtered' } },
        { method: 'item/completed', params: { item: { type: 'reasoning', summary: [], content: [] } } },
        { method: 'item/completed', params: { item: { type: 'commandExecution', command: `${longPrefix}cmd1`, exitCode: 1, aggregatedOutput: 'e1' } } },
        { method: 'item/completed', params: { item: { type: 'commandExecution', command: `${longPrefix}cmd2`, exitCode: 1, aggregatedOutput: 'e2' } } },
      ],
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.subagent_events, 0);
  assert.equal(res.artifacts.reasoning_file, null);
  assert.equal(res.warnings.some((w) => w.startsWith('repeated_failing_command')), false);
  assert.doesNotMatch(read(path.join(res.artifacts.job_dir, 'events.jsonl')), /noisy-delta-should-be-filtered/);

  // Failed audit with commentary must NOT emit collateral schema_validation_failed or pollute result.md
  const failedAudit = run(['--backend=app-server', '--mode=audit', '--ephemeral'], {
    code: 1,
    fake: {
      notifications: [
        { method: 'item/completed', params: { item: { id: 'c1', type: 'agentMessage', phase: 'commentary', text: 'checking files...' } } },
      ],
      fail: { message: 'This content was flagged for possible cybersecurity risk.' },
    },
  });
  assert.equal(failedAudit.ok, false);
  assert.equal(failedAudit.warnings.includes('schema_validation_failed'), false);
  assert.equal(failedAudit.last_message, '');

  // Structured audit output > maxBriefChars must report last_message_truncated=false
  const bigValidAudit = { ...audit, summary: 's'.repeat(500) };
  const structRes = run(['--backend=app-server', '--mode=audit', '--ephemeral', '--max-brief-chars=50'], {
    fake: { text: JSON.stringify(bigValidAudit) },
  });
  assert.equal(structRes.ok, true);
  assert.equal(structRes.last_message_truncated, false);
  assert.equal(structRes.last_message_next_offset, null);
  assert.deepEqual(structRes.structured, bigValidAudit);
});

test('P2-6: chunkPathspecs batches large path sets and avoids ENAMETOOLONG on 900+ files', async (t) => {
  const { cwd, init, git } = fixture(t);
  init();
  const keys = [];
  for (let i = 0; i < 900; i++) {
    const rel = `deep/directory/segment/path_with_longer_name_${String(i).padStart(4, '0')}.txt`;
    keys.push(rel);
    write(path.join(cwd, rel), 'a\n');
  }
  assert.ok(chunkPathspecs(keys).length >= 4);
  git(['add', '.']);
  git(['commit', '-q', '-m', 'seed 900']);
  const before = await captureWorkspaceSnapshot(cwd);
  for (const k of keys) write(path.join(cwd, k), 'b\n');
  const after = await captureWorkspaceSnapshot(cwd, { captureBaseline: false, captureStage: false });
  const res = await auditTurnChanges({ before, after, cwd });
  assert.equal(res.status, 'clean', res.error);
  assert.equal(res.turn_changed_files.length, 900);
  assert.ok(res.diff_stat.length > 0);
  assert.equal((res.diff_stat.match(/files? changed/g) || []).length, 1);
  assert.ok(res.turn_patch.length > 0);
});

test('F-01: live foreign process lock is NEVER stolen merely due to ageMs >= staleMs', async (t) => {
  const { home } = fixture(t);
  const lockFile = path.join(home, 'live-foreign.lock');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    windowsHide: true,
    stdio: 'ignore',
  });
  t.after(() => {
    try { terminateProcessTree(child.pid, { force: true }); } catch {}
  });
  await new Promise((r) => setTimeout(r, 150));
  const nowMs = Date.now();
  // Lock created by live child AFTER child started; ageMs will exceed staleMs=1000 after 1.1s wait.
  write(lockFile, {
    pid: child.pid,
    processName: path.basename(process.execPath),
    processStartMs: nowMs - 150,
    token: 'live-child-token',
    label: 'session',
    createdMs: nowMs,
  });
  await new Promise((r) => setTimeout(r, 1150));
  assert.throws(
    () => acquireFileLock(lockFile, { waitMs: 120, staleMs: 1000, label: 'session' }),
    /Failed to acquire/,
  );
  assert.equal(json(lockFile).token, 'live-child-token');
});

test('F-02: missing values before flags, empty required values, and stray positionals fail fast', (t) => {
  const { invoke } = fixture(t);
  assert.match(
    invoke(['run', '--slot', '--mode', 'audit', '--prompt=hi'], { code: 1 }).error,
    /Missing value for --slot/,
  );
  assert.match(
    invoke(['run', '--title', '--dry-run', '--prompt=hi'], { code: 1 }).error,
    /Missing value for --title/,
  );
  assert.match(
    invoke(['run', '--cwd=', '--prompt=hi'], { code: 1 }).error,
    /Empty value for --cwd/,
  );
  assert.match(
    invoke(['sessions', '--prune', 'false'], { code: 1 }).error,
    /Unexpected positional/,
  );
  // --extra-arg must still accept values starting with --.
  const dry = invoke(['run', '--dry-run', '--prompt=hi', '--extra-arg', '--custom-flag']);
  assert.equal(dry.ok, true);
  assert.ok(dry.args.includes('--custom-flag'));
});

test('F-03 & F-06 & F-07: read-only guard fails unconfirmed sibling edit, blocks deliverable_ok on non-Git/skipped-verify/stale-baseline, and skips host_verify when server enforces readOnly', (t) => {
  const { cwd, init, seed, run } = fixture(t);

  // Non-Git directory must report deliverable_ok=false (status=unsupported).
  const nonGit = run(['--ephemeral']);
  assert.equal(nonGit.ok, true);
  assert.equal(nonGit.git_audit.status, 'unsupported');
  assert.equal(nonGit.deliverable_ok, false);

  init();
  seed({ 'subA/a.txt': 'a\n', 'subB/b.txt': 'b\n' });
  const subA = path.join(cwd, 'subA');
  const sibFile = path.join(cwd, 'subB', 'b.txt');

  // Unconfirmed read-only app-server (omitted sandbox) + sibling mutation must fail read_only_workspace_mutated.
  const unconfirmed = run(['--backend=app-server', '--cwd', subA, '--mode=research', '--ephemeral'], {
    code: 1,
    fake: { files: { [sibFile]: 'tampered-unconfirmed\n' } },
  });
  assert.equal(unconfirmed.ok, false);
  assert.ok(unconfirmed.warnings.includes('read_only_sandbox_unconfirmed'));
  assert.ok(unconfirmed.warnings.includes('read_only_workspace_mutated'));

  // Confirmed read-only app-server + sibling drift preserves result but sets baseline_stale=true and deliverable_ok=false.
  seed({ 'subA/a.txt': 'a\n', 'subB/b.txt': 'b\n' });
  const confirmed = run(['--backend=app-server', '--cwd', subA, '--mode=research', '--ephemeral'], {
    fake: { reportedSandbox: 'readOnly', files: { [sibFile]: 'external-drift\n' } },
  });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.worker.effective_sandbox_source, 'protocol');
  assert.equal(confirmed.git_audit.baseline_stale, true);
  assert.equal(confirmed.deliverable_ok, false);

  // Declared --verify-cmd with --no-host-verify marks host_verify_skipped=true and deliverable_ok=false.
  seed({ 'subA/a.txt': 'a\n', 'subB/b.txt': 'b\n' });
  const skipped = run(['--verify-cmd', 'echo hi', '--no-host-verify', '--ephemeral']);
  assert.equal(skipped.ok, true);
  assert.equal(skipped.host_verify_skipped, true);
  assert.equal(skipped.deliverable_ok, false);

  // dev --sandbox inherit when app-server actually returns readOnly must skip writable host_verify
  // AND mark host_verify_skipped=true, deliverable_ok=false (F-06/R-03).
  const verifyLeak = windows ? 'Set-Content -LiteralPath leak_ro.txt -Value bad' : 'echo bad > leak_ro.txt';
  const serverRo = run(['--backend=app-server', '--mode=dev', '--verify-cmd', verifyLeak, '--ephemeral'], {
    fake: { reportedSandbox: 'readOnly' },
  });
  assert.equal(serverRo.ok, true);
  assert.equal(serverRo.host_verify, null);
  assert.equal(serverRo.host_verify_skipped, true);
  assert.equal(serverRo.deliverable_ok, false);
  assert.equal(fs.existsSync(path.join(cwd, 'leak_ro.txt')), false);
});

test('F-04 & F-05 & F-13: strict GC fail-closed on corrupt sessions, scoped sessions --prune, dry-run parity, and protected-job log trimming under --max-mb', (t) => {
  const { dir, home, sessions, invoke } = fixture(t);
  const jobs = path.join(home, 'jobs');

  // Corrupt sessions.json must cause GC to fail closed and delete nothing.
  write(path.join(jobs, 'j1', 'meta.json'), { job_id: 'j1', status: 'completed' });
  write(sessions, '{broken');
  assert.equal(invoke(['gc', '--keep=0', '--days=0', '--max-mb=1'], { code: 1 }).ok, false);
  assert.equal(fs.existsSync(path.join(jobs, 'j1')), true);

  // Scoped sessions --prune honors --cwd/--slot and rejects --reset + --prune.
  const repoA = path.join(dir, 'repoA');
  const repoB = path.join(dir, 'repoB');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  const bigDirty = Array.from({ length: 250 }, (_, i) => `f_${i}.txt`);
  write(sessions, {
    kA1: { sessionKey: 'kA1', provider: 'codex', repoRoot: repoA, slot: 's1', threadId: 't1', updatedAt: '2020-01-01T00:00:00.000Z' },
    kA2: { sessionKey: 'kA2', provider: 'codex', repoRoot: repoA, slot: 's2', threadId: 't2', lastDirtyFiles: bigDirty, updatedAt: new Date().toISOString() },
    kB1: { sessionKey: 'kB1', provider: 'codex', repoRoot: repoB, slot: 's1', threadId: 't3', updatedAt: '2020-01-01T00:00:00.000Z' },
  });
  assert.match(invoke(['sessions', '--reset', '--prune'], { code: 1 }).error, /cannot be combined/);
  const scopedPrune = invoke(['sessions', '--prune', '--cwd', repoA, '--days=1']);
  assert.equal(scopedPrune.pruned, 1);
  assert.equal(scopedPrune.compacted, 1);
  assert.equal(scopedPrune.remaining, 2);
  const afterSess = json(sessions);
  assert.equal(Object.hasOwn(afterSess, 'kA1'), false);
  assert.equal(Object.hasOwn(afterSess, 'kB1'), true);
  assert.equal(afterSess.kA2.lastDirtyFiles.length, 200);

  // Protected job with huge events.jsonl: dry-run and real run share exact plan, trim events.jsonl while keeping summary.json.
  write(path.join(jobs, 'prot1', 'meta.json'), { job_id: 'prot1', status: 'completed' });
  write(path.join(jobs, 'prot1', 'summary.json'), { ok: true, job_id: 'prot1' });
  write(path.join(jobs, 'prot1', 'events.jsonl'), 'e'.repeat(2 * 1024 * 1024));
  write(sessions, {
    liveSlot: { sessionKey: 'liveSlot', provider: 'codex', repoRoot: repoA, slot: 'live', threadId: 't-live', lastJobId: 'prot1', lastDirtyFiles: bigDirty, updatedAt: new Date().toISOString() },
  });
  const dryGc = invoke(['gc', '--keep=30', '--days=14', '--max-mb=1', '--prune-sessions', '--dry-run']);
  const realGc = invoke(['gc', '--keep=30', '--days=14', '--max-mb=1', '--prune-sessions']);
  assert.equal(dryGc.trimmed_protected_jobs, 1);
  assert.equal(dryGc.compacted_sessions, 1);
  assert.equal(dryGc.budget_met, true);
  assert.equal(realGc.trimmed_protected_jobs, dryGc.trimmed_protected_jobs);
  assert.equal(realGc.compacted_sessions, dryGc.compacted_sessions);
  assert.equal(realGc.budget_met, true);
  assert.equal(fs.existsSync(path.join(jobs, 'prot1', 'summary.json')), true);
  assert.equal(fs.existsSync(path.join(jobs, 'prot1', 'events.jsonl')), false);
});

test('F-08 & F-09: host_verify catches MM->MM staged edits, read-only detects edits inside pre-existing untracked dir, and non-Git resolves symlink outside cwd', async (t) => {
  const { dir, cwd, init, seed, git, run } = fixture(t);

  // F-09: Non-Git symlink inside cwd pointing outside cwd must be detected as outside_repo_edits.
  const externalDir = path.join(dir, 'ext-target');
  fs.mkdirSync(externalDir, { recursive: true });
  fs.symlinkSync(externalDir, path.join(cwd, 'ext-link'), windows ? 'junction' : 'dir');
  const nonGitSnap = await captureWorkspaceSnapshot(cwd);
  const nonGitAudit = await auditTurnChanges({
    before: nonGitSnap,
    after: nonGitSnap,
    cwd,
    touchedPathsFromEvents: ['ext-link/sub/out.txt'],
  });
  assert.equal(nonGitAudit.outside_repo_edits.length, 1);
  const nonGitAllowed = await auditTurnChanges({
    before: nonGitSnap,
    after: nonGitSnap,
    cwd,
    allowedOutsideDirs: [externalDir],
    touchedPathsFromEvents: ['ext-link/sub/out.txt'],
  });
  assert.deepEqual(nonGitAllowed.outside_repo_edits, []);
  assert.equal(nonGitAllowed.allowed_outside_edits.length, 1);
  fs.rmSync(path.join(cwd, 'ext-link'), { recursive: true, force: true });

  // F-08a: host_verify MM -> MM staged change is caught.
  init();
  seed({ 'src/a.txt': 'base\n', 'other.txt': 'base\n' });
  write(path.join(cwd, 'other.txt'), 'staged-v1\n');
  git(['add', 'other.txt']);
  write(path.join(cwd, 'other.txt'), 'wt-v1\n');
  const stageMutCmd = windows
    ? 'Set-Content -LiteralPath other.txt -Value "staged-v2"; git add other.txt; Set-Content -LiteralPath other.txt -Value "wt-v1"'
    : 'printf "staged-v2\\n" > other.txt && git add other.txt && printf "wt-v1\\n" > other.txt';
  const hvStaged = run(['--allowed-path=src', '--verify-cmd', stageMutCmd, '--ephemeral'], {
    fake: { files: { 'src/a.txt': 'ok\n' } },
  });
  assert.equal(hvStaged.ok, true);
  assert.equal(hvStaged.scope_ok, false);
  assert.ok(hvStaged.git_audit.host_verify_changed_files.includes('other.txt'));

  // F-08b: read-only run catches file modification inside pre-existing untracked directory.
  write(path.join(cwd, 'untracked_dir/nested.txt'), 'v1\n');
  const roNested = run(['--mode=research', '--ephemeral'], {
    code: 1,
    fake: { files: { 'untracked_dir/nested.txt': 'v2-changed\n' } },
  });
  assert.equal(roNested.ok, false);
  assert.ok(roNested.warnings.includes('read_only_workspace_mutated'));
});

test('F-10 & F-20: quote-aware verify shell routing, cmd verbatim quoting, odd-NUL decode safety, and accurate failure classification', async (t) => {
  const { dir, cwd } = fixture(t);
  // Odd-length NUL-containing buffer must NOT drop the final byte as UTF-16LE.
  assert.equal(decodeProcessOutput(Buffer.from('A\0B\0C\0D')), 'ABCD');
  // pandas.errors.ParserError in stdout must NOT be misclassified as shell_syntax_error; real PS call error must match.
  assert.equal(classifyVerifyFailure('powershell', 1, false, 'pandas.errors.ParserError: bad csv', ''), 'test_failed');
  assert.equal(
    classifyVerifyFailure('powershell', 1, false, '', "call : The term 'call' is not recognized ... (call:String) [], CommandNotFoundException"),
    'shell_syntax_error',
  );
  if (windows) {
    assert.equal(selectVerifyShell("Write-Output 'x; call y'", 'auto').shell, 'powershell');
    assert.equal(selectVerifyShell('Write-Host "A && B"', 'auto').shell, 'powershell');
    const spacedDir = path.join(dir, 'dir with spaces');
    const batFile = path.join(spacedDir, 'hello tool.bat');
    write(batFile, '@echo off\r\necho ARGS=%~1\r\n');
    const res = await runHostVerifyCommand(`call "${batFile}" "val with spaces"`, cwd, 10_000);
    assert.equal(res.passed, true, res.outputTail);
    assert.equal(res.shell, 'cmd');
    assert.match(res.outputTail, /ARGS=val with spaces/);
  }
});

test('F-11 & F-12: threadPath=null & missing_rollout suppress takeover, active_writer preserves prior baseline, and startup reconciles unreferenced orphans', (t) => {
  const { home, cwd, sessions, init, seed, run } = fixture(t);
  init();
  seed({ 'src/a.txt': '1\n' });
  const slotBinding = (slotName) => Object.values(json(sessions)).find((b) => b.slot === slotName);

  // Server returning threadPath: null (even when threadEphemeral is false) must suppress takeover_command.
  const noPath = run(['--backend=app-server', '--slot=np'], {
    fake: { thread: 'np-tid', threadEphemeral: false, threadPath: null },
  });
  assert.equal(noPath.ok, true);
  assert.equal(noPath.takeover_command, null);

  // Server returning threadEphemeral: true must NOT overwrite sessions.json.
  const srvEph = run(['--backend=app-server', '--slot=srv-eph'], {
    fake: { thread: 'se-tid', threadEphemeral: true, threadPath: null },
  });
  assert.equal(srvEph.ok, true);
  assert.equal(srvEph.takeover_command, null);
  assert.equal(slotBinding('srv-eph'), undefined);

  // Establish baseline on slot 'aw2', then verify active_writer preserves lastSandbox/lastJobId and missing_rollout suppresses takeover_command.
  const base = run(['--backend=app-server', '--slot=aw2', '--sandbox=workspace-write'], {
    fake: { thread: 'tid-aw2', reportedSandbox: 'workspaceWrite' },
  });
  assert.equal(base.ok, true);
  const beforeBind = slotBinding('aw2');
  const awFail = run(['--backend=app-server', '--slot=aw2', '--mode=research'], {
    code: 1,
    fake: { threadRpcError: 'thread tid-aw2 already has an active writer' },
  });
  assert.equal(awFail.circuit_breaker, 'thread_active_writer');
  const afterAwBind = slotBinding('aw2');
  assert.equal(afterAwBind.threadId, 'tid-aw2');
  assert.equal(afterAwBind.lastSandbox, beforeBind.lastSandbox);
  assert.equal(afterAwBind.lastJobId, beforeBind.lastJobId);

  const mrFail = run(['--backend=app-server', '--slot=aw2'], {
    code: 1,
    fake: { threadRpcError: 'no rollout found for thread id tid-aw2' },
  });
  assert.equal(mrFail.circuit_breaker, 'missing_rollout');
  assert.equal(mrFail.takeover_command, null);

  // F-12: Startup reconciles unreferenced dead orphan in same repo and preserves completed summary status.
  const orphan1 = path.join(home, 'jobs', '20261227-999998-dev-orph01');
  const orphan2 = path.join(home, 'jobs', '20261227-999999-dev-orph02');
  write(path.join(orphan1, 'meta.json'), { job_id: '20261227-999998-dev-orph01', status: 'running', pid: 99999999, repo_root: cwd, slot: 'other' });
  write(path.join(orphan2, 'meta.json'), { job_id: '20261227-999999-dev-orph02', status: 'running', pid: 99999999, repo_root: cwd, slot: 'other' });
  write(path.join(orphan2, 'summary.json'), { ok: true, job_id: '20261227-999999-dev-orph02', status: 'completed' });
  const trigger = run(['--ephemeral']);
  assert.equal(trigger.ok, true);
  assert.equal(json(path.join(orphan1, 'meta.json')).status, 'aborted');
  assert.equal(json(path.join(orphan2, 'meta.json')).status, 'completed');
});

test('F-14 & F-15 & F-17 & F-18: exec split-chunk reconnects do not reset idle timer, reconnect_loop breaker fires, app-server unsubscribes & isolates subagent threads/commentary', (t) => {
  const { dir, run, config } = fixture(t);

  // F-14a: codex-exec split-chunk reconnect JSON lines must NOT refresh lastProgressMs.
  const execIdle = run(['--backend=exec', '--idle-timeout=1', '--ephemeral'], {
    code: 1,
    fake: {
      incomplete: true,
      rawChunks: [
        { delayMs: 400, data: '{"type":"error","message":"Recon' },
        { delayMs: 400, data: 'necting... 1/5"}\n' },
        { delayMs: 400, data: '{"type":"error","message":"Recon' },
        { delayMs: 400, data: 'necting... 2/5"}\n' },
        { delayMs: 1200, data: '' },
      ],
    },
  });
  assert.equal(execIdle.ok, false);
  assert.equal(execIdle.error_detail.termination_reason, 'idle_timeout');

  // F-14b: Consecutive reconnects exceeding maxConsecutiveReconnects trips reconnect_loop breaker.
  write(config, { maxConsecutiveReconnects: 3 });
  const recLoop = run(['--backend=app-server', '--ephemeral'], {
    code: 1,
    fake: {
      waitForInterrupt: true,
      notifications: [
        { method: 'error', params: { error: { message: 'Reconnecting... 1/5' }, willRetry: true } },
        { method: 'error', params: { error: { message: 'Reconnecting... 2/5' }, willRetry: true } },
        { method: 'error', params: { error: { message: 'Reconnecting... 3/5' }, willRetry: true } },
      ],
    },
  });
  assert.equal(recLoop.ok, false);
  assert.equal(recLoop.circuit_breaker, 'reconnect_loop');
  assert.equal(recLoop.error_detail.termination_reason, 'reconnect_loop');

  // F-15 + F-17 + F-18: app-server sends thread/unsubscribe, freezes idle timer during post-turn linger,
  // ignores foreign-thread agentMessage/tokenUsage, and never lets commentary overwrite unphased answer.
  const rec = path.join(dir, 'rec-iso.json');
  const iso = run(['--backend=app-server', '--idle-timeout=1', '--ephemeral'], {
    extra: { MOCK_RECORD_FILE: rec },
    fake: {
      thread: 'main-thread',
      skipFinalAnswer: true,
      linger: 1200,
      notifications: [
        { method: 'item/completed', params: { threadId: 'main-thread', turnId: 'turn-1', item: { id: 'c1', type: 'agentMessage', phase: 'commentary', text: 'working...' } } },
        { method: 'item/completed', params: { threadId: 'main-thread', turnId: 'turn-1', item: { id: 'u1', type: 'agentMessage', text: 'MAIN_UNPHASED_ANSWER' } } },
        { method: 'item/completed', params: { threadId: 'child-sub-thread', turnId: 'child-turn', item: { id: 'sub1', type: 'agentMessage', phase: 'final_answer', text: 'CHILD_HIJACK' } } },
        { method: 'thread/tokenUsage/updated', params: { threadId: 'child-sub-thread', tokenUsage: { total: { inputTokens: 999999, cachedInputTokens: 0, outputTokens: 999 } } } },
      ],
    },
  });
  assert.equal(iso.ok, true);
  assert.equal(iso.last_message, 'MAIN_UNPHASED_ANSWER');
  assert.equal(iso.usage.input_tokens, 1000);
  assert.equal(json(rec).requests.some((r) => r.method === 'thread/unsubscribe'), true);

  // F-18 exec: item.started for agent_message must NOT increment subagent_events.
  const execSub = run(['--backend=exec', '--ephemeral'], {
    fake: {
      events: [
        { type: 'item.started', item: { type: 'agent_message' } },
        { type: 'item.updated', item: { type: 'agent_message' } },
      ],
    },
  });
  assert.equal(execSub.ok, true);
  assert.equal(execSub.subagent_events, 0);
});

test('F-16 & F-19 & F-21 & F-23 & F-24: error classification boundaries, host_verify failed change warning, hard 32KB callback cap, and exit-code schema gating', async (t) => {
  // F-19: auth 401 with policy_violation_count=0 must classify as auth_error; array fallback finds earlier refusal.
  assert.equal(classifyCodexError('HTTP 401: previous_policy_violation_count=0'), 'auth_error');
  assert.equal(classifyCodexError(['Turn failed', 'content_policy_violation']), 'policy_refusal');

  const { cwd, init, seed, run } = fixture(t);
  init();
  seed({ 'existing.txt': 'v0\n' });

  // F-16: failed host_verify that mutated workspace still triggers failed_turn_left_workspace_changes.
  const failHvCmd = windows ? 'Set-Content existing.txt dirty; exit 7' : 'echo dirty > existing.txt; exit 7';
  const hvLeft = run(['--verify-cmd', failHvCmd, '--ephemeral'], { code: 1 });
  assert.equal(hvLeft.ok, false);
  assert.ok(hvLeft.warnings.includes('failed_turn_left_workspace_changes:1'));

  // F-21: Hard 32KB UTF-8 callback ceiling + last_message_truncated synced with structured_truncated.
  const hugeAudit = {
    ...audit,
    summary: '中'.repeat(7000),
    findings: Array.from({ length: 40 }, (_, i) => ({
      id: `F-${i}`, severity: 'P0', title: '长标题'.repeat(60), file: 'a.mjs', line: i,
      evidence: '证'.repeat(200), impact: '影'.repeat(200), recommended_fix: '修'.repeat(200),
    })),
  };
  const hugeRes = run(['--backend=app-server', '--mode=audit', '--ephemeral'], {
    fake: { text: JSON.stringify(hugeAudit) },
  });
  assert.equal(hugeRes.ok, true);
  assert.equal(hugeRes.structured_truncated, true);
  assert.equal(hugeRes.last_message_truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(hugeRes, null, 2), 'utf8') <= 32_000);

  // F-23: Oversized new file metadata-only sets turn_patch_truncated=true.
  const before = await captureWorkspaceSnapshot(cwd);
  const hugeBin = path.join(cwd, 'huge_new.bin');
  write(hugeBin, '');
  fs.truncateSync(hugeBin, 3 * 1024 * 1024);
  const after = await captureWorkspaceSnapshot(cwd, { captureBaseline: false, captureStage: false });
  const bigAudit = await auditTurnChanges({ before, after, cwd });
  assert.equal(bigAudit.turn_patch_truncated, true);
  assert.equal(bigAudit.turn_patch_omitted_oversized, 1);
  fs.rmSync(path.join(cwd, 'huge_new.bin'), { force: true });

  // F-24: Non-zero exit after turn.completed with invalid JSON must NOT emit collateral schema_validation_failed.
  const nzAudit = run(['--backend=exec', '--mode=audit', '--ephemeral'], {
    code: 1,
    fake: { text: 'not-json', code: 7 },
  });
  assert.equal(nzAudit.ok, false);
  assert.equal(nzAudit.warnings.includes('schema_validation_failed'), false);
});

test('R3-A: UTF-16BE odd-byte safe decode, Windows trailing-backslash shell routing, and tightened PS syntax error match', async (t) => {
  const { cwd } = fixture(t);
  // R-10: Odd-length UTF-16BE BOM buffer must never throw ERR_INVALID_BUFFER_SIZE.
  assert.equal(decodeProcessOutput(Buffer.from([0xfe, 0xff, 0x00, 0x41, 0x00])), 'A');
  assert.equal(decodeProcessOutput(Buffer.from([0xfe, 0xff, 0x00])), '');
  // F-20: Non-PowerShell UnexpectedToken (e.g. lark) must stay test_failed.
  assert.equal(classifyVerifyFailure('powershell', 1, false, '', 'lark.exceptions.UnexpectedToken: unexpected input'), 'test_failed');
  if (windows) {
    // R-04: Trailing backslash inside Windows double-quoted path must NOT swallow closing quote.
    assert.equal(selectVerifyShell('echo "C:\\work\\" && call echo success', 'auto').shell, 'cmd');
    const res = await runHostVerifyCommand('echo "C:\\work\\" && call echo R3_WIN_OK', cwd, 10_000);
    assert.equal(res.passed, true, res.outputTail);
    assert.match(res.outputTail, /R3_WIN_OK/);
  }
});

test('R3-B: strict positional & numeric CLI guards (worktree remove --force false, empty filters, negative timers)', (t) => {
  const { invoke } = fixture(t);
  assert.match(invoke(['worktree', 'remove', 'wt', '--force', 'false'], { code: 1 }).error, /Unexpected positional/);
  assert.match(invoke(['sessions', '--prune', '--provider='], { code: 1 }).error, /Empty value for --provider/);
  assert.match(invoke(['run', '--timeout=', '--prompt=hi'], { code: 1 }).error, /Empty value for --timeout/);
  assert.match(invoke(['run', '--idle-timeout=-1', '--prompt=hi'], { code: 1 }).error, /--idle-timeout/);
  assert.match(invoke(['run', '--max-repeat-fail=0', '--prompt=hi'], { code: 1 }).error, /--max-repeat-fail/);
  assert.match(invoke(['run', '--verify-cmd=', '--prompt=hi'], { code: 1 }).error, /Empty value for --verify-cmd/);
  assert.match(invoke(['run', '--slot', '--', '--prompt=hi'], { code: 1 }).error, /Missing value for --slot/);
  assert.match(invoke(['run', '--slot', '-h', '--prompt=hi'], { code: 1 }).error, /Missing value for --slot/);
});

test('R3-C: own repoLock is not treated as external writer, empty sandbox object does not mask writable policy, and custom schema checks type/required', (t) => {
  const { dir, init, seed, run } = fixture(t);
  init();
  seed({ 'src/a.txt': '1\n' });

  // R-02: dev --sandbox inherit acquires own repoLock; if server enforces readOnly and worker mutates cwd, must fail read_only_workspace_mutated.
  const ownLockRo = run(['--backend=app-server', '--mode=dev', '--ephemeral'], {
    code: 1,
    fake: { reportedSandbox: 'readOnly', files: { 'src/a.txt': 'mutated\n' } },
  });
  assert.equal(ownLockRo.ok, false);
  assert.ok(ownLockRo.warnings.includes('read_only_workspace_mutated'));

  // F-07: sandbox: {} must NOT short-circuit sandboxPolicy: { type: 'workspaceWrite' } in read-only mode.
  seed({ 'src/a.txt': '1\n' });
  const mixedSandbox = run(['--backend=app-server', '--mode=research', '--ephemeral'], {
    code: 1,
    fake: { extraThreadRes: { sandbox: {}, sandboxPolicy: { type: 'workspaceWrite' } } },
  });
  assert.equal(mixedSandbox.ok, false);
  assert.match(mixedSandbox.error, /Sandbox escalation blocked/);

  // F-24: Custom schema checks top-level type & required fields.
  const customSchema = path.join(dir, 'custom-req.json');
  write(customSchema, { type: 'object', required: ['answer'] });
  const badCustom = run(['--backend=exec', '--output-schema', customSchema, '--ephemeral'], {
    code: 1,
    fake: { text: '{}' },
  });
  assert.equal(badCustom.error, 'schema_validation_failed');
  assert.equal(badCustom.schema_validation_mode, 'custom_basic');
  const okCustom = run(['--backend=exec', '--output-schema', customSchema, '--ephemeral'], {
    fake: { text: '{"answer":"yes"}' },
  });
  assert.equal(okCustom.ok, true);
  assert.equal(okCustom.schema_validation_mode, 'custom_basic');
});

test('R3-D: GC rejects corrupt session entries, protects legacy-key live locks, freezes pre-reconcile mtime, and startup orphan scan stays same-repo', (t) => {
  const { dir, cwd, home, sessions, init, seed, run, invoke } = fixture(t);
  init();
  seed({ 'src/a.txt': '1\n' });
  const jobs = path.join(home, 'jobs');

  // F-04: Corrupt lastJobId array in sessions.json must fail closed in GC.
  write(path.join(jobs, 'jkeep', 'meta.json'), { job_id: 'jkeep', status: 'completed' });
  write(sessions, { bad: { threadId: 't', lastJobId: ['jkeep'] } });
  assert.equal(invoke(['gc', '--keep=0', '--days=0', '--max-mb=1'], { code: 1 }).ok, false);
  assert.equal(fs.existsSync(path.join(jobs, 'jkeep')), true);

  // F-05: Legacy session key with active canonical lock must be skipped by sessions --prune.
  const repoA = path.join(dir, 'repo-legacy-lock');
  fs.mkdirSync(repoA, { recursive: true });
  const normA = fs.realpathSync.native(repoA).replace(/\\/g, '/').replace(/\/+$/, '');
  const normKey = windows ? normA.toLowerCase() : normA;
  const legacyKey = `${hashKey(normKey)}:s1`;
  const canonKey = `${hashKey(normKey)}:codex:s1`;
  const canonLockPath = path.join(home, 'locks', `session-${hashKey(canonKey)}.lock`);
  write(canonLockPath, { pid: process.pid, token: 'self-live', label: 'session', createdMs: Date.now() });
  write(sessions, {
    [legacyKey]: { sessionKey: legacyKey, provider: 'codex', repoRoot: repoA, slot: 's1', threadId: 't-old', updatedAt: '2020-01-01T00:00:00.000Z' },
  });
  const pruneLegacy = invoke(['sessions', '--prune', '--days=1']);
  assert.equal(pruneLegacy.pruned, 0);
  assert.equal(pruneLegacy.skipped_active, 1);
  assert.equal(Object.hasOwn(json(sessions), legacyKey), true);
  fs.rmSync(canonLockPath, { force: true });

  // F-13: 30-day-old dead orphan vs 1-day-old completed job with --keep=1 --days=0 must delete the orphan, NOT the newer completed job.
  fs.rmSync(jobs, { recursive: true, force: true });
  write(sessions, {});
  const oldOrph = path.join(jobs, '20261127-000001-dev-oldorp');
  const newDone = path.join(jobs, '20261226-000001-dev-newdon');
  write(path.join(oldOrph, 'meta.json'), { job_id: '20261127-000001-dev-oldorp', status: 'running', pid: 99999999 });
  write(path.join(newDone, 'meta.json'), { job_id: '20261226-000001-dev-newdon', status: 'completed' });
  const t30 = new Date(Date.now() - 30 * 86_400_000);
  const t1 = new Date(Date.now() - 1 * 86_400_000);
  fs.utimesSync(oldOrph, t30, t30);
  fs.utimesSync(newDone, t1, t1);
  const dryRes = invoke(['gc', '--keep=1', '--days=0', '--dry-run']);
  const realRes = invoke(['gc', '--keep=1', '--days=0']);
  assert.equal(dryRes.removed, 1);
  assert.equal(realRes.removed, 1);
  assert.equal(fs.existsSync(oldOrph), false);
  assert.equal(fs.existsSync(newDone), true);
  assert.equal(fs.existsSync(path.join(home, '.gc-trash')), false);

  // R-05: Startup orphan scan must NOT touch another repo's orphan with same slot='default',
  // and must NOT trust summary.json whose job_id mismatches.
  const otherRepo = path.join(dir, 'other-repo');
  fs.mkdirSync(otherRepo, { recursive: true });
  const otherOrph = path.join(jobs, '20261227-999991-dev-other1');
  const mismatchedSumOrph = path.join(jobs, '20261227-999992-dev-mism01');
  write(path.join(otherOrph, 'meta.json'), { job_id: '20261227-999991-dev-other1', status: 'running', pid: 99999999, repo_root: otherRepo, slot: 'default' });
  write(path.join(mismatchedSumOrph, 'meta.json'), { job_id: '20261227-999992-dev-mism01', status: 'running', pid: 99999999, repo_root: cwd, slot: 'default' });
  write(path.join(mismatchedSumOrph, 'summary.json'), { ok: true, job_id: 'wrong-id', status: 'completed' });
  assert.equal(run(['--ephemeral']).ok, true);
  assert.equal(json(path.join(otherOrph, 'meta.json')).status, 'running');
  assert.equal(json(path.join(mismatchedSumOrph, 'meta.json')).status, 'aborted');
});

test('R3-E: turnId isolation on coalesced chunks, final_answer beats unphased turn.items, exec large-chunk reconnect breaker, zero-value policy exclusion, and <=32KB emergency fallback', (t) => {
  const { run, config } = fixture(t);

  // F-19: JSON/kv false or 0 must NOT classify as policy_refusal.
  assert.equal(classifyCodexError('{"policy_violation":0}'), null);
  assert.equal(classifyCodexError('policy_violation=false'), null);

  // F-17 + R-09: Coalesced old-turn turn/completed + usage are ignored; explicit final_answer is NOT overwritten by unphased draft in turn.items.
  const isolated = run(['--backend=app-server', '--ephemeral'], {
    fake: {
      coalescedOldTurn: true,
      text: 'EXPLICIT_FINAL',
      completedItems: [{ type: 'agentMessage', text: 'UNPHASED_DRAFT_SHOULD_LOSE' }],
    },
  });
  assert.equal(isolated.ok, true);
  assert.equal(isolated.last_message, 'EXPLICIT_FINAL');
  assert.equal(isolated.usage.input_tokens, 1000);

  // R-08: >8KB split reconnect JSON chunks must NOT reset consecutiveReconnects; 3 chunks still trip reconnect_loop.
  write(config, { maxConsecutiveReconnects: 3 });
  const pad = 'r'.repeat(8500);
  const splitBigReconnect = run(['--backend=exec', '--ephemeral'], {
    code: 1,
    fake: {
      incomplete: true,
      rawChunks: [
        { data: `{"type":"error","message":"Reconnecting... 1/5 ${pad}` },
        { delayMs: 20, data: '"}\n' },
        { data: `{"type":"error","message":"Reconnecting... 2/5 ${pad}` },
        { delayMs: 20, data: '"}\n' },
        { data: `{"type":"error","message":"Reconnecting... 3/5 ${pad}` },
        { delayMs: 20, data: '"}\n' },
      ],
    },
  });
  assert.equal(splitBigReconnect.ok, false);
  assert.equal(splitBigReconnect.circuit_breaker, 'reconnect_loop');

  // R-11: 40,000-char failure message must still serialize <= 32,000 UTF-8 bytes including trailing newline.
  const hugeErr = run(['--backend=app-server', '--ephemeral'], {
    code: 1,
    fake: { fail: { message: 'E'.repeat(40_000) } },
  });
  assert.equal(hugeErr.ok, false);
  assert.equal(hugeErr.callback_compacted, true);
  assert.ok(Buffer.byteLength(`${JSON.stringify(hugeErr, null, 2)}\n`, 'utf8') <= 32_000);
});

test('watch & startup banner: suhelm emits exact watch command to stderr while keeping stdout pure JSON, and watch supports --list/--all/--cwd/--slot/suffix filtering', (t) => {
  const { dir, cwd, home, env } = fixture(t);

  // 1. suhelm.mjs run prints exact single-job watch command to stderr without polluting stdout JSON.
  const proc = spawnSync(process.execPath, [runner, 'run', '--prompt', 'hello', '--cwd', cwd, '--ephemeral'], {
    cwd,
    env: { ...env, MOCK_OPTIONS: JSON.stringify({}) },
    timeout: 20_000,
    windowsHide: true,
    encoding: 'utf8',
  });
  assert.equal(proc.status, 0, proc.stderr);
  const parsed = JSON.parse(proc.stdout);
  assert.equal(parsed.ok, true);
  assert.ok(parsed.watch_command.includes(parsed.job_id));
  assert.ok(proc.stderr.includes(`[suhelm] job=${parsed.job_id} watch: ${parsed.watch_command}`));

  // 2. Multi-window watch filtering (--list, --all, --cwd, --slot, suffix match, ambiguous suffix).
  const jobsDir = path.join(home, 'jobs');
  const repoA = path.join(dir, 'ProjAlpha');
  const repoB = path.join(dir, 'ProjBeta');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  const jA = '20261227-210001-dev-aaa111';
  const jB = '20261227-210002-audit-bbb222';
  const jC = '20261227-210003-dev-bbb999';
  write(path.join(jobsDir, jA, 'meta.json'), {
    job_id: jA, status: 'running', phase: 'editing', mode: 'dev', slot: 'alpha',
    cwd: repoA, repo_root: repoA, pid: process.pid, started_at: new Date().toISOString(),
    thread_title: '[dev] Alpha task', current_activity: 'editing a.ts',
  });
  write(path.join(jobsDir, jB, 'meta.json'), {
    job_id: jB, status: 'running', phase: 'thinking', mode: 'audit', slot: 'beta',
    cwd: repoB, repo_root: repoB, pid: process.pid, started_at: new Date().toISOString(),
    thread_title: '[audit] Beta review', current_activity: 'reading b.ts',
  });
  write(path.join(jobsDir, jC, 'meta.json'), {
    job_id: jC, status: 'completed', phase: 'done', mode: 'dev', slot: 'gamma',
    cwd: repoA, repo_root: repoA, pid: process.pid, started_at: new Date().toISOString(),
  });
  // Make jA newer than jB so naive latest-job watch would pick jA.
  const tOld = new Date(Date.now() - 5000);
  const tNew = new Date();
  fs.utimesSync(path.join(jobsDir, jB), tOld, tOld);
  fs.utimesSync(path.join(jobsDir, jA), tNew, tNew);

  const runWatch = (wArgs) => spawnSync(process.execPath, [watcher, ...wArgs], {
    cwd, env, timeout: 10_000, windowsHide: true, encoding: 'utf8',
  });

  const listOut = runWatch(['--list']);
  assert.equal(listOut.status, 0, listOut.stderr);
  assert.match(listOut.stdout, new RegExp(jA));
  assert.match(listOut.stdout, new RegExp(jB));
  assert.match(listOut.stdout, /watch: node "/);

  const allOut = runWatch(['--all', '--once']);
  assert.equal(allOut.status, 0, allOut.stderr);
  assert.match(allOut.stdout, /2 running/);
  assert.match(allOut.stdout, /ProjAlpha/);
  assert.match(allOut.stdout, /ProjBeta/);

  const cwdPick = runWatch(['--cwd', 'ProjBeta', '--once']);
  assert.match(cwdPick.stdout, new RegExp(`Watching ${jB}`));

  const slotPick = runWatch(['--slot', 'beta', '--once']);
  assert.match(slotPick.stdout, new RegExp(`Watching ${jB}`));

  const suffixPick = runWatch(['bbb222', '--once']);
  assert.match(suffixPick.stdout, new RegExp(`Watching ${jB}`));

  const ambig = runWatch(['bbb', '--once']);
  assert.equal(ambig.status, 1);
  assert.match(ambig.stderr, /Ambiguous job id/);
});
