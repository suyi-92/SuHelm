import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TRANSIENT_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const RETRY_DELAYS_MS = [15, 30, 60, 120, 250, 0];
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export const DEFAULT_USER_CONFIG = {
  binarySource: 'auto', // auto | desktop | cli
  codexBin: '',
  defaultWorker: null, // null -> derived from defaultBackend; e.g. codex-app-server | codex-exec
  defaultBackend: 'app-server', // app-server (Codex Desktop sidebar visible) | exec (lightweight CLI)
  defaultModel: 'inherit',
  defaultEffort: 'inherit',
  defaultWriteSandbox: 'inherit', // inherit | workspace-write | danger-full-access
  timeoutSeconds: 3600,
  hostVerifyTimeoutSeconds: null,
  idleTimeoutSeconds: 0,
  maxBriefChars: 6000,
  maxRepeatFail: 4,
  maxConsecutiveReconnects: 8,
  postTurnGraceSeconds: 20,
  useNoDaemonOnWindows: 'auto', // auto | true | false
  modeDefaults: {
    dev: { model: null, effort: null, sandbox: null },
    audit: { model: null, effort: null, sandbox: 'read-only' },
    'plan-review': { model: null, effort: null, sandbox: 'read-only' },
    review: { model: null, effort: null, sandbox: 'read-only' },
    research: { model: null, effort: null, sandbox: 'read-only' },
  },
};

