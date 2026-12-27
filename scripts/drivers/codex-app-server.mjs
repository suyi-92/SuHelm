import { spawn } from 'node:child_process';
import { buildLineSplitter, prepareLaunch, terminateProcessTree } from '../platform.mjs';
import {
  classifyCodexError,
  formatTakeoverCommand,
  formatWindowsSandboxHint,
  probeCodexCapabilities,
  readCodexDefaults,
  selectCodexBinary,
  validateReadOnlyCodexArgs,
} from './codex-common.mjs';

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 30_000;

export function buildAppServerArgs({ enables = [], disables = [], extraArgs = [] } = {}) {
  const args = ['app-server', '--listen', 'stdio://'];
  for (const feat of enables) args.push('--enable', feat);
  for (const feat of disables) args.push('--disable', feat);
  args.push(...extraArgs);
  return args;
}

export function normalizeReportedSandbox(raw) {
  if (!raw) return null;
  const val = typeof raw === 'string' ? raw : raw.type;
  if (!val || typeof val !== 'string') return null;
  const k = val.trim().toLowerCase();
  if (k === 'readonly' || k === 'read-only') return 'read-only';
  if (k === 'workspacewrite' || k === 'workspace-write') return 'workspace-write';
  if (k === 'dangerfullaccess' || k === 'danger-full-access') return 'danger-full-access';
  return val.trim();
}

export function sandboxModeToPolicy(sandbox, cwd) {
  if (!sandbox || sandbox === 'inherit') return undefined;
  if (sandbox === 'read-only') return { type: 'readOnly' };
  if (sandbox === 'workspace-write') return { type: 'workspaceWrite', writableRoots: [cwd] };
  if (sandbox === 'danger-full-access') return { type: 'dangerFullAccess' };
  return undefined;
}

