/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  STATUS_SCHEMA_VERSION,
  type ServeWorkspaceToolStatus,
  type ServeWorkspaceToolsStatus,
} from '@qwen-code/acp-protocol/child/families/context-status.js';
import {
  DiscoveredMCPTool,
  getToolAliases,
  type AnyDeclarativeTool,
  type ToolRegistry,
} from '@qwen-code/core';
import { asWireRecord } from '../child-protocol.js';

export type { ServeWorkspaceToolStatus, ServeWorkspaceToolsStatus };

export interface WorkspaceToolsHost {
  resolve(params: Record<string, unknown>): {
    readonly workspaceCwd: string;
    readonly toolRegistry?: Pick<ToolRegistry, 'getAllKnownTools'> &
      Partial<Pick<ToolRegistry, 'getAllTools'>>;
    readonly excludeTools?: ReadonlySet<string>;
  };
}

function expandExcludedToolNames(
  excludeTools?: ReadonlySet<string>,
): ReadonlySet<string> | undefined {
  if (!excludeTools || excludeTools.size === 0) return excludeTools;
  const expanded = new Set<string>();
  for (const name of excludeTools) {
    expanded.add(name);
    for (const alias of getToolAliases(name)) {
      expanded.add(alias);
    }
  }
  return expanded;
}

export function projectWorkspaceToolsStatus(
  workspaceCwd: string,
  tools: ReadonlyArray<
    Pick<AnyDeclarativeTool, 'name' | 'displayName' | 'description'> & {
      readonly configurationName?: string;
    }
  >,
  excludeTools?: ReadonlySet<string>,
  activeToolNames?: ReadonlySet<string>,
): ServeWorkspaceToolsStatus {
  const expandedExcludes = expandExcludedToolNames(excludeTools);
  const projected: ServeWorkspaceToolStatus[] = tools
    .filter(
      (tool) => !(tool instanceof DiscoveredMCPTool) && !('serverName' in tool),
    )
    .map((tool) => {
      const excluded =
        expandedExcludes !== undefined &&
        (expandedExcludes.has(tool.name) ||
          (tool.configurationName !== undefined &&
            expandedExcludes.has(tool.configurationName)));
      const enabled = activeToolNames
        ? activeToolNames.has(tool.name) && !excluded
        : !excluded;
      return {
        name: tool.name,
        ...(tool.displayName ? { displayName: tool.displayName } : {}),
        ...(tool.description ? { description: tool.description } : {}),
        enabled,
      };
    })
    .sort((left, right) => left.name.localeCompare(right.name));

  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: true,
    acpChannelLive: true,
    tools: projected,
  };
}

export function handleWorkspaceToolsStatus(
  rawParams: { cwd?: string },
  host: WorkspaceToolsHost,
): ServeWorkspaceToolsStatus {
  const { workspaceCwd, toolRegistry, excludeTools } = host.resolve(
    asWireRecord(rawParams),
  );
  if (!toolRegistry) {
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd,
      initialized: true,
      acpChannelLive: true,
      tools: [],
    };
  }
  try {
    const activeToolNames = toolRegistry.getAllTools
      ? new Set(toolRegistry.getAllTools().map((tool) => tool.name))
      : undefined;
    return projectWorkspaceToolsStatus(
      workspaceCwd,
      toolRegistry.getAllKnownTools(),
      excludeTools,
      activeToolNames,
    );
  } catch (error) {
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd,
      initialized: true,
      acpChannelLive: true,
      tools: [],
      errors: [
        {
          kind: 'tools',
          status: 'error',
          errorKind: 'protocol_error',
          error: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
}
