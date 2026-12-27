#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { resolveWorkerDriver } from './drivers/index.mjs';
import {
  acquireFileLock,
  DEFAULT_USER_CONFIG,
  ensureDir,
  expandHome,
  generateJobId,
  hashKey,
  inspectLockOwner,
  isProcessAlive,
  loadUserConfig,
  normalizePathKey,
  paginateText,
  readJsonSoft,
  readJsonStrictForUpdate,
  resolveRunsHome,
  truncateMarkdownSafe,
  writeFileAtomic,
  writeJsonAtomic,
} from './format-utils.mjs';
import {
  auditTurnChanges,
  captureWorkspaceSnapshot,
  collectCommittedDiffFiles,
  createIsolatedWorktree,
  listOrchestratorWorktrees,
  probeGitRoot,
  removeIsolatedWorktree,
  resolveAllowedPaths,
  resolveReviewScope,
  safeRealpath,
} from './git-audit.mjs';
import { runHostVerifyCommand, selectVerifyShell } from './platform.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = path.resolve(__dirname, '..');
const VALID_MODES = new Set(['dev', 'audit', 'plan-review', 'review', 'research']);
const READ_ONLY_MODES = new Set(['audit', 'plan-review', 'review', 'research']);
const VALID_SANDBOXES = new Set(['inherit', 'read-only', 'workspace-write', 'danger-full-access']);
const MAX_LOG_BYTES = 50 * 1024 * 1024;
const MAX_SAFE_TIMER_SECONDS = 2_147_000;
const MAX_SESSION_DIRTY_FILES = 200;

function reconcileOrphanJob(runsHome, jobId, { dryRun = false } = {}) {
  if (!jobId) return false;
  const baseId = path.basename(String(jobId));
  const jdir = path.join(runsHome, 'jobs', baseId);
  const metaPath = path.join(jdir, 'meta.json');
  const sumPath = path.join(jdir, 'summary.json');
  if (!fs.lstatSync(metaPath, { throwIfNoEntry: false })?.isFile()) return false;
  const meta = readJsonSoft(metaPath, null);
  if (!meta || meta.job_id !== baseId || meta.status !== 'running') return false;
  if (!Number.isInteger(meta.pid) || meta.pid <= 0 || isProcessAlive(meta.pid)) return false;
  if (Number.isInteger(meta.codex_pid) && meta.codex_pid > 0 && isProcessAlive(meta.codex_pid)) return false;
  if (dryRun) return true;

  const existingSum = fs.existsSync(sumPath) ? readJsonSoft(sumPath, null) : null;
  const nowIso = new Date().toISOString();
  if (existingSum && existingSum.job_id === baseId && ['completed', 'failed', 'aborted'].includes(existingSum.status)) {
    writeJsonAtomic(metaPath, {
      ...meta,
      status: existingSum.status,
      phase: 'done',
      error: existingSum.error ?? meta.error ?? null,
      updated_at: nowIso,
    });
    return true;
  }
  if (!fs.existsSync(sumPath)) {
    writeJsonAtomic(sumPath, {
      ok: false,
      execution_ok: false,
      verify_ok: null,
      scope_ok: false,
      deliverable_ok: false,
      job_id: meta.job_id,
      mode: meta.mode || null,
      slot: meta.slot || 'default',
      status: 'aborted',
      error: 'orphaned_process_terminated',
      reconciled_at: nowIso,
    });
  }
  writeJsonAtomic(metaPath, {
    ...meta,
    status: 'aborted',
    phase: 'done',
    error: meta.error || 'orphaned_process_terminated',
    updated_at: nowIso,
  });
  return true;
}

function reconcileOrphanJobsForScope(runsHome, { repoRoot = null, maxScan = 200 } = {}) {
  const jobsDir = path.join(runsHome, 'jobs');
  if (!fs.existsSync(jobsDir)) return 0;
  let dirs;
  try {
    dirs = fs.readdirSync(jobsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse();
  } catch {
    return 0;
  }
  const targetRepoNorm = repoRoot ? normalizePathKey(repoRoot) : null;
  let count = 0;
  let scannedSameRepo = 0;
  for (const name of dirs) {
    const metaPath = path.join(jobsDir, name, 'meta.json');
    const meta = readJsonSoft(metaPath, null);
    if (!meta || meta.job_id !== name || meta.status !== 'running') continue;
    const metaRepo = meta.repo_root || meta.cwd;
    if (targetRepoNorm && (!metaRepo || normalizePathKey(metaRepo) !== targetRepoNorm)) continue;
    scannedSameRepo += 1;
    if (reconcileOrphanJob(runsHome, name)) count += 1;
    if (scannedSameRepo >= maxScan) break;
  }
  return count;
}

function compactSessionEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  let changed = false;
  if (Array.isArray(entry.lastDirtyFiles) && entry.lastDirtyFiles.length > MAX_SESSION_DIRTY_FILES) {
    const total = entry.lastDirtyFilesTotal || entry.lastDirtyFiles.length;
    entry.lastDirtyFiles = entry.lastDirtyFiles.slice(0, MAX_SESSION_DIRTY_FILES);
    entry.lastDirtyFilesTruncated = true;
    entry.lastDirtyFilesTotal = total;
    changed = true;
  }
  if (entry.lastDirtyFingerprints && typeof entry.lastDirtyFingerprints === 'object') {
    const keepSet = new Set(Array.isArray(entry.lastDirtyFiles) ? entry.lastDirtyFiles : []);
    const keys = Object.keys(entry.lastDirtyFingerprints);
    if (keys.length > MAX_SESSION_DIRTY_FILES || (keepSet.size > 0 && keys.some((k) => !keepSet.has(k)))) {
      const nextFp = {};
      const sourceKeys = keepSet.size > 0 ? [...keepSet] : keys.slice(0, MAX_SESSION_DIRTY_FILES);
      for (const k of sourceKeys) {
        if (Object.hasOwn(entry.lastDirtyFingerprints, k)) nextFp[k] = entry.lastDirtyFingerprints[k];
      }
      entry.lastDirtyFingerprints = nextFp;
      changed = true;
    }
  }
  return changed;
}

function formatWatchCommand(watchScriptPath, jobId) {
  return `node "${watchScriptPath}" ${jobId} --bell`;
}

const DEV_CHARTER = [
  '[Executor Charter]',
  '- You are paired 1:1 with the lead architect/orchestrator. Execute the requested scope end-to-end in this turn.',
  '- Finish ALL requested edits and verification commands before stopping. Do NOT pause halfway with status updates, TODO placeholders, or "should I continue?" questions unless blocked by a real external error.',
  '- Stay strictly within allowed_paths for manual source edits (normal .gitignore build/test artifacts do not violate scope).',
  '- Use native patch/file editing tools rather than brittle shell string-replace scripts. Keep edits clean and minimal: NO defensive over-engineering, NO unrequested audit/hashing wrappers, and NO redundant restating/paper-trail comments (retain concise comments only where needed for algorithmic invariants, numerical stability, concurrency, or hardware constraints).',
  '- You MAY use your native internal subagents (when supported by your runtime) for parallel read-only exploration or independent checks that genuinely speed up the turn, while keeping writes coordinated.',
  '- Never wrap builds/tests in read-only overlays that hide disk artifacts. Lead your final reply with a concise verdict, changed files, exact verification results, and concrete blockers only.',
].join('\n');

const AUDIT_CHARTER = [
  '[Adversarial Audit Charter]',
  '- You are acting as an independent adversarial reviewer in STRICT READ-ONLY mode. Do NOT modify any workspace files.',
  '- Hunt for real bugs, logic/concurrency flaws, boundary regressions, missing error handling, unverified claims, and security/data-loss risks.',
  '- Every finding MUST cite concrete file paths/symbols and falsifiable evidence. Never list unproven suspicions as confirmed findings; record genuinely unverifiable runtime paths explicitly under verification_gaps rather than hedging.',
].join('\n');

const PLAN_REVIEW_CHARTER = [
  '[Adversarial Plan Review Charter]',
  '- You are acting as an independent architecture reviewer in STRICT READ-ONLY mode. Do NOT modify any workspace files.',
  '- Stress-test assumptions, ordering dependencies, failure modes, and platform/concurrency risks before implementation.',
  '- Cite concrete paths/constraints as evidence. Record unverified prerequisites or missing runtime checks under missing_prerequisites rather than inventing unsupported schema fields.',
].join('\n');

function printJson(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

function fail(message, extra = {}) {
  throw Object.assign(new Error(message), { extra });
}

function parseArgv(argv, subcommand = null) {
  const positionals = [];
  const flags = Object.create(null);
  const allowedFlags = subcommand ? SUBCOMMAND_FLAGS[subcommand] : null;
  const checkKnownFlag = (name) => {
    if (allowedFlags && !allowedFlags.has(name)) {
      const hint = FLAG_TYPO_HINTS[name] ? ` Did you mean ${FLAG_TYPO_HINTS[name]}?` : '';
      fail(`Unknown flag "--${name}" for "${subcommand}".${hint} Run with --help.`);
    }
  };
  const repeatable = new Set([
    'allowed-path',
    'allow-outside-dir',
    'acceptance',
    'verify-cmd',
    'image',
    'enable',
    'disable',
    'extra-arg',
  ]);
  const booleanFlags = new Set([
    'new-session',
    'ephemeral',
    'worktree',
    'isolate-cache',
    'host-verify',
    'no-host-verify',
    'strict-scope',
    'no-daemon',
    'daemon',
    'no-schema',
    'no-charter',
    'break-on-loop',
    'reset-failures',
    'no-lock',
    'dry-run',
    'verbose-events',
    'force',
    'reset',
    'prune',
    'prune-sessions',
    'json',
    'help',
    'h',
  ]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith('-') || arg === '-') {
      positionals.push(arg);
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
      continue;
    }
    const eqIdx = arg.indexOf('=');
    let name;
    let value;
    if (arg.startsWith('--') && eqIdx > 2) {
      name = arg.slice(2, eqIdx);
      checkKnownFlag(name);
      value = arg.slice(eqIdx + 1);
      if (booleanFlags.has(name)) {
        if (value !== 'true' && value !== 'false') throw new Error(`--${name} must be true or false`);
        value = value === 'true';
      }
    } else if (arg.startsWith('--')) {
      name = arg.slice(2);
      checkKnownFlag(name);
      if (booleanFlags.has(name)) {
        value = true;
      } else {
        if (i + 1 >= argv.length) throw new Error(`Missing value for --${name}`);
        const nextVal = argv[i + 1];
        if (name !== 'extra-arg' && (nextVal === '--' || nextVal === '-h' || (nextVal.startsWith('--') && nextVal.length > 2))) {
          throw new Error(`Missing value for --${name} (got flag "${nextVal}"). Use --${name}=... if the value starts with "-".`);
        }
        value = argv[++i];
      }
    } else {
      throw new Error(`Unknown short flag: ${arg}. Use --help.`);
    }

    const nonEmptyFlags = new Set([
      'cwd', 'mode', 'slot', 'provider', 'prompt-file', 'session', 'worker', 'backend',
      'sandbox', 'verify-cmd', 'verify-shell', 'schema', 'output-schema', 'section',
      'timeout', 'verify-timeout', 'idle-timeout', 'max-brief-chars', 'max-repeat-fail',
    ]);
    if (nonEmptyFlags.has(name) && !String(value).trim()) {
      throw new Error(`Empty value for --${name}`);
    }

    if (repeatable.has(name)) {
      if (!Array.isArray(flags[name])) flags[name] = [];
      flags[name].push(String(value));
    } else {
      flags[name] = value;
    }
  }
  return { positionals, flags };
}

const SUBCOMMAND_FLAGS = {
  doctor: new Set(['worker', 'backend', 'codex-source', 'codex-bin', 'cwd', 'json', 'help']),
  run: new Set([
    'mode', 'cwd', 'slot', 'prompt', 'prompt-file', 'worker', 'backend', 'title',
    'codex-source', 'codex-bin', 'model', 'effort', 'sandbox', 'session',
    'new-session', 'ephemeral', 'allowed-path', 'allow-outside-dir', 'acceptance',
    'verify-cmd', 'verify-shell', 'host-verify', 'no-host-verify', 'strict-scope',
    'on-failure', 'image', 'base-ref', 'schema', 'output-schema', 'no-schema',
    'no-charter', 'worktree', 'worktree-name', 'isolate-cache', 'timeout',
    'verify-timeout', 'idle-timeout', 'max-brief-chars', 'max-repeat-fail',
    'break-on-loop', 'no-daemon', 'daemon', 'enable', 'disable', 'extra-arg',
    'reset-failures', 'no-lock', 'dry-run', 'verbose-events', 'help',
  ]),
  inspect: new Set(['section', 'offset', 'max-chars', 'help']),
  sessions: new Set(['cwd', 'provider', 'slot', 'reset', 'prune', 'days', 'help']),
  worktree: new Set(['cwd', 'force', 'help']),
  config: new Set(['help']),
  gc: new Set(['keep', 'days', 'max-mb', 'prune-sessions', 'dry-run', 'help']),
};

const FLAG_TYPO_HINTS = {
  repo: '--cwd',
  dir: '--cwd',
  workdir: '--cwd',
  path: '--cwd',
  file: '--prompt-file',
  reasoning: '--effort',
  'reasoning-effort': '--effort',
  verify: '--verify-cmd',
  'allowed-paths': '--allowed-path',
  'timeout-seconds': '--timeout',
};

function validateFlagsForSubcommand(sub, flags) {
  const allowed = SUBCOMMAND_FLAGS[sub];
  if (!allowed) return;
  for (const key of Object.keys(flags)) {
    if (!allowed.has(key)) {
      const hint = FLAG_TYPO_HINTS[key] ? ` Did you mean ${FLAG_TYPO_HINTS[key]}?` : '';
      fail(`Unknown flag "--${key}" for "${sub}".${hint} Run with --help.`);
    }
  }
}

