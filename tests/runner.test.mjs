import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fixture, json, read, runner, watcher, windows, write } from './helpers.mjs';

const invocation = (result) => json(path.join(result.artifacts.job_dir, 'invocation.json'));
const item = (type, fields, event = 'item.completed') => ({ type: event, item: { type, ...fields } });
const preload = (source) => 'data:text/javascript,' + encodeURIComponent(source);
const audit = { verdict: 'APPROVE', summary: 'ok', findings: [], checked_files: [], verification_gaps: [] };
const plan = { verdict: 'APPROVE', summary: 'ok', risks: [], missing_prerequisites: [], suggested_amendments: [] };

function assertUnlocked(home) {
  assert.deepEqual(fs.readdirSync(path.join(home, 'locks')), []);
  assert.equal(fs.existsSync(path.join(home, 'sessions.lock')), false);
}

test('gc validates before cleanup and only removes identified finished jobs', (t) => {
  const { home, sessions, invoke } = fixture(t);
  for (const value of ['NaN', '-1', '1.5', 'Infinity', '']) {
    for (const key of ['keep', 'days']) {
      assert.match(invoke(['gc', `--${key}=${value}`], { code: 1 }).error, /non-negative integer/);
    }
  }
  const jobs = path.join(home, 'jobs');
  for (const [id, status] of Object.entries({
    ok: 'completed', failed: 'failed', active: 'running', unknown: 'unknown', saved: 'completed',
  })) write(path.join(jobs, id, 'meta.json'), { job_id: id, status });
  write(path.join(jobs, 'manual', 'other'), 'keep');
  write(path.join(jobs, 'bad', 'meta.json'), '{');
  write(path.join(jobs, 'wrong', 'meta.json'), { job_id: 'other', status: 'completed' });
  write(sessions, { slot: { lastJobId: 'saved' } });
  assert.deepEqual(invoke(['gc', '--keep=0', '--days=0']), { ok: true, removed: 2, kept: 6 });
  assert.deepEqual(fs.readdirSync(jobs).sort(), ['active', 'bad', 'manual', 'saved', 'unknown', 'wrong']);
});

test('sessions reset refuses damaged JSON or an invalid root and always releases its lock', (t) => {
  const { home, sessions, invoke } = fixture(t);
  for (const value of ['{', 'null', '[]']) {
    write(sessions, value);
    assert.equal(invoke(['sessions', '--reset'], { code: 1 }).ok, false);
    assert.equal(read(sessions), value);
    assertUnlocked(home);
  }
});

test('persistent read denial at updateSessions preserves all bindings and releases both locks', (t) => {
  const { home, sessions, run } = fixture(t);
  write(sessions, { unrelated: { threadId: 'preserve' } });
  const original = read(sessions);
  const denyUpdate = preload(`
    import fs from 'node:fs';
    const read = fs.readFileSync;
    fs.readFileSync = (file, ...args) => {
      if (String(file).endsWith('sessions.json') && fs.existsSync(String(file).replace(/json$/, 'lock'))) {
        throw Object.assign(new Error('update denied'), { code: 'EPERM' });
      }
      return read(file, ...args);
    };
  `);
  assert.equal(run([], { code: 1, preload: denyUpdate }).error, 'update denied');
  assert.equal(read(sessions), original);
  assertUnlocked(home);
});

test('read-only modes reject config, flags, forwarded overrides and host verification', (t) => {
  const { run, config } = fixture(t);
  for (const mode of ['audit', 'plan-review', 'review', 'research']) {
    for (const args of [['--sandbox=inherit'], ['--host-verify'], ['--sandbox', 'workspace-write']]) {
      assert.match(run(['--mode', mode, ...args], { code: 1 }).error, /--mode dev/);
    }
  }
  write(config, { modeDefaults: { audit: { sandbox: 'danger-full-access' } } });
  assert.match(run(['--mode=audit'], { code: 1 }).error, /--mode dev/);
  assert.equal(run(['--mode=audit', '--sandbox=read-only', '--ephemeral'], { fake: { text: JSON.stringify(audit) } }).ok, true);
  write(config, { modeDefaults: { audit: { hostVerify: true } } });
  assert.match(run(['--mode=audit'], { code: 1 }).error, /--host-verify/);
  for (const override of ['--yolo', '--config=sandbox_mode="workspace-write"', '-sdanger-full-access', '--']) {
    assert.match(run(['--mode=review', '--extra-arg', override], { code: 1 }).error, /--mode dev/);
  }
});

