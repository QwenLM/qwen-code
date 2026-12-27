/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  findLazyWorktreeRoot,
  isLazyWorktreeSync,
} from '../services/lazy-worktree-paths.js';
import { isSubpath } from '../utils/paths.js';
import { BUNDLED_GENERATED_UI_SERVER } from './generated-ui.js';
import { mcpServersNeedCheckout } from './mcp-checkout.js';
import type { Config } from './config.js';
import { isLazyMaterializationPathTrusted } from './lazy-materialization-trust.js';
import type { MCPServerConfig } from './mcp-server-config.js';

export async function materializeLazyWorktreeForMcpIfNeeded(
  workingDir: string | undefined,
  servers: Record<string, MCPServerConfig> | undefined,
  ignoreBundledGeneratedUi = false,
  hasServerCommand = false,
  canMaterialize?: (workingDir: string) => boolean,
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
  if (canMaterialize && !canMaterialize(workingDir)) return;
  const { materializeLazyWorktree } = await import(
    '../services/lazy-worktree.js'
  );
  await materializeLazyWorktree(workingDir);
}

export async function materializeLazyWorktreeBeforeRelocation(
  config: Config,
  oldDir: string,
  expected: string,
): Promise<void> {
  const lazyRoot = findLazyWorktreeRoot(oldDir);
  if (
    !lazyRoot ||
    isSubpath(lazyRoot, expected) ||
    !isLazyMaterializationPathTrusted(config, lazyRoot)
  )
    return;
  const { materializeLazyWorktree } = await import(
    '../services/lazy-worktree.js'
  );
  await materializeLazyWorktree(lazyRoot);
}
