/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// eslint-disable-next-line check-file/filename-naming-convention -- Keep the acpAgent entry point prefix.
import { RequestError } from '@agentclientprotocol/sdk';
import type { Config, McpClientManager } from '@qwen-code/qwen-code-core';
import {
  findBlockingMcpExcludedPatterns,
  WILDCARD_EXEMPT_FIRST_PARTY_MCP_SERVERS,
} from '@qwen-code/qwen-code-core/config/mcp-server-config.js';
import type { RemoveRuntimeMcpServerResult } from '@qwen-code/qwen-code-core/tools/mcp-client-manager.js';
import type { DebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { type LoadedSettings, SettingScope } from '../config/settings.js';
import type { Session } from './session/Session.js';

export function collectNonFirstPartyWildcardExemptServers(
  config: Config,
  workspaceConfig: Config,
  discoveryConfig: Config | undefined,
  sessions: readonly Session[],
): string[] {
  const configs = [
    ...new Set([
      config,
      workspaceConfig,
      ...(discoveryConfig ? [discoveryConfig] : []),
      ...sessions.map((session) => session.getConfig()),
    ]),
  ];
  return [...WILDCARD_EXEMPT_FIRST_PARTY_MCP_SERVERS].filter((name) =>
    configs.some((candidate) =>
      candidate.hasNonFirstPartyMcpServerConfig(name),
    ),
  );
}

export function assertMcpServerNotExcludedByPattern(
  serverName: string,
  settings: LoadedSettings,
  config: Config,
  liveConfigs: readonly Config[],
): void {
  const configsToCheck = [...new Set([config, ...liveConfigs])].map(
    (candidate) => ({
      config: candidate,
      hasNonFirstPartyDefinition:
        candidate.hasNonFirstPartyMcpServerConfig(serverName),
    }),
  );
  const blocking = new Set<string>();
  const scopes: string[] = [];
  const hasNonFirstPartyDefinition = configsToCheck.some(
    (candidate) => candidate.hasNonFirstPartyDefinition,
  );
  if (!(config.isSafeMode?.() || config.getBareMode?.())) {
    const effectiveExcluded = configsToCheck.some(
      (candidate) =>
        typeof candidate.config.getExcludedMcpServers === 'function',
    )
      ? new Set(
          configsToCheck.flatMap(
            (candidate) => candidate.config.getExcludedMcpServers?.() ?? [],
          ),
        )
      : undefined;
    for (const scope of [
      SettingScope.SystemDefaults,
      SettingScope.System,
      SettingScope.User,
      SettingScope.Workspace,
    ]) {
      let excluded = settings.forScope(scope).settings.mcp?.excluded ?? [];
      if (effectiveExcluded) {
        excluded = excluded.filter((pattern) => effectiveExcluded.has(pattern));
      }
      const patterns = findBlockingMcpExcludedPatterns(
        serverName,
        scope === SettingScope.User || scope === SettingScope.Workspace
          ? excluded.filter((pattern) => pattern !== serverName)
          : excluded,
        { hasNonFirstPartyDefinition },
      );
      if (patterns.length > 0) scopes.push(scope);
      for (const pattern of patterns) blocking.add(pattern);
    }
  }
  const runtimePatterns = configsToCheck.flatMap((candidate) =>
    findBlockingMcpExcludedPatterns(
      serverName,
      (candidate.config.getExcludedMcpServers?.() ?? []).filter(
        (pattern) => pattern !== serverName,
      ),
      {
        hasNonFirstPartyDefinition: candidate.hasNonFirstPartyDefinition,
      },
    ).filter((pattern) => !blocking.has(pattern)),
  );
  if (runtimePatterns.length > 0) scopes.push('Runtime');
  for (const pattern of runtimePatterns) blocking.add(pattern);
  const patterns = [...blocking];
  if (patterns.length > 0) {
    throw new RequestError(
      -32009,
      `MCP server is excluded by pattern: ${patterns.join(', ')}${scopes.length > 0 ? ` (scope: ${scopes.join(', ')})` : ''}`,
      {
        errorKind: 'mcp_excluded_by_pattern',
        patterns,
        ...(scopes.length > 0 ? { scopes } : {}),
        serverName,
      },
    );
  }
}

export interface RuntimeMcpRequest {
  name: string;
  runtimeClientId: string;
}

export function getRuntimeMcpManager(config: Config): McpClientManager {
  const manager = config.getToolRegistry()?.getMcpClientManager();
  if (!manager) {
    throw RequestError.internalError(
      undefined,
      'McpClientManager unavailable on this Config',
    );
  }
  return manager;
}

const SHADOWED_SETTINGS_RESTORE_WAIT_MS = 5_000;

interface ShadowedSettingsRestoreTarget {
  manager: McpClientManager;
  config: Config;
  label: string;
}

async function restoreShadowedSettingsMcpServers(
  name: string,
  targets: readonly ShadowedSettingsRestoreTarget[],
  debugLogger: DebugLogger,
): Promise<void> {
  if (targets.length === 0) return;
  const unsettled = new Set(targets);
  const restoreAll = Promise.all(
    targets.map(async (target) => {
      const { manager, config, label } = target;
      try {
        if (Object.hasOwn(config.getRuntimeMcpServers?.() ?? {}, name)) return;
        await manager.discoverMcpToolsForServer?.(name, config);
        const llmClient = config.getLlmClient?.();
        if (llmClient?.isInitialized?.()) {
          await llmClient.setTools?.();
        }
      } catch (error) {
        debugLogger.warn(
          `Failed to restore settings MCP server '${name}' in ${label}: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        unsettled.delete(target);
      }
    }),
  );
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, SHADOWED_SETTINGS_RESTORE_WAIT_MS);
    timer.unref?.();
  });
  try {
    await Promise.race([restoreAll, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
  if (timedOut && unsettled.size > 0) {
    const unsettledLabels = [...unsettled].map(({ label }) => label);
    debugLogger.warn(
      `Settings MCP server '${name}' restore still running after ${SHADOWED_SETTINGS_RESTORE_WAIT_MS}ms in ${unsettledLabels.join(', ')}`,
    );
  }
}

function wasShadowingSettings(result: RemoveRuntimeMcpServerResult): boolean {
  return 'removed' in result && result.removed && result.wasShadowingSettings;
}

export async function removeWorkspaceRuntimeMcpServer(
  config: Config,
  request: RuntimeMcpRequest,
  getActiveSessions: () => Session[],
  debugLogger: DebugLogger,
): Promise<Record<string, unknown>> {
  const manager = getRuntimeMcpManager(config);
  const result = await manager.removeRuntimeMcpServer(
    request.name,
    request.runtimeClientId,
  );
  const restoreTargets: ShadowedSettingsRestoreTarget[] = [];
  if (wasShadowingSettings(result)) {
    restoreTargets.push({
      manager,
      config,
      label: 'workspace',
    });
  }
  // Mirror of the add fan-out (#5626): the runtime server was also
  // registered on each active session's manager, so deregistering it
  // must tear it down there too — otherwise an active session keeps a
  // stale client-hosted server (and its WS-bound SDK transport) alive
  // after the extension is gone. Best-effort + additive: per-session
  // failures are logged, never failing the deregistration; no active
  // sessions ⇒ no-op.
  await Promise.all(
    getActiveSessions().map(async (session) => {
      const sessionConfig = session.getConfig();
      const sessionManager = sessionConfig
        .getToolRegistry()
        ?.getMcpClientManager();
      if (!sessionManager) return;
      try {
        const sessionResult = await sessionManager.removeRuntimeMcpServer(
          request.name,
          request.runtimeClientId,
        );
        if (wasShadowingSettings(sessionResult)) {
          restoreTargets.push({
            manager: sessionManager,
            config: sessionConfig,
            label: `session ${sessionConfig.getSessionId()}`,
          });
        }
      } catch (sessionErr) {
        debugLogger.warn(
          `workspaceMcpRuntimeRemove: failed to remove runtime MCP server ` +
            `'${request.name}' from active session ${sessionConfig.getSessionId()}: ` +
            `${
              sessionErr instanceof Error
                ? sessionErr.message
                : String(sessionErr)
            }`,
        );
      }
    }),
  );
  await restoreShadowedSettingsMcpServers(
    request.name,
    restoreTargets,
    debugLogger,
  );
  return result as unknown as Record<string, unknown>;
}

export async function removeSessionRuntimeMcpServer(
  sessionConfig: Config,
  sessionId: string,
  request: RuntimeMcpRequest,
  firstParty: boolean,
  debugLogger: DebugLogger,
): Promise<Record<string, unknown>> {
  const manager = getRuntimeMcpManager(sessionConfig);
  const result = await manager.removeRuntimeMcpServer(
    request.name,
    request.runtimeClientId,
    { firstParty },
  );
  if (wasShadowingSettings(result)) {
    await restoreShadowedSettingsMcpServers(
      request.name,
      [{ manager, config: sessionConfig, label: `session ${sessionId}` }],
      debugLogger,
    );
  }
  return result as unknown as Record<string, unknown>;
}
