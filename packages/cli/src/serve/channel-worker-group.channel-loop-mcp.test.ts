/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ClientMcpSenderRegistry } from './acp-http/client-mcp-sender-registry.js';
import { createChannelWorkerGroup } from './channel-worker-group.js';
import type {
  ChannelWorkerSupervisor,
  CreateChannelWorkerSupervisorOptions,
} from './channel-worker-supervisor.js';
import type { WorkspaceRegistry } from './workspace-registry.js';

describe('daemon channel_loop settings conflicts', () => {
  it.each([
    { live: false, conflict: false },
    { live: true, conflict: true },
    { live: undefined, conflict: true },
  ])(
    'handles shadowedLiveSettings=$live without disturbing another owner',
    async ({ live, conflict }) => {
      const senders = new ClientMcpSenderRegistry();
      const remove = vi.fn().mockResolvedValue({ removed: true });
      const runtime = {
        workspaceCwd: '/repo',
        trusted: true,
        env: {},
        clientMcpSenderRegistry: senders,
        bridge: {
          addSessionRuntimeMcpServer: vi.fn().mockResolvedValue({
            shadowedSettings: true,
            ...(live === undefined ? {} : { shadowedLiveSettings: live }),
          }),
          removeSessionRuntimeMcpServer: remove,
        },
      };
      const createSupervisor = vi.fn(
        (_opts: CreateChannelWorkerSupervisorOptions) =>
          ({}) as ChannelWorkerSupervisor,
      );
      createChannelWorkerGroup({
        registry: {
          getByWorkspaceCwd: () => runtime,
        } as unknown as WorkspaceRegistry,
        groups: [{ workspaceCwd: '/repo', selection: { mode: 'all' } }],
        shared: { cliEntryPath: '/cli.js', daemonUrl: 'http://localhost' },
        createSupervisor,
      });
      const opts = createSupervisor.mock.calls[0]![0];
      const sessionId = 's-1';
      const ownerId = 'worker';
      const sendMessage = vi.fn(async () => ({ ok: true }));
      const registration = opts.registerChannelLoopMcp!({
        sessionId,
        ownerId,
        sendMessage,
      });
      if (conflict) {
        await expect(registration).rejects.toThrow(
          'conflicts with a configured MCP server',
        );
        expect(remove).toHaveBeenCalledExactlyOnceWith(
          sessionId,
          'channel_loop',
          ownerId,
          { firstParty: true },
        );
        expect(senders.ownsSession('channel_loop', sessionId, ownerId)).toBe(
          false,
        );
        return;
      }
      await registration;
      await expect(
        senders.lookup('channel_loop')?.(
          { id: 1, method: 'tools/list' },
          { sessionId },
        ),
      ).resolves.toEqual({ ok: true });
      expect(sendMessage).toHaveBeenCalledOnce();
      senders.setSession('channel_loop', sessionId, sendMessage, 'next');
      await opts.unregisterChannelLoopMcp!(sessionId, ownerId);
      expect(senders.ownsSession('channel_loop', sessionId, 'next')).toBe(true);
      expect(remove).not.toHaveBeenCalled();
    },
  );
});
