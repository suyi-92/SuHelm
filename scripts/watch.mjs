#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { isProcessAlive, readJsonSoft, resolveRunsHome } from './format-utils.mjs';

const args = process.argv.slice(2);
let targetJobId = null;
let bell = false;
let once = false;

for (const arg of args) {
  if (arg === '--bell') bell = true;
  else if (arg === '--once') once = true;
  else if (arg === '-h' || arg === '--help') {
    process.stdout.write(
      'Usage: node watch.mjs [job_id] [--bell] [--once]\n' +
        'Tracks the active (or newest) SuHelm job in real time.\n',
    );
    process.exit(0);
  } else if (!arg.startsWith('-')) {
    targetJobId = path.basename(arg);
  }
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

function findLatestJob(jobsDir) {
  if (!fs.existsSync(jobsDir)) return null;
  const dirs = fs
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

  if (!dirs.length) return null;
  const liveRunning = dirs
    .filter((d) => d.meta.status === 'running' && (!Number.isInteger(d.meta.pid) || d.meta.pid <= 0 || isProcessAlive(d.meta.pid)))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (liveRunning.length) return liveRunning[0];
  dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return dirs[0];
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

const runsHome = resolveRunsHome();
const jobsDir = path.join(runsHome, 'jobs');

let active = targetJobId
  ? {
      id: targetJobId,
      dir: path.join(jobsDir, targetJobId),
      meta: readJsonSoft(path.join(jobsDir, targetJobId, 'meta.json'), null),
    }
  : findLatestJob(jobsDir);

if (!active || !active.meta) {
  process.stdout.write(`No jobs found under ${jobsDir}.\n`);
  process.exit(0);
}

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

function isInactive(meta) {
  return meta.status === 'running' && Number.isInteger(meta.pid) && meta.pid > 0 && !isProcessAlive(meta.pid);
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
  if (bell) process.stdout.write('\x07');
  process.exitCode = meta.status === 'completed' ? 0 : 1;
}

drainProgress();
if (once || active.meta.status !== 'running' || isInactive(active.meta)) {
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