test('global and environment model/effort/sandbox values reach the launcher', (t) => {
  const { config, run, home } = fixture(t);
  write(config, { defaultModel: 'default', defaultEffort: 'high', defaultWriteSandbox: 'workspace-write' });
  const first = run(['--ephemeral=false']);
  assert.equal(first.codex.model, 'default');
  assert.equal(first.codex.effort, 'high');
  assert.equal(first.codex.sandbox, 'workspace-write');
  assert.equal(invocation(first).args.includes('--no-daemon'), windows);
  const second = run([], { extra: {
    CODEX_ORCH_MODEL: 'override', CODEX_ORCH_EFFORT: 'medium', CODEX_ORCH_WRITE_SANDBOX: 'danger-full-access',
  } });
  const { args } = invocation(second);
  assert.ok(args.includes('override'));
  assert.ok(args.includes('model_reasoning_effort=medium'));
  assert.ok(args.includes('sandbox_mode=danger-full-access'));
  assertUnlocked(home);
});

test('turn.completed is required, and malformed or invalid schema output fails', (t) => {
  const { run, dir } = fixture(t);
  const fail = (mode, text) => run(['--mode', mode, '--ephemeral'], { code: 1, fake: { text } });
  assert.match(run(['--ephemeral'], { code: 1, fake: { incomplete: true } }).error, /turn\.completed/);
  for (const [mode, text] of [
    ['audit', 'bad JSON'], ['audit', '{}'], ['audit', JSON.stringify({ ...audit, verdict: 'yes' })],
    ['audit', JSON.stringify({ ...audit, findings: [{ severity: 'P0' }] })],
    ['plan-review', JSON.stringify({ ...plan, risks: [{ area: 'x', description: 'x', severity: 'P8', mitigation: 'x' }] })],
    ['plan-review', JSON.stringify(audit)],
  ]) assert.equal(fail(mode, text).error, 'schema_validation_failed');
  const custom = path.join(dir, 'schema.json');
  write(custom, { type: 'object' });
  assert.equal(run(['--output-schema', custom], { code: 1, fake: { text: '{' } }).error, 'schema_validation_failed');
  for (const [mode, value] of [['audit', audit], ['plan-review', plan]]) {
    const result = run(['--mode', mode, '--ephemeral'], { fake: { text: JSON.stringify(value) } });
    assert.deepEqual(result.structured, value);
    assert.ok(invocation(result).args.includes('sandbox_mode=read-only'));
  }
});

test('failure classification ignores 1429 and recovered transient errors', (t) => {
  const { run } = fixture(t);
  const args = ['--ephemeral'];
  const recovered = run(args, { fake: { stderr: '401', events: [{ type: 'error', message: 'HTTP 429' }] } });
  assert.equal(recovered.circuit_breaker, null);
  for (const [fail, expected] of [
    ['exit=1429', null], ['HTTP429', 'rate_limit'], ['HTTP 401', 'auth_error'], ['quota exhausted', 'quota_exhausted'],
  ]) assert.equal(run(args, { code: 1, fake: { fail } }).circuit_breaker, expected);
  assert.equal(run(args, { code: 1, fake: { stderr: '429', code: 1 } }).circuit_breaker, 'rate_limit');
});

test('ephemeral, reset-failures and failed new-session isolate previous state', (t) => {
  const { run, sessions, home, binding } = fixture(t);
  run();
  const old = binding();
  write(sessions, { [old.sessionKey]: { ...old, consecutiveFailures: 3 } });
  const blocked = run([], { code: 1 });
  assert.equal(blocked.circuit_breaker, 'max_consecutive_failures');
  assertUnlocked(home);
  const ephemeral = run(['--ephemeral']);
  assert.equal(ephemeral.resumed, false);
  assert.equal(ephemeral.circuit_breaker, null);
  assert.equal(ephemeral.consecutive_failures, 0);
  assert.equal(binding().consecutiveFailures, 3);
  const failed = { code: 1, fake: { fail: 'failed', noThread: true } };
  assert.equal(run(['--reset-failures'], failed).consecutive_failures, 1);
  assert.equal(run(['--new-session'], failed).thread_id, null);
  assert.equal(binding().threadId, null);
  assertUnlocked(home);
  write(sessions, '{');
  assert.equal(run(['--ephemeral']).ok, true);
});

