/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { MCPDiscoveryState } from '../tools/mcp-client.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import {
  isSystemReminderContent,
  parseStoredMcpReminders,
  storedMcpInstructionSection,
  storedMcpInstructionsInclude,
} from './environmentContext.js';

/** Whether `extraHistory` opens with a stored startup prelude to replay. */
export function startsWithStoredPrelude(
  extraHistory: readonly Content[] | undefined,
  hasStartupContext: boolean | undefined,
): boolean {
  const first = extraHistory?.[0];
  return Boolean(
    first && (hasStartupContext ?? isSystemReminderContent(first)),
  );
}

/** The prelude `getInitialChatHistory` generated ahead of `extraHistory`. */
export function generatedStartupPrelude(
  history: readonly Content[],
  extraHistory: readonly Content[] | undefined,
): Content | undefined {
  const first = history[0];
  return history.length > (extraHistory?.length ?? 0) &&
    first &&
    isSystemReminderContent(first)
    ? first
    : undefined;
}

/**
 * Removes the live server sections a replayed prelude already showed from
 * `storedBodies` and returns the servers matched. Only the matched section is
 * consumed: another server in the same reminder may still be exploring, and
 * its section must stay available for its own promotion.
 */
export function takeStoredMcpInstructions(
  storedBodies: string[],
  instructions: ReadonlyMap<string, string>,
): Array<[string, string]> {
  const matched: Array<[string, string]> = [];
  for (const [serverName, text] of instructions) {
    const section = storedMcpInstructionSection(serverName, text);
    let found = false;
    const remaining = storedBodies
      .map((body) => {
        if (!body.includes(section)) return body;
        found = true;
        return body.replace(section, '');
      })
      .filter((body) => /\n### /.test(body));
    storedBodies.splice(0, storedBodies.length, ...remaining);
    if (found) matched.push([serverName, text]);
  }
  return matched;
}

export interface RebuiltMcpReminderDedup {
  announcedServerInstructions: Map<string, string>;
  announcedToolNames: Set<string>;
  announcedDeferredToolNames: Set<string>;
  pendingRemovedToolNames: Set<string>;
}

/**
 * Re-anchors MCP dedup on a prelude the client just rebuilt in place (auto-
 * compaction / explicit refresh). The rebuilt prelude is the new truth: if it
 * lacks an MCP server, discovery must be free to announce it later.
 */
export function rebuildMcpReminderDedup(
  prelude: Content | undefined,
  toolRegistry: ToolRegistry,
  previousAnnounced: ReadonlySet<string>,
  previousPendingRemovals: ReadonlySet<string>,
): RebuiltMcpReminderDedup {
  const discoveryCompleted =
    toolRegistry.getMcpClientManager().getDiscoveryState() ===
    MCPDiscoveryState.COMPLETED;
  const isGone = (name: string) => !toolRegistry.getTool(name);
  // Keep a removal queued before the reset; the rebuilt prelude describes
  // what is available, not that an already-pending removal was undone.
  const pendingRemovedToolNames = new Set(
    [...previousPendingRemovals].filter(isGone),
  );
  const stored = prelude
    ? parseStoredMcpReminders([prelude])
    : { instructionBodies: [], toolNames: new Set<string>() };

  // The rebuilt prelude is authoritative about the MCP surface when it
  // carries MCP content, or when discovery has settled (a prelude without
  // MCP then means the servers are really gone, not still connecting).
  if (
    discoveryCompleted ||
    (prelude &&
      (stored.instructionBodies.length > 0 || stored.toolNames.size > 0))
  ) {
    for (const name of previousAnnounced) {
      if (isGone(name)) pendingRemovedToolNames.add(name);
    }
  }
  if (!prelude) {
    return {
      announcedServerInstructions: new Map(),
      announcedToolNames: new Set(),
      announcedDeferredToolNames: new Set(),
      pendingRemovedToolNames,
    };
  }

  // The rebuilt deferred listing omits revealed/preloaded tools, but the
  // model already saw them. Keep tracking them while they remain registered
  // so a later disconnect can still be announced.
  const announcedToolNames = new Set(stored.toolNames);
  for (const name of previousAnnounced) {
    if (!isGone(name)) announcedToolNames.add(name);
  }
  return {
    announcedServerInstructions: new Map(
      [...toolRegistry.getMcpServerInstructions()].filter(([server, text]) =>
        stored.instructionBodies.some((body) =>
          storedMcpInstructionsInclude(body, server, text),
        ),
      ),
    ),
    announcedToolNames,
    announcedDeferredToolNames: new Set(stored.toolNames),
    pendingRemovedToolNames,
  };
}
