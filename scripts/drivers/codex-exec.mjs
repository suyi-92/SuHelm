import { spawn } from 'node:child_process';
import { buildLineSplitter, prepareLaunch, terminateProcessTree } from '../platform.mjs';
import {
  classifyCodexError,
  formatConfigOverride,
  formatTakeoverCommand,
  formatWindowsSandboxHint,
  isSubagentItemType,
  probeCodexCapabilities,
  probeNoDaemonSupport,
  readCodexDefaults,
  selectCodexBinary,
  validateReadOnlyCodexArgs,
} from './codex-common.mjs';

export function buildCodexExecArgs({
  isResume,
  sessionId,
  cwd,
  isGitRepo,
  resultFile,
  model,
  effort,
  sandbox,
  schemaPath,
  images = [],
  ephemeral = false,
  useNoDaemon = false,
  enables = [],
  disables = [],
  extraArgs = [],
}) {
  const args = [];
  if (useNoDaemon) args.push('--no-daemon');
  args.push('exec', '-C', cwd);
  if (isResume) args.push('resume');

  args.push('--json', '-o', resultFile);

  if (!isGitRepo) {
    args.push('--skip-git-repo-check');
  }
  if (model) {
    args.push('-m', model);
  }
  if (effort) {
    args.push('-c', formatConfigOverride('model_reasoning_effort', effort));
  }

  for (const img of images) {
    args.push(`--image=${img}`);
  }
  if (schemaPath) {
    args.push('--output-schema', schemaPath);
  }
  if (ephemeral) {
    args.push('--ephemeral');
  }
  for (const feat of enables) {
    args.push('--enable', feat);
  }
  for (const feat of disables) {
    args.push('--disable', feat);
  }

  args.push(...extraArgs);

  // Sandbox handling works identically on both `exec` and `exec resume` via `-c`.
  if (sandbox !== 'inherit') {
    args.push('-c', formatConfigOverride('sandbox_mode', sandbox));
  }
  args.push('-c', formatConfigOverride('approval_policy', 'never'));

  if (isResume) {
    args.push(sessionId);
  }
  // Read prompt cleanly from stdin so multiline/Unicode prompts avoid shell quoting limits.
  args.push('-');
  return args;
}

