/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getRelaunchEnvProvenance,
  hasLoadedEnvironmentValues,
} from './config/environment.js';
import { prepareFileWatchersForProcessExit } from '@qwen-code/qwen-code-core/utils/file-watcher-cleanup.js';
import { MODEL_CATALOG_REFRESH_ENV } from '@qwen-code/qwen-code-core/models/model-catalog-refresh.js';
import { validateExecutionSandboxSelection } from './config/execution-sandbox-settings.js';
import { getMemoryBaseDir } from '@qwen-code/qwen-code-core/memory/paths.js';
import {
  AuthType,
  type ChatRecord,
  computeInitialTurnFromHistory,
  type Config,
  InputFormat,
  isDebugLogFileEnabled,
  isDebugLoggingDegraded,
  isBareMode,
  logUserPrompt,
  QWEN_CODE_SIMPLE_ENV_VAR,
  Storage,
  SessionService,
  setStartupEventSink,
  createDebugLogger,
  PRIVATE_ACP_CAPABILITY_ENV,
  PRIVATE_CONVERSATIONS_RUNTIME_ENABLE,
  PRIVATE_CONVERSATIONS_RUNTIME_ENV,
  resolveUsageStatisticsEnabled,
} from '@qwen-code/qwen-code-core';
import {
  EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE,
  EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
  EXTERNAL_TOOL_GUARD_TOKEN_ENV,
  PRIVATE_EXTERNAL_TOOL_GUARD_ENV,
  PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV,
} from '@qwen-code/acp-bridge/externalToolGuard';
import { PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV } from '@qwen-code/acp-bridge/standbyChannelPool';
import dns from 'node:dns';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import { validateAuthMethod } from './config/auth.js';
import * as cliConfig from './config/config.js';
import {
  processBootLoaderEnv,
  scrubAndReportInheritedLoaderEnv,
} from './config/shared-env-keys.js';
import { QWEN_CODE_SERVE_ENV } from './config/acp-channel-fallback.js';
import {
  buildDisabledSkillNamesProvider,
  buildEnabledSkillNamesProvider,
  loadCliConfig,
} from './config/config.js';
import { parseArguments } from './config/parse-arguments.js';
import type { DnsResolutionOrder } from './config/settings.js';
import {
  ENV_CORRUPTED_PATH,
  ENV_WAS_RECOVERED,
  createMinimalSettings,
  getSettingsWarnings,
  getOperatorTrustSettings,
  loadSettings,
  preResolveHomeEnvOverrides,
} from './config/settings.js';
import { loadSettingsCached } from './config/settings-cache.js';
import { SettingsWatcher } from './config/settingsWatcher.js';
import {
  registerDisableAllHooksHotReload,
  registerMcpHotReload,
  registerModelProvidersHotReload,
} from './config/hot-reload.js';
import { LspConfigWatcher } from './config/lsp-config-watcher.js';
import { ExtensionFileWatcher } from './config/extension-file-watcher.js';
import { ExtensionRefreshState } from './config/extension-refresh-state.js';
import { initializeI18n, resolveLanguageSetting } from './i18n/index.js';
import {
  setupStartupWorktree,
  persistStartupWorktreeSidecar,
  buildStartupWorktreeNotice,
  WorktreeOwnershipConflictError,
  type StartupWorktreeContext,
} from './startup/worktreeStartup.js';
import { startEarlyStartupPrefetches } from './startup/startup-prefetch.js';
import {
  cleanupCheckpoints,
  registerCleanup,
  runExitCleanup,
} from './utils/cleanup.js';
import { exitAfterStdout } from './utils/flush-stdout.js';
import { acquireSessionScannerWorkerLifecycle } from '@qwen-code/qwen-code-core/services/session-scanner-worker-lifecycle.js';
import { persistRunUsageOnExit } from './utils/usage-persistence.js';
import { AppEvent, appEvents } from './utils/events.js';
import { readStdin } from './utils/readStdin.js';
import {
  profileCheckpoint,
  recordStartupEvent,
  setInteractiveMode,
  finalizeStartupProfile,
  isStartupProfilerEnabled,
} from './utils/startupProfiler.js';
import {
  isAcpStartupProfilerEnabled,
  markAcpStartup,
  recordAcpConfigStartupEvent,
} from './utils/acp-startup-profiler.js';
import {
  consumeColdDirectBindBootstrapEnv,
  maybeAwaitAcpStandbyBind,
} from './acp-integration/acp-standby-handoff.js';
import {
  exitWhenSupervisorExits,
  relaunchAppInChildProcess,
  relaunchOnExitCode,
} from './utils/relaunch.js';
import { start_sandbox } from '@qwen-code/serve/sandbox.js';
import { getStartupWarnings } from './utils/startupWarnings.js';
import { getUserStartupWarnings } from './utils/userStartupWarnings.js';
import { getInterruptedWorkflowRunsNotice } from './utils/interrupted-workflow-runs.js';
import { initializeWarningHandler } from './utils/warningHandler.js';
import { writeStderrLine, writeStderrLineSafe } from './utils/stdioHelpers.js';
import {
  getProjectHooksHeadlessWarning,
  getSeparatedHookSettings,
} from './config/hook-approvals.js';
import { sanitizeTerminalText } from './ui/utils/textUtils.js';
import { getHeadlessYoloSafetyWarning } from './utils/headlessSafetyWarnings.js';
import { clearInheritedPeerMessagingEnv } from './peerMessaging/env.js';
import { initializeLlmOutputLanguage } from './i18n/languageUtils.js';
import {
  CUSTOM_SANDBOX_IMAGE_ENV_VAR,
  HOST_UPDATE_RELAUNCH_ENV_VAR,
  resolveUpdateCompleteExitCode,
  superviseInProcess,
} from './utils/processUtils.js';
import { getInstallationInfo } from './utils/installationInfo.js';
import {
  isInteractiveInvocation,
  isUnattendedSession,
  shouldAutoStartProjectPrograms,
} from './utils/interactive-mode.js';
import { selectNpmBunHandoff } from './utils/npm-runtime.js';
import { createLocalWorkflowAncestorTrustProvider } from './config/trustedFolders.js';

const debugLogger = createDebugLogger('STARTUP');

interface RuntimeLspReinitializeResult {
  reconcile: {
    added: string[];
    removed: string[];
    restarted: string[];
    unchanged: string[];
    failed: string[];
  };
  skipped: Array<{ name: string }>;
}

interface RuntimeLspClient {
  reinitialize?: () => Promise<RuntimeLspReinitializeResult>;
}

interface RuntimeLspConfig {
  reinitializeLsp?: () => Promise<RuntimeLspReinitializeResult | undefined>;
}

function clearCorruptionEnvVars(): void {
  delete process.env[ENV_CORRUPTED_PATH];
  delete process.env[ENV_WAS_RECOVERED];
}

export function validateDnsResolutionOrder(
  order: string | undefined,
): DnsResolutionOrder {
  const defaultValue: DnsResolutionOrder = 'ipv4first';
  if (order === undefined) {
    return defaultValue;
  }
  if (order === 'ipv4first' || order === 'verbatim') {
    return order;
  }
  // We don't want to throw here, just warn and use the default.
  writeStderrLine(
    `Invalid value for dnsResolutionOrder in settings: "${order}". Using default "${defaultValue}".`,
  );
  return defaultValue;
}

function getNodeMemoryArgs(isDebugMode: boolean): string[] {
  // Bun accepts --max-old-space-size but it is a no-op (Bun's heap limit
  // starts small and adapts dynamically instead of honouring the flag).
  // The one-process relaunch below happens unconditionally, so under Bun
  // this only stops forwarding a flag that does nothing into the
  // relaunch/sandbox child.
  if ('bun' in process.versions) {
    return [];
  }

  const totalMemoryMB = os.totalmem() / (1024 * 1024);
  const heapStats = v8.getHeapStatistics();
  const currentMaxOldSpaceSizeMb = Math.floor(
    heapStats.heap_size_limit / 1024 / 1024,
  );

  // Set target to 50% of total memory
  const targetMaxOldSpaceSizeInMB = Math.floor(totalMemoryMB * 0.5);
  if (isDebugMode) {
    writeStderrLine(
      `Current heap size ${currentMaxOldSpaceSizeMb.toFixed(2)} MB`,
    );
  }

  if (process.env['QWEN_CODE_NO_RELAUNCH']) {
    return [];
  }

  if (targetMaxOldSpaceSizeInMB > currentMaxOldSpaceSizeMb) {
    if (isDebugMode) {
      writeStderrLine(
        `Need to relaunch with more memory: ${targetMaxOldSpaceSizeInMB.toFixed(2)} MB`,
      );
    }
    return [`--max-old-space-size=${targetMaxOldSpaceSizeInMB}`];
  }

  return [];
}

import { loadSandboxConfig } from './config/sandboxConfig.js';
import { modsWanted } from './services/display-translation-mod.js';
import {
  handleUncaughtException,
  isExpectedPtyRaceError,
} from './utils/uncaught-exception-handler.js';

let unmountKittyScreen: (() => void) | undefined;
let uncaughtExceptionHandler: ((error: unknown) => void) | undefined;
const ignoreStderrWriteError = () => {};

