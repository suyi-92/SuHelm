#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { isProcessAlive, normalizePathKey, readJsonSoft, resolveRunsHome } from './format-utils.mjs';

const __filename = fileURLToPath(import.meta.url);

function showHelp() {
  process.stdout.write(
    'Usage: node watch.mjs [job_id_or_suffix] [options]\n' +
      'Tracks a SuHelm job in real time, or lists/monitors multiple concurrent jobs.\n\n' +
      'Options:\n' +
      '  --list, -l            List running jobs (and recent finished jobs) and exit\n' +
      '  --all, -a             Live dashboard of all currently running jobs across windows\n' +
      '  --cwd <path|text>     Filter by repo/cwd path or substring (e.g. --cwd TSMesh)\n' +
      '  --here                Shortcut for --cwd <current working directory>\n' +
      '  --slot <name>         Filter by session slot name\n' +
      '  --mode <mode>         Filter by mode (dev|audit|plan-review|review|research)\n' +
      '  --title <text>        Filter by thread title substring\n' +
      '  --bell                Ring terminal bell when watched job(s) finish\n' +
      '  --once                Print current state/log once and exit\n' +
      '  -h, --help            Show this help\n',
  );
}

function parseWatchArgs(argv) {
  const opts = {
    targetJob: null,
    list: false,
    all: false,
    cwdFilter: null,
    slotFilter: null,
    modeFilter: null,
    titleFilter: null,
    bell: false,
    once: false,
    help: false,
  };
  const takeVal = (flagName, idx) => {
    const val = argv[idx];
    if (val === undefined || !val.trim() || val.startsWith('-')) {
      process.stderr.write(`Missing value for ${flagName}. Use --help.\n`);
      process.exit(1);
    }
    return val;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--bell') opts.bell = true;
    else if (arg === '--once') opts.once = true;
    else if (arg === '--list' || arg === '-l') opts.list = true;
    else if (arg === '--all' || arg === '-a') opts.all = true;
    else if (arg === '--here') opts.cwdFilter = process.cwd();
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg.startsWith('--cwd=')) opts.cwdFilter = arg.slice(6);
    else if (arg === '--cwd') opts.cwdFilter = takeVal('--cwd', ++i);
    else if (arg.startsWith('--slot=')) opts.slotFilter = arg.slice(7);
    else if (arg === '--slot') opts.slotFilter = takeVal('--slot', ++i);
    else if (arg.startsWith('--mode=')) opts.modeFilter = arg.slice(7);
    else if (arg === '--mode') opts.modeFilter = takeVal('--mode', ++i);
    else if (arg.startsWith('--title=')) opts.titleFilter = arg.slice(8);
    else if (arg === '--title') opts.titleFilter = takeVal('--title', ++i);
    else if (!arg.startsWith('-')) opts.targetJob = path.basename(arg);
    else {
      process.stderr.write(`Unknown option: ${arg}. Use --help.\n`);
      process.exit(1);
    }
  }
  return opts;
}

const opts = parseWatchArgs(process.argv.slice(2));
if (opts.help) {
  showHelp();
  process.exit(0);
}

const isTty = Boolean(process.stdout.isTTY);
const C = isTty
  ? {
      reset: '\x1b[0m',
      dim: '\x1b[2m',
      bold: '\x1b[1m',
      cyan: '\x1b[36m',
      green: '\x1b[32m',
      yellow: '\x1b[33m',
      red: '\x1b[31m',
      magenta: '\x1b[35m',
    }
  : { reset: '', dim: '', bold: '', cyan: '', green: '', yellow: '', red: '', magenta: '' };

function isLiveRunning(meta) {
  if (!meta || meta.status !== 'running') return false;
  return !Number.isInteger(meta.pid) || meta.pid <= 0 || isProcessAlive(meta.pid);
}

function isInactive(meta) {
  return Boolean(meta && meta.status === 'running' && Number.isInteger(meta.pid) && meta.pid > 0 && !isProcessAlive(meta.pid));
}