export function runCodexExecTurn({
  binPath,
  execArgs,
  finalPrompt,
  extraEnv = {},
  workingCwd,
  resumeSessionId = null,
  effective,
  cancelSignal,
  isUserCancelled,
  onChildSpawned,
  onRawLine,
  onStderrLine,
  onProgress,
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
  const launch = prepareLaunch(binPath, execArgs, extraEnv);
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
    let activeThreadId = resumeSessionId || null;
    let lastProgressMs = Date.now();
    let reconnectEvents = 0;
    let consecutiveReconnects = 0;
    let lastReconnectError = null;
    let oversizedLinesDropped = 0;
    let idleWarned = false;
    let stderrTail = '';
    let explicitFinalAnswer = '';
    let unphasedCandidate = '';
    let pendingLineHead = '';
    let pendingLineBytes = 0;
    const maxConsecutiveReconnects = Number.isFinite(effective.maxConsecutiveReconnects)
      ? effective.maxConsecutiveReconnects
      : 8;

    let postTurnTimer = null;
    let wallTimer = null;
    let idleCheckInterval = null;
    let confirmationTimer = null;
    let child = null;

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
    };

    const finish = (exitCode, signal, spawnErr = null) => {
      if (settled) return;
      settled = true;
      clearTimers();
      cancelSignal?.removeEventListener('abort', stopChild);
      stdoutSplitter.flush();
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
        titleApplied: null,
        reconnectEvents,
        lastReconnectError,
        oversizedLinesDropped,
        stderrTail,
      });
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
        finish(null, null, new Error('Codex process exit was not confirmed'));
      }, 1500);
    };

    const markTransportProgress = () => {
      lastProgressMs = Date.now();
      idleWarned = false;
    };

    const markProgress = () => {
      lastProgressMs = Date.now();
      consecutiveReconnects = 0;
      idleWarned = false;
    };

    const armPostTurnReaper = () => {
      turnFinalized = true;
      clearBusinessTimers();
      const graceSec = effective.postTurnGraceSeconds > 0 ? effective.postTurnGraceSeconds : 5;
      if (!settled && !confirmationTimer && !postTurnTimer && graceSec > 0 && child?.pid) {
        postTurnTimer = setTimeout(() => {
          if (settled) return;
          postTurnReaped = true;
          onWarning?.(`post_turn_process_reaped_after_${graceSec}s`);
          onProgress?.(`[watchdog] reaping lingering child tree pid=${child.pid}`);
          stopChild();
        }, graceSec * 1000);
        postTurnTimer.unref();
      }
    };

    const handleEventLine = (line) => {
      onRawLine?.(line);

      if (!line.startsWith('{')) {
        markProgress();
        onProgress?.(`[raw] ${line.slice(0, 200)}`);
        return;
      }
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        return;
      }

      const type = typeof obj.type === 'string' ? obj.type : '';
      if (type === 'error') {
        const msg =
          (typeof obj.error?.message === 'string' && obj.error.message) ||
          (typeof obj.message === 'string' && obj.message) ||
          line.slice(0, 300);
        if (/Reconnecting\.\.\.|responseStreamDisconnected|stream disconnected|idle timeout waiting for websocket/i.test(msg)) {
          reconnectEvents += 1;
          consecutiveReconnects += 1;
          lastReconnectError = msg.slice(0, 240);
          onEventError?.(msg);
          if (maxConsecutiveReconnects > 0 && consecutiveReconnects >= maxConsecutiveReconnects && !turnFinalized) {
            reconnectLoopBroken = true;
            onProgress?.(`[breaker] aborting after ${consecutiveReconnects} consecutive reconnect failures`);
            stopChild();
          }
          return;
        }
        onEventError?.(msg);
        return;
      }

      if (type === 'thread.started' && typeof obj.thread_id === 'string') {
        markProgress();
        activeThreadId = obj.thread_id;
        onSessionId?.(activeThreadId);
        return;
      }

      if (type === 'turn.started') {
        markProgress();
        return;
      }

      if (type === 'turn.completed') {
        markProgress();
        if (!explicitFinalAnswer && unphasedCandidate) {
          explicitFinalAnswer = unphasedCandidate;
          onAgentMessage?.(unphasedCandidate);
        }
        turnCompleted = true;
        if (obj.usage && typeof obj.usage === 'object') {
          onUsage?.({
            input_tokens: obj.usage.input_tokens,
            cached_input_tokens: obj.usage.cached_input_tokens,
            output_tokens: obj.usage.output_tokens,
            ...(Number.isSafeInteger(obj.usage.cache_write_input_tokens)
              ? { cache_write_input_tokens: obj.usage.cache_write_input_tokens }
              : {}),
            ...(Number.isSafeInteger(obj.usage.reasoning_output_tokens)
              ? { reasoning_output_tokens: obj.usage.reasoning_output_tokens }
              : {}),
          });
        }
        onProgress?.('[turn.completed] ok');
        armPostTurnReaper();
        return;
      }

      if (type === 'turn.failed') {
        clearBusinessTimers();
        const msg =
          (typeof obj.error?.message === 'string' && obj.error.message) ||
          (typeof obj.message === 'string' && obj.message) ||
          line.slice(0, 300);
        onTurnFailed?.(msg);
        armPostTurnReaper();
        return;
      }

      if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
        markProgress();
        const item = obj.item || {};
        const itemType = String(item.type || 'item');

        if ((itemType === 'agent_message' || itemType === 'agentMessage') && type === 'item.completed' && typeof item.text === 'string') {
          if (item.phase === 'commentary') {
            onProgress?.(`[commentary] ${item.text.slice(0, 140).replace(/\s+/g, ' ')}`);
          } else if (item.phase === 'final_answer') {
            explicitFinalAnswer = item.text;
            onAgentMessage?.(item.text);
          } else {
            unphasedCandidate = item.text;
          }
          return;
        }

        if (itemType === 'reasoning' && typeof item.text === 'string' && type === 'item.completed') {
          onReasoning?.(item.text);
          return;
        }

        if (itemType === 'file_change' && type === 'item.completed' && item.status !== 'failed') {
          const changes = Array.isArray(item.changes) ? item.changes : [];
          const paths = changes
            .map((ch) => ch?.path || ch?.file_path || ch?.file)
            .filter((p) => typeof p === 'string' && p.trim())
            .map((p) => p.trim());
          if (paths.length) onFileChange?.(paths);
          return;
        }

        if (itemType === 'command_execution') {
          const cmd = String(item.command || '');
          const exitCode = typeof item.exit_code === 'number' ? item.exit_code : null;
          if (type === 'item.started') {
            onCommandStarted?.(cmd);
          } else if (type === 'item.completed') {
            const shouldBreak = onCommandCompleted?.({
              command: cmd,
              exitCode,
              aggregatedOutput: String(item.aggregated_output || ''),
            });
            if (shouldBreak && child?.pid) {
              loopBroken = true;
              stopChild();
            }
          }
          return;
        }

        if (isSubagentItemType(itemType)) {
          const detail = item.tool || item.name || item.action || item.status || item.agent_id || itemType;
          onSubagentEvent?.(itemType, String(detail));
        }
      }
    };

    const stdoutSplitter = buildLineSplitter(handleEventLine, undefined, {
      onOversizedLine: (bytes) => {
        oversizedLinesDropped += 1;
        onWarning?.('oversized_event_line_dropped');
        onProgress?.(`[warn] dropped oversized exec event line (${bytes} bytes)`);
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

    cancelSignal?.addEventListener('abort', stopChild, { once: true });

    child.stdout?.on('data', (chunk) => {
      // Only refresh progress on raw partial bytes for non-JSON lines or large (>8KB) streaming JSON lines.
      // Small JSON lines (e.g. reconnect error notifications split across chunks) wait for parsed handleEventLine.
      const str = chunk.toString('utf8');
      const lastNl = str.lastIndexOf('\n');
      if (lastNl === -1) {
        if (pendingLineHead.length < 16) pendingLineHead += str.slice(0, 16 - pendingLineHead.length);
        pendingLineBytes += chunk.length;
        const trimmedHead = pendingLineHead.trimStart();
        if ((trimmedHead && !trimmedHead.startsWith('{')) || pendingLineBytes >= 8192) {
          markTransportProgress();
        }
      } else {
        const tail = str.slice(lastNl + 1);
        pendingLineHead = tail.slice(0, 16);
        pendingLineBytes = Buffer.byteLength(tail, 'utf8');
      }
      stdoutSplitter.push(chunk);
    });

    child.stderr?.setEncoding('utf8').on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-6000);
      for (const l of chunk.split(/\r?\n/)) {
        const t = l.trim();
        if (t) onStderrLine?.(t);
      }
    });

    if (effective.timeoutSeconds > 0) {
      wallTimer = setTimeout(() => {
        timedOut = true;
        onProgress?.(`[timeout] wall limit ${effective.timeoutSeconds}s reached, killing process tree`);
        stopChild();
      }, effective.timeoutSeconds * 1000);
      wallTimer.unref();
    }

    idleCheckInterval = setInterval(() => {
      const idleSec = Math.floor((Date.now() - lastProgressMs) / 1000);
      if (effective.idleTimeoutSeconds > 0 && idleSec >= effective.idleTimeoutSeconds) {
        idleTimedOut = true;
        onProgress?.(`[idle-timeout] no model progress for ${idleSec}s (reconnects=${reconnectEvents}), killing process tree`);
        stopChild();
      } else if (!idleWarned && idleSec >= 600) {
        idleWarned = true;
        onWarning?.(`long_idle_${idleSec}s`);
        onProgress?.(`[warn] idle ${idleSec}s (reconnects=${reconnectEvents}, possible stall or long subagent/build)`);
      }
    }, Math.min(10_000, (effective.idleTimeoutSeconds || 10) * 1000));
    idleCheckInterval.unref();

    child.on('error', (err) => finish(null, null, err));
    child.on('close', (code, signal) => finish(code, signal));

    child.stdin?.on('error', () => {});
    try {
      child.stdin?.write(finalPrompt, 'utf8');
      child.stdin?.end();
    } catch {
      // Handled by error/close.
    }
  });
}

