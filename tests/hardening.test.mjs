import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { classifyCodexError } from '../scripts/drivers/codex-common.mjs';
import { acquireFileLock } from '../scripts/format-utils.mjs';
import { auditTurnChanges, captureWorkspaceSnapshot, chunkPathspecs } from '../scripts/git-audit.mjs';
import { decodeProcessOutput, runHostVerifyCommand, selectVerifyShell } from '../scripts/platform.mjs';
import { fixture, json, read, windows, write } from './helpers.mjs';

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

  // Lock staleMs honors foreign live expired PID
  const lockFile = path.join(home, 'foreign-stale.lock');
  write(lockFile, { pid: process.ppid, token: 'foreign', createdMs: Date.now() - 120_000 });
  const got = acquireFileLock(lockFile, { waitMs: 50, staleMs: 60_000 });
  got.release();
  assert.equal(fs.existsSync(lockFile), false);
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
  assert.ok(res.turn_patch.length > 0);
});
