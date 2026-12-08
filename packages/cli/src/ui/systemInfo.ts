/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { formatExecutionSandbox } from './utils/execution-sandbox-display.js';
import process from 'node:process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { CommandContext } from './commands/types.js';
import { getCliVersion } from '../utils/version.js';
import { WINDOWS_NPM_CLI_SEGMENTS } from '../utils/installationInfo.js';
import { formatAuxModelSelectorForDisplay } from '../utils/aux-model-selector.js';
import {
  IdeClient,
  AuthType,
  createDebugLogger,
  formatMemoryUsage,
  type LspStatusSnapshot,
} from '@qwen-code/qwen-code-core';
import type { AgentLoopSurface } from '@qwen-code/qwen-code-core/config/agent-loop-rollout.js';
import { GIT_COMMIT_INFO } from '../generated/git-commit.js';
import { getTuiRendererOfRecord } from './tui-renderer-of-record.js';

const debugLogger = createDebugLogger('STATUS');

/**
 * The subset of {@link CommandContext} these helpers actually read: only
 * `services.config` and `services.settings`. Narrowing the parameter to this
 * shape lets call sites that don't have a full `CommandContext` (e.g. the
 * Settings dialog, which holds `config` + `settings` as props) pass a plain
 * object without an unsafe cast. A full `CommandContext` is still assignable.
 */
type SystemInfoContext = {
  services: Partial<Pick<CommandContext['services'], 'config' | 'settings'>>;
  /**
   * Present for command invocations; absent for the Settings dialog, which
   * has no execution mode and therefore omits the agent-loop line rather
   * than guessing a surface.
   */
  executionMode?: CommandContext['executionMode'];
};

/**
 * System information interface containing all system-related details
 * that can be collected for debugging and reporting purposes.
 */
export interface SystemInfo {
  cliVersion: string;
  osPlatform: string;
  osArch: string;
  osRelease: string;
  nodeVersion: string;
  npmVersion: string;
  sandboxEnv: string;
  modelVersion: string;
  selectedAuthType: string;
  ideClient: string;
  sessionId: string;
  proxy?: string;
}

/**
 * Additional system information for bug reports
 */
export interface ExtendedSystemInfo extends SystemInfo {
  memoryUsage: string;
  baseUrl?: string;
  apiKeyEnvKey?: string;
  gitCommit?: string;
  proxy?: string;
  fastModel?: string;
  lspStatus?: string;
  /** The current surface and the loop path it resolves to, e.g. `ink: legacy`. */
  agentLoop?: string;
}

// `execFile` (not the shell-spawning `exec`) so a hostile binary on PATH
// can't inject shell metacharacters. The timeout protects the daemon's
// event loop from a hung `git` / `npm` (NFS stall, Gatekeeper prompt,
// broken install) — `execSync` would have blocked indefinitely.
const VERSION_PROBE_TIMEOUT_MS = 5_000;

/** Outcome of a version probe; `errorCode` is set when the failure carried one. */
interface ProbeResult {
  version: string;
  errorCode?: string;
}

/**
 * Classifies an `execFile` failure. String `err.code` values (`ENOENT`,
 * `EINVAL`, ...) pass through. A timeout surfaces as `code: null` with
 * `killed: true`, mapped to `ETIMEDOUT`; a non-zero exit carries a numeric
 * `code`, mapped to `EEXIT`.
 */
function getErrnoCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) {
    return undefined;
  }
  const { code, killed } = err as { code?: unknown; killed?: unknown };
  if (typeof code === 'string') {
    return code;
  }
  if (killed === true) {
    return 'ETIMEDOUT';
  }
  return typeof code === 'number' ? 'EEXIT' : undefined;
}

/**
 * Run a tiny `<binary> <args>` probe (default `--version`) with a hard
 * timeout. Resolves `{ version }` with stdout trimmed, or
 * `{ version: 'unknown', errorCode }` on any failure (including timeout and
 * synchronous throws), with `errorCode` present when the failure carried one.
 * Helper kept inline (rather than `const probeVersion = promisify(execFile)`)
 * so a `vi.mock('node:child_process', { execFile: vi.fn() })` test can
 * override each call individually — the promisified value would otherwise
 * capture the original `execFile` reference at module load.
 */
