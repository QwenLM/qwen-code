/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';
import type { Config } from '../config/config.js';
import { MCPServerConfig } from '../config/config.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import { McpClient } from '../tools/mcp-client.js';
import { defaultPoolEntryOptions } from '../tools/mcp-pool-entry.js';
import { McpTransportPool } from '../tools/mcp-transport-pool.js';
import { WorkspaceMcpBudget } from '../tools/mcp-workspace-budget.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import { makeFakeConfig } from './config.js';
import { fake } from './mcp-fake-sdk.js';

/**
 * Several sessions over one real workspace pool and budget, each with its
 * real tool registry and MCP manager. The MCP SDK underneath is the fake of
 * `mcp-fake-sdk.ts`, which the test file has to mock in.
 */

export const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Lets everything that is not held by a gate run to its end. */
export async function settle() {
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 12; j++) await tick();
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/**
 * `settle` for orders nothing gates: also waits for the connects and closes
 * that the pool still runs, however long a busy machine takes for them.
 */
export async function settlePool(pool: McpTransportPool) {
  const { settling, entries, opts } = pool as unknown as {
    settling: Map<Promise<unknown>, unknown>;
    entries: Map<string, { currentState: string }>;
    opts: { drainDelayMs: number };
  };
  const hasPendingZeroDrain = () =>
    opts.drainDelayMs === 0 &&
    [...entries.values()].some((entry) => entry.currentState === 'draining');
  do {
    await Promise.all(settling.keys());
    await settle();
  } while (settling.size > 0 || hasPendingZeroDrain());
}

/**
 * Makes creating a transport take `turns()` turns of the event loop, as it
 * does when a token has to be refreshed first. Until the transport exists an
 * attempt has nothing that could be closed. Undone by `vi.restoreAllMocks`.
 */
export function delayTransports(turns: () => number) {
  const client = McpClient.prototype as unknown as {
    createTransport(): Promise<unknown>;
  };
  const create = client.createTransport;
  vi.spyOn(client, 'createTransport').mockImplementation(async function (
    this: unknown,
  ) {
    for (let i = turns(); i > 0; i--) await tick();
    return create.call(this);
  });
}

export const stdio = (target: string) => new MCPServerConfig(target);
/** A server on a transport the pool does not share between sessions. */
export const http = (target: string) =>
  ({ httpUrl: `http://127.0.0.1:9/${target}` }) as MCPServerConfig;
/** A server hosted by the client of the session. */
export const sdk = () => ({ type: 'sdk' }) as unknown as MCPServerConfig;

export interface Session {
  id: string;
  config: Config;
  registry: ToolRegistry;
  manager: ReturnType<ToolRegistry['getMcpClientManager']>;
  prompts: PromptRegistry;
  resources: ResourceRegistry;
}

export function world(
  options: {
    cap?: number;
    drainDelayMs?: number;
    mode?: 'warn' | 'enforce';
    /** Replaces the delays before a lost server is connected again. */
    reconnectDelayMs?: number;
    /** Replaces the number of attempts to do so. */
    reconnectAttempts?: number;
  } = {},
) {
  const budget = new WorkspaceMcpBudget({
    clientBudget: options.cap ?? 8,
    mode: options.mode ?? 'enforce',
  });
  const pool = new McpTransportPool(
    { isTrustedFolder: () => true } as unknown as Config,
    {
      workspaceContext: {
        getDirectories: () => [],
        onDirectoriesChanged: () => () => {},
      } as unknown as WorkspaceContext,
      debugMode: false,
      drainDelayMs: options.drainDelayMs ?? 0,
      ...(options.reconnectDelayMs !== undefined && {
        entryOptions: (transport) => {
          const defaults = defaultPoolEntryOptions(transport);
          return {
            ...defaults,
            maxReconnectAttempts:
              options.reconnectAttempts ?? defaults.maxReconnectAttempts,
            reconnectStrategy: {
              kind: 'fixed',
              delayMs: options.reconnectDelayMs!,
            },
          };
        },
      }),
      budget,
    },
  );
  const sessions: Session[] = [];
  /** A session, or another registry of the same session (a sub-agent). */
  const open = (
    id: string,
    mcpServers: Record<string, MCPServerConfig> = {},
  ): Session => {
    const config = makeFakeConfig({ mcpServers, sessionId: id });
    config.setMcpTransportPool(pool);
    const registry = new ToolRegistry(config, undefined, vi.fn());
    const prompts = new PromptRegistry();
    const resources = new ResourceRegistry();
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(prompts);
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(resources);
    const session = {
      id,
      config,
      registry,
      manager: registry.getMcpClientManager(),
      prompts,
      resources,
    };
    sessions.push(session);
    return session;
  };
  /** Ends a session the way the ACP agent does. */
  const close = async (session: Session) => {
    await session.manager.stop();
    pool.releaseSession(session.id);
  };
  return { budget, pool, open, close, sessions };
}

/** The server tools a session can see, e.g. `one_v0`. */
export const toolsOf = (session: Session, server = 'srv') =>
  session.registry
    .getAllTools()
    .map((tool) => tool.name)
    .filter((name) => name.startsWith(`mcp__${server}__`))
    .map((name) => name.slice(`mcp__${server}__`.length))
    .sort();
export const promptsOf = (session: Session, server = 'srv') =>
  session.prompts.getPromptsByServer(server).map((prompt) => prompt.name);
export const resourcesOf = (session: Session, server = 'srv') =>
  session.resources.getResourcesByServer(server).map((r) => r.name);
export const openTargets = () => [...fake.live].map((c) => c.target).sort();
export const runningProcesses = () =>
  [...fake.processes].map((p) => p.target).sort();
export const add = (session: Session, target: string, server = 'srv') => {
  const added = session.manager.addRuntimeMcpServer(
    server,
    target === 'sdk' ? sdk() : stdio(target),
    'client',
  );
  // Tests look at a rejection when they get to it.
  added.catch(() => {});
  return added;
};
export const remove = (session: Session, server = 'srv') =>
  session.manager.removeRuntimeMcpServer(server, 'client');
export const entriesOf = (pool: McpTransportPool, server = 'srv') =>
  pool.getSnapshot().byName[server]?.entrySummary ?? [];