function showHelp() {
  const text = `SuHelm (scripts/suhelm.mjs) — Cross-platform Multi-Agent Local CLI Orchestrator

Usage:
  node suhelm.mjs doctor [--worker codex-app-server|codex-exec] [--codex-source auto|desktop|cli] [--codex-bin <path>]
  node suhelm.mjs run [options]
  node suhelm.mjs inspect <job_id> [--section last_message|reasoning|turn_diff|events|progress|summary|structured] [--offset 0] [--max-chars 60000]
  node suhelm.mjs sessions [--cwd <dir>] [--provider <name>] [--reset --slot <name>]
  node suhelm.mjs worktree list|remove <path> [--cwd <dir>] [--force]
  node suhelm.mjs config show|init|set <key> <value>
  node suhelm.mjs gc [--keep 30] [--days 14]

Key run options:
  --mode dev|audit|plan-review|review|research   Execution role (default: dev)
  --cwd <dir>                                    Target working directory (default: cwd)
  --slot <name>                                  1:1 session slot name per repo+provider (default: default)
  --prompt <text> | --prompt-file <path>         Task prompt (or read from stdin)
  --worker codex-app-server|codex-exec           Worker driver selector (default: codex-app-server)
  --backend app-server|exec                      Codex protocol alias (default: app-server for Desktop sidebar visibility)
  --title <text>                                 Optional Codex Desktop sidebar title (app-server worker)
  --codex-source auto|desktop|cli                Choose Codex Desktop vs PATH CLI (default: auto/newest)
  --codex-bin <path>                             Explicit path to worker executable
  --model <model|inherit>                        Override model or inherit provider config
  --effort <level|inherit>                       Override reasoning effort (low|medium|high|xhigh|ultra|persistent|max|inherit)
  --sandbox inherit|read-only|workspace-write|danger-full-access
  --session <uuid> | --new-session | --ephemeral Session continuity controls (--ephemeral cannot combine with --session)
  --allowed-path <path>                          Repeatable scope boundary for native Git audit
  --allow-outside-dir <dir>                      Repeatable external dir allowed for scratch/artifacts
  --strict-scope                                 Fail (exit 1) when scope_ok is false
  --acceptance <text>                            Repeatable hard acceptance criterion
  --verify-cmd <cmd>                             Repeatable verification command (also run on host in writable dev mode)
  --verify-shell auto|pwsh|powershell|cmd|sh     Shell for host --verify-cmd (default: auto)
  --no-host-verify                               Skip outer host execution of --verify-cmd
  --on-failure diagnose_and_fix|report           Failure policy written into prompt contract
  --image <path>                                 Repeatable screenshot/design image (localImage in app-server, --image= in exec)
  --base-ref <git-ref>                           Scope ref for review/audit modes
  --schema <path> | --no-schema                  Override or disable structured output schema
  --worktree [--worktree-name <slug>] [--isolate-cache]
  --timeout <sec> | --verify-timeout <sec> | --idle-timeout <sec> | --max-repeat-fail <N> | --break-on-loop
  --enable <feature> | --disable <feature> | --extra-arg <arg>
  --reset-failures                               Reset consecutive failure circuit breaker
  --dry-run                                      Resolve driver/args/prompt and exit without running worker
`;
  process.stdout.write(text);
}

function normalizeCommandSignature(cmd) {
  const norm = String(cmd || '').replace(/\s+/g, ' ').trim();
  if (!norm) return '';
  return norm.length <= 200 ? norm : `${norm.slice(0, 120)}#${hashKey(norm)}`;
}

function resolveEffectiveSettings({ mode, flags, userConfig }) {
  const modeDef = userConfig.modeDefaults?.[mode] || {};
  const isReadOnlyMode = READ_ONLY_MODES.has(mode);
  const driver = resolveWorkerDriver({
    workerFlag: flags.worker,
    backendFlag: flags.backend,
    userConfig,
  });

  const binarySource = String(flags['codex-source'] || userConfig.binarySource || 'auto').toLowerCase();
  const customBin = String(flags['codex-bin'] || userConfig.codexBin || '').trim();
  const title = flags.title !== undefined ? String(flags.title) : '';

  const rawModel = flags.model ?? modeDef.model ?? userConfig.defaultModel ?? 'inherit';
  const model = !rawModel || rawModel === 'inherit' ? null : String(rawModel).trim();

  const rawEffort = flags.effort ?? modeDef.effort ?? userConfig.defaultEffort ?? 'inherit';
  const effort = !rawEffort || rawEffort === 'inherit' ? null : String(rawEffort).trim();

  let sandbox = flags.sandbox ?? modeDef.sandbox ?? (isReadOnlyMode ? 'read-only' : userConfig.defaultWriteSandbox ?? 'inherit');
  sandbox = String(sandbox || 'inherit').trim().toLowerCase();
  if (isReadOnlyMode) {
    const activeSandbox = flags.sandbox !== undefined ? flags.sandbox : modeDef.sandbox;
    if (activeSandbox != null && String(activeSandbox).trim().toLowerCase() !== 'read-only') {
      throw new Error(`${mode} requires --sandbox read-only. Use --mode dev for writes.`);
    }
    if (flags['host-verify'] || modeDef.hostVerify === true || userConfig.hostVerify === true) {
      throw new Error('--host-verify requires --mode dev');
    }
    sandbox = 'read-only';
  }
  if (!VALID_SANDBOXES.has(sandbox)) {
    throw new Error(`Invalid --sandbox "${sandbox}". Allowed: inherit, read-only, workspace-write, danger-full-access`);
  }

  let schemaPath = null;
  if (!flags['no-schema']) {
    if (flags.schema || flags['output-schema']) {
      schemaPath = path.resolve(expandHome(String(flags.schema || flags['output-schema'])));
      if (!fs.existsSync(schemaPath)) throw new Error(`Schema file not found: ${schemaPath}`);
    } else if (mode === 'audit') {
      schemaPath = path.join(SKILL_ROOT, 'schemas', 'audit.schema.json');
    } else if (mode === 'plan-review') {
      schemaPath = path.join(SKILL_ROOT, 'schemas', 'plan-review.schema.json');
    }
  }

  const timeoutSeconds = Number(flags.timeout ?? userConfig.timeoutSeconds ?? 3600);
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0 || timeoutSeconds > MAX_SAFE_TIMER_SECONDS) {
    throw new Error(`--timeout must be 0 (unlimited) or a number <= ${MAX_SAFE_TIMER_SECONDS} seconds`);
  }
  const rawVerifyTimeout = flags['verify-timeout'] ?? userConfig.hostVerifyTimeoutSeconds ?? timeoutSeconds;
  const verifyTimeoutSeconds = Number(rawVerifyTimeout);
  if (!Number.isFinite(verifyTimeoutSeconds) || verifyTimeoutSeconds < 0 || verifyTimeoutSeconds > MAX_SAFE_TIMER_SECONDS) {
    throw new Error(`--verify-timeout must be 0 (unlimited) or a number <= ${MAX_SAFE_TIMER_SECONDS} seconds`);
  }
  const verifyShell = String(flags['verify-shell'] || 'auto').trim().toLowerCase();
  const validVerifyShells = new Set(['auto', 'pwsh', 'powershell', 'cmd', 'sh']);
  if (!validVerifyShells.has(verifyShell)) {
    throw new Error(`Invalid --verify-shell "${verifyShell}". Allowed: auto, pwsh, powershell, cmd, sh`);
  }
  const idleTimeoutSeconds = Number(flags['idle-timeout'] ?? userConfig.idleTimeoutSeconds ?? 0);
  if (!Number.isFinite(idleTimeoutSeconds) || idleTimeoutSeconds < 0 || idleTimeoutSeconds > MAX_SAFE_TIMER_SECONDS) {
    throw new Error(`--idle-timeout must be 0 (disabled) or a number <= ${MAX_SAFE_TIMER_SECONDS} seconds`);
  }
  const maxBriefChars = Number(flags['max-brief-chars'] ?? userConfig.maxBriefChars ?? 6000);
  if (!Number.isFinite(maxBriefChars) || maxBriefChars < 0) {
    throw new Error('--max-brief-chars must be a finite non-negative number');
  }
  const maxRepeatFail = Number(flags['max-repeat-fail'] ?? userConfig.maxRepeatFail ?? 4);
  if (!Number.isInteger(maxRepeatFail) || maxRepeatFail < 1) {
    throw new Error('--max-repeat-fail must be a positive integer');
  }

  return {
    driver,
    worker: driver.id,
    provider: driver.provider,
    backend: driver.backend,
    binarySource,
    customBin,
    title,
    model,
    effort,
    sandbox,
    schemaPath,
    timeoutSeconds,
    verifyTimeoutSeconds,
    verifyShell,
    strictScope: Boolean(flags['strict-scope']),
    idleTimeoutSeconds,
    maxBriefChars,
    maxRepeatFail,
    maxConsecutiveReconnects: Number(userConfig.maxConsecutiveReconnects ?? 8),
    postTurnGraceSeconds: Number(userConfig.postTurnGraceSeconds ?? 20),
    useNoDaemonOnWindows: flags['no-daemon']
      ? true
      : flags.daemon
        ? false
        : userConfig.useNoDaemonOnWindows ?? 'auto',
  };
}

function composePrompt({
  userPrompt,
  mode,
  noCharter,
  allowedPaths,
  allowedOutsideDirs,
  acceptance,
  verifyCmds,
  onFailure,
  reviewScope,
  workspaceSyncFiles,
  workspaceSyncOmitted = 0,
  previousSandbox,
  currentSandbox,
}) {
  const sections = [];

  if (!noCharter) {
    if (mode === 'dev') sections.push(DEV_CHARTER);
    else if (mode === 'audit') sections.push(AUDIT_CHARTER);
    else if (mode === 'plan-review') sections.push(PLAN_REVIEW_CHARTER);
  }

  if (previousSandbox === 'read-only' && currentSandbox !== 'read-only' && currentSandbox !== 'inherit') {
    sections.push(
      '[Sandbox Restored]\nPrevious turn ran in read-only audit/review mode. Full write permissions for this turn have now been restored.',
    );
  }

  if (workspaceSyncFiles?.length) {
    const shown = workspaceSyncFiles.slice(0, 30);
    const hidden = Math.max(0, workspaceSyncFiles.length - shown.length) + workspaceSyncOmitted;
    const extra = hidden > 0 ? `\n- ... (${hidden} more files omitted)` : '';
    sections.push(
      `[Workspace Sync Note]\nSince the previous turn on this session, these workspace files changed externally (e.g. edits or commits by the lead architect). Re-read any relevant files before editing:\n${shown.map((f) => `- ${f}`).join('\n')}${extra}`,
    );
  }

  if (reviewScope?.isGitRepo && (reviewScope.baseRef || reviewScope.files?.length)) {
    const scopeLines = ['### Review Scope'];
    if (reviewScope.root) scopeLines.push(`- Repository root: ${reviewScope.root}`);
    if (reviewScope.baseRef) {
      scopeLines.push(
        `- Base ref: ${reviewScope.baseRef} (resolved: ${reviewScope.baseSha?.slice(0, 12) || '?'})`,
      );
      scopeLines.push(`- Merge base: ${reviewScope.mergeBaseSha?.slice(0, 12) || '?'}..${reviewScope.headSha?.slice(0, 12) || 'HEAD'}`);
      scopeLines.push(`- Diff range: git diff ${reviewScope.mergeBaseSha || reviewScope.baseRef}..HEAD (plus current dirty working tree)`);
    }
    if (reviewScope.files?.length) {
      const shown = reviewScope.files.slice(0, 80);
      const hidden = reviewScope.files.length - shown.length;
      const omitted = hidden > 0 ? `\n- ... (${hidden} more files omitted)` : '';
      scopeLines.push(
        `Changed files in scope (${reviewScope.files.length} total, relative to repository root):\n${shown.map((f) => `- ${f}`).join('\n')}${omitted}`,
      );
    } else if (reviewScope.baseRef) {
      scopeLines.push('- No changed files detected between merge-base and working tree.');
    }
    sections.push(scopeLines.join('\n'));
  }

  sections.push(userPrompt.trim());

  const contractLines = [];
  if (allowedPaths?.length) {
    contractLines.push('### Allowed Paths (Scope Boundary)');
    for (const p of allowedPaths) contractLines.push(`- ${p}`);
  }
  if (allowedOutsideDirs?.length) {
    contractLines.push('### Allowed Outside Directories (Scratch / Artifacts)');
    for (const d of allowedOutsideDirs) contractLines.push(`- ${d}`);
  }
  if (acceptance?.length) {
    contractLines.push('### Acceptance Criteria');
    for (const a of acceptance) contractLines.push(`- ${a}`);
  }
  if (verifyCmds?.length) {
    contractLines.push('### Verification Commands (must run & pass)');
    for (const c of verifyCmds) contractLines.push(`- \`${c}\``);
  }
  if (onFailure && (acceptance?.length || verifyCmds?.length)) {
    contractLines.push(`### On Failure Policy\n- ${onFailure}`);
  }
  if (contractLines.length) {
    sections.push(contractLines.join('\n'));
  }

  return `${sections.join('\n\n')}\n`;
}

function readPromptFromFlagsOrStdin(flags) {
  if (flags['prompt-file']) {
    const file = path.resolve(expandHome(String(flags['prompt-file'])));
    if (!fs.existsSync(file)) fail(`--prompt-file does not exist: ${file}`);
    return fs.readFileSync(file, 'utf8');
  }
  if (flags.prompt !== undefined) {
    return String(flags.prompt);
  }
  if (!process.stdin.isTTY) {
    return fs.readFileSync(0, 'utf8');
  }
  fail('Missing task prompt. Pass --prompt "...", --prompt-file <path>, or pipe prompt via stdin.');
}

function sessionsFilePath(runsHome) {
  return path.join(runsHome, 'sessions.json');
}

function makeSessionKey(repoKeyRoot, provider, slot) {
  return `${hashKey(normalizePathKey(repoKeyRoot))}:${provider}:${slot}`;
}

function makeLegacySessionKey(repoKeyRoot, slot) {
  return `${hashKey(normalizePathKey(repoKeyRoot))}:${slot}`;
}

function lookupSessionBinding(allSessions, repoKeyRoot, provider, slot) {
  const key = makeSessionKey(repoKeyRoot, provider, slot);
  if (Object.hasOwn(allSessions, key)) return { key, binding: allSessions[key] };
  if (provider === 'codex') {
    const legacyKey = makeLegacySessionKey(repoKeyRoot, slot);
    if (Object.hasOwn(allSessions, legacyKey)) return { key: legacyKey, binding: allSessions[legacyKey] };
  }
  return { key, binding: null };
}

function loadSessions(runsHome) {
  return readJsonSoft(sessionsFilePath(runsHome), {});
}

function updateSessions(runsHome, mutator) {
  const file = sessionsFilePath(runsHome);
  const lock = acquireFileLock(path.join(runsHome, 'sessions.lock'), { waitMs: 5000, label: 'sessions' });
  try {
    const all = readJsonStrictForUpdate(file, {});
    if (!all || typeof all !== 'object' || Array.isArray(all)) {
      throw new Error(`Invalid sessions state in ${file}`);
    }
    const next = mutator(all) || all;
    writeJsonAtomic(file, next);
    return next;
  } finally {
    lock.release();
  }
}

