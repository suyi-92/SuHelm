#!/usr/bin/env node
// Backward-compatible entrypoint forwarding to scripts/suhelm.mjs.
import { runCli } from './suhelm.mjs';

runCli().catch((err) => {
  process.stdout.write(`${JSON.stringify({ ok: false, error: err.message || String(err), ...err.extra }, null, 2)}\n`);
  process.exitCode = 1;
});
