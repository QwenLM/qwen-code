/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import type { ToolRegistry } from './tool-registry.js';
import { ToolNames } from './tool-names.js';
import { SwarmTool } from './swarm-tool.js';
import { SwarmPlanTool } from './swarm-plan.js';
import { SwarmPostMessageTool } from './swarm-post-message.js';
import { SwarmReadBoardTool } from './swarm-read-board.js';
import { SwarmWaitTool } from './swarm-wait.js';
import { SwarmManager } from '../agents/swarm/swarm-manager.js';
import { hasPersistedSwarm } from '../agents/swarm/swarm-store.js';

export type SwarmActivationRole = 'coordinator' | 'worker';

export const SWARM_COORDINATOR_TOOL_NAMES = [
  ToolNames.SWARM,
  ToolNames.SWARM_PLAN,
  ToolNames.POST_MESSAGE,
  ToolNames.READ_BOARD,
  ToolNames.SWARM_WAIT,
] as const;

export const SWARM_WORKER_TOOL_NAMES = [
  ToolNames.SWARM,
  ToolNames.POST_MESSAGE,
  ToolNames.READ_BOARD,
  ToolNames.SWARM_WAIT,
] as const;

export interface SwarmActivationOptions {
  sessionId?: string;
  title?: string;
  /** Whether to refresh the active LlmChat tool declarations (default: true). */
  refreshClient?: boolean;
  /** If true, only reattach when a persisted swarm exists on disk. */
  resumeOnly?: boolean;
}

export interface SwarmActivationResult {
  activated: boolean;
  reason?: 'disabled' | 'no_persisted_swarm';
  manager: SwarmManager | null;
  toolsRegistered: readonly string[];
}

/**
 * Registers the Swarm native tools into a ToolRegistry.
 * Coordinator receives all 5 tools (including `swarm_plan`);
 * workers receive only the 4 core tools (never `swarm_plan`).
 */
export function registerSwarmTools(
  config: Config,
  role: SwarmActivationRole = 'coordinator',
  registry: ToolRegistry = config.getToolRegistry(),
): readonly string[] {
  const tools = [
    new SwarmTool(config),
    ...(role === 'coordinator' ? [new SwarmPlanTool(config)] : []),
    new SwarmPostMessageTool(config),
    new SwarmReadBoardTool(config),
    new SwarmWaitTool(config),
  ];

  for (const tool of tools) {
    registry.registerTool(tool);
  }

  return role === 'coordinator'
    ? SWARM_COORDINATOR_TOOL_NAMES
    : SWARM_WORKER_TOOL_NAMES;
}

/**
 * Session-scoped Swarm activation hook:
 * - Gates strictly on `experimental.swarm` (`config.isSwarmEnabled()`)
 * - Creates or reattaches `SwarmManager` for the session
 * - Registers the 5 Coordinator tools into `ToolRegistry`
 * - Calls `client.setTools()` so live `LlmChat` declarations refresh
 *   immediately without restarting the session.
 */
export class SwarmActivation {
  static registerTools(
    config: Config,
    role: SwarmActivationRole = 'coordinator',
    registry?: ToolRegistry,
  ): readonly string[] {
    return registerSwarmTools(config, role, registry);
  }

  static async activate(
    config: Config,
    options: SwarmActivationOptions = {},
  ): Promise<SwarmActivationResult> {
    if (!config.isSwarmEnabled()) {
      await SwarmActivation.deactivate(config);
      return {
        activated: false,
        reason: 'disabled',
        manager: null,
        toolsRegistered: [],
      };
    }

    const sessionId = options.sessionId ?? config.getSessionId();
    let manager = config.getSwarmManager();

    if (manager && manager.getSessionId() !== sessionId) {
      await SwarmActivation.deactivate(config);
      manager = null;
    }

    if (!manager) {
      if (options.resumeOnly) {
        const exists = await hasPersistedSwarm(sessionId);
        if (!exists) {
          return {
            activated: false,
            reason: 'no_persisted_swarm',
            manager: null,
            toolsRegistered: [],
          };
        }
        manager = await SwarmManager.resumeLatest(config);
        if (!manager) {
          return {
            activated: false,
            reason: 'no_persisted_swarm',
            manager: null,
            toolsRegistered: [],
          };
        }
      } else {
        const exists = await hasPersistedSwarm(sessionId);
        manager = exists
          ? ((await SwarmManager.resumeLatest(config)) ??
            (await SwarmManager.create(config, {
              ...(options.title ? { title: options.title } : {}),
            })))
          : await SwarmManager.create(config, {
              ...(options.title ? { title: options.title } : {}),
            });
      }
      config.setSwarmManager(manager);
    }

    const toolsRegistered = registerSwarmTools(config, 'coordinator');

    if (options.refreshClient !== false) {
      await config.getLlmClient()?.setTools?.();
    }

    return {
      activated: true,
      manager,
      toolsRegistered,
    };
  }

  static async maybeReactivateOnResume(
    config: Config,
    sessionId?: string,
  ): Promise<SwarmActivationResult> {
    return SwarmActivation.activate(config, {
      sessionId,
      resumeOnly: true,
      refreshClient: true,
    });
  }

  static async deactivate(config: Config): Promise<boolean> {
    const manager = config.getSwarmManager();
    if (!manager) return false;
    await manager.stopAll();
    await manager.dispose();
    config.setSwarmManager(null);
    const registry = config.getToolRegistry();
    for (const toolName of SWARM_COORDINATOR_TOOL_NAMES) {
      registry.unregisterTool(toolName);
    }
    await config.getLlmClient()?.setTools?.();
    return true;
  }
}
