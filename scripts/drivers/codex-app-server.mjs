import { spawn } from 'node:child_process';
import { buildLineSplitter, prepareLaunch, terminateProcessTree } from '../platform.mjs';
import {
  classifyCodexError,
  formatTakeoverCommand,
  formatWindowsSandboxHint,
  isSubagentItemType,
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
  let val = null;
  if (typeof raw === 'string') val = raw;
  else if (typeof raw === 'object') {
    val =
      (typeof raw.type === 'string' && raw.type) ||
      (typeof raw.mode === 'string' && raw.mode) ||
      (typeof raw.policy === 'string' && raw.policy) ||
      (typeof raw.policy?.type === 'string' && raw.policy.type) ||
      (typeof raw.policy?.mode === 'string' && raw.policy.mode) ||
      (typeof raw.sandbox === 'string' && raw.sandbox) ||
      (typeof raw.sandbox?.type === 'string' && raw.sandbox.type) ||
      null;
  }
  if (!val || typeof val !== 'string') return null;
  const k = val.trim().toLowerCase();
  if (k === 'readonly' || k === 'read-only' || k === 'read_only') return 'read-only';
  if (k === 'workspacewrite' || k === 'workspace-write' || k === 'workspace_write') return 'workspace-write';
  if (k === 'dangerfullaccess' || k === 'danger-full-access' || k === 'danger_full_access') return 'danger-full-access';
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
    let reconnectLoopBroken = false;
    let turnCompleted = false;
    let turnFinalized = false;
    let turnStartRequested = false;
    let activeThreadId = requests.threadParams?.threadId || null;
    let activeTurnId = null;
    let titleApplied = null;
    let effectiveSandbox = null;
    let threadEphemeral = null;
    let threadPath = undefined;
    let explicitFinalAnswer = '';
    let unphasedCandidate = '';
    const messageDeltas = new Map();
    const seenFileChanges = new Set();
    let lastProgressMs = Date.now();
    let reconnectEvents = 0;
    let consecutiveReconnects = 0;
    let lastReconnectError = null;
    let lastUsageSig = '';
    let lastDiffSig = '';
    let oversizedLinesDropped = 0;
    let idleWarned = false;
    let stderrTail = '';
    let unsubscribeSent = false;
    const maxConsecutiveReconnects = Number.isFinite(effective.maxConsecutiveReconnects)
      ? effective.maxConsecutiveReconnects
      : 8;

    let postTurnTimer = null;
    let wallTimer = null;
    let idleCheckInterval = null;
    let confirmationTimer = null;
    let interruptTimer = null;
    let child = null;

    let nextRpcId = 1;
    const pendingRpc = new Map();

    const clearBusinessTimers = () => {
      if (wallTimer) {
        clearTimeout(wallTimer);
        wallTimer = null;
      }
      if (idleCheckInterval) {
        clearInterval(idleCheckInterval);
        idleCheckInterval = null;
      }
    };

    const clearTimers = () => {
      clearBusinessTimers();
      if (postTurnTimer) {
        clearTimeout(postTurnTimer);
        postTurnTimer = null;
      }
      if (confirmationTimer) {
        clearTimeout(confirmationTimer);
        confirmationTimer = null;
      }
      if (interruptTimer) {
        clearTimeout(interruptTimer);
        interruptTimer = null;
      }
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
        reconnectLoopBroken,
        turnCompleted,
        sessionId: activeThreadId,
        activeThreadId,
        titleApplied,
        effectiveSandbox,
        threadEphemeral,
        threadPath,
        reconnectEvents,
        lastReconnectError,
        oversizedLinesDropped,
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
      turnFinalized = true;
      clearBusinessTimers();
      const closeStdinAndArmReaper = () => {
        try {
          child?.stdin?.end();
        } catch {
          // Ignore EOF close race.
        }
        if (settled || confirmationTimer || postTurnTimer) return;
        const graceSec = effective.postTurnGraceSeconds > 0 ? effective.postTurnGraceSeconds : 5;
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

      if (activeThreadId && !unsubscribeSent && child?.stdin && !child.stdin.destroyed && child.stdin.writable) {
        unsubscribeSent = true;
        callRpc('thread/unsubscribe', { threadId: activeThreadId }, 200)
          .catch(() => {})
          .finally(closeStdinAndArmReaper);
      } else {
        closeStdinAndArmReaper();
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
        pendingRpc.set(id, { method, resolve: res, reject: rej, timer });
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
      consecutiveReconnects = 0;
      idleWarned = false;
    };

    const emitFileChanges = (item, paramsThreadId) => {
      if (!item || item.status === 'failed' || item.status === 'declined') return;
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const paths = changes
        .map((ch) => ch?.path || ch?.file_path || ch?.file)
        .filter((p) => typeof p === 'string' && p.trim())
        .map((p) => p.trim());
      if (!paths.length) return;
      if (paramsThreadId && activeThreadId && paramsThreadId !== activeThreadId) {
        onWarning?.('subagent_file_change_detected');
      }
      const unseen = paths.filter((p) => !seenFileChanges.has(p));
      for (const p of unseen) seenFileChanges.add(p);
      if (unseen.length) onFileChange?.(unseen);
    };

    const handleNotification = (msg) => {
      const method = String(msg.method || '');
      const params = msg.params || {};
      const notifTurnId = params.turnId || params.turn?.id || null;
      const isForeignThread = Boolean(params.threadId && activeThreadId && params.threadId !== activeThreadId);
      const isForeignTurn = Boolean(notifTurnId && activeTurnId && notifTurnId !== activeTurnId);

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
        if (isForeignThread || isForeignTurn || !turnStartRequested || turnFinalized) return;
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
        if (isForeignThread || isForeignTurn || !turnStartRequested || turnFinalized) return;
        if (typeof params.delta === 'string' && params.delta.length > 0) {
          markProgress();
          if (typeof params.itemId === 'string') {
            messageDeltas.set(params.itemId, (messageDeltas.get(params.itemId) || '') + params.delta);
          }
        }
        return;
      }

      if (method === 'turn/diff/updated') {
        if (isForeignThread || isForeignTurn || !turnStartRequested || turnFinalized) return;
        const sig = typeof params.diff === 'string' ? `${params.diff.length}:${params.diff.slice(0, 64)}:${params.diff.slice(-64)}` : JSON.stringify(params).slice(0, 128);
        if (sig !== lastDiffSig) {
          lastDiffSig = sig;
          markProgress();
        }
        return;
      }

      if (method === 'turn/started') {
        if (isForeignThread || !turnStartRequested || turnFinalized) return;
        if (!activeTurnId && typeof params.turn?.id === 'string' && params.turn.id) {
          activeTurnId = params.turn.id;
        }
        if (!isForeignTurn) markProgress();
        return;
      }

      if (method === 'item/commandExecution/outputDelta') {
        if (isForeignThread || isForeignTurn || !turnStartRequested || turnFinalized) return;
        if (typeof params.delta === 'string' && params.delta.length > 0) markProgress();
        return;
      }

      if (method.startsWith('item/reasoning/')) {
        if (isForeignThread || isForeignTurn || !turnStartRequested || turnFinalized) return;
        const delta = params.delta ?? params.text ?? '';
        if (typeof delta === 'string' && delta.length > 0) markProgress();
        return;
      }

      if (method === 'item/started') {
        const item = params.item || {};
        const itemType = String(item.type || '');
        if (isSubagentItemType(itemType)) {
          if (turnStartRequested && !turnFinalized) markProgress();
          const detail = item.tool || item.agentPath || item.kind || item.status || itemType;
          onSubagentEvent?.(itemType, String(detail));
          return;
        }
        if (isForeignThread || isForeignTurn || !turnStartRequested || turnFinalized) return;
        markProgress();
        if (itemType === 'commandExecution') {
          onCommandStarted?.(String(item.command || ''));
        }
        return;
      }

      if (method === 'item/completed') {
        const item = params.item || {};
        const itemType = String(item.type || '');
        if (itemType === 'fileChange') {
          if (turnStartRequested && !turnFinalized) markProgress();
          emitFileChanges(item, params.threadId);
          return;
        }
        if (isSubagentItemType(itemType)) {
          if (turnStartRequested && !turnFinalized) markProgress();
          const detail = item.tool || item.agentPath || item.kind || item.status || itemType;
          onSubagentEvent?.(itemType, String(detail));
          return;
        }
        if (isForeignThread || isForeignTurn || !turnStartRequested || turnFinalized) return;
        markProgress();
        if (itemType === 'agentMessage') {
          const text = typeof item.text === 'string' ? item.text : messageDeltas.get(item.id) || '';
          if (typeof text === 'string' && text.length > 0) {
            if (item.phase === 'commentary') {
              onProgress?.(`[commentary] ${text.slice(0, 140).replace(/\s+/g, ' ')}`);
            } else if (item.phase === 'final_answer') {
              explicitFinalAnswer = text;
              onAgentMessage?.(text);
            } else {
              unphasedCandidate = text;
              if (!explicitFinalAnswer) onProgress?.(`[draft] ${text.slice(0, 140).replace(/\s+/g, ' ')}`);
            }
          }
        } else if (itemType === 'reasoning') {
          const text = extractReasoningText(item);
          if (text) onReasoning?.(text);
        } else if (itemType === 'commandExecution') {
          const cmd = String(item.command || '');
          const exitCode = typeof item.exitCode === 'number' ? item.exitCode : null;
          const output = String(item.aggregatedOutput || '');
          const shouldBreak = onCommandCompleted?.({ command: cmd, exitCode, aggregatedOutput: output });
          if (shouldBreak) {
            loopBroken = true;
            interruptAndStop();
          }
        }
        return;
      }

      if (method === 'error') {
        if (isForeignThread || isForeignTurn || !turnStartRequested || turnFinalized) return;
        const errText = formatTurnError(params.error) || 'app-server error';
        if (params.willRetry || /Reconnecting\.\.\.|responseStreamDisconnected|stream disconnected|idle timeout waiting for websocket/i.test(errText)) {
          reconnectEvents += 1;
          consecutiveReconnects += 1;
          lastReconnectError = errText.slice(0, 240);
          onEventError?.(errText);
          if (maxConsecutiveReconnects > 0 && consecutiveReconnects >= maxConsecutiveReconnects && !turnFinalized) {
            reconnectLoopBroken = true;
            onProgress?.(`[breaker] aborting after ${consecutiveReconnects} consecutive reconnect failures`);
            interruptAndStop();
          }
          return;
        }
        onEventError?.(errText);
        return;
      }

      if (method === 'turn/completed') {
        if (isForeignThread || isForeignTurn || !turnStartRequested || turnFinalized) return;
        const turn = params.turn || {};
        markProgress();
        const turnItems = Array.isArray(turn.items) ? turn.items : [];
        for (const it of turnItems) {
          if (it?.type === 'fileChange') emitFileChanges(it, params.threadId);
        }
        const explicitFinalFromItems =
          [...turnItems].reverse().find((it) => it?.type === 'agentMessage' && it.phase === 'final_answer' && typeof it.text === 'string')?.text || '';
        const unphasedFromItems =
          [...turnItems].reverse().find((it) => it?.type === 'agentMessage' && it.phase !== 'commentary' && typeof it.text === 'string')?.text || '';
        if (turn.status === 'completed') {
          const resolvedText = explicitFinalFromItems || explicitFinalAnswer || unphasedFromItems || unphasedCandidate;
          if (resolvedText && resolvedText !== explicitFinalAnswer) {
            explicitFinalAnswer = resolvedText;
            onAgentMessage?.(resolvedText);
          }
          turnCompleted = true;
          onProgress?.('[turn.completed] ok');
        } else if (turn.status === 'failed') {
          const errText = formatTurnError(turn.error) || 'Turn failed';
          onTurnFailed?.(errText);
        } else if (turn.status === 'interrupted') {
          if (!isUserCancelled?.() && !timedOut && !idleTimedOut && !loopBroken && !reconnectLoopBroken) {
            onTurnFailed?.(formatTurnError(turn.error) || 'Turn interrupted');
          }
        }
        scheduleGracefulShutdown();
      }
    };

    const handleLine = (line) => {
      onRawLine?.(line);
      if (!line.startsWith('{')) {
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
        const entry = pendingRpc.get(msg.id);
        if (!entry) return;
        if (entry.timer) clearTimeout(entry.timer);
        pendingRpc.delete(msg.id);
        if (msg.error) {
          const detail = typeof msg.error?.message === 'string' ? msg.error.message : JSON.stringify(msg.error);
          entry.reject(new Error(`app-server RPC error (${msg.error?.code ?? 'unknown'}): ${detail}`));
        } else {
          // Bind activeThreadId / activeTurnId synchronously before any subsequent line in the same stdout chunk runs.
          if ((entry.method === 'thread/start' || entry.method === 'thread/resume') && typeof msg.result?.thread?.id === 'string') {
            activeThreadId = msg.result.thread.id;
          }
          if (entry.method === 'turn/start' && typeof msg.result?.turn?.id === 'string') {
            activeTurnId = msg.result.turn.id;
          }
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

    const stdoutSplitter = buildLineSplitter(handleLine, undefined, {
      onOversizedLine: (bytes) => {
        oversizedLinesDropped += 1;
        onWarning?.('oversized_event_line_dropped');
        onProgress?.(`[warn] dropped oversized app-server event line (${bytes} bytes)`);
      },
    });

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
      const reportedSandboxes = [
        normalizeReportedSandbox(threadRes?.sandbox),
        normalizeReportedSandbox(threadRes?.thread?.sandbox),
        normalizeReportedSandbox(threadRes?.sandboxPolicy),
      ].filter(Boolean);
      const distinctSandboxes = [...new Set(reportedSandboxes)];
      effectiveSandbox = distinctSandboxes[0] || null;
      if (typeof threadRes?.thread?.ephemeral === 'boolean') threadEphemeral = threadRes.thread.ephemeral;
      if (threadRes?.thread?.path !== undefined) threadPath = threadRes.thread.path;
      reportSessionId?.(tid);

      if (requests.threadParams?.sandbox === 'read-only') {
        const escalated = distinctSandboxes.find((sb) => sb !== 'read-only');
        if (escalated) {
          effectiveSandbox = escalated;
          throw new Error(`Sandbox escalation blocked: requested read-only but server returned ${escalated}`);
        }
        if (distinctSandboxes.length === 0) {
          onWarning?.('read_only_sandbox_unconfirmed');
        }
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

      turnStartRequested = true;
      const turnRes = await callRpc(
        'turn/start',
        { threadId: tid, ...requests.turnParamsBase },
        rpcTimeoutMs,
      );
      if (!activeTurnId && turnRes?.turn?.id) activeTurnId = turnRes.turn.id;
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