async function cmdDoctor(flags) {
  const runsHome = resolveRunsHome();
  const { config, configPath, exists: configExists } = loadUserConfig(runsHome);
  const driver = resolveWorkerDriver({
    workerFlag: flags.worker,
    backendFlag: flags.backend,
    userConfig: config,
  });
  const binarySource = String(flags['codex-source'] || config.binarySource || 'auto').toLowerCase();
  const customBin = String(flags['codex-bin'] || config.codexBin || '').trim();
  const probe = driver.discover({ binarySource, customBin });
  const providerDefaults = driver.readDefaults();
  const cwd = path.resolve(expandHome(String(flags.cwd || process.cwd())));
  const gitRes = await probeGitRoot(cwd);

  let caps = { acceptsNoDaemon: false, supportsAppServer: false };
  if (probe.found && probe.selected) {
    caps = driver.probeCapabilities(probe.selected.path);
  }

  printJson({
    ok: probe.found,
    platform: {
      os: process.platform,
      arch: process.arch,
      release: os.release(),
      node_version: process.version,
      shell: process.env.SHELL || process.env.ComSpec || 'unknown',
    },
    runs_home: runsHome,
    user_config: {
      path: configPath,
      exists: configExists,
      effective: config,
    },
    worker: {
      id: driver.id,
      provider: driver.provider,
      backend: driver.backend,
      preference: binarySource,
      selected: probe.selected || null,
      capabilities: caps,
    },
    codex_binary: {
      preference: binarySource,
      default_backend: config.defaultBackend,
      selected: probe.selected || null,
      cli_supports_app_server: caps.supportsAppServer,
      cli_accepts_no_daemon: caps.acceptsNoDaemon,
      passes_no_daemon_on_run:
        driver.backend === 'exec' &&
        process.platform === 'win32' &&
        (config.useNoDaemonOnWindows === true || (config.useNoDaemonOnWindows === 'auto' && caps.acceptsNoDaemon)),
      all_discovered: probe.candidates || [],
      error: probe.error || null,
    },
    codex_config_toml_non_sensitive: providerDefaults,
    subagents_note:
      'Both codex-app-server and codex-exec inherit ~/.codex/config.toml (multi_agent + [agents] concurrency), allowing GPT inside Codex to spawn internal subagents. codex-app-server threads carry source="vscode" so they appear natively in Codex Desktop.',
    cwd_git: gitRes,
  });
  process.exitCode = probe.found ? 0 : 1;
}

function matchesBuiltinSchema(value, schema) {
  const type = Array.isArray(value) ? 'array' : value === null ? 'null' : Number.isInteger(value) ? 'integer' : typeof value;
  if (![schema.type].flat().includes(type) || (schema.enum && !schema.enum.includes(value))) return false;
  if (type === 'array') return value.every((v) => matchesBuiltinSchema(v, schema.items));
  if (type !== 'object') return true;
  return schema.required.every((k) => Object.hasOwn(value, k)) &&
    Object.keys(value).every((k) => Object.hasOwn(schema.properties, k) && matchesBuiltinSchema(value[k], schema.properties[k]));
}

function usageWithRate(tokens) {
  return {
    ...tokens,
    cache_hit_rate_pct: tokens.input_tokens > 0
      ? Number((100 * tokens.cached_input_tokens / tokens.input_tokens).toFixed(2)) : null,
  };
}

function measureUsage(usage, resumeId, threadId, previous, usageScope = 'session') {
  const coreKeys = ['input_tokens', 'cached_input_tokens', 'output_tokens'];
  const optKeys = ['cache_write_input_tokens', 'reasoning_output_tokens'];
  const validCore = (u) => u && coreKeys.every((k) =>
    Number.isSafeInteger(u[k]) && u[k] >= 0) && u.cached_input_tokens <= u.input_tokens;
  if (!validCore(usage)) return { session: null, turn: null, reason: 'missing_or_invalid_usage' };
  const cleanUsage = Object.fromEntries([
    ...coreKeys.map((k) => [k, usage[k]]),
    ...optKeys.filter((k) => Number.isSafeInteger(usage[k]) && usage[k] >= 0).map((k) => [k, usage[k]]),
  ]);
  const measured = usageWithRate(cleanUsage);
  if (usageScope === 'turn') return { session: null, turn: measured, reason: null };
  if (!resumeId) return { session: measured, turn: measured, reason: null };
  if (threadId !== resumeId || previous?.threadId !== threadId || !validCore(previous)) {
    return { session: measured, turn: null, reason: 'missing_same_thread_baseline' };
  }
  const delta = {};
  for (const k of coreKeys) delta[k] = cleanUsage[k] - previous[k];
  for (const k of optKeys) {
    if (cleanUsage[k] !== undefined && Number.isSafeInteger(previous[k]) && cleanUsage[k] >= previous[k]) {
      delta[k] = cleanUsage[k] - previous[k];
    }
  }
  return validCore(delta) ? { session: measured, turn: usageWithRate(delta), reason: null }
    : { session: measured, turn: null, reason: 'non_monotonic_usage' };
}

function clipStr(value, maxLen) {
  if (typeof value !== 'string') return value ?? null;
  return value.length > maxLen ? `${value.slice(0, maxLen)}...` : value;
}

function summarizeLargeStructured(structured) {
  if (!structured || typeof structured !== 'object') return null;
  const preview = {};
  if (typeof structured.verdict === 'string') preview.verdict = clipStr(structured.verdict, 40);
  if (typeof structured.summary === 'string') {
    preview.summary = structured.summary.length > 600
      ? `${structured.summary.slice(0, 600)}...(truncated)`
      : structured.summary;
  }
  const listKey = Array.isArray(structured.findings)
    ? 'findings'
    : Array.isArray(structured.risks)
      ? 'risks'
      : null;
  if (listKey) {
    const items = structured[listKey];
    const counts = { P0: 0, P1: 0, P2: 0 };
    for (const item of items) {
      if (item && Object.hasOwn(counts, item.severity)) counts[item.severity] += 1;
    }
    preview[`${listKey}_total`] = items.length;
    preview.severity_counts = counts;
    preview.top_items = items
      .filter((i) => i && (i.severity === 'P0' || i.severity === 'P1'))
      .slice(0, 5)
      .map((i) => ({
        id: clipStr(i.id, 40),
        severity: i.severity,
        title: clipStr(i.title || i.area || '', 200),
        file: clipStr(i.file, 200),
        line: i.line ?? null,
      }));
  }
  if (Array.isArray(structured.missing_prerequisites)) {
    preview.missing_prerequisites_total = structured.missing_prerequisites.length;
  }
  if (Array.isArray(structured.suggested_amendments)) {
    preview.suggested_amendments_total = structured.suggested_amendments.length;
  }
  return preview;
}

function matchesBasicCustomSchema(value, schema) {
  if (!schema || typeof schema !== 'object') return { checked: false, valid: true };
  let checked = false;
  if (schema.type !== undefined) {
    checked = true;
    const types = [schema.type].flat();
    const actual = Array.isArray(value)
      ? 'array'
      : value === null
        ? 'null'
        : Number.isInteger(value)
          ? 'integer'
          : typeof value;
    const okType = types.includes(actual) || (actual === 'integer' && types.includes('number'));
    if (!okType) return { checked: true, valid: false };
  }
  if (Array.isArray(schema.required)) {
    checked = true;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { checked: true, valid: false };
    if (!schema.required.every((k) => Object.hasOwn(value, k))) return { checked: true, valid: false };
  }
  return { checked, valid: true };
}

function compactResult(summary) {
  const HARD_BYTE_CAP = 32_000;
  const audit = { ...summary.git_audit };
  for (const [key, files] of Object.entries(audit)) {
    if (!Array.isArray(files) || files.length <= 100) continue;
    audit[`${key}_total`] = files.length;
    audit[key] = files.slice(0, 100);
  }
  if (typeof audit.diff_stat === 'string' && audit.diff_stat.length > 4000) {
    audit.diff_stat_total_chars = audit.diff_stat.length;
    audit.diff_stat = paginateText(audit.diff_stat, 0, 4000).content;
  }
  const result = { ...summary, git_audit: audit };
  if (summary.structured && Buffer.byteLength(JSON.stringify(summary.structured), 'utf8') > 16_000) {
    result.structured = summarizeLargeStructured(summary.structured);
    result.structured_truncated = true;
    result.last_message = 'Structured output previewed; full JSON is in artifacts.structured_file.';
    result.last_message_truncated = true;
  }
  // Enforce progressive UTF-8 byte budget (~20 KB soft trim, <=32 KB guaranteed hard ceiling including trailing newline).
  const byteSize = (obj = result) => Buffer.byteLength(JSON.stringify(obj, null, 2), 'utf8') + 1;
  if (byteSize() > 20_000) {
    if (Array.isArray(result.failed_commands)) {
      result.failed_commands = result.failed_commands.slice(-3).map((fc) => ({
        ...fc,
        output_tail: clipStr(fc.output_tail, 400),
      }));
    }
    if (Array.isArray(result.host_verify)) {
      result.host_verify = result.host_verify.map((hv) => ({
        ...hv,
        outputTail: clipStr(hv.outputTail, 1000),
      }));
    }
    result.callback_compacted = true;
  }
  if (byteSize() > HARD_BYTE_CAP) {
    if (typeof audit.diff_stat === 'string' && audit.diff_stat.length > 1500) {
      audit.diff_stat_total_chars ||= audit.diff_stat.length;
      audit.diff_stat = paginateText(audit.diff_stat, 0, 1500).content;
    }
    for (const [key, files] of Object.entries(audit)) {
      if (!Array.isArray(files) || files.length <= 25) continue;
      audit[`${key}_total`] ||= files.length;
      audit[key] = files.slice(0, 25);
    }
    result.callback_compacted = true;
  }
  if (byteSize() > HARD_BYTE_CAP) {
    // Drop redundant codex mirror (worker already carries identical fields) and trim tails harder.
    delete result.codex;
    if (Array.isArray(result.host_verify)) {
      const totalHv = result.host_verify.length;
      result.host_verify = result.host_verify.slice(0, 5).map((hv) => ({
        command: clipStr(hv.command, 160),
        shell: hv.shell,
        passed: hv.passed,
        exitCode: hv.exitCode,
        timedOut: hv.timedOut,
        failureKind: hv.failureKind,
        durationMs: hv.durationMs,
        outputTail: clipStr(hv.outputTail, 240),
      }));
      if (totalHv > 5) result.host_verify_total = totalHv;
    }
    if (Array.isArray(result.failed_commands)) {
      result.failed_commands = result.failed_commands.slice(-2).map((fc) => ({
        command: clipStr(fc.command, 160),
        exit_code: fc.exit_code,
        output_tail: clipStr(fc.output_tail, 160),
      }));
    }
    if (typeof audit.diff_stat === 'string' && audit.diff_stat.length > 400) {
      audit.diff_stat_total_chars ||= audit.diff_stat.length;
      audit.diff_stat = paginateText(audit.diff_stat, 0, 400).content;
    }
    for (const [key, files] of Object.entries(audit)) {
      if (!Array.isArray(files) || files.length <= 10) continue;
      audit[`${key}_total`] ||= files.length;
      audit[key] = files.slice(0, 10);
    }
    if (!summary.structured && typeof result.last_message === 'string' && result.last_message.length > 1500) {
      const cut = truncateMarkdownSafe(result.last_message, 1500);
      result.last_message = cut.text;
      result.last_message_truncated = true;
      result.last_message_next_offset = cut.nextOffset;
    }
    if (result.structured && !result.structured_truncated) {
      result.structured = summarizeLargeStructured(summary.structured);
      result.structured_truncated = true;
      result.last_message_truncated = true;
      result.last_message_next_offset = null;
    }
  }
  if (byteSize() > HARD_BYTE_CAP) {
    // Guaranteed bounded emergency fallback preserving gates, errors, counts, and artifact paths.
    const compactDetail = result.error_detail
      ? {
          root_error: clipStr(result.error_detail.root_error, 400),
          termination_reason: clipStr(result.error_detail.termination_reason, 80),
          reconnect_events: result.error_detail.reconnect_events || 0,
          secondary_errors: Array.isArray(result.error_detail.secondary_errors)
            ? result.error_detail.secondary_errors.slice(0, 3).map((e) => clipStr(e, 160))
            : [],
        }
      : null;
    const fallback = {
      ok: result.ok,
      execution_ok: result.execution_ok,
      verify_ok: result.verify_ok,
      scope_ok: result.scope_ok,
      deliverable_ok: result.deliverable_ok,
      job_id: result.job_id,
      mode: result.mode,
      slot: clipStr(result.slot, 120),
      status: result.status,
      duration_ms: result.duration_ms,
      worker: result.worker
        ? {
            id: result.worker.id,
            model: clipStr(result.worker.model, 80),
            effort: clipStr(result.worker.effort, 40),
            requested_sandbox: result.worker.requested_sandbox,
            effective_sandbox: result.worker.effective_sandbox,
            effective_sandbox_source: result.worker.effective_sandbox_source,
          }
        : null,
      thread_id: clipStr(result.thread_id, 120),
      resumed: result.resumed,
      turn_changed_files_total: summary.git_audit?.turn_changed_files?.length ?? 0,
      unexpected_changed_files_total: summary.git_audit?.unexpected_changed_files?.length ?? 0,
      host_verify_total: Array.isArray(summary.host_verify) ? summary.host_verify.length : 0,
      host_verify_failed: Array.isArray(summary.host_verify) ? summary.host_verify.filter((h) => !h.passed).length : 0,
      structured: result.structured ? summarizeLargeStructured(summary.structured) : null,
      structured_truncated: Boolean(result.structured),
      last_message: 'Callback exceeded 32KB budget; inspect artifacts.summary_file or artifacts.result_file.',
      last_message_truncated: true,
      last_message_next_offset: null,
      warnings: Array.isArray(result.warnings) ? result.warnings.slice(0, 12).map((w) => clipStr(w, 160)) : [],
      circuit_breaker: result.circuit_breaker,
      retry_recommended: result.retry_recommended,
      error: clipStr(result.error, 500),
      error_detail: compactDetail,
      artifacts: result.artifacts
        ? {
            job_dir: clipStr(result.artifacts.job_dir, 400),
            summary_file: clipStr(result.artifacts.summary_file, 400),
            result_file: clipStr(result.artifacts.result_file, 400),
            structured_file: clipStr(result.artifacts.structured_file, 400),
          }
        : null,
      takeover_command: clipStr(result.takeover_command, 300),
      callback_compacted: true,
    };
    if (byteSize(fallback) > HARD_BYTE_CAP) {
      fallback.structured = null;
      fallback.warnings = fallback.warnings.slice(0, 5);
      fallback.takeover_command = null;
      fallback.error = clipStr(fallback.error, 200);
      if (fallback.error_detail) {
        fallback.error_detail = {
          root_error: clipStr(fallback.error_detail.root_error, 200),
          termination_reason: fallback.error_detail.termination_reason,
          reconnect_events: fallback.error_detail.reconnect_events,
        };
      }
    }
    return fallback;
  }
  return result;
}

function acquireSessionLock(runsHome, key) {
  return acquireFileLock(path.join(runsHome, 'locks', `session-${hashKey(key)}.lock`), {
    waitMs: 3000, staleMs: 300_000, label: 'session',
  });
}

