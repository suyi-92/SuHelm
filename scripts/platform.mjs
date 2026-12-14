import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Strip parent/host session variables that could cause nested IDE/agent interference.
const STRIP_ENV_KEYS = new Set([
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CODEX_THREAD_ID',
  'CODEX_SANDBOX_NETWORK_DISABLED',
  'AGENT_BRIDGE_CLIENT_KIND',
  'AGENT_BRIDGE_CLIENT_SESSION_ID',
]);

export const MAX_LINE_BYTES = 32 * 1024 * 1024;

export function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function isExecutable(filePath) {
  if (!isFile(filePath)) return false;
  if (process.platform === 'win32') {
    return /\.(exe|cmd|bat|com)$/i.test(filePath);
  }
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function canonicalKey(filePath) {
  let resolved = path.resolve(filePath);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // Fallback to path.resolve.
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function buildChildEnv(baseEnv = process.env, extraEnv = {}) {
  const env = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (STRIP_ENV_KEYS.has(k)) continue;
    env[k] = v;
  }
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v !== undefined && v !== null) env[k] = String(v);
  }
  return env;
}

/**
 * Unwrap npm/pnpm generated Windows .cmd shims so Node runs the JS CLI directly
 * without cmd.exe quoting/metacharacter corruption.
 */
export function parseWindowsNodeCmdShim(binDir, content) {
  const match = content.match(/"%(?:~dp0|dp0%)\\?([^"\r\n]+\.(?:c|m)?js)"\s+%\*/i);
  if (!match) return null;
  const scriptPath = path.resolve(binDir, match[1].replace(/[\\/]+/g, path.sep));
  if (!isFile(scriptPath)) return null;
  const siblingNode = path.join(binDir, 'node.exe');
  const nodeExe = isFile(siblingNode) ? siblingNode : process.execPath;
  return { program: nodeExe, prefixArgs: [scriptPath] };
}

export function resolveLaunchTarget(binPath) {
  const resolved = path.resolve(binPath);
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved)) {
    try {
      const unwrapped = parseWindowsNodeCmdShim(path.dirname(resolved), fs.readFileSync(resolved, 'utf8'));
      if (unwrapped) return unwrapped;
    } catch {
      // Fall through to cmd.exe wrapper.
    }
    return { program: process.env.ComSpec || 'cmd.exe', prefixArgs: ['/d', '/s', '/c', resolved], isBatch: true };
  }
  return { program: resolved, prefixArgs: [] };
}

export function prepareLaunch(binPath, args, extraEnv = {}) {
  const target = resolveLaunchTarget(binPath);
  const env = buildChildEnv(process.env, extraEnv);
  if (target.isBatch) {
    const wrapper = target.prefixArgs[3];
    if ([wrapper, ...args].some((a) => /["\r\n]/.test(a))) {
      throw new Error('Windows batch launcher arguments cannot contain double quotes or newlines');
    }
    const quotedArgs = args.map((a) => (!a || /[\s&()<>|^,;=]/.test(a) ? `"${a}"` : a));
    env.CODEX_ORCH_CMD_LINE = [`"${wrapper}"`, ...quotedArgs].join(' ');
    return {
      program: target.program,
      args: ['/d', '/s', '/v:off', '/c', '"%CODEX_ORCH_CMD_LINE%"'],
      options: { env, windowsVerbatimArguments: true },
    };
  }
  return {
    program: target.program,
    args: [...target.prefixArgs, ...args],
    options: { env },
  };
}

export function probeBinaryOutput(binPath, args, timeoutMs = 5000) {
  const launch = prepareLaunch(binPath, args);
  return execFileSync(launch.program, launch.args, {
    ...launch.options,
    timeout: timeoutMs,
    windowsHide: true,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function buildLineSplitter(onLine, maxLineBytes = MAX_LINE_BYTES) {
  let chunks = [];
  let len = 0;
  let skipping = false;
  const emit = () => {
    if (!skipping && len > 0) {
      const line = Buffer.concat(chunks, len).toString('utf8').replace(/\r$/, '');
      if (line.trim()) onLine(line);
    }
    chunks = [];
    len = 0;
    skipping = false;
  };
  return {
    push(buf) {
      let start = 0;
      while (start < buf.length) {
        const nl = buf.indexOf(10, start);
        const end = nl === -1 ? buf.length : nl;
        if (!skipping) {
          const piece = buf.subarray(start, end);
          if (len + piece.length > maxLineBytes) {
            skipping = true;
            chunks = [];
            len = 0;
          } else {
            chunks.push(piece);
            len += piece.length;
          }
        }
        if (nl === -1) break;
        emit();
        start = end + 1;
      }
    },
    flush() {
      emit();
    },
  };
}

/**
 * Terminate a child process and all of its descendants on Windows, macOS, and Linux.
 */
export function terminateProcessTree(pid, { force = false } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      const args = ['/PID', String(pid), '/T'];
      if (force) args.push('/F');
      execFileSync('taskkill', args, {
        windowsHide: true,
        timeout: 5000,
        stdio: 'ignore',
      });
      return;
    } catch {
      if (!force) {
        try {
          execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
            windowsHide: true,
            timeout: 5000,
            stdio: 'ignore',
          });
          return;
        } catch {
          // Process may have already exited.
        }
      }
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
      return;
    }
  }

  const sig = force ? 'SIGKILL' : 'SIGTERM';
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      // Already gone.
    }
  }
}