test('same-slot read-only failures serialize and update the latest count', async (t) => {
  const { env, cwd, binding, home } = fixture(t);
  const execute = async () => {
    try {
      await promisify(execFile)(process.execPath, [runner, 'run', '--mode=research', '--prompt=x'], {
        cwd, windowsHide: true, timeout: 15000,
        env: { ...env, MOCK_OPTIONS: JSON.stringify({ fail: 'failed', linger: 300 }) },
      });
      assert.fail('expected failed run');
    } catch (err) {
      assert.equal(err.code, 1, err.message);
      return JSON.parse(err.stdout);
    }
  };
  const results = await Promise.all([execute(), execute()]);
  assert.deepEqual(results.map((r) => r.resumed).sort(), [false, true]);
  assert.deepEqual(results.map((r) => r.consecutive_failures).sort(), [1, 2]);
  assert.equal(binding().turnCount, 2);
  assert.equal(binding().consecutiveFailures, 2);
  assertUnlocked(home);
});

test('resume sends -C before resume, restores a known sandbox and computes actual turn usage', (t) => {
  const { run, cwd, binding } = fixture(t);
  const first = run(['--sandbox=workspace-write']);
  assert.deepEqual(first.session_usage, first.turn_usage);
  const second = run(['--mode=review'], { fake: { usage: { input_tokens: 1100, cached_input_tokens: 900, output_tokens: 110 } } });
  const args = invocation(second).args;
  const i = args.indexOf('exec');
  assert.deepEqual(args.slice(i, i + 4), ['exec', '-C', cwd, 'resume']);
  assert.equal(binding().preReadOnlySandbox, 'workspace-write');
  assert.equal(binding().lastThreadUsage.threadId, second.thread_id);
  assert.equal(second.session_usage.cache_hit_rate_pct, 81.82);
  assert.deepEqual(second.turn_usage, { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, cache_hit_rate_pct: 0 });
  const third = run();
  assert.match(invocation(third).prompt, /\[Sandbox Restored\]/);
  assert.ok(invocation(third).args.includes('sandbox_mode=workspace-write'));
  assert.equal(third.turn_usage, null);
  assert.equal(third.turn_usage_unavailable_reason, 'non_monotonic_usage');
  run(['--mode=research']);
  assert.doesNotMatch(invocation(run(['--new-session'])).prompt, /Sandbox Restored/);
  const manual = run(['--session', 'different'], { fake: { thread: 'different' } });
  assert.equal(manual.turn_usage, null);
  assert.equal(manual.turn_usage_unavailable_reason, 'missing_same_thread_baseline');
});

test('unknown pre-read-only permissions are never announced as restored', (t) => {
  const { run } = fixture(t);
  run(['--mode=review']);
  assert.doesNotMatch(invocation(run()).prompt, /Sandbox Restored/);
});

test('workspace sync names changed dirty files, new files and restored paths', (t) => {
  const { cwd, init, seed, run, binding } = fixture(t);
  init();
  seed({ tracked: 'base\n' });
  write(path.join(cwd, 'tracked'), 'dirty');
  write(path.join(cwd, 'edit'), 'one');
  write(path.join(cwd, 'unchanged'), 'same');
  run();
  const fp = binding().lastDirtyFingerprints.edit;
  assert.equal(fp.size, 3);
  assert.ok(fp.mtimeMs > 0);
  write(path.join(cwd, 'tracked'), 'base\n');
  write(path.join(cwd, 'edit'), 'second edit');
  write(path.join(cwd, 'added'), 'new');
  const { prompt } = invocation(run());
  assert.match(prompt, /Workspace Sync Note/);
  for (const file of ['tracked', 'added', 'edit']) assert.ok(prompt.includes('- ' + file));
  assert.doesNotMatch(prompt, /- unchanged/);
});