async function cmdRun(flags) {
  // Guard against recursive bidirectional delegation loops (e.g. Host A -> Worker B -> Host A).
  const currentDepth = Math.max(0, Number.parseInt(process.env.SUHELM_DEPTH || '0', 10) || 0);
  const maxDepthRaw = process.env.SUHELM_MAX_DEPTH;
  const maxDepth = maxDepthRaw !== undefined && maxDepthRaw !== '' ? Number.parseInt(maxDepthRaw, 10) : 2;
  if (Number.isInteger(maxDepth) && maxDepth > 0 && currentDepth >= maxDepth) {
    fail(`Delegation depth limit reached (SUHELM_DEPTH=${currentDepth} >= ${maxDepth}). Refusing recursive worker dispatch.`, {
      circuit_breaker: 'max_delegation_depth',
      retry_recommended: false,
    });
  }

  const runsHome = resolveRunsHome();
  const { config: userConfig } = loadUserConfig(runsHome);

  const mode = String(flags.mode || 'dev').toLowerCase();
  if (!VALID_MODES.has(mode)) {
    fail(`Invalid --mode "${mode}". Allowed: ${[...VALID_MODES].join(', ')}`);
  }

  const isEphemeral = Boolean(flags.ephemeral);
  if (isEphemeral && flags.session) {
    fail('--ephemeral cannot be combined with --session');
  }

  const effective = resolveEffectiveSettings({ mode, flags, userConfig });
  const driver = effective.driver;

  const rawPrompt = readPromptFromFlagsOrStdin(flags);
  const initialCwd = safeRealpath(expandHome(String(flags.cwd || process.cwd())));
  if (!fs.existsSync(initialCwd) || !fs.statSync(initialCwd).isDirectory()) {
    fail(`Target --cwd directory does not exist: ${initialCwd}`);
  }

  const allowedOutsideDirs = (flags['allow-outside-dir'] || []).map((p) => {
    const raw = String(p || '').trim();
    if (!raw) fail('Empty --allow-outside-dir value');
    return safeRealpath(path.resolve(initialCwd, expandHome(raw)));
  });

  const images = (flags.image || []).map((p) => {
    const abs = path.resolve(initialCwd, expandHome(p));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      fail(`Image file not found: ${abs}`);
    }
    return abs;
  });
  driver.validateInputs({
    mode,
    sandbox: effective.sandbox,
    images,
    extraArgs: flags['extra-arg'] || [],
  });

  if (
    effective.sandbox !== 'read-only' &&
    mode === 'dev' &&
    (flags['verify-cmd'] || []).length > 0 &&
    flags['host-verify'] !== false &&
    !flags['no-host-verify']
  ) {
    for (const cmd of flags['verify-cmd']) {
      selectVerifyShell(cmd, effective.verifyShell);
    }
  }

  const binaryResult = driver.discover({
    binarySource: effective.binarySource,
    customBin: effective.customBin,
    customOnly: true,
  });
  if (!binaryResult.found || !binaryResult.selected) {
    fail(binaryResult.error || `Worker binary not found for ${driver.id}`);
  }
  const selectedBin = binaryResult.selected;
  const providerDefaults = driver.readDefaults();

  const isDryRun = Boolean(flags['dry-run']);
  const initialGitProbe = await probeGitRoot(initialCwd);
  const initialRepoKeyRoot = initialGitProbe.root || initialCwd;
  const slot = String(flags.slot || 'default').trim() || 'default';

  const schemaObject = effective.schemaPath ? readJsonStrictForUpdate(effective.schemaPath) : null;

  if (isDryRun) {
    const allSessions = isEphemeral || flags.worktree ? {} : loadSessions(runsHome);
    const existingBinding = isEphemeral || flags.worktree
      ? null
      : lookupSessionBinding(allSessions, initialRepoKeyRoot, driver.provider, slot).binding;
    let resumeThreadId = null;
    if (flags.session) resumeThreadId = String(flags.session).trim();
    else if (!flags['new-session'] && !isEphemeral && !flags.worktree && existingBinding?.threadId) {
      resumeThreadId = existingBinding.threadId;
    }
    const sameThread = Boolean(resumeThreadId && resumeThreadId === existingBinding?.threadId && !flags['new-session']);
    const previousSandbox = sameThread ? existingBinding.lastSandbox : null;
    if (previousSandbox === 'read-only' && effective.sandbox === 'inherit') {
      const restore = existingBinding.preReadOnlySandbox || providerDefaults.sandbox_mode;
      if (['workspace-write', 'danger-full-access'].includes(restore)) effective.sandbox = restore;
    }
    const allowedPaths = resolveAllowedPaths(flags['allowed-path'], initialCwd, initialRepoKeyRoot)
      .map((rel) => path.relative(initialCwd, path.resolve(initialRepoKeyRoot, rel)) || '.');
    let reviewScope = null;
    if (flags['base-ref'] !== undefined) {
      reviewScope = await resolveReviewScope(initialCwd, String(flags['base-ref']));
    }
    const finalPrompt = composePrompt({
      userPrompt: rawPrompt,
      mode,
      noCharter: Boolean(flags['no-charter']),
      allowedPaths,
      allowedOutsideDirs,
      acceptance: flags.acceptance || [],
      verifyCmds: flags['verify-cmd'] || [],
      onFailure: String(flags['on-failure'] || 'diagnose_and_fix'),
      reviewScope,
      workspaceSyncFiles: [],
      previousSandbox,
      currentSandbox: effective.sandbox,
    });
    const prepared = driver.prepare({
      binPath: selectedBin.path,
      mode,
      workingCwd: initialCwd,
      isGitRepo: initialGitProbe.isGitRepo,
      isResume: Boolean(resumeThreadId),
      resumeSessionId: resumeThreadId,
      isEphemeral,
      resultFile: '<job_dir>/result.md',
      effective,
      previousSandbox,
      providerDefaults,
      schemaPath: effective.schemaPath,
      schemaObject,
      rawPrompt,
      finalPrompt,
      images,
      enables: flags.enable || [],
      disables: flags.disable || [],
      extraArgs: flags['extra-arg'] || [],
    });
    const dryEffectiveSandbox =
      effective.sandbox === 'inherit' ? providerDefaults.sandbox_mode || 'inherit' : effective.sandbox;
    const workerSummary = {
      id: driver.id,
      provider: driver.provider,
      backend: driver.backend,
      bin: selectedBin.path,
      source: selectedBin.source,
      version: selectedBin.version,
      no_daemon: prepared.useNoDaemon,
      model: effective.model || providerDefaults.model || 'inherit',
      effort: effective.effort || providerDefaults.model_reasoning_effort || 'inherit',
      sandbox: effective.sandbox,
      requested_sandbox: effective.sandbox,
      effective_sandbox: dryEffectiveSandbox,
    };
    printJson({
      ok: true,
      dry_run: true,
      mode,
      slot,
      cwd: initialCwd,
      worktree_requested: Boolean(flags.worktree),
      timeout_seconds: effective.timeoutSeconds,
      verify_timeout_seconds: effective.verifyTimeoutSeconds,
      worker: workerSummary,
      codex: {
        bin: workerSummary.bin,
        source: workerSummary.source,
        backend: workerSummary.backend,
        version: workerSummary.version,
        no_daemon: workerSummary.no_daemon,
        model: workerSummary.model,
        effort: workerSummary.effort,
        sandbox: workerSummary.sandbox,
        requested_sandbox: workerSummary.requested_sandbox,
        effective_sandbox: workerSummary.effective_sandbox,
      },
      resumed: Boolean(resumeThreadId),
      thread_id: resumeThreadId,
      thread_title: prepared.title || null,
      allowed_paths: allowedPaths,
      allowed_outside_dirs: allowedOutsideDirs,
      review_scope: reviewScope,
      args: prepared.args,
      ...prepared.dryRunDetails,
      prompt: finalPrompt,
    });
    return;
  }

  ensureDir(runsHome);

  let worktreeInfo = null;
  let workingCwd = initialCwd;
  let repoKeyRoot = initialRepoKeyRoot;
  let sessionKey = makeSessionKey(repoKeyRoot, driver.provider, slot);
  let codexSpawned = false;

  const jobId = generateJobId(mode);
  const jobDir = path.join(runsHome, 'jobs', jobId);
  const eventsFile = path.join(jobDir, 'events.jsonl');
  const progressFile = path.join(jobDir, 'progress.log');
  const reasoningFile = path.join(jobDir, 'reasoning.md');
  const resultFile = path.join(jobDir, 'result.md');
  const structuredFile = path.join(jobDir, 'structured.json');
  const patchFile = path.join(jobDir, 'turn.patch');
  const metaFile = path.join(jobDir, 'meta.json');
  const summaryFile = path.join(jobDir, 'summary.json');

  const writeProgress = (line) => {
    const ts = new Date().toTimeString().slice(0, 8);
    try {
      fs.appendFileSync(progressFile, `[${ts}] ${line}\n`, 'utf8');
    } catch {
      // Non-fatal.
    }
  };

  let repoLock, sessionLock, meta;
  const logs = [];
  function openLog(file) {
    const stream = fs.createWriteStream(file, { flags: 'a', encoding: 'utf8' });
    logs.push({ stream, done: finished(stream).catch((err) => err) });
    return stream;
  }
  async function closeLogs() {
    const pending = logs.splice(0);
    for (const { stream } of pending) stream.end();
    const errors = await Promise.all(pending.map((log) => log.done));
    if (errors.some(Boolean)) throw errors.find(Boolean);
  }
  const cancel = new AbortController();
  let userCancelled = false;
  const onSignal = () => {
    userCancelled = true;
    cancel.abort();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    if (!flags.worktree && !isEphemeral) {
      sessionLock = acquireSessionLock(runsHome, sessionKey);
    }
    const preBinding = isEphemeral
      ? null
      : lookupSessionBinding(loadSessions(runsHome), repoKeyRoot, driver.provider, slot).binding;
    if (
      !flags.worktree &&
      !flags['new-session'] &&
      !flags['reset-failures'] &&
      !isEphemeral &&
      !flags.session &&
      preBinding &&
      (preBinding.consecutiveFailures || 0) >= 3
    ) {
      fail(
        `Circuit breaker tripped: slot "${slot}" has ${preBinding.consecutiveFailures} consecutive failed turns. Inspect prior failure before continuing, or pass --reset-failures / --new-session.`,
        {
          circuit_breaker: 'max_consecutive_failures',
          retry_recommended: false,
          last_job_id: preBinding.lastJobId || null,
          thread_id: preBinding.threadId || null,
        },
      );
    }
    if (flags['allowed-path']?.length) {
      resolveAllowedPaths(flags['allowed-path'], initialCwd, initialRepoKeyRoot);
    }
    if (flags.worktree) {
      worktreeInfo = await createIsolatedWorktree(initialCwd, flags['worktree-name'] || flags.slot || mode);
      workingCwd = safeRealpath(worktreeInfo.worktreeCwd);
      const wtProbe = await probeGitRoot(workingCwd);
      repoKeyRoot = wtProbe.root || workingCwd;
      sessionKey = makeSessionKey(repoKeyRoot, driver.provider, slot);
      if (!isEphemeral) sessionLock = acquireSessionLock(runsHome, sessionKey);
    }
    const repoLockPath = path.join(runsHome, 'locks', `repo-${hashKey(normalizePathKey(repoKeyRoot))}.lock`);
    const repoLockBeforeRo = effective.sandbox === 'read-only' ? inspectLockOwner(repoLockPath, 6 * 3600_000) : null;
    // Keep the repository write lock provider-independent so different workers cannot write concurrently to the same checkout.
    if (effective.sandbox !== 'read-only' && !flags.worktree && !flags['no-lock']) {
      repoLock = acquireFileLock(repoLockPath, { waitMs: 3000, staleMs: 6 * 3600_000, label: `write:${repoKeyRoot}` });
    }
    const existingLookup = isEphemeral
      ? { key: sessionKey, binding: null }
      : lookupSessionBinding(loadSessions(runsHome), repoKeyRoot, driver.provider, slot);
    const existingBinding = existingLookup.binding;
    try {
      if (existingBinding?.lastJobId) reconcileOrphanJob(runsHome, existingBinding.lastJobId);
      reconcileOrphanJobsForScope(runsHome, { repoRoot: repoKeyRoot });
    } catch {
      // Non-fatal orphan reconciliation.
    }
    if (
      flags.worktree &&
      !flags['new-session'] &&
      !flags['reset-failures'] &&
      !isEphemeral &&
      !flags.session &&
      existingBinding &&
      (existingBinding.consecutiveFailures || 0) >= 3
    ) {
      fail(
        `Circuit breaker tripped: slot "${slot}" has ${existingBinding.consecutiveFailures} consecutive failed turns. Inspect prior failure before continuing, or pass --reset-failures / --new-session.`,
        {
          circuit_breaker: 'max_consecutive_failures',
          retry_recommended: false,
          last_job_id: existingBinding.lastJobId || null,
          thread_id: existingBinding.threadId || null,
        },
      );
    }

    let resumeThreadId = null;
    if (flags.session) {
      resumeThreadId = String(flags.session).trim();
    } else if (!flags['new-session'] && !isEphemeral && existingBinding?.threadId) {
      resumeThreadId = existingBinding.threadId;
    }

    const sameThread = Boolean(resumeThreadId && resumeThreadId === existingBinding?.threadId && !flags['new-session']);
    const previousSandbox = sameThread ? existingBinding.lastSandbox : null;
    if (previousSandbox === 'read-only' && effective.sandbox === 'inherit') {
      const restore = existingBinding.preReadOnlySandbox || providerDefaults.sandbox_mode;
      if (['workspace-write', 'danger-full-access'].includes(restore)) effective.sandbox = restore;
    }
    const readOnly = effective.sandbox === 'read-only';
    const allowedPaths = resolveAllowedPaths(flags['allowed-path'], workingCwd, repoKeyRoot, worktreeInfo?.repoRoot)
      .map((rel) => path.relative(workingCwd, path.resolve(repoKeyRoot, rel)) || '.');
    const beforeSnap = await captureWorkspaceSnapshot(workingCwd, { readOnly, untrackedMode: 'all' });
    if (beforeSnap.error) {
      fail(`Pre-turn Git snapshot failed: ${beforeSnap.error}`, {
        git_snapshot_error: beforeSnap.error,
        retry_recommended: false,
      });
    }

    let workspaceSyncFiles = [];
    let workspaceSyncOmitted = 0;
    if (sameThread && beforeSnap.isGitRepo) {
      const priorDirty = new Set(existingBinding.lastDirtyFiles || []);
      const current = new Set(beforeSnap.dirtyFiles);
      const changedSet = new Set(
        [...new Set([...priorDirty, ...current])].filter((f) => {
          const old = existingBinding.lastDirtyFingerprints?.[f];
          const now = beforeSnap.fingerprints[f];
          return !priorDirty.has(f) || !current.has(f) || old?.size !== now?.size || old?.mtimeMs !== now?.mtimeMs;
        }),
      );
      const headerItems = [];
      if (beforeSnap.head && existingBinding.lastHead !== beforeSnap.head) {
        const fromLabel = existingBinding.lastHead ? existingBinding.lastHead.slice(0, 8) : '(unborn)';
        headerItems.push(`(HEAD advanced ${fromLabel} -> ${beforeSnap.head.slice(0, 8)})`);
        const committed = await collectCommittedDiffFiles(beforeSnap.root, existingBinding.lastHead, beforeSnap.head, 30);
        for (const f of committed.files) changedSet.add(f);
        workspaceSyncOmitted = Math.max(0, committed.total - committed.files.length);
      }
      if (existingBinding.lastDirtyFilesTruncated) {
        headerItems.push(`(prior dirty snapshot was capped at ${existingBinding.lastDirtyFiles?.length || 0}/${existingBinding.lastDirtyFilesTotal || '?'} files)`);
      }
      workspaceSyncFiles = [...headerItems, ...[...changedSet].sort()];
    }

    let reviewScope = null;
    if (flags['base-ref'] !== undefined) {
      reviewScope = await resolveReviewScope(workingCwd, String(flags['base-ref']));
    }

    const acceptance = flags.acceptance || [];
    const verifyCmds = flags['verify-cmd'] || [];
    const onFailure = String(flags['on-failure'] || 'diagnose_and_fix');

    const finalPrompt = composePrompt({
      userPrompt: rawPrompt,
      mode,
      noCharter: Boolean(flags['no-charter']),
      allowedPaths,
      allowedOutsideDirs,
      acceptance,
      verifyCmds,
      onFailure,
      reviewScope,
      workspaceSyncFiles,
      workspaceSyncOmitted,
      previousSandbox,
      currentSandbox: effective.sandbox,
    });

    const prepared = driver.prepare({
      binPath: selectedBin.path,
      mode,
      workingCwd,
      isGitRepo: beforeSnap.isGitRepo,
      isResume: Boolean(resumeThreadId),
      resumeSessionId: resumeThreadId,
      isEphemeral,
      resultFile,
      effective,
      previousSandbox,
      providerDefaults,
      schemaPath: effective.schemaPath,
      schemaObject,
      rawPrompt,
      finalPrompt,
      images,
      enables: flags.enable || [],
      disables: flags.disable || [],
      extraArgs: flags['extra-arg'] || [],
    });

    const extraEnv = { SUHELM_DEPTH: String(currentDepth + 1) };
    if (flags['isolate-cache']) {
      const cacheRoot = ensureDir(path.join(jobDir, '.codex-cache'));
      extraEnv.CARGO_TARGET_DIR = path.join(cacheRoot, 'cargo-target');
      extraEnv.UV_CACHE_DIR = path.join(cacheRoot, 'uv-cache');
      extraEnv.PYTEST_CACHE_DIR = path.join(cacheRoot, 'pytest-cache');
    }

    const startedAtIso = new Date().toISOString();
    const startedMs = Date.now();
    const watchCommand = formatWatchCommand(path.join(__dirname, 'watch.mjs'), jobId);
    ensureDir(jobDir);
    meta = {
      job_id: jobId,
      status: 'running',
      phase: 'spawning',
      mode,
      slot,
      cwd: workingCwd,
      repo_root: beforeSnap.root,
      branch: beforeSnap.branch,
      worktree: worktreeInfo,
      worker_id: driver.id,
      worker_provider: driver.provider,
      codex_bin: selectedBin.path,
      codex_version: selectedBin.version,
      codex_source: selectedBin.source,
      codex_backend: driver.backend,
      no_daemon: prepared.useNoDaemon,
      model: effective.model || providerDefaults.model || 'inherit',
      effort: effective.effort || providerDefaults.model_reasoning_effort || 'inherit',
      sandbox: effective.sandbox,
      resumed: Boolean(resumeThreadId),
      thread_id: resumeThreadId,
      thread_title: prepared.title || null,
      watch_command: watchCommand,
      pid: process.pid,
      started_at: startedAtIso,
      updated_at: startedAtIso,
      last_activity_at: startedAtIso,
      current_activity: `starting ${driver.id}`,
      files_touched_count: 0,
      subagent_events: 0,
      usage: null,
    };
    const persistMeta = () => {
      meta.updated_at = new Date().toISOString();
      try {
        writeJsonAtomic(metaFile, meta);
      } catch {
        // Non-fatal during streaming.
      }
    };
    writeJsonAtomic(metaFile, meta);
    // Print exact single-job watch command to stderr immediately on launch (never touches stdout JSON).
    process.stderr.write(`[suhelm] job=${jobId} watch: ${watchCommand}\n`);

    writeProgress(
      `start job=${jobId} mode=${mode} worker=${driver.id} bin=${path.basename(selectedBin.path)}(${selectedBin.version || '?'}) model=${meta.model} effort=${meta.effort} sandbox=${meta.sandbox} resumed=${meta.resumed}`,
    );

    const eventsStream = openLog(eventsFile);
    let reasoningStream = null;
    let eventsBytes = 0;
    let eventsFilteredCount = 0;
    let eventsDroppedCount = 0;
    let eventsDroppedBytes = 0;
    const verboseEvents = Boolean(flags['verbose-events']) || process.env.SUHELM_VERBOSE_EVENTS === '1';
    const NOISY_EVENT_RE = /"method"\s*:\s*"(?:item\/commandExecution\/outputDelta|item\/agentMessage\/delta|item\/reasoning\/(?:summaryTextDelta|textDelta)|turn\/diff\/updated)"/;

    let activeThreadId = resumeThreadId;
    let lastAgentMessage = '';
    let failedMessage = null;
    let lastEventError = '';
    let lastClassifiableError = '';
    let usage = null;
    let circuitBreaker = null;
    const warnings = [];
    if (worktreeInfo?.dirtyBaseWarning) warnings.push('dirty_base_worktree_uses_HEAD_only');
    if (sameThread && existingBinding) {
      const drifts = [];
      if (existingBinding.lastModel && existingBinding.lastModel !== meta.model) {
        drifts.push(`model:${existingBinding.lastModel}->${meta.model}`);
      }
      if (existingBinding.lastEffort && existingBinding.lastEffort !== meta.effort) {
        drifts.push(`effort:${existingBinding.lastEffort}->${meta.effort}`);
      }
      if (existingBinding.lastCodexBin && normalizePathKey(existingBinding.lastCodexBin) !== normalizePathKey(selectedBin.path)) {
        drifts.push('codex_bin');
      }
      if (drifts.length) warnings.push(`resume_config_changed:${drifts.join(',')}`);
    }
    const touchedPathsFromEvents = new Set();
    const failedCommands = [];
    let lastFailedCmdSig = '';
    let repeatFailCount = 0;

    // Single normalized event consumer shared across all Worker Drivers.
    const events = {
      onChildSpawned: (pid) => {
        codexSpawned = true;
        meta.codex_pid = pid;
        meta.phase = 'running';
        persistMeta();
      },
      onRawLine: (line) => {
        meta.last_activity_at = new Date().toISOString();
        if (!verboseEvents && NOISY_EVENT_RE.test(line)) {
          eventsFilteredCount += 1;
          return;
        }
        const chunk = `${line}\n`;
        const chunkBytes = Buffer.byteLength(chunk, 'utf8');
        if (eventsBytes + chunkBytes <= MAX_LOG_BYTES) {
          eventsStream.write(chunk);
          eventsBytes += chunkBytes;
        } else {
          eventsDroppedCount += 1;
          eventsDroppedBytes += chunkBytes;
        }
      },
      onStderrLine: (line) => writeProgress(`[stderr] ${line.slice(0, 220)}`),
      onProgress: (line) => {
        if (line === '[turn.completed] ok') {
          meta.phase = 'finalizing';
          persistMeta();
        }
        writeProgress(line);
      },
      onSessionId: (sid) => {
        activeThreadId = sid;
        meta.thread_id = sid;
        meta.phase = 'thinking';
        writeProgress(`[thread] ${sid}`);
        persistMeta();
      },
      onAgentMessage: (text) => {
        lastAgentMessage = text;
        meta.phase = 'responding';
        meta.current_activity = 'produced final answer';
        writeProgress(`[answer] ${text.slice(0, 140).replace(/\s+/g, ' ')}`);
        persistMeta();
      },
      onReasoning: (text) => {
        const trimmed = String(text || '').trim();
        if (!trimmed) return;
        reasoningStream ||= openLog(reasoningFile);
        reasoningStream.write(`---\n${trimmed}\n\n`);
        meta.phase = 'thinking';
        meta.current_activity = 'reasoning';
        writeProgress('[thinking] (recorded to reasoning.md)');
        persistMeta();
      },
      onFileChange: (paths) => {
        for (const p of paths) touchedPathsFromEvents.add(p);
        repeatFailCount = 0;
        lastFailedCmdSig = '';
        meta.files_touched_count = touchedPathsFromEvents.size;
        meta.phase = 'editing';
        meta.current_activity = `edited ${paths.length} file(s)`;
        writeProgress(`[edit] ${paths.length} file(s) (total touched: ${touchedPathsFromEvents.size})`);
        persistMeta();
      },
      onCommandStarted: (cmd) => {
        meta.phase = 'running_command';
        meta.current_activity = cmd.slice(0, 120);
        writeProgress(`[cmd:start] ${cmd.slice(0, 180)}`);
        persistMeta();
      },
      onCommandCompleted: ({ command: cmd, exitCode, aggregatedOutput }) => {
        meta.phase = 'running_command';
        meta.current_activity = cmd.slice(0, 120);
        writeProgress(`[cmd:done exit=${exitCode ?? '?'}] ${cmd.slice(0, 180)}`);
        let shouldBreak = false;
        if (exitCode === 0) {
          repeatFailCount = 0;
          lastFailedCmdSig = '';
        } else if (exitCode !== null) {
          failedCommands.push({
            command: cmd.slice(0, 400),
            exit_code: exitCode,
            output_tail: aggregatedOutput.length > 2500
              ? `...(truncated)\n${aggregatedOutput.slice(-2500)}`
              : aggregatedOutput,
          });
          if (failedCommands.length > 15) failedCommands.shift();
          const sig = normalizeCommandSignature(cmd);
          if (sig && sig === lastFailedCmdSig) repeatFailCount += 1;
          else {
            lastFailedCmdSig = sig;
            repeatFailCount = 1;
          }
          if (repeatFailCount >= effective.maxRepeatFail) {
            const warnMsg = `repeated_failing_command_x${repeatFailCount}`;
            if (!warnings.includes(warnMsg)) warnings.push(warnMsg);
            writeProgress(`[warn] same command failed ${repeatFailCount}x without edits: ${sig.slice(0, 120)}`);
            if (flags['break-on-loop']) {
              circuitBreaker = 'repeat_failure_loop';
              writeProgress('[breaker] aborting due to --break-on-loop');
              shouldBreak = true;
            }
          }
        }
        persistMeta();
        return shouldBreak;
      },
      onSubagentEvent: (itemType, detail) => {
        meta.subagent_events += 1;
        meta.phase = 'subagent';
        meta.current_activity = `subagent: ${detail.slice(0, 100)}`;
        writeProgress(`[subagent] ${itemType} (${detail.slice(0, 120)})`);
        persistMeta();
      },
      onUsage: (normalized) => {
        usage = normalized;
        meta.usage = normalized;
        persistMeta();
      },
      onTurnFailed: (msg) => {
        failedMessage = msg;
        writeProgress(`[turn.failed] ${msg.slice(0, 240)}`);
      },
      onEventError: (msg) => {
        lastEventError = msg;
        if (driver.classifyError(msg)) lastClassifiableError = msg;
        writeProgress(`[error] ${msg.slice(0, 240)}`);
      },
      onWarning: (w) => {
        if (!warnings.includes(w)) warnings.push(w);
      },
    };

    const driverResult = await driver.run({
      binPath: selectedBin.path,
      prepared,
      extraEnv,
      workingCwd,
      effective,
      cancelSignal: cancel.signal,
      isUserCancelled: () => userCancelled,
      events,
    });
    await closeLogs();

    codexSpawned = driverResult.codexSpawned;
    const {
      exitCode,
      signal,
      spawnErr,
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
      titleApplied,
      oversizedLinesDropped = 0,
      stderrTail,
    } = driverResult;
    activeThreadId = driverResult.sessionId || activeThreadId;
    if (titleApplied) meta.thread_title = titleApplied;
    if (eventsDroppedCount > 0) warnings.push(`events_log_truncated:${eventsDroppedCount}`);

    let fullLastMessage = '';
    if (fs.existsSync(resultFile)) {
      fullLastMessage = fs.readFileSync(resultFile, 'utf8');
    }
    if (!fullLastMessage.trim() && lastAgentMessage) {
      fullLastMessage = lastAgentMessage;
      writeFileAtomic(resultFile, fullLastMessage);
    }

    const exitedCleanly = exitCode === 0 && !signal && !spawnErr;
    const priorFailedExit = exitedBeforeReap && (exitCodeBeforeReap !== 0 || exitSignalBeforeReap !== null);
    const confirmedPostTurnReap =
      postTurnReaped && turnCompleted && !priorFailedExit && !terminationUnconfirmed && !spawnErr && !userCancelled;

    let structuredOutput = null;
    let schemaFailed = false;
    let schemaValidationMode = null;
    const eligibleForSchema =
      Boolean(effective.schemaPath) &&
      turnCompleted &&
      (exitedCleanly || confirmedPostTurnReap) &&
      !priorFailedExit &&
      !failedMessage &&
      !timedOut &&
      !idleTimedOut &&
      !reconnectLoopBroken &&
      !userCancelled &&
      !loopBroken &&
      !spawnErr;
    if (eligibleForSchema) {
      try {
        structuredOutput = JSON.parse(fullLastMessage);
      } catch {
        schemaFailed = true;
      }
      if (!schemaFailed) {
        writeJsonAtomic(structuredFile, structuredOutput);
        if (['audit', 'plan-review'].includes(mode) &&
            effective.schemaPath === path.join(SKILL_ROOT, 'schemas', `${mode}.schema.json`)) {
          schemaValidationMode = 'builtin_strict';
          schemaFailed = !matchesBuiltinSchema(structuredOutput, readJsonStrictForUpdate(effective.schemaPath));
        } else {
          const customCheck = matchesBasicCustomSchema(structuredOutput, schemaObject);
          schemaValidationMode = customCheck.checked ? 'custom_basic' : 'json_parse_only';
          schemaFailed = !customCheck.valid;
        }
      }
      if (schemaFailed) warnings.push('schema_validation_failed');
    }

    let resolvedEffectiveSandbox = null;
    let effectiveSandboxSource = 'unknown';
    if (driverResult.effectiveSandbox) {
      resolvedEffectiveSandbox = driverResult.effectiveSandbox;
      effectiveSandboxSource = 'protocol';
    } else if (effective.sandbox === 'inherit') {
      if (providerDefaults.sandbox_mode) {
        resolvedEffectiveSandbox = providerDefaults.sandbox_mode;
        effectiveSandboxSource = 'config_inferred';
      } else {
        resolvedEffectiveSandbox = 'inherit';
        effectiveSandboxSource = 'unknown';
      }
    } else {
      resolvedEffectiveSandbox = effective.sandbox;
      effectiveSandboxSource = driver.backend === 'exec' ? 'cli_flag' : 'requested_fallback';
    }
    const effectiveReadOnly = readOnly || resolvedEffectiveSandbox === 'read-only';
    meta.requested_sandbox = effective.sandbox;
    meta.effective_sandbox = resolvedEffectiveSandbox;
    meta.effective_sandbox_source = effectiveSandboxSource;
    if (effective.sandbox === 'inherit' && resolvedEffectiveSandbox === 'danger-full-access') {
      warnings.push('effective_sandbox_danger_full_access');
    }

    const willHostVerify =
      !effectiveReadOnly &&
      mode === 'dev' &&
      verifyCmds.length > 0 &&
      flags['host-verify'] !== false &&
      !flags['no-host-verify'];
    let worktreeCleanedUp = false;
    const needStageOnAfter = effectiveReadOnly || !beforeSnap.indexRef || willHostVerify;
    const snapshotOptions = { readOnly: effectiveReadOnly, captureBaseline: false, captureStage: needStageOnAfter, untrackedMode: 'all' };
    let afterSnap = (!codexSpawned && spawnErr)
      ? beforeSnap
      : await captureWorkspaceSnapshot(workingCwd, snapshotOptions);
    if (worktreeInfo && !codexSpawned && spawnErr) {
      try {
        await removeIsolatedWorktree(initialCwd, worktreeInfo.worktreeDir, { force: true });
        worktreeCleanedUp = true;
      } catch {
        // Best-effort cleanup.
      }
    }

    const scope = { cwd: workingCwd, allowedPaths, allowedOutsideDirs, originalRoot: worktreeInfo?.repoRoot };
    const gitAudit = await auditTurnChanges({
      ...scope, before: beforeSnap, after: afterSnap, touchedPathsFromEvents: [...touchedPathsFromEvents],
    });
    if (gitAudit.turn_patch) writeFileAtomic(patchFile, gitAudit.turn_patch);
    if (gitAudit.coverage === 'non_git_event_only') warnings.push('non_git_event_only');
    if (gitAudit.unexpected_changed_files.length) {
      warnings.push(`unexpected_changed_files:${gitAudit.unexpected_changed_files.length}`);
      const unexpected = new Set(gitAudit.unexpected_changed_files);
      const removed = gitAudit.removed_untracked_files.filter((f) => unexpected.has(f));
      if (removed.length) warnings.push(`unexpected_removed_untracked_files:${removed.length}`);
    }
    if (gitAudit.outside_repo_edits.length) warnings.push(`outside_repo_edits:${gitAudit.outside_repo_edits.length}`);
    if (gitAudit.directory_boundaries.length) warnings.push('directory_boundaries_not_recursively_audited');

    // Read-only postcondition: separate worker/cwd mutations from verified external drift,
    // and never grant deliverable_ok when baseline_stale is true.
    let readOnlyMutated = false;
    gitAudit.external_drift_files = [];
    gitAudit.baseline_stale = false;
    if (effectiveReadOnly) {
      const allGitMut = [...new Set([...gitAudit.turn_changed_files, ...gitAudit.staged_changed_files])];
      const hasDirectWorkerWrite =
        touchedPathsFromEvents.size > 0 ||
        gitAudit.edited_ignored_files.length > 0 ||
        gitAudit.outside_repo_edits.length > 0;
      const cwdRelToRoot = beforeSnap.isGitRepo && beforeSnap.root
        ? path.relative(beforeSnap.root, workingCwd).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
        : '';
      const inCwdSubtree = (relFile) => {
        if (!cwdRelToRoot || cwdRelToRoot === '.') return true;
        const norm = String(relFile).replace(/\\/g, '/').replace(/\/+$/, '');
        if (process.platform === 'win32') {
          const a = norm.toLowerCase();
          const b = cwdRelToRoot.toLowerCase();
          return a === b || a.startsWith(`${b}/`);
        }
        return norm === cwdRelToRoot || norm.startsWith(`${cwdRelToRoot}/`);
      };
      const inCwdMut = allGitMut.filter(inCwdSubtree);
      const siblingMut = allGitMut.filter((f) => !inCwdSubtree(f));
      const repoLockAfterRo = inspectLockOwner(repoLockPath, 6 * 3600_000);
      const isExternalLiveLock = (owner) => Boolean(owner?.alive && !owner.unknown && owner.pid !== null && owner.pid !== process.pid);
      const concurrentWriteDetected = isExternalLiveLock(repoLockBeforeRo) || isExternalLiveLock(repoLockAfterRo);
      const sandboxConfirmedReadOnly =
        effectiveSandboxSource === 'protocol'
          ? resolvedEffectiveSandbox === 'read-only'
          : effectiveSandboxSource === 'cli_flag' && resolvedEffectiveSandbox === 'read-only';

      if (hasDirectWorkerWrite) {
        readOnlyMutated = true;
      } else if (inCwdMut.length > 0) {
        if (concurrentWriteDetected && sandboxConfirmedReadOnly) {
          gitAudit.external_drift_files = allGitMut;
          gitAudit.baseline_stale = true;
          warnings.push(`concurrent_workspace_drift_during_readonly:${allGitMut.length}`);
        } else {
          readOnlyMutated = true;
        }
      } else if (siblingMut.length > 0) {
        if (sandboxConfirmedReadOnly || concurrentWriteDetected) {
          gitAudit.external_drift_files = siblingMut;
          gitAudit.baseline_stale = true;
          warnings.push(`external_sibling_workspace_drift:${siblingMut.length}`);
        } else {
          readOnlyMutated = true;
        }
      }
    }
    if (readOnlyMutated) warnings.push('read_only_workspace_mutated');

    const businessErrorClass =
      (failedMessage || (!exitedCleanly && !confirmedPostTurnReap && !userCancelled && !timedOut && !idleTimedOut))
        ? driver.classifyError([failedMessage, lastClassifiableError, lastEventError, stderrTail])
        : null;
    if (terminationUnconfirmed) {
      circuitBreaker ||= 'unconfirmed_process_termination';
    }
    if (reconnectLoopBroken) {
      circuitBreaker ||= 'reconnect_loop';
    }
    if (!circuitBreaker && businessErrorClass) {
      circuitBreaker = businessErrorClass;
    }
    const codexOk = turnCompleted && (exitedCleanly || confirmedPostTurnReap) && !failedMessage && !schemaFailed &&
      !userCancelled && !timedOut && !idleTimedOut && !loopBroken && !reconnectLoopBroken && !readOnlyMutated;

    const hostVerifyResults = [];
    gitAudit.host_verify_changed_files = [];
    if (codexOk && willHostVerify) {
      meta.phase = 'host_verifying';
      persistMeta();
      const verifyTimeoutMs = effective.verifyTimeoutSeconds > 0 ? effective.verifyTimeoutSeconds * 1000 : 0;
      for (const cmd of verifyCmds) {
        const tag = `[host-verify ${hostVerifyResults.length + 1}/${verifyCmds.length}]`;
        writeProgress(`${tag} ${cmd}`);
        const result = await runHostVerifyCommand(cmd, workingCwd, verifyTimeoutMs, extraEnv, cancel.signal, {
          shell: effective.verifyShell,
        });
        hostVerifyResults.push(result);
        writeProgress(`${tag} ${result.passed ? 'PASS' : 'FAIL'} (shell=${result.shell}, exit=${result.exitCode}, ${result.durationMs}ms${result.failureKind ? `, kind=${result.failureKind}` : ''})`);
        if (result.terminationUnconfirmed) circuitBreaker ||= 'unconfirmed_process_termination';
        if (!result.passed || userCancelled) break;
      }
      const hostSnapOpts = {
        readOnly: true,
        captureBaseline: false,
        captureStage: true,
        untrackedMode: afterSnap.untrackedMode || 'all',
      };
      const finalSnap = await captureWorkspaceSnapshot(workingCwd, hostSnapOpts);
      const hostAudit = await auditTurnChanges({ ...scope, before: afterSnap, after: finalSnap, lightweight: true });
      afterSnap = finalSnap;
      gitAudit.host_verify_changed_files = hostAudit.turn_changed_files;
      if (hostAudit.turn_changed_files.length) warnings.push(`host_verify_changed_files:${hostAudit.turn_changed_files.length}`);
      if (hostAudit.unexpected_changed_files.length) {
        gitAudit.host_verify_unexpected_files = hostAudit.unexpected_changed_files;
        warnings.push(`host_verify_unexpected_files:${hostAudit.unexpected_changed_files.length}`);
      }
      if (hostAudit.error) {
        gitAudit.status = 'incomplete';
        if (!hostAudit.patch_only_error) gitAudit.patch_only_error = false;
        gitAudit.error = [gitAudit.error, `host verification: ${hostAudit.error}`].filter(Boolean).join('\n');
      }
    }
    if (gitAudit.error) warnings.push(`git_audit_${gitAudit.status}`);

    const failedHost = hostVerifyResults.find((r) => !r.passed);
    const blockingGitError = Boolean(gitAudit.error && !gitAudit.patch_only_error);
    const scopeOk =
      !readOnlyMutated &&
      gitAudit.unexpected_changed_files.length === 0 &&
      gitAudit.outside_repo_edits.length === 0 &&
      !(gitAudit.host_verify_unexpected_files?.length);
    const executionOk = codexOk && !userCancelled && !blockingGitError;
    const verifyDeclared = mode === 'dev' && verifyCmds.length > 0;
    const verifySkipped = verifyDeclared && !willHostVerify;
    const verifyOk = hostVerifyResults.length ? !failedHost : null;
    const overallOk = executionOk && !failedHost && (!effective.strictScope || scopeOk);
    const deliverableOk =
      overallOk &&
      scopeOk &&
      !verifySkipped &&
      !gitAudit.baseline_stale &&
      gitAudit.status === 'clean';
    const winHint = driver.formatHint(exitCode, stderrTail);
    let errorMessage = null;
    let terminationReason = overallOk ? 'completed' : 'failed';
    const secondaryErrors = [];
    if (userCancelled) {
      errorMessage = 'user_cancelled';
      terminationReason = 'user_cancelled';
    } else if (spawnErr && !terminationUnconfirmed) {
      errorMessage = spawnErr.message;
      terminationReason = 'spawn_error';
    } else if (timedOut) {
      errorMessage = `Wall timeout exceeded (${effective.timeoutSeconds}s)`;
      terminationReason = 'wall_timeout';
    } else if (idleTimedOut) {
      errorMessage = `Idle timeout exceeded (${effective.idleTimeoutSeconds}s)`;
      terminationReason = 'idle_timeout';
    } else if (reconnectLoopBroken) {
      errorMessage = `Consecutive reconnect failure limit reached (${driverResult.reconnectEvents || 0} reconnects)`;
      terminationReason = 'reconnect_loop';
    } else if (loopBroken) {
      errorMessage = `Repeated failing command loop (${repeatFailCount}x)`;
      terminationReason = 'repeat_failure_loop';
    } else if (failedMessage) {
      errorMessage = failedMessage;
      terminationReason = businessErrorClass || circuitBreaker || 'turn_failed';
    } else if (terminationUnconfirmed) {
      errorMessage = spawnErr?.message || 'Process termination was not confirmed';
      terminationReason = 'unconfirmed_process_termination';
    } else if (priorFailedExit) {
      errorMessage = lastEventError || stderrTail.trim().slice(-1000) || `Worker exited with code ${exitCodeBeforeReap ?? exitSignalBeforeReap}`;
      terminationReason = 'worker_nonzero_exit';
    } else if (postTurnReaped && !confirmedPostTurnReap) {
      errorMessage = 'post_turn_reaped';
      terminationReason = 'post_turn_reaped';
    } else if (!exitedCleanly && !confirmedPostTurnReap) {
      errorMessage = lastEventError || stderrTail.trim().slice(-1000) || `Worker exited with code ${exitCode}`;
      terminationReason = 'worker_nonzero_exit';
    } else if (!turnCompleted) {
      errorMessage = 'Missing turn.completed';
      terminationReason = 'missing_turn_completed';
    } else if (schemaFailed) {
      errorMessage = 'schema_validation_failed';
      terminationReason = 'schema_validation_failed';
    } else if (readOnlyMutated) {
      errorMessage = 'Read-only run unexpectedly modified workspace files';
      terminationReason = 'read_only_workspace_mutated';
    } else if (failedHost) {
      errorMessage = `Host verification failed on: ${failedHost.command}`;
      terminationReason = failedHost.failureKind || 'host_verify_failed';
    } else if (blockingGitError) {
      errorMessage = gitAudit.error;
      terminationReason = 'git_audit_error';
    } else if (effective.strictScope && !scopeOk) {
      errorMessage = 'Strict scope check failed';
      terminationReason = 'scope_violation';
    }

    if (!overallOk) {
      if (terminationUnconfirmed && terminationReason !== 'unconfirmed_process_termination') {
        secondaryErrors.push('unconfirmed_process_termination');
      }
      if (postTurnReaped && errorMessage !== 'post_turn_reaped') secondaryErrors.push('post_turn_reaped');
      if (driverResult.lastReconnectError && !String(errorMessage || '').includes(driverResult.lastReconnectError)) {
        secondaryErrors.push(driverResult.lastReconnectError);
      }
      if (lastEventError && lastEventError !== errorMessage) secondaryErrors.push(lastEventError.slice(0, 300));
      const leftoverChanges = new Set([
        ...gitAudit.turn_changed_files,
        ...gitAudit.staged_changed_files,
        ...(gitAudit.host_verify_changed_files || []),
        ...gitAudit.edited_ignored_files,
        ...gitAudit.outside_repo_edits,
        ...(gitAudit.allowed_outside_edits || []),
        ...(!beforeSnap.isGitRepo ? gitAudit.touched_files_from_events : []),
      ]);
      if (leftoverChanges.size > 0 && !effectiveReadOnly) {
        warnings.push(`failed_turn_left_workspace_changes:${leftoverChanges.size}`);
      }
    }

    const threadIsEphemeral = isEphemeral || driverResult.threadEphemeral === true;
    const isMissingRollout = businessErrorClass === 'missing_rollout' || circuitBreaker === 'missing_rollout';
    const isActiveWriter = businessErrorClass === 'thread_active_writer' || circuitBreaker === 'thread_active_writer';
    const threadHasPersistedRollout =
      Boolean(activeThreadId) &&
      !threadIsEphemeral &&
      driverResult.threadPath !== null &&
      !isMissingRollout;

    const measured = measureUsage(usage, resumeThreadId, activeThreadId, existingBinding?.lastThreadUsage, driver.usageScope);
    if (measured.reason && resumeThreadId) warnings.push(`turn_usage_unavailable:${measured.reason}`);
    let consecutiveFailures = 0;
    if (!threadIsEphemeral && !worktreeCleanedUp) {
      updateSessions(runsHome, (all) => {
        const prev = lookupSessionBinding(all, repoKeyRoot, driver.provider, slot).binding || {};
        const reset = flags['reset-failures'] || flags['new-session'];
        const prevFailures = reset ? 0 : prev.consecutiveFailures || 0;
        consecutiveFailures = overallOk ? 0 : userCancelled ? prevFailures : prevFailures + 1;
        const legacyKey = makeLegacySessionKey(repoKeyRoot, slot);
        if (driver.provider === 'codex' && legacyKey !== sessionKey && Object.hasOwn(all, legacyKey)) {
          delete all[legacyKey];
        }
        const zeroProgressRpcFailure =
          !turnCompleted &&
          (isActiveWriter || isMissingRollout) &&
          touchedPathsFromEvents.size === 0;
        if (zeroProgressRpcFailure && Object.keys(prev).length > 0) {
          let nextThreadId = prev.threadId || null;
          if (isMissingRollout) {
            nextThreadId = flags.session && prev.threadId && prev.threadId !== activeThreadId ? prev.threadId : null;
          }
          all[sessionKey] = {
            ...prev,
            sessionKey,
            provider: driver.provider,
            workerId: driver.id,
            repoRoot: repoKeyRoot,
            cwd: workingCwd,
            slot,
            threadId: nextThreadId,
            consecutiveFailures,
            updatedAt: new Date().toISOString(),
          };
          compactSessionEntry(all[sessionKey]);
          return;
        }

        const continuing = activeThreadId && activeThreadId === prev.threadId && !flags['new-session'];
        const priorWrite = continuing && (prev.lastSandbox === 'read-only' ? prev.preReadOnlySandbox : prev.lastSandbox);
        const lastSandbox = ['read-only', 'workspace-write', 'danger-full-access'].includes(resolvedEffectiveSandbox)
          ? resolvedEffectiveSandbox
          : (effective.sandbox === 'inherit' ? providerDefaults.sandbox_mode || 'inherit' : effective.sandbox);
        let nextThreadId = activeThreadId || null;
        if (isMissingRollout || driverResult.threadEphemeral === true || driverResult.threadPath === null) {
          nextThreadId = flags.session && prev.threadId && prev.threadId !== activeThreadId ? prev.threadId : null;
        } else if (isActiveWriter && prev.threadId) {
          nextThreadId = prev.threadId;
        }
        const dirtyTruncated = afterSnap.dirtyFiles.length > MAX_SESSION_DIRTY_FILES;
        const savedDirtyFiles = dirtyTruncated
          ? afterSnap.dirtyFiles.slice(0, MAX_SESSION_DIRTY_FILES)
          : afterSnap.dirtyFiles;
        const savedDirtyFingerprints = dirtyTruncated
          ? Object.fromEntries(savedDirtyFiles.filter((f) => Object.hasOwn(afterSnap.fingerprints, f)).map((f) => [f, afterSnap.fingerprints[f]]))
          : afterSnap.fingerprints;
        all[sessionKey] = {
          sessionKey,
          provider: driver.provider,
          workerId: driver.id,
          repoRoot: repoKeyRoot,
          cwd: workingCwd,
          slot,
          threadId: nextThreadId,
          lastSandbox,
          preReadOnlySandbox: lastSandbox === 'read-only' && ['workspace-write', 'danger-full-access'].includes(priorWrite)
            ? priorWrite : null,
          lastModel: meta.model,
          lastEffort: meta.effort,
          lastCodexBin: selectedBin.path,
          lastThreadUsage: nextThreadId && measured.session ? { threadId: nextThreadId, ...usage } : null,
          turnCount: (continuing ? prev.turnCount || 0 : 0) + 1,
          consecutiveFailures,
          lastHead: afterSnap.head,
          lastDirtyFiles: savedDirtyFiles,
          lastDirtyFingerprints: savedDirtyFingerprints,
          ...(dirtyTruncated ? { lastDirtyFilesTruncated: true, lastDirtyFilesTotal: afterSnap.dirtyFiles.length } : {}),
          lastJobId: jobId,
          updatedAt: new Date().toISOString(),
        };
      });
    }

    const durationMs = Date.now() - startedMs;
    meta.status = overallOk ? 'completed' : 'failed';
    meta.phase = 'done';
    meta.duration_ms = durationMs;
    meta.exit_code = exitCode;
    meta.user_cancelled = userCancelled;
    meta.post_turn_reaped = postTurnReaped;
    meta.error = errorMessage;
    meta.circuit_breaker = circuitBreaker;
    if (worktreeCleanedUp) meta.worktree = null;

    const truncatedBrief = truncateMarkdownSafe(fullLastMessage, effective.maxBriefChars);
    const { turn_patch, ...auditSummary } = gitAudit;
    const workerSummary = {
      id: driver.id,
      provider: driver.provider,
      backend: driver.backend,
      bin: selectedBin.path,
      source: selectedBin.source,
      version: selectedBin.version,
      no_daemon: prepared.useNoDaemon,
      model: meta.model,
      effort: meta.effort,
      sandbox: effective.sandbox,
      requested_sandbox: effective.sandbox,
      effective_sandbox: resolvedEffectiveSandbox,
      effective_sandbox_source: effectiveSandboxSource,
    };
    const summary = {
      ok: overallOk,
      execution_ok: executionOk,
      verify_ok: verifyOk,
      ...(verifySkipped ? { host_verify_skipped: true } : {}),
      scope_ok: scopeOk,
      deliverable_ok: deliverableOk,
      job_id: jobId,
      mode,
      slot,
      status: meta.status,
      user_cancelled: userCancelled,
      post_turn_reaped: postTurnReaped,
      duration_ms: durationMs,
      verify_timeout_seconds: effective.verifyTimeoutSeconds,
      worker: workerSummary,
      codex: {
        bin: workerSummary.bin,
        source: workerSummary.source,
        backend: workerSummary.backend,
        version: workerSummary.version,
        no_daemon: workerSummary.no_daemon,
        model: workerSummary.model,
        effort: workerSummary.effort,
        sandbox: workerSummary.sandbox,
        requested_sandbox: workerSummary.requested_sandbox,
        effective_sandbox: workerSummary.effective_sandbox,
        effective_sandbox_source: workerSummary.effective_sandbox_source,
      },
      thread_id: activeThreadId,
      thread_title: titleApplied,
      resumed: Boolean(resumeThreadId),
      usage_scope: driver.usageScope,
      usage: measured.session,
      session_usage: measured.session,
      turn_usage: measured.turn,
      turn_usage_unavailable_reason: measured.reason,
      subagent_events: meta.subagent_events,
      worktree: worktreeCleanedUp ? null : worktreeInfo,
      git_audit: auditSummary,
      host_verify: hostVerifyResults.length ? hostVerifyResults : null,
      structured: structuredOutput,
      ...(schemaValidationMode ? { schema_validation_mode: schemaValidationMode } : {}),
      last_message: structuredOutput
        ? '(parsed into structured field; full raw text in artifacts.result_file)'
        : truncatedBrief.text,
      last_message_truncated: structuredOutput ? false : truncatedBrief.truncated,
      last_message_total_chars: truncatedBrief.totalChars,
      last_message_next_offset: structuredOutput ? null : truncatedBrief.nextOffset,
      failed_commands: failedCommands.length ? failedCommands.slice(-5) : undefined,
      warnings,
      ...(eventsFilteredCount > 0 || eventsDroppedCount > 0 || oversizedLinesDropped > 0
        ? {
            events_log_stats: {
              filtered_deltas: eventsFilteredCount,
              dropped_over_cap: eventsDroppedCount,
              dropped_bytes: eventsDroppedBytes,
              oversized_lines_dropped: oversizedLinesDropped,
            },
          }
        : {}),
      circuit_breaker:
        circuitBreaker || (consecutiveFailures >= 3 ? 'max_consecutive_failures' : null),
      retry_recommended: circuitBreaker ? false : consecutiveFailures < 3,
      consecutive_failures: consecutiveFailures,
      error: errorMessage,
      error_detail: overallOk
        ? null
        : {
            root_error: errorMessage,
            termination_reason: terminationReason,
            reconnect_events: driverResult.reconnectEvents || 0,
            secondary_errors: secondaryErrors,
          },
      windows_hint: winHint,
      artifacts: {
        job_dir: jobDir,
        result_file: resultFile,
        turn_patch_file: turn_patch ? patchFile : null,
        progress_log: progressFile,
        reasoning_file: fs.existsSync(reasoningFile) ? reasoningFile : null,
        structured_file: fs.existsSync(structuredFile) ? structuredFile : null,
        summary_file: summaryFile,
      },
      watch_command: watchCommand,
      takeover_command: threadHasPersistedRollout ? driver.takeover(selectedBin.path, activeThreadId, workingCwd) : null,
    };

    writeJsonAtomic(summaryFile, summary);
    writeProgress(`[done] status=${meta.status} duration=${Math.round(durationMs / 1000)}s cache=${measured.turn?.cache_hit_rate_pct ?? 'n/a'}%`);
    writeJsonAtomic(metaFile, { ...meta, updated_at: new Date().toISOString() });
    printJson(compactResult(summary));
    process.exitCode = overallOk ? 0 : 1;
  } catch (err) {
    if (worktreeInfo && !codexSpawned) {
      try {
        await removeIsolatedWorktree(initialCwd, worktreeInfo.worktreeDir, { force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
    if (meta) {
      const failed = { ok: false, job_id: jobId, status: 'failed', error: err.message };
      try {
        writeJsonAtomic(summaryFile, failed);
      } finally {
        writeJsonAtomic(metaFile, { ...meta, ...failed, phase: 'done', updated_at: new Date().toISOString() });
      }
    }
    throw err;
  } finally {
    try {
      await closeLogs();
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      repoLock?.release();
      sessionLock?.release();
    }
  }
}

async function cmdInspect(positionals, flags) {
  const jobId = positionals[0];
  if (!jobId) fail('Usage: node suhelm.mjs inspect <job_id> [--section last_message|reasoning|turn_diff|events|progress|summary|structured] [--offset 0] [--max-chars 60000]');
  const runsHome = resolveRunsHome();
  const jobDir = path.join(runsHome, 'jobs', path.basename(jobId));
  if (!fs.existsSync(jobDir)) fail(`Job directory not found: ${jobDir}`);

  const section = String(flags.section || 'last_message').toLowerCase();
  const sectionFiles = {
    last_message: 'result.md',
    reasoning: 'reasoning.md',
    turn_diff: 'turn.patch',
    events: 'events.jsonl',
    progress: 'progress.log',
    summary: 'summary.json',
    structured: 'structured.json',
  };
  const fileName = sectionFiles[section];
  if (!fileName) fail(`Unknown --section "${section}". Allowed: ${Object.keys(sectionFiles).join(', ')}`);

  const target = path.join(jobDir, fileName);
  if (!fs.existsSync(target)) {
    printJson({ ok: true, job_id: jobId, section, exists: false, content: '' });
    return;
  }
  const raw = fs.readFileSync(target, 'utf8');
  const page = paginateText(raw, flags.offset || 0, flags['max-chars'] || 60_000);
  printJson({ ok: true, job_id: jobId, section, file: target, ...page });
}

async function cmdSessions(flags) {
  const runsHome = resolveRunsHome();
  const provider = String(flags.provider || 'codex').trim().toLowerCase();
  if (flags.reset && flags.prune) {
    fail('--reset cannot be combined with --prune');
  }
  if (flags.reset) {
    const cwd = safeRealpath(expandHome(String(flags.cwd || process.cwd())));
    const git = await probeGitRoot(cwd);
    const root = git.root || cwd;
    const slot = String(flags.slot || 'default').trim();
    const key = makeSessionKey(root, provider, slot);
    const legacyKey = makeLegacySessionKey(root, slot);
    let removed = false;
    const lock = acquireSessionLock(runsHome, key);
    try {
      updateSessions(runsHome, (all) => {
        if (Object.hasOwn(all, key)) {
          delete all[key];
          removed = true;
        }
        if (provider === 'codex' && Object.hasOwn(all, legacyKey)) {
          delete all[legacyKey];
          removed = true;
        }
      });
    } finally {
      lock.release();
    }
    printJson({ ok: true, action: 'reset', repo_root: root, provider, slot, removed });
    return;
  }

  let targetNorm = null;
  if (flags.cwd) {
    const cwd = safeRealpath(expandHome(String(flags.cwd)));
    const git = await probeGitRoot(cwd);
    targetNorm = normalizePathKey(git.root || cwd);
  }
  const slotFilter = flags.slot ? String(flags.slot).trim() : null;
  const matchesFilter = (entry) => {
    if (flags.provider && (entry?.provider || 'codex') !== provider) return false;
    if (targetNorm && normalizePathKey(entry?.repoRoot || entry?.cwd || '') !== targetNorm) return false;
    if (slotFilter && (entry?.slot || 'default') !== slotFilter) return false;
    return true;
  };

  if (flags.prune) {
    const rawDays = flags.days ?? 14;
    if (!/^\d+$/.test(String(rawDays)) || !Number.isSafeInteger(Number(rawDays))) {
      fail('--days must be a finite non-negative integer');
    }
    const maxAgeMs = Number(rawDays) * 86_400_000;
    const now = Date.now();
    let pruned = 0;
    let compacted = 0;
    let skippedActive = 0;
    let remaining = 0;
    updateSessions(runsHome, (all) => {
      for (const [k, entry] of Object.entries(all)) {
        if (!matchesFilter(entry)) continue;
        if (isSessionEntryLocked(runsHome, k, entry)) {
          skippedActive += 1;
          continue;
        }
        const updatedMs = Date.parse(entry?.updatedAt || '');
        const isDeadNull = entry && !entry.threadId && (entry.consecutiveFailures || 0) > 0;
        const isExpired = Number.isFinite(updatedMs) && maxAgeMs > 0 && now - updatedMs >= maxAgeMs;
        if (isDeadNull || isExpired) {
          delete all[k];
          pruned += 1;
        } else if (compactSessionEntry(entry)) {
          compacted += 1;
        }
      }
      remaining = Object.keys(all).length;
    });
    printJson({
      ok: true,
      action: 'prune',
      days: Number(rawDays),
      pruned,
      compacted,
      skipped_active: skippedActive,
      remaining,
    });
    return;
  }

  const all = loadSessions(runsHome);
  const entries = Object.values(all).filter(matchesFilter);
  entries.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  printJson({ ok: true, count: entries.length, sessions: entries });
}

async function cmdWorktree(positionals, flags) {
  const action = positionals[0] || 'list';
  const cwd = safeRealpath(expandHome(String(flags.cwd || process.cwd())));
  if (action === 'list') {
    const worktrees = await listOrchestratorWorktrees(cwd);
    printJson({ ok: true, worktrees });
    return;
  }
  if (action === 'remove') {
    const target = positionals[1];
    if (!target) fail('Usage: node suhelm.mjs worktree remove <worktree_path> [--cwd <repo>] [--force]');
    try {
      const res = await removeIsolatedWorktree(cwd, target, { force: Boolean(flags.force) });
      printJson({ ok: true, ...res });
    } catch (err) {
      fail(err.message);
    }
    return;
  }
  fail(`Unknown worktree subcommand: ${action}. Use list or remove.`);
}

function cmdConfig(positionals) {
  const action = positionals[0] || 'show';
  const runsHome = resolveRunsHome();
  const { config, configPath, exists } = loadUserConfig(runsHome);

  if (action === 'show') {
    printJson({ ok: true, path: configPath, exists, config });
    return;
  }
  if (action === 'init') {
    if (!exists) {
      writeJsonAtomic(configPath, DEFAULT_USER_CONFIG);
    }
    printJson({ ok: true, path: configPath, created: !exists, config: loadUserConfig(runsHome).config });
    return;
  }
  if (action === 'set') {
    const key = positionals[1];
    const rawVal = positionals[2];
    if (!key || rawVal === undefined) {
      fail('Usage: node suhelm.mjs config set <dotted.key> <value>');
    }
    const existing = readJsonStrictForUpdate(configPath, structuredClone(DEFAULT_USER_CONFIG));
    const parts = key.split('.');
    let cursor = existing;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!cursor[parts[i]] || typeof cursor[parts[i]] !== 'object') cursor[parts[i]] = {};
      cursor = cursor[parts[i]];
    }
    let parsedVal = rawVal;
    if (rawVal === 'null') parsedVal = null;
    else if (rawVal === 'true') parsedVal = true;
    else if (rawVal === 'false') parsedVal = false;
    else if (/^\d+$/.test(rawVal)) parsedVal = Number(rawVal);
    cursor[parts.at(-1)] = parsedVal;
    writeJsonAtomic(configPath, existing);
    printJson({ ok: true, path: configPath, key, value: parsedVal });
    return;
  }
  fail(`Unknown config subcommand: ${action}. Use show, init, or set.`);
}

function isSessionEntryLocked(runsHome, key, entry) {
  const keys = new Set([key, entry?.sessionKey].filter(Boolean));
  const root = entry?.repoRoot || entry?.cwd;
  const slot = entry?.slot || 'default';
  const prov = entry?.provider || 'codex';
  if (root) {
    keys.add(makeSessionKey(root, prov, slot));
    keys.add(makeLegacySessionKey(root, slot));
  }
  for (const lk of keys) {
    const lockPath = path.join(runsHome, 'locks', `session-${hashKey(lk)}.lock`);
    if (inspectLockOwner(lockPath, 300_000).alive) return true;
  }
  return false;
}

function dirBytesRecursive(dir) {
  let bytes = 0;
  let statErrors = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { bytes: 0, statErrors: 1 };
  }
  for (const ent of entries) {
    const p = path.join(dir, ent.name);
    if (ent.isFile()) {
      try {
        bytes += fs.statSync(p).size;
      } catch {
        statErrors += 1;
      }
    } else if (ent.isDirectory()) {
      const sub = dirBytesRecursive(p);
      bytes += sub.bytes;
      statErrors += sub.statErrors;
    }
  }
  return { bytes, statErrors };
}

