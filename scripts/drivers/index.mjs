import { codexAppServerDriver } from './codex-app-server.mjs';
import { codexExecDriver } from './codex-exec.mjs';

export const WORKER_DRIVERS = Object.freeze({
  'codex-app-server': codexAppServerDriver,
  'codex-exec': codexExecDriver,
});

export const VALID_WORKERS = new Set(Object.keys(WORKER_DRIVERS));
export const VALID_BACKENDS = new Set(['app-server', 'exec']);

const BACKEND_TO_WORKER = {
  'app-server': 'codex-app-server',
  exec: 'codex-exec',
};

/**
 * Resolve the selected worker driver from explicit `--worker`, legacy `--backend`, or user config.
 * Future drivers (e.g., `claude-cli`, `agy-cli`, `gemini-cli`) register in WORKER_DRIVERS.
 */
export function resolveWorkerDriver({ workerFlag, backendFlag, userConfig } = {}) {
  const explicitWorker = workerFlag !== undefined && String(workerFlag).trim()
    ? String(workerFlag).trim().toLowerCase()
    : null;
  const explicitBackend = backendFlag !== undefined && String(backendFlag).trim()
    ? String(backendFlag).trim().toLowerCase()
    : null;

  if (explicitBackend && !VALID_BACKENDS.has(explicitBackend)) {
    throw new Error(`Invalid --backend "${explicitBackend}". Allowed: app-server, exec`);
  }
  if (explicitWorker && !VALID_WORKERS.has(explicitWorker)) {
    throw new Error(`Invalid --worker "${explicitWorker}". Allowed: ${[...VALID_WORKERS].join(', ')}`);
  }
  if (explicitWorker && explicitBackend && BACKEND_TO_WORKER[explicitBackend] !== explicitWorker) {
    throw new Error(`Conflicting --worker "${explicitWorker}" and --backend "${explicitBackend}"`);
  }

  let workerId = explicitWorker;
  if (!workerId && explicitBackend) {
    workerId = BACKEND_TO_WORKER[explicitBackend];
  }
  if (!workerId && userConfig?.defaultWorker) {
    const cfgWorker = String(userConfig.defaultWorker).trim().toLowerCase();
    if (!VALID_WORKERS.has(cfgWorker)) {
      throw new Error(`Invalid config.defaultWorker "${cfgWorker}". Allowed: ${[...VALID_WORKERS].join(', ')}`);
    }
    workerId = cfgWorker;
  }
  if (!workerId) {
    const cfgBackend = String(userConfig?.defaultBackend || 'app-server').trim().toLowerCase();
    if (!VALID_BACKENDS.has(cfgBackend)) {
      throw new Error(`Invalid config.defaultBackend "${cfgBackend}". Allowed: app-server, exec`);
    }
    workerId = BACKEND_TO_WORKER[cfgBackend];
  }

  return WORKER_DRIVERS[workerId];
}
