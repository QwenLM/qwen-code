/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import fs from 'node:fs/promises';
import { RequestError } from '@agentclientprotocol/sdk';
import type { WorkspaceChangeResult } from '@qwen-code/acp-protocol/child/families/lifecycle.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { expandHomeDir } from '@qwen-code/qwen-code-core/utils/paths.js';
import { loadTrustedFolders } from '@qwen-code/settings/config/trustedFolders.js';
import {
  isTrustedLazyCdTarget,
  materializeLazyCdTarget,
} from './acp-agent-lazy-cd.js';

export interface WorkspaceRuntimeConfigOwner {
  getConfig(): Config;
}

export interface WorkspaceRuntimeChangeOptions {
  trustedParent?: boolean;
  getLiveMcpConfigs?: (serverName: string) => Config[];
  /**
   * The child's own agent-level config. `WorkspaceContext` is per-Config and
   * this one backs the shard's `McpTransportPool` and `roots/list`, so a
   * directory change must reach it exactly as it reaches session configs.
   */
  workspaceConfig?: Config;
}

function liveMcpConfigs(
  sessions: readonly WorkspaceRuntimeConfigOwner[],
  serverName: string,
  getLiveConfigs?: WorkspaceRuntimeChangeOptions['getLiveMcpConfigs'],
): Config[] {
  if (getLiveConfigs) return getLiveConfigs(serverName);
  const configs = new Set<Config>();
  for (const session of sessions) {
    const config = session.getConfig();
    if (config.getMcpServers()?.[serverName]) configs.add(config);
  }
  return [...configs];
}

