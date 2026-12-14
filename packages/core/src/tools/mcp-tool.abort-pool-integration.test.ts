/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config, MCPServerConfig } from '../config/config.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import { WorkspaceContext } from '../utils/workspaceContext.js';
import { MCPServerStatus, removeMCPServerStatus } from './mcp-status.js';
import { DiscoveredMCPTool } from './mcp-tool.js';
import { McpTransportPool } from './mcp-transport-pool.js';
import { ToolRegistry } from './tool-registry.js';

vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: vi.fn(),
}));

const serverName = 'pooled_abort_test';
const otherServerName = 'pooled_other_test';

describe('abort repair through the shared MCP pool', () => {
  const servers: McpServer[] = [];
  let pool: McpTransportPool | undefined;
  let registry: ToolRegistry | undefined;
  let otherRegistry: ToolRegistry | undefined;

  afterEach(async () => {
    await registry?.getMcpClientManager().stop();
    await otherRegistry?.getMcpClientManager().stop();
    await pool?.drainAll({ timeoutMs: 500 });
    for (const server of servers.splice(0)) await server.close();
    registry = undefined;
    otherRegistry = undefined;
    pool = undefined;
    removeMCPServerStatus(serverName);
    removeMCPServerStatus(otherServerName);
    vi.restoreAllMocks();
  });

  it.each([
    ['restores both cancelled sessions', 'none'],
    ['restores an idle sibling session', 'idle-sibling'],
    ['restores sessions after the peer closes', 'remote-close'],
    ['preserves a concurrently reconnected sibling', 'concurrent-reconnect'],
    ['leaves another server disconnected', 'other-server-disconnected'],
    [
      'restores a sibling when the drop precedes the abort',
      'drop-before-abort',
    ],
    [
      'does not revive a sibling stopped after the drop',
      'sibling-stop-after-drop',
    ],
    ['does not reconnect after an unrelated drop', 'unrelated-drop'],
    ['does not reconnect when both sessions stop', 'both-stop'],
    ['does not revive a stopped session', 'stop'],
    ['does not revive a disconnected session', 'disconnect'],
    ['does not revive a released pool session', 'release'],
    ['does not repair a session released after the drop', 'release-after-drop'],
    ['does not repair a call aborted after stop', 'stop-before-abort'],
    ['does not repair after a stop in the drop callback', 'stop-after-drop'],
    [
      'releases a repair superseded while acquiring',
      'disconnect-during-repair',
    ],
    [
      'keeps a successor acquired before stale release',
      'successor-during-repair',
    ],
  ] as const)(
    '%s on a shared pooled connection',
    async (_description, action) => {
      const onlyFirstCall = action !== 'none';
      const suppressFirstRepair =
        action !== 'none' &&
        action !== 'idle-sibling' &&
        action !== 'remote-close' &&
        action !== 'other-server-disconnected' &&
        action !== 'drop-before-abort' &&
        action !== 'sibling-stop-after-drop';
      const started = vi.fn();
      const cancelled = vi.fn();
      const replayed = vi.fn();
      const ping = vi.fn(async () => ({
        content: [{ type: 'text' as const, text: 'pong' }],
      }));
      const first = new McpServer({ name: 'first', version: '1.0.0' });
      first.tool('slow', 'Wait until cancelled', {}, async (_args, extra) => {
        started();
        await new Promise<void>((resolve) => {
          extra.signal.addEventListener(
            'abort',
            () => {
              cancelled();
              resolve();
            },
            { once: true },
          );
        });
        return { content: [{ type: 'text', text: 'cancelled' }] };
      });
      first.tool('ping', 'Return pong', {}, ping);
      const second = new McpServer({ name: 'second', version: '1.0.0' });
      second.tool('slow', 'Wait until cancelled', {}, async () => {
        replayed();
        return { content: [{ type: 'text', text: 'unexpected replay' }] };
      });
      second.tool('ping', 'Return pong', {}, ping);
      servers.push(first, second);
      const [firstClient, firstServer] = InMemoryTransport.createLinkedPair();
      const [secondClient, secondServer] = InMemoryTransport.createLinkedPair();
      await first.connect(firstServer);
      await second.connect(secondServer);
      vi.mocked(StdioClientTransport).mockImplementationOnce(
        () => firstClient as unknown as StdioClientTransport,
      );
      if (action === 'other-server-disconnected') {
        const other = new McpServer({ name: 'other', version: '1.0.0' });
        other.tool('standby', 'Another server', {}, async () => ({
          content: [{ type: 'text', text: 'standby' }],
        }));
        servers.push(other);
        const [otherClient, otherServer] = InMemoryTransport.createLinkedPair();
        await other.connect(otherServer);
        vi.mocked(StdioClientTransport).mockImplementationOnce(
          () => otherClient as unknown as StdioClientTransport,
        );
      }
      vi.mocked(StdioClientTransport).mockImplementationOnce(
        () => secondClient as unknown as StdioClientTransport,
      );

      const workspace = new WorkspaceContext(process.cwd());
      const promptRegistry = new PromptRegistry();
      const resourceRegistry = new ResourceRegistry();
      const configured: Record<string, MCPServerConfig> = {
        [serverName]: { command: 'in-memory-pool-server' },
      };
      const config = {
        getSessionId: () => 'pool-abort-session',
        getMcpTransportPool: () => pool,
        isTrustedFolder: () => true,
        getMcpServers: () => configured,
        getSettingsMcpServers: () => configured,
        getMcpServerCommand: () => undefined,
        isMcpServerDisabled: () => false,
        isMcpServerPendingApproval: () => false,
        getPromptRegistry: () => promptRegistry,
        getResourceRegistry: () => resourceRegistry,
        getWorkspaceContext: () => workspace,
        getDebugMode: () => false,
        getMcpToolIdleTimeoutMs: () => 0,
        getExcludeTools: () => [],
        getCoreTools: () => undefined,
        getAllowedTools: () => undefined,
        getDisabledTools: () => new Set<string>(),
        getVisibleTools: () => new Set<string>(),
        getEagerMcpTools: () => undefined,
        getTargetDir: () => process.cwd(),
        getToolRegistry: () => registry,
        getToolMode: () => undefined,
        getDeferredToolsEnabled: () => false,
        refreshWorkflowMode: () => {},
        getRuntimeMcpServers: () => ({}),
      } as unknown as Config;
      const otherPromptRegistry = new PromptRegistry();
      const otherResourceRegistry = new ResourceRegistry();
      const otherConfig = {
        ...config,
        getSessionId: () => 'other-pool-abort-session',
        getPromptRegistry: () => otherPromptRegistry,
        getResourceRegistry: () => otherResourceRegistry,
        getToolRegistry: () => otherRegistry,
      } as unknown as Config;
      pool = new McpTransportPool(config, {
        workspaceContext: workspace,
        debugMode: false,
        drainDelayMs: 50,
      });
      registry = new ToolRegistry(config);
      otherRegistry = new ToolRegistry(otherConfig);
      const manager = registry.getMcpClientManager();
      const otherManager = otherRegistry.getMcpClientManager();
      await manager.discoverAllMcpTools(config);
      await otherManager.discoverAllMcpTools(otherConfig);
      expect(vi.mocked(StdioClientTransport)).toHaveBeenCalledOnce();

      const findTool = (owner: ToolRegistry, name: string) =>
        owner
          .getToolsByServer(serverName)
          .find(
            (tool): tool is DiscoveredMCPTool =>
              tool instanceof DiscoveredMCPTool && tool.serverToolName === name,
          );
      const firstSlow = findTool(registry, 'slow');
      const otherSlow = findTool(otherRegistry, 'slow');
      const oldPing = findTool(registry, 'ping');
      const oldOtherPing = findTool(otherRegistry, 'ping');
      expect(firstSlow).toBeDefined();
      expect(otherSlow).toBeDefined();
      expect(oldPing).toBeDefined();
      expect(oldOtherPing).toBeDefined();
      if (action === 'other-server-disconnected') {
        configured[otherServerName] = { command: 'another-pool-server' };
        await manager.discoverMcpToolsForServer(otherServerName, config);
        await otherManager.discoverMcpToolsForServer(
          otherServerName,
          otherConfig,
        );
        expect(registry.getToolsByServer(otherServerName)).toHaveLength(1);
        expect(otherRegistry.getToolsByServer(otherServerName)).toHaveLength(1);
        await registry.disconnectServer(otherServerName);
        expect(registry.getToolsByServer(otherServerName)).toHaveLength(0);
      }
      const originalOtherDiscover =
        otherManager.discoverMcpToolsForServer.bind(otherManager);
      const originalOtherRepair =
        otherManager.recoverPooledServerAfterAbort.bind(otherManager);
      const repairFirst = vi.spyOn(manager, 'recoverPooledServerAfterAbort');
      const repairOther = vi.spyOn(
        otherManager,
        'recoverPooledServerAfterAbort',
      );
      if (action === 'unrelated-drop') {
        firstClient.onerror?.(new Error('Unrelated transport failure'));
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
        expect(repairFirst).not.toHaveBeenCalled();
        expect(repairOther).not.toHaveBeenCalled();
        expect(vi.mocked(StdioClientTransport)).toHaveBeenCalledOnce();
        expect(findTool(registry, 'ping')).toBeUndefined();
        expect(findTool(otherRegistry, 'ping')).toBeUndefined();
        return;
      }
      let resumeOtherRepair = () => {};
      const otherRepairStarted = vi.fn();
      const otherRepairFinished = vi.fn();
      if (action === 'concurrent-reconnect') {
        const gate = new Promise<void>((resolve) => {
          resumeOtherRepair = resolve;
        });
        repairOther.mockImplementation(async (...args) => {
          otherRepairStarted();
          await gate;
          await originalOtherRepair(...args);
          otherRepairFinished();
        });
      }
      const acquired = vi.fn();
      const released = vi.fn();
      let repairConfig: MCPServerConfig | undefined;
      let resumeAcquire = () => {};
      if (
        action === 'disconnect-during-repair' ||
        action === 'successor-during-repair'
      ) {
        const gate = new Promise<void>((resolve) => {
          resumeAcquire = resolve;
        });
        const acquire = pool.acquire.bind(pool);
        let delayed = false;
        vi.spyOn(pool, 'acquire').mockImplementation(async (...args) => {
          const handle = await acquire(...args);
          if (args[2] !== config.getSessionId() || delayed) return handle;
          delayed = true;
          repairConfig = args[1];
          const release = handle.release.bind(handle);
          vi.spyOn(handle, 'release').mockImplementation(() => {
            released();
            release();
          });
          acquired();
          await gate;
          return handle;
        });
      }

      const controller = new AbortController();
      const firstExecution = firstSlow!.build({}).execute(controller.signal);
      const otherExecution = onlyFirstCall
        ? undefined
        : otherSlow!.build({}).execute(controller.signal);
      await vi.waitFor(() =>
        expect(started).toHaveBeenCalledTimes(onlyFirstCall ? 1 : 2),
      );
      if (action === 'stop-before-abort') await manager.stop();
      if (action === 'drop-before-abort') {
        firstClient.onerror?.(
          new Error('Connection closed before cancellation'),
        );
      }
      controller.abort();
      await expect(firstExecution).rejects.toMatchObject({
        name: 'AbortError',
      });
      if (otherExecution) {
        await expect(otherExecution).rejects.toMatchObject({
          name: 'AbortError',
        });
      }
      await vi.waitFor(() =>
        expect(cancelled).toHaveBeenCalledTimes(onlyFirstCall ? 1 : 2),
      );

      if (action === 'stop') await manager.stop();
      if (action === 'both-stop') {
        await manager.stop();
        await otherManager.stop();
      }
      if (action === 'disconnect') await manager.disconnectServer(serverName);
      if (action === 'release') pool.releaseSession(config.getSessionId());
      if (
        action === 'stop' ||
        action === 'disconnect' ||
        action === 'release' ||
        action === 'stop-before-abort'
      ) {
        expect(findTool(registry, 'ping')).toBeUndefined();
        expect(findTool(otherRegistry, 'ping')).toBeDefined();
      }
      if (action === 'remote-close') {
        await first.close();
      } else if (action !== 'drop-before-abort') {
        firstClient.onerror?.(
          new Error('Connection closed after cancellation'),
        );
      }
      if (action === 'concurrent-reconnect') {
        try {
          await vi.waitFor(() =>
            expect(otherRepairStarted).toHaveBeenCalledOnce(),
          );
          await originalOtherDiscover(serverName, otherConfig);
          expect(findTool(otherRegistry, 'ping')).toBeDefined();
        } finally {
          resumeOtherRepair();
        }
        await vi.waitFor(() =>
          expect(otherRepairFinished).toHaveBeenCalledOnce(),
        );
        expect(findTool(otherRegistry, 'ping')).toBeDefined();
        return;
      }
      if (action === 'stop-after-drop') await manager.stop();
      if (action === 'sibling-stop-after-drop') await otherManager.stop();
      if (action === 'release-after-drop')
        pool.releaseSession(config.getSessionId());
      if (action === 'both-stop') {
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
        expect(repairFirst).not.toHaveBeenCalled();
        expect(repairOther).not.toHaveBeenCalled();
        expect(vi.mocked(StdioClientTransport)).toHaveBeenCalledOnce();
        expect(findTool(registry, 'ping')).toBeUndefined();
        expect(findTool(otherRegistry, 'ping')).toBeUndefined();
        return;
      }
      if (action === 'sibling-stop-after-drop') {
        await vi.waitFor(() => {
          expect(repairFirst).toHaveBeenCalledOnce();
          expect(findTool(registry!, 'ping')).toBeDefined();
          expect(findTool(registry!, 'ping')).not.toBe(oldPing);
        });
        expect(repairOther).not.toHaveBeenCalled();
        expect(findTool(otherRegistry, 'ping')).toBeUndefined();
        return;
      }
      if (
        action === 'disconnect-during-repair' ||
        action === 'successor-during-repair'
      ) {
        let successorToken: object | undefined;
        let successor:
          | Awaited<ReturnType<McpTransportPool['acquire']>>
          | undefined;
        try {
          await vi.waitFor(() => expect(acquired).toHaveBeenCalledOnce());
          await manager.disconnectServer(serverName);
          successorToken = manager.captureAbortRepairToken(serverName);
          if (action === 'successor-during-repair') {
            expect(pool.getSnapshot().total).toBe(1);
            successor = await pool.acquire(
              serverName,
              repairConfig!,
              config.getSessionId(),
              registry,
              promptRegistry,
              resourceRegistry,
            );
            expect(findTool(registry, 'ping')).toBeDefined();
          }
        } finally {
          resumeAcquire();
        }
        await vi.waitFor(() => expect(released).toHaveBeenCalledOnce());
        expect(
          manager.isAbortRepairTokenCurrent(serverName, successorToken!),
        ).toBe(true);
        if (successor) {
          expect(findTool(registry, 'ping')).toBeDefined();
          successor.release();
        } else {
          expect(findTool(registry, 'ping')).toBeUndefined();
        }
        expect(repairFirst).toHaveBeenCalledOnce();
        await vi.waitFor(() => {
          expect(repairOther).toHaveBeenCalledOnce();
          expect(findTool(otherRegistry!, 'ping')).toBeDefined();
          expect(findTool(otherRegistry!, 'ping')).not.toBe(oldOtherPing);
        });
        return;
      }
      if (suppressFirstRepair) {
        await vi.waitFor(() => {
          expect(vi.mocked(StdioClientTransport)).toHaveBeenCalledTimes(2);
          expect(repairOther).toHaveBeenCalledOnce();
          expect(findTool(otherRegistry!, 'ping')).toBeDefined();
          expect(findTool(otherRegistry!, 'ping')).not.toBe(oldOtherPing);
        });
        expect(repairFirst).not.toHaveBeenCalled();
        expect(findTool(registry, 'ping')).toBeUndefined();
        const result = await findTool(otherRegistry, 'ping')!
          .build({})
          .execute(new AbortController().signal);
        expect(result.llmContent).toEqual([{ text: 'pong' }]);
        expect(replayed).not.toHaveBeenCalled();
        return;
      }

      await vi.waitFor(() => {
        expect(vi.mocked(StdioClientTransport)).toHaveBeenCalledTimes(
          action === 'other-server-disconnected' ? 3 : 2,
        );
        expect(repairFirst).toHaveBeenCalledOnce();
        expect(repairOther).toHaveBeenCalledOnce();
        expect(findTool(registry!, 'ping')).toBeDefined();
        expect(findTool(otherRegistry!, 'ping')).toBeDefined();
        expect(findTool(registry!, 'ping')).not.toBe(oldPing);
        expect(findTool(otherRegistry!, 'ping')).not.toBe(oldOtherPing);
      });
      const firstResult = await findTool(registry, 'ping')!
        .build({})
        .execute(new AbortController().signal);
      const otherResult = await findTool(otherRegistry, 'ping')!
        .build({})
        .execute(new AbortController().signal);
      expect(firstResult.llmContent).toEqual([{ text: 'pong' }]);
      expect(otherResult.llmContent).toEqual([{ text: 'pong' }]);
      if (action === 'other-server-disconnected') {
        expect(registry.getToolsByServer(otherServerName)).toHaveLength(0);
        expect(otherRegistry.getToolsByServer(otherServerName)).toHaveLength(1);
      }
      expect(manager.getServerStatus(serverName)).toBe(
        MCPServerStatus.CONNECTED,
      );
      expect(otherManager.getServerStatus(serverName)).toBe(
        MCPServerStatus.CONNECTED,
      );
      expect(started).toHaveBeenCalledTimes(onlyFirstCall ? 1 : 2);
      expect(replayed).not.toHaveBeenCalled();
      expect(ping).toHaveBeenCalledTimes(2);
    },
  );
});
