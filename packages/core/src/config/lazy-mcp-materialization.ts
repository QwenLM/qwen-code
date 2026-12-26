/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isLazyWorktreeSync } from '../services/lazy-worktree-paths.js';
import { BUNDLED_GENERATED_UI_SERVER } from './generated-ui.js';
import { mcpServersNeedCheckout } from './mcp-checkout.js';
import type { MCPServerConfig } from './mcp-server-config.js';

export async function materializeLazyWorktreeForMcpIfNeeded(
  workingDir: string | undefined,
  servers: Record<string, MCPServerConfig> | undefined,
  ignoreBundledGeneratedUi = false,
  hasServerCommand = false,
): Promise<void> {
  if (!workingDir || !isLazyWorktreeSync(workingDir)) return;
  if (!hasServerCommand) {
    const relevant = Object.fromEntries(
      Object.entries(servers ?? {}).filter(
        ([name]) =>
          !(ignoreBundledGeneratedUi && name === BUNDLED_GENERATED_UI_SERVER),
      ),
    );
    if (!mcpServersNeedCheckout(relevant)) return;
  }
  const { materializeLazyWorktree } = await import(
    '../services/lazy-worktree.js'
  );
  await materializeLazyWorktree(workingDir);
}