test('host verification receives isolated cache, records its own changes and persists the final state', (t) => {
  const { cwd, init, seed, run, binding } = fixture(t);
  init();
  seed({ tracked: 'base\n' });
  write(path.join(cwd, 'tracked'), 'dirty');
  const cmd = windows
    ? 'Write-Output "缓存 $env:CARGO_TARGET_DIR"; New-Item -ItemType Directory -Force -Path $env:CARGO_TARGET_DIR | Out-Null; Set-Content -LiteralPath (Join-Path $env:CARGO_TARGET_DIR "artifact.bin") -Value "cache"; Set-Content -LiteralPath host.txt -Value "verified"'
    : 'echo "缓存 $CARGO_TARGET_DIR"; mkdir -p "$CARGO_TARGET_DIR"; echo cache > "$CARGO_TARGET_DIR/artifact.bin"; echo verified > host.txt';
  const result = run(['--worktree', '--isolate-cache', '--verify-cmd', cmd, '--allowed-path', path.join(cwd, 'tracked')],
    { fake: { files: { tracked: 'edited' } } });
  const cacheDir = invocation(result).cache;
  assert.ok(cacheDir.startsWith(result.artifacts.job_dir));
  assert.ok(!cacheDir.startsWith(result.worktree.worktreeDir));
  assert.ok(result.warnings.some((w) => w.includes('dirty_base')));
  assert.ok(result.warnings.includes('host_verify_changed_files:1'));
  assert.ok(result.host_verify[0].outputTail.includes('缓存 ' + cacheDir));
  assert.match(invocation(result).prompt, /\n- tracked\n/);
  assert.ok(!invocation(result).prompt.includes(path.join(cwd, 'tracked')));
  assert.deepEqual(result.git_audit.turn_changed_files, ['tracked']);
  assert.deepEqual(result.git_audit.unexpected_changed_files, []);
  assert.deepEqual(result.git_audit.host_verify_changed_files, ['host.txt']);
  assert.deepEqual(result.git_audit.host_verify_unexpected_files, ['host.txt']);
  assert.ok(binding().lastDirtyFiles.includes('host.txt'));
  assert.match(read(result.artifacts.turn_patch_file), /\+edited/);
  assert.equal(read(path.join(cwd, 'tracked')), 'dirty');
});

test('deleted out-of-scope files warn and a failing audit propagates its Git error', (t) => {
  const { cwd, init, seed, run } = fixture(t);
  init();
  seed({ tracked: 'base\n' });
  write(path.join(cwd, 'note'), 'old');
  const removed = run(['--allowed-path=tracked'], { fake: { remove: ['note'] } });
  assert.ok(removed.warnings.includes('unexpected_removed_untracked_files:1'));
  const result = run([], { code: 1, fake: { events: [item('file_change', { changes: [{ path: ':(invalid)file' }] })] } });
  assert.equal(result.git_audit.status, 'incomplete');
  assert.match(result.git_audit.error, /check-ignore/);
});

test('failed verification still captures post-command workspace changes', (t) => {
  const { init, seed, run, binding } = fixture(t);
  init();
  seed({ existing: 'initial' });
  const cmd = windows ? 'Set-Content existing changed; exit 7' : 'echo changed > existing; exit 7';
  const result = run(['--verify-cmd', cmd], { code: 1 });
  assert.equal(result.host_verify[0].exitCode, 7);
  assert.deepEqual(result.git_audit.turn_changed_files, []);
  assert.deepEqual(result.git_audit.host_verify_changed_files, ['existing']);
  assert.deepEqual(binding().lastDirtyFiles, ['existing']);
});

