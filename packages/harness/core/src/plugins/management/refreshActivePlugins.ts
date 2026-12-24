/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../../config/config.js';
import { CoreEvent, coreEvents } from '../../utils/events.js';
import { runLogger } from '../../utils/runLogger.js';
import stableStringify from 'json-stable-stringify';
import { clearAllPluginCaches } from '../refresh.js';
import type { LoadedPlugin, PluginError } from '../types.js';
import { getLoadedPluginId } from './pluginDependencies.js';
import { toMcpPluginOwner } from './pluginMcpOwner.js';

export interface RefreshActivePluginsOptions {
  config: Config;
  reason: 'reload-command' | 'sync-install';
  emitToFeed?: boolean;
  /** Restart only these plugins' MCP servers; nothing else is refreshed. */
  pluginIds?: readonly string[];
}

export interface RefreshActivePluginsResult {
  enabled: LoadedPlugin[];
  errors: PluginError[];
}

function mcpSignature(plugin: LoadedPlugin): string {
  // Key order changes across reloads are not a config change; JSON.stringify
  // would restart an unchanged (possibly failed) MCP for no reason.
  return stableStringify([plugin.path, plugin.projectDirectory, plugin.manifest?.version, plugin.mcpServers]) ?? '';
}

/** Start a plugin's MCP without making the caller wait for each connection. */
function startPluginInBackground(
  mcp: NonNullable<ReturnType<Config['getSessionMcpManager']>>,
  plugin: LoadedPlugin,
): void {
  void mcp.startPlugins([toMcpPluginOwner(plugin)]).catch((e: unknown) => {
    runLogger.warn(
      `[Plugin Refresh] Failed to start MCP for "${plugin.name}": ${e instanceof Error ? e.message : String(e)}`,
    );
  });
}

/**
 * 在途刷新去重槽，**按 Config 键控**。
 *
 * 同一个 Config 的并发重载（连点 reload）共享一次执行；不同 Config 各自执行。
 * 键必须按 Config 收敛：模块级单槽会让会话 B 的 reload 拿到会话 A 的 promise，
 * 回包里 plugins 与 commands/agents 来自不同快照；企业插件补加载（root Config）
 * 与 reload_plugins（会话 Config）也会被错误地做成互斥。
 *
 * 仍属进程级的部分（clearAllPluginCaches 的 marketplace / orphan exclusions、
 * installedPlugins 磁盘状态）不受这把键影响：那是「单进程单会话」假设的遗留缓存，
 * 分片或挂 GlobalState 是另案待办，见 configurationHandlers 的 reload_plugins 注释。
 */
const refreshInFlightByConfig = new WeakMap<
  Config,
  Promise<RefreshActivePluginsResult>
>();

export async function refreshActivePlugins(
  opts: RefreshActivePluginsOptions,
): Promise<RefreshActivePluginsResult> {
  const existing = refreshInFlightByConfig.get(opts.config);
  if (existing) {
    return existing;
  }

  const doRefresh = async (): Promise<RefreshActivePluginsResult> => {
    const { config, reason, emitToFeed = false, pluginIds } = opts;
    const targets =
      pluginIds !== undefined && pluginIds.length > 0
        ? new Set(pluginIds)
        : undefined;

    clearAllPluginCaches({
      clearOrphanExclusions: reason === 'reload-command',
    });

    const oldPlugins = config.getEnabledPlugins();
    const oldMcp = config.getEnabledMcpPlugins?.() ?? oldPlugins;
    const oldSigs = new Map(oldMcp.map((p) => [getLoadedPluginId(p), mcpSignature(p)]));

    const result = await config.reloadPlugins?.().catch((error: unknown) => {
      coreEvents.emit(CoreEvent.HookDiagnosticsChanged, {
        sessionId: config.getSessionId(),
        failed: true,
      });
      throw error;
    });
    const reloaded = result?.enabled ?? [];
    const errors = result?.errors ?? [];

    const activeReloaded = reloaded.filter((p) => p.enabled !== false);

    const mcp = config.getSessionMcpManager();
    if (mcp) {
      const nextMcp = config.getEnabledMcpPlugins?.() ?? activeReloaded;
      // An edit can move a server between same-name plugins. Release all
      // changed owners before publishing the replacement under that name.
      const changedNames = targets && new Set(
        [...oldMcp, ...nextMcp].filter((p) => targets.has(getLoadedPluginId(p))).map((p) => p.name),
      );
      const nextSigs = new Map(nextMcp.map((p) => [getLoadedPluginId(p), mcpSignature(p)]));
      const needsSync = (plugin: LoadedPlugin) => {
        if (changedNames && !changedNames.has(plugin.name)) return false;
        if (!plugin.mcpServers || !Object.keys(plugin.mcpServers).length) return false;
        const id = getLoadedPluginId(plugin);
        return oldSigs.get(id) !== nextSigs.get(id);
      };
      for (const old of oldMcp) {
        if (!needsSync(old)) continue;
        try {
          await mcp.stopPlugin(toMcpPluginOwner(old));
        } catch (error) {
          runLogger.warn(
            `[Plugin Refresh] Failed to stop MCP for "${old.name}": ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      for (const plugin of nextMcp) {
        if (needsSync(plugin)) startPluginInBackground(mcp, plugin);
      }
    }

    if (targets === undefined) {
      await config.reloadSkills?.();

      try {
        await config.getHookSystem()?.initialize({ emitToFeed });
      } catch (e) {
        coreEvents.emit(CoreEvent.HookDiagnosticsChanged, {
          sessionId: config.getSessionId(),
          failed: true,
        });
        runLogger.warn(
          `[Plugin Refresh] Hook reinit failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }

      const agentRegistry = config.getAgentRegistry?.();
      if (agentRegistry) {
        await agentRegistry.reload();
      } else {
        await config.reloadAgents?.();
      }
      if (
        [...oldPlugins, ...activeReloaded].some(
          (p) => p.rulesPath || p.rulesPaths?.length,
        )
      ) {
        await config.getMemoryContextManager?.()?.refresh();
      }
    }

    return { enabled: activeReloaded, errors };
  };

  const pending = doRefresh().finally(() => {
    // 只清自己这一笔：同 Config 的后续刷新可能已经登记，无条件 delete 会把它摘掉。
    if (refreshInFlightByConfig.get(opts.config) === pending) {
      refreshInFlightByConfig.delete(opts.config);
    }
  });
  refreshInFlightByConfig.set(opts.config, pending);
  return pending;
}
