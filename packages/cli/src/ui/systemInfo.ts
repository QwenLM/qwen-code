/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { formatExecutionSandbox } from './utils/execution-sandbox-display.js';
import process from 'node:process';
import os from 'node:os';
import {
  getGitVersion as getGitVersionFromServe,
  getNpmVersion as getNpmVersionFromServe,
  probeNpmVersion as probeNpmVersionFromServe,
  type NpmVersionProbeResult,
} from '@qwen-code/serve/support/utils/version-probes.js';
import type { CommandContext } from './commands/types.js';
import { getCliVersion } from '../utils/version.js';
import { formatAuxModelSelectorForDisplay } from '../utils/aux-model-selector.js';
import type { LspStatusSnapshot } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { IdeClient } from '@qwen-code/qwen-code-core/ide/ide-client.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { formatMemoryUsage } from '@qwen-code/qwen-code-core/utils/formatters.js';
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

export type { NpmVersionProbeResult };

// Local delegating wrappers (not `export { … } from …`) so that
// `vi.mock('../systemInfo.js')` still auto-mocks these bindings: a re-export
// is not a local definition, so the existing `doctorChecks` mock would stop
// intercepting the version probes.
export async function probeNpmVersion(): Promise<NpmVersionProbeResult> {
  return probeNpmVersionFromServe();
}

export async function getGitVersion(): Promise<string> {
  return getGitVersionFromServe();
}

export async function getNpmVersion(): Promise<string> {
  return getNpmVersionFromServe();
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
    const ideClient = await IdeClient.getInstance({
      sandboxed: Boolean(context.services.config?.getShellExecutionSandbox?.()),
    });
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