export function setupUncaughtExceptionHandler(config: Config) {
  // runCliEntryPoint() registered the basic handleUncaughtException at startup,
  // before the session ID existed. Replace it now: two listeners conflict — the
  // first calls process.exit(1) so the second never runs — and the basic one
  // lacks the debug-log write and the alternate-screen handling below. Also drop
  // any handler a previous call installed so exactly one listener is ever active.
  process.removeListener('uncaughtException', handleUncaughtException);
  if (uncaughtExceptionHandler) {
    process.removeListener('uncaughtException', uncaughtExceptionHandler);
  }
  uncaughtExceptionHandler = (rawError) => {
    if (isExpectedPtyRaceError(rawError)) {
      return;
    }
    const error =
      rawError instanceof Error ? rawError : new Error(String(rawError));
    const timestamp = new Date().toISOString();
    const line = `${timestamp} [ERROR] [STARTUP] [UNCAUGHT_EXCEPTION] ${error.message}\n${error.stack ?? ''}\n`;
    // debugLogger.error() uses async fs.appendFile — the write would be
    // abandoned by the process.exit() below. Write synchronously instead.
    let logged = false;
    let logPath: string | undefined;
    try {
      logPath = Storage.getDebugLogPath(config.getSessionId());
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, line, 'utf8');
      logged = true;
    } catch {
      // Best-effort: if the debug dir doesn't exist yet or the disk is
      // full, the stderr output below is the fallback record.
    }
    // In VP / alternate-screen mode, stderr is written to the alternate
    // buffer which is discarded on teardown. Leave the alternate screen
    // *before* writing the error so the user actually sees it. Guard on
    // isTTY: with stdout redirected to a file the escapes would corrupt it.
    if (process.stdout.isTTY) {
      try {
        if (unmountKittyScreen) {
          // Ink must pop its flags while the alternate screen is still active.
          unmountKittyScreen();
        } else {
          process.stdout.write('\x1b[?1049l'); // leave alternate screen
          process.stdout.write('\x1b[?25h'); // show cursor
        }
      } catch {
        // stdout may be broken; the debug log above is the primary record.
      }
    }
    writeStderrLineSafe(
      `\nFatal: uncaught exception${logged ? ' (logged to debug file)' : ''}\n${sanitizeTerminalText(error.stack ?? error.message)}`,
    );
    // Monitors are spawned `detached` (their own process group) so the tool
    // can group-kill them; a side effect is that they outlive this process
    // unless something kills them first. Reap whatever is still running on
    // the registry of the Config this handler was installed with — each ACP
    // session builds its own Config with its own MonitorRegistry, and those
    // per-session registries are not covered here (a daemon-wide reap needs
    // process-wide registry tracking; deliberately follow-up work). The
    // crashed session can never consume their terminal events, and the
    // in-memory registry gives a resumed session no way to reattach. The
    // SIGKILL escalation timer in the abort path cannot survive the exit
    // below, so children ignoring SIGTERM may still leak — best-effort, and
    // a crash handler must never throw. (On Windows the taskkill spawn is
    // fire-and-forget for the same reason.)
    // Snapshot the running count before abortAll: the abort path settles and
    // prunes entries, and this summary — written synchronously, since
    // debugLogger is async and abandoned by the exit below — is the only
    // record distinguishing "the reap skipped it" from "signalled but the
    // child ignored SIGTERM".
    const monitorRegistry = config.getMonitorRegistry();
    const reapCount = monitorRegistry.getRunning().length;
    try {
      monitorRegistry.abortAll({ notify: false });
      try {
        if (logPath) {
          fs.appendFileSync(
            logPath,
            `${new Date().toISOString()} [ERROR] [STARTUP] [MONITOR_REAP] reaped=${reapCount}\n`,
            'utf8',
          );
        }
      } catch {
        // Nothing safe left to do.
      }
    } catch (reapError) {
      // A failed reap means monitors still leak — the one distinguishing
      // fact this path can produce. The crash lines above were written
      // before the reap ran, so record the failure separately.
      try {
        if (logPath) {
          const detail =
            reapError instanceof Error ? reapError.stack : String(reapError);
          fs.appendFileSync(
            logPath,
            `${new Date().toISOString()} [ERROR] [STARTUP] [MONITOR_REAP_FAILED] ${detail ?? ''}\n`,
            'utf8',
          );
        }
      } catch {
        // Nothing safe left to do.
      }
    }
    process.exit(1);
  };
  process.on('uncaughtException', uncaughtExceptionHandler);
}

export function setupUnhandledRejectionHandler() {
  let unhandledRejectionOccurred = false;
  process.on('unhandledRejection', (reason, _promise) => {
    const errorMessage = `=========================================
This is an unexpected error. Please file a bug report using the /bug tool.
CRITICAL: Unhandled Promise Rejection!
=========================================
Reason: ${reason}${
      reason instanceof Error && reason.stack
        ? `
Stack trace:
${reason.stack}`
        : ''
    }`;
    debugLogger.error(errorMessage);
    appEvents.emit(AppEvent.LogError, errorMessage);
    if (!unhandledRejectionOccurred) {
      unhandledRejectionOccurred = true;
      appEvents.emit(AppEvent.OpenDebugConsole);
    }
  });
}

function getSignalExitCode(signal: NodeJS.Signals): number {
  if (signal === 'SIGINT') return 130;
  if (signal === 'SIGHUP') return 129;
  return 143;
}

// A real SIGINT only reaches the process-level handler while raw mode is
// off (in raw mode Ctrl+C arrives as input and goes through the UI's
// double-press guard). Terminals that toggle raw mode around subprocesses
// (e.g. the PyCharm terminal) deliver real SIGINTs, so mirror the UI's
// press-twice-to-exit window here instead of exiting on the first signal.
const SIGINT_EXIT_CONFIRM_WINDOW_MS = 1000;

// `when-exit` (pulled in via `atomically`) re-raises the signal from its own
// once-handler after running its callbacks, so one physical Ctrl+C surfaces
// as two SIGINT events microseconds apart. Repeats inside this gap are the
// same press, not a confirmation; a human double-press is far slower.
const SIGINT_RERAISE_IGNORE_MS = 50;

function installInteractiveSignalHandlers(wasRaw: boolean): () => void {
  let cleanupStarted = false;
  let lastSigintAt = 0;

  // The exit cleanup chain removes the named handlers below. Without a
  // stand-in listener, a stray Ctrl+C during cleanup would fall back to
  // Node's default SIGINT handling and kill the process before the
  // terminal is restored (see #6776). Registered when cleanup begins;
  // the process exits at the end of cleanup regardless.
  const swallowSignalDuringCleanup = () => {};

  const beginExit = (signal: NodeJS.Signals) => {
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(wasRaw);
    }

    if (cleanupStarted) {
      return;
    }
    cleanupStarted = true;
    process.on('SIGINT', swallowSignalDuringCleanup);

    void runExitCleanup()
      .catch((error) => {
        debugLogger.error(`Error during ${signal} cleanup:`, error);
      })
      .finally(() => {
        process.exit(getSignalExitCode(signal));
      });
  };

  const handleSigterm = () => {
    beginExit('SIGTERM');
  };
  const handleSighup = () => {
    beginExit('SIGHUP');
  };
  const handleSigint = () => {
    if (cleanupStarted) {
      return;
    }
    const now = Date.now();
    const sincePrevious = now - lastSigintAt;
    if (sincePrevious <= SIGINT_RERAISE_IGNORE_MS) {
      return;
    }
    if (sincePrevious <= SIGINT_EXIT_CONFIRM_WINDOW_MS) {
      beginExit('SIGINT');
      return;
    }
    lastSigintAt = now;
    writeStderrLine('Press Ctrl+C again to exit.');
  };

  process.on('SIGTERM', handleSigterm);
  process.on('SIGINT', handleSigint);
  process.on('SIGHUP', handleSighup);

  return () => {
    process.removeListener('SIGTERM', handleSigterm);
    process.removeListener('SIGINT', handleSigint);
    process.removeListener('SIGHUP', handleSighup);
  };
}

export { persistRunUsageOnExit };

