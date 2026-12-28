/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ACPToolCall, Message } from '../../adapters/types';
import type { ManagedToolResult } from './managed-tool-result-types';

export interface ManagedToolResultCatalogEntry {
  readonly id: string;
  readonly result: ManagedToolResult;
  readonly toolName: string;
  readonly toolTitle?: string;
  readonly hasStdoutArtifact: boolean;
}

interface IndexedCatalogEntry extends ManagedToolResultCatalogEntry {
  readonly projectionRevision: number;
}

export function projectManagedToolResultCatalog(
  messages: readonly Message[] | undefined,
  sessionId: string,
): ManagedToolResultCatalogEntry[] {
  if (!messages?.length || !sessionId) return [];
  const entries = new Map<string, IndexedCatalogEntry>();
  const visited = new Set<ACPToolCall>();
  const visit = (tool: ACPToolCall) => {
    if (visited.has(tool)) return;
    visited.add(tool);
    const result = tool.toolResult;
    if (result && result.session_id === sessionId && result.item_id) {
      const previous = entries.get(result.item_id);
      if (
        !previous ||
        result.projection_revision >= previous.projectionRevision
      ) {
        entries.set(result.item_id, {
          id: result.item_id,
          result,
          toolName: tool.toolName,
          toolTitle: tool.title?.trim() || undefined,
          hasStdoutArtifact: result.artifacts.some(
            (artifact) => artifact.stream_role === 'stdout',
          ),
          projectionRevision: result.projection_revision,
        });
      }
    }
    for (const child of tool.subTools ?? []) visit(child);
  };
  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    for (const tool of message.tools) visit(tool);
  }
  return [...entries.values()].map((entry) => ({
    id: entry.id,
    result: entry.result,
    toolName: entry.toolName,
    toolTitle: entry.toolTitle,
    hasStdoutArtifact: entry.hasStdoutArtifact,
  }));
}