function formatElapsed(meta) {
  const started = Date.parse(meta?.started_at || '') || Date.now();
  const sec = Math.max(0, Math.floor((Date.now() - started) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m${String(s).padStart(2, '0')}s`;
}

function loadAllJobs(jobsDir) {
  if (!fs.existsSync(jobsDir)) return [];
  return fs
    .readdirSync(jobsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const full = path.join(jobsDir, d.name);
      const meta = readJsonSoft(path.join(full, 'meta.json'), null);
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(full).mtimeMs;
      } catch {
        // Ignore.
      }
      return { id: d.name, dir: full, meta, mtimeMs };
    })
    .filter((item) => item.meta);
}

function matchesFilters(item, filters) {
  const m = item.meta || {};
  if (filters.modeFilter && String(m.mode || '').toLowerCase() !== String(filters.modeFilter).toLowerCase()) {
    return false;
  }
  if (filters.slotFilter && String(m.slot || 'default') !== String(filters.slotFilter)) {
    return false;
  }
  if (filters.titleFilter) {
    const hay = String(m.thread_title || '').toLowerCase();
    if (!hay.includes(String(filters.titleFilter).toLowerCase())) return false;
  }
  if (filters.cwdFilter) {
    const rawFilter = String(filters.cwdFilter).trim();
    const candidates = [m.cwd, m.repo_root].filter(Boolean).map(String);
    const normTargets = candidates.map((p) => normalizePathKey(p));
    let matched = false;
    try {
      if (fs.existsSync(rawFilter)) {
        const filterKey = normalizePathKey(rawFilter);
        matched = normTargets.some(
          (t) => t === filterKey || t.startsWith(`${filterKey}/`) || filterKey.startsWith(`${t}/`),
        );
      }
    } catch {
      // Fall back to substring match.
    }
    if (!matched) {
      const needle = rawFilter.replace(/\\/g, '/').toLowerCase();
      matched = candidates.some((c) => c.replace(/\\/g, '/').toLowerCase().includes(needle));
    }
    if (!matched) return false;
  }
  return true;
}

function formatWatchHint(jobId) {
  return `node "${__filename}" ${jobId} --bell`;
}

function formatJobSummaryLine(item, idx = null) {
  const m = item.meta;
  const prefix = idx !== null ? `${C.bold}[${idx}]${C.reset} ` : '';
  const live = isLiveRunning(m);
  const stColor = live ? C.cyan : m.status === 'completed' ? C.green : C.red;
  const stLabel = live ? `running(${m.phase || '?'})` : isInactive(m) ? 'inactive' : m.status;
  const project = m.cwd ? path.basename(m.cwd) : '?';
  const title = m.thread_title ? ` — ${m.thread_title}` : '';
  const act = live && m.current_activity ? ` | ${String(m.current_activity).slice(0, 60)}` : '';
  return (
    `${prefix}${C.bold}${item.id}${C.reset} ${stColor}${stLabel}${C.reset} ` +
    `${m.mode || '?'}/${m.slot || 'default'} ${formatElapsed(m)} ` +
    `${C.dim}${project}${C.reset}${title}${act}`
  );
}

function colorizeLine(line) {
  if (/\[subagent\]/i.test(line)) return `${C.magenta}${line}${C.reset}`;
  if (/\[cmd:done exit=0\]|\[host-verify.*PASS|\[turn\.completed\]/i.test(line)) return `${C.green}${line}${C.reset}`;
  if (/\[warn\]|\[stderr\]/i.test(line)) return `${C.yellow}${line}${C.reset}`;
  if (/\[turn\.failed\]|\[error\]|\[breaker\]|\[timeout\]|FAIL/i.test(line)) return `${C.red}${line}${C.reset}`;
  if (/\[edit\]|\[cmd:start\]|\[host-verify/i.test(line)) return `${C.cyan}${line}${C.reset}`;
  return `${C.dim}${line}${C.reset}`;
}

function formatHud(meta) {
  const started = Date.parse(meta.started_at || '') || Date.now();
  const elapsedSec = Math.max(0, Math.floor((Date.now() - started) / 1000));
  const usage = meta.usage;
  let cacheStr = '';
  if (usage && usage.input_tokens > 0) {
    const pct = ((usage.cached_input_tokens / usage.input_tokens) * 100).toFixed(1);
    cacheStr = ` tokens=${usage.input_tokens + usage.output_tokens} cache=${pct}%`;
  }
  const subStr = meta.subagent_events > 0 ? ` subagents=${meta.subagent_events}` : '';
  const filesStr = meta.files_touched_count > 0 ? ` files=${meta.files_touched_count}` : '';
  return (
    `${C.bold}[hud]${C.reset} job=${meta.job_id} status=${meta.status} phase=${meta.phase} ` +
    `elapsed=${elapsedSec}s model=${meta.model} effort=${meta.effort} sandbox=${meta.sandbox}` +
    `${filesStr}${subStr}${cacheStr}`
  );
}

function resolveTargetJob(jobsDir, query) {
  const exactDir = path.join(jobsDir, query);
  const exactMeta = readJsonSoft(path.join(exactDir, 'meta.json'), null);
  if (exactMeta) return { match: { id: query, dir: exactDir, meta: exactMeta }, ambiguous: [] };

  const all = loadAllJobs(jobsDir).sort((a, b) => b.mtimeMs - a.mtimeMs);
  const suffixHits = all.filter((j) => j.id.endsWith(query) || j.id.includes(query));
  if (suffixHits.length === 1) return { match: suffixHits[0], ambiguous: [] };
  if (suffixHits.length > 1) return { match: null, ambiguous: suffixHits.slice(0, 10) };
  return { match: null, ambiguous: [] };
}

function promptSelection(candidates) {
  return new Promise((resolve) => {
    process.stdout.write(`${C.bold}Multiple running SuHelm jobs detected (${candidates.length}):${C.reset}\n`);
    candidates.forEach((item, idx) => {
      process.stdout.write(`  ${formatJobSummaryLine(item, idx + 1)}\n`);
    });
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(`Select job [1-${candidates.length}] (Enter for 1, q to quit): `, (answer) => {
      rl.close();
      const trimmed = String(answer || '').trim().toLowerCase();
      if (trimmed === 'q' || trimmed === 'quit') {
        resolve(null);
        return;
      }
      if (!trimmed) {
        resolve(candidates[0]);
        return;
      }
      const n = Number.parseInt(trimmed, 10);
      if (Number.isInteger(n) && n >= 1 && n <= candidates.length) {
        resolve(candidates[n - 1]);
        return;
      }
      const byId = candidates.find((c) => c.id === trimmed || c.id.endsWith(trimmed));
      resolve(byId || candidates[0]);
    });
  });
}

function runListMode(jobsDir) {
  const all = loadAllJobs(jobsDir).filter((j) => matchesFilters(j, opts));
  const running = all.filter((j) => isLiveRunning(j.meta)).sort((a, b) => b.mtimeMs - a.mtimeMs);
  const recent = all.filter((j) => !isLiveRunning(j.meta)).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 8);

  if (running.length) {
    process.stdout.write(`${C.bold}Running SuHelm jobs (${running.length}):${C.reset}\n`);
    running.forEach((item, idx) => {
      process.stdout.write(`  ${formatJobSummaryLine(item, idx + 1)}\n`);
      process.stdout.write(`      ${C.dim}watch: ${formatWatchHint(item.id)}${C.reset}\n`);
    });
  } else {
    process.stdout.write(`No running SuHelm jobs found${opts.cwdFilter || opts.slotFilter || opts.modeFilter ? ' matching filters' : ''}.\n`);
  }

  if (recent.length) {
    process.stdout.write(`\n${C.bold}Recent finished jobs (${recent.length}):${C.reset}\n`);
    recent.forEach((item) => {
      process.stdout.write(`  ${formatJobSummaryLine(item)}\n`);
    });
  }
}

function runAllDashboard(jobsDir) {
  const seenRunning = new Set();
  const render = () => {
    const all = loadAllJobs(jobsDir).filter((j) => matchesFilters(j, opts));
    const running = all.filter((j) => isLiveRunning(j.meta)).sort((a, b) => b.mtimeMs - a.mtimeMs);
    const newlyDone = [];
    for (const prevId of [...seenRunning]) {
      const cur = all.find((j) => j.id === prevId);
      if (!cur || !isLiveRunning(cur.meta)) {
        seenRunning.delete(prevId);
        if (cur) newlyDone.push(cur);
      }
    }
    for (const r of running) seenRunning.add(r.id);

    if (isTty && !opts.once) process.stdout.write('\x1b[2J\x1b[H');
    const ts = new Date().toTimeString().slice(0, 8);
    process.stdout.write(`${C.bold}[${ts}] SuHelm Live Dashboard — ${running.length} running${C.reset}\n`);
    if (!running.length) {
      process.stdout.write(`${C.dim}  (no active jobs matching filters)${C.reset}\n`);
    } else {
      running.forEach((item, idx) => {
        const m = item.meta;
        const files = m.files_touched_count > 0 ? ` files=${m.files_touched_count}` : '';
        const subs = m.subagent_events > 0 ? ` sub=${m.subagent_events}` : '';
        process.stdout.write(`  ${formatJobSummaryLine(item, idx + 1)}${files}${subs}\n`);
      });
    }
    if (newlyDone.length) {
      process.stdout.write(`\n${C.bold}Just finished:${C.reset}\n`);
      for (const done of newlyDone) {
        process.stdout.write(`  ${formatJobSummaryLine(done)}\n`);
      }
      if (opts.bell) process.stdout.write('\x07');
    }
    return running.length;
  };

  render();
  if (opts.once) return;
  setInterval(render, 1000);
}

function watchSingleJob(active) {
  const progressPath = path.join(active.dir, 'progress.log');
  const metaPath = path.join(active.dir, 'meta.json');
  const summaryPath = path.join(active.dir, 'summary.json');

  const workerLabel = active.meta.worker_id
    ? `${active.meta.worker_id}, `
    : active.meta.codex_backend
      ? `${active.meta.codex_backend}, `
      : '';
  const titleLabel = active.meta.thread_title ? ` — ${active.meta.thread_title}` : '';
  process.stdout.write(
    `${C.bold}Watching ${active.id}${C.reset} (${active.meta.mode}, ${workerLabel}${active.meta.codex_source}:${active.meta.codex_version || '?'}) in ${active.meta.cwd}${titleLabel}\n`,
  );
  process.stdout.write(`${formatHud(active.meta)}\n`);

  let byteOffset = 0;
  const decoder = new StringDecoder('utf8');
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let pending = '';
  let lastHudKey = '';
  let lastHudAt = Date.now();

  function drainProgress() {
    if (!fs.existsSync(progressPath)) return;
    try {
      const stat = fs.statSync(progressPath);
      if (stat.size <= byteOffset) return;
      const fd = fs.openSync(progressPath, 'r');
      try {
        while (byteOffset < stat.size) {
          const bytesRead = fs.readSync(fd, chunk, 0, Math.min(chunk.length, stat.size - byteOffset), byteOffset);
          if (bytesRead === 0) break;
          byteOffset += bytesRead;
          const lines = (pending + decoder.write(chunk.subarray(0, bytesRead))).split(/\r?\n/);
          pending = lines.pop();
          for (const line of lines) {
            if (line.trim()) process.stdout.write(`${colorizeLine(line)}\n`);
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Retry next tick.
    }
  }

  function finishWatch(meta) {
    drainProgress();
    pending += decoder.end();
    if (pending.trim()) process.stdout.write(`${colorizeLine(pending)}\n`);
    if (isInactive(meta)) {
      process.stdout.write(`[inactive] Process pid=${meta.pid} exited while job was still marked running.\n`);
    }
    const summary = readJsonSoft(summaryPath, null);
    const color = meta.status === 'completed' ? C.green : C.red;
    process.stdout.write(`\n${color}${C.bold}[${meta.status}]${C.reset} ${formatHud(meta)}\n`);
    if (summary?.git_audit?.turn_changed_files?.length) {
      process.stdout.write(`Changed files (${summary.git_audit.turn_changed_files.length}): ${summary.git_audit.turn_changed_files.join(', ')}\n`);
    }
    if (summary?.git_audit?.unexpected_changed_files?.length) {
      process.stdout.write(`${C.red}Unexpected files: ${summary.git_audit.unexpected_changed_files.join(', ')}${C.reset}\n`);
    }
    if (summary?.takeover_command) {
      process.stdout.write(`Takeover: ${summary.takeover_command}\n`);
    }
    if (opts.bell) process.stdout.write('\x07');
    process.exitCode = meta.status === 'completed' ? 0 : 1;
  }

  drainProgress();
  if (opts.once || active.meta.status !== 'running' || isInactive(active.meta)) {
    finishWatch(active.meta);
  } else {
    const timer = setInterval(() => {
      drainProgress();
      const meta = readJsonSoft(metaPath, active.meta);
      if (!meta) return;
      const hudKey = `${meta.status}:${meta.phase}:${meta.files_touched_count}:${meta.subagent_events}:${meta.current_activity}`;
      const now = Date.now();
      if (hudKey !== lastHudKey && now - lastHudAt >= 15_000) {
        lastHudKey = hudKey;
        lastHudAt = now;
        process.stdout.write(`${formatHud(meta)}\n`);
      }
      if (meta.status !== 'running' || isInactive(meta)) {
        clearInterval(timer);
        finishWatch(meta);
      }
    }, 500);
  }
}

async function main() {
  const runsHome = resolveRunsHome();
  const jobsDir = path.join(runsHome, 'jobs');

  if (opts.list) {
    runListMode(jobsDir);
    return;
  }
  if (opts.all) {
    runAllDashboard(jobsDir);
    return;
  }

  if (opts.targetJob) {
    let resolved = resolveTargetJob(jobsDir, opts.targetJob);
    if (!resolved.match && !resolved.ambiguous.length && !opts.once) {
      // Brief grace wait in case user launched watch right as suhelm.mjs is creating meta.json.
      const deadline = Date.now() + 3000;
      while (!resolved.match && !resolved.ambiguous.length && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 150));
        resolved = resolveTargetJob(jobsDir, opts.targetJob);
      }
    }
    if (resolved.ambiguous.length > 1) {
      process.stderr.write(`Ambiguous job id "${opts.targetJob}". Matches:\n`);
      for (const item of resolved.ambiguous) {
        process.stderr.write(`  ${formatJobSummaryLine(item)}\n`);
      }
      process.exitCode = 1;
      return;
    }
    if (!resolved.match) {
      process.stdout.write(`No job "${opts.targetJob}" found under ${jobsDir}.\n`);
      process.exitCode = 1;
      return;
    }
    watchSingleJob(resolved.match);
    return;
  }

  const all = loadAllJobs(jobsDir).filter((j) => matchesFilters(j, opts));
  if (!all.length) {
    process.stdout.write(`No jobs found under ${jobsDir}.\n`);
    return;
  }
  const liveRunning = all.filter((j) => isLiveRunning(j.meta)).sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (liveRunning.length >= 2 && isTty && process.stdin.isTTY && !opts.once) {
    const picked = await promptSelection(liveRunning);
    if (!picked) return;
    watchSingleJob(picked);
    return;
  }
  const active = liveRunning.length ? liveRunning[0] : all.sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
  watchSingleJob(active);
}

main();
