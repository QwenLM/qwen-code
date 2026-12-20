/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceChangePartiallyAppliedError } from '../../bridgeErrors.js';
import type { AcpSessionBridge } from '../../bridgeTypes.js';
import { createChannelHarness } from '../../channel-harness.js';
import type { HarnessChannel } from '../../channel-lifecycle.js';
import { createSessionControlPlane } from '../../session-control-plane.js';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../../status.js';
import {
  makeBridge,
  makeChannel,
  WS_A,
  type ChannelHandle,
} from '../../internal/testUtils.js';

// Topic sibling of bridge-sharding.test.ts covering follow-up routing and
// fail-closed guarantees: retiring-shard exclusion in liveChannelInfo (R2-7),
// healthy preference while primary is dying (P2), settings workspaceReload
// fail-closed fan-out (R2-16), and coalesced overflow telemetry attribution.

const bridges: AcpSessionBridge[] = [];
afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.shutdown()));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeShardChannel(
  shardTag: string,
  options: Parameters<typeof makeChannel>[0] = {},
): ChannelHandle {
  let seq = 0;
  return makeChannel({
    newSessionImpl: async () => ({
      sessionId: `${shardTag}-sess-${++seq}`,
    }),
    ...options,
  });
}

describe('ACP child session sharding routing and fail-closed follow-ups', () => {
  it.each(['retireWhenSessionsDrain', 'emptyReapPending'] as const)(
    'routes workspace control away from a %s shard onto a healthy sibling (R2-7)',
    async (retireFlag) => {
      const order: string[] = [];
      const addOk =
        (tag: string, toolCount: number) =>
        (method: string, params: Record<string, unknown>) => {
          if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd) {
            order.push(tag);
            return {
              name: params['name'],
              transport: 'stdio',
              replaced: false,
              shadowedSettings: false,
              toolCount,
              originatorClientId: 't',
            };
          }
          return {};
        };
      const ch1 = makeShardChannel('retiring', {
        extMethodImpl: addOk('ch1', 11),
      });
      const ch2 = makeShardChannel('healthy', {
        extMethodImpl: addOk('ch2', 22),
      });
      const channels = [ch1, ch2];
      let idx = 0;
      const infos: HarnessChannel[] = [];
      const bridge = createSessionControlPlane(
        {
          boundWorkspace: WS_A,
          sessionScope: 'thread',
          maxSessions: 8,
          maxSessionsPerChild: 1,
          channelFactory: async () => channels[idx++]!.channel,
        },
        (options) =>
          createChannelHarness({
            ...options,
            constructHarnessChannel(channel, id) {
              const info = options.constructHarnessChannel(channel, id);
              infos.push(info);
              return info;
            },
          }),
      );
      bridges.push(bridge);

      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      infos[0]![retireFlag] = true;

      const added = await bridge.addRuntimeMcpServer(
        'srv-r2-7',
        { command: 'x' },
        't',
      );
      expect(added).toMatchObject({ toolCount: 22 });
      expect(order[0]).toBe('ch2');
    },
  );

  it('prefers a healthy sibling over an earlier unhealthy shard when primary is dying', async () => {
    let ch2Calls = 0;
    const ch1 = makeShardChannel('primary', {
      extMethodImpl: (method) =>
        method === SERVE_STATUS_EXT_METHODS.workspaceMcp
          ? { shard: 'ch1' }
          : {},
    });
    const ch2 = makeShardChannel('unhealthy-overflow', {
      newSessionImpl: async () => {
        ch2Calls += 1;
        if (ch2Calls === 1) return { sessionId: 'ch2-s1' };
        return new Promise(() => {});
      },
      extMethodImpl: (method) =>
        method === SERVE_STATUS_EXT_METHODS.workspaceMcp
          ? { shard: 'ch2' }
          : {},
    });
    const ch3 = makeShardChannel('healthy-overflow', {
      extMethodImpl: (method) =>
        method === SERVE_STATUS_EXT_METHODS.workspaceMcp
          ? { shard: 'ch3' }
          : {},
    });
    const channels = [ch1, ch2, ch3];
    let idx = 0;
    const infos: HarnessChannel[] = [];
    const bridge = createSessionControlPlane(
      {
        boundWorkspace: WS_A,
        sessionScope: 'thread',
        maxSessions: 12,
        maxSessionsPerChild: 2,
        initializeTimeoutMs: 30,
        channelFactory: async () => channels[idx++]!.channel,
      },
      (options) =>
        createChannelHarness({
          ...options,
          constructHarnessChannel(channel, id) {
            const info = options.constructHarnessChannel(channel, id);
            infos.push(info);
            return info;
          },
        }),
    );
    bridges.push(bridge);

    // Fill ch1 (2 sessions), then put 1 healthy session on ch2 so a second
    // hanging newSession fences ch2 (stays live + unhealthy) rather than
    // tearing down an empty shard, while the anonymous retry spawns ch3.
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(infos).toHaveLength(3);
    expect(ch2.killed).toBe(false);

    // Primary enters mid-kill; insertion order of remaining live shards is
    // [ch2 (unhealthy), ch3 (healthy)]. liveChannelInfo must prefer ch3.
    infos[0]!.isDying = true;
    const status = await bridge.invokeWorkspaceCommand<{ shard: string }>(
      SERVE_STATUS_EXT_METHODS.workspaceMcp,
      { cwd: WS_A },
    );
    expect(status.shard).toBe('ch3');
  });

  it('fails closed and retires a sibling that rejects settings workspaceReload (R2-16)', async () => {
    const ch1 = makeShardChannel('reload-primary', {
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.workspaceReload
          ? { sessionsRefreshed: ['s1'] }
          : {},
    });
    const ch2 = makeShardChannel('reload-sibling', {
      extMethodImpl: (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceReload) {
          throw new Error('settings reload rejected');
        }
        return {};
      },
    });
    const channels = [ch1, ch2];
    let idx = 0;
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 8,
      maxSessionsPerChild: 1,
      channelFactory: async () => channels[idx++]!.channel,
    });
    bridges.push(bridge);

    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    // generatedUiOnly stays best-effort and leaves sibling alive.
    await expect(
      bridge.invokeWorkspaceCommand(SERVE_CONTROL_EXT_METHODS.workspaceReload, {
        cwd: WS_A,
        generatedUiOnly: true,
      }),
    ).resolves.toEqual({ sessionsRefreshed: ['s1'] });
    expect(ch2.killed).toBe(false);

    // Real settings reload fails closed and terminates the unacknowledged sibling.
    await expect(
      bridge.invokeWorkspaceCommand(SERVE_CONTROL_EXT_METHODS.workspaceReload, {
        cwd: WS_A,
      }),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    expect(ch2.killed).toBe(true);
    expect(ch1.killed).toBe(false);
  });

  it('records channel.path=joined on telemetry when a create coalesces onto an overflow shard startup', async () => {
    const ch1 = makeShardChannel('tel-primary');
    const ch2 = makeShardChannel('tel-overflow');
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let spawnCount = 0;
    const enrichedPaths: string[] = [];
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 12,
      maxSessionsPerChild: 3,
      telemetry: {
        captureContext() {
          return undefined;
        },
        async runWithContext(_captured, fn) {
          return fn();
        },
        async withSpan(_operation, _attributes, fn) {
          return fn();
        },
        setActiveSpanAttributes(attributes) {
          const updated = attributes['qwen-code.daemon.channel.path'];
          if (typeof updated === 'string') {
            enrichedPaths.push(updated);
          }
        },
        event() {},
        injectPromptContext(request) {
          return request;
        },
      },
      channelFactory: async () => {
        spawnCount += 1;
        if (spawnCount === 1) return ch1.channel;
        await secondGate;
        return ch2.channel;
      },
    });
    bridges.push(bridge);

    // Fill ch1 to cap (3).
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    enrichedPaths.length = 0;

    // Two concurrent creates overflow to ch2; second coalesces via shardStartups.
    const c1 = bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const c2 = bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await Promise.resolve();
    releaseSecond();
    await Promise.all([c1, c2]);

    // A third create onto ch2 (load 2 < cap 3) reuses existing sibling ch2.
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    expect(enrichedPaths.slice(0, 2).sort()).toEqual([
      'joined',
      'spawned_on_request',
    ]);
    expect(enrichedPaths[2]).toBe('reused');
  });
});