export function deriveThreadTitle(mode, rawPrompt, explicitTitle = '') {
  const explicit = String(explicitTitle || '').replace(/\s+/g, ' ').trim();
  if (explicit) return explicit.slice(0, 120);
  const lines = String(rawPrompt || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^[\s#>*\-•`]+/, '').replace(/[`]+$/g, '').trim())
    .filter(Boolean);
  const first = (lines[0] || '').replace(/\s+/g, ' ').trim();
  if (!first) return `[${mode}] Codex task`;
  const clipped = first.length > 60 ? `${first.slice(0, 60)}…` : first;
  return `[${mode}] ${clipped}`;
}

export function buildAppServerRequests({
  mode,
  workingCwd,
  isResume,
  resumeThreadId,
  isEphemeral,
  model,
  effort,
  sandbox,
  rawPrompt,
  finalPrompt,
  images = [],
  schemaObject = null,
  explicitTitle = '',
}) {
  const threadMethod = isResume ? 'thread/resume' : 'thread/start';
  const threadParams = isResume
    ? {
        threadId: resumeThreadId,
        cwd: workingCwd,
        approvalPolicy: 'never',
        excludeTurns: true,
        ...(model ? { model } : {}),
        ...(sandbox && sandbox !== 'inherit' ? { sandbox } : {}),
      }
    : {
        cwd: workingCwd,
        approvalPolicy: 'never',
        ephemeral: Boolean(isEphemeral),
        ...(model ? { model } : {}),
        ...(sandbox && sandbox !== 'inherit' ? { sandbox } : {}),
      };

  const title = !isEphemeral && (!isResume || Boolean(String(explicitTitle || '').trim()))
    ? deriveThreadTitle(mode, rawPrompt, explicitTitle)
    : null;

  const sandboxPolicy = sandboxModeToPolicy(sandbox, workingCwd);
  const input = [
    { type: 'text', text: finalPrompt },
    ...images.map((imgPath) => ({ type: 'localImage', path: imgPath })),
  ];
  const turnParamsBase = {
    cwd: workingCwd,
    input,
    approvalPolicy: 'never',
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(sandboxPolicy ? { sandboxPolicy } : {}),
    ...(schemaObject ? { outputSchema: schemaObject } : {}),
  };

  return { threadMethod, threadParams, title, turnParamsBase };
}

function isSubagentItemType(itemType) {
  return (
    itemType === 'collabAgentToolCall' ||
    itemType === 'subAgentActivity' ||
    (itemType !== 'agentMessage' && itemType !== 'agent_message' && /(?:subagent|collab|spawn)/i.test(itemType))
  );
}

function extractReasoningText(item) {
  const parts = [];
  for (const field of [item?.summary, item?.content]) {
    if (Array.isArray(field)) {
      for (const entry of field) {
        const text = typeof entry === 'string' ? entry : entry?.text;
        if (typeof text === 'string' && text.trim()) parts.push(text.trim());
      }
    } else if (typeof field === 'string' && field.trim()) {
      parts.push(field.trim());
    }
  }
  return parts.join('\n').trim();
}

function formatTurnError(errObj) {
  if (!errObj || typeof errObj !== 'object') return '';
  const parts = [];
  if (typeof errObj.message === 'string' && errObj.message.trim()) parts.push(errObj.message.trim());
  const info = errObj.codexErrorInfo;
  if (typeof info === 'string' && info.trim() && !parts.some((p) => p.includes(info))) {
    parts.push(`[${info}]`);
  } else if (info && typeof info === 'object') {
    parts.push(JSON.stringify(info));
  }
  if (typeof errObj.additionalDetails === 'string' && errObj.additionalDetails.trim()) {
    parts.push(errObj.additionalDetails.trim());
  }
  return parts.join(' ').trim();
}

function normalizeTokenUsage(tokenUsage) {
  const total = tokenUsage?.total;
  if (!total || typeof total !== 'object') return null;
  const out = {
    input_tokens: total.inputTokens,
    cached_input_tokens: total.cachedInputTokens,
    output_tokens: total.outputTokens,
  };
  if (Number.isSafeInteger(total.cacheWriteInputTokens)) {
    out.cache_write_input_tokens = total.cacheWriteInputTokens;
  }
  if (Number.isSafeInteger(total.reasoningOutputTokens)) {
    out.reasoning_output_tokens = total.reasoningOutputTokens;
  }
  return out;
}

/**
 * Execute one Codex turn over the official `codex app-server --listen stdio://` JSON-RPC protocol.
 * Threads created this way carry `source: "vscode"` and appear natively in Codex Desktop's project sidebar.
 */
export function runAppServerTurn({
  binPath,
  appServerArgs,
  extraEnv = {},
  workingCwd,
  requests,
  effective,
  cancelSignal,
  isUserCancelled,
  onChildSpawned,
  onRawLine,
  onStderrLine,
  onProgress,
  onThreadId,
  onSessionId,
  onAgentMessage,
  onReasoning,
  onFileChange,
  onCommandStarted,
  onCommandCompleted,
  onSubagentEvent,
  onUsage,
  onTurnFailed,
  onEventError,
  onWarning,
}) {
  const reportSessionId = onSessionId || onThreadId;
  const launch = prepareLaunch(binPath, appServerArgs, extraEnv);
  return new Promise((resolve) => {
    let settled = false;
    let codexSpawned = false;
    let exitedBeforeReap = false;
    let exitCodeBeforeReap = null;
    let exitSignalBeforeReap = null;
    let postTurnReaped = false;
    let terminationUnconfirmed = false;
    let timedOut = false;
    let idleTimedOut = false;
    let loopBroken = false;
    let turnCompleted = false;
    let activeThreadId = requests.threadParams?.threadId || null;
    let activeTurnId = null;
    let titleApplied = null;
    let effectiveSandbox = null;
    let threadEphemeral = null;
    let threadPath = null;
    let finalAnswerReceived = false;
    let fallbackCommentary = '';
    const messageDeltas = new Map();
    let lastProgressMs = Date.now();
    let reconnectEvents = 0;
    let lastReconnectError = null;
    let lastUsageSig = '';
    let idleWarned = false;
    let stderrTail = '';

    let postTurnTimer = null;
    let wallTimer = null;
    let idleCheckInterval = null;
    let confirmationTimer = null;
    let interruptTimer = null;
    let child = null;

    let nextRpcId = 1;
    const pendingRpc = new Map();

    const clearTimers = () => {
      if (postTurnTimer) clearTimeout(postTurnTimer);
      if (wallTimer) clearTimeout(wallTimer);
      if (idleCheckInterval) clearInterval(idleCheckInterval);
      if (confirmationTimer) clearTimeout(confirmationTimer);
      if (interruptTimer) clearTimeout(interruptTimer);
      for (const p of pendingRpc.values()) {
        if (p.timer) clearTimeout(p.timer);
      }
    };

    const rejectAllPending = (err) => {
      for (const [id, p] of pendingRpc.entries()) {
        if (p.timer) clearTimeout(p.timer);
        pendingRpc.delete(id);
        p.reject(err);
      }
    };

    const finish = (exitCode, signal, spawnErr = null) => {
      if (settled) return;
      settled = true;
      clearTimers();
      cancelSignal?.removeEventListener('abort', onAbort);
      stdoutSplitter.flush();
      rejectAllPending(spawnErr || new Error('app-server process closed before response'));
      resolve({
        exitCode,
        signal,
        spawnErr,
        codexSpawned,
        exitedBeforeReap,
        exitCodeBeforeReap,
        exitSignalBeforeReap,
        postTurnReaped,
        terminationUnconfirmed,
        timedOut,
        idleTimedOut,
        loopBroken,
        turnCompleted,
        sessionId: activeThreadId,
        activeThreadId,
        titleApplied,
        effectiveSandbox,
        threadEphemeral,
        threadPath,
        reconnectEvents,
        lastReconnectError,
        stderrTail,
      });
    };

    const writeMessage = (obj) => {
      if (!child?.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
      try {
        child.stdin.write(`${JSON.stringify(obj)}\n`, 'utf8');
        return true;
      } catch {
        return false;
      }
    };

    const stopChild = () => {
      if (settled || confirmationTimer) return;
      clearTimers();
      if (child?.pid) terminateProcessTree(child.pid, { force: true });
      child?.stdin?.destroy();
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      confirmationTimer = setTimeout(() => {
        terminationUnconfirmed = true;
        child?.unref();
        finish(null, null, new Error('Codex app-server process exit was not confirmed'));
      }, 1500);
    };

    const interruptAndStop = () => {
      if (settled || confirmationTimer || interruptTimer) return;
      if (activeThreadId && activeTurnId) {
        writeMessage({
          id: nextRpcId++,
          method: 'turn/interrupt',
          params: { threadId: activeThreadId, turnId: activeTurnId },
        });
        interruptTimer = setTimeout(() => stopChild(), 200);
        interruptTimer.unref();
      } else {
        stopChild();
      }
    };

    const onAbort = () => interruptAndStop();

    const scheduleGracefulShutdown = () => {
      try {
        child?.stdin?.end();
      } catch {
        // Ignore EOF close race.
      }
      if (settled || confirmationTimer || postTurnTimer) return;
      const graceSec = effective.postTurnGraceSeconds > 0
        ? effective.postTurnGraceSeconds
        : (turnCompleted ? 0 : 5);
      if (graceSec > 0 && child?.pid) {
        postTurnTimer = setTimeout(() => {
          if (settled) return;
          postTurnReaped = true;
          onWarning?.(`post_turn_process_reaped_after_${graceSec}s`);
          onProgress?.(`[watchdog] reaping lingering app-server tree pid=${child.pid}`);
          stopChild();
        }, graceSec * 1000);
        postTurnTimer.unref();
      }
    };

    const callRpc = (method, params, timeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS) =>
      new Promise((res, rej) => {
        const id = nextRpcId++;
        const timer = timeoutMs > 0
          ? setTimeout(() => {
              if (!pendingRpc.has(id)) return;
              pendingRpc.delete(id);
              rej(new Error(`app-server RPC "${method}" timed out after ${Math.round(timeoutMs / 1000)}s`));
            }, timeoutMs)
          : null;
        if (timer) timer.unref();
        pendingRpc.set(id, { resolve: res, reject: rej, timer });
        if (!writeMessage({ id, method, params })) {
          if (timer) clearTimeout(timer);
          pendingRpc.delete(id);
          rej(new Error(`Failed to write app-server RPC "${method}" to stdin`));
        }
      });

    const handleServerRequest = (msg) => {
      const method = String(msg.method || '');
      onWarning?.(`server_request_declined:${method}`);
      onProgress?.(`[server-request] auto-declined ${method}`);
      if (
        method === 'item/commandExecution/requestApproval' ||
        method === 'item/fileChange/requestApproval' ||
        method === 'execCommandApproval' ||
        method === 'applyPatchApproval'
      ) {
        writeMessage({ id: msg.id, result: { decision: 'decline' } });
      } else if (method === 'item/tool/requestUserInput') {
        writeMessage({ id: msg.id, result: { answers: {} } });
      } else {
        writeMessage({
          id: msg.id,
          error: { code: -32601, message: `Unsupported server request in non-interactive client: ${method}` },
        });
      }
    };

    const markProgress = () => {
      lastProgressMs = Date.now();
      idleWarned = false;
    };

    const handleNotification = (msg) => {
      const method = String(msg.method || '');
      const params = msg.params || {};

      if (method === 'thread/started') {
        markProgress();
        const tid = params.thread?.id;
        if (typeof tid === 'string' && tid && !activeThreadId) {
          activeThreadId = tid;
          reportSessionId?.(tid);
        }
        return;
      }

      if (method === 'thread/tokenUsage/updated') {
        const normalized = normalizeTokenUsage(params.tokenUsage);
        if (normalized) {
          const sig = `${normalized.input_tokens}:${normalized.output_tokens}`;
          if (sig !== lastUsageSig) {
            lastUsageSig = sig;
            markProgress();
          }
          onUsage?.(normalized);
        }
        return;
      }

      if (method === 'item/agentMessage/delta') {
        markProgress();
        if (typeof params.itemId === 'string' && typeof params.delta === 'string') {
          messageDeltas.set(params.itemId, (messageDeltas.get(params.itemId) || '') + params.delta);
        }
        return;
      }

      if (
        method === 'turn/started' ||
        method === 'turn/diff/updated' ||
        method === 'item/commandExecution/outputDelta' ||
        method.startsWith('item/reasoning/')
      ) {
        markProgress();
        return;
      }

      if (method === 'item/started') {
        markProgress();
        const item = params.item || {};
        const itemType = String(item.type || '');
        if (itemType === 'commandExecution') {
          onCommandStarted?.(String(item.command || ''));
        } else if (isSubagentItemType(itemType)) {
          const detail = item.tool || item.agentPath || item.kind || item.status || itemType;
          onSubagentEvent?.(itemType, String(detail));
        }
        return;
      }

      if (method === 'item/completed') {
        markProgress();
        const item = params.item || {};
        const itemType = String(item.type || '');
        if (itemType === 'agentMessage') {
          const text = typeof item.text === 'string' ? item.text : messageDeltas.get(item.id) || '';
          if (typeof text === 'string' && text.length > 0) {
            if (item.phase === 'commentary') {
              fallbackCommentary = text;
              onProgress?.(`[commentary] ${text.slice(0, 140).replace(/\s+/g, ' ')}`);
            } else if (item.phase === 'final_answer' || !finalAnswerReceived) {
              if (item.phase === 'final_answer') finalAnswerReceived = true;
              onAgentMessage?.(text);
            }
          }
        } else if (itemType === 'reasoning') {
          const text = extractReasoningText(item);
          if (text) onReasoning?.(text);
        } else if (itemType === 'fileChange') {
          if (item.status !== 'failed' && item.status !== 'declined') {
            const changes = Array.isArray(item.changes) ? item.changes : [];
            const paths = changes
              .map((ch) => ch?.path || ch?.file_path || ch?.file)
              .filter((p) => typeof p === 'string' && p.trim())
              .map((p) => p.trim());
            if (paths.length) {
              if (params.threadId && activeThreadId && params.threadId !== activeThreadId) {
                onWarning?.('subagent_file_change_detected');
              }
              onFileChange?.(paths);
            }
          }
        } else if (itemType === 'commandExecution') {
          const cmd = String(item.command || '');
          const exitCode = typeof item.exitCode === 'number' ? item.exitCode : null;
          const output = String(item.aggregatedOutput || '');
          const shouldBreak = onCommandCompleted?.({ command: cmd, exitCode, aggregatedOutput: output });
          if (shouldBreak) {
            loopBroken = true;
            interruptAndStop();
          }
        } else if (isSubagentItemType(itemType)) {
          const detail = item.tool || item.agentPath || item.kind || item.status || itemType;
          onSubagentEvent?.(itemType, String(detail));
        }
        return;
      }

      if (method === 'error') {
        const errText = formatTurnError(params.error) || 'app-server error';
        if (params.willRetry || /Reconnecting\.\.\.|responseStreamDisconnected|stream disconnected|idle timeout waiting for websocket/i.test(errText)) {
          reconnectEvents += 1;
          lastReconnectError = errText.slice(0, 240);
        }
        onEventError?.(errText);
        return;
      }

      if (method === 'turn/completed') {
        markProgress();
        const turn = params.turn || {};
        if (activeTurnId && turn.id && turn.id !== activeTurnId) return;
        const turnItems = Array.isArray(turn.items) ? turn.items : [];
        const finalMsg =
          [...turnItems].reverse().find((it) => it?.type === 'agentMessage' && it.phase === 'final_answer' && typeof it.text === 'string') ||
          [...turnItems].reverse().find((it) => it?.type === 'agentMessage' && it.phase !== 'commentary' && typeof it.text === 'string');
        if (turn.status === 'completed') {
          if (!finalAnswerReceived) {
            const resolvedText = finalMsg?.text || fallbackCommentary;
            if (resolvedText) onAgentMessage?.(resolvedText);
          }
          turnCompleted = true;
          onProgress?.('[turn.completed] ok');
        } else if (turn.status === 'failed') {
          const errText = formatTurnError(turn.error) || 'Turn failed';
          onTurnFailed?.(errText);
        } else if (turn.status === 'interrupted') {
          if (!isUserCancelled?.() && !timedOut && !idleTimedOut && !loopBroken) {
            onTurnFailed?.(formatTurnError(turn.error) || 'Turn interrupted');
          }
        }
        scheduleGracefulShutdown();
      }
    };

    const handleLine = (line) => {
      onRawLine?.(line);
      if (!line.startsWith('{')) {
        markProgress();
        onProgress?.(`[raw] ${line.slice(0, 200)}`);
        return;
      }
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }

      if (msg.id !== undefined && msg.method === undefined) {
        markProgress();
        const entry = pendingRpc.get(msg.id);
        if (!entry) return;
        if (entry.timer) clearTimeout(entry.timer);
        pendingRpc.delete(msg.id);
        if (msg.error) {
          const detail = typeof msg.error?.message === 'string' ? msg.error.message : JSON.stringify(msg.error);
          entry.reject(new Error(`app-server RPC error (${msg.error?.code ?? 'unknown'}): ${detail}`));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }

      if (msg.id !== undefined && typeof msg.method === 'string') {
        handleServerRequest(msg);
        return;
      }

      if (typeof msg.method === 'string') {
        handleNotification(msg);
      }
    };

    const stdoutSplitter = buildLineSplitter(handleLine);

    if (isUserCancelled?.()) {
      finish(null, null);
      return;
    }

    try {
      child = spawn(launch.program, launch.args, {
        ...launch.options,
        cwd: workingCwd,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish(null, null, err);
      return;
    }

    child.once('spawn', () => {
      codexSpawned = true;
      onChildSpawned?.(child.pid || null);
    });
    child.on('exit', (code, signal) => {
      if (!exitedBeforeReap && !postTurnReaped) {
        exitedBeforeReap = true;
        exitCodeBeforeReap = code;
        exitSignalBeforeReap = signal;
      }
    });

    cancelSignal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk) => {
      stdoutSplitter.push(chunk);
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-6000);
      for (const l of chunk.split(/\r?\n/)) {
        const t = l.trim();
        if (t) onStderrLine?.(t);
      }
    });
    child.stdin?.on('error', () => {});
    child.on('error', (err) => finish(null, null, err));
    child.on('close', (code, signal) => finish(code, signal));

    if (effective.timeoutSeconds > 0) {
      wallTimer = setTimeout(() => {
        timedOut = true;
        onProgress?.(`[timeout] wall limit ${effective.timeoutSeconds}s reached, interrupting app-server`);
        interruptAndStop();
      }, effective.timeoutSeconds * 1000);
      wallTimer.unref();
    }

    idleCheckInterval = setInterval(() => {
      const idleSec = Math.floor((Date.now() - lastProgressMs) / 1000);
      if (effective.idleTimeoutSeconds > 0 && idleSec >= effective.idleTimeoutSeconds) {
        idleTimedOut = true;
        onProgress?.(`[idle-timeout] no model progress for ${idleSec}s (reconnects=${reconnectEvents}), interrupting app-server`);
        interruptAndStop();
      } else if (!idleWarned && idleSec >= 600) {
        idleWarned = true;
        onWarning?.(`long_idle_${idleSec}s`);
        onProgress?.(`[warn] idle ${idleSec}s (reconnects=${reconnectEvents}, possible stall or long subagent/build)`);
      }
    }, Math.min(10_000, (effective.idleTimeoutSeconds || 10) * 1000));
    idleCheckInterval.unref();

    (async () => {
      const rpcTimeoutMs =
        effective.timeoutSeconds > 0
          ? Math.min(DEFAULT_HANDSHAKE_TIMEOUT_MS, Math.max(2000, effective.timeoutSeconds * 1000))
          : DEFAULT_HANDSHAKE_TIMEOUT_MS;
      await callRpc(
        'initialize',
        {
          clientInfo: { name: 'suhelm', title: 'SuHelm', version: '1.0.0' },
          capabilities: { experimentalApi: false },
        },
        rpcTimeoutMs,
      );
      writeMessage({ method: 'initialized' });

      const threadRes = await callRpc(requests.threadMethod, requests.threadParams, rpcTimeoutMs);
      const tid = threadRes?.thread?.id || requests.threadParams?.threadId;
      if (!tid) throw new Error(`${requests.threadMethod} did not return a thread id`);
      activeThreadId = tid;
      effectiveSandbox = normalizeReportedSandbox(threadRes?.sandbox || threadRes?.thread?.sandbox || threadRes?.sandboxPolicy);
      if (typeof threadRes?.thread?.ephemeral === 'boolean') threadEphemeral = threadRes.thread.ephemeral;
      if (threadRes?.thread?.path !== undefined) threadPath = threadRes.thread.path;
      reportSessionId?.(tid);

      if (requests.threadParams?.sandbox === 'read-only' && effectiveSandbox && effectiveSandbox !== 'read-only') {
        throw new Error(`Sandbox escalation blocked: requested read-only but server returned ${effectiveSandbox}`);
      }

      if (requests.title) {
        try {
          await callRpc('thread/name/set', { threadId: tid, name: requests.title }, Math.min(10_000, rpcTimeoutMs));
          titleApplied = requests.title;
        } catch (nameErr) {
          onWarning?.('thread_name_set_failed');
          onProgress?.(`[warn] thread/name/set failed: ${nameErr.message}`);
        }
      }

      const turnRes = await callRpc(
        'turn/start',
        { threadId: tid, ...requests.turnParamsBase },
        rpcTimeoutMs,
      );
      activeTurnId = turnRes?.turn?.id || null;
      if (activeTurnId) onProgress?.(`[turn.started] ${activeTurnId}`);
    })().catch((err) => {
      if (settled) return;
      onTurnFailed?.(err.message || String(err));
      scheduleGracefulShutdown();
    });
  });
}

export const codexAppServerDriver = {
  id: 'codex-app-server',
  provider: 'codex',
  backend: 'app-server',
  usageScope: 'session',
  discover: selectCodexBinary,
  readDefaults: readCodexDefaults,
  probeCapabilities: probeCodexCapabilities,
  validateInputs({ sandbox, extraArgs }) {
    if (sandbox === 'read-only') validateReadOnlyCodexArgs(extraArgs);
  },
  prepare({
    mode,
    workingCwd,
    isResume,
    resumeSessionId,
    isEphemeral,
    effective,
    schemaObject,
    rawPrompt,
    finalPrompt,
    images,
    enables,
    disables,
    extraArgs,
  }) {
    const args = buildAppServerArgs({ enables, disables, extraArgs });
    const requests = buildAppServerRequests({
      mode,
      workingCwd,
      isResume,
      resumeThreadId: resumeSessionId,
      isEphemeral,
      model: effective.model,
      effort: effective.effort,
      sandbox: effective.sandbox,
      rawPrompt,
      finalPrompt,
      images,
      schemaObject,
      explicitTitle: effective.title,
    });
    return {
      args,
      useNoDaemon: false,
      title: requests.title,
      requests,
      dryRunDetails: {
        app_server: {
          thread_method: requests.threadMethod,
          thread_params: requests.threadParams,
          title: requests.title,
          turn_params: {
            ...requests.turnParamsBase,
            input: `(${requests.turnParamsBase.input.length} item(s); see prompt & images)`,
          },
        },
      },
    };
  },
  run({ binPath, prepared, extraEnv, workingCwd, effective, cancelSignal, isUserCancelled, events }) {
    return runAppServerTurn({
      binPath,
      appServerArgs: prepared.args,
      extraEnv,
      workingCwd,
      requests: prepared.requests,
      effective,
      cancelSignal,
      isUserCancelled,
      ...events,
    });
  },
  classifyError: classifyCodexError,
  formatHint: formatWindowsSandboxHint,
  takeover: formatTakeoverCommand,
};
