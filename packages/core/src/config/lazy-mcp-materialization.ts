/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isLazyWorktreeSync } from '../services/lazy-worktree-paths.js';
import { mcpServersNeedCheckout } from './mcp-checkout.js';
import type { MCPServerConfig } from './mcp-server-config.js';

export async function materializeLazyWorktreeForMcpIfNeeded(
  workingDir: string | undefined,
  servers: Record<string, MCPServerConfig> | undefined,
  bundledGeneratedUiServerName: string,
): Promise<void> {
  if (!workingDir || !isLazyWorktreeSync(workingDir)) return;
  const relevant = { ...(servers ?? {}) };
  delete relevant[bundledGeneratedUiServerName];
  if (!mcpServersNeedCheckout(relevant)) return;
  const { materializeLazyWorktree } = await import(
    '../services/lazy-worktree.js'
  );
  await materializeLazyWorktree(workingDir);
}
