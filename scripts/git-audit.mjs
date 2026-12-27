import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const WORKTREE_EXCLUDE_LINE = '/.worktree/codex-*/';

function gitEnv() {
  return {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
  };
}

export async function runGit(cwd, args, allowedExitCodes = [0], timeoutMs = 20_000) {
  const fullArgs = ['-c', 'core.quotepath=false', ...args];
  try {
    const { stdout, stderr } = await execFileAsync('git', fullArgs, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      encoding: 'utf8',
      env: gitEnv(),
    });
    return { ok: true, code: 0, stdout, stderr, error: undefined };
  } catch (err) {
    const code = typeof err?.code === 'number' ? err.code : null;
    const stdout = err?.stdout ?? '';
    const stderr = err?.stderr ?? '';
    if (code !== null && allowedExitCodes.includes(code)) {
      return { ok: true, code, stdout, stderr, error: undefined };
    }
    return {
      ok: false,
      code,
      stdout,
      stderr,
      error: `git ${args[0] || ''}: ${stderr.trim() || err?.message || 'git failed'}`,
    };
  }
}

function resolveExistingPath(abs) {
  let parent = abs;
  while (true) {
    try {
      return path.resolve(fs.realpathSync.native(parent), path.relative(parent, abs));
    } catch (err) {
      if (!['ENOENT', 'ENOTDIR'].includes(err.code) || path.dirname(parent) === parent) throw err;
      parent = path.dirname(parent);
    }
  }
}

export function safeRealpath(p) {
  try {
    return resolveExistingPath(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
}

export async function probeGitRoot(cwd) {
  const res = await runGit(cwd, ['rev-parse', '--show-toplevel']);
  if (!res.ok) {
    if (/not a git repository/i.test(res.stderr || '')) return { isGitRepo: false, root: null };
    return { isGitRepo: false, root: null, error: res.error };
  }
  return { isGitRepo: true, root: safeRealpath(res.stdout.trim()) };
}

/**
 * Parse `git status --porcelain=v1 -z` output (handles renames cleanly).
 */
export function parsePorcelainZ(porcelain) {
  const entries = porcelain.split('\0');
  const all = new Set();
  const untracked = new Set();
  const status = Object.create(null);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const file = entry.slice(3);
    all.add(file);
    status[file] = xy;
    if (xy === '??') untracked.add(file);
    if (/[RC]/.test(xy) && entries[i + 1]) {
      const source = entries[++i];
      all.add(source);
      status[source] = xy;
    }
  }
  return {
    all: [...all].sort(),
    untracked: [...untracked].sort(),
    status,
  };
}

async function statSignature(root, relFile, fingerprints) {
  const abs = path.join(root, relFile);
  try {
    const st = await fs.promises.lstat(abs, { bigint: true });
    if (fingerprints) fingerprints[relFile] = { size: Number(st.size), mtimeMs: Number(st.mtimeMs) };
    const mode = st.mode.toString(8);
    if (st.isSymbolicLink()) {
      return `link:${mode}:${await fs.promises.readlink(abs)}`;
    }
    if (!st.isFile()) return `directory:${mode}:${st.mtimeNs}`;
    return `file:${mode}:${st.size}:${st.mtimeNs}`;
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return 'missing';
    throw err;
  }
}

async function captureTrackedBaseline(root, headSha) {
  // `git stash create` builds an unreferenced commit snapshot without modifying working tree, index, or stash list.
  const stash = await runGit(root, ['stash', 'create']);
  if (!stash.ok) throw new Error(`Cannot capture baseline snapshot: ${stash.error}`);
  return stash.stdout.trim() || headSha;
}

/**
 * Stream `git ls-files --stage -z` directly into a SHA-256 digest + stage map without 16 MiB execFile buffer cap.
 */
function streamStageSnapshot(root, timeoutMs = 30_000) {
  return new Promise((resolve) => {
    const child = spawn('git', ['-c', 'core.quotepath=false', 'ls-files', '--stage', '-z'], {
      cwd: root,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: gitEnv(),
    });
    const hash = crypto.createHash('sha256');
    const map = Object.create(null);
    let pending = Buffer.alloc(0);
    let stderr = '';
    let timedOut = false;
    let spawnError = null;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);

    const consumeRecord = (buf) => {
      if (!buf.length) return;
      const rec = buf.toString('utf8');
      const tab = rec.indexOf('\t');
      if (tab <= 0) return;
      const meta = rec.slice(0, tab);
      const file = rec.slice(tab + 1);
      map[file] = map[file] ? `${map[file]}|${meta}` : meta;
    };

    child.stdout.on('data', (chunk) => {
      hash.update(chunk);
      const combined = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let start = 0;
      while (true) {
        const nul = combined.indexOf(0, start);
        if (nul === -1) break;
        consumeRecord(combined.subarray(start, nul));
        start = nul + 1;
      }
      pending = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);
    });
    child.stderr.setEncoding('utf8').on('data', (c) => {
      stderr = (stderr + c).slice(-4096);
    });
    child.on('error', (err) => { spawnError = err.message; });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (pending.length) consumeRecord(pending);
      if (spawnError || timedOut || code !== 0) {
        resolve({
          ok: false,
          hash: null,
          map: null,
          error: timedOut ? 'git ls-files timed out' : spawnError || stderr.trim() || `git ls-files exited ${code}`,
        });
      } else {
        resolve({ ok: true, hash: hash.digest('hex'), map, error: null });
      }
    });
  });
}