/**
 * Spawn a cross-platform shell command for outer host verification (--verify-cmd).
 */
export function runHostVerifyCommand(command, cwd, timeoutMs = 600_000, extraEnv = {}, signal) {
  return new Promise((resolve) => {
    const started = Date.now();
    const isWin = process.platform === 'win32';
    const utf8 = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); ';
    const child = spawn(isWin ? 'powershell.exe' : '/bin/sh',
      isWin ? ['-NoProfile', '-NonInteractive', '-Command', utf8 + command] : ['-lc', command], {
        cwd,
        env: buildChildEnv(process.env, extraEnv),
        detached: !isWin,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let confirmTimer = null;
    const MAX_CAPTURE = 128 * 1024;
    const appendBounded = (buf, chunk) => {
      const combined = buf + chunk;
      return combined.length > MAX_CAPTURE ? combined.slice(-MAX_CAPTURE) : combined;
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (timer) clearTimeout(timer);
      if (confirmTimer) clearTimeout(confirmTimer);
      resolve(result);
    };

    const stopVerifyChild = () => {
      if (settled || confirmTimer) return;
      if (child.pid) terminateProcessTree(child.pid, { force: true });
      child.stdout?.destroy();
      child.stderr?.destroy();
      confirmTimer = setTimeout(() => {
        child.unref();
        const merged = [stdout.trimEnd(), stderr.trimEnd(), '[verify] process exit was not confirmed after termination']
          .filter(Boolean)
          .join('\n--- stderr ---\n');
        const outputTail = merged.length > 4000 ? `...(truncated)\n${merged.slice(-4000)}` : merged;
        finish({
          command,
          passed: false,
          exitCode: null,
          timedOut,
          terminationUnconfirmed: true,
          durationMs: Date.now() - started,
          outputTail,
        });
      }, 2000);
    };
    const onAbort = () => stopVerifyChild();
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.setEncoding('utf8').on('data', (c) => {
      stdout = appendBounded(stdout, c);
    });
    child.stderr?.setEncoding('utf8').on('data', (c) => {
      stderr = appendBounded(stderr, c);
    });

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          stopVerifyChild();
        }, timeoutMs)
      : null;

    child.on('error', (err) => {
      finish({
        command,
        passed: false,
        exitCode: null,
        timedOut,
        durationMs: Date.now() - started,
        outputTail: `Failed to spawn verification shell: ${err.message}`,
      });
    });

    child.on('close', (code) => {
      const merged = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join('\n--- stderr ---\n');
      const outputTail = merged.length > 4000 ? `...(truncated)\n${merged.slice(-4000)}` : merged;
      finish({
        command,
        passed: !timedOut && !signal?.aborted && code === 0,
        exitCode: code,
        timedOut,
        durationMs: Date.now() - started,
        outputTail,
      });
    });
  });
}