export function sleepSync(ms) {
  if (ms > 0) Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

export function expandHome(inputPath) {
  if (!inputPath) return inputPath;
  if (inputPath === '~') return os.homedir();
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export function resolveRunsHome() {
  const fromEnv = (process.env.SUHELM_HOME || process.env.CODEX_ORCH_HOME || '').trim();
  if (fromEnv) return path.resolve(expandHome(fromEnv));
  return path.join(os.homedir(), '.suhelm');
}

export function resolveCodexHome() {
  const fromEnv = (process.env.CODEX_HOME || '').trim();
  if (fromEnv) return path.resolve(expandHome(fromEnv));
  return path.join(os.homedir(), '.codex');
}

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

/**
 * Atomic file replacement with Windows EBUSY/EPERM backoff retry.
 */
export function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const tmp = path.join(dir, `.tmp-${process.pid}-${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    for (const delay of RETRY_DELAYS_MS) {
      try {
        fs.renameSync(tmp, filePath);
        return;
      } catch (err) {
        if (!delay || !TRANSIENT_FS_CODES.has(err?.code)) throw err;
        sleepSync(delay);
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    } catch {
      // Ignore cleanup race.
    }
  }
}

export function writeJsonAtomic(filePath, data) {
  writeFileAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

export function readJsonStrictForUpdate(filePath, fallbackOnEnoent = {}) {
  for (const delay of RETRY_DELAYS_MS) {
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return fallbackOnEnoent;
      if (!delay || !TRANSIENT_FS_CODES.has(err.code)) throw err;
      sleepSync(delay);
    }
  }
}

export const readJsonStrict = readJsonStrictForUpdate;

export function readJsonSoft(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function loadUserConfig(runsHome = resolveRunsHome()) {
  const configPath = path.join(runsHome, 'config.json');
  const raw = readJsonStrict(configPath, {});
  const mergedModes = {};
  for (const [mode, defaults] of Object.entries(DEFAULT_USER_CONFIG.modeDefaults)) {
    mergedModes[mode] = {
      ...defaults,
      ...(raw?.modeDefaults?.[mode] || {}),
    };
  }
  const merged = {
    ...DEFAULT_USER_CONFIG,
    ...raw,
    modeDefaults: mergedModes,
  };
  // Environment variable overrides (SUHELM_* preferred, CODEX_ORCH_* retained for compatibility).
  const envVal = (primary, legacy) => (process.env[primary] ?? process.env[legacy] ?? '').trim();
  if (envVal('SUHELM_BINARY_SOURCE', 'CODEX_ORCH_BINARY_SOURCE')) {
    merged.binarySource = envVal('SUHELM_BINARY_SOURCE', 'CODEX_ORCH_BINARY_SOURCE').toLowerCase();
  }
  if (envVal('SUHELM_CODEX_BIN', 'CODEX_ORCH_CODEX_BIN')) {
    merged.codexBin = envVal('SUHELM_CODEX_BIN', 'CODEX_ORCH_CODEX_BIN');
  }
  if (envVal('SUHELM_WORKER', 'CODEX_ORCH_WORKER')) {
    merged.defaultWorker = envVal('SUHELM_WORKER', 'CODEX_ORCH_WORKER').toLowerCase();
  }
  if (envVal('SUHELM_BACKEND', 'CODEX_ORCH_BACKEND')) {
    merged.defaultBackend = envVal('SUHELM_BACKEND', 'CODEX_ORCH_BACKEND').toLowerCase();
  }
  if (envVal('SUHELM_MODEL', 'CODEX_ORCH_MODEL')) {
    merged.defaultModel = envVal('SUHELM_MODEL', 'CODEX_ORCH_MODEL');
  }
  if (envVal('SUHELM_EFFORT', 'CODEX_ORCH_EFFORT')) {
    merged.defaultEffort = envVal('SUHELM_EFFORT', 'CODEX_ORCH_EFFORT');
  }
  if (envVal('SUHELM_WRITE_SANDBOX', 'CODEX_ORCH_WRITE_SANDBOX')) {
    merged.defaultWriteSandbox = envVal('SUHELM_WRITE_SANDBOX', 'CODEX_ORCH_WRITE_SANDBOX');
  }
  if (envVal('SUHELM_VERIFY_TIMEOUT_SECONDS', 'CODEX_ORCH_VERIFY_TIMEOUT_SECONDS')) {
    const v = Number(envVal('SUHELM_VERIFY_TIMEOUT_SECONDS', 'CODEX_ORCH_VERIFY_TIMEOUT_SECONDS'));
    if (Number.isFinite(v) && v >= 0) merged.hostVerifyTimeoutSeconds = v;
  }
  return { config: merged, configPath, exists: fs.existsSync(configPath) };
}

function* tomlLines(content) {
  let quote = '';
  let line = '';
  for (const raw of content.split(/\r?\n/)) {
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i];
      if (!quote && c === '#') break;
      if (quote.startsWith('"') && c === '\\') {
        line += raw.slice(i, i + 2);
        i++;
      } else if (quote && raw.startsWith(quote, i)) {
        line += quote;
        i += quote.length - 1;
        quote = '';
      } else if (!quote && (c === '"' || c === "'")) {
        quote = raw.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
        line += quote;
        i += quote.length - 1;
      } else {
        line += c;
      }
    }
    if (quote.length === 3) {
      line += '\n';
    } else {
      if (!quote && line.trim()) yield line.trim();
      line = quote = '';
    }
  }
}

export function readCodexConfigNonSensitive() {
  const codexHome = resolveCodexHome();
  const configPath = path.join(codexHome, 'config.toml');
  const result = {
    path: configPath,
    exists: false,
    model: undefined,
    model_reasoning_effort: undefined,
    sandbox_mode: undefined,
    approval_policy: undefined,
    max_concurrent_threads_per_session: undefined,
  };
  if (!fs.existsSync(configPath)) return result;
  result.exists = true;

  let content = '';
  try {
    content = fs.readFileSync(configPath, 'utf8');
  } catch {
    return result;
  }

  let currentSection = '';
  const allowedTop = new Set(['model', 'model_reasoning_effort', 'sandbox_mode', 'approval_policy']);

  for (const line of tomlLines(content)) {
    const secMatch = /^\[(.+)\]$/.exec(line);
    if (secMatch) {
      currentSection = secMatch[1].trim();
      continue;
    }
    const kvMatch = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/s.exec(line);
    if (!kvMatch) continue;
    const key = kvMatch[1];
    const val = kvMatch[2].trim().replace(/^("""|'''|"|')([\s\S]*)\1$/, '$2').trim();

    if (!currentSection && allowedTop.has(key)) {
      result[key] = val;
    } else if (currentSection === 'agents' && key === 'max_concurrent_threads_per_session') {
      const n = Number(val);
      if (Number.isFinite(n)) result.max_concurrent_threads_per_session = n;
    }
  }
  return result;
}

export function probeProcessStatus(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return 'dead';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (err) {
    return err?.code === 'EPERM' ? 'eperm' : 'dead';
  }
}

export function isProcessAlive(pid) {
  return probeProcessStatus(pid) !== 'dead';
}

function normalizeProcName(name) {
  return String(name || '').trim().toLowerCase().replace(/\.exe$/, '');
}

function readLinuxBootTimeMs() {
  try {
    const text = fs.readFileSync('/proc/stat', 'utf8');
    const m = text.match(/^btime\s+(\d+)/m);
    return m ? Number(m[1]) * 1000 : null;
  } catch {
    return null;
  }
}

export function probeProcessIdentity(pid, timeoutMs = 3000) {
  if (!Number.isInteger(pid) || pid <= 0) return { exists: false };
  const boundedTimeout = Math.max(200, Math.min(3000, Number.isFinite(timeoutMs) ? timeoutMs : 3000));
  try {
    if (process.platform === 'linux') {
      const comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
      let startMs = null;
      try {
        const statText = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const rparen = statText.lastIndexOf(')');
        if (rparen !== -1) {
          const rest = statText.slice(rparen + 2).trim().split(/\s+/);
          // Field 22 (starttime in clock ticks since boot) is index 19 after field 2 (comm).
          const ticks = Number(rest[19]);
          const btimeMs = readLinuxBootTimeMs();
          if (Number.isFinite(ticks) && ticks >= 0 && Number.isFinite(btimeMs)) {
            startMs = Math.round(btimeMs + (ticks / 100) * 1000);
          }
        }
      } catch {
        // Leave startMs null if /proc/<pid>/stat cannot be parsed.
      }
      return { exists: true, name: comm, startMs };
    }
    if (process.platform === 'win32') {
      const psCmd = `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if (-not $p) { 'NOT_FOUND' } else { $st = $null; try { $st = [int64]([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() } catch {}; [pscustomobject]@{ name = $p.ProcessName; startMs = $st } | ConvertTo-Json -Compress }`;
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
        windowsHide: true,
        timeout: boundedTimeout,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (!out) return null;
      if (out === 'NOT_FOUND') {
        return probeProcessStatus(pid) === 'dead' ? { exists: false } : null;
      }
      const parsed = JSON.parse(out);
      return {
        exists: true,
        name: typeof parsed.name === 'string' ? parsed.name : '',
        startMs: Number.isFinite(parsed.startMs) ? parsed.startMs : null,
      };
    }
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'lstart=,comm='], {
      windowsHide: true,
      timeout: boundedTimeout,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!out) {
      return probeProcessStatus(pid) === 'dead' ? { exists: false } : null;
    }
    // lstart format: "Sun Dec 27 19:00:00 2026" (5 whitespace-separated tokens), followed by comm (which may contain spaces).
    const m = out.match(/^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.+)$/);
    if (!m) return null;
    const startMs = Date.parse(m[1]);
    return {
      exists: true,
      name: path.basename(m[2].trim()),
      startMs: Number.isFinite(startMs) ? startMs : null,
    };
  } catch (err) {
    if (err?.code === 'ENOENT' && process.platform === 'linux') {
      return probeProcessStatus(pid) === 'dead' ? { exists: false } : null;
    }
    return null;
  }
}

function inspectLockStale(lockPath, staleMs, probeBudgetMs = 3000) {
  const stat = fs.statSync(lockPath);
  let existing;
  try {
    existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
  }
  const hasOwner = Number.isInteger(existing?.pid) && existing.pid > 0;
  const holder = hasOwner ? `pid=${existing.pid} (${existing.label || 'busy'})` : 'unknown holder';
  const createdMs = Number.isFinite(existing?.createdMs) ? existing.createdMs : stat.mtimeMs;
  const ageMs = Date.now() - createdMs;
  let stale = false;
  if (!hasOwner) {
    stale = Date.now() - stat.mtimeMs >= Math.max(1000, Math.min(staleMs, 2000));
  } else {
    const status = probeProcessStatus(existing.pid);
    if (status === 'dead') {
      stale = true;
    } else if (existing.pid !== process.pid && ageMs >= Math.max(staleMs, 1000)) {
      // Never steal a lock from a verified live holder purely due to lock age.
      // Only recover when OS process identity proves the original holder exited or the PID was recycled.
      const identity = probeProcessIdentity(existing.pid, probeBudgetMs);
      if (identity?.exists === false) {
        stale = true;
      } else if (identity?.exists === true) {
        const expectedName = normalizeProcName(existing.processName);
        const actualName = normalizeProcName(identity.name);
        if (expectedName && actualName && expectedName !== actualName) {
          stale = true;
        } else if (Number.isFinite(identity.startMs) && identity.startMs > createdMs + 10_000) {
          stale = true;
        } else if (
          Number.isFinite(identity.startMs) &&
          Number.isFinite(existing.processStartMs) &&
          Math.abs(identity.startMs - existing.processStartMs) > 60_000
        ) {
          stale = true;
        }
      }
    }
  }
  return { stat, holder, stale, existing };
}

export function inspectLockOwner(lockPath, staleMs = 60_000) {
  try {
    const info = inspectLockStale(lockPath, staleMs);
    const pid = Number.isInteger(info.existing?.pid) && info.existing.pid > 0 ? info.existing.pid : null;
    const alive = !info.stale && pid !== null && isProcessAlive(pid);
    return {
      exists: true,
      alive,
      stale: info.stale,
      pid,
      label: typeof info.existing?.label === 'string' ? info.existing.label : null,
      token: typeof info.existing?.token === 'string' ? info.existing.token : null,
    };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { exists: false, alive: false, stale: false, pid: null, label: null, token: null };
    }
    // Fail conservatively when a lock file exists but cannot be inspected (e.g., EPERM/EBUSY).
    return { exists: true, alive: true, stale: false, unknown: true, pid: null, label: null, token: null };
  }
}

/**
 * Cross-platform lock file with serialized stale PID recovery (fails closed on stuck recovery guard).
 */
export function acquireFileLock(lockPath, { waitMs = 10_000, staleMs = 60_000, label = 'lock' } = {}) {
  ensureDir(path.dirname(lockPath));
  const deadline = Date.now() + waitMs;
  const token = `${process.pid}-${crypto.randomUUID()}`;
  const nowMs = Date.now();
  const payload = JSON.stringify({
    pid: process.pid,
    processName: path.basename(process.execPath),
    processStartMs: Math.round(nowMs - process.uptime() * 1000),
    token,
    label,
    createdAt: new Date(nowMs).toISOString(),
    createdMs: nowMs,
  });
  const recoverPath = `${lockPath}.recover`;
  const makeHandle = () => ({
    path: lockPath,
    release() {
      try {
        const current = readJsonStrictForUpdate(lockPath, null);
        if (current?.token === token) {
          fs.rmSync(lockPath, { force: true });
        }
      } catch {
        // Best-effort unlock.
      }
    },
  });

  let holder = 'unknown holder';
  let staleAttempted = false;
  do {
    try {
      fs.writeFileSync(lockPath, payload, { flag: 'wx', encoding: 'utf8' });
      return makeHandle();
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }
    let retryImmediately = false;
    try {
      const remainingBudget = Math.max(200, Math.min(3000, waitMs > 0 ? deadline - Date.now() : 3000));
      const info = inspectLockStale(lockPath, staleMs, remainingBudget);
      holder = info.holder;
      if (info.stale && (!staleAttempted || Date.now() < deadline)) {
        staleAttempted = true;
        // Exclusive recovery guard: never auto-delete an existing .recover guard to avoid recursive race.
        let gotGuard = false;
        try {
          fs.writeFileSync(recoverPath, JSON.stringify({ pid: process.pid, createdMs: Date.now() }), { flag: 'wx', encoding: 'utf8' });
          gotGuard = true;
        } catch (guardErr) {
          if (guardErr?.code === 'EEXIST') {
            holder = `recovery guard ${path.basename(recoverPath)}`;
          } else if (!TRANSIENT_FS_CODES.has(guardErr?.code)) {
            throw guardErr;
          }
        }
        if (gotGuard) {
          try {
            const recheckBudget = Math.max(200, Math.min(3000, waitMs > 0 ? deadline - Date.now() : 3000));
            const recheck = inspectLockStale(lockPath, staleMs, recheckBudget);
            holder = recheck.holder;
            if (recheck.stale) {
              fs.rmSync(lockPath);
              retryImmediately = true;
            }
          } finally {
            try {
              fs.rmSync(recoverPath, { force: true });
            } catch {
              // Ignore guard cleanup race.
            }
          }
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT' && !TRANSIENT_FS_CODES.has(err.code)) throw err;
    }
    if (retryImmediately) {
      try {
        fs.writeFileSync(lockPath, payload, { flag: 'wx', encoding: 'utf8' });
        return makeHandle();
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
      }
    }
    sleepSync(Math.min(80, deadline - Date.now()));
  } while (Date.now() < deadline);
  throw new Error(`Failed to acquire ${label} lock at ${lockPath} within ${waitMs}ms (held by ${holder})`);
}

export function normalizePathKey(p) {
  const resolved = path.resolve(p);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync.native(resolved);
  } catch {
    // Non-existent path: keep resolved.
  }
  const normalized = canonical.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function hashKey(text) {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export function generateJobId(mode = 'run') {
  const now = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const ts =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = crypto.randomBytes(3).toString('hex');
  const safeMode = String(mode).replace(/[^a-z0-9-]/gi, '').slice(0, 12) || 'run';
  return `${ts}-${safeMode}-${rand}`;
}

function avoidSplitSurrogate(str, idx) {
  if (idx <= 0 || idx >= str.length) return idx;
  const code = str.charCodeAt(idx - 1);
  if (code >= 0xd800 && code <= 0xdbff) return idx - 1;
  return idx;
}

/**
 * Truncate text cleanly at Markdown paragraph / code-fence / table boundaries without cutting UTF-16 surrogates.
 */
export function truncateMarkdownSafe(text, maxChars = 6000) {
  const str = String(text ?? '');
  const totalChars = str.length;
  if (totalChars <= maxChars) {
    return { text: str, truncated: false, totalChars, nextOffset: null };
  }

  const limit = Math.max(0, Math.trunc(maxChars) || 0);
  let cut = avoidSplitSurrogate(str, limit);
  let fence = null;
  let paragraph = -1;
  let newline = -1;
  let start = 0;
  for (const line of str.slice(0, cut).split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.replace(/\r$/, ''));
    if (marker) {
      const [, run, rest] = marker;
      if (!fence) {
        fence = { run, start, headerEnd: start + line.length };
      } else if (run.startsWith(fence.run) && !rest.trim() && (start + line.length < cut || /^\s*$/.test(str.slice(cut).split('\n', 1)[0]))) {
        fence = null;
      }
    }
    if (!fence && start + line.length < cut) {
      newline = start + line.length;
      if (!line.trim()) paragraph = newline;
    }
    start += line.length + 1;
  }

  let suffix = '';
  if (fence) {
    const close = '\n' + fence.run;
    if (fence.start > limit * 0.4 || limit - close.length < fence.headerEnd) {
      cut = fence.start;
    } else {
      cut = avoidSplitSurrogate(str, limit - close.length);
      suffix = close;
    }
  } else if (paragraph > limit * 0.6) {
    cut = paragraph;
  } else if (newline > limit * 0.7) {
    cut = newline;
  }
  const head = str.slice(0, cut) + suffix;
  return {
    text: head,
    truncated: true,
    totalChars,
    nextOffset: cut,
  };
}

export function paginateText(text, offset = 0, maxChars = 60_000) {
  const str = String(text ?? '');
  const totalChars = str.length;
  const start = avoidSplitSurrogate(str, Math.max(0, Math.min(totalChars, Math.trunc(offset) || 0)));
  const limit = Math.max(1, Math.min(200_000, Math.trunc(maxChars) || 1));
  if (start >= totalChars) {
    return { content: '', offset: start, totalChars, truncated: false, nextOffset: null };
  }
  let end = avoidSplitSurrogate(str, Math.min(totalChars, start + limit));
  if (end <= start) {
    // Guarantee forward progress across a 2-unit UTF-16 surrogate pair even when limit === 1.
    const code = str.charCodeAt(start);
    end = Math.min(totalChars, start + (code >= 0xd800 && code <= 0xdbff ? 2 : 1));
  }
  const content = str.slice(start, end);
  return {
    content,
    offset: start,
    totalChars,
    truncated: end < totalChars,
    nextOffset: end < totalChars ? end : null,
  };
}

const SEMVER = /(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?/;

export function parseSemver(versionText) {
  const m = SEMVER.exec(String(versionText || ''));
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareSemver(a, b) {
  const va = parseSemver(a);
  const vb = parseSemver(b);
  if (!va && !vb) return 0;
  if (!va) return -1;
  if (!vb) return 1;
  for (let i = 0; i < 3; i++) {
    if (va[i] !== vb[i]) return va[i] - vb[i];
  }
  const left = SEMVER.exec(a)[4]?.split('.');
  const right = SEMVER.exec(b)[4]?.split('.');
  if (!left || !right) return Number(!left) - Number(!right);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const x = left[i], y = right[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}
