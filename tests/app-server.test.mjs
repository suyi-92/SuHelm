import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { deriveThreadTitle, sandboxModeToPolicy } from '../scripts/app-server-client.mjs';
import { fixture, json, legacyRunner, read, windows, write } from './helpers.mjs';

const audit = { verdict: 'APPROVE', summary: 'ok', findings: [], checked_files: [], verification_gaps: [] };

test('deriveThreadTitle cleans markdown, clips long text and honors explicit titles', () => {
  assert.equal(deriveThreadTitle('audit', '# 审查 `codex-orchestrator`\n第二行'), '[audit] 审查 `codex-orchestrator');
  assert.equal(deriveThreadTitle('dev', 'x'.repeat(80)).length, '[dev] '.length + 61);
  assert.equal(deriveThreadTitle('dev', 'prompt', '  自定义   标题  '), '自定义 标题');
  assert.deepEqual(sandboxModeToPolicy('read-only', '/tmp'), { type: 'readOnly' });
  assert.equal(sandboxModeToPolicy('workspace-write', '/tmp')?.type, 'workspaceWrite');
  assert.deepEqual(sandboxModeToPolicy('danger-full-access', '/tmp'), { type: 'dangerFullAccess' });
  assert.equal(sandboxModeToPolicy('inherit', '/tmp'), undefined);
});

test('app-server is default backend when CODEX_ORCH_BACKEND is unset and doctor probes support', (t) => {
  const { invoke, dir } = fixture(t);
  const dryHome = path.join(dir, 'dry-default-as');
  const doc = invoke(['doctor'], { extra: { CODEX_ORCH_BACKEND: '', CODEX_ORCH_HOME: dryHome } });
  assert.equal(doc.ok, true);
  assert.equal(doc.user_config.effective.defaultBackend, 'app-server');
  assert.equal(doc.codex_binary.cli_supports_app_server, true);

  const dry = invoke(['run', '--dry-run', '--mode=dev', '--prompt', '修复渲染管线问题'], {
    extra: { CODEX_ORCH_BACKEND: '', CODEX_ORCH_HOME: dryHome },
  });
  assert.equal(dry.ok, true);
  assert.equal(dry.codex.backend, 'app-server');
  assert.equal(dry.codex.no_daemon, false);
  assert.deepEqual(dry.args.slice(0, 3), ['app-server', '--listen', 'stdio://']);
  assert.equal(dry.thread_title, '[dev] 修复渲染管线问题');
  assert.equal(dry.app_server.thread_method, 'thread/start');
  assert.equal(fs.existsSync(dryHome), false);

  assert.match(invoke(['run', '--backend=invalid', '--prompt=x'], { code: 1 }).error, /Invalid --backend/);
});