/**
 * Native Git zero-full-scan workspace snapshot (with separate index baseline for MM->MM detection).
 */
export async function captureWorkspaceSnapshot(
  cwd,
  { readOnly = false, captureBaseline = !readOnly, captureStage = readOnly, untrackedMode = readOnly ? 'normal' : 'all' } = {},
) {
  const probe = await probeGitRoot(cwd);
  const snapshot = {
    isGitRepo: probe.isGitRepo,
    root: probe.root,
    branch: null,
    head: null,
    baseline: null,
    indexRef: null,
    indexStageHash: null,
    indexStageMap: null,
    readOnly,
    untrackedMode,
    status: Object.create(null),
    signatures: Object.create(null),
    fingerprints: Object.create(null),
    untracked: Object.create(null),
    untrackedPaths: [],
    dirtyFiles: [],
    error: probe.error,
  };
  if (!probe.isGitRepo || !probe.root) return snapshot;

  const tasks = [
    runGit(probe.root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], [0, 1]),
    runGit(probe.root, ['rev-parse', '--verify', '--quiet', 'HEAD'], [0, 1]),
    runGit(probe.root, ['status', '--porcelain=v1', '-z', `--untracked-files=${untrackedMode}`]),
  ];
  if (captureStage) {
    tasks.push(streamStageSnapshot(probe.root));
  }
  const [branchRes, headRes, statusRes, stageRes] = await Promise.all(tasks);

  snapshot.branch = branchRes.stdout.trim() || 'HEAD';
  snapshot.head = headRes.stdout.trim() || null;
  const failed = [statusRes, headRes, branchRes, ...(stageRes ? [stageRes] : [])].find((r) => !r.ok);
  if (failed) {
    snapshot.error = failed.error;
    return snapshot;
  }

  if (stageRes) {
    snapshot.indexStageHash = stageRes.hash;
    snapshot.indexStageMap = stageRes.map;
  }

  const parsed = parsePorcelainZ(statusRes.stdout);
  snapshot.status = parsed.status;
  snapshot.dirtyFiles = parsed.all;
  snapshot.untrackedPaths = parsed.untracked;

  try {
    if (snapshot.head && captureBaseline && !readOnly) {
      const hasTrackedDirty = parsed.all.some((f) => parsed.status[f] !== '??');
      if (hasTrackedDirty) {
        snapshot.baseline = await captureTrackedBaseline(probe.root, snapshot.head);
        // `git stash create` stores the pre-turn index tree as its second parent (`^2`).
        snapshot.indexRef = snapshot.baseline !== snapshot.head ? `${snapshot.baseline}^2` : snapshot.head;
      } else {
        snapshot.baseline = snapshot.head;
        snapshot.indexRef = snapshot.head;
      }
    } else if (!snapshot.head && !stageRes) {
      // Unborn HEAD write turn: capture streaming read-only stage snapshot to detect staged changes cleanly.
      const unbornStage = await streamStageSnapshot(probe.root);
      if (!unbornStage.ok) throw new Error(unbornStage.error);
      snapshot.indexStageHash = unbornStage.hash;
      snapshot.indexStageMap = unbornStage.map;
    }
    for (let i = 0; i < parsed.all.length; i += 16) {
      await Promise.all(parsed.all.slice(i, i + 16).map(async (f) => {
        const signature = await statSignature(probe.root, f, snapshot.fingerprints);
        snapshot.signatures[f] = signature;
        if (parsed.status[f] === '??') snapshot.untracked[f] = signature;
      }));
    }
  } catch (err) {
    snapshot.error = err.message;
  }

  return snapshot;
}

function normalizePosixRel(input) {
  const replaced = process.platform === 'win32' ? String(input).replace(/\\/g, '/') : String(input);
  const norm = path.posix.normalize(replaced);
  if (path.posix.isAbsolute(norm) || (process.platform === 'win32' && /^[A-Za-z]:/.test(norm))) return null;
  if (norm === '..' || norm.startsWith('../')) return null;
  return norm.replace(/\/$/, '') || '.';
}

function samePathPrefix(file, prefix) {
  if (prefix === '.') return true;
  if (process.platform === 'win32') {
    const f = file.toLowerCase();
    const p = prefix.toLowerCase();
    return f === p || f.startsWith(`${p}/`);
  }
  return file === prefix || file.startsWith(`${prefix}/`);
}