test('review prompt counts omitted files, bad ref fails and releases locks', (t) => {
  const { cwd, init, seed, run, home } = fixture(t);
  init();
  seed({ tracked: 'base\n' });
  for (let i = 0; i < 83; i++) write(path.join(cwd, 'scope' + i), 'x');
  const result = run(['--mode=review', '--base-ref=HEAD']);
  assert.match(invocation(result).prompt, /### Review Scope/);
  assert.match(invocation(result).prompt, /Merge base:/);
  assert.match(invocation(result).prompt, /3 more files omitted/);
  assert.match(run(['--base-ref=missing'], { code: 1 }).error, /--base-ref/);
  assertUnlocked(home);
});

test('pre-turn snapshot failure (git add -N) fails fast before spawning Codex', (t) => {
  const { cwd, home, init, seed, git, run } = fixture(t);
  init();
  seed({ tracked: 'base\n' });
  write(path.join(cwd, 'intent.txt'), 'unmerged-intent\n');
  git(['add', '-N', 'intent.txt']);
  const failed = run([], { code: 1 });
  assert.match(failed.error, /Pre-turn Git snapshot failed/);
  assert.equal(failed.retry_recommended, false);
  // Codex must NOT have been spawned at all.
  const jobsDir = path.join(home, 'jobs');
  assert.equal(fs.existsSync(jobsDir), false);
  assertUnlocked(home);
});

test('verify-timeout overrides default 10m limit and scope_ok separates scope from execution ok', (t) => {
  const { cwd, init, seed, run } = fixture(t);
  init();
  seed({ 'src/a.txt': '1\n', 'other.txt': '2\n' });
  const slowCmd = windows ? 'Start-Sleep -Seconds 4' : 'sleep 4';
  const timedOut = run(['--verify-cmd', slowCmd, '--verify-timeout=1'], { code: 1 });
  assert.equal(timedOut.verify_timeout_seconds, 1);
  assert.equal(timedOut.host_verify?.[0]?.timedOut, true);
  assert.equal(timedOut.ok, false);

  const outOfScope = run(['--allowed-path=src'], { fake: { files: { 'other.txt': 'modified\n' } } });
  assert.equal(outOfScope.ok, true);
  assert.equal(outOfScope.scope_ok, false);
  assert.deepEqual(outOfScope.git_audit.unexpected_changed_files, ['other.txt']);
});

test('compact file and diff limits leave full summary, patch and structured output on disk', (t) => {
  const { init, seed, run } = fixture(t);
  init();
  const names = Array.from({ length: 107 }, (_, i) => `source-file-with-long-name-for-statistics-${i}.txt`);
  seed(Object.fromEntries(names.map((f) => [f, 'before'])));
  const result = run([], { fake: { files: Object.fromEntries(names.map((f) => [f, 'after'])) } });
  const compact = result.git_audit;
  const full = json(result.artifacts.summary_file).git_audit;
  assert.equal(compact.turn_changed_files.length, 100);
  assert.equal(compact.turn_changed_files_total, 107);
  assert.equal(full.turn_changed_files.length, 107);
  assert.equal(compact.diff_stat_total_chars, full.diff_stat.length);
  assert.ok(compact.diff_stat.length <= 4000 && full.diff_stat.length > 4000);
  assert.ok(read(result.artifacts.turn_patch_file).includes(names.at(-1)));
  const value = {
    ...audit,
    summary: 'a'.repeat(17000),
    findings: [{
      id: 'F-01', severity: 'P0', title: 'critical-' + 'x'.repeat(24000), file: 'a.mjs', line: 1,
      evidence: 'e', impact: 'i', recommended_fix: 'r',
    }],
  };
  const large = run(['--mode=audit'], { fake: { text: JSON.stringify(value) } });
  assert.equal(large.structured_truncated, true);
  assert.equal(large.structured.verdict, 'APPROVE');
  assert.equal(large.structured.findings_total, 1);
  assert.equal(large.structured.severity_counts.P0, 1);
  assert.equal(large.structured.top_items[0].id, 'F-01');
  assert.ok(large.structured.top_items[0].title.length <= 205);
  assert.ok(large.structured.summary.length <= 620);
  assert.ok(JSON.stringify(large).length < 10_000);
  assert.deepEqual(json(large.artifacts.structured_file), value);
  assert.deepEqual(json(large.artifacts.summary_file).structured, value);
});

test('only successful completed edits count and successful commands reset the loop breaker', (t) => {
  const { run } = fixture(t);
  const command = (exit_code) => item('command_execution', { command: 'test', exit_code });
  const edit = (file, status, type) => item('file_change', { status, changes: [{ path: file }] }, type);
  const result = run(['--max-repeat-fail=2', '--break-on-loop', '--allowed-path=src'], { fake: { events: [
    command(1), command(0), command(1), edit('success', 'completed'), command(1),
    edit('fail', 'failed'), edit('started', 'completed', 'item.started'), edit('updated', 'completed', 'item.updated'),
  ] } });
  assert.equal(result.circuit_breaker, null);
  assert.deepEqual(result.git_audit.touched_files_from_events, ['success']);
  assert.deepEqual(result.git_audit.unexpected_changed_files, ['success']);
  assert.equal(json(path.join(result.artifacts.job_dir, 'meta.json')).files_touched_count, 1);
  const broken = run(['--max-repeat-fail=2', '--break-on-loop'], {
    code: 1, fake: { events: [command(1), edit('fail', 'failed'), command(1)], linger: 3000 },
  });
  assert.equal(broken.circuit_breaker, 'repeat_failure_loop');
});

test('stdout partial bytes refresh the idle timer before a newline', (t) => {
  const { run } = fixture(t);
  assert.equal(run(['--idle-timeout=1'], { fake: { pauses: 8 } }).ok, true);
});

test('brief and inspect offsets share untrimmed original text and preserve UTF-16', (t) => {
  const { run, invoke } = fixture(t);
  const text = '  a😀bcdef  \n';
  const brief = run(['--max-brief-chars=4'], { fake: { text } });
  assert.equal(brief.last_message, '  a');
  assert.equal(brief.last_message_total_chars, text.length);
  const page = invoke(['inspect', brief.job_id, '--offset', String(brief.last_message_next_offset)]);
  assert.equal(brief.last_message + page.content, text);
});

test('logs flush and summary exists before terminal metadata even on exceptions', (t) => {
  const { run, home, dir } = fixture(t);
  const monitor = preload(`
    import fs from 'node:fs';
    import path from 'node:path';
    const rename = fs.renameSync;
    fs.renameSync = (src, dst) => {
      if (path.basename(dst) === 'meta.json' && JSON.parse(fs.readFileSync(src)).status !== 'running') {
        const ready = fs.existsSync(path.join(path.dirname(dst), 'summary.json'));
        fs.appendFileSync(path.join(process.env.CODEX_ORCH_HOME, 'ordering'), String(ready));
      }
      return rename(src, dst);
    };
  `);
  const result = run([], { preload: monitor, fake: { events: [item('reasoning', { text: 'fixture-end' })] } });
  assert.match(read(result.artifacts.reasoning_file), /fixture-end/);
  assert.match(read(path.join(result.artifacts.job_dir, 'events.jsonl')), /turn\.completed/);
  assertUnlocked(home);
  run([], { code: 1, preload: monitor, fake: { badResult: true } });
  const jobs = path.join(dir, 'runs/jobs');
  const other = fs.readdirSync(jobs).find((id) => id !== result.job_id);
  assert.equal(json(path.join(jobs, other, 'meta.json')).status, 'failed');
  assert.equal(read(path.join(home, 'ordering')), 'truetrue');
  assertUnlocked(home);
});

test('SIGINT and SIGTERM arriving after turn.completed force failure and release locks', (t) => {
  const { run, home } = fixture(t);
  for (const sig of ['SIGINT', 'SIGTERM']) {
    const signal = preload(`
      import fs from 'node:fs';
      const rename = fs.renameSync;
      fs.renameSync = (src, dst) => {
        rename(src, dst);
        if (dst.endsWith('meta.json') && JSON.parse(fs.readFileSync(dst)).phase === 'finalizing') {
          queueMicrotask(() => process.emit('${sig}'));
        }
      };
    `);
    const result = run([], { code: 1, preload: signal, fake: { linger: 5000 } });
    assert.equal(result.user_cancelled, true);
    assert.equal(result.error, 'user_cancelled');
    assert.equal(result.ok, false);
    assert.equal(result.consecutive_failures, 0);
    assertUnlocked(home);
  }
});

test('post-turn watchdog succeeds with warning after confirmed reap and fails when exit is unconfirmed', (t) => {
  const { run, home, config } = fixture(t);
  write(config, { postTurnGraceSeconds: 0.1 });
  const confirmed = run(['--verify-cmd=echo verified-after-reap'], { fake: { linger: 5000 } });
  assert.equal(confirmed.post_turn_reaped, true);
  assert.equal(confirmed.ok, true);
  assert.ok(confirmed.warnings.some((w) => w.startsWith('post_turn_process_reaped_')));
  assert.equal(confirmed.host_verify?.[0]?.passed, true);
  assertUnlocked(home);

  const suppressClose = preload(`
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const spawn = childProcess.spawn;
    childProcess.spawn = (bin, args, opts) => {
      const child = spawn(bin, args, opts);
      if (args.includes('exec')) {
        const emit = child.emit;
        child.emit = (event, ...values) => event !== 'close' && emit.call(child, event, ...values);
      }
      return child;
    };
    syncBuiltinESMExports();
  `);
  const unconfirmed = run(['--verify-cmd=echo unexpected'], { code: 1, preload: suppressClose, fake: { linger: 5000 } });
  assert.equal(unconfirmed.post_turn_reaped, true);
  assert.equal(unconfirmed.host_verify, null);
  assert.equal(unconfirmed.ok, false);
  assert.equal(unconfirmed.circuit_breaker, 'unconfirmed_process_termination');
  assert.equal(unconfirmed.retry_recommended, false);
  assert.match(unconfirmed.error, /not confirmed/);
  assertUnlocked(home);

  // Non-zero exit followed by lingering pipe grandchild must NOT be converted to success by post-turn reap.
  const failedPrior = run(['--verify-cmd=echo unexpected'], {
    code: 1,
    fake: { exitWithOpenPipe: true, code: 7 },
  });
  assert.equal(failedPrior.ok, false);
  assert.equal(failedPrior.host_verify, null);
  assertUnlocked(home);
});

test('dry-run creates no state, models fresh worktree sessions and uses plan-review charter', (t) => {
  const { dir, cwd, init, seed, run } = fixture(t);
  init();
  seed({ 'src/a.mjs': 'export const a = 1;\n' });
  const dryHome = path.join(dir, 'dry-home-unused');
  const dry = run(
    ['--dry-run', '--mode=dev', '--model=gpt-6.3-astra', '--effort=high', '--allowed-path=src'],
    { extra: { CODEX_ORCH_HOME: dryHome } },
  );
  assert.equal(dry.ok, true);
  assert.equal(dry.dry_run, true);
  assert.equal(dry.codex.model, 'gpt-6.3-astra');
  assert.equal(dry.codex.effort, 'high');
  assert.ok(dry.args.includes('exec'));
  assert.ok(dry.prompt.includes('Allowed Paths'));
  assert.equal(fs.existsSync(dryHome), false);

  // Create a saved binding on main repo, then verify --dry-run --worktree models a fresh session.
  run(['--slot=wt-dry']);
  const dryWt = run(['--dry-run', '--worktree', '--slot=wt-dry']);
  assert.equal(dryWt.resumed, false);
  assert.equal(dryWt.thread_id, null);

  // Plan-review charter must reference missing_prerequisites rather than forbidden verification_gaps.
  const dryPlan = run(['--dry-run', '--mode=plan-review'], { extra: { CODEX_ORCH_HOME: dryHome } });
  assert.match(dryPlan.prompt, /missing_prerequisites/);
  assert.doesNotMatch(dryPlan.prompt, /verification_gaps/);
  assert.equal(fs.existsSync(dryHome), false);
});

test('failed worktree preflight and async spawn errors clean up untouched worktrees', (t) => {
  const { cwd, home, sessions, init, seed, run } = fixture(t);
  init();
  seed({ 'src/a.mjs': 'export const a = 1;\n' });
  const badWt = run(['--worktree', '--base-ref=nonexistent-ref'], { code: 1 });
  assert.match(badWt.error, /--base-ref/);
  const wtRoot = path.join(cwd, '.worktree');
  const leftover = fs.existsSync(wtRoot) ? fs.readdirSync(wtRoot) : [];
  assert.deepEqual(leftover, []);
  assertUnlocked(home);

  // Async spawn error (before 'spawn' event) must remove the untouched worktree and skip session pollution.
  const failSpawn = preload(`
    import childProcess from 'node:child_process';
    import { EventEmitter } from 'node:events';
    import { syncBuiltinESMExports } from 'node:module';
    const realSpawn = childProcess.spawn;
    childProcess.spawn = (bin, args, opts) => {
      if (Array.isArray(args) && args.includes('exec')) {
        const fake = new EventEmitter();
        fake.pid = undefined;
        fake.stdin = { on() {}, write() {}, end() {}, destroy() {} };
        fake.stdout = { on() {}, destroy() {} };
        fake.stderr = { setEncoding() { return this; }, on() {}, destroy() {} };
        fake.unref = () => {};
        queueMicrotask(() => fake.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })));
        return fake;
      }
      return realSpawn(bin, args, opts);
    };
    syncBuiltinESMExports();
  `);
  const spawnFailed = run(['--worktree'], { code: 1, preload: failSpawn });
  assert.equal(spawnFailed.ok, false);
  assert.match(spawnFailed.error, /ENOENT/);
  assert.equal(spawnFailed.worktree, null);
  assert.deepEqual(fs.existsSync(wtRoot) ? fs.readdirSync(wtRoot) : [], []);
  assert.equal(fs.existsSync(sessions), false);
  assertUnlocked(home);
});

test('junction/symlink cwd canonicalizes allowed-path, UTF-8 byte budget compacts, and timer overflow fails', (t) => {
  const { dir, cwd, init, seed, run } = fixture(t);
  init();
  seed({ 'src/a.txt': '1\n' });
  const linkRepo = path.join(dir, 'repo-link');
  fs.symlinkSync(cwd, linkRepo, windows ? 'junction' : 'dir');
  const viaLink = run(['--cwd', linkRepo, '--allowed-path=src'], { fake: { files: { 'src/a.txt': '2\n' } } });
  assert.equal(viaLink.ok, true);
  assert.equal(viaLink.scope_ok, true);
  assert.deepEqual(viaLink.git_audit.unexpected_changed_files, []);

  // UTF-8 byte budget: 6000 Chinese chars = 18000 UTF-8 bytes (> 16 KB) triggers structured compaction.
  const cjkAudit = { ...audit, summary: '中'.repeat(6000) };
  const compacted = run(['--mode=audit', '--ephemeral'], { fake: { text: JSON.stringify(cjkAudit) } });
  assert.equal(compacted.structured_truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(compacted), 'utf8') < 16_000);

  // Timer values above 32-bit setTimeout safe bound must fail validation cleanly.
  assert.match(run(['--timeout=2200000', '--ephemeral'], { code: 1 }).error, /2147000/);
  assert.match(run(['--verify-timeout=2200000', '--ephemeral'], { code: 1 }).error, /2147000/);
});