test('app-server runs full lifecycle: title, comma image path, Git audit, resume and sandbox restore', (t) => {
  const { dir, cwd, init, seed, run, binding } = fixture(t);
  init();
  seed({ 'src/a.txt': 'before\n' });
  const imgWithComma = path.join(dir, 'shot,1.png');
  write(imgWithComma, 'png');
  const rec1 = path.join(dir, 'rec1.json');

  const first = run(
    ['--backend=app-server', '--sandbox=workspace-write', '--model=gpt-6.3-astra', '--effort=high', '--image', imgWithComma, '--allowed-path=src'],
    {
      extra: { MOCK_RECORD_FILE: rec1 },
      fake: {
        thread: 'thread-as-main',
        files: { 'src/a.txt': 'after\n' },
        notifications: [
          { method: 'item/completed', params: { item: { type: 'reasoning', summary: ['thinking step'] } } },
          { method: 'item/completed', params: { item: { type: 'fileChange', status: 'completed', changes: [{ path: 'src/a.txt' }] } } },
          { method: 'item/completed', params: { item: { type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed' } } },
        ],
      },
    },
  );
  assert.equal(first.ok, true);
  assert.equal(first.scope_ok, true);
  assert.equal(first.codex.backend, 'app-server');
  assert.equal(first.thread_id, 'thread-as-main');
  assert.equal(first.thread_title, '[dev] test');
  assert.equal(first.subagent_events, 1);
  assert.deepEqual(first.git_audit.turn_changed_files, ['src/a.txt']);
  assert.match(read(first.artifacts.reasoning_file), /thinking step/);

  const calls1 = json(rec1).requests;
  const startReq = calls1.find((r) => r.method === 'thread/start');
  assert.equal(startReq.params.ephemeral, false);
  assert.equal(startReq.params.sandbox, 'workspace-write');
  assert.equal(startReq.params.approvalPolicy, 'never');
  const nameReq = calls1.find((r) => r.method === 'thread/name/set');
  assert.equal(nameReq.params.name, '[dev] test');
  const turnReq1 = calls1.find((r) => r.method === 'turn/start');
  assert.equal(turnReq1.params.effort, 'high');
  assert.equal(turnReq1.params.sandboxPolicy.type, 'workspaceWrite');
  assert.deepEqual(turnReq1.params.input[1], { type: 'localImage', path: imgWithComma });

  // Turn 2: read-only audit on same slot sends thread/resume + outputSchema object and preserves title.
  const rec2 = path.join(dir, 'rec2.json');
  const second = run(['--backend=app-server', '--mode=audit'], {
    extra: { MOCK_RECORD_FILE: rec2 },
    fake: {
      thread: 'thread-as-main',
      text: JSON.stringify(audit),
      usage: { inputTokens: 1200, cachedInputTokens: 1000, outputTokens: 150, cacheWriteInputTokens: 0, reasoningOutputTokens: 20, totalTokens: 1350 },
    },
  });
  assert.equal(second.ok, true);
  assert.equal(second.resumed, true);
  assert.deepEqual(second.structured, audit);
  assert.deepEqual(second.turn_usage, {
    input_tokens: 200,
    cached_input_tokens: 100,
    output_tokens: 50,
    cache_write_input_tokens: 0,
    reasoning_output_tokens: 10,
    cache_hit_rate_pct: 50,
  });
  const calls2 = json(rec2).requests;
  assert.equal(calls2.some((r) => r.method === 'thread/name/set'), false);
  const resumeReq2 = calls2.find((r) => r.method === 'thread/resume');
  assert.equal(resumeReq2.params.threadId, 'thread-as-main');
  assert.equal(resumeReq2.params.sandbox, 'read-only');
  assert.equal(resumeReq2.params.excludeTurns, true);
  const turnReq2 = calls2.find((r) => r.method === 'turn/start');
  assert.equal(turnReq2.params.sandboxPolicy.type, 'readOnly');
  assert.equal(turnReq2.params.outputSchema.type, 'object');
  assert.equal(binding().preReadOnlySandbox, 'workspace-write');

  // Turn 3: back to dev restores workspace-write on both thread/resume and turn/start, and updates title when --title is explicit.
  const rec3 = path.join(dir, 'rec3.json');
  const third = run(['--backend=app-server', '--title', '自定义恢复标题'], {
    extra: { MOCK_RECORD_FILE: rec3 },
    fake: {
      thread: 'thread-as-main',
      usage: { inputTokens: 1400, cachedInputTokens: 1150, outputTokens: 200, cacheWriteInputTokens: 0, reasoningOutputTokens: 25, totalTokens: 1600 },
    },
  });
  assert.equal(third.ok, true);
  assert.equal(third.thread_title, '自定义恢复标题');
  const calls3 = json(rec3).requests;
  assert.equal(calls3.find((r) => r.method === 'thread/resume').params.sandbox, 'workspace-write');
  assert.equal(calls3.find((r) => r.method === 'turn/start').params.sandboxPolicy.type, 'workspaceWrite');
  assert.equal(calls3.find((r) => r.method === 'thread/name/set').params.name, '自定义恢复标题');
});

test('app-server handles ephemeral mode, non-fatal name failure, approval decline, rate limit and loop breaker', (t) => {
  const { dir, home, run } = fixture(t);
  const recEph = path.join(dir, 'rec-eph.json');
  const eph = run(['--backend=app-server', '--ephemeral'], {
    extra: { MOCK_RECORD_FILE: recEph },
    fake: { serverRequest: 'item/commandExecution/requestApproval' },
  });
  assert.equal(eph.ok, true);
  assert.ok(eph.warnings.includes('server_request_declined:item/commandExecution/requestApproval'));
  const ephCalls = json(recEph).requests;
  assert.equal(ephCalls.find((r) => r.method === 'thread/start').params.ephemeral, true);
  assert.equal(ephCalls.some((r) => r.method === 'thread/name/set'), false);
  assert.deepEqual(ephCalls.find((r) => r.id === 'srv-1').result, { decision: 'decline' });

  // Non-fatal thread/name/set error warns but completes cleanly.
  const nameWarn = run(['--backend=app-server', '--new-session'], { fake: { failNameSet: true } });
  assert.equal(nameWarn.ok, true);
  assert.ok(nameWarn.warnings.includes('thread_name_set_failed'));

  // CamelCase CodexErrorInfo rateLimitExceeded triggers rate_limit circuit breaker.
  const rateLimited = run(['--backend=app-server', '--ephemeral'], {
    code: 1,
    fake: { fail: { message: 'too many requests', codexErrorInfo: 'rateLimitExceeded' } },
  });
  assert.equal(rateLimited.ok, false);
  assert.equal(rateLimited.circuit_breaker, 'rate_limit');
  assert.equal(rateLimited.retry_recommended, false);

  // Repeat failing command loop sends turn/interrupt and breaks cleanly.
  const recLoop = path.join(dir, 'rec-loop.json');
  const broken = run(['--backend=app-server', '--ephemeral', '--max-repeat-fail=2', '--break-on-loop'], {
    code: 1,
    extra: { MOCK_RECORD_FILE: recLoop },
    fake: {
      waitForInterrupt: true,
      notifications: [
        { method: 'item/completed', params: { item: { type: 'commandExecution', command: 'npm test', exitCode: 1, aggregatedOutput: 'err1' } } },
        { method: 'item/completed', params: { item: { type: 'commandExecution', command: 'npm test', exitCode: 1, aggregatedOutput: 'err2' } } },
      ],
    },
  });
  assert.equal(broken.ok, false);
  assert.equal(broken.circuit_breaker, 'repeat_failure_loop');
  assert.equal(json(recLoop).requests.some((r) => r.method === 'turn/interrupt'), true);

  // Read-only extra-arg sandbox overrides are still blocked in app-server mode.
  assert.match(
    run(['--backend=app-server', '--mode=audit', '--extra-arg', '-c', '--extra-arg', 'sandbox_mode=danger-full-access'], { code: 1 }).error,
    /--mode dev/,
  );

  // Clean lock release across all cases.
  assert.deepEqual(fs.readdirSync(path.join(home, 'locks')), []);
});

test('app-server works through plain Windows .cmd batch wrapper', (t) => {
  if (!windows) return;
  const { dir, run } = fixture(t);
  const fakeCli = path.resolve(new URL('./fake-cli.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  const wrapper = path.join(dir, 'plain-codex.cmd');
  write(wrapper, `@echo off\r\n"${process.execPath}" "${fakeCli}" %*\r\n`);
  const res = run(['--backend=app-server', '--codex-bin', wrapper, '--ephemeral']);
  assert.equal(res.ok, true);
  assert.equal(res.codex.backend, 'app-server');
  assert.equal(res.worker.id, 'codex-app-server');
});

test('Phase 1 driver selector, ephemeral+session guard, read-only postcondition and legacy shim work', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const { cwd, env, init, seed, invoke, run } = fixture(t);
  init();
  seed({ 'src/a.txt': 'clean\n' });

  // --worker selector and conflict detection
  const dryExec = invoke(['run', '--dry-run', '--worker=codex-exec', '--prompt=hi'], { extra: { CODEX_ORCH_BACKEND: '' } });
  assert.equal(dryExec.worker.id, 'codex-exec');
  assert.equal(dryExec.worker.provider, 'codex');
  assert.equal(dryExec.codex.backend, 'exec');
  assert.match(invoke(['run', '--worker=unknown', '--prompt=hi'], { code: 1 }).error, /Invalid --worker/);
  assert.match(
    invoke(['run', '--worker=codex-exec', '--backend=app-server', '--prompt=hi'], { code: 1 }).error,
    /Conflicting --worker/,
  );

  // F-10: --ephemeral cannot be combined with --session (normal and dry-run)
  assert.match(run(['--backend=app-server', '--ephemeral', '--session=abc-123'], { code: 1 }).error, /--ephemeral cannot be combined/);
  assert.match(run(['--dry-run', '--backend=app-server', '--ephemeral', '--session=abc-123'], { code: 1 }).error, /--ephemeral cannot be combined/);

  // Explicit read-only postcondition fails closed if a read-only worker mutates workspace files (even without --allowed-path)
  const mutated = run(['--worker=codex-app-server', '--mode=audit', '--ephemeral'], {
    code: 1,
    fake: { text: JSON.stringify(audit), files: { 'src/a.txt': 'tampered\n' } },
  });
  assert.equal(mutated.ok, false);
  assert.equal(mutated.scope_ok, false);
  assert.ok(mutated.warnings.includes('read_only_workspace_mutated'));
  assert.match(mutated.error, /Read-only run unexpectedly modified/);

  // dev --sandbox read-only must NOT run writable host verification commands
  seed({ 'src/a.txt': 'clean\n' });
  const verifyCmd = windows ? 'Set-Content -LiteralPath leaked.txt -Value bad' : 'echo bad > leaked.txt';
  const roDev = run(['--worker=codex-app-server', '--mode=dev', '--sandbox=read-only', '--verify-cmd', verifyCmd, '--ephemeral']);
  assert.equal(roDev.ok, true);
  assert.equal(roDev.host_verify, null);
  assert.equal(fs.existsSync(path.join(cwd, 'leaked.txt')), false);

  // Backward-compatible scripts/codex-run.mjs entrypoint forwards identically to scripts/suhelm.mjs
  const legacyOut = JSON.parse(
    execFileSync(process.execPath, [legacyRunner, 'run', '--dry-run', '--worker=codex-app-server', '--prompt=compat'], {
      cwd, env: { ...env, CODEX_ORCH_BACKEND: '' }, encoding: 'utf8', windowsHide: true,
    }),
  );
  assert.equal(legacyOut.ok, true);
  assert.equal(legacyOut.worker.id, 'codex-app-server');
});
