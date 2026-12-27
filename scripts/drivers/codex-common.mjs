import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareSemver, expandHome, readCodexConfigNonSensitive } from '../format-utils.mjs';
import { canonicalKey, isExecutable, isFile, probeBinaryOutput } from '../platform.mjs';

const noDaemonCache = new Map();
const appServerCache = new Map();

const READ_ONLY_FORBIDDEN_FLAGS = new Set([
  '--dangerously-bypass-approvals-and-sandbox',
  '--yolo',
  '--full-auto',
  '--approve-for-me',
]);

const RATE_LIMIT_RE = /\b(?:http\s*)?429\b|\b(?:rate|usage)[_\s-]?limit(?:ed|s|[_-]exceeded)?\b|\b(?:rateLimitExceeded|usageLimitExceeded)\b/i;
const AUTH_RE = /\b401\b|\b(?:unauthorized|invalid[_\s-]?api[_\s-]?key|auth(?:entication)?[_\s-]?(?:error|failed)|token[_\s-]?expired)\b/i;
const QUOTA_RE = /\b(?:quota[_\s-]?(?:exceeded|exhausted)|insufficient[_\s-]?quota|billing|sessionBudgetExceeded|(?:apiKey|project|organization)SpendLimitExceeded)\b/i;
const DAYBREAK_REFUSAL_RE = /flagged for possible cybersecurity risk|apply for Daybreak access|cyber permissive safeguards/i;
const POLICY_CODE_RE = /(?<![A-Za-z0-9_])(?:content_policy_violation|policy_violation|safety_refusal)(?![A-Za-z0-9_])(?!["']?\s*[:=]\s*(?:0|false)\b)/i;
const ACTIVE_WRITER_RE = /already has an active writer/i;
const NO_ROLLOUT_RE = /no rollout found for thread id/i;

export function isSubagentItemType(itemType) {
  const t = String(itemType || '');
  if (!t || t === 'agentMessage' || t === 'agent_message') return false;
  return (
    t === 'collabAgentToolCall' ||
    t === 'collab_agent_tool_call' ||
    t === 'subAgentActivity' ||
    t === 'sub_agent_activity' ||
    /(?:subagent|collab|spawn)/i.test(t)
  );
}

export function classifyCodexError(input) {
  const candidates = Array.isArray(input) ? input : [input];
  for (const raw of candidates) {
    const message = String(raw || '');
    if (!message) continue;
    if (DAYBREAK_REFUSAL_RE.test(message)) return 'policy_refusal';
    if (ACTIVE_WRITER_RE.test(message)) return 'thread_active_writer';
    if (NO_ROLLOUT_RE.test(message)) return 'missing_rollout';
    if (AUTH_RE.test(message)) return 'auth_error';
    if (POLICY_CODE_RE.test(message)) return 'policy_refusal';
    if (QUOTA_RE.test(message)) return 'quota_exhausted';
    if (RATE_LIMIT_RE.test(message)) return 'rate_limit';
  }
  return null;
}

export function validateReadOnlyCodexArgs(extraArgs = []) {
  for (let i = 0; i < extraArgs.length; i++) {
    const arg = extraArgs[i];
    if (arg === '--' || READ_ONLY_FORBIDDEN_FLAGS.has(arg.split('=')[0]) || /^(?:-s|--sandbox(?:=|$))/.test(arg)) {
      throw new Error('Sandbox overrides require --mode dev');
    }
    if (/^(?:-c|--config(?:=|$))/.test(arg)) {
      const value = arg === '-c' || arg === '--config' ? extraArgs[i + 1] : arg.replace(/^(?:-c=?|--config=)/, '');
      if (!value || /^\s*["']?(?:sandbox|approval_policy|permissions)/i.test(value)) {
        throw new Error('Permission overrides require --mode dev');
      }
    }
  }
}

export function formatConfigOverride(key, value) {
  const str = String(value);
  // Codex `-c` treats unquoted non-TOML safe tokens as literal strings, keeping plain Windows .cmd/.bat wrappers quote-free.
  return /^[A-Za-z0-9._-]+$/.test(str) ? `${key}=${str}` : `${key}=${JSON.stringify(str)}`;
}

export const probeCodexOutput = probeBinaryOutput;

export function probeVersion(binPath) {
  try {
    const out = probeBinaryOutput(binPath, ['--version'], 5000);
    return out.trim().split(/\r?\n/)[0]?.trim() || null;
  } catch {
    return null;
  }
}

export function probeNoDaemonSupport(binPath) {
  const key = canonicalKey(binPath);
  if (noDaemonCache.has(key)) return noDaemonCache.get(key);
  try {
    const help = probeBinaryOutput(binPath, ['--help'], 5000);
    const supported = /(?:^|\s)--no-daemon(?:\s|,|$)/.test(help);
    noDaemonCache.set(key, supported);
    return supported;
  } catch {
    return false;
  }
}

export function probeAppServerSupport(binPath) {
  const key = canonicalKey(binPath);
  if (appServerCache.has(key)) return appServerCache.get(key);
  try {
    const help = probeBinaryOutput(binPath, ['app-server', '--help'], 5000);
    const supported = /--listen|--stdio|app server/i.test(help);
    appServerCache.set(key, supported);
    return supported;
  } catch {
    return false;
  }
}

function isDesktopBinaryLocation(filePath) {
  const key = canonicalKey(filePath);
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const desktopRoot = canonicalKey(path.join(localAppData, 'OpenAI', 'Codex', 'bin'));
    return key === desktopRoot || key.startsWith(`${desktopRoot}\\`) || key.startsWith(`${desktopRoot}/`);
  }
  if (process.platform === 'darwin') {
    return key.includes('/codex.app/contents/resources/');
  }
  return key.startsWith('/opt/codex/') || key.includes('/.local/share/openai/codex/bin/');
}

function collectPathCandidates() {
  const candidates = [];
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    // Official standalone Codex CLI installer directory (install.ps1) belongs to 'cli', not 'desktop'.
    const standaloneDir = path.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin');
    if (!dirs.some((d) => d.toLowerCase() === standaloneDir.toLowerCase())) {
      dirs.push(standaloneDir);
    }
  } else {
    const home = os.homedir();
    for (const extra of [
      path.join(home, '.local', 'bin'),
      path.join(home, '.npm-global', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
    ]) {
      if (!dirs.includes(extra)) dirs.push(extra);
    }
  }

  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex.bat'] : ['codex'];
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (isExecutable(full)) {
        const isDesktop = isDesktopBinaryLocation(full);
        const origin = isDesktop
          ? 'desktop_on_path'
          : process.platform === 'win32' && /[/\\]Programs[/\\]OpenAI[/\\]Codex[/\\]bin$/i.test(dir)
            ? 'standalone_cli_dir'
            : 'path';
        candidates.push({ path: full, source: isDesktop ? 'desktop' : 'cli', origin });
      }
    }
  }
  return candidates;
}

