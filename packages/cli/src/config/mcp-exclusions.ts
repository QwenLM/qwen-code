/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { matchesAnyServerPattern } from '@qwen-code/qwen-code-core/config/mcp-server-config.js';

export interface McpExclusionScope {
  patterns: readonly string[];
  /**
   * The enable path removes an exact entry equal to the server name from this
   * scope. Higher-precedence scopes and glob patterns cannot be removed there.
   */
  removable: boolean;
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