function measureProtectedTrimTargets(jobDir) {
  const targets = [];
  const eventsPath = path.join(jobDir, 'events.jsonl');
  try {
    const st = fs.lstatSync(eventsPath);
    if (st.isFile() && st.size > 256 * 1024) {
      targets.push({ path: eventsPath, isDir: false, bytes: st.size });
    }
  } catch {
    // Missing events.jsonl.
  }
  const cacheDir = path.join(jobDir, '.codex-cache');
  try {
    if (fs.lstatSync(cacheDir).isDirectory()) {
      const sub = dirBytesRecursive(cacheDir);
      if (sub.bytes > 0) targets.push({ path: cacheDir, isDir: true, bytes: sub.bytes });
    }
  } catch {
    // Missing cache dir.
  }
  return targets;
}

function cmdGc(flags) {
  const count = (key, fallback) => {
    const value = flags[key] ?? fallback;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
      throw new Error(`--${key} must be a finite non-negative integer`);
    }
    return Number(value);
  };
  const keep = count('keep', 30);
  const maxAgeMs = count('days', 14) * 86_400_000;
  const maxMb = flags['max-mb'] !== undefined ? count('max-mb', 0) : 0;
  const dryRun = Boolean(flags['dry-run']);
  const pruneSessions = Boolean(flags['prune-sessions']);
  const runsHome = resolveRunsHome();
  const jobsDir = path.join(runsHome, 'jobs');
  if (!fs.existsSync(jobsDir)) {
    printJson({ ok: true, removed: 0, kept: 0 });
    return;
  }

  const sessPath = sessionsFilePath(runsHome);
  const now = Date.now();
  let prunedSessions = 0;
  let compactedSessions = 0;

  // Fail closed on corrupt/unreadable sessions.json or malformed entries so GC can never drop referenced jobs.
  const readStrictSessions = () => {
    const raw = readJsonStrictForUpdate(sessPath, {});
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`Invalid sessions state in ${sessPath}`);
    }
    for (const [k, entry] of Object.entries(raw)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`Corrupt session entry "${k}" in ${sessPath}`);
      }
      if (entry.lastJobId !== undefined && entry.lastJobId !== null && (typeof entry.lastJobId !== 'string' || !entry.lastJobId.trim())) {
        throw new Error(`Invalid lastJobId in session entry "${k}" in ${sessPath}`);
      }
    }
    return raw;
  };

  let simulatedSessions = null;
  if (pruneSessions && fs.existsSync(sessPath)) {
    const applyPrune = (all) => {
      for (const [k, entry] of Object.entries(all)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          throw new Error(`Corrupt session entry "${k}" in ${sessPath}`);
        }
        if (entry.lastJobId !== undefined && entry.lastJobId !== null && (typeof entry.lastJobId !== 'string' || !entry.lastJobId.trim())) {
          throw new Error(`Invalid lastJobId in session entry "${k}" in ${sessPath}`);
        }
        if (isSessionEntryLocked(runsHome, k, entry)) continue;
        const updatedMs = Date.parse(entry?.updatedAt || '');
        const isDeadNull = entry && !entry.threadId && (entry.consecutiveFailures || 0) > 0;
        const isExpired = Number.isFinite(updatedMs) && maxAgeMs > 0 && now - updatedMs >= maxAgeMs;
        if (isDeadNull || isExpired) {
          delete all[k];
          prunedSessions += 1;
        } else if (compactSessionEntry(entry)) {
          compactedSessions += 1;
        }
      }
      return all;
    };
    if (dryRun) {
      simulatedSessions = applyPrune(structuredClone(readStrictSessions()));
    } else {
      simulatedSessions = updateSessions(runsHome, applyPrune);
    }
  } else {
    simulatedSessions = readStrictSessions();
  }

  let protectedIds = new Set(Object.values(simulatedSessions).map((s) => s?.lastJobId).filter(Boolean));
  const jobs = fs.readdirSync(jobsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  let reconciledOrphans = 0;
  let totalStatErrors = 0;
  const entries = jobs
    .map((d) => {
      const full = path.join(jobsDir, d.name);
      const file = path.join(full, 'meta.json');
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null;
      const meta = readJsonSoft(file, null);
      if (meta?.job_id !== d.name) return null;
      // Freeze directory mtime BEFORE orphan reconciliation writes files into the directory so dry-run & real GC sort identically.
      const preMtimeMs = fs.statSync(full).mtimeMs;
      let effectiveStatus = meta.status;
      if (meta.status === 'running' && Number.isInteger(meta.pid) && meta.pid > 0 && !isProcessAlive(meta.pid)) {
        if (reconcileOrphanJob(runsHome, d.name, { dryRun })) {
          reconciledOrphans += 1;
          effectiveStatus = dryRun ? 'aborted' : readJsonSoft(file, meta)?.status || 'aborted';
        }
      }
      if (!['completed', 'failed', 'aborted'].includes(effectiveStatus)) return null;
      const measured = maxMb > 0 ? dirBytesRecursive(full) : { bytes: 0, statErrors: 0 };
      totalStatErrors += measured.statErrors;
      return { id: d.name, full, mtimeMs: preMtimeMs, bytes: measured.bytes };
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.id.localeCompare(a.id));

  const beforeBytes = maxMb > 0 ? entries.reduce((acc, item) => acc + item.bytes, 0) : 0;
  let totalBytes = beforeBytes;
  const maxBytes = maxMb * 1024 * 1024;
  const removedSet = new Set();
  const candidatesToDelete = [];

  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    if (i < keep) continue;
    if (protectedIds.has(item.id)) continue;
    if (maxAgeMs > 0 && now - item.mtimeMs < maxAgeMs) continue;
    candidatesToDelete.push(item);
    removedSet.add(item.id);
    totalBytes = Math.max(0, totalBytes - item.bytes);
  }
  if (maxBytes > 0 && totalBytes > maxBytes) {
    // Evict oldest unprotected finished jobs first until within --max-mb budget.
    for (let i = entries.length - 1; i >= 0 && totalBytes > maxBytes; i--) {
      const item = entries[i];
      if (removedSet.has(item.id) || protectedIds.has(item.id)) continue;
      candidatesToDelete.push(item);
      removedSet.add(item.id);
      totalBytes = Math.max(0, totalBytes - item.bytes);
    }
  }

  // Re-verify protected IDs under sessions.lock and atomically move candidates to .gc-trash before releasing lock,
  // so recursive fs.rmSync never blocks concurrent updateSessions calls.
  let actualRemoved = 0;
  const trashDir = path.join(runsHome, '.gc-trash');
  const stagedTrashPaths = [];
  if (dryRun) {
    actualRemoved = candidatesToDelete.length;
  } else if (candidatesToDelete.length > 0) {
    const lock = acquireFileLock(path.join(runsHome, 'sessions.lock'), { waitMs: 5000, label: 'sessions' });
    try {
      const freshSessions = readStrictSessions();
      protectedIds = new Set(Object.values(freshSessions).map((s) => s?.lastJobId).filter(Boolean));
      ensureDir(trashDir);
      for (const item of candidatesToDelete) {
        if (protectedIds.has(item.id)) {
          totalBytes += item.bytes;
          removedSet.delete(item.id);
          continue;
        }
        const meta = readJsonSoft(path.join(item.full, 'meta.json'), null);
        if (!meta || !['completed', 'failed', 'aborted'].includes(meta.status)) {
          totalBytes += item.bytes;
          removedSet.delete(item.id);
          continue;
        }
        const stagedPath = path.join(trashDir, `${process.pid}-${Date.now()}-${item.id}`);
        try {
          fs.renameSync(item.full, stagedPath);
          stagedTrashPaths.push(stagedPath);
          actualRemoved += 1;
        } catch (err) {
          if (err?.code === 'ENOENT') {
            actualRemoved += 1;
          } else {
            totalBytes += item.bytes;
            removedSet.delete(item.id);
          }
        }
      }
    } finally {
      lock.release();
    }
    for (const staged of stagedTrashPaths) {
      try {
        fs.rmSync(staged, { recursive: true, force: true });
      } catch {
        // Best-effort post-lock cleanup.
      }
    }
    try {
      if (fs.existsSync(trashDir) && fs.readdirSync(trashDir).length === 0) fs.rmdirSync(trashDir);
    } catch {
      // Ignore empty trash dir cleanup race.
    }
  }

  // Stage 3: if still over --max-mb because protected jobs hold huge events.jsonl / .codex-cache, trim regenerable logs while keeping summaries & patches.
  let trimmedProtectedJobs = 0;
  if (maxBytes > 0 && totalBytes > maxBytes) {
    for (let i = entries.length - 1; i >= 0 && totalBytes > maxBytes; i--) {
      const item = entries[i];
      if (removedSet.has(item.id) || !protectedIds.has(item.id)) continue;
      const targets = measureProtectedTrimTargets(item.full);
      if (!targets.length) continue;
      let jobFreed = 0;
      for (const t of targets) {
        if (!dryRun) fs.rmSync(t.path, { recursive: t.isDir, force: true });
        jobFreed += t.bytes;
      }
      if (jobFreed > 0) {
        trimmedProtectedJobs += 1;
        item.bytes = Math.max(0, item.bytes - jobFreed);
        totalBytes = Math.max(0, totalBytes - jobFreed);
      }
    }
  }

  const res = { ok: true, removed: actualRemoved, kept: jobs.length - actualRemoved };
  if (dryRun) res.dry_run = true;
  if (pruneSessions) {
    res.pruned_sessions = prunedSessions;
    if (compactedSessions > 0) res.compacted_sessions = compactedSessions;
  }
  if (reconciledOrphans > 0) res.reconciled_orphans = reconciledOrphans;
  if (trimmedProtectedJobs > 0) res.trimmed_protected_jobs = trimmedProtectedJobs;
  if (maxMb > 0) {
    const protectedBytes = entries
      .filter((e) => !removedSet.has(e.id) && protectedIds.has(e.id))
      .reduce((acc, e) => acc + e.bytes, 0);
    res.before_mb = Number((beforeBytes / 1_048_576).toFixed(2));
    res.after_mb = Number((totalBytes / 1_048_576).toFixed(2));
    res.freed_mb = Number((Math.max(0, beforeBytes - totalBytes) / 1_048_576).toFixed(2));
    res.budget_mb = maxMb;
    res.budget_met = totalStatErrors === 0 && totalBytes <= maxBytes;
    res.protected_mb = Number((protectedBytes / 1_048_576).toFixed(2));
    if (totalStatErrors > 0) res.stat_errors = totalStatErrors;
  }
  printJson(res);
}