export function resolveAllowedPaths(allowedPaths, cwd, repoRoot, originalRoot) {
  if (!allowedPaths || allowedPaths.length === 0) return [];
  const canonCwd = safeRealpath(cwd);
  const canonRoot = safeRealpath(repoRoot);
  const normalizedAllowed = [];
  if (!originalRoot && path.basename(path.dirname(canonRoot)) === '.worktree' && path.basename(canonRoot).startsWith('codex-')) {
    originalRoot = path.dirname(path.dirname(canonRoot));
  }
  const canonOriginal = originalRoot ? safeRealpath(originalRoot) : null;

  for (const raw of allowedPaths) {
    if (!raw || !String(raw).trim()) continue;
    const abs = safeRealpath(path.resolve(canonCwd, raw));
    let norm = normalizePosixRel(path.relative(canonRoot, abs));
    if (!norm && canonOriginal && path.isAbsolute(raw)) {
      norm = normalizePosixRel(path.relative(canonOriginal, abs));
    }
    if (norm) normalizedAllowed.push(norm);
  }
  if (!normalizedAllowed.length) throw new Error('No valid --allowed-path inside the workspace');
  return normalizedAllowed;
}

export function findUnexpectedChangedFiles(files, allowedPaths, cwd, repoRoot, originalRoot) {
  const normalizedAllowed = resolveAllowedPaths(allowedPaths, cwd, repoRoot, originalRoot);
  if (!normalizedAllowed.length) return [];
  return [...new Set(files)]
    .filter((file) => {
      const normFile = normalizePosixRel(file);
      if (!normFile) return true;
      return !normalizedAllowed.some((allow) => samePathPrefix(normFile, allow));
    })
    .sort();
}

async function checkIgnoredManuallyTouched(repoRoot, jobCwd, touchedPaths) {
  if (!touchedPaths?.length) return { ignored: [], outsideRepo: [] };
  const candidates = new Set();
  const outsideRepo = new Set();

  for (const raw of touchedPaths) {
    if (!raw) continue;
    const abs = resolveExistingPath(path.resolve(jobCwd, raw));
    const rel = path.relative(repoRoot, abs);
    const norm = normalizePosixRel(rel);
    if (!norm) {
      outsideRepo.add(abs);
    } else {
      candidates.add(norm);
    }
  }
  if (!candidates.size) return { ignored: [], outsideRepo: [...outsideRepo].sort() };

  return new Promise((resolve) => {
    const child = execFile(
      'git',
      ['-c', 'core.quotepath=false', 'check-ignore', '-z', '--stdin'],
      {
        cwd: repoRoot,
        timeout: 15_000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        env: gitEnv(),
      },
      (err, stdout, stderr) => {
        const error = err && err.code !== 1 ? `git check-ignore: ${stderr.trim() || err.message}` : null;
        const ignored = String(stdout || '').split('\0').filter(Boolean).sort();
        resolve({ ignored, outsideRepo: [...outsideRepo].sort(), error });
      },
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end([...candidates].join('\0') + '\0');
  });
}

export function runGitDiffStream(cwd, args, maxBytes, timeoutMs = 15_000) {
  return new Promise((resolve) => {
    const child = spawn('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: gitEnv(),
    });
    const chunks = [];
    let bytes = 0;
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let spawnError;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-8192);
    });
    child.stdout.on('data', (chunk) => {
      if (truncated || timedOut) return;
      const part = chunk.subarray(0, maxBytes - bytes);
      chunks.push(part);
      bytes += part.length;
      if (part.length < chunk.length) {
        truncated = true;
        child.kill('SIGTERM');
      }
    });
    child.on('error', (err) => { spawnError = err.message; });
    child.on('close', (code) => {
      clearTimeout(timer);
      const ok = !spawnError && !timedOut && (truncated || code === 0);
      const error = timedOut ? 'git diff timed out' : spawnError || stderr.trim() || `git diff exited ${code}`;
      resolve({ content: Buffer.concat(chunks), truncated, timedOut, ok, error: ok ? null : error });
    });
  });
}

const PATCH_LIMIT = 2 * 1024 * 1024;
const PATHSPEC_CHUNK_CHARS = 16 * 1024;
const SENSITIVE_NAME = /^(?:\.env(?:\..*)?|\.(?:npmrc|netrc)|_netrc|auth\.json|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx)|credentials.*|.*\.secret(?:\..*)?)$/i;