function collectDesktopCandidates() {
  const candidates = [];
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const desktopBinRoot = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
    if (fs.existsSync(desktopBinRoot)) {
      const direct = path.join(desktopBinRoot, 'codex.exe');
      if (isFile(direct)) candidates.push({ path: direct, source: 'desktop', origin: 'desktop_cache_dir' });
      try {
        for (const entry of fs.readdirSync(desktopBinRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const nested = path.join(desktopBinRoot, entry.name, 'codex.exe');
          if (isFile(nested)) candidates.push({ path: nested, source: 'desktop', origin: 'desktop_cache_dir' });
        }
      } catch {
        // Ignore unreadable subdirs.
      }
    }
  } else if (process.platform === 'darwin') {
    for (const p of [
      '/Applications/Codex.app/Contents/Resources/codex',
      path.join(os.homedir(), 'Applications', 'Codex.app', 'Contents/Resources', 'codex'),
    ]) {
      if (isExecutable(p)) candidates.push({ path: p, source: 'desktop', origin: 'desktop_app_bundle' });
    }
  } else {
    for (const p of [
      '/opt/Codex/resources/codex',
      path.join(os.homedir(), '.local', 'share', 'OpenAI', 'Codex', 'bin', 'codex'),
    ]) {
      if (isExecutable(p)) candidates.push({ path: p, source: 'desktop', origin: 'desktop_cache_dir' });
    }
  }
  return candidates;
}