function probeVersion(
  binary: string,
  args: readonly string[] = ['--version'],
  timeoutMs: number = VERSION_PROBE_TIMEOUT_MS,
): Promise<ProbeResult> {
  return new Promise<ProbeResult>((resolve) => {
    try {
      execFile(
        binary,
        args,
        { timeout: timeoutMs, encoding: 'utf-8' },
        (err, stdout) => {
          if (err) {
            const errorCode = getErrnoCode(err);
            debugLogger.debug(
              `Version probe failed for ${binary} ${args.join(' ')}: ${errorCode ?? err.message}`,
            );
            resolve({ version: 'unknown', errorCode });
            return;
          }
          const trimmed = typeof stdout === 'string' ? stdout.trim() : '';
          resolve({ version: trimmed || 'unknown' });
        },
      );
    } catch (err) {
      const errorCode = getErrnoCode(err);
      debugLogger.debug(
        `Version probe threw synchronously for ${binary} ${args.join(' ')}: ${errorCode ?? (err instanceof Error ? err.message : String(err))}`,
      );
      resolve({ version: 'unknown', errorCode });
    }
  });
}

/**
 * On Windows, standard Node.js distributions ship `npm.cmd` / `npm.ps1`
 * instead of `npm.exe`, so shell-less `execFile('npm', ...)` fails with
 * `ENOENT` (libuv only appends `.exe`), while `execFile('npm.cmd', ...)`
 * throws `EINVAL` since CVE-2024-27980 and `shell: true` triggers `DEP0190`.
 * Resolve `npm-cli.js` directly so we can probe it with `process.execPath`
 * without invoking a shell.
 *
 * Resolution order:
 * 1. `npm_execpath` (non-heuristic: names the exact npm that launched us,
 *    guarded to `npm-cli.js` and distinct from our own entrypoint).
 * 2. All case-variants of `PATH` (intentionally ahead of the `execPath`
 *    sibling so `/doctor` reports the npm a user's shell resolves).
 * 3. Sibling of `process.execPath` using shared `WINDOWS_NPM_CLI_SEGMENTS`.
 */
function resolveWindowsNpmCliPath(): string | null {
  const npmExecPath = process.env['npm_execpath'];
  const currentEntrypoint = process.argv[1]
    ? path.resolve(process.argv[1])
    : null;
  if (
    npmExecPath &&
    /(?:^|[/\\])npm-cli\.js$/i.test(npmExecPath) &&
    path.resolve(npmExecPath) !== currentEntrypoint &&
    fs.existsSync(npmExecPath)
  ) {
    debugLogger.debug(
      `Resolved Windows npm-cli.js from npm_execpath: ${npmExecPath}`,
    );
    return npmExecPath;
  }

  for (const [key, pathEntry] of Object.entries(process.env)) {
    if (key.toLowerCase() !== 'path' || !pathEntry) {
      continue;
    }
    for (const rawDir of pathEntry.split(';')) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
      if (!dir) {
        continue;
      }
      if (fs.existsSync(path.join(dir, 'npm.cmd'))) {
        const candidate = path.join(dir, ...WINDOWS_NPM_CLI_SEGMENTS);
        if (fs.existsSync(candidate)) {
          debugLogger.debug(
            `Resolved Windows npm-cli.js from ${key}: ${candidate}`,
          );
          return candidate;
        }
      }
    }
  }

  const execSibling = path.join(
    path.dirname(process.execPath),
    ...WINDOWS_NPM_CLI_SEGMENTS,
  );
  if (fs.existsSync(execSibling)) {
    debugLogger.debug(
      `Resolved Windows npm-cli.js alongside process.execPath: ${execSibling}`,
    );
    return execSibling;
  }

  debugLogger.debug('Resolved Windows npm-cli.js: <not found>');
  return null;
}

export interface NpmVersionProbeResult {
  version: string;
  errorCode?: string;
  resolutionFailed?: boolean;
}

/**
 * Probes the NPM version and returns structured failure diagnostics so callers
 * like `/doctor` can distinguish not-found (`ENOENT`), timeout (`ETIMEDOUT`),
 * Windows `npm-cli.js` resolution failure, and other probe errors.
 */
