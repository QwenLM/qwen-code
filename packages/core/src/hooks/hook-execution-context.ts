/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Config } from '../config/config.js';
import type { DiscoveredMCPTool } from '../tools/mcp-tool.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { getCurrentAgentId } from '../agents/runtime/agent-context.js';
import { getInvocationContext } from '../utils/invocation-context.js';

export interface HookExecutionOwner {
  readonly runtimeId: string;
  readonly sessionId: string;
  readonly agentId: string | null;
  readonly historyPromptId?: string;
}

const storage = new AsyncLocalStorage<HookExecutionOwner | undefined>();
type HookToolRegistry = Pick<
  ToolRegistry,
  'getPermissionAliases' | 'getMcpToolIdentity'
>;
type AppToolIdentity = Pick<
  DiscoveredMCPTool,
  'name' | 'permissionAliases' | 'serverName' | 'serverToolName'
>;
const hookToolRuntimes = new WeakMap<
  HookExecutionOwner,
  { config: Config; appTool?: AppToolIdentity }
>();

export function getHookExecutionOwner(): HookExecutionOwner | undefined {
  return storage.getStore();
}

export function getHookExecutionToolRegistry(config: Config): HookToolRegistry {
  const owner = storage.getStore();
  const scope = owner && hookToolRuntimes.get(owner);
  const registry = (scope?.config ?? config).getToolRegistry();
  const appTool = scope?.appTool;
  if (!appTool) return registry;
  return {
    getPermissionAliases: (name) =>
      name === appTool.name
        ? appTool.permissionAliases
        : registry.getPermissionAliases(name),
    getMcpToolIdentity: (name) =>
      name === appTool.name
        ? {
            serverName: appTool.serverName,
            serverToolName: appTool.serverToolName,
          }
        : registry.getMcpToolIdentity(name),
  };
}

export function runWithHookExecutionOwner<T>(
  owner: HookExecutionOwner | undefined,
  fn: () => T,
): T {
  return storage.run(owner, fn);
}

export function enterHookExecutionOwner(owner: HookExecutionOwner): void {
  storage.enterWith(owner);
}

export function runOutsideHookExecutionOwner<T>(fn: () => T): T {
  return storage.exit(fn);
}

export function resolveHookExecutionOwner(
  runtimeId: string,
  sessionId: string,
  agentId?: string | null,
): HookExecutionOwner {
  const inherited = storage.getStore();
  if (agentId === undefined && inherited) return inherited;
  return Object.freeze({
    runtimeId,
    sessionId: getInvocationContext()?.sessionId ?? sessionId,
    agentId: agentId === undefined ? getCurrentAgentId() : agentId,
  });
}

export function captureHookExecutionOwner(
  config: Config,
  agentId?: string | null,
  appTool?: AppToolIdentity,
): HookExecutionOwner | undefined {
  const hookSystem = config.getHookSystem?.();
  if (!hookSystem) return undefined;
  const owner = resolveHookExecutionOwner(
    hookSystem.runtimeId,
    config.getSessionId(),
    agentId,
  );
  const priorScope = hookToolRuntimes.get(owner);
  if (priorScope?.config === config && priorScope.appTool === appTool) {
    return owner;
  }
  // A derived scheduler can inherit the logical owner and use its own registry.
  const capturedOwner = Object.freeze({ ...owner });
  hookToolRuntimes.set(capturedOwner, { config, appTool });
  return capturedOwner;
}

export function assertHookExecutionOwner(
  owner: HookExecutionOwner | undefined,
  runtimeId: string,
  sessionId: string,
): asserts owner is HookExecutionOwner {
  if (
    !owner ||
    typeof owner.runtimeId !== 'string' ||
    owner.runtimeId.trim() === '' ||
    typeof owner.sessionId !== 'string' ||
    owner.sessionId.trim() === '' ||
    owner.runtimeId !== runtimeId ||
    owner.sessionId !== sessionId ||
    (owner.agentId !== null &&
      (typeof owner.agentId !== 'string' || owner.agentId.trim() === ''))
  ) {
    throw new Error('Hook execution owner does not match this runtime/session');
  }
}