async function reconcileMcpServer(
  configs: readonly Config[],
  serverName: string,
  operation: 'discover' | 'disable' | 'disconnect',
): Promise<void> {
  const errors: unknown[] = [];
  for (const config of configs) {
    try {
      const registry = config.getToolRegistry();
      if (operation === 'discover') {
        await registry?.discoverToolsForServer(serverName);
        const llmClient = config.getLlmClient?.();
        if (llmClient?.isInitialized?.()) {
          await llmClient.setTools?.();
        }
      } else if (operation === 'disable') {
        await registry?.disableMcpServer(serverName);
      } else {
        await registry?.disconnectServer(serverName);
      }
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    const details = errors
      .map((error) => (error instanceof Error ? error.message : String(error)))
      .join('; ');
    throw new AggregateError(
      errors,
      `Failed to synchronize MCP server ${JSON.stringify(serverName)}: ${details}`,
    );
  }
}

async function resolveDirectoryMutation(
  params: Record<string, unknown>,
  folderTrustEnabled: boolean,
): Promise<{ action: 'add' | 'remove'; canonicalPath: string }> {
  const action = params['action'];
  const rawPath = params['path'];
  const cwd = params['cwd'];
  if (
    (action !== 'add' && action !== 'remove') ||
    typeof rawPath !== 'string' ||
    rawPath.length === 0 ||
    typeof cwd !== 'string'
  ) {
    throw RequestError.invalidParams(
      undefined,
      'The directory workspace change requires action, cwd, and path.',
    );
  }
  const expanded = expandHomeDir(rawPath);
  const absolute = path.isAbsolute(expanded)
    ? expanded
    : path.resolve(cwd, expanded);
  let canonicalPath = absolute;
  if (action === 'add') {
    let stat = await fs.stat(absolute).catch(() => undefined);
    if (!stat?.isDirectory()) {
      const canMaterialize =
        !folderTrustEnabled ||
        (await isTrustedLazyCdTarget(
          absolute,
          (candidate) => loadTrustedFolders().isPathTrusted(candidate) === true,
        ));
      if (canMaterialize) {
        await materializeLazyCdTarget(cwd, absolute);
        stat = await fs.stat(absolute).catch(() => undefined);
      }
    }
    if (!stat?.isDirectory()) {
      throw RequestError.invalidParams(
        undefined,
        `Directory not found: ${rawPath}`,
      );
    }
  }
  try {
    canonicalPath = await fs.realpath(absolute);
  } catch {
    // Keep the resolved absolute path when removing a deleted directory.
  }
  return { action, canonicalPath };
}

export async function refreshWorkspaceRuntimeContext(
  config: Config,
): Promise<string[]> {
  const warnings: string[] = [];
  try {
    if (config.shouldLoadMemoryFromIncludeDirectories()) {
      await config.refreshHierarchicalMemory();
    }
  } catch (error) {
    warnings.push(
      `Memory refresh failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    const llmClient = config.getLlmClient();
    if (llmClient) await llmClient.addDirectoryContext();
  } catch (error) {
    warnings.push(
      `Model context refresh failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return warnings;
}

/**
 * Apply an already-persisted workspace change to an ACP child's live session
 * configs without writing settings, approvals, or OAuth credentials again.
 * Fresh sessions read those persisted values during their own construction.
 */
export async function applyWorkspaceRuntimeChange(
  params: Record<string, unknown>,
  sessions: readonly WorkspaceRuntimeConfigOwner[],
  options: WorkspaceRuntimeChangeOptions = {},
): Promise<WorkspaceChangeResult> {
  const kind = params['kind'];
  if (
    (kind === 'directories' || kind === 'mcpManage') &&
    options.trustedParent !== true
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Internal workspace runtime changes require a trusted daemon parent.',
    );
  }
  if (kind === 'directories') {
    // Mirror the primary's population: the agent config first, then every
    // distinct session config. Without the agent config a removed directory
    // stays advertised by this shard, and with no live session the loop would
    // acknowledge a no-op.
    const configs = new Set<Config>();
    if (options.workspaceConfig) configs.add(options.workspaceConfig);
    for (const session of sessions) configs.add(session.getConfig());
    const folderTrustEnabled = [...configs].some(
      (config) => config.getFolderTrust?.() === true,
    );
    const { action, canonicalPath } = await resolveDirectoryMutation(
      params,
      folderTrustEnabled,
    );
    const warnings: string[] = [];
    for (const config of configs) {
      const workspace = config.getWorkspaceContext();
      if (action === 'add') {
        const before = workspace.getDirectories().length;
        workspace.addDirectory(canonicalPath);
        if (workspace.getDirectories().length === before) continue;
      } else if (workspace.isInitialDirectory(canonicalPath)) {
        // A session that /cd'd into this directory keeps it as its root; the
        // workspace list still drops it. Report that, as the primary does.
        warnings.push(
          `A session keeps ${canonicalPath} as its working directory`,
        );
        continue;
      } else if (!workspace.removeDirectory(canonicalPath)) {
        continue;
      }
      warnings.push(...(await refreshWorkspaceRuntimeContext(config)));
    }
    return {
      v: 1,
      revision: params['revision'] as number,
      acknowledged: true,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  if (kind === 'mcpManage') {
    const serverName = params['serverName'];
    const configs = liveMcpConfigs(
      sessions,
      typeof serverName === 'string' ? serverName : '',
      options.getLiveMcpConfigs,
    );
    const action = params['action'];
    if (typeof serverName !== 'string' || serverName.length === 0) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid or missing serverName',
      );
    }
    if (
      action !== 'approve' &&
      action !== 'enable' &&
      action !== 'disable' &&
      action !== 'authenticate' &&
      action !== 'clear-auth'
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid or missing MCP manage action',
      );
    }
    for (const config of configs) {
      const excluded = config.getExcludedMcpServers() ?? [];
      if (action === 'approve') {
        config.approveMcpServerForSession(serverName);
      } else if (action === 'enable') {
        config.setExcludedMcpServers(
          excluded.filter((pattern) => pattern !== serverName),
        );
      } else if (action === 'disable') {
        if (!excluded.includes(serverName)) {
          config.setExcludedMcpServers([...excluded, serverName]);
        }
      }
    }
    // OAuth is completed by the primary. Siblings only reconcile against the
    // resulting shared state; they never launch a second authorization flow.
    await reconcileMcpServer(
      configs,
      serverName,
      action === 'disable'
        ? 'disable'
        : action === 'clear-auth'
          ? 'disconnect'
          : 'discover',
    );
    return {
      v: 1,
      revision: params['revision'] as number,
      acknowledged: true,
    };
  }

  throw RequestError.invalidParams(
    undefined,
    `Unknown workspace change kind: ${String(params['kind'])}`,
  );
}