export async function main() {
  profileCheckpoint('main_entry');
  // First thing, before any child can be spawned: an inherited messaging
  // address/token names the ANCESTOR's inbox, and handing that pair on
  // would let this session's hooks inject into the wrong session. Modes
  // that never bind an inbox — feature off, headless `-p`, a registration
  // that never completes — reach no other scrub, so it happens here for
  // all of them. A session that does bind one re-exports its own pair.
  clearInheritedPeerMessagingEnv();
  exitWhenSupervisorExits();
  const acpStartupProfilerEnabled = isAcpStartupProfilerEnabled();
  // Bridge core-package startup events (Config.initialize, MCP discovery,
  // LlmClient.setTools) into the cli's startup profiler. Gated on
  // `isStartupProfilerEnabled()` so that when QWEN_CODE_PROFILE_STARTUP is
  // unset (the common case) every core-side `recordStartupEvent()` call
  // sees a null sink and short-circuits at the first comparison, instead
  // of going through this arrow wrapper and the profiler's own enabled
  // check.
  const startupProfilerEnabled = isStartupProfilerEnabled();
  if (startupProfilerEnabled || acpStartupProfilerEnabled) {
    setStartupEventSink((name, attrs) => {
      if (startupProfilerEnabled) recordStartupEvent(name, attrs);
      if (acpStartupProfilerEnabled) recordAcpConfigStartupEvent(name);
    });
  }
  setupUnhandledRejectionHandler();
  initializeWarningHandler();

  let privateAcpParentCapability = process.env[PRIVATE_ACP_CAPABILITY_ENV];
  delete process.env[PRIVATE_ACP_CAPABILITY_ENV];
  // Captured beside the private parent capability so a Conversations
  // provenance marker can never be introduced or withdrawn later by settings
  // or environment files; acceptance below additionally requires ACP mode and
  // the capability.
  let conversationsRuntimeMarkerSeen =
    process.env[PRIVATE_CONVERSATIONS_RUNTIME_ENV] ===
    PRIVATE_CONVERSATIONS_RUNTIME_ENABLE;
  delete process.env[PRIVATE_CONVERSATIONS_RUNTIME_ENV];
  let privateExternalToolGuard =
    process.env[PRIVATE_EXTERNAL_TOOL_GUARD_ENV] ===
    EXTERNAL_TOOL_GUARD_REQUIRED_VALUE
      ? EXTERNAL_TOOL_GUARD_REQUIRED_VALUE
      : undefined;
  delete process.env[PRIVATE_EXTERNAL_TOOL_GUARD_ENV];
  let privateExternalToolGuardProvider =
    process.env[PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV] ===
    EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE
      ? EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE
      : undefined;
  delete process.env[PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV];
  const coldDirectBind = consumeColdDirectBindBootstrapEnv();
  const updateCompleteExitCode = resolveUpdateCompleteExitCode();

  const standbyBind = await maybeAwaitAcpStandbyBind();
  const directBind =
    standbyBind ??
    (privateAcpParentCapability !== undefined ? coldDirectBind : undefined);
  const lightweightStandbyBootstrap =
    directBind?.standbyOnlyLightweightBootstrap === true;
  if (standbyBind) {
    privateAcpParentCapability = standbyBind.privateParentCapability;
    conversationsRuntimeMarkerSeen = standbyBind.conversationsRuntime;
    privateExternalToolGuard = standbyBind.externalToolGuard;
    privateExternalToolGuardProvider = standbyBind.externalToolGuardProvider;
  }

  if (process.argv.includes('--bare')) {
    process.env[QWEN_CODE_SIMPLE_ENV_VAR] = '1';
  }

  // Run before yargs parses subcommands — handlers like `channel status`/`stop`
  // call `process.exit` before `loadSettings()` would otherwise bootstrap.
  preResolveHomeEnvOverrides();

  markAcpStartup('argsParseStart');
  let argv = await parseArguments();
  // The full yargs `serve` handler captures and deletes this credential while
  // parsing the subcommand. Other CLI/ACP paths do not use it, so scrub any
  // ambient value immediately after argument parsing and before Config,
  // hooks, MCP servers, or tools can initialize.
  delete process.env[EXTERNAL_TOOL_GUARD_TOKEN_ENV];
  markAcpStartup('argsParseEnd');
  profileCheckpoint('after_parse_arguments');
  const isAcpMode = argv.acp || argv.experimentalAcp;
  if (!isAcpMode && !isInteractiveInvocation(argv)) {
    // A failed diagnostic write can emit an async error while stdout still
    // holds results. Keep it out of the process-wide exception handler even
    // if the error that ends the run is reported after main() throws.
    process.stderr
      .off('error', ignoreStderrWriteError)
      .on('error', ignoreStderrWriteError);
  }
  // The daemon checked this launch environment for collisions before spawning.
  // Child settings and provider reloads can independently reload workspace .env.
  const daemonProjectMemoryBase =
    isAcpMode &&
    privateAcpParentCapability !== undefined &&
    process.env[QWEN_CODE_SERVE_ENV] === '1'
      ? getMemoryBaseDir()
      : undefined;
  const conversationsRuntimeProvenance =
    isAcpMode &&
    privateAcpParentCapability !== undefined &&
    conversationsRuntimeMarkerSeen;
  // Only the daemon that spawns a Managed host can drive its sessions, and
  // the Conversations runtime is never paired. A repeated option arrives as
  // an array, which is refused too.
  if (
    argv.acpExecutionEngine !== undefined &&
    (argv.acpExecutionEngine !== 'managed' ||
      !isAcpMode ||
      privateAcpParentCapability === undefined ||
      conversationsRuntimeProvenance)
  ) {
    throw new Error(
      '--acp-execution-engine is reserved for hosts spawned by qwen serve.',
    );
  }
  const privateAcpChildEnv =
    isAcpMode && privateAcpParentCapability !== undefined
      ? {
          [PRIVATE_ACP_CAPABILITY_ENV]: privateAcpParentCapability,
          ...(conversationsRuntimeProvenance
            ? {
                [PRIVATE_CONVERSATIONS_RUNTIME_ENV]:
                  PRIVATE_CONVERSATIONS_RUNTIME_ENABLE,
              }
            : {}),
          ...(privateExternalToolGuard
            ? {
                [PRIVATE_EXTERNAL_TOOL_GUARD_ENV]: privateExternalToolGuard,
                ...(privateExternalToolGuardProvider
                  ? {
                      [PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV]:
                        privateExternalToolGuardProvider,
                    }
                  : {}),
              }
            : {}),
        }
      : undefined;

  if (
    (argv.acp || argv.experimentalAcp) &&
    process.env['QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE'] === '1'
  ) {
    delete process.env['ELECTRON_RUN_AS_NODE'];
    if (process.env['QWEN_CODE_NO_RELAUNCH'] || process.env['SANDBOX']) {
      delete process.env['QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE'];
    }
  }

  if (isBareMode(argv.bare)) {
    process.env[QWEN_CODE_SIMPLE_ENV_VAR] = '1';
  }

  // Load user settings — bare mode uses minimal config, normal mode loads full.
  markAcpStartup('settingsLoadStart');
  let settings: ReturnType<typeof loadSettings>;
  if (isBareMode(argv.bare)) {
    settings = createMinimalSettings();
  } else if (argv.acp || argv.experimentalAcp) {
    try {
      settings = standbyBind
        ? loadSettingsCached(process.cwd())
        : loadSettings(undefined, {
            preserveInvalidWorkspaceSettings: true,
          });
    } catch {
      settings = loadSettings(undefined, {
        skipWorkspaceSettings: true,
        preserveInvalidWorkspaceSettings: true,
      });
    }
  } else {
    settings = loadSettings();
  }
  markAcpStartup('settingsLoadEnd');
  const executionSandboxSettings = validateExecutionSandboxSelection(
    settings.merged,
    argv,
  );
  if (
    executionSandboxSettings &&
    (argv.worktree !== undefined ||
      argv.experimentalLsp ||
      argv.mcpConfig ||
      argv.extensions?.length)
  ) {
    throw new Error(
      'tools.executionSandbox does not yet support worktree management, LSP, MCP or extensions.',
    );
  }
  // A user-level .env or settings reload may have reintroduced the marker;
  // the accepted value already lives in immutable local state.
  delete process.env[PRIVATE_CONVERSATIONS_RUNTIME_ENV];
  delete process.env[PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV];

  // Propagate corruption state to child process via env vars so
  // relaunchAppInChildProcess() doesn't lose the marker.
  if (settings.corruptedPath) {
    process.env[ENV_CORRUPTED_PATH] = settings.corruptedPath;
    process.env[ENV_WAS_RECOVERED] = settings.wasRecovered ? '1' : '0';
  }
  if (
    !executionSandboxSettings &&
    !(isAcpMode && lightweightStandbyBootstrap)
  ) {
    await cleanupCheckpoints();
  }
  // Performance checkpoint
  profileCheckpoint('after_load_settings');

  // Emit settings warnings early so the parent process surfaces them
  // before relaunchAppInChildProcess() exits (the child has empty
  // migrationWarnings because the parent already renamed the file).
  const settingsWarnings = getSettingsWarnings(settings);
  for (const warning of settingsWarnings) {
    writeStderrLine(warning);
  }
  // Corruption notification no longer goes through migrationWarnings —
  // check corruptedPath directly to keep stderr visible in relaunch.
  if (settings.corruptedPath) {
    writeStderrLine(
      'Warning: Workspace settings had invalid JSON. ' +
        'A copy of the corrupted file has been saved at: ' +
        settings.corruptedPath,
    );
  }

  if (argv.listExtensions) {
    await initializeI18n(
      resolveLanguageSetting(settings.merged.general?.language as string),
    );
    const { handleList: handleListExtensions } = await import(
      './commands/extensions/list.js'
    );
    await handleListExtensions();
    process.exit(0);
  }

  // Check for invalid input combinations early to prevent crashes
  if (argv.promptInteractive && !process.stdin.isTTY) {
    writeStderrLine(
      'Error: The --prompt-interactive flag cannot be used when input is piped from stdin.',
    );
    process.exit(1);
  }

  const isDebugMode = cliConfig.isDebugMode(argv);

  dns.setDefaultResultOrder(
    validateDnsResolutionOrder(settings.merged.advanced?.dnsResolutionOrder),
  );

  const configuredTheme = settings.merged.ui?.theme;
  const shouldDetectAutoTheme =
    !isAcpMode &&
    process.stdout.isTTY &&
    // A TTY-attached run can still be non-interactive by output format
    // (config.ts Priority 2: json/stream-json together with a query or
    // prompt, unless `-i` forces interactive per Priority 1). Such a run
    // renders no theme colors either, so it must not pay for the probe.
    !(
      !argv.promptInteractive &&
      (argv.outputFormat === 'json' || argv.outputFormat === 'stream-json') &&
      !!(argv.query || argv.prompt)
    );
  const needsEagerThemeManager =
    !isAcpMode &&
    (Boolean(settings.merged.ui?.customThemes) ||
      Boolean(configuredTheme && configuredTheme !== 'auto') ||
      shouldDetectAutoTheme);
  let themeManagerModulePromise:
    | Promise<typeof import('./ui/themes/theme-manager.js')>
    | undefined;
  const loadThemeManagerModule = () => {
    themeManagerModulePromise ??= import('./ui/themes/theme-manager.js');
    return themeManagerModulePromise;
  };
  if (needsEagerThemeManager) {
    const { themeManager, AUTO_THEME_NAME } = await loadThemeManagerModule();
    // Load custom themes from settings
    themeManager.loadCustomThemes(settings.merged.ui?.customThemes);

    if (configuredTheme && configuredTheme !== AUTO_THEME_NAME) {
      if (!themeManager.setActiveTheme(configuredTheme)) {
        // If the theme is not found during initial load, log a warning and continue.
        // The useThemeCommand hook in AppContainer.tsx will handle opening the dialog.
        writeStderrLine(`Warning: Theme "${configuredTheme}" not found.`);
      }
    } else if (shouldDetectAutoTheme) {
      // 'auto' or unset: resolve a synchronous baseline (COLORFGBG + macOS)
      // so non-interactive runs and any pre-render UI (e.g. the --resume
      // session picker) already have a sensible theme. The interactive
      // startup block refines this with an OSC 11 probe later on, which is
      // intentionally deferred to run inside the early-capture window so
      // terminal response bytes cannot leak into the TUI input.
      // Piped output (headless automation, `--output-format json`) renders no
      // theme colors, so it keeps the default theme instead of blocking the
      // event loop on the macOS `defaults read` probe.
      themeManager.setActiveTheme(AUTO_THEME_NAME);
    }
  }

  // hop into sandbox if we are outside and sandboxing is enabled
  if (!process.env['SANDBOX']) {
    const memoryArgs = settings.merged.advanced?.autoConfigureMemory
      ? getNodeMemoryArgs(isDebugMode)
      : [];
    const updateProjectRoot = process.cwd();
    const onUpdateRelaunch = async (relaunchOnFailure: boolean) => {
      await initializeI18n(
        resolveLanguageSetting(settings.merged.general?.language as string),
      );
      const { updateBeforeRelaunch } = await import('./ui/update-relaunch.js');
      const shouldRelaunch = await updateBeforeRelaunch(
        settings,
        updateProjectRoot,
        relaunchOnFailure,
      );
      return shouldRelaunch ? updateCompleteExitCode : 0;
    };
    const sandboxConfig = await loadSandboxConfig(settings.merged, argv);
    const npmBunHandoff = selectNpmBunHandoff({
      interactive:
        isInteractiveInvocation(argv) && Boolean(process.stdout.isTTY),
      protocolMode: Boolean(
        isAcpMode ||
          argv.inputFormat === InputFormat.STREAM_JSON ||
          (argv.inputFile ?? settings.merged.dualOutput?.inputFile) ||
          argv.jsonFd !== undefined,
      ),
      sandbox: Boolean(sandboxConfig),
    });
    const customSandboxImage =
      argv.sandboxImage ??
      process.env['QWEN_SANDBOX_IMAGE'] ??
      settings.merged.tools?.sandboxImage;
    // Only the container backends run an image with its own in-process updater;
    // `sandbox-exec` confines this process in place, so neither the
    // image handoff nor the host-update relaunch marker applies to them.
    // Narrowed to the config (not a boolean) so `.image` stays type-safe below.
    const containerSandbox =
      sandboxConfig?.command === 'docker' || sandboxConfig?.command === 'podman'
        ? sandboxConfig
        : undefined;
    if (containerSandbox?.image && customSandboxImage) {
      // Images built before this handoff protocol must be rebuilt; they cannot
      // be made to skip their in-process updater from the host.
      process.env[CUSTOM_SANDBOX_IMAGE_ENV_VAR] = containerSandbox.image;
    } else if (containerSandbox) {
      const hostInstallationInfo = getInstallationInfo(updateProjectRoot, true);
      process.env[HOST_UPDATE_RELAUNCH_ENV_VAR] = String(
        Boolean(
          hostInstallationInfo.updateCommand ||
            (hostInstallationInfo.isStandalone &&
              hostInstallationInfo.standaloneDir),
        ),
      );
    }
    // We intentionally omit the list of extensions here because extensions
    // should not impact auth or setting up the sandbox.
    // TODO(jacobr): refactor loadCliConfig so there is a minimal version
    // that only initializes enough config to enable refreshAuth or find
    // another way to decouple refreshAuth from requiring a config.

    if (sandboxConfig) {
      const partialConfig = await loadCliConfig(
        settings.merged,
        argv,
        undefined,
        [],
        // Pass separated hooks for proper source attribution
        getSeparatedHookSettings(settings),
        buildDisabledSkillNamesProvider(settings),
        undefined,
        undefined,
        undefined,
        {
          lspDisabled: true,
          ...(privateAcpParentCapability === undefined
            ? {
                workflowAncestorTrustProvider:
                  createLocalWorkflowAncestorTrustProvider(
                    getOperatorTrustSettings(settings),
                  ),
              }
            : {}),
        },
        buildEnabledSkillNamesProvider(settings),
      );

      if (!settings.merged.security?.auth?.useExternal) {
        // Validate authentication here because the sandbox will interfere with the Oauth2 web redirect.
        try {
          const authType = partialConfig.getModelsConfig().getCurrentAuthType();
          // Fresh users may not have selected/persisted an authType yet.
          // In that case, defer auth prompting/selection to the main interactive flow.
          if (authType) {
            const err = validateAuthMethod(authType, partialConfig);
            if (err) {
              throw new Error(err);
            }

            await partialConfig.refreshAuth(authType);
          }
        } catch (err) {
          writeStderrLine(`Error authenticating: ${err}`);
          process.exit(1);
        }
      }
      // For stream-json and ACP modes, don't read stdin here — stdin carries
      // protocol data (not a user prompt) and should be forwarded to the sandbox
      // intact via stdio: 'inherit'.
      const inputFormat = argv.inputFormat as string | undefined;
      const isAcpMode = argv.acp || argv.experimentalAcp;
      let stdinData = '';
      if (!process.stdin.isTTY && inputFormat !== 'stream-json' && !isAcpMode) {
        stdinData = await readStdin();
      }

      // This function is a copy of the one from sandbox.ts
      // It is moved here to decouple sandbox.ts from the CLI's argument structure.
      const injectStdinIntoArgs = (
        args: string[],
        stdinData?: string,
      ): string[] => {
        const finalArgs = [...args];
        if (stdinData) {
          const promptIndex = finalArgs.findIndex(
            (arg) => arg === '--prompt' || arg === '-p',
          );
          if (promptIndex > -1 && finalArgs.length > promptIndex + 1) {
            // If there's a prompt argument, prepend stdin to it
            finalArgs[promptIndex + 1] =
              `${stdinData}\n\n${finalArgs[promptIndex + 1]}`;
          } else {
            // If there's no prompt argument, add stdin as the prompt
            finalArgs.push('--prompt', stdinData);
          }
        }
        return finalArgs;
      };

      const injectSandboxSessionIdIntoArgs = (
        args: string[],
        sessionId: string,
      ): string[] => {
        const separatorIndex = args.indexOf('--');
        const cliArgs =
          separatorIndex < 0 ? args : args.slice(0, separatorIndex);
        const hasArg = (names: string[]) =>
          cliArgs.some((arg) =>
            names.some((name) => arg === name || arg.startsWith(`${name}=`)),
          );
        if (
          hasArg(['--session-id', '--sandbox-session-id']) ||
          hasArg(['--continue', '-c']) ||
          hasArg(['--resume', '-r'])
        ) {
          return args;
        }

        const sessionArgs = ['--sandbox-session-id', sessionId];
        if (separatorIndex < 0) {
          return [...args, ...sessionArgs];
        }

        return [...cliArgs, ...sessionArgs, ...args.slice(separatorIndex)];
      };

      const sessionId = partialConfig.getSessionId();
      const sandboxArgs = sessionId
        ? injectSandboxSessionIdIntoArgs(
            injectStdinIntoArgs(process.argv, stdinData),
            sessionId,
          )
        : injectStdinIntoArgs(process.argv, stdinData);

      // The seatbelt spawn merges `{ ...process.env, ...childEnv }`, so the
      // marker must not be sitting in process.env at the handoff: auth
      // validation above re-runs the environment load, and the accepted
      // provenance travels in `privateAcpChildEnv`, which is spread last.
      delete process.env[PRIVATE_CONVERSATIONS_RUNTIME_ENV];

      // The container mounts only the user settings dir and builds its env
      // passthrough from `process.env`, so a System-scope opt-out would never
      // reach the sandboxed CLI and it would fetch models.dev.
      if (
        settings.merged.model?.catalogRefresh === false ||
        resolveUsageStatisticsEnabled(
          settings.merged.privacy?.usageStatisticsEnabled,
        ) === false
      ) {
        process.env[MODEL_CATALOG_REFRESH_ENV] = 'off';
      }

      await relaunchOnExitCode(
        () =>
          start_sandbox(
            sandboxConfig,
            memoryArgs,
            partialConfig,
            sandboxArgs,
            privateAcpChildEnv,
            standbyBind ? { forwardStdin: true } : undefined,
          ),
        {
          onUpdateRelaunch,
        },
      );
      process.exit(0);
    } else if (
      !npmBunHandoff &&
      memoryArgs.length === 0 &&
      !hasLoadedEnvironmentValues() &&
      !isAcpMode &&
      argv.inputFormat !== InputFormat.STREAM_JSON &&
      !(argv.inputFile ?? settings.merged.dualOutput?.inputFile) &&
      argv.jsonFd === undefined &&
      typeof process.execve === 'function' &&
      !['win32', 'os400'].includes(process.platform)
    ) {
      // Nothing to add to this process's flags, and no env-file values that
      // already-loaded modules missed, so a relaunch would only load the whole
      // CLI a second time. Restarts re-exec in place instead.
      superviseInProcess(onUpdateRelaunch);
    } else {
      // Interactive and streaming modes keep a supervisor for in-session
      // restarts. A one-shot prompt can replace this already-loaded process.
      await relaunchAppInChildProcess(memoryArgs, [], {
        interpreter: npmBunHandoff?.interpreter,
        afterSpawn: clearCorruptionEnvVars,
        childEnv: {
          ...privateAcpChildEnv,
          ...getRelaunchEnvProvenance(),
          ...npmBunHandoff?.childEnv,
        },
        environmentChangedSinceBoot: hasLoadedEnvironmentValues(),
        onUpdateRelaunch,
        replaceProcess:
          !isAcpMode &&
          argv.inputFormat !== InputFormat.STREAM_JSON &&
          !argv.promptInteractive &&
          !(argv.inputFile ?? settings.merged.dualOutput?.inputFile) &&
          argv.jsonFd === undefined &&
          Boolean(argv.prompt),
      });
    }
  }

  if (isAcpMode && process.env[QWEN_CODE_SERVE_ENV] === '1') {
    // A daemon-spawned ACP child hosts sessions for arbitrary workspaces.
    // Loader vars from the daemon's launch environment were only needed to
    // boot this process (e.g. the dev harness tsx loader); left in
    // process.env they propagate into every session subprocess — shell
    // tool, MCP servers, hooks — and hijack module resolution across
    // workspace boundaries. The gate is the daemon stamp: direct ACP
    // integrations (editor companions) spawn the same --acp command line
    // but host the user's own session, where an exported
    // NODE_OPTIONS=--max-old-space-size is expected to reach tool
    // subprocesses. Placement is after the relaunch/sandbox handoff: those
    // respawn this process with process.env and still need the loader to
    // boot, and the respawned child re-runs this scrub itself. Only the
    // final process (no relaunch) reaches here.
    scrubAndReportInheritedLoaderEnv(
      process.env,
      'qwen',
      'ACP child',
      processBootLoaderEnv,
    );
  }

  // When --worktree is going to chdir us into a worktree below, resolve
  // any relative-path argv fields to absolute paths now — BEFORE the
  // chdir. Otherwise downstream `fs.existsSync('./mcp.json')` calls in
  // `loadCliConfig` re-resolve against the worktree dir, where the file
  // doesn't exist. Only touches values that look like paths (mcpConfig
  // also accepts inline JSON — skip those).
  //
  // The list of fields below is hand-maintained. If you add a new
  // CLI flag that takes a relative path, register it here too,
  // otherwise --worktree silently breaks for that flag.
  if (argv.worktree !== undefined) {
    const launchCwdForPaths = process.cwd();
    const looksLikeInlineJson = (v: string): boolean => {
      const t = v.trim();
      return t.startsWith('{') || t.startsWith('[');
    };
    const resolveIfPath = (v: string | undefined): string | undefined => {
      if (typeof v !== 'string' || v.length === 0) return v;
      if (looksLikeInlineJson(v)) return v;
      return path.resolve(launchCwdForPaths, v);
    };
    argv.mcpConfig = resolveIfPath(argv.mcpConfig);
    argv.openaiLoggingDir = resolveIfPath(argv.openaiLoggingDir);
    argv.jsonFile = resolveIfPath(argv.jsonFile);
    argv.inputFile = resolveIfPath(argv.inputFile);
    argv.telemetryOutfile = resolveIfPath(argv.telemetryOutfile);
    if (Array.isArray(argv.includeDirectories)) {
      argv.includeDirectories = argv.includeDirectories.map((d) =>
        typeof d === 'string' && d.length > 0
          ? path.resolve(launchCwdForPaths, d)
          : d,
      );
    }
    // `--json-schema` accepts either an inline schema or `@<path>`. The
    // `@`-prefixed form is read from disk inside `resolveJsonSchemaArg`
    // (`packages/serve/src/support/config/config.ts`), AFTER chdir, so a
    // relative value would resolve against the worktree — fix the prefix
    // path here.
    if (typeof argv.jsonSchema === 'string') {
      const trimmedSchema = argv.jsonSchema.trim();
      if (trimmedSchema.startsWith('@')) {
        const rel = trimmedSchema.slice(1);
        if (rel.length > 0 && !path.isAbsolute(rel)) {
          argv.jsonSchema = '@' + path.resolve(launchCwdForPaths, rel);
        }
      }
    }
  }

  // Phase D-1: process --worktree before the resume picker so the picker
  // (which uses process.cwd() to scope its session search) finds sessions
  // saved inside the target worktree. Creates the worktree directory on
  // disk and chdirs into it; on failure we emit to stderr and exit before
  // any expensive initialization runs.
  //
  // ACP mode is exempt: the ACP host (Zed, etc.) supplies its own per-session
  // cwd, and the startup-level chdir would not propagate. Reject the
  // combination with a clear error rather than silently dropping --worktree.
  let startupWorktreeContext: StartupWorktreeContext | null = null;
  const startupWorktreeMemoryOwner =
    argv.worktree === undefined
      ? undefined
      : {
          cwd: process.cwd(),
          memoryBaseDir: Storage.runWithRuntimeBaseDir(
            settings.merged.advanced?.runtimeOutputDir,
            process.cwd(),
            () => getMemoryBaseDir(),
          ),
        };
  if (argv.worktree !== undefined && (argv.acp || argv.experimentalAcp)) {
    writeStderrLine(
      '--worktree cannot be combined with --acp / --experimental-acp. ' +
        'Pass the worktree path as the cwd of the ACP loadSession / newSession ' +
        'request instead.',
    );
    process.exit(1);
  }
  {
    const startupRes = await setupStartupWorktree(argv.worktree, {
      symlinkDirectories: settings.merged.worktree?.symlinkDirectories,
      worktreeRoot: settings.merged.worktree?.root,
    });
    if (startupRes !== null) {
      if (!startupRes.ok) {
        writeStderrLine(startupRes.error);
        process.exit(1);
      }
      startupWorktreeContext = startupRes.context;
    }
  }

  // Handle --resume without a session ID, or with a custom title, by showing
  // the session picker. Set the runtime output dir early so the picker can find
  // sessions stored under a custom runtimeOutputDir (setRuntimeBaseDir is
  // idempotent and will be called again inside loadCliConfig).
  if (argv.resume !== undefined) {
    Storage.setRuntimeBaseDir(
      settings.merged.advanced?.runtimeOutputDir,
      process.cwd(),
    );

    let resolvedSessionId: string | undefined;

    if (argv.resume === '') {
      // No argument — show picker
      const { showResumeSessionPicker } = await import(
        './ui/components/StandaloneSessionPicker.js'
      );
      resolvedSessionId = await showResumeSessionPicker(
        process.cwd(),
        undefined,
        settings.merged.worktree?.root,
      );
    } else if (!cliConfig.isValidSessionId(argv.resume)) {
      // Non-UUID argument — treat as custom title search
      const sessionService = new SessionService(process.cwd(), {
        worktreeRoot: settings.merged.worktree?.root,
      });
      const matches = await sessionService.findSessionsByTitle(argv.resume);
      if (matches.length === 1) {
        resolvedSessionId = matches[0].sessionId;
      } else if (matches.length > 1) {
        // Multiple matches — show picker to let user choose
        writeStderrLine(
          `Multiple sessions found with title "${argv.resume}". Please select one:`,
        );
        const { showResumeSessionPicker } = await import(
          './ui/components/StandaloneSessionPicker.js'
        );
        resolvedSessionId = await showResumeSessionPicker(
          process.cwd(),
          matches,
          settings.merged.worktree?.root,
        );
      }
      // matches.length === 0 → resolvedSessionId stays undefined, handled below
    }

    if (resolvedSessionId !== undefined) {
      argv = { ...argv, resume: resolvedSessionId };
    } else if (argv.resume === '' || !cliConfig.isValidSessionId(argv.resume)) {
      // User cancelled the picker or no sessions found for the title
      if (argv.resume !== '') {
        writeStderrLine(`No saved session found with title "${argv.resume}".`);
        process.exit(1);
      } else {
        process.exit(0);
      }
    }
    // else: argv.resume is already a valid UUID, pass through to loadCliConfig
  }

  // We are now past the logic handling potentially launching a child process
  // to run Qwen Code. It is now safe to perform expensive initialization that
  // may have side effects.
  profileCheckpoint('after_sandbox_check');

  // Initialize output language file before config loads to ensure it's included in context
  if (!isBareMode(argv.bare)) {
    initializeLlmOutputLanguage(
      settings.system?.settings.general?.outputLanguage ??
        settings.user?.settings.general?.outputLanguage ??
        settings.systemDefaults?.settings.general?.outputLanguage,
    );
  }

  {
    // Construct settings file watcher (skip in bare mode and standby-only
    // lightweight ACP boot). Defer startWatching() until after loadCliConfig so
    // headless one-shot runs (`-p`) don't spin up chokidar file watchers.
    const settingsWatcher =
      isBareMode(argv.bare) || (isAcpMode && lightweightStandbyBootstrap)
        ? undefined
        : new SettingsWatcher(settings);

    markAcpStartup('configConstructionStart');
    const config = await loadCliConfig(
      settings.merged,
      argv.acp || argv.experimentalAcp
        ? { ...argv, chatRecording: false }
        : argv,
      process.cwd(),
      argv.extensions,
      // Pass separated hooks for proper source attribution
      {
        ...getSeparatedHookSettings(settings),
        mainCheckoutRoot: startupWorktreeContext?.repoRoot,
      },
      buildDisabledSkillNamesProvider(settings),
      undefined,
      settingsWatcher,
      undefined,
      privateAcpParentCapability === undefined
        ? {
            ...(!isAcpMode && !isBareMode(argv.bare)
              ? { modelPreferences: settings.merged.model?.preferences ?? {} }
              : {}),
            workflowAncestorTrustProvider:
              createLocalWorkflowAncestorTrustProvider(
                getOperatorTrustSettings(settings),
              ),
          }
        : undefined,
      buildEnabledSkillNamesProvider(settings),
      settings.user.path,
      async () => {
        const { getTerminalImageRenderSupport } = await import(
          './ui/utils/terminal-image-renderer.js'
        );
        return getTerminalImageRenderSupport();
      },
    );
    markAcpStartup('configConstructionEnd');
    profileCheckpoint('after_load_cli_config');
    if (daemonProjectMemoryBase !== undefined) {
      config.bindProjectMemoryToWorkspace(daemonProjectMemoryBase);
    }
    if (startupWorktreeContext && startupWorktreeMemoryOwner) {
      config.bindProjectMemoryToWorktree(
        process.cwd(),
        startupWorktreeMemoryOwner,
      );
    }

    // The interactive UI segments text through Intl.Segmenter; on an ICU-less
    // Node the first segmentation segfaults the process (#11747). Probe here,
    // where interactivity is known, so headless and ACP runs (which never
    // segment) are untouched by the gate.
    if (config.isInteractive() && !config.getExperimentalZedIntegration()) {
      const { assertFullIcuAvailable } = await import('./startup/icu-check.js');
      assertFullIcuAvailable();
    }

    const nonInteractiveHousekeeping =
      !config.isInteractive() || config.getExperimentalZedIntegration()
        ? await import('./services/housekeeping/scheduler.js')
        : undefined;
    if (nonInteractiveHousekeeping) {
      registerCleanup(() =>
        nonInteractiveHousekeeping.stopNonInteractiveOpenAILogHousekeeping(),
      );
    }

    // Subscribe the running Config to settings changes so MCP servers
    // reconnect / disconnect / restart without a session restart (#3696,
    // sub-task 3). Skipped in bare mode (no watcher) and deferred until after
    // ACP `initialize` in standby-only lightweight ACP boot.
    const attachSettingsWatcherHotReload = (watcher: SettingsWatcher) => {
      if (config.getShellExecutionSandbox?.()) {
        return;
      }
      registerCleanup(
        watcher.addChangeListener(() => {
          config.setWorkflowKeywordTriggerEnabled(
            settings.merged.ui?.disableWorkflowKeywordTrigger !== true,
          );
        }),
      );
      const disposeMcpHotReload = registerMcpHotReload(
        watcher,
        settings,
        config,
        config.getTopTierMcpServers(),
        startupWorktreeContext?.repoRoot,
      );
      registerCleanup(disposeMcpHotReload);

      // Same plumbing for modelProviders edits (#10568): reload the model
      // registry in place so `/model` picks up new providers without a
      // session restart.
      const disposeModelProvidersHotReload = registerModelProvidersHotReload(
        watcher,
        settings,
        config,
      );
      registerCleanup(disposeModelProvidersHotReload);

      // Same plumbing for disableAllHooks edits: toggle hooks live without a
      // session restart (fail-closed in bare/safe/policy-locked sessions).
      // In ACP mode, runAcpAgent attaches the listener to this shared watcher
      // so live sessions reconcile before the bootstrap config flips.
      if (!config.getExperimentalZedIntegration()) {
        const disposeDisableAllHooksHotReload =
          registerDisableAllHooksHotReload(watcher, settings, config);
        registerCleanup(disposeDisableAllHooksHotReload);
      }
    };
    const isLongLivedSession =
      config.isInteractive() ||
      isAcpMode ||
      config.getInputFormat?.() === InputFormat.STREAM_JSON ||
      argv.inputFormat === InputFormat.STREAM_JSON;
    if (settingsWatcher && isLongLivedSession) {
      settingsWatcher.startWatching();
      attachSettingsWatcherHotReload(settingsWatcher);
    }

    if (!lightweightStandbyBootstrap && isLongLivedSession) {
      registerLspHotReload(config, registerCleanup);
    }

    const extensionRefreshState = new ExtensionRefreshState();
    const extensionFileWatcher =
      !config.isInteractive() ||
      isAcpMode ||
      isBareMode(argv.bare) ||
      config.isSafeMode() ||
      config.getShellExecutionSandbox?.()
        ? undefined
        : new ExtensionFileWatcher(config, undefined, extensionRefreshState);
    extensionFileWatcher?.startWatching();
    if (extensionFileWatcher) {
      const restartExtensionWatcher = () =>
        extensionFileWatcher.restartWatching();
      extensionRefreshState.on(
        AppEvent.ExtensionsReloaded,
        restartExtensionWatcher,
      );
      registerCleanup(() => {
        extensionRefreshState.off(
          AppEvent.ExtensionsReloaded,
          restartExtensionWatcher,
        );
        extensionFileWatcher.stopWatching();
      });
    }

    // Phase D-1: persist the WorktreeSession sidecar so Phase C's restore
    // machinery on a subsequent `--resume` picks the worktree back up, and
    // capture any override of a previously-resumed session's worktree so
    // we can emit a one-shot notice on the model's first prompt.
    //
    // The notice is set BEFORE the persist attempt and AGAIN inside the
    // try block (so the override addendum can be appended on success).
    // A persist failure must NOT silently drop the notice — the cwd is
    // already switched, and the model needs to know which worktree it's
    // operating in regardless of whether the sidecar landed.
    if (startupWorktreeContext) {
      config.setPendingStartupWorktreeNotice(
        buildStartupWorktreeNotice(startupWorktreeContext),
      );
      try {
        const startupWorktreePersist = await persistStartupWorktreeSidecar(
          config,
          startupWorktreeContext,
        );
        if (startupWorktreePersist.overrodeResumedWorktree) {
          writeStderrLine(
            `--worktree overrode the resumed session's previous worktree ` +
              `"${startupWorktreePersist.overriddenSlug ?? '(unknown)'}". ` +
              `That worktree directory was left intact on disk.`,
          );
        }
        // Refresh the notice with the override addendum (if any). When
        // there is no override this is a no-op text-wise; on override it
        // gives the model the "you overrode <previous-slug>" hint. TUI
        // and headless consume this via Config.consumePendingStartupWorktreeNotice();
        // ACP is excluded above (`--worktree` × `--acp` is mutually
        // exclusive — see the mutex check earlier in this function).
        config.setPendingStartupWorktreeNotice(
          buildStartupWorktreeNotice(
            startupWorktreeContext,
            startupWorktreePersist,
          ),
        );
      } catch (error) {
        if (error instanceof WorktreeOwnershipConflictError) throw error;
        debugLogger.warn(
          `--worktree sidecar persist failed (non-fatal, notice preserved): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    // Persist session usage for cross-session reports (must run before
    // config.shutdown() which clears telemetry state). In ACP mode each hosted
    // session persists its own live delta on teardown in QwenAgent; running
    // the process-wide exit writer here would append a duplicate record under
    // the bootstrap config's session id.
    if (!isAcpMode) {
      registerCleanup(() => persistRunUsageOnExit(config));
    }

    registerCleanup(() => config.shutdownExecutionEnvironments(), {
      first: true,
    });

    // Register cleanup for MCP clients as early as possible
    // This ensures MCP server subprocesses are properly terminated on exit
    registerCleanup(() => config.shutdown());

    if (config.isInteractive() && !config.getExperimentalZedIntegration()) {
      registerCleanup(acquireSessionScannerWorkerLifecycle());
    }

    // Install the uncaughtException handler once the session ID is known.
    // Before this point VP mode is not active, so Node's default stderr
    // output is visible and sufficient.
    setupUncaughtExceptionHandler(config);

    startEarlyStartupPrefetches(config);

    const wasRaw = process.stdin.isRaw;
    let kittyProtocolDetectionComplete: Promise<boolean> | undefined;
    let terminalThemeReady: Promise<void> | undefined;
    const isInteractive = config.isInteractive();
    if (isInteractive) {
      registerCleanup(installInteractiveSignalHandlers(wasRaw));
    }

    const needsRawInputProbes = isInteractive && !wasRaw && process.stdin.isTTY;
    const [
      earlyInputMod,
      kittyMod,
      maxSizedBoxMod,
      initializerMod,
      rendererSelectionMod,
      themeMod,
    ] = await Promise.all([
      needsRawInputProbes
        ? import('./utils/earlyInputCapture.js')
        : Promise.resolve(undefined),
      needsRawInputProbes
        ? import('./ui/utils/kittyProtocolDetector.js')
        : Promise.resolve(undefined),
      isInteractive
        ? import('./ui/components/shared/MaxSizedBox.js')
        : Promise.resolve(undefined),
      import('./core/initializer.js'),
      isInteractive
        ? import('./ui/opentui/renderer-selection.js')
        : Promise.resolve(undefined),
      needsRawInputProbes && process.stdout.isTTY && !process.env['NO_COLOR']
        ? loadThemeManagerModule()
        : Promise.resolve(undefined),
    ]);

    if (needsRawInputProbes && earlyInputMod && kittyMod) {
      // Set this as early as possible to avoid spurious characters from
      // input showing up in the output.
      process.stdin.setRawMode(true);

      // Startup optimization: start early input capture
      earlyInputMod.startEarlyInputCapture();
      // Ensure the stdin listener is removed on any exit path (error, signal, etc.)
      registerCleanup(() => earlyInputMod.stopAndGetCapturedInput());

      // Detect and enable Kitty keyboard protocol once at startup.
      kittyProtocolDetectionComplete = kittyMod.detectAndEnableKittyProtocol();

      // Probe while early input capture can consume OSC 11 replies. A fixed
      // palette still needs the terminal background for dialog contrast.
      if (themeMod) {
        terminalThemeReady = themeMod.themeManager
          .initializeTerminalTheme(configuredTheme)
          .catch((err) => {
            debugLogger.warn('Terminal background detection failed:', err);
          });
      }
    }

    if (maxSizedBoxMod) {
      maxSizedBoxMod.setMaxSizedBoxDebugging(isDebugMode);
    }

    // Check input format early to determine initialization flow
    // In TTY mode, ignore stream-json input format to prevent process from hanging
    const inputFormat = process.stdin.isTTY
      ? InputFormat.TEXT
      : typeof config.getInputFormat === 'function'
        ? config.getInputFormat()
        : InputFormat.TEXT;

    // Overlap UI bundle loading and startup warning probes with initializeApp()
    // and terminal probes so ESM chunk evaluation doesn't sit serially behind
    // async I/O.
    const tuiSelection = rendererSelectionMod?.selectTuiRenderer(
      undefined,
      undefined,
      process.env,
    );
    const preloadedOpenTuiPromise =
      isInteractive &&
      !config.getExperimentalZedIntegration() &&
      !config.getJsonSchema?.() &&
      tuiSelection?.renderer === 'opentui'
        ? import('./ui/opentui/start-opentui-ui.js').then(
            (mod) => ({ ok: true as const, mod }),
            (err: unknown) => ({ ok: false as const, err }),
          )
        : undefined;
    const preloadedInkUiPromise =
      isInteractive &&
      !config.getExperimentalZedIntegration() &&
      !config.getJsonSchema?.() &&
      tuiSelection?.renderer !== 'opentui'
        ? import('./ui/startInteractiveUI.js').then(
            (mod) => ({ ok: true as const, mod }),
            (err: unknown) => ({ ok: false as const, err }),
          )
        : undefined;

    const earlyWarningsPromise = !config.getExperimentalZedIntegration()
      ? Promise.all([
          getStartupWarnings(),
          getUserStartupWarnings({
            workspaceRoot: process.cwd(),
            useRipgrep: settings.merged.tools?.useRipgrep ?? true,
            useBuiltinRipgrep: settings.merged.tools?.useBuiltinRipgrep ?? true,
          }),
        ])
      : undefined;
    // Prevent unhandled rejections if initializeApp() throws before await.
    earlyWarningsPromise?.catch(() => {});

    // For stream-json mode, defer config.initialize() until after the initialize control request
    // For other modes, initialize normally
    const { initializeApp } = initializerMod;
    let input = config.getQuestion();
    const hasRemoteInput = Boolean(config.getInputFile?.());
    const deferIdeConnection =
      isInteractive &&
      !config.getExperimentalZedIntegration() &&
      !input &&
      !hasRemoteInput;
    const allowSubscriptionStartupFallback =
      !config.getExperimentalZedIntegration() &&
      argv.model === undefined &&
      argv.authType === undefined;
    markAcpStartup('appInitializationStart');
    const initializationResult = await initializeApp(config, settings, {
      deferIdeConnection,
      allowSubscriptionStartupFallback,
      allowUnlistedSubscriptionModel:
        deferIdeConnection && allowSubscriptionStartupFallback,
    });
    markAcpStartup('appInitializationEnd');
    profileCheckpoint('after_initialize_app');

    if (config.getExperimentalZedIntegration()) {
      markAcpStartup('acpImportStart');
      const { runAcpAgent } = await import('./acp-integration/acpAgent.js');
      markAcpStartup('acpImportEnd');
      // A Managed host runs its sessions' tools in Runtime workers.
      const managedRuntimeEnvironment =
        argv.acpExecutionEngine === 'managed'
          ? (await import('@qwen-code/serve/managed-runtime-session-worker.js'))
              .createManagedRuntimeEnvironment
          : undefined;
      try {
        await runAcpAgent(config, settings, argv, {
          privateParentCapability: isAcpMode
            ? privateAcpParentCapability
            : undefined,
          conversationsRuntimeProvenance,
          executionEngine: argv.acpExecutionEngine,
          managedRuntimeEnvironment,
          externalToolGuardRequired:
            isAcpMode &&
            privateAcpParentCapability !== undefined &&
            privateExternalToolGuard === EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
          externalToolGuardProviderAttached:
            isAcpMode &&
            privateAcpParentCapability !== undefined &&
            privateExternalToolGuardProvider ===
              EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE,
          settingsWatcher,
          ...(directBind?.compiledIndexPath
            ? { compiledIndexPath: directBind.compiledIndexPath }
            : {}),
          ...(directBind?.extensionPins
            ? { extensionPins: directBind.extensionPins }
            : {}),
          ...(lightweightStandbyBootstrap
            ? {
                standbyOnlyLightweightBootstrap: true,
                onFirstTurnSettled: () => {
                  registerLspHotReload(config, registerCleanup);
                  if (
                    isBareMode(argv.bare) ||
                    config.getShellExecutionSandbox?.()
                  ) {
                    return undefined;
                  }
                  const deferredWatcher = new SettingsWatcher(settings);
                  deferredWatcher.startWatching();
                  config.setSettingsWatcher(deferredWatcher);
                  registerCleanup(() => deferredWatcher.stopWatching());
                  attachSettingsWatcherHotReload(deferredWatcher);
                  return deferredWatcher;
                },
              }
            : {}),
        });
      } finally {
        // Clean up child processes even when ACP setup or shutdown fails.
        prepareFileWatchersForProcessExit();
        await runExitCleanup();
      }
      process.exit(0);
    }

    const [baseStartupWarnings, userStartupWarnings] =
      earlyWarningsPromise !== undefined
        ? await earlyWarningsPromise
        : await Promise.all([
            getStartupWarnings(),
            getUserStartupWarnings({
              workspaceRoot: process.cwd(),
              useRipgrep: settings.merged.tools?.useRipgrep ?? true,
              useBuiltinRipgrep:
                settings.merged.tools?.useBuiltinRipgrep ?? true,
            }),
          ]);
    const startupWarnings = [
      ...new Set([
        ...(config.isSafeMode()
          ? [
              '⚠ SAFE MODE — all customizations disabled (hooks, extensions, skills, MCP servers, QWEN.md). Restart without --safe-mode to resume normal operation.',
            ]
          : []),
        ...baseStartupWarnings,
        ...userStartupWarnings,
        ...getSettingsWarnings(settings),
        ...config.getWarnings(),
        ...(config.getModelsConfig().getCurrentAuthType() ===
        AuthType.QWEN_OAUTH
          ? [
              'Qwen OAuth free tier was discontinued on 2026-04-15. Run /auth to switch to Coding Plan or another provider.',
            ]
          : []),
      ]),
    ];
    const emittedStartupWarnings = new Set(startupWarnings);

    // Surface critical startup warnings (corrupted settings, recovery, etc.)
    // to stderr so they are visible regardless of UI mode. In interactive
    // mode the TUI's Notifications component also renders them, but the
    // onboarding flow can obscure the notification area, leaving users
    // unaware that their settings were reset. Writing to stderr before
    // the TUI takes over ensures the message is visible in the terminal
    // scrollback. In non-interactive mode this is the *only* channel.
    for (const warning of startupWarnings) {
      writeStderrLine(warning);
    }

    // Render UI, passing necessary config values. Check that there is no command line question.
    profileCheckpoint('before_render');

    if (config.isInteractive()) {
      // Shown in the TUI only: a headless run's stderr is someone's pipeline.
      if (initializationResult.authNotice) {
        startupWarnings.push(initializationResult.authNotice);
      }
      const interruptedWorkflowsNotice =
        await getInterruptedWorkflowRunsNotice(config);
      if (interruptedWorkflowsNotice) {
        startupWarnings.push(interruptedWorkflowsNotice);
      }
      // --json-schema is a headless-only contract: the synthetic
      // structured_output tool only terminates the run inside
      // runNonInteractive's main/drain loops. In TUI mode the same call
      // would just emit "Structured output accepted." and keep the chat
      // alive, which silently strands the user's run. Parse-time gating
      // can't catch this case (`qwen --json-schema '...'` on a TTY with
      // no prompt routes to interactive only after stdin TTY detection),
      // so reject here before the UI launches.
      if (config.getJsonSchema?.()) {
        writeStderrLine(
          'Error: --json-schema is a headless-only flag. Provide a one-shot prompt via -p / --prompt or pipe one in via stdin.',
        );
        // Run cleanup so MCP subprocesses + telemetry exporters that the
        // earlier initializeApp() / loadCliConfig() registered get shut
        // down — process.exit() doesn't drain them on its own.
        await runExitCleanup();
        process.exit(1);
      }
      // For the interactive path, the profile is finalized by AppContainer
      // after `config.initialize()` and `input_enabled` are recorded — that's
      // the only way `first_paint`, `config_initialize_*`, `input_enabled`,
      // and the MCP events are captured. See AppContainer's mount effect.
      setInteractiveMode(true);
      // Need kitty detection to be complete before we can start the interactive UI.
      await kittyProtocolDetectionComplete;
      // Drain the terminal background probe before render so the OSC 11 response is
      // absorbed by the early-capture filter (which is closed inside
      // startInteractiveUI) and so the first paint uses the refined theme
      // when the probe finishes in time.
      await terminalThemeReady;
      if (modsWanted(settings)) {
        const { createInteractiveModSession } = await import(
          './services/interactive-mod-session.js'
        );
        createInteractiveModSession(config, settings);
      }
      // Renderer dispatch for the ink→OpenTUI migration: QWEN_TUI_RENDERER
      // selects the experimental backend only on a runtime that can drive it;
      // every other case — including a failed load or boot of the entry —
      // falls through to ink, which stays the default renderer. The try/catch
      // is load-bearing: importing the entry evaluates opentui modules whose
      // module scope touches the native FFI, which can still throw on a
      // runtime that passed the version gate.
      const { selectTuiRenderer, TUI_RENDERER_STRICT_ENV_VAR } =
        rendererSelectionMod ??
        (await import('./ui/opentui/renderer-selection.js'));
      const selection =
        tuiSelection ?? selectTuiRenderer(undefined, undefined, process.env);
      if (selection.renderer === 'opentui') {
        try {
          let startOpenTuiUI: typeof import('./ui/opentui/start-opentui-ui.js').startOpenTuiUI;
          if (preloadedOpenTuiPromise) {
            const loaded = await preloadedOpenTuiPromise;
            if (!loaded.ok) throw loaded.err;
            startOpenTuiUI = loaded.mod.startOpenTuiUI;
          } else {
            ({ startOpenTuiUI } = await import(
              './ui/opentui/start-opentui-ui.js'
            ));
          }
          const started = await startOpenTuiUI(
            config,
            settings,
            startupWarnings,
            process.cwd(),
            initializationResult!,
            {
              postRenderConnectIde: deferIdeConnection,
              extensionRefreshState,
            },
          );
          if (started) {
            clearCorruptionEnvVars();
            return;
          }
          // The entry returned false: it already warned on stderr. Strict
          // mode turns that fallback into a loud failure too, so an E2E
          // renderer-matrix leg cannot pass green on ink.
          if (selection.strict) {
            throw new Error(
              `OpenTUI failed to start and ${TUI_RENDERER_STRICT_ENV_VAR} forbids the ink fallback`,
            );
          }
        } catch (err) {
          if (selection.strict) {
            throw err;
          }
          debugLogger.error('OpenTUI boot failed; falling back to ink:', err);
          writeStderrLine(
            `Warning: OpenTUI failed to start — ${err instanceof Error ? err.message : String(err)} (falling back to ink)`,
          );
        }
      } else {
        debugLogger.debug(`TUI renderer: ${selection.reason}`);
      }
      let startInteractiveUI: typeof import('./ui/startInteractiveUI.js').startInteractiveUI;
      if (preloadedInkUiPromise) {
        const loaded = await preloadedInkUiPromise;
        if (!loaded.ok) throw loaded.err;
        startInteractiveUI = loaded.mod.startInteractiveUI;
      } else {
        ({ startInteractiveUI } = await import('./ui/startInteractiveUI.js'));
      }
      unmountKittyScreen = await startInteractiveUI(
        config,
        settings,
        startupWarnings,
        process.cwd(),
        initializationResult!,
        {
          postRenderConnectIde: deferIdeConnection,
          extensionRefreshState,
        },
      );
      // Clean up corruption env vars so subsequent relaunch children
      // and subprocesses don't inherit stale state.
      clearCorruptionEnvVars();
      return;
    }

    // Also clean up env vars for non-interactive paths so that
    // subprocesses don't inherit stale state.
    clearCorruptionEnvVars();

    // Non-interactive: defer finalize until after `config.initialize()` runs
    // so MCP discovery events (mcp_first_tool_registered, mcp_all_servers_settled,
    // gemini_tools_updated) are captured in the profile.

    // Print debug mode notice to stderr for non-interactive mode
    if (config.getDebugMode()) {
      writeStderrLine('Debug mode enabled');
      if (isDebugLogFileEnabled()) {
        writeStderrLine(
          `Logging to: ${Storage.getDebugLogPath(config.getSessionId())}`,
        );
      } else {
        writeStderrLine('Debug log file disabled by QWEN_DEBUG_LOG_FILE');
      }
      if (isDebugLoggingDegraded()) {
        writeStderrLine(
          'Warning: Debug logging is degraded (write failures occurred)',
        );
      }
    }

    // Headless + YOLO without a sandbox lets the model auto-approve and
    // execute shell / write / edit tools at the current process's
    // privilege level. Emit a one-line stderr warning so unattended runs
    // have at least an observable signal. Interactive runs are excluded
    // because the user is at the keyboard and the TUI shows approval
    // state directly. See issue #4103.
    if (!config.isInteractive()) {
      const yoloWarning = getHeadlessYoloSafetyWarning(config);
      if (yoloWarning) writeStderrLine(yoloWarning);
      if (config.isProjectHooksPendingApproval()) {
        writeStderrLine(
          getProjectHooksHeadlessWarning(config.isProjectHooksRejected()),
        );
      }
      const autoStartProjectPrograms = shouldAutoStartProjectPrograms(true);
      // A container TTY merges stderr into stdout.
      const withheldMcpServers =
        isUnattendedSession(config) &&
        (autoStartProjectPrograms || !process.stderr.isTTY)
          ? (config.getMcpGating?.().pending ?? [])
          : [];
      if (withheldMcpServers.length > 0) {
        const reason = autoStartProjectPrograms
          ? 'They, or earlier versions of them, were rejected'
          : 'They are not approved';
        writeStderrLine(
          `Project MCP servers were not started: ${withheldMcpServers.join(', ')}. ${reason} for this folder. Run "qwen mcp approve <name>" to allow one.`,
        );
      }
    }

    // For non-stream-json mode, initialize config here. Stream-json defers
    // `config.initialize()` to inside `Session.ensureConfigInitialized`
    // because the initial control_request may register SDK MCP servers
    // that must be in place before discovery runs (see session.ts).
    // Overlap downstream headless module imports with config.initialize() so
    // nonInteractiveCli and auth validation are ready as soon as MCP settles.
    const validateAuthModPromise = import('./validateNonInterActiveAuth.js');
    validateAuthModPromise.catch(() => {});
    const nonInteractiveModulesPromise =
      inputFormat !== InputFormat.STREAM_JSON
        ? Promise.all([
            import('./nonInteractive/session-start-message.js'),
            import('./nonInteractiveCli.js'),
          ])
        : undefined;
    nonInteractiveModulesPromise?.catch(() => {});
    if (inputFormat !== InputFormat.STREAM_JSON) {
      profileCheckpoint('config_initialize_start');
      await config.initialize();
      for (const warning of config.getWarnings()) {
        if (emittedStartupWarnings.has(warning)) continue;
        emittedStartupWarnings.add(warning);
        writeStderrLine(warning);
      }
      profileCheckpoint('config_initialize_end');

      // Non-interactive paths feed a prompt to the model immediately after
      // init. Under PR-A's progressive MCP availability,
      // `config.initialize()` returns BEFORE MCP servers settle, so
      // without this wait the first sendMessage would see only built-in
      // tools — a silent regression versus the legacy synchronous
      // behavior. Interactive paths skip this (AppContainer's batch-flush
      // subscriber updates the tool list as MCP servers come online).
      await config.waitForMcpReady();
      // Surface MCP server failures on stderr so non-interactive runs
      // (--prompt / piped stdin / scripts) don't silently regress to
      // built-in-tools-only when a server cannot connect. The legacy
      // synchronous MCP path was visibly noisy on failures because
      // per-server errors logged to stderr during the blocking
      // `discoverAllMcpTools` call; PR-A moves discovery to a
      // background promise whose per-server errors are caught inside
      // `discoverAllMcpToolsIncremental` and never reach a TTY. This
      // helper closes that gap without re-introducing blocking.
      // Defensive against tests that pass a stubbed Config without
      // `getFailedMcpServerNames` — the warning is best-effort visibility
      // and never gates startup.
      const failedMcpServers =
        typeof config.getFailedMcpServerNames === 'function'
          ? config.getFailedMcpServerNames()
          : [];
      if (failedMcpServers.length > 0) {
        writeStderrLine(
          `Warning: MCP server(s) failed to start: ${failedMcpServers.join(', ')}. ` +
            `Continuing with built-in tools and any servers that did connect. ` +
            (config.isTrustedFolder?.() === false
              ? `MCP servers start only in a trusted folder.`
              : `Re-run with QWEN_CODE_DEBUG=1 to see per-server reasons.`),
        );
      }
      // Finalize the non-interactive startup profile here so MCP events
      // emitted during initialize() / waitForMcpReady() are captured.
      // Subsequent stdin reads / auth checks / prompt execution are not
      // part of the "first-screen" budget.
      //
      // For stream-json we deliberately do NOT finalize here: the profile
      // is finalized inside Session.ensureConfigInitialized() after MCP
      // settles, so its `config_initialize_*` and MCP events make it into
      // the file. Finalizing here would write an empty profile and the
      // module-level `finalized` guard would suppress every subsequent
      // event.
      finalizeStartupProfile(config.getSessionId());
    }

    // Only read stdin if NOT in stream-json mode
    // In stream-json mode, stdin is used for protocol messages (control requests, etc.)
    // and should be consumed by StreamJsonInputReader instead
    if (inputFormat !== InputFormat.STREAM_JSON && !process.stdin.isTTY) {
      const stdinData = await readStdin();
      if (stdinData) {
        input = `${stdinData}\n\n${input}`;
      }
    }

    const { validateNonInteractiveAuth } = await validateAuthModPromise;
    const nonInteractiveConfig = await validateNonInteractiveAuth(
      settings.merged.security?.auth?.useExternal,
      config,
      settings,
    );

    // An untrusted folder withholds project hooks; a headless run gets one
    // stderr line so the failure is not silent. The Config accessor cannot see
    // them (the settings layer already dropped the workspace scope), so read
    // the raw file like the TUI does.
    const rawWorkspaceHooks = settings.workspace?.settings?.hooks;
    if (
      !nonInteractiveConfig.isInteractive?.() &&
      nonInteractiveConfig.isTrustedFolder?.() === false &&
      !nonInteractiveConfig.getBareMode?.() &&
      !nonInteractiveConfig.isSafeMode?.() &&
      !nonInteractiveConfig.getDisableAllHooks?.() &&
      rawWorkspaceHooks &&
      typeof rawWorkspaceHooks === 'object' &&
      Object.keys(rawWorkspaceHooks).length > 0
    ) {
      writeStderrLine(
        'Project hooks in .qwen/settings.json were not loaded: the folder is not trusted. Run qwen interactively here to trust it.',
      );
    }

    const prompt_id = createNonInteractivePromptId(
      config.getSessionId(),
      config.getResumedSessionData?.()?.conversation.messages,
    );

    if (inputFormat === InputFormat.STREAM_JSON) {
      const trimmedInput = (input ?? '').trim();
      const { runNonInteractiveStreamJson } = await import(
        './nonInteractive/session.js'
      );

      nonInteractiveHousekeeping?.startNonInteractiveOpenAILogHousekeeping(
        nonInteractiveConfig,
        settings,
      );
      try {
        await runNonInteractiveStreamJson(
          nonInteractiveConfig,
          trimmedInput.length > 0 ? trimmedInput : '',
          settings,
        );
      } finally {
        await runExitCleanup();
      }
      // `runNonInteractiveStreamJson` doesn't return an explicit exit
      // code yet, so a cleanup task that mutates `process.exitCode`
      // could clobber a non-zero failure signal. This is currently safe
      // because `--json-schema` is rejected at parse time when combined
      // with `--input-format stream-json` (see the yargs `.check` in
      // resolveCliGenerationConfig), so structured-output failures
      // never reach this branch. If a future stream-json equivalent of
      // structured output is added, plumb the exit code through the
      // function's return value the way `runNonInteractive` below does.
      return exitAfterStdout(Number(process.exitCode ?? 0));
    }

    const sessionStartMessage = nonInteractiveConfig
      .getHookSystem?.()
      ?.takeInitialUserMessage();
    if (!input && !sessionStartMessage) {
      writeStderrLine(
        'No input provided. Pass a prompt with qwen -p "<prompt>" or pipe it into qwen.',
      );
      process.exit(42);
    }

    const [
      { nextPromptId, runWithSessionStartMessage },
      { runNonInteractive },
    ] =
      nonInteractiveModulesPromise !== undefined
        ? await nonInteractiveModulesPromise
        : await Promise.all([
            import('./nonInteractive/session-start-message.js'),
            import('./nonInteractiveCli.js'),
          ]);
    if (input) {
      logUserPrompt(config, {
        'event.name': 'user_prompt',
        'event.timestamp': new Date().toISOString(),
        prompt: input,
        prompt_id: sessionStartMessage ? nextPromptId(prompt_id) : prompt_id,
        auth_type: config.getContentGeneratorConfig()?.authType,
        prompt_length: input.length,
      });
    }

    debugLogger.debug(`Session ID: ${config.getSessionId()}`);

    nonInteractiveHousekeeping?.startNonInteractiveOpenAILogHousekeeping(
      nonInteractiveConfig,
      settings,
    );
    let exitCode: number;
    try {
      exitCode = sessionStartMessage
        ? await runWithSessionStartMessage(
            runNonInteractive,
            nonInteractiveConfig,
            settings,
            sessionStartMessage,
            input ?? '',
            prompt_id,
          )
        : await runNonInteractive(
            nonInteractiveConfig,
            settings,
            input ?? '',
            prompt_id,
          );
    } finally {
      // Call cleanup before process.exit, which causes cleanup to not run.
      await runExitCleanup();
    }
    // Capture the exit code BEFORE cleanup so any cleanup task that mutates
    // process.exitCode can't silently turn an explicit failure into success.
    return exitAfterStdout(exitCode);
  }
}

/**
 * Mints the single promptId a headless `-p` run uses for its one turn.
 *
 * A run that resumes nothing keeps the historical `########0`. A resumed one
 * (`--resume` / `--continue`) reuses the previous session's id, so without a
 * seed every process mints `########0` again and one transcript ends up with
 * several turns under a single promptId — the key #9466's rewind mapping
 * anchors on, and the `prompt_id` persisted on `ui_telemetry` records, which
 * is itself what the next resume reads back to seed from.
 *
 * Seed from the highest turn the transcript claims and continue past it, the
 * same rule `Session.getNextPromptId` applies, so the two headless paths
 * cannot drift.
 */
export function createNonInteractivePromptId(
  sessionId: string,
  resumedRecords?: readonly ChatRecord[],
): string {
  // -1 for a run that resumes nothing, so the shared `+ 1` still yields the
  // historical `########0`. Seeding from the helper's own 0 instead would
  // re-mint a turn the transcript already claims in the case where it returns
  // 0 for a non-empty transcript: highest claimed turn 0, and no record with
  // non-blank user text for its fallback to count.
  const lastTurn = resumedRecords?.length
    ? computeInitialTurnFromHistory(resumedRecords, sessionId)
    : -1;
  return `${sessionId}########${lastTurn + 1}`;
}

/**
 * Watches `.lsp.json` for changes and reconciles running LSP servers
 * (add / remove / restart) without requiring a session restart.
 *
 * Silently no-ops when LSP is disabled or the active client does not
 * support runtime reinitialization.
 *
 * Emits {@link AppEvent.LspStatusChanged} after every successful reload
 * so the UI can reflect the new server state.
 */
export function registerLspHotReload(
  config: Config,
  registerCleanup: (fn: () => void | Promise<void>) => void,
): void {
  const lspClient = config.getLspClient?.() as
    | (ReturnType<Config['getLspClient']> & RuntimeLspClient)
    | undefined;
  const runtimeConfig = config as Config & RuntimeLspConfig;
  const reinitializeLsp = runtimeConfig.reinitializeLsp;
  if (
    config.isLspEnabled?.() !== true ||
    !lspClient?.reinitialize ||
    !reinitializeLsp
  ) {
    return;
  }
  const lspConfigWatcher = new LspConfigWatcher(config.getProjectRoot());
  debugLogger.info(
    `Registering LSP config hot reload watcher for ${config.getProjectRoot()}`,
  );
  lspConfigWatcher.startWatching(async (event) => {
    if (event.changeType === 'invalid') {
      debugLogger.warn(`Invalid LSP config file ${event.path}: ${event.error}`);
      appEvents.emit(AppEvent.LogError, event.error);
      return;
    }
    debugLogger.info(
      `Reloading LSP server settings: changeType=${event.changeType}, path=${event.path}`,
    );
    let errorReported = false;
    try {
      const result = await reinitializeLsp();
      if (result) {
        const failedServers = getRuntimeReloadFailedNames(result.reconcile);
        debugLogger.info(
          `Reloaded LSP server settings: added=${formatRuntimeReloadNames(
            result.reconcile.added,
          )}, removed=${formatRuntimeReloadNames(
            result.reconcile.removed,
          )}, restarted=${formatRuntimeReloadNames(
            result.reconcile.restarted,
          )}, unchanged=${formatRuntimeReloadNames(
            result.reconcile.unchanged,
          )}, failed=${formatRuntimeReloadNames(
            failedServers,
          )}, skipped=${formatRuntimeReloadNames(
            result.skipped.map((server) => server.name),
          )}`,
        );
        if (failedServers.length > 0) {
          appEvents.emit(AppEvent.LspStatusChanged);
          const changedServers = [
            ...result.reconcile.added,
            ...result.reconcile.removed,
            ...result.reconcile.restarted,
          ];
          const message = `LSP reload partially completed: changed=${formatRuntimeReloadNames(
            changedServers,
          )}, failed=${formatRuntimeReloadNames(
            failedServers,
          )}. Run with --debug for details.`;
          appEvents.emit(AppEvent.LogError, message);
          errorReported = true;
          throw new Error(message);
        }
      } else {
        debugLogger.info(
          'Skipped LSP server settings reload because LSP is disabled or no client is available',
        );
      }
      appEvents.emit(AppEvent.LspStatusChanged);
    } catch (error) {
      debugLogger.warn('Failed to reload LSP server settings:', error);
      if (!errorReported) {
        const message =
          error instanceof Error
            ? `Failed to reload LSP server settings: ${error.message}. Some LSP servers may have been partially updated. Run with --debug for details.`
            : 'Failed to reload LSP server settings; some LSP servers may have been partially updated. Run with --debug for details.';
        appEvents.emit(AppEvent.LogError, message);
      }
      throw error;
    }
  });
  registerCleanup(() => lspConfigWatcher.stopWatching());
}

function formatRuntimeReloadNames(names: readonly string[]): string {
  return names.length === 0 ? '<none>' : names.join(',');
}

/**
 * Reads the optional failed bucket defensively because the CLI may typecheck
 * against stale core dist declarations during local development.
 */
function getRuntimeReloadFailedNames(reconcile: {
  failed?: readonly string[];
}): readonly string[] {
  return reconcile.failed ?? [];
}