test('delegation recursion depth guard and provider-scoped session keys work cleanly', (t) => {
  const { home, sessions, run, binding } = fixture(t);
  const blocked = run(['--ephemeral'], { code: 1, extra: { SUHELM_DEPTH: '2' } });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.circuit_breaker, 'max_delegation_depth');
  assert.equal(blocked.retry_recommended, false);
  assert.match(blocked.error, /Delegation depth limit/);

  const first = run(['--slot=multi']);
  assert.equal(first.ok, true);
  assert.equal(first.worker.id, 'codex-exec');
  assert.equal(first.usage_scope, 'session');
  const saved = binding();
  assert.match(saved.sessionKey, /:codex:multi$/);
  assert.equal(saved.provider, 'codex');

  // Legacy pre-Phase-1 session key (`<hash>:<slot>`) is read and transparently upgraded on next run.
  const legacyKey = saved.sessionKey.replace(':codex:multi', ':multi');
  write(sessions, { [legacyKey]: { ...saved, sessionKey: legacyKey } });
  const resumed = run(['--slot=multi']);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.thread_id, saved.threadId);
  const upgraded = json(sessions);
  assert.equal(Object.hasOwn(upgraded, legacyKey), false);
  assert.equal(Object.hasOwn(upgraded, saved.sessionKey), true);
  assertUnlocked(home);
});

