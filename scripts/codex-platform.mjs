// Backward-compatible re-export barrel combining shared platform helpers and Codex discovery helpers.
export {
  buildChildEnv,
  buildLineSplitter,
  canonicalKey,
  isExecutable,
  isFile,
  parseWindowsNodeCmdShim,
  prepareLaunch,
  probeBinaryOutput,
  resolveLaunchTarget,
  runHostVerifyCommand,
  terminateProcessTree,
} from './platform.mjs';

export {
  chooseCodexSource,
  classifyCodexError,
  discoverCodexBinaries,
  formatConfigOverride,
  formatTakeoverCommand,
  formatWindowsSandboxHint,
  probeAppServerSupport,
  probeCodexCapabilities,
  probeCodexOutput,
  probeNoDaemonSupport,
  probeVersion,
  selectCodexBinary,
  validateReadOnlyCodexArgs,
} from './drivers/codex-common.mjs';