export async function probeNpmVersion(): Promise<NpmVersionProbeResult> {
  const startedAt = Date.now();
  const direct = await probeVersion('npm');
  if (
    direct.version !== 'unknown' ||
    process.platform !== 'win32' ||
    (direct.errorCode !== 'ENOENT' && direct.errorCode !== 'EINVAL')
  ) {
    return direct;
  }
  const remainingTimeoutMs =
    VERSION_PROBE_TIMEOUT_MS - (Date.now() - startedAt);
  if (remainingTimeoutMs <= 0) {
    return { version: 'unknown', errorCode: 'ETIMEDOUT' };
  }
  const npmCliPath = resolveWindowsNpmCliPath();
  if (!npmCliPath) {
    return {
      version: 'unknown',
      errorCode: direct.errorCode,
      resolutionFailed: true,
    };
  }
  return probeVersion(
    process.execPath,
    [npmCliPath, '--version'],
    remainingTimeoutMs,
  );
}

/**
 * Gets the NPM version, handling cases where npm might not be available.
 * Returns 'unknown' if npm command fails, is not found, or exceeds the
 * version-probe timeout.
 */
export async function getNpmVersion(): Promise<string> {
  return (await probeNpmVersion()).version;
}

/**
 * Gets the Git version, handling cases where git might not be available.
 * Returns 'unknown' if git command fails, is not found, or exceeds the
 * version-probe timeout.
 */
export async function getGitVersion(): Promise<string> {
  return (await probeVersion('git')).version;
}

/**
 * Gets the IDE client name if IDE mode is enabled.
 * Returns empty string if IDE mode is disabled or IDE client is not detected.
 */
export async function getIdeClientName(
  context: SystemInfoContext,
): Promise<string> {
  if (!context.services.config?.getIdeMode()) {
    return '';
  }
  try {
    const ideClient = await IdeClient.getInstance();
    return ideClient?.getDetectedIdeDisplayName() ?? '';
  } catch {
    return '';
  }
}

/**
 * Gets the sandbox environment information.
 * Handles different sandbox types including sandbox-exec and custom sandbox environments.
 * For bug reports, removes 'qwen-' or 'qwen-code-' prefixes from sandbox names.
 *
 * @param stripPrefix - Whether to strip 'qwen-' prefix (used for bug reports)
 */
export function getSandboxEnv(stripPrefix = false): string {
  const sandbox = process.env['SANDBOX'];

  if (!sandbox || sandbox === 'sandbox-exec') {
    if (sandbox === 'sandbox-exec') {
      const profile = process.env['SEATBELT_PROFILE'] || 'unknown';
      return `sandbox-exec (${profile})`;
    }
    return 'no sandbox';
  }

  // For bug reports, remove qwen- prefix
  if (stripPrefix) {
    return sandbox.replace(/^qwen-(?:code-)?/, '');
  }

  return sandbox;
}

/**
 * Collects comprehensive system information for debugging and reporting.
 * This function gathers all system-related details including OS, versions,
 * sandbox environment, authentication, and session information.
 *
 * @param context - Command context containing config and settings
 * @returns Promise resolving to SystemInfo object with all collected information
 */
export async function getSystemInfo(
  context: SystemInfoContext,
): Promise<SystemInfo> {
  const osPlatform = process.platform;
  const osArch = process.arch;
  const osRelease = os.release();
  const nodeVersion = process.version;
  const executionSandbox = formatExecutionSandbox(context.services.config);
  const npmVersion = executionSandbox
    ? 'not probed (tool execution sandbox active)'
    : await getNpmVersion();
  const sandboxEnv = executionSandbox ?? getSandboxEnv();
  const modelVersion = context.services.config?.getModel() || 'Unknown';
  const cliVersion = await getCliVersion();
  const selectedAuthType = context.services.config?.getAuthType() || '';
  const ideClient = await getIdeClientName(context);
  const sessionId = context.services.config?.getSessionId() || 'unknown';
  const proxy = context.services.config?.getProxy();

  return {
    cliVersion,
    osPlatform,
    osArch,
    osRelease,
    nodeVersion,
    npmVersion,
    sandboxEnv,
    modelVersion,
    selectedAuthType,
    ideClient,
    sessionId,
    proxy,
  };
}

/**
 * Collects extended system information for bug reports.
 * Includes all standard system info plus memory usage and optional base URL.
 *
 * @param context - Command context containing config and settings
 * @returns Promise resolving to ExtendedSystemInfo object
 */
