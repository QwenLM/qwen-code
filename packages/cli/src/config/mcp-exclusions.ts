/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { matchesAnyServerPattern } from '@qwen-code/qwen-code-core/config/mcp-server-config.js';
import { SettingScope, type LoadedSettings } from './settings.js';

export interface McpExclusionScope {
  patterns: readonly string[];
  /**
   * The enable path removes an exact entry equal to the server name from this
   * scope. Higher-precedence scopes and glob patterns cannot be removed there.
   */
  removable: boolean;
}

type McpExclusionSettings = Pick<LoadedSettings, 'forScope' | 'isTrusted'> & {
  workspaceSettingsActive?: boolean;
};

function excludedPatterns(
  settings: Pick<LoadedSettings, 'forScope'>,
  scope: SettingScope,
): string[] {
  const excluded = settings.forScope(scope).settings.mcp?.excluded;
  return Array.isArray(excluded)
    ? excluded.filter(
        (pattern): pattern is string => typeof pattern === 'string',
      )
    : [];
}

function workspaceExclusionsActive(settings: McpExclusionSettings): boolean {
  return settings.isTrusted && settings.workspaceSettingsActive !== false;
}

export function getMcpExclusionPatterns(
  settings: McpExclusionSettings,
  scope: SettingScope,
): string[] {
  if (scope === SettingScope.Workspace) {
    return workspaceExclusionsActive(settings)
      ? excludedPatterns(settings, scope)
      : [];
  }
  return excludedPatterns(settings, scope);
}

export function buildMcpExclusionScopes(
  settings: McpExclusionSettings,
  runtimeExcludedLists: readonly (readonly string[])[] = [],
): McpExclusionScope[] {
  return [
    {
      patterns: getMcpExclusionPatterns(settings, SettingScope.SystemDefaults),
      removable: false,
    },
    {
      patterns: getMcpExclusionPatterns(settings, SettingScope.System),
      removable: false,
    },
    {
      patterns: getMcpExclusionPatterns(settings, SettingScope.User),
      removable: true,
    },
    ...(workspaceExclusionsActive(settings)
      ? [
          {
            patterns: getMcpExclusionPatterns(settings, SettingScope.Workspace),
            removable: true,
          },
        ]
      : []),
    ...runtimeExcludedLists.map((patterns) => ({ patterns, removable: true })),
  ];
}

export function blockingMcpExclusionPatterns(
  serverName: string,
  scopes: readonly McpExclusionScope[],
): string[] {
  const blocking = new Set<string>();
  for (const { patterns, removable } of scopes) {
    for (const pattern of patterns) {
      if (removable && pattern === serverName) continue;
      if (matchesAnyServerPattern(serverName, [pattern])) {
        blocking.add(pattern);
      }
    }
  }
  return [...blocking];
}

export interface McpEnableBlockers {
  patterns: string[];
  runtimeOnlyPatterns: string[];
}

export function findMcpEnableBlockers(
  serverName: string,
  settings: McpExclusionSettings,
  runtimeExcludedLists: readonly (readonly string[])[] = [],
): McpEnableBlockers {
  const settingsPatterns = new Set(
    buildMcpExclusionScopes(settings).flatMap((scope) => scope.patterns),
  );
  const patterns = blockingMcpExclusionPatterns(
    serverName,
    buildMcpExclusionScopes(settings, runtimeExcludedLists),
  );
  return {
    patterns,
    runtimeOnlyPatterns: patterns.filter(
      (pattern) => !settingsPatterns.has(pattern),
    ),
  };
}

export function mcpEnableBlockMessage(
  serverName: string,
  blockers: McpEnableBlockers,
): string {
  const { patterns, runtimeOnlyPatterns } = blockers;
  const listed = patterns.join(', ');
  if (runtimeOnlyPatterns.length === 0) {
    return `Cannot enable '${serverName}': excluded by pattern(s) ${listed}. Remove the covering pattern first.`;
  }
  if (runtimeOnlyPatterns.length === patterns.length) {
    return `Cannot enable '${serverName}': excluded by launch-flag pattern(s) ${listed}. Restart without the --disable-mcp-server option to clear it.`;
  }
  const settingsPatterns = patterns.filter(
    (pattern) => !runtimeOnlyPatterns.includes(pattern),
  );
  return `Cannot enable '${serverName}': excluded by pattern(s) ${listed}. Remove the settings pattern(s) ${settingsPatterns.join(', ')} and restart without the launch-flag pattern(s) ${runtimeOnlyPatterns.join(', ')}.`;
}