test('watch handles short reads across UTF-8 boundaries, flushes partial lines and exits on dead pid', (t) => {
  const { home, env, cwd } = fixture(t);
  const job = path.join(home, 'jobs', 'test');
  const line = 'x'.repeat(65535) + '中🎉文';
  write(path.join(job, 'progress.log'), line + '\r\n最后一行');
  const short = preload(`
    import fs from 'node:fs';
    const read = fs.readSync;
    fs.readSync = (fd, buf, offset, count, pos) =>
      read(fd, buf, offset, buf.length === 65536 ? Math.min(count, 257) : count, pos);
  `);
  const exec = () => spawnSync(process.execPath, ['--import', short, watcher, 'test'], {
    cwd, env, windowsHide: true, timeout: 5000, encoding: 'utf8',
  });
  write(path.join(job, 'meta.json'), { status: 'completed', job_id: 'test' });
  const done = exec();
  assert.equal(done.status, 0, done.stderr);
  assert.ok(done.stdout.includes(line + '\n最后一行\n'));
  assert.doesNotMatch(done.stdout, /\uFFFD/);
  write(path.join(job, 'meta.json'), { status: 'running', job_id: 'test', pid: done.pid });
  const dead = exec();
  assert.ifError(dead.error);
  assert.equal(dead.status, 1);
  assert.match(dead.stdout, /inactive.*exited/);
});