export async function getExtendedSystemInfo(
  context: SystemInfoContext,
): Promise<ExtendedSystemInfo> {
  const baseInfo = await getSystemInfo(context);
  const memoryUsage = formatMemoryUsage(process.memoryUsage().rss);

  // For bug reports, use sandbox name without prefix
  const sandboxEnv =
    formatExecutionSandbox(context.services.config) ?? getSandboxEnv(true);

  // Get base URL and apiKeyEnvKey if using OpenAI or Anthropic auth
  const contentGeneratorConfig =
    baseInfo.selectedAuthType === AuthType.USE_OPENAI ||
    baseInfo.selectedAuthType === AuthType.USE_OPENAI_RESPONSES ||
    baseInfo.selectedAuthType === AuthType.USE_ANTHROPIC
      ? context.services.config?.getContentGeneratorConfig()
      : undefined;
  const baseUrl = contentGeneratorConfig?.baseUrl;
  const apiKeyEnvKey = contentGeneratorConfig?.apiKeyEnvKey;

  // Get git commit info
  const gitCommit =
    GIT_COMMIT_INFO && !['N/A'].includes(GIT_COMMIT_INFO)
      ? GIT_COMMIT_INFO
      : undefined;

  // Get fast model from settings. The persisted selector can carry a
  // userinfo-bearing baseUrl suffix — bug reports must not embed it.
  const fastModelSetting =
    context.services.settings?.merged?.fastModel || undefined;
  const fastModel = fastModelSetting
    ? formatAuxModelSelectorForDisplay(fastModelSetting)
    : undefined;
  const lspStatus = getLspStatus(context);
  const agentLoop = getAgentLoopInfo(context);

  return {
    ...baseInfo,
    sandboxEnv,
    memoryUsage,
    baseUrl,
    apiKeyEnvKey,
    gitCommit,
    fastModel,
    lspStatus,
    agentLoop,
  };
}

/**
 * The current surface and the loop path it resolves to, for /about and /bug.
 * The surface comes from the execution mode; the interactive surface is the
 * renderer that actually mounted (recorded by the entry after a successful
 * boot, so an OpenTUI-to-ink fallback is reported as ink). Returns undefined
 * when there is no execution mode (Settings dialog) or no config, so the line
 * is omitted rather than guessed. Read-only: never throws.
 */
function getAgentLoopInfo(context: SystemInfoContext): string | undefined {
  const config = context.services.config;
  if (!config) return undefined;

  let surface: AgentLoopSurface;
  switch (context.executionMode) {
    case 'non_interactive':
      surface = 'headless';
      break;
    case 'acp':
      surface = 'acp';
      break;
    case 'interactive': {
      // Report the renderer that actually mounted: a requested OpenTUI can
      // fail to boot and fall back to ink without the environment changing,
      // and re-deriving the gate would then name the wrong renderer and loop.
      // When nothing has been recorded, omit the line rather than re-deriving
      // the gate (the entry records the renderer on both the OpenTUI success
      // path and the ink fallback, so a serving session always has a record).
      const mounted = getTuiRendererOfRecord();
      if (!mounted) return undefined;
      surface = mounted;
      break;
    }
    default:
      return undefined;
  }

  const path = config.getAgentLoopPath?.(surface);
  return path === undefined ? undefined : `${surface}: ${path}`;
}

function getLspStatus(context: SystemInfoContext): string | undefined {
  try {
    const snapshot = context.services.config?.getLspStatusSnapshot?.();
    if (!snapshot) {
      return undefined;
    }

    if (context.services.config?.getDebugMode?.()) {
      debugLogger.debug('LSP status snapshot for /status:', snapshot);
    }

    return formatLspStatusSnapshot(snapshot);
  } catch (error) {
    if (context.services.config?.getDebugMode?.()) {
      debugLogger.debug(
        'Unable to read LSP status snapshot for /status:',
        error,
      );
    }
    return undefined;
  }
}

function formatLspStatusSnapshot(snapshot: LspStatusSnapshot): string {
  if (!snapshot.enabled) {
    return 'disabled';
  }

  if (snapshot.initializationError) {
    return `enabled, initialization failed: ${snapshot.initializationError}`;
  }

  if (snapshot.statusUnavailable) {
    return 'enabled, status unavailable';
  }

  if (snapshot.configuredServers === 0) {
    return 'enabled, no servers configured';
  }

  const details = [
    snapshot.failedServers > 0 ? `${snapshot.failedServers} failed` : '',
    snapshot.inProgressServers > 0
      ? `${snapshot.inProgressServers} starting`
      : '',
    snapshot.notStartedServers > 0
      ? `${snapshot.notStartedServers} not started`
      : '',
  ].filter(Boolean);

  const detailText = details.length > 0 ? ` (${details.join(', ')})` : '';
  return `enabled, ${snapshot.readyServers}/${snapshot.configuredServers} ready${detailText}`;
}
