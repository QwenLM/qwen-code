/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core';
import { matchesAnyServerPattern } from '@qwen-code/qwen-code-core/config/mcp-server-config.js';
import { SettingScope, type LoadedSettings } from './settings.js';

const writableScopes = [SettingScope.User, SettingScope.Workspace];

export interface McpExclusion {
  scope: SettingScope | 'command line' | 'runtime';
  pattern: string;
}

function settingsExclusions(settings: LoadedSettings, trusted: boolean) {
  return [
    SettingScope.SystemDefaults,
    SettingScope.User,
    ...(trusted && settings.workspaceSettingsActive !== false
      ? [SettingScope.Workspace]
      : []),
    SettingScope.System,
  ].flatMap((scope) =>
    (settings.forScope(scope).settings.mcp?.excluded ?? []).map((pattern) => ({
      scope,
      pattern,
    })),
  );
}

export function planMcpServerEnable(
  settings: LoadedSettings,
  serverName: string,
  scopes = writableScopes,
  trusted = settings.isTrusted,
) {
  const exclusions = settingsExclusions(settings, trusted);
  const isExact = (pattern: string) =>
    pattern === serverName && !/[?*]/.test(pattern);
  const matching = exclusions.filter(({ pattern }) =>
    matchesAnyServerPattern(serverName, [pattern]),
  );
  // A finite inventory cannot preserve a glob's coverage of future servers.
  // Other writable scopes may retain exact entries while scoped REST calls
  // clear them in sequence; operator policy and globs always block.
  const blocking = matching.filter(
    ({ scope, pattern }) =>
      !writableScopes.includes(scope) || !isExact(pattern),
  );
  const updates = scopes.flatMap((scope) => {
    if (
      scope === SettingScope.Workspace &&
      (!trusted || settings.workspaceSettingsActive === false)
    ) {
      return [];
    }
    const before = settings.forScope(scope).settings.mcp?.excluded ?? [];
    const value = before.filter((pattern) => !isExact(pattern));
    return value.length === before.length ? [] : [{ scope, value }];
  });
  const remaining = exclusions.filter(
    ({ scope, pattern }) => !scopes.includes(scope) || !isExact(pattern),
  );
  return { exclusions, blocking, updates, remaining };
}

export class McpEnableBlockedError extends Error {
  constructor(serverName: string, exclusions: McpExclusion[]) {
    const guidance = exclusions.some(({ scope }) => scope === 'command line')
      ? 'Restart without the matching --disable-mcp-server flag.'
      : 'Update the exclusion policy explicitly first.';
    super(
      `Cannot enable '${serverName}': excluded by ${exclusions
        .map(({ scope, pattern }) => `${scope} (${pattern})`)
        .join(', ')}. ${guidance}`,
    );
  }
}

/** Apply only writes owned by this action to each Config's own settings sources. */
export function enableMcpServer(
  settings: LoadedSettings,
  serverName: string,
  targets: Array<{ config: Config; settings: LoadedSettings }>,
  extensionOwner?: string,
): boolean {
  const plan = planMcpServerEnable(settings, serverName);
  const usesSettings = (config: Config) =>
    !config.getBareMode?.() && !config.isSafeMode?.();
  const ownsWorkspace = (target: LoadedSettings) =>
    target.forScope(SettingScope.Workspace).path ===
    settings.forScope(SettingScope.Workspace).path;
  const applySettings = targets.some(
    (target) => ownsWorkspace(target.settings) && usesSettings(target.config),
  );
  const blocking: McpExclusion[] = [];
  const runtimePlans = targets.map(({ config, settings: ownSettings }) => {
    const selectedWorkspace = ownsWorkspace(ownSettings);
    const sharedScopes = applySettings
      ? plan.updates
          .filter(
            ({ scope }) =>
              ownSettings.forScope(scope).path ===
              settings.forScope(scope).path,
          )
          .map(({ scope }) => scope)
      : [];
    const ownPlan = planMcpServerEnable(ownSettings, serverName, sharedScopes);
    const sources = usesSettings(config) ? ownPlan.exclusions : [];
    if (selectedWorkspace && usesSettings(config)) {
      blocking.push(...ownPlan.blocking);
    }
    const sourcePatterns = new Set(sources.map(({ pattern }) => pattern));
    const before = config.getExcludedMcpServers() ?? [];
    const extra = before.filter((pattern) => !sourcePatterns.has(pattern));
    const flags = config.getCliExcludedMcpServerNames?.() ?? [];
    if (selectedWorkspace) {
      for (const [scope, patterns] of [
        ['runtime', extra],
        ['command line', flags],
      ] as const) {
        blocking.push(
          ...patterns
            .filter((pattern) => matchesAnyServerPattern(serverName, [pattern]))
            .map((pattern) => ({ scope, pattern })),
        );
      }
    }
    const value = [
      ...new Set([
        ...(usesSettings(config)
          ? ownPlan.remaining.map(({ pattern }) => pattern)
          : []),
        ...extra,
        ...flags,
      ]),
    ];
    return { config, before, value, selectedWorkspace };
  });
  if (blocking.length) throw new McpEnableBlockedError(serverName, blocking);

  let changed = false;
  if (applySettings) {
    for (const { scope, value } of plan.updates) {
      settings.setValue(scope, 'mcp.excluded', value, undefined, {
        throwOnWriteFailure: true,
      });
      changed = true;
    }
  }
  for (const { config, before, value, selectedWorkspace } of runtimePlans) {
    if (
      before.length !== value.length ||
      before.some((pattern, index) => pattern !== value[index])
    ) {
      config.setExcludedMcpServers(value);
      changed = true;
    }
    if (!selectedWorkspace) continue;
    const extensionName =
      extensionOwner ?? config.getMcpServers?.()?.[serverName]?.extensionName;
    const manager = config.getExtensionManager?.();
    if (extensionName && manager) {
      manager.setMcpServerDisabled(extensionName, serverName, false);
      changed = true;
    }
    if (config.isMcpServerDisabled?.(serverName)) {
      throw new Error(`Cannot enable '${serverName}': it is still disabled.`);
    }
  }
  return changed;
}