export const codexExecDriver = {
  id: 'codex-exec',
  provider: 'codex',
  backend: 'exec',
  usageScope: 'session',
  discover: selectCodexBinary,
  readDefaults: readCodexDefaults,
  probeCapabilities: probeCodexCapabilities,
  validateInputs({ sandbox, images = [], extraArgs = [] }) {
    if (sandbox === 'read-only') validateReadOnlyCodexArgs(extraArgs);
    for (const img of images) {
      if (img.includes(',')) {
        throw new Error(`Image path must not contain commas (Codex CLI restriction): ${img}`);
      }
    }
  },
  prepare({
    binPath,
    workingCwd,
    isGitRepo,
    isResume,
    resumeSessionId,
    isEphemeral,
    resultFile,
    effective,
    schemaPath,
    finalPrompt,
    images,
    enables,
    disables,
    extraArgs,
  }) {
    const useNoDaemon =
      process.platform === 'win32' &&
      (effective.useNoDaemonOnWindows === true ||
        (effective.useNoDaemonOnWindows === 'auto' && probeNoDaemonSupport(binPath)));
    const args = buildCodexExecArgs({
      isResume,
      sessionId: resumeSessionId,
      cwd: workingCwd,
      isGitRepo,
      resultFile,
      model: effective.model,
      effort: effective.effort,
      sandbox: effective.sandbox,
      schemaPath,
      images,
      ephemeral: isEphemeral,
      useNoDaemon,
      enables,
      disables,
      extraArgs,
    });
    return {
      args,
      useNoDaemon,
      title: null,
      finalPrompt,
      resumeSessionId,
      dryRunDetails: {},
    };
  },
  run({ binPath, prepared, extraEnv, workingCwd, effective, cancelSignal, isUserCancelled, events }) {
    return runCodexExecTurn({
      binPath,
      execArgs: prepared.args,
      finalPrompt: prepared.finalPrompt,
      extraEnv,
      workingCwd,
      resumeSessionId: prepared.resumeSessionId,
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
