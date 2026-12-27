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

export function buildLineSplitter(onLine, maxLineBytes = MAX_LINE_BYTES, { onOversizedLine } = {}) {
  let chunks = [];
  let len = 0;
  let skipping = false;
  let skippedBytes = 0;
  const emit = () => {
    if (skipping) {
      onOversizedLine?.(skippedBytes);
    } else if (len > 0) {
      const line = Buffer.concat(chunks, len).toString('utf8').replace(/\r$/, '');
      if (line.trim()) onLine(line);
    }
    chunks = [];
    len = 0;
    skipping = false;
    skippedBytes = 0;
  };
  return {
    push(buf) {
      let start = 0;
      while (start < buf.length) {
        const nl = buf.indexOf(10, start);
        const end = nl === -1 ? buf.length : nl;
        const piece = buf.subarray(start, end);
        if (!skipping) {
          if (len + piece.length > maxLineBytes) {
            skipping = true;
            skippedBytes = len + piece.length;
            chunks = [];
            len = 0;
          } else {
            chunks.push(piece);
            len += piece.length;
          }
        } else {
          skippedBytes += piece.length;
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

let cachedPwshPath;

export function findPwshExecutable() {
  if (cachedPwshPath !== undefined) return cachedPwshPath;
  if (process.platform !== 'win32') {
    cachedPwshPath = null;
    return null;
  }
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  for (const dir of dirs) {
    const full = path.join(dir, 'pwsh.exe');
    if (isExecutable(full)) {
      cachedPwshPath = full;
      return full;
    }
  }
  cachedPwshPath = null;
  return null;
}

export function decodeProcessOutput(buf) {
  if (!buf || !buf.length) return '';
  // Explicit BOM detection first.
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le').replace(/\0/g, '');
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = buf.subarray(2);
    const evenLen = body.length - (body.length & 1);
    if (evenLen < 2) return '';
    const swapped = Buffer.from(body.subarray(0, evenLen));
    swapped.swap16();
    return swapped.toString('utf16le').replace(/\0/g, '');
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8').replace(/\0/g, '');
  }
  // BOM-less UTF-16LE heuristic (common from wsl.exe): require even byte length and strong odd-NUL density.
  if (buf.length >= 6 && buf.length % 2 === 0) {
    let oddNuls = 0;
    let evenNuls = 0;
    const sampleLen = Math.min(buf.length, 512);
    for (let i = 0; i < sampleLen; i++) {
      if (buf[i] === 0) {
        if (i & 1) oddNuls++;
        else evenNuls++;
      }
    }
    if (oddNuls >= 3 && oddNuls > evenNuls * 4 && oddNuls * 4 >= sampleLen) {
      const decoded = buf.toString('utf16le').replace(/\0/g, '');
      if (!decoded.includes('\uFFFD')) return decoded;
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/\0/g, '');
  } catch {
    if (process.platform === 'win32') {
      try {
        return new TextDecoder('gb18030').decode(buf).replace(/\0/g, '');
      } catch {
        // Fall through to lenient UTF-8.
      }
    }
    return buf.toString('utf8').replace(/\0/g, '');
  }
}

function stripQuotedSegments(command) {
  let out = '';
  let quote = null;
  const isWin = process.platform === 'win32';
  const str = String(command || '');
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (quote === "'" && ch === "'" && str[i + 1] === "'") {
        i++;
        continue;
      }
      if (quote === '"' && ch === '"' && str[i + 1] === '"') {
        i++;
        continue;
      }
      if (quote === '"' && (ch === '`' || (!isWin && ch === '\\')) && i + 1 < str.length) {
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
        out += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
    } else {
      out += ch;
    }
  }
  return out;
}

export function selectVerifyShell(command, requestedShell = 'auto') {
  const pref = String(requestedShell || 'auto').trim().toLowerCase();
  const isWin = process.platform === 'win32';
  if (!isWin) {
    if (pref === 'auto' || pref === 'sh') return { shell: 'sh', program: '/bin/sh' };
    if (pref === 'pwsh') return { shell: 'pwsh', program: 'pwsh' };
    throw new Error(`Unsupported --verify-shell "${pref}" on ${process.platform}. Allowed: auto, sh, pwsh`);
  }
  if (pref === 'cmd') return { shell: 'cmd', program: process.env.ComSpec || 'cmd.exe' };
  if (pref === 'powershell') return { shell: 'powershell', program: 'powershell.exe' };
  if (pref === 'pwsh') return { shell: 'pwsh', program: findPwshExecutable() || 'pwsh.exe' };
  if (pref !== 'auto') {
    throw new Error(`Unsupported --verify-shell "${pref}" on win32. Allowed: auto, pwsh, powershell, cmd`);
  }
  const unquoted = stripQuotedSegments(command).trim();
  if (/^call\s+/i.test(unquoted) || /(?:^|[;&|]\s*)call\s+/i.test(unquoted)) {
    return { shell: 'cmd', program: process.env.ComSpec || 'cmd.exe' };
  }
  if (/(?:&&|\|\|)/.test(unquoted)) {
    const pwsh = findPwshExecutable();
    const looksPowerShell = /\$env:|\b(?:Write-Output|Write-Host|Set-Content|Get-Content|Get-ChildItem|New-Item|Test-Path|Select-Object|Select-String|Start-Sleep|Join-Path|Out-Null)\b|\[Console\]|-LiteralPath\b/i.test(unquoted);
    if (pwsh) return { shell: 'pwsh', program: pwsh };
    if (!looksPowerShell) return { shell: 'cmd', program: process.env.ComSpec || 'cmd.exe' };
  }
  return { shell: 'powershell', program: 'powershell.exe' };
}

export function classifyVerifyFailure(shell, exitCode, timedOut, outputText, stderrText = '') {
  if (timedOut) return 'timeout';
  if (exitCode === 0) return null;
  const diag = String(stderrText || outputText || '');
  if (shell === 'powershell' || shell === 'pwsh') {
    const hasExplicitPsSyntax = /(?:FullyQualifiedErrorId\s*:\s*(?:InvalidEndOfLine|TerminatorExpectedAtEndOfString|MissingEndCurlyBrace|UnexpectedToken|MissingExpressionAfterToken)|^\s*ParserError\s*:|\(call:String\)\s*\[\],\s*CommandNotFoundException|The token '&&' is not a valid statement separator|标记“&&”不是此版本中的有效语句分隔符)/im.test(diag);
    const hasPsContext = /(?:FullyQualifiedErrorId\s*:|CategoryInfo\s*:|At line:\d+|所在位置\s+行:\d+|Line\s*\|\s*$)/im.test(diag);
    const hasPsTokenErr = /\b(?:InvalidEndOfLine|TerminatorExpectedAtEndOfString|MissingEndCurlyBrace|UnexpectedToken)\b/.test(diag);
    if (hasExplicitPsSyntax || (hasPsContext && hasPsTokenErr)) {
      return 'shell_syntax_error';
    }
  }
  return 'test_failed';
}

/**
 * Spawn a cross-platform shell command for outer host verification (--verify-cmd).
 */
export function runHostVerifyCommand(command, cwd, timeoutMs = 600_000, extraEnv = {}, signal, options = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const isWin = process.platform === 'win32';
    let selected;
    try {
      selected = selectVerifyShell(command, options.shell || 'auto');
    } catch (err) {
      resolve({
        command,
        shell: options.shell || 'auto',
        passed: false,
        exitCode: null,
        timedOut: false,
        failureKind: 'spawn_error',
        durationMs: Date.now() - started,
        outputTail: err.message,
      });
      return;
    }
    const utf8 = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); ';
    let spawnArgs;
    const spawnOpts = {
      cwd,
      env: buildChildEnv(process.env, extraEnv),
      detached: !isWin,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    };
    if (selected.shell === 'cmd') {
      spawnArgs = ['/d', '/s', '/c', `"chcp 65001 >nul 2>&1 & ${command}"`];
      spawnOpts.windowsVerbatimArguments = true;
    } else if (selected.shell === 'pwsh' || selected.shell === 'powershell') {
      spawnArgs = ['-NoProfile', '-NonInteractive', '-Command', utf8 + command];
    } else {
      spawnArgs = ['-lc', command];
    }
    const child = spawn(selected.program, spawnArgs, spawnOpts);
    const MAX_CAPTURE = 128 * 1024;
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const pushBounded = (list, chunk, currentBytes) => {
      list.push(chunk);
      let total = currentBytes + chunk.length;
      while (total > MAX_CAPTURE && list.length > 1) {
        const dropped = list.shift();
        total -= dropped.length;
      }
      if (total > MAX_CAPTURE && list.length === 1) {
        list[0] = list[0].subarray(list[0].length - MAX_CAPTURE);
        total = list[0].length;
      }
      return total;
    };
    let timedOut = false;
    let settled = false;
    let confirmTimer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (timer) clearTimeout(timer);
      if (confirmTimer) clearTimeout(confirmTimer);
      resolve(result);
    };

    const safeDecode = (chunks) => {
      const combined = Buffer.concat(chunks);
      try {
        return decodeProcessOutput(combined).trimEnd();
      } catch {
        return combined.toString('utf8').replace(/\0/g, '').trimEnd();
      }
    };

    const mergeOutput = (extra = '') => {
      const out = safeDecode(stdoutChunks);
      const err = safeDecode(stderrChunks);
      return [out, err, extra].filter(Boolean).join('\n--- stderr ---\n');
    };

    const stopVerifyChild = () => {
      if (settled || confirmTimer) return;
      if (child.pid) terminateProcessTree(child.pid, { force: true });
      child.stdout?.destroy();
      child.stderr?.destroy();
      confirmTimer = setTimeout(() => {
        child.unref();
        const merged = mergeOutput('[verify] process exit was not confirmed after termination');
        const outputTail = merged.length > 4000 ? `...(truncated)\n${merged.slice(-4000)}` : merged;
        finish({
          command,
          shell: selected.shell,
          passed: false,
          exitCode: null,
          timedOut,
          failureKind: timedOut ? 'timeout' : 'spawn_error',
          terminationUnconfirmed: true,
          durationMs: Date.now() - started,
          outputTail,
        });
      }, 2000);
    };
    const onAbort = () => stopVerifyChild();
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (c) => {
      stdoutBytes = pushBounded(stdoutChunks, c, stdoutBytes);
    });
    child.stderr?.on('data', (c) => {
      stderrBytes = pushBounded(stderrChunks, c, stderrBytes);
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
        shell: selected.shell,
        passed: false,
        exitCode: null,
        timedOut,
        failureKind: 'spawn_error',
        durationMs: Date.now() - started,
        outputTail: `Failed to spawn verification shell (${selected.shell}): ${err.message}`,
      });
    });

    child.on('close', (code) => {
      const stderrDecoded = safeDecode(stderrChunks);
      const merged = mergeOutput();
      const outputTail = merged.length > 4000 ? `...(truncated)\n${merged.slice(-4000)}` : merged;
      const passed = !timedOut && !signal?.aborted && code === 0;
      finish({
        command,
        shell: selected.shell,
        passed,
        exitCode: code,
        timedOut,
        failureKind: passed ? null : classifyVerifyFailure(selected.shell, code, timedOut, merged, stderrDecoded),
        durationMs: Date.now() - started,
        outputTail,
      });
    });
  });
}