export function discoverCodexBinaries(customBin = '', customOnly = false) {
  const seen = new Map();
  const add = (filePath, source, origin = source) => {
    const key = canonicalKey(filePath);
    if (seen.has(key)) {
      const existing = seen.get(key);
      if (!existing.sources.includes(source)) existing.sources.push(source);
      if (origin && !existing.origins.includes(origin)) existing.origins.push(origin);
      return;
    }
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(filePath).mtimeMs;
    } catch {
      // Ignore stat error.
    }
    const version = probeVersion(filePath);
    if (!version) return;
    seen.set(key, {
      path: path.resolve(filePath),
      source,
      sources: [source],
      origins: [origin],
      version,
      mtimeMs,
    });
  };

  if (customBin?.trim()) {
    const resolved = path.resolve(expandHome(customBin.trim()));
    if (isExecutable(resolved)) add(resolved, 'custom', 'custom');
    if (customOnly) return [...seen.values()];
  }
  for (const item of collectPathCandidates()) add(item.path, item.source, item.origin);
  for (const item of collectDesktopCandidates()) add(item.path, item.source, item.origin);

  return [...seen.values()].sort((a, b) => {
    const cmp = compareSemver(b.version, a.version);
    if (cmp !== 0) return cmp;
    return b.mtimeMs - a.mtimeMs;
  });
}

export function chooseCodexSource(candidates, binarySource) {
  if (!candidates.length) {
    return {
      found: false,
      error: 'No local Codex CLI or Codex Desktop binary found. Install official Codex CLI or pass --codex-bin <path>.',
      candidates: [],
    };
  }

  const pref = String(binarySource || 'auto').toLowerCase();
  const match = pref === 'auto' ? candidates[0] : candidates.find((c) => c.sources.includes(pref));
  if (!match) {
    return { found: false, error: `No working Codex binary for --codex-source ${pref}`, candidates };
  }
  const selected = pref === 'auto' ? match : { ...match, source: pref };
  return { found: true, selected, candidates };
}

export function selectCodexBinary({ binarySource = 'auto', customBin = '', customOnly = false } = {}) {
  if (customBin?.trim()) {
    const resolved = path.resolve(expandHome(customBin.trim()));
    if (!isExecutable(resolved)) {
      return { found: false, error: `Specified --codex-bin does not exist or is not executable: ${resolved}`, candidates: [] };
    }
    const candidates = discoverCodexBinaries(resolved, customOnly);
    const selected = candidates.find((c) => c.sources.includes('custom'));
    return selected
      ? { found: true, selected, candidates }
      : { found: false, error: `Failed --version probe for --codex-bin: ${resolved}`, candidates };
  }

  return chooseCodexSource(discoverCodexBinaries(), binarySource);
}

export function formatWindowsSandboxHint(exitCode, stderrText = '') {
  if (process.platform !== 'win32') return null;
  if (
    exitCode === -1073741502 ||
    exitCode === 3221225794 ||
    /0xC0000142|-1073741502|STATUS_DLL_INIT_FAILED/i.test(stderrText)
  ) {
    return 'Windows sandbox DLL init failed (0xC0000142 / STATUS_DLL_INIT_FAILED). Check the Windows desktop and sandbox environment. CLI acceptance of --no-daemon does not establish its effect on embedded exec.';
  }
  return null;
}

export function formatTakeoverCommand(binPath, threadId, cwd) {
  if (!threadId) return null;
  if (process.platform === 'win32') {
    const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
    return `Set-Location -LiteralPath ${q(cwd)}; & ${q(binPath)} resume ${q(threadId)}`;
  }
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  return `cd ${q(cwd)} && ${q(binPath)} resume ${q(threadId)}`;
}

export function readCodexDefaults() {
  return readCodexConfigNonSensitive();
}

export function probeCodexCapabilities(binPath) {
  return {
    acceptsNoDaemon: probeNoDaemonSupport(binPath),
    supportsAppServer: probeAppServerSupport(binPath),
  };
}