export async function runCli(argv = process.argv.slice(2)) {
  const [sub, ...rest] = argv;
  if (!sub || sub === 'help' || sub === '-h' || sub === '--help') {
    showHelp();
    return;
  }
  const { positionals, flags } = parseArgv(rest, sub);
  if (flags.help) {
    showHelp();
    return;
  }
  validateFlagsForSubcommand(sub, flags);
  if (['doctor', 'run', 'sessions', 'gc'].includes(sub) && positionals.length > 0) {
    fail(`Unexpected positional argument(s) for "${sub}": ${positionals.join(' ')}`);
  }
  if (sub === 'inspect' && positionals.length > 1) {
    fail(`Unexpected positional argument(s) for "inspect": ${positionals.slice(1).join(' ')}`);
  }
  if (sub === 'worktree') {
    const wtAction = positionals[0] || 'list';
    if (wtAction === 'list' && positionals.length > 1) {
      fail(`Unexpected positional argument(s) for "worktree list": ${positionals.slice(1).join(' ')}`);
    }
    if (wtAction === 'remove' && positionals.length > 2) {
      fail(`Unexpected positional argument(s) for "worktree remove": ${positionals.slice(2).join(' ')}. Use --force=false for boolean flags.`);
    }
  }
  if (sub === 'config') {
    const cfgAction = positionals[0] || 'show';
    if ((cfgAction === 'show' || cfgAction === 'init') && positionals.length > 1) {
      fail(`Unexpected positional argument(s) for "config ${cfgAction}": ${positionals.slice(1).join(' ')}`);
    }
    if (cfgAction === 'set' && positionals.length > 3) {
      fail(`Unexpected positional argument(s) for "config set": ${positionals.slice(3).join(' ')}`);
    }
  }

  switch (sub) {
    case 'doctor':
      await cmdDoctor(flags);
      break;
    case 'run':
      await cmdRun(flags);
      break;
    case 'inspect':
      await cmdInspect(positionals, flags);
      break;
    case 'sessions':
      await cmdSessions(flags);
      break;
    case 'worktree':
      await cmdWorktree(positionals, flags);
      break;
    case 'config':
      cmdConfig(positionals);
      break;
    case 'gc':
      cmdGc(flags);
      break;
    default:
      fail(`Unknown subcommand "${sub}". Run with --help.`);
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  runCli().catch((err) => {
    printJson({ ok: false, error: err.message || String(err), ...err.extra });
    process.exitCode = 1;
  });
}