export function chunkPathspecs(files, maxChars = PATHSPEC_CHUNK_CHARS) {
  const chunks = [];
  let cur = [];
  let curLen = 0;
  for (const f of files) {
    const spec = `:(literal)${f}`;
    const addLen = spec.length + 4;
    if (cur.length && curLen + addLen > maxChars) {
      chunks.push(cur);
      cur = [];
      curLen = 0;
    }
    cur.push(spec);
    curLen += addLen;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

function formatNewFileUnifiedPatch(relFile, absPath, stat, maxBytes) {
  const link = stat.isSymbolicLink();
  const mode = link ? '120000' : stat.mode & 0o111 ? '100755' : '100644';
  const header = `diff --git a/${relFile} b/${relFile}\nnew file mode ${mode}\n`;
  if (stat.size > Math.min(maxBytes, PATCH_LIMIT)) {
    return {
      text: `${header}# metadata-only: ${stat.size} bytes (truncated at size limit)\n`,
      omittedOversized: true,
    };
  }

  let buf;
  if (link) {
    buf = Buffer.from(fs.readlinkSync(absPath));
  } else {
    const fd = fs.openSync(absPath, 'r');
    try {
      buf = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < buf.length) {
        const n = fs.readSync(fd, buf, offset, buf.length - offset, offset);
        if (n === 0) break;
        offset += n;
      }
      if (offset < buf.length) buf = buf.subarray(0, offset);
    } finally {
      fs.closeSync(fd);
    }
  }
  if (buf.includes(0)) return { text: `${header}Binary file ${relFile} (${buf.length} bytes)\n`, omittedOversized: false };
  if (!buf.length) return { text: header, omittedOversized: false };
  const text = buf.toString('utf8');
  const eol = text.endsWith('\n');
  const body = eol ? text.slice(0, -1) : text;
  let lines = 1;
  for (const byte of buf) if (byte === 10) lines++;
  return {
    text: header + `--- /dev/null\n+++ b/${relFile}\n@@ -0,0 +1,${lines - Number(eol)} @@\n` +
      '+' + body.replaceAll('\n', '\n+') + '\n' + (eol ? '' : '\\ No newline at end of file\n'),
    omittedOversized: false,
  };
}

export async function collectTurnPatchDetailed(root, baselineRef, changedFiles, beforeUntracked = {}, maxBytes = PATCH_LIMIT) {
  if (!root || !changedFiles.length) {
    return { patch: '', truncated: false, omittedSensitive: 0, omittedOversized: 0 };
  }
  const parts = [];
  let remaining = maxBytes;
  let truncated = false;
  let omittedOversized = 0;
  const append = (value) => {
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
    if (buf.length > remaining) truncated = true;
    parts.push(buf.subarray(0, remaining));
    remaining -= Math.min(remaining, buf.length);
  };
  const files = changedFiles.filter((f) => !SENSITIVE_NAME.test(path.basename(f)));
  const omittedSensitive = changedFiles.length - files.length;
  const safeFiles = [];
  for (const f of files) {
    if (f.length > 24_000) {
      omittedOversized += 1;
      append(`# omitted oversized pathspec (${f.length} chars)\n`);
    } else {
      safeFiles.push(f);
    }
  }
  const trackedSet = new Set();
  if (baselineRef && safeFiles.length) {
    for (const chunk of chunkPathspecs(safeFiles)) {
      const tree = await runGit(root, ['ls-tree', '-r', '--name-only', '-z', baselineRef, '--', ...chunk]);
      if (!tree.ok) throw new Error(tree.error);
      for (const f of tree.stdout.split('\0')) {
        if (f && !SENSITIVE_NAME.test(path.basename(f))) trackedSet.add(f);
      }
    }
    if (trackedSet.size) {
      const sortedTracked = [...trackedSet].sort();
      for (const chunk of chunkPathspecs(sortedTracked)) {
        if (truncated || remaining <= 0) {
          truncated = true;
          break;
        }
        const res = await runGitDiffStream(
          root,
          ['diff', '--binary', '--no-color', '--no-ext-diff', '--no-textconv', baselineRef, '--', ...chunk],
          remaining,
        );
        if (!res.ok) throw new Error(res.error);
        append(res.content);
        if (res.truncated) {
          truncated = true;
          break;
        }
      }
    }
  }

  for (const file of safeFiles) {
    if (truncated) break;
    if (trackedSet.has(file)) continue;
    const abs = path.join(root, file);
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (Object.hasOwn(beforeUntracked, file)) {
      append(`# ${stat ? 'modified' : 'removed'} pre-existing untracked file: ${file}\n`);
    } else if (stat?.isFile() || stat?.isSymbolicLink()) {
      const formatted = formatNewFileUnifiedPatch(file, abs, stat, remaining);
      if (formatted.omittedOversized) omittedOversized += 1;
      append(formatted.text);
    } else if (stat?.isDirectory()) {
      append(`# directory boundary: ${file}\n`);
    }
  }

  const buf = Buffer.concat(parts);
  const patch = !truncated
    ? buf.toString('utf8')
    : (() => {
        const marker = '\n...(turn.patch truncated at size limit)\n'.slice(0, maxBytes);
        return new StringDecoder('utf8').write(buf.subarray(0, maxBytes - marker.length)) + marker;
      })();
  return {
    patch,
    truncated: truncated || omittedOversized > 0,
    omittedSensitive,
    omittedOversized,
  };
}

export async function collectTurnPatch(root, baselineRef, changedFiles, beforeUntracked = {}, maxBytes = PATCH_LIMIT) {
  const res = await collectTurnPatchDetailed(root, baselineRef, changedFiles, beforeUntracked, maxBytes);
  return res.patch;
}

async function changedPaths(before, after, errors) {
  const root = before.root;
  const changed = new Set();
  const initialCommit = !before.head && after.head;
  const ref = before.baseline || (before.head !== after.head ? before.head : null);
  if (ref || initialCommit) {
    const diff = await runGit(root, ref
      ? ['diff', '--no-renames', '--name-only', '-z', ref, '--']
      : ['ls-tree', '-r', '--name-only', '-z', after.head]);
    if (!diff.ok) errors.push(diff.error);
    else for (const f of diff.stdout.split('\0').filter(Boolean)) {
      if (!initialCommit || !Object.hasOwn(before.signatures, f)) changed.add(f);
    }
  }

  for (const f of new Set([...before.dirtyFiles, ...after.dirtyFiles])) {
    const oldSignature = before.signatures[f];
    if (initialCommit && oldSignature !== undefined) {
      const current = after.signatures[f] ?? await statSignature(root, f);
      if (current !== oldSignature) changed.add(f);
    } else if (before.status[f] !== after.status[f] ||
      ((!before.baseline || before.untracked[f] !== undefined) && oldSignature !== after.signatures[f])) {
      changed.add(f);
    }
  }
  return [...changed].sort();
}

async function stagedChangedPaths(before, after, errors) {
  const root = before.root;
  if (!before.head && after.head) {
    // Initial HEAD created during this turn: report any outstanding staged changes relative to the new HEAD.
    const res = await runGit(root, ['diff', '--cached', '--no-renames', '--name-only', '-z', after.head, '--']);
    if (!res.ok) {
      errors.push(res.error);
      return [];
    }
    return res.stdout.split('\0').filter(Boolean).sort();
  }
  if (before.indexRef) {
    const res = await runGit(root, ['diff', '--cached', '--no-renames', '--name-only', '-z', before.indexRef, '--']);
    if (!res.ok) {
      errors.push(res.error);
      return [];
    }
    return res.stdout.split('\0').filter(Boolean).sort();
  }
  if (before.indexStageHash !== null && after.indexStageHash !== null) {
    if (before.indexStageHash === after.indexStageHash) return [];
    const prevMap = before.indexStageMap || {};
    const nextMap = after.indexStageMap || {};
    const changed = [];
    for (const f of new Set([...Object.keys(prevMap), ...Object.keys(nextMap)])) {
      if (prevMap[f] !== nextMap[f]) changed.push(f);
    }
    return changed.sort();
  }
  return [];
}

export async function collectCommittedDiffFiles(root, fromSha, toSha, limit = 30) {
  if (!root || !toSha || fromSha === toSha) return { files: [], total: 0 };
  const res = fromSha
    ? await runGit(root, ['diff', '--no-renames', '--name-only', '-z', `${fromSha}..${toSha}`, '--'])
    : await runGit(root, ['ls-tree', '-r', '--name-only', '-z', toSha]);
  if (!res.ok) return { files: [], total: 0 };
  const all = res.stdout.split('\0').filter(Boolean).sort();
  return { files: all.slice(0, limit), total: all.length };
}

function isPathWithinAbsDir(targetAbs, dirAbs) {
  const rel = path.relative(dirAbs, targetAbs);
  if (!rel) return true;
  if (path.isAbsolute(rel)) return false;
  const norm = process.platform === 'win32' ? rel.replace(/\\/g, '/') : rel;
  return norm !== '..' && !norm.startsWith('../');
}

function splitAllowedOutsidePaths(outsidePaths, allowedOutsideDirs = []) {
  if (!outsidePaths.length || !allowedOutsideDirs.length) {
    return { disallowed: outsidePaths, allowed: [] };
  }
  const canonDirs = allowedOutsideDirs.map((d) => safeRealpath(d));
  const disallowed = [];
  const allowed = [];
  for (const p of outsidePaths) {
    const abs = safeRealpath(p);
    if (canonDirs.some((d) => isPathWithinAbsDir(abs, d))) allowed.push(p);
    else disallowed.push(p);
  }
  return { disallowed, allowed };
}

export async function auditTurnChanges({
  before, after, allowedPaths, allowedOutsideDirs = [], cwd, touchedPathsFromEvents = [], originalRoot, lightweight = false,
}) {
  const root = before.root || after.root;
  const audit = {
    status: 'clean',
    error: before.error || after.error || null,
    coverage: before.readOnly || lightweight ? 'git_status' : 'git',
    is_git_repo: Boolean(after.isGitRepo),
    repo_root: root || null,
    branch: after.branch || null,
    head_before: before.head,
    head_after: after.head,
    touched_files_from_events: [...new Set(touchedPathsFromEvents)],
    turn_changed_files: [],
    staged_changed_files: [],
    removed_untracked_files: [],
    edited_ignored_files: [],
    outside_repo_edits: [],
    allowed_outside_edits: [],
    unexpected_changed_files: [],
    directory_boundaries: [],
    diff_stat: '',
    turn_patch: '',
  };
  if (audit.error || before.root !== after.root || before.isGitRepo !== after.isGitRepo) {
    audit.status = 'failed';
    audit.error ||= 'Git workspace changed during the turn';
    return audit;
  }
  if (!before.isGitRepo) {
    audit.status = 'unsupported';
    audit.coverage = 'non_git_event_only';
    const canonCwd = safeRealpath(cwd);
    const rawOutside = [];
    const insideRels = [];
    const resolveErrors = [];
    for (const raw of audit.touched_files_from_events) {
      if (!raw) continue;
      let abs;
      try {
        abs = resolveExistingPath(path.resolve(cwd, raw));
      } catch (err) {
        resolveErrors.push(`path resolve (${raw}): ${err.message}`);
        abs = path.resolve(cwd, raw);
      }
      const rel = path.relative(canonCwd, abs);
      const norm = normalizePosixRel(rel);
      if (!norm) rawOutside.push(abs);
      else insideRels.push(norm);
    }
    const split = splitAllowedOutsidePaths(rawOutside, allowedOutsideDirs);
    audit.outside_repo_edits = split.disallowed;
    audit.allowed_outside_edits = split.allowed;
    audit.unexpected_changed_files = findUnexpectedChangedFiles(
      [...insideRels, ...split.disallowed],
      allowedPaths,
      canonCwd,
      canonCwd,
    );
    if (resolveErrors.length) {
      audit.status = 'incomplete';
      audit.error = resolveErrors.join('\n');
    }
    return audit;
  }

  const coreErrors = [];
  const auxErrors = [];
  try {
    const [wtChanged, stagedChanged, ignored] = await Promise.all([
      changedPaths(before, after, coreErrors),
      stagedChangedPaths(before, after, coreErrors),
      checkIgnoredManuallyTouched(root, cwd, touchedPathsFromEvents),
    ]);
    audit.staged_changed_files = stagedChanged;
    audit.turn_changed_files = [...new Set([...wtChanged, ...stagedChanged])].sort();
    audit.edited_ignored_files = ignored.ignored;
    const split = splitAllowedOutsidePaths(ignored.outsideRepo, allowedOutsideDirs);
    audit.outside_repo_edits = split.disallowed;
    audit.allowed_outside_edits = split.allowed;
    if (ignored.error) coreErrors.push(ignored.error);
  } catch (err) {
    coreErrors.push(err.message);
  }

  const files = audit.turn_changed_files;
  audit.removed_untracked_files = files.filter((f) =>
    Object.hasOwn(before.untracked, f) && !Object.hasOwn(after.untracked, f) && !fs.existsSync(path.join(root, f)));
  // Also include event-reported relative paths in scope checking so known touched files are never overlooked.
  const eventRelFiles = audit.touched_files_from_events
    .map((p) => normalizePosixRel(path.relative(root, safeRealpath(path.resolve(cwd, p)))))
    .filter(Boolean);
  audit.unexpected_changed_files = findUnexpectedChangedFiles(
    [...files, ...audit.edited_ignored_files, ...audit.outside_repo_edits, ...eventRelFiles],
    allowedPaths,
    cwd,
    root,
    originalRoot,
  );
  audit.directory_boundaries = files.filter((f) =>
    f.endsWith('/') || (after.signatures[f] ?? before.signatures[f])?.startsWith('directory:'));

  if (!before.readOnly && !lightweight && files.length) {
    if (before.baseline) {
      const statFiles = files.filter((f) => f.length <= 24_000);
      const chunks = chunkPathspecs(statFiles);
      if (chunks.length === 1) {
        const stat = await runGit(root, [
          'diff', '--stat', '--no-ext-diff', '--no-textconv', before.baseline, '--',
          ...chunks[0],
        ]);
        if (stat.ok) audit.diff_stat = stat.stdout.trim();
        else auxErrors.push(stat.error);
      } else if (chunks.length > 1) {
        const wanted = new Set(statFiles);
        let totalFiles = 0;
        let totalAdd = 0;
        let totalDel = 0;
        const lines = [];
        const parseNumstatZ = (rawText, filterSet = null) => {
          const tokens = rawText.split('\0');
          for (let i = 0; i < tokens.length; i++) {
            const tok = tokens[i];
            if (!tok) continue;
            const t1 = tok.indexOf('\t');
            const t2 = t1 !== -1 ? tok.indexOf('\t', t1 + 1) : -1;
            if (t1 <= 0 || t2 <= t1) continue;
            const aRaw = tok.slice(0, t1);
            const dRaw = tok.slice(t1 + 1, t2);
            if ((aRaw !== '-' && !/^\d+$/.test(aRaw)) || (dRaw !== '-' && !/^\d+$/.test(dRaw))) continue;
            const namePart = tok.slice(t2 + 1);
            let display = namePart;
            let matchesFilter = !filterSet;
            if (!namePart && i + 2 < tokens.length) {
              const oldP = tokens[++i];
              const newP = tokens[++i];
              display = `${oldP} => ${newP}`;
              if (filterSet) matchesFilter = filterSet.has(oldP) || filterSet.has(newP);
            } else if (filterSet) {
              matchesFilter = filterSet.has(namePart);
            }
            if (!matchesFilter) continue;
            totalFiles += 1;
            if (aRaw === '-' || dRaw === '-') {
              lines.push(` ${display} | Bin`);
            } else {
              const a = Number(aRaw);
              const d = Number(dRaw);
              totalAdd += a;
              totalDel += d;
              lines.push(` ${display} | ${a + d} (+${a}/-${d})`);
            }
          }
        };
        // Prefer a single full-repo streamed --numstat -z pass so cross-chunk renames stay globally accurate.
        const fullNs = await runGitDiffStream(
          root,
          ['diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv', before.baseline, '--'],
          8 * 1024 * 1024,
        );
        if (fullNs.ok && !fullNs.truncated) {
          parseNumstatZ(fullNs.content.toString('utf8'), wanted);
        } else {
          for (const chunk of chunks) {
            const ns = await runGit(root, [
              'diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv', before.baseline, '--',
              ...chunk,
            ]);
            if (!ns.ok) {
              auxErrors.push(ns.error);
              break;
            }
            parseNumstatZ(ns.stdout, null);
          }
        }
        if (totalFiles > 0) {
          const summaryParts = [
            `${totalFiles} file${totalFiles === 1 ? '' : 's'} changed`,
            ...(totalAdd > 0 ? [`${totalAdd} insertion${totalAdd === 1 ? '' : 's'}(+)`] : []),
            ...(totalDel > 0 ? [`${totalDel} deletion${totalDel === 1 ? '' : 's'}(-)`] : []),
          ];
          lines.push(` ${summaryParts.join(', ')}`);
          audit.diff_stat = lines.join('\n');
        }
      }
      if (statFiles.length < files.length) {
        auxErrors.push(`diff --stat omitted ${files.length - statFiles.length} oversized path(s)`);
      }
    }
    try {
      const detailed = await collectTurnPatchDetailed(root, before.baseline, files, before.untracked);
      audit.turn_patch = detailed.patch;
      audit.turn_patch_truncated = detailed.truncated;
      if (detailed.omittedOversized > 0) audit.turn_patch_omitted_oversized = detailed.omittedOversized;
      if (detailed.omittedSensitive > 0) audit.turn_patch_omitted_sensitive = detailed.omittedSensitive;
    } catch (err) {
      auxErrors.push(`turn.patch: ${err.message}`);
      audit.turn_patch = `# turn.patch error: ${err.message}\n`;
      audit.turn_patch_truncated = false;
    }
  }
  const allErrors = [...coreErrors, ...auxErrors];
  if (allErrors.length) {
    audit.status = 'incomplete';
    audit.error = allErrors.join('\n');
    audit.patch_only_error = coreErrors.length === 0 && auxErrors.length > 0;
  }
  return audit;
}

/**
 * Resolve changed files + explicit base/merge-base refs relative to baseRef + dirty working tree.
 */
export async function resolveReviewScope(cwd, baseRef) {
  if (baseRef != null && !String(baseRef).trim()) throw new Error('Invalid empty --base-ref');
  const probe = await probeGitRoot(cwd);
  if (!probe.isGitRepo || !probe.root) {
    if (probe.error || baseRef) throw new Error(probe.error || '--base-ref requires a Git repository');
    return { isGitRepo: false, root: null, baseRef: null, baseSha: null, mergeBaseSha: null, headSha: null, files: [] };
  }
  const [status, headRes] = await Promise.all([
    runGit(probe.root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
    runGit(probe.root, ['rev-parse', '--verify', '--quiet', 'HEAD'], [0, 1]),
  ]);
  if (!status.ok) throw new Error(status.error);
  const headSha = headRes.stdout.trim() || null;
  const files = new Set(parsePorcelainZ(status.stdout).all);
  let baseSha = null;
  let mergeBaseSha = null;
  if (baseRef) {
    const base = await runGit(probe.root, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`]);
    if (!base.ok) throw new Error(`Invalid --base-ref ${baseRef}: ${base.error}`);
    baseSha = base.stdout.trim();
    if (!headSha) throw new Error('--base-ref requires an existing HEAD commit');
    const mb = await runGit(probe.root, ['merge-base', baseSha, headSha]);
    if (!mb.ok || !mb.stdout.trim()) throw new Error(mb.error || 'No merge base for --base-ref');
    mergeBaseSha = mb.stdout.trim();
    const diff = await runGit(probe.root, ['diff', '--no-renames', '--name-only', '-z', mergeBaseSha, headSha, '--']);
    if (!diff.ok) throw new Error(diff.error);
    for (const f of diff.stdout.split('\0').filter(Boolean)) files.add(f);
  }
  return {
    isGitRepo: true,
    root: probe.root,
    baseRef: baseRef || null,
    baseSha,
    mergeBaseSha,
    headSha,
    files: [...files].sort(),
  };
}

/**
 * Create an isolated Git worktree under `<repoRoot>/.worktree/codex-<slug>-<id>` hidden via .git/info/exclude.
 */
export async function createIsolatedWorktree(cwd, slug = 'task') {
  const probe = await probeGitRoot(cwd);
  if (!probe.isGitRepo || !probe.root) {
    throw new Error('--worktree requires running inside a Git repository');
  }
  const root = probe.root;
  const headRes = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!headRes.ok || !headRes.stdout.trim()) {
    throw new Error('--worktree requires at least one commit (HEAD is unborn)');
  }
  const prefixRes = await runGit(cwd, ['rev-parse', '--show-prefix']);
  if (!prefixRes.ok) throw new Error(prefixRes.error);
  const subPrefix = prefixRes.stdout.trimEnd().replace(/\/$/, '');
  if (subPrefix) {
    const type = await runGit(root, ['cat-file', '-t', `HEAD:${subPrefix}`]);
    if (!type.ok || type.stdout.trim() !== 'tree') {
      throw new Error(`--worktree subdirectory missing from HEAD: ${subPrefix}`);
    }
  }
  const dirty = await runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=normal']);
  if (!dirty.ok) throw new Error(dirty.error);

  const safeSlug = String(slug || 'task').replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 24) || 'task';
  const parentDir = path.join(root, '.worktree');
  fs.mkdirSync(parentDir, { recursive: true });

  // Reserve a demonstrably fresh, collision-free destination path and branch name before running `git worktree add`.
  let dirName = '';
  let branch = '';
  let wtDir = '';
  for (let attempt = 0; attempt < 8; attempt++) {
    const shortId = crypto.randomBytes(3).toString('hex');
    const candDir = `codex-${safeSlug}-${shortId}`;
    const candBranch = `codex/${safeSlug}-${shortId}`;
    const candPath = path.join(parentDir, candDir);
    const branchExists = (await runGit(root, ['show-ref', '--verify', '--quiet', `refs/heads/${candBranch}`], [0, 1])).code === 0;
    if (!fs.existsSync(candPath) && !branchExists) {
      dirName = candDir;
      branch = candBranch;
      wtDir = candPath;
      break;
    }
  }
  if (!wtDir) {
    throw new Error('Could not allocate a unique worktree destination and branch after 8 attempts');
  }

  // Add exclusion to .git/info/exclude so the repo's tracked .gitignore stays untouched.
  const excludeRes = await runGit(root, ['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude']);
  if (excludeRes.ok && excludeRes.stdout.trim()) {
    const excludeFile = excludeRes.stdout.trim();
    fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
    const existing = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
    if (!existing.split(/\r?\n/).includes(WORKTREE_EXCLUDE_LINE)) {
      fs.appendFileSync(excludeFile, `\n${WORKTREE_EXCLUDE_LINE}\n`, 'utf8');
    }
  }

  const existedBeforeAdd = fs.existsSync(wtDir);
  const rollbackCreatedWorktree = async () => {
    if (existedBeforeAdd) return; // Never touch pre-existing paths.
    try {
      const listed = await runGit(root, ['worktree', 'list', '--porcelain', '-z']);
      const targetKey = worktreePathKey(wtDir);
      const isRegistered = listed.ok && listed.stdout.split('\0').some(
        (l) => l.startsWith('worktree ') && worktreePathKey(l.slice(9)) === targetKey,
      );
      if (isRegistered) {
        await runGit(root, ['worktree', 'remove', '--force', '--', wtDir], [0, 1, 128], 30_000);
      } else if (fs.existsSync(wtDir)) {
        fs.rmSync(wtDir, { recursive: true, force: true });
      }
    } catch {
      // Best-effort cleanup of our newly created directory only.
    }
    try {
      await runGit(root, ['branch', '-D', '--', branch], [0, 1, 128], 15_000);
    } catch {
      // Best-effort branch cleanup.
    }
  };

  try {
    const addRes = await runGit(root, ['worktree', 'add', '-b', branch, wtDir, 'HEAD'], [0], 60_000);
    if (!addRes.ok) {
      throw new Error(`Failed to create worktree: ${addRes.error}`);
    }

    const wtCwd = subPrefix ? path.join(wtDir, subPrefix) : wtDir;
    if (!fs.statSync(wtCwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`--worktree subdirectory missing in checkout: ${wtCwd}`);
    }
    return {
      repoRoot: root,
      worktreeDir: wtDir,
      worktreeCwd: wtCwd,
      dirtyBaseWarning: Boolean(dirty.stdout),
      branch,
      baseHead: headRes.stdout.trim(),
    };
  } catch (err) {
    await rollbackCreatedWorktree();
    throw err;
  }
}

function worktreePathKey(p) {
  return process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
}

export async function listOrchestratorWorktrees(cwd) {
  const probe = await probeGitRoot(cwd);
  if (!probe.isGitRepo || !probe.root) return [];
  const res = await runGit(probe.root, ['worktree', 'list', '--porcelain', '-z']);
  if (!res.ok) throw new Error(res.error);
  const list = [];
  let cur = null;
  for (const line of res.stdout.split('\0')) {
    if (line.startsWith('worktree ')) {
      if (cur) list.push(cur);
      cur = { path: line.slice(9), branch: null, head: null };
    } else if (cur && line.startsWith('HEAD ')) {
      cur.head = line.slice(5).trim();
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
    }
  }
  if (cur) list.push(cur);
  const parents = new Set(list.map((w) => worktreePathKey(path.join(w.path, '.worktree'))));
  return list.slice(1).filter((w) =>
    parents.has(worktreePathKey(path.dirname(w.path))) && /^codex-[\w-]+-[a-f0-9]{6}$/.test(path.basename(w.path)));
}

export async function removeIsolatedWorktree(cwd, wtPath, { force = false } = {}) {
  const probe = await probeGitRoot(cwd);
  if (!probe.isGitRepo || !probe.root) throw new Error('Not inside a Git repository');
  const list = await listOrchestratorWorktrees(cwd);
  const target = worktreePathKey(wtPath);
  const match = list.find((w) => worktreePathKey(w.path) === target);
  if (!match) throw new Error(`Refusing to remove unmanaged worktree: ${wtPath}`);
  const args = ['worktree', 'remove'];
  if (force === true) args.push('--force');
  args.push('--', match.path);
  const rmRes = await runGit(probe.root, args, [0], 30_000);
  if (!rmRes.ok) throw new Error(rmRes.error);
  if (match.branch === `codex/${path.basename(match.path).slice('codex-'.length)}`) {
    await runGit(probe.root, ['branch', force === true ? '-D' : '-d', '--', match.branch]);
  }
  return { removed: match.path, branch: match.branch };
}
