/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RequestError,
  type LoadSessionResponse,
} from '@agentclientprotocol/sdk';
import {
  AcpChildCapacityExceededError,
  RestoreInProgressError,
  WorkspaceChangePartiallyAppliedError,
} from '../bridgeErrors.js';
import type { AcpSessionBridge } from '../bridgeTypes.js';
import {
  BridgeChannelClosedError,
  createIdleWorkspaceMcpStatus,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
  SessionRestoreTimeoutError,
} from '../status.js';
import {
  makeBridge,
  makeChannel,
  WS_A,
  type ChannelHandle,
} from '../internal/testUtils.js';

const bridges: AcpSessionBridge[] = [];
afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.shutdown()));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

function makeShardedBridge(
  channels: ChannelHandle[],
  overrides: Parameters<typeof makeBridge>[0] = {},
) {
  let idx = 0;
  const factory = vi.fn(async () => {
    const next = channels[idx++];
    if (!next) {
      throw new Error(`Unexpected extra channel spawn #${idx}`);
    }
    return next.channel;
  });
  const bridge = makeBridge({
    sessionScope: 'thread',
    maxSessions: 32,
    maxSessionsPerChild: 2,
    channelFactory: factory,
    ...overrides,
  });
  bridges.push(bridge);
  return { bridge, factory };
}

describe('ACP child session sharding (single-factory)', () => {
  it('shards sessions across new ACP children when maxSessionsPerChild is exceeded and balances least-loaded', async () => {
    const ch1 = makeShardChannel('s1');
    const ch2 = makeShardChannel('s2');
    const ch3 = makeShardChannel('s3');
    const { bridge, factory } = makeShardedBridge([ch1, ch2, ch3], {
      maxSessionsPerChild: 2,
    });

    const s1 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const s2 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(factory).toHaveBeenCalledTimes(1);
    expect(bridge.liveChannelCount).toBe(1);

    const s3 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(factory).toHaveBeenCalledTimes(2);
    expect(bridge.liveChannelCount).toBe(2);

    const s4 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(factory).toHaveBeenCalledTimes(2);

    const s5 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(factory).toHaveBeenCalledTimes(3);
    expect(bridge.liveChannelCount).toBe(3);

    expect(ch1.agent.newSessionCalls).toHaveLength(2);
    expect(ch2.agent.newSessionCalls).toHaveLength(2);
    expect(ch3.agent.newSessionCalls).toHaveLength(1);

    // Close one session on shard 1 so shard 1 (load 1) and shard 3 (load 1) tie -> prefers primary shard 1.
    await bridge.closeSession(s1.sessionId);
    const s6 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(factory).toHaveBeenCalledTimes(3);
    expect(ch1.agent.newSessionCalls).toHaveLength(3);

    // Verify snapshot reflects all shards and sharding cap.
    const status = bridge.getDaemonStatusSnapshot();
    expect(status.limits.maxSessionsPerChild).toBe(2);
    expect(status.liveChannelCount).toBe(3);
    expect(status.sessionCount).toBe(5);
    expect(s2.sessionId).not.toBe(s3.sessionId);
    expect(s4.sessionId).not.toBe(s5.sessionId);
    expect(s6.sessionId).toBeTruthy();
  });

  it('coalesces a concurrent cold-start burst onto ceil(N / maxSessionsPerChild) shards', async () => {
    const ch1 = makeShardChannel('b1');
    const ch2 = makeShardChannel('b2');
    const ch3 = makeShardChannel('b3');
    const gates = [deferred<void>(), deferred<void>(), deferred<void>()];
    let spawnCount = 0;
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 16,
      maxSessionsPerChild: 2,
      channelFactory: async () => {
        const i = spawnCount++;
        await gates[i]!.promise;
        return [ch1, ch2, ch3][i]!.channel;
      },
    });
    bridges.push(bridge);

    const pending = Array.from({ length: 5 }, () =>
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    );
    // Allow microtasks to reach channelFactory.
    await Promise.resolve();
    await Promise.resolve();
    expect(spawnCount).toBe(3);

    gates.forEach((g) => g.resolve());
    const sessions = await Promise.all(pending);
    expect(sessions).toHaveLength(5);
    expect(bridge.liveChannelCount).toBe(3);
    const counts = [
      ch1.agent.newSessionCalls.length,
      ch2.agent.newSessionCalls.length,
      ch3.agent.newSessionCalls.length,
    ].sort((a, b) => a - b);
    expect(counts).toEqual([1, 2, 2]);
  });

  it('routes every session-scoped operation strictly to its owning shard', async () => {
    const ch1 = makeShardChannel('r1', {
      extMethodImpl: (method, params) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
          return { shard: 'ch1', sessionId: params['sessionId'] };
        }
        return {};
      },
    });
    const ch2 = makeShardChannel('r2', {
      extMethodImpl: (method, params) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
          return { shard: 'ch2', sessionId: params['sessionId'] };
        }
        return {};
      },
    });
    const { bridge } = makeShardedBridge([ch1, ch2], {
      maxSessionsPerChild: 1,
    });

    const s1 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const s2 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(bridge.liveChannelCount).toBe(2);

    await bridge.sendPrompt(s1.sessionId, {
      sessionId: s1.sessionId,
      prompt: [{ type: 'text', text: 'hello shard 1' }],
    });
    await bridge.sendPrompt(s2.sessionId, {
      sessionId: s2.sessionId,
      prompt: [{ type: 'text', text: 'hello shard 2' }],
    });

    expect(ch1.agent.promptCalls.map((c) => c.sessionId)).toEqual([
      s1.sessionId,
    ]);
    expect(ch2.agent.promptCalls.map((c) => c.sessionId)).toEqual([
      s2.sessionId,
    ]);

    const ctx1 = await bridge.getSessionContextStatus(s1.sessionId);
    const ctx2 = await bridge.getSessionContextStatus(s2.sessionId);
    expect(ctx1).toMatchObject({ shard: 'ch1', sessionId: s1.sessionId });
    expect(ctx2).toMatchObject({ shard: 'ch2', sessionId: s2.sessionId });

    await bridge.cancelSession(s1.sessionId);
    await bridge.cancelSession(s2.sessionId);
    expect(ch1.agent.cancelCalls.map((c) => c.sessionId)).toEqual([
      s1.sessionId,
    ]);
    expect(ch2.agent.cancelCalls.map((c) => c.sessionId)).toEqual([
      s2.sessionId,
    ]);
  });

  it('isolates a quarantined/stalled shard so fresh creates and loads succeed immediately on shard 2 while keeping same-sessionId fenced', async () => {
    vi.useFakeTimers();
    const wedgedRestore = deferred<LoadSessionResponse>();
    const ch1 = makeShardChannel('q1', {
      loadSessionImpl: () => wedgedRestore.promise,
      extMethodImpl: (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          return { closed: true };
        }
        return {};
      },
    });
    const ch2 = makeShardChannel('q2', {
      loadSessionImpl: async () => ({}),
      extMethodImpl: (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          return { closed: true };
        }
        return {};
      },
    });
    const { bridge, factory } = makeShardedBridge([ch1, ch2], {
      maxSessionsPerChild: 4,
      sessionRestoreTimeoutMs: 20,
    });

    const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const timedOutRestore = bridge
      .loadSession({ sessionId: 'wedged-sess', workspaceCwd: WS_A })
      .catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(20);
    expect(await timedOutRestore).toBeInstanceOf(SessionRestoreTimeoutError);
    // Advance past settlement grace so shard 1 enters overdue quarantine.
    await vi.advanceTimersByTimeAsync(20);

    // Existing sibling session on shard 1 still works.
    await expect(
      bridge.sendPrompt(sibling.sessionId, {
        sessionId: sibling.sessionId,
        prompt: [{ type: 'text', text: 'still alive on shard 1' }],
      }),
    ).resolves.toMatchObject({ stopReason: 'end_turn' });
    expect(ch1.killed).toBe(false);

    // Retrying the SAME wedged sessionId stays fenced (never double-loaded onto shard 2).
    await expect(
      bridge.loadSession({ sessionId: 'wedged-sess', workspaceCwd: WS_A }),
    ).rejects.toBeInstanceOf(RestoreInProgressError);

    // Fresh session creation & a different session load succeed immediately via shard 2!
    const fresh = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const loadedOther = await bridge.loadSession({
      sessionId: 'healthy-sess',
      workspaceCwd: WS_A,
    });
    expect(factory).toHaveBeenCalledTimes(2);
    expect(fresh.sessionId).toBeTruthy();
    expect(loadedOther.sessionId).toBe('healthy-sess');
    expect(ch2.agent.newSessionCalls).toHaveLength(1);
    expect(ch2.agent.loadSessionCalls.map((c) => c.sessionId)).toEqual([
      'healthy-sess',
    ]);

    // Closing the last visible session on shard 1 reaps shard 1 while shard 2 stays live.
    await bridge.closeSession(sibling.sessionId);
    await vi.advanceTimersByTimeAsync(0);
    expect(ch1.killed).toBe(true);
    expect(ch2.killed).toBe(false);
    expect(bridge.liveChannelCount).toBe(1);

    wedgedRestore.reject(new Error('shard 1 torn down'));
  });

  it('overflows to a new shard when sampled RSS reaches shardMemoryHighWaterBytes', async () => {
    const highWater = 256 * 1024 * 1024;
    const ch1 = makeShardChannel('m1', {
      extMethodImpl: (method) => {
        if (method === SERVE_STATUS_EXT_METHODS.workspaceResource) {
          return { rssBytes: highWater + 1024, cpuPercent: 12 };
        }
        return {};
      },
    });
    const ch2 = makeShardChannel('m2', {
      extMethodImpl: (method) => {
        if (method === SERVE_STATUS_EXT_METHODS.workspaceResource) {
          return { rssBytes: 100 * 1024 * 1024, cpuPercent: 5 };
        }
        return {};
      },
    });
    const { bridge, factory } = makeShardedBridge([ch1, ch2], {
      maxSessionsPerChild: 8,
      shardMemoryHighWaterBytes: highWater,
    });

    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.refreshChildResource!();
    expect(bridge.getChildResourceSnapshot!()?.rssBytes).toBe(highWater + 1024);

    // Even though shard 1 only hosts 1/8 sessions, its RSS exceeds high water -> overflows to shard 2.
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(factory).toHaveBeenCalledTimes(2);
    expect(ch1.agent.newSessionCalls).toHaveLength(1);
    expect(ch2.agent.newSessionCalls).toHaveLength(1);

    // Aggregate child resource snapshot combines both live shards.
    await bridge.refreshChildResource!();
    const combined = bridge.getChildResourceSnapshot!();
    expect(combined?.children).toBe(2);
    expect(combined?.rssBytes).toBe(highWater + 1024 + 100 * 1024 * 1024);
  });

  it('fans out workspace reloads, MCP reload, permissions, and user language across all live shards', async () => {
    const ch1 = makeShardChannel('f1', {
      extMethodImpl: (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh) {
          return {
            sessionsRefreshed: 1,
            sessionsFailed: 0,
            configsRefreshed: 1,
            configsFailed: 0,
            reason: 'all',
          };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpReload) {
          return { accepted: true };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.userLanguage) {
          return { language: 'zh', sessions: 1, failed: 0 };
        }
        return { reloaded: true };
      },
    });
    const ch2 = makeShardChannel('f2', {
      extMethodImpl: (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh) {
          return {
            sessionsRefreshed: 1,
            sessionsFailed: 0,
            configsRefreshed: 1,
            configsFailed: 0,
            reason: 'all',
          };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpReload) {
          return { accepted: true };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.userLanguage) {
          return { language: 'zh', sessions: 1, failed: 0 };
        }
        return { reloaded: true };
      },
    });
    const { bridge } = makeShardedBridge([ch1, ch2], {
      maxSessionsPerChild: 1,
    });

    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(bridge.liveChannelCount).toBe(2);

    await bridge.invokeWorkspaceCommand(
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      { cwd: WS_A },
    );
    expect(
      ch1.agent.extMethodCalls.some(
        (c) => c.method === SERVE_CONTROL_EXT_METHODS.workspaceReload,
      ),
    ).toBe(true);
    expect(
      ch2.agent.extMethodCalls.some(
        (c) => c.method === SERVE_CONTROL_EXT_METHODS.workspaceReload,
      ),
    ).toBe(true);

    const skillsRes = await bridge.invokeWorkspaceCommand(
      SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
      { reason: 'all' },
    );
    expect(skillsRes).toMatchObject({
      sessionsRefreshed: 2,
      configsRefreshed: 2,
    });

    await bridge.invokeWorkspaceCommand('qwen/permissions/setRules', {
      cwd: WS_A,
      scope: 'workspace',
      ruleType: 'allow',
      rules: [],
    });
    expect(
      ch1.agent.extMethodCalls.some(
        (c) => c.method === 'qwen/permissions/setRules',
      ),
    ).toBe(true);
    expect(
      ch2.agent.extMethodCalls.some(
        (c) =>
          c.method === SERVE_CONTROL_EXT_METHODS.workspaceChange &&
          c.params['kind'] === 'permissions' &&
          c.params['tightening'] === false,
      ),
    ).toBe(true);

    await bridge.reloadWorkspaceMcp();
    expect(
      ch1.agent.extMethodCalls.some(
        (c) => c.method === SERVE_CONTROL_EXT_METHODS.workspaceMcpReload,
      ),
    ).toBe(true);
    expect(
      ch2.agent.extMethodCalls.some(
        (c) => c.method === SERVE_CONTROL_EXT_METHODS.workspaceMcpReload,
      ),
    ).toBe(true);

    const langRes = await bridge.setUserLanguage({
      language: 'zh',
      syncOutputLanguage: true,
    });
    expect(langRes.sessions).toBe(2);
  });

  it.each([
    { entryIndex: undefined, primary: 'complete', sibling: 'complete' },
    { entryIndex: '*', primary: 'complete', sibling: 'complete' },
    { entryIndex: 'configured', primary: 'complete', sibling: 'complete' },
    { entryIndex: 'configured', primary: 'complete', sibling: 'older' },
    { entryIndex: 'configured', primary: 'connecting', sibling: 'complete' },
    { entryIndex: 'configured', primary: 'complete', sibling: 'connecting' },
    { entryIndex: 'configured', primary: 'complete', sibling: 'no match' },
    { entryIndex: 'configured', primary: 'partial', sibling: 'connecting' },
  ] as const)(
    'restarts $entryIndex with owner $primary and sibling $sibling',
    async ({ entryIndex, primary, sibling }) => {
      const method = SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart;
      const statusMethod = SERVE_STATUS_EXT_METHODS.workspaceMcp;
      const endpointId = 'a'.repeat(64);
      const restarted = { serverName: 'docs', restarted: true };
      const inFlight = {
        serverName: 'docs',
        restarted: false,
        skipped: true,
        reason: 'in_flight',
      };
      const partial = {
        serverName: 'docs',
        entries: [
          { entryIndex: 0, restarted: true },
          { entryIndex: 1, restarted: false },
        ],
      };
      const result =
        primary === 'connecting'
          ? inFlight
          : primary === 'partial'
            ? partial
            : restarted;
      const channels = ['first', 'second', 'third'].map((name) =>
        makeShardChannel(name, {
          extMethodImpl: (called, params) => {
            if (called === statusMethod) return { servers: [{ name }] };
            if (params['entryIndex'] === 'endpoint') {
              if (sibling === 'older') {
                throw RequestError.invalidParams(
                  undefined,
                  'Unknown restart selector',
                );
              }
              const outcome =
                sibling === 'no match'
                  ? { serverName: 'docs', entries: [] }
                  : sibling === 'connecting'
                    ? inFlight
                    : restarted;
              return { ...outcome, restartEndpointId: endpointId };
            }
            return {
              ...result,
              ...(params['includePrivateEndpoint'] === true
                ? { restartEndpointId: endpointId }
                : {}),
            };
          },
        }),
      );
      const { bridge } = makeShardedBridge(channels, {
        maxSessionsPerChild: 1,
      });
      for (let index = 0; index < channels.length; index++) {
        await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      }

      const status = await bridge.queryWorkspaceStatus(statusMethod, () =>
        createIdleWorkspaceMcpStatus(WS_A),
      );
      const owner = ['first', 'second', 'third'].indexOf(
        status.servers[0]!.name,
      );
      const selection = entryIndex === undefined ? {} : { entryIndex };
      const restart = bridge.invokeWorkspaceCommand(method, {
        serverName: 'docs',
        ...selection,
      });
      if (sibling === 'older' || primary === 'partial') {
        await expect(restart).rejects.toMatchObject({
          kind: 'mcpRestart',
          result,
          unacknowledgedChannelIds: {
            length: primary === 'partial' ? 1 : channels.length - 1,
          },
        });
      } else {
        await expect(restart).resolves.toEqual(
          sibling === 'connecting' ? inFlight : result,
        );
      }
      channels.forEach((channel, index) => {
        expect(
          channel.agent.extMethodCalls.filter((call) => call.method === method),
        ).toEqual([
          {
            method,
            params:
              entryIndex !== 'configured' || index === owner
                ? {
                    serverName: 'docs',
                    ...selection,
                    cwd: WS_A,
                    ...(entryIndex === 'configured'
                      ? { includePrivateEndpoint: true }
                      : {}),
                  }
                : {
                    serverName: 'docs',
                    entryIndex: 'endpoint',
                    endpointId,
                    cwd: WS_A,
                  },
          },
        ]);
      });
    },
  );

  it('automatically reaps an empty overflow shard after channelIdleTimeoutMs while keeping shard 1 alive', async () => {
    vi.useFakeTimers();
    const ch1 = makeShardChannel('i1');
    const ch2 = makeShardChannel('i2');
    const { bridge } = makeShardedBridge([ch1, ch2], {
      maxSessionsPerChild: 1,
      channelIdleTimeoutMs: 50,
    });

    const s1 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const s2 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(bridge.liveChannelCount).toBe(2);

    await bridge.closeSession(s2.sessionId);
    expect(ch2.killed).toBe(false);

    // Before idle timeout, shard 2 is also surfaced as an individually reclaimable idle candidate.
    const candidate = bridge.getIdleChannelCandidate!();
    expect(candidate).toBeDefined();

    await vi.advanceTimersByTimeAsync(50);
    expect(ch2.killed).toBe(true);
    expect(ch1.killed).toBe(false);
    expect(bridge.liveChannelCount).toBe(1);

    // Shard 1 remains fully functional.
    await expect(
      bridge.sendPrompt(s1.sessionId, {
        sessionId: s1.sessionId,
        prompt: [{ type: 'text', text: 'still working' }],
      }),
    ).resolves.toMatchObject({ stopReason: 'end_turn' });
  });

  it('falls back to a healthy shard when global capacity refuses a new child, but refuses fallback onto a quarantined shard', async () => {
    vi.useFakeTimers();
    const ch1 = makeShardChannel('c1');
    let spawns = 0;
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 10,
      maxSessionsPerChild: 1,
      channelFactory: async () => {
        spawns++;
        if (spawns === 1) return ch1.channel;
        throw new AcpChildCapacityExceededError(1, 1);
      },
    });
    bridges.push(bridge);

    const s1 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    // Second session attempts overflow, hits global capacity cap (1/1), and degrades gracefully onto healthy shard 1.
    const s2 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(spawns).toBe(2);
    expect(bridge.liveChannelCount).toBe(1);
    expect(ch1.agent.newSessionCalls).toHaveLength(2);
    expect(s1.sessionId).not.toBe(s2.sessionId);

    // Now test quarantined shard + capacity refused: must NOT fall back onto quarantined shard.
    const wedged = deferred<LoadSessionResponse>();
    const chBad = makeShardChannel('bad', {
      loadSessionImpl: () => wedged.promise,
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionClose
          ? { closed: true }
          : {},
    });
    let badSpawns = 0;
    const bridge2 = makeBridge({
      sessionScope: 'thread',
      maxSessions: 10,
      maxSessionsPerChild: 2,
      sessionRestoreTimeoutMs: 20,
      channelFactory: async () => {
        badSpawns++;
        if (badSpawns === 1) return chBad.channel;
        throw new AcpChildCapacityExceededError(1, 1);
      },
    });
    bridges.push(bridge2);

    await bridge2.spawnOrAttach({ workspaceCwd: WS_A });
    const timedOut = bridge2
      .loadSession({ sessionId: 'stuck', workspaceCwd: WS_A })
      .catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(20);
    expect(await timedOut).toBeInstanceOf(SessionRestoreTimeoutError);
    await vi.advanceTimersByTimeAsync(20);

    await expect(
      bridge2.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toBeInstanceOf(AcpChildCapacityExceededError);

    wedged.reject(new Error('cleanup'));
  });

  it('replays desired runtime MCP configuration onto later overflow shards before fresh sessions and stops after removal', async () => {
    const events: string[] = [];
    let primaryRemovalMisses = false;
    const makeRuntimeChannel = (tag: string) =>
      makeShardChannel(tag, {
        newSessionImpl: async () => {
          events.push(`new:${tag}`);
          return { sessionId: `${tag}-session` };
        },
        extMethodImpl: (method, params) => {
          if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd) {
            events.push(`add:${tag}:${String(params['name'])}`);
            return {
              name: params['name'],
              transport: 'stdio',
              replaced: true,
              shadowedSettings: false,
              toolCount: 1,
              originatorClientId: 'runtime-test',
            };
          }
          if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove) {
            events.push(`remove:${tag}:${String(params['name'])}`);
            if (tag === 'one' && primaryRemovalMisses) {
              return {
                name: params['name'],
                skipped: true,
                reason: 'not_present',
              };
            }
            return {
              name: params['name'],
              removed: true,
              wasShadowingSettings: false,
              originatorClientId: 'runtime-test',
            };
          }
          return {};
        },
      });
    const ch1 = makeRuntimeChannel('one');
    const ch2 = makeRuntimeChannel('two');
    const ch3 = makeRuntimeChannel('three');
    const ch4 = makeRuntimeChannel('four');
    const { bridge } = makeShardedBridge([ch1, ch2, ch3, ch4], {
      maxSessionsPerChild: 1,
    });

    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.addRuntimeMcpServer(
      'runtime-search',
      { command: 'runtime-search', args: [] },
      'runtime-test',
    );
    expect(events).toEqual(
      expect.arrayContaining([
        'add:one:runtime-search',
        'add:two:runtime-search',
      ]),
    );
    events.length = 0;

    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(events).toEqual(['add:three:runtime-search', 'new:three']);

    primaryRemovalMisses = true;
    const removal = await bridge.removeRuntimeMcpServer(
      'runtime-search',
      'runtime-test',
    );
    expect(removal).toMatchObject({ skipped: true, reason: 'not_present' });
    expect(events).toEqual(
      expect.arrayContaining([
        'remove:one:runtime-search',
        'remove:two:runtime-search',
        'remove:three:runtime-search',
      ]),
    );
    events.length = 0;

    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(events).toEqual(['new:four']);
  });

  it('synchronizes runtime MCP configuration before a cold restore on a new shard', async () => {
    const events: string[] = [];
    const makeRestoreRuntimeChannel = (tag: string) =>
      makeShardChannel(tag, {
        loadSessionImpl: async () => {
          events.push(`load:${tag}`);
          return {};
        },
        extMethodImpl: (method, params) => {
          if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd) {
            events.push(`add:${tag}:${String(params['name'])}`);
            return {
              name: params['name'],
              transport: 'stdio',
              replaced: false,
              shadowedSettings: false,
              toolCount: 1,
              originatorClientId: 'runtime-test',
            };
          }
          return {};
        },
      });
    const ch1 = makeRestoreRuntimeChannel('restore-existing');
    const ch2 = makeRestoreRuntimeChannel('restore-new');
    const { bridge } = makeShardedBridge([ch1, ch2], {
      maxSessionsPerChild: 1,
    });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.addRuntimeMcpServer(
      'runtime-restore',
      { command: 'runtime-restore', args: [] },
      'runtime-test',
    );
    expect(ch2.agent.extMethodCalls).toHaveLength(0);

    await bridge.loadSession({
      sessionId: 'persisted-runtime-session',
      workspaceCwd: WS_A,
    });
    // Presence-only assertions would stay green if the replay moved after the
    // restore, leaving the restored session without the server's tools. Pin the
    // arrival order on the new shard instead.
    expect(events).toEqual([
      'add:restore-existing:runtime-restore',
      'add:restore-new:runtime-restore',
      'load:restore-new',
    ]);
    expect(ch2.agent.loadSessionCalls.map((call) => call.sessionId)).toEqual([
      'persisted-runtime-session',
    ]);
  });

  it('coalesces preheat into a fresh session startup that already owns the first shard', async () => {
    const gate = deferred<void>();
    const ch = makeShardChannel('preheat');
    let spawns = 0;
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessionsPerChild: 1,
      channelFactory: async () => {
        spawns++;
        await gate.promise;
        return ch.channel;
      },
    });
    bridges.push(bridge);
    const spawning = bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await vi.waitFor(() => expect(spawns).toBe(1));
    const preheating = bridge.preheat({ keepAliveMs: 1000 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(spawns).toBe(1);
    gate.resolve();
    await Promise.all([spawning, preheating]);
    expect(spawns).toBe(1);
  });

  it('closes a failed branch restore on the actual overflow shard, not the prior primary', async () => {
    const ch1 = makeShardChannel('branch-source', {
      extMethodImpl: (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionBranch) {
          return { newSessionId: 'overflow-branch', title: 'Overflow branch' };
        }
        return {};
      },
    });
    const ch2 = makeShardChannel('branch-restore', {
      loadSessionImpl: async () => {
        throw new Error('synthetic partial restore failure');
      },
      extMethodImpl: (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          return { closed: true };
        }
        return {};
      },
    });
    const { bridge } = makeShardedBridge([ch1, ch2], {
      maxSessionsPerChild: 1,
    });
    const source = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await expect(bridge.branchSession(source.sessionId, {})).rejects.toThrow(
      'Internal error',
    );
    expect(ch2.agent.loadSessionCalls.map((call) => call.sessionId)).toEqual([
      'overflow-branch',
    ]);
    expect(
      ch2.agent.extMethodCalls.some(
        (call) =>
          call.method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
          call.params['sessionId'] === 'overflow-branch',
      ),
    ).toBe(true);
    expect(
      ch1.agent.extMethodCalls.some(
        (call) =>
          call.method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
          call.params['sessionId'] === 'overflow-branch',
      ),
    ).toBe(false);
  });

  it('converges directory, hook, and MCP mutations on every shard without replaying the persistence owner call', async () => {
    const makePermissionChannel = (tag: string) =>
      makeShardChannel(tag, {
        extMethodImpl: (method, params) => {
          if (method === SERVE_CONTROL_EXT_METHODS.workspaceDirectories) {
            return {
              primaryDirectory: WS_A,
              directories: [WS_A, '/srv/allowed'],
              changed: true,
            };
          }
          if (method === SERVE_CONTROL_EXT_METHODS.projectHooksApprove) {
            return { decision: params['decision'], reloaded: true };
          }
          if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpManage) {
            return {
              serverName: params['serverName'],
              action: params['action'],
              ok: true,
              changed: true,
            };
          }
          return {};
        },
      });
    const ch1 = makePermissionChannel('permission-one');
    const ch2 = makePermissionChannel('permission-two');
    const { bridge } = makeShardedBridge([ch1, ch2], {
      maxSessionsPerChild: 1,
    });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    await bridge.invokeWorkspaceCommand(
      SERVE_CONTROL_EXT_METHODS.workspaceDirectories,
      { action: 'remove', path: '/srv/revoked' },
    );
    expect(
      ch2.agent.extMethodCalls.some(
        (call) =>
          call.method === SERVE_CONTROL_EXT_METHODS.workspaceChange &&
          call.params['kind'] === 'directories' &&
          call.params['action'] === 'remove',
      ),
    ).toBe(true);
    expect(
      ch2.agent.extMethodCalls.some(
        (call) =>
          call.method === SERVE_CONTROL_EXT_METHODS.workspaceDirectories,
      ),
    ).toBe(false);

    await bridge.invokeWorkspaceCommand(
      SERVE_CONTROL_EXT_METHODS.projectHooksApprove,
      { cwd: WS_A, decision: 'reject' },
    );
    expect(
      ch2.agent.extMethodCalls.some(
        (call) =>
          call.method === SERVE_CONTROL_EXT_METHODS.projectHooksApprove &&
          call.params['decision'] === 'reject',
      ),
    ).toBe(true);

    await bridge.manageMcpServer('server-a', 'disable', 'sharding-test');
    expect(
      ch2.agent.extMethodCalls.some(
        (call) =>
          call.method === SERVE_CONTROL_EXT_METHODS.workspaceChange &&
          call.params['kind'] === 'mcpManage' &&
          call.params['action'] === 'disable',
      ),
    ).toBe(true);
  });

  it.each(['directories', 'hooks', 'mcp'])(
    'fails closed when a sibling does not acknowledge a security-relevant mutation (%s)',
    async (kind) => {
      const ch1 = makeShardChannel(`mutation-owner-${kind}`, {
        extMethodImpl: (method, params) => {
          if (method === SERVE_CONTROL_EXT_METHODS.workspaceDirectories) {
            return { directories: [WS_A], ...params };
          }
          if (method === SERVE_CONTROL_EXT_METHODS.projectHooksApprove) {
            return { decision: params['decision'], reloaded: true };
          }
          if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpManage) {
            return { serverName: 'server-a', action: 'disable', ok: true };
          }
          return {};
        },
      });
      const ch2 = makeShardChannel(`mutation-refused-${kind}`, {
        extMethodImpl: (method) => {
          if (
            method === SERVE_CONTROL_EXT_METHODS.workspaceChange ||
            method === SERVE_CONTROL_EXT_METHODS.projectHooksApprove
          ) {
            throw new Error('sibling refused the security mutation');
          }
          return {};
        },
      });
      const ch3 = makeShardChannel(`mutation-recovery-${kind}`);
      const { bridge, factory } = makeShardedBridge([ch1, ch2, ch3], {
        maxSessionsPerChild: 1,
      });
      const healthy = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });

      const mutation =
        kind === 'directories'
          ? bridge.invokeWorkspaceCommand(
              SERVE_CONTROL_EXT_METHODS.workspaceDirectories,
              { action: 'remove', path: '/srv/revoked' },
            )
          : kind === 'hooks'
            ? bridge.invokeWorkspaceCommand(
                SERVE_CONTROL_EXT_METHODS.projectHooksApprove,
                { cwd: WS_A, decision: 'reject' },
              )
            : bridge.manageMcpServer('server-a', 'disable', 'sharding-test');
      await expect(mutation).rejects.toBeInstanceOf(
        WorkspaceChangePartiallyAppliedError,
      );
      expect(ch2.killed).toBe(true);
      await expect(
        bridge.sendPrompt(healthy.sessionId, {
          sessionId: healthy.sessionId,
          prompt: [{ type: 'text', text: 'healthy shard survives' }],
        }),
      ).resolves.toMatchObject({ stopReason: 'end_turn' });
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(factory).toHaveBeenCalledTimes(3);
      expect(ch3.agent.newSessionCalls).toHaveLength(1);
    },
  );

  it.each(['skipped', 'error'])(
    'rejects fresh work when runtime MCP replay is %s and retries on the next attempt',
    async (failureMode) => {
      let firstAttempt = true;
      const ch1 = makeShardChannel('mcp-owner', {
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd
            ? {
                name: 'runtime-a',
                transport: 'stdio',
                replaced: false,
                shadowedSettings: false,
                toolCount: 1,
                originatorClientId: 'test',
              }
            : {},
      });
      const ch2 = makeShardChannel('mcp-replay', {
        extMethodImpl: (method) => {
          if (method !== SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd) {
            return {};
          }
          const fail = firstAttempt;
          firstAttempt = false;
          if (fail && failureMode === 'error') {
            throw new Error('runtime add transport failed');
          }
          if (fail) {
            // A hard skip (no soft reason) must stay fail-closed. The soft
            // reasons are covered by their own case below.
            return {
              name: 'runtime-a',
              skipped: true,
            };
          }
          return {
            name: 'runtime-a',
            transport: 'stdio',
            replaced: false,
            shadowedSettings: false,
            toolCount: 1,
            originatorClientId: 'test',
          };
        },
      });
      const ch3 = makeShardChannel('mcp-retry', {
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd
            ? {
                name: 'runtime-a',
                transport: 'stdio',
                replaced: false,
                shadowedSettings: false,
                toolCount: 1,
                originatorClientId: 'test',
              }
            : {},
      });
      const { bridge } = makeShardedBridge([ch1, ch2, ch3], {
        maxSessionsPerChild: 1,
      });
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.addRuntimeMcpServer(
        'runtime-a',
        { command: 'runtime-a' },
        'test',
      );
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow();
      expect(ch2.agent.newSessionCalls).toHaveLength(0);
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(ch3.agent.newSessionCalls).toHaveLength(1);
      expect(
        ch3.agent.extMethodCalls.filter(
          (call) =>
            call.method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd,
        ),
      ).toHaveLength(1);
    },
  );

  it('kills a sibling that refuses runtime MCP removal and never replays the deleted server', async () => {
    const ch1 = makeShardChannel('remove-owner', {
      extMethodImpl: (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd) {
          return {
            name: 'runtime-a',
            transport: 'stdio',
            replaced: false,
            shadowedSettings: false,
            toolCount: 1,
            originatorClientId: 'test',
          };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove) {
          return {
            name: 'runtime-a',
            removed: true,
            wasShadowingSettings: false,
            originatorClientId: 'test',
          };
        }
        return {};
      },
    });
    const ch2 = makeShardChannel('remove-refused', {
      extMethodImpl: (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd) {
          return {
            name: 'runtime-a',
            transport: 'stdio',
            replaced: false,
            shadowedSettings: false,
            toolCount: 1,
            originatorClientId: 'test',
          };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove) {
          throw new Error('runtime remove failed');
        }
        return {};
      },
    });
    const ch3 = makeShardChannel('remove-recovery');
    const { bridge } = makeShardedBridge([ch1, ch2, ch3], {
      maxSessionsPerChild: 1,
    });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.addRuntimeMcpServer(
      'runtime-a',
      { command: 'runtime-a' },
      'test',
    );
    await expect(
      bridge.removeRuntimeMcpServer('runtime-a', 'test'),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    expect(ch2.killed).toBe(true);
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(
      ch3.agent.extMethodCalls.some(
        (call) =>
          call.method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd,
      ),
    ).toBe(false);
  });

  it('aggregates provider/reload failure counts, skipped sessions, and warnings across shards', async () => {
    const ch1 = makeShardChannel('result-primary', {
      extMethodImpl: (method) => {
        if (
          method === SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload
        ) {
          return { configsRefreshed: 2, configsFailed: 0, errors: [] };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceReload) {
          return {
            sessionsRefreshed: 1,
            sessionsSkipped: [],
            warnings: ['primary'],
          };
        }
        return {};
      },
    });
    const ch2 = makeShardChannel('result-sibling', {
      extMethodImpl: (method) => {
        if (
          method === SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload
        ) {
          return {
            configsRefreshed: 1,
            configsFailed: 1,
            errors: ['sibling provider'],
          };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceReload) {
          return {
            sessionsRefreshed: 1,
            sessionsSkipped: ['busy-sibling'],
            warnings: ['sibling'],
          };
        }
        return {};
      },
    });
    const { bridge } = makeShardedBridge([ch1, ch2], {
      maxSessionsPerChild: 1,
    });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    const providers = await bridge.invokeWorkspaceCommand(
      SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
      { cwd: WS_A },
    );
    expect(providers).toMatchObject({
      configsRefreshed: 3,
      configsFailed: 1,
      errors: ['sibling provider'],
    });
    const reload = await bridge.invokeWorkspaceCommand(
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      { cwd: WS_A },
    );
    expect(reload).toMatchObject({
      sessionsRefreshed: 2,
      sessionsSkipped: ['busy-sibling'],
      warnings: ['primary', 'sibling'],
    });
  });

  it('does not replay a disabled runtime MCP server onto a new shard, and resumes after enable', async () => {
    const makeRuntimeCh = (tag: string) =>
      makeShardChannel(tag, {
        extMethodImpl: (method, params) => {
          if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd) {
            return {
              name: params['name'],
              transport: 'stdio',
              replaced: false,
              shadowedSettings: false,
              toolCount: 1,
              originatorClientId: 't',
            };
          }
          if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpManage) {
            return {
              serverName: params['serverName'],
              action: params['action'],
              ok: true,
            };
          }
          return {};
        },
      });
    const ch1 = makeRuntimeCh('disable-one');
    const ch2 = makeRuntimeCh('disable-two');
    const ch3 = makeRuntimeCh('disable-three');
    const { bridge } = makeShardedBridge([ch1, ch2, ch3], {
      maxSessionsPerChild: 1,
    });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.addRuntimeMcpServer('server-a', { command: 'a' }, 't');
    await bridge.manageMcpServer('server-a', 'disable', 't');

    // New shard must NOT try to add the disabled server (would be rejected and
    // poison fresh-session admission).
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(
      ch2.agent.extMethodCalls.filter(
        (call) =>
          call.method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd,
      ),
    ).toHaveLength(0);

    await bridge.manageMcpServer('server-a', 'enable', 't');
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(
      ch3.agent.extMethodCalls.filter(
        (call) =>
          call.method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd &&
          call.params['name'] === 'server-a',
      ),
    ).toHaveLength(1);
  });

  it('serializes a concurrent runtime MCP remove behind a slow add so the server is not resurrected', async () => {
    const addGate = deferred<void>();
    // Stateful child: the server only exists once the (slow) add lands, so a
    // remove that races ahead of it must observe `not_present`.
    let present = false;
    const ch1 = makeShardChannel('race-one', {
      extMethodImpl: (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd) {
          return addGate.promise.then(() => {
            present = true;
            return {
              name: params['name'],
              transport: 'stdio',
              replaced: false,
              shadowedSettings: false,
              toolCount: 1,
              originatorClientId: 't',
            };
          });
        }
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove) {
          if (!present) {
            return {
              name: params['name'],
              skipped: true,
              reason: 'not_present',
            };
          }
          present = false;
          return {
            name: params['name'],
            removed: true,
            wasShadowingSettings: false,
            originatorClientId: 't',
          };
        }
        return {};
      },
    });
    const ch2 = makeShardChannel('race-two');
    const { bridge } = makeShardedBridge([ch1, ch2], {
      maxSessionsPerChild: 1,
    });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    const addPromise = bridge.addRuntimeMcpServer(
      'server-a',
      { command: 'a' },
      't',
    );
    await Promise.resolve();
    await Promise.resolve();
    const removePromise = bridge.removeRuntimeMcpServer('server-a', 't');
    // Flush a macrotask so an unserialized remove would reach the child while
    // the add is still pending (present=false). A serialized remove stays
    // queued behind the add and only runs after addGate resolves below.
    await new Promise((resolve) => setTimeout(resolve, 0));
    addGate.resolve();
    await addPromise;
    const removeResult = await removePromise;
    // Remove ran after the add completed, so it actually removed the server
    // rather than returning `not_present` and letting the add resurrect it.
    expect(removeResult).toMatchObject({ removed: true });

    // A later shard must not replay the removed server.
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(
      ch2.agent.extMethodCalls.some(
        (call) =>
          call.method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd,
      ),
    ).toBe(false);
  });

  it('keeps desired state consistent when a disable fan-out partially fails, so a new shard is not poisoned', async () => {
    const okAdd = (params: Record<string, unknown>) => ({
      name: params['name'],
      transport: 'stdio',
      replaced: false,
      shadowedSettings: false,
      toolCount: 1,
      originatorClientId: 't',
    });
    const ch1 = makeShardChannel('pf-one', {
      extMethodImpl: (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd) {
          return okAdd(params);
        }
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpManage) {
          return {
            serverName: params['serverName'],
            action: params['action'],
            ok: true,
          };
        }
        return {};
      },
    });
    const ch2 = makeShardChannel('pf-two', {
      extMethodImpl: (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd) {
          return okAdd(params);
        }
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceChange) {
          throw new Error('sibling refused the disable');
        }
        return {};
      },
    });
    // A real child rejects adding an excluded server; if the disabled flag were
    // lost on the partial failure, replay here would throw and poison spawn.
    const ch3 = makeShardChannel('pf-three', {
      extMethodImpl: (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd) {
          throw new Error('InvalidMcpConfigError: server is excluded');
        }
        return {};
      },
    });
    const { bridge } = makeShardedBridge([ch1, ch2, ch3], {
      maxSessionsPerChild: 1,
    });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.addRuntimeMcpServer('server-a', { command: 'a' }, 't');
    await expect(
      bridge.manageMcpServer('server-a', 'disable', 't'),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    expect(ch2.killed).toBe(true);

    // Desired state must already record the disable, so the new shard skips
    // replay and the fresh session succeeds instead of being poisoned.
    await expect(
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toBeTruthy();
    expect(
      ch3.agent.extMethodCalls.some(
        (call) =>
          call.method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd,
      ),
    ).toBe(false);
  });

  it('does not head-of-line block a fresh session behind a hung MCP manage', async () => {
    const manageGate = deferred<void>();
    const ch1 = makeShardChannel('hol-one', {
      extMethodImpl: (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpManage) {
          return manageGate.promise.then(() => ({
            serverName: params['serverName'],
            action: params['action'],
            ok: true,
          }));
        }
        return {};
      },
    });
    const { bridge } = makeShardedBridge([ch1], {
      maxSessionsPerChild: 2,
    });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    const managePromise = bridge.manageMcpServer('server-x', 'approve', 't');
    await new Promise((resolve) => setTimeout(resolve, 0));

    let spawned = false;
    const spawnPromise = bridge
      .spawnOrAttach({ workspaceCwd: WS_A })
      .then((session) => {
        spawned = true;
        return session;
      });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(spawned).toBe(true);

    manageGate.resolve();
    await managePromise;
    await spawnPromise;
  });

  it('keeps desired state consistent when an enable fan-out partially fails, so a new shard replays the server', async () => {
    const okAdd = (params: Record<string, unknown>) => ({
      name: params['name'],
      transport: 'stdio',
      replaced: false,
      shadowedSettings: false,
      toolCount: 1,
      originatorClientId: 't',
    });
    let rejectChanges = false;
    const ch1 = makeShardChannel('en-one', {
      extMethodImpl: (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd) {
          return okAdd(params);
        }
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpManage) {
          return {
            serverName: params['serverName'],
            action: params['action'],
            ok: true,
          };
        }
        return {};
      },
    });
    const ch2 = makeShardChannel('en-two', {
      extMethodImpl: (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd) {
          return okAdd(params);
        }
        if (
          method === SERVE_CONTROL_EXT_METHODS.workspaceChange &&
          rejectChanges
        ) {
          throw new Error('sibling refused the enable');
        }
        return {};
      },
    });
    const ch3 = makeShardChannel('en-three', {
      extMethodImpl: (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd) {
          return okAdd(params);
        }
        return {};
      },
    });
    const { bridge } = makeShardedBridge([ch1, ch2, ch3], {
      maxSessionsPerChild: 1,
    });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.addRuntimeMcpServer('server-a', { command: 'a' }, 't');
    await bridge.manageMcpServer('server-a', 'disable', 't');

    rejectChanges = true;
    await expect(
      bridge.manageMcpServer('server-a', 'enable', 't'),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    expect(ch2.killed).toBe(true);

    // The enable must already be reflected in desired state, so the new shard
    // replays the server even though the fan-out partially failed.
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(
      ch3.agent.extMethodCalls.filter(
        (call) =>
          call.method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd &&
          call.params['name'] === 'server-a',
      ),
    ).toHaveLength(1);
  });

  it('retries a fresh create on another shard when the chosen shard closes mid-newSession', async () => {
    const ch1 = makeShardChannel('wedge-ok-one');
    // Faithful wedge: the child never answers and its transport closes, which
    // is what `raceChannelUnavailable` turns into BridgeChannelClosedError.
    const ch2 = makeShardChannel('wedge-bad', {
      newSessionImpl: () => new Promise<never>(() => {}),
    });
    const ch3 = makeShardChannel('wedge-ok-two');
    const { bridge, factory } = makeShardedBridge([ch1, ch2, ch3], {
      maxSessionsPerChild: 1,
    });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const second = bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await vi.waitFor(() => expect(ch2.agent.newSessionCalls).toHaveLength(1));
    ch2.crash();
    const created = await second;
    expect(created.sessionId).toBeTruthy();
    expect(factory).toHaveBeenCalledTimes(3);
    expect(ch3.agent.newSessionCalls).toHaveLength(1);
  });

  it('retries a wedged-shard create at most once', async () => {
    const hang = () => new Promise<never>(() => {});
    const ch1 = makeShardChannel('wedge-once-ok');
    const ch2 = makeShardChannel('wedge-once-bad', { newSessionImpl: hang });
    const ch3 = makeShardChannel('wedge-once-bad-2', { newSessionImpl: hang });
    const { bridge, factory } = makeShardedBridge([ch1, ch2, ch3], {
      maxSessionsPerChild: 1,
    });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const second = bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const outcome = second.then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(ch2.agent.newSessionCalls).toHaveLength(1));
    ch2.crash();
    await vi.waitFor(() => expect(ch3.agent.newSessionCalls).toHaveLength(1));
    ch3.crash();
    expect(await outcome).toBeInstanceOf(BridgeChannelClosedError);
    expect(factory).toHaveBeenCalledTimes(3);
  });

  it('does not retry a closed-channel create when sharding is disabled', async () => {
    const ch1 = makeShardChannel('legacy-closed', {
      newSessionImpl: () => new Promise<never>(() => {}),
    });
    let spawns = 0;
    const bridge = makeBridge({
      sessionScope: 'thread',
      channelFactory: async () => {
        spawns++;
        return ch1.channel;
      },
    });
    bridges.push(bridge);
    const first = bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const outcome = first.then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(ch1.agent.newSessionCalls).toHaveLength(1));
    ch1.crash();
    expect(await outcome).toBeInstanceOf(BridgeChannelClosedError);
    expect(spawns).toBe(1);
  });

  it('restores the standalone trust token when retrying a wedged-shard create', async () => {
    const ch1 = makeShardChannel('standalone-ok-one');
    const ch2 = makeShardChannel('standalone-wedge', {
      newSessionImpl: () => new Promise<never>(() => {}),
    });
    const ch3 = makeShardChannel('standalone-ok-two');
    const { bridge, factory } = makeShardedBridge([ch1, ch2, ch3], {
      maxSessionsPerChild: 1,
    });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const pending = bridge.spawnStandaloneSession({
      workspaceCwd: WS_A,
      sessionId: 'standalone-wedge-retry',
    });
    await vi.waitFor(() => expect(ch2.agent.newSessionCalls).toHaveLength(1));
    ch2.crash();
    const created = await pending;
    // The reserved `standalone` source must still be admitted on the retry.
    // Without the trust-token refill the bridge rejects it as a reserved
    // source, which the standalone service escalates to a terminal quarantine.
    expect(created.sessionId).toBeTruthy();
    expect(factory).toHaveBeenCalledTimes(3);
    expect(ch3.agent.newSessionCalls).toHaveLength(1);
  });

  it('retries an anonymous create whose first attempt was abandoned on a wedged shard', async () => {
    vi.useFakeTimers();
    try {
      const ch1 = makeShardChannel('abandon-ok');
      const ch2 = makeShardChannel('abandon-hang', {
        newSessionImpl: () => new Promise<never>(() => {}),
      });
      const ch3 = makeShardChannel('abandon-retry-ok');
      const { bridge, factory } = makeShardedBridge([ch1, ch2, ch3], {
        maxSessionsPerChild: 1,
        initializeTimeoutMs: 50,
      });
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      // At the shipped default the init timer fires long before sharded
      // liveness detects the wedge, so the attempt is abandoned. The anonymous
      // shape must still retry: the abandoned shard is excluded from selection
      // by its unsettled abandoned newSession, and the retry takes its own
      // admission slot.
      const pending = bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const outcome = pending.then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(80);
      expect(await outcome).toBeUndefined();
      expect(factory).toHaveBeenCalledTimes(3);
      expect(ch3.agent.newSessionCalls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry an abandoned attempt that carries a requested sessionId', async () => {
    vi.useFakeTimers();
    try {
      const ch1 = makeShardChannel('abandon-id-ok');
      const ch2 = makeShardChannel('abandon-id-hang', {
        newSessionImpl: () => new Promise<never>(() => {}),
      });
      const { bridge, factory } = makeShardedBridge([ch1, ch2], {
        maxSessionsPerChild: 1,
        initializeTimeoutMs: 50,
      });
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      // The requested-id reservation is released only at settlement, so an
      // in-bridge retry would just hit RestoreInProgressError.
      const pending = bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionId: 'abandon-requested-id',
      });
      const outcome = pending.then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(80);
      expect(await outcome).toBeInstanceOf(Error);
      expect(factory).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry a wedged-shard create once shutdown has started', async () => {
    let signalSpawnEntered!: () => void;
    const spawnEntered = new Promise<void>((resolve) => {
      signalSpawnEntered = resolve;
    });
    const ch1 = makeShardChannel('shutdown-one', {
      newSessionImpl: () => {
        signalSpawnEntered();
        return new Promise<never>(() => {});
      },
    });
    const { bridge, factory } = makeShardedBridge([ch1], {
      maxSessionsPerChild: 2,
    });
    // Count re-entry, not just factory calls: admission already refuses a
    // create while shutting down, so a retry that re-enters and is refused
    // there would leave the factory count unchanged and hide the missing gate.
    let entries = 0;
    const original = bridge.spawnOrAttach.bind(bridge);
    bridge.spawnOrAttach = ((req: Parameters<typeof original>[0]) => {
      entries += 1;
      return original(req);
    }) as typeof bridge.spawnOrAttach;
    const outcome = bridge.spawnOrAttach({ workspaceCwd: WS_A }).then(
      () => undefined,
      (error: unknown) => error,
    );
    await spawnEntered;
    const shutdown = bridge.shutdown();
    expect(await outcome).toBeInstanceOf(Error);
    await shutdown.catch(() => undefined);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(entries).toBe(1);
  });

  it('does not head-of-line block a brand-new shard when there is nothing to replay', async () => {
    const gate = deferred<void>();
    let signalManageEntered!: () => void;
    const manageEntered = new Promise<void>((resolve) => {
      signalManageEntered = resolve;
    });
    const ch1 = makeShardChannel('hol-one', {
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpManage) {
          signalManageEntered();
          await gate.promise;
          return { serverName: 'x', action: 'disable', ok: true };
        }
        return {};
      },
    });
    const ch2 = makeShardChannel('hol-two');
    const { bridge } = makeShardedBridge([ch1, ch2], {
      maxSessionsPerChild: 1,
    });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const manage = bridge.manageMcpServer('x', 'disable', 't');
    await manageEntered;
    // No runtime server was ever added, so the new shard has nothing to
    // replay and must not queue behind the unrelated hung manage.
    const create = bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const raced = await Promise.race([
      create.then(
        () => 'created',
        () => 'failed',
      ),
      new Promise((resolve) => setTimeout(() => resolve('blocked'), 300)),
    ]);
    expect(raced).toBe('created');
    gate.resolve();
    await manage;
  });

  it('publishes mcp_server_changed even when a sibling refuses the manage fan-out', async () => {
    const okManage = (params: Record<string, unknown>) => ({
      serverName: params['serverName'],
      action: params['action'],
      ok: true,
    });
    const ch1 = makeShardChannel('pub-one', {
      extMethodImpl: (method, params) =>
        method === SERVE_CONTROL_EXT_METHODS.workspaceMcpManage
          ? okManage(params)
          : {},
    });
    const ch2 = makeShardChannel('pub-two', {
      extMethodImpl: (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceChange) {
          throw new Error('sibling refused the manage');
        }
        return {};
      },
    });
    const { bridge } = makeShardedBridge([ch1, ch2], {
      maxSessionsPerChild: 1,
    });
    const first = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const events: Array<{ type?: string }> = [];
    const collect = (async () => {
      for await (const event of bridge.subscribeEvents(first.sessionId)) {
        events.push(event as { type?: string });
      }
    })();
    await expect(
      bridge.manageMcpServer('server-a', 'disable', 't'),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    await vi.waitFor(() =>
      expect(events.some((e) => e.type === 'mcp_server_changed')).toBe(true),
    );
    void collect;
  });

  it('publishes mcp_server_removed and clears bookkeeping even when a sibling refuses the removal', async () => {
    const okAdd = (params: Record<string, unknown>) => ({
      name: params['name'],
      transport: 'stdio',
      replaced: false,
      shadowedSettings: false,
      toolCount: 1,
      originatorClientId: 't',
    });
    let refuseRemoval = false;
    const ch1 = makeShardChannel('rm-one', {
      extMethodImpl: (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd) {
          return okAdd(params);
        }
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove) {
          return {
            name: params['name'],
            removed: true,
            wasShadowingSettings: false,
            originatorClientId: 't',
          };
        }
        return {};
      },
    });
    const ch2 = makeShardChannel('rm-two', {
      extMethodImpl: (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd) {
          return okAdd(params);
        }
        if (
          method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove &&
          refuseRemoval
        ) {
          throw new Error('sibling refused the removal');
        }
        return {};
      },
    });
    const { bridge } = makeShardedBridge([ch1, ch2], {
      maxSessionsPerChild: 1,
    });
    const first = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.addRuntimeMcpServer('server-r', { command: 'r' }, 't');
    const events: Array<{ type?: string }> = [];
    const collect = (async () => {
      for await (const event of bridge.subscribeEvents(first.sessionId)) {
        events.push(event as { type?: string });
      }
    })();
    refuseRemoval = true;
    await expect(
      bridge.removeRuntimeMcpServer('server-r', 't'),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    await vi.waitFor(() =>
      expect(events.some((e) => e.type === 'mcp_server_removed')).toBe(true),
    );
    expect(bridge.hasRuntimeMcpServers()).toBe(false);
    void collect;
  });

  it.each(['succeeded', 'failed', 'cleared', 'unknown', 'legacy'])(
    'reconciles siblings only for a scoped OAuth success, with outcome %s',
    async (terminal) => {
      let state: string | undefined = 'pending';
      const endpointId = 'a'.repeat(64);
      const release = vi.fn();
      const ch1 = makeShardChannel('oauth-one', {
        extMethodImpl: (method, params) => {
          if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpManage) {
            expect(params['includePrivateOAuth']).toBe(true);
            return {
              serverName: params['serverName'],
              action: params['action'],
              ok: true,
              pending: true,
              ...(terminal !== 'legacy'
                ? { oauthAttemptId: 'oauth-attempt' }
                : {}),
            };
          }
          if (method === SERVE_STATUS_EXT_METHODS.workspaceMcp) {
            return {
              // Deliberately project a different endpoint's state from this row.
              servers: [
                {
                  name: 'server-oauth',
                  mcpStatus: 'disconnected',
                  authenticationState:
                    terminal === 'legacy' ? state : 'succeeded',
                },
              ],
              ...(params['oauthAttemptIds'] && state !== 'unknown'
                ? {
                    oauthOutcomes:
                      state === 'cleared'
                        ? []
                        : [
                            {
                              id: 'different-attempt',
                              state: 'succeeded',
                              endpointId: 'b'.repeat(64),
                            },
                            { id: 'oauth-attempt', state, endpointId },
                          ],
                  }
                : {}),
            };
          }
          return {};
        },
      });
      const ch2 = makeShardChannel('oauth-two');
      const { bridge } = makeShardedBridge([ch1, ch2], {
        maxSessionsPerChild: 1,
        acquireMcpAuthentication: () => release,
      });
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const siblingChanges = () =>
        ch2.agent.extMethodCalls.filter(
          (call) => call.method === SERVE_CONTROL_EXT_METHODS.workspaceChange,
        );
      const result = await bridge.manageMcpServer(
        'server-oauth',
        'authenticate',
        't',
      );
      expect(result).not.toHaveProperty('oauthAttemptId');
      expect(siblingChanges()).toHaveLength(0);
      expect(release).not.toHaveBeenCalled();
      state = terminal === 'legacy' ? undefined : terminal;
      const read = () =>
        bridge.queryWorkspaceStatus(SERVE_STATUS_EXT_METHODS.workspaceMcp, () =>
          createIdleWorkspaceMcpStatus(WS_A),
        );
      expect(await read()).not.toHaveProperty('oauthOutcomes');
      await read();
      expect(release).toHaveBeenCalledTimes(terminal === 'unknown' ? 0 : 1);
      if (terminal === 'succeeded') {
        expect(siblingChanges()).toEqual([
          expect.objectContaining({
            params: expect.objectContaining({
              kind: 'mcpOAuth',
              action: 'authenticate',
              endpointId,
              serverName: 'server-oauth',
            }),
          }),
        ]);
      } else {
        expect(siblingChanges()).toHaveLength(0);
      }
    },
  );

  it.each([
    { changed: true, endpointId: 'a'.repeat(64), expectChange: true },
    { changed: false, endpointId: 'a'.repeat(64), expectChange: true },
    { changed: false, endpointId: null, expectChange: false },
    { changed: false, endpointId: undefined, expectChange: false },
    { changed: true, endpointId: undefined, expectChange: false },
    { changed: true, endpointId: null, expectChange: false },
    {
      changed: true,
      endpointId: 'a'.repeat(64),
      expectChange: true,
      refreshFails: true,
    },
  ])(
    'reconciles OAuth Clear when the child reports an endpoint ID ($changed, $endpointId, status fails=$refreshFails)',
    async ({ changed, endpointId, expectChange, refreshFails }) => {
      let cleared = false;
      const ch1 = makeShardChannel('oauth-clear', {
        extMethodImpl: (method, params) => {
          if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpManage) {
            cleared = changed;
            return {
              serverName: params['serverName'],
              action: params['action'],
              ok: true,
              changed,
              oauthEndpointId: endpointId,
            };
          }
          if (
            cleared &&
            refreshFails &&
            method === SERVE_STATUS_EXT_METHODS.workspaceMcp
          ) {
            throw new RequestError(-32099, 'MCP status unavailable');
          }
          return { servers: [] };
        },
      });
      const ch2 = makeShardChannel('older-child', {
        extMethodImpl: (method) => {
          if (method === SERVE_CONTROL_EXT_METHODS.workspaceChange) {
            throw new Error('Unsupported workspace change kind');
          }
          return {};
        },
      });
      const { bridge } = makeShardedBridge([ch1, ch2], {
        maxSessionsPerChild: 1,
      });
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const manage = bridge.manageMcpServer('server-oauth', 'clear-auth', 't');
      if (refreshFails) {
        await expect(manage).rejects.toThrow('MCP status unavailable');
      } else {
        const result = await manage;
        expect(result).not.toHaveProperty('oauthEndpointId');
        expect(result.changed).toBe(changed || expectChange);
        expect(result.messages).toEqual(
          (changed || endpointId !== undefined) && endpointId !== null
            ? [expect.stringContaining('Other sessions may still be connected')]
            : undefined,
        );
      }
      const changes = ch2.agent.extMethodCalls.filter(
        (call) => call.method === SERVE_CONTROL_EXT_METHODS.workspaceChange,
      );
      expect(changes).toEqual(
        expectChange
          ? [
              expect.objectContaining({
                params: expect.objectContaining({
                  kind: 'mcpOAuth',
                  action: 'clear-auth',
                  endpointId,
                  serverName: 'server-oauth',
                }),
              }),
            ]
          : [],
      );
      expect(bridge.liveChannelCount).toBe(2);
    },
  );

  it('stamps an overflowing create as spawned_on_request, not reused', async () => {
    const spans: Array<{
      operation: string;
      attributes: Record<string, unknown>;
    }> = [];
    const stack: Array<Record<string, unknown>> = [];
    const telemetry = {
      captureContext: () => undefined,
      runWithContext: async (_captured: unknown, fn: () => Promise<unknown>) =>
        fn(),
      withSpan: async (
        operation: string,
        attributes: Record<string, unknown>,
        fn: () => Promise<unknown>,
      ) => {
        const record = { operation, attributes: { ...attributes } };
        spans.push(record);
        stack.push(record.attributes);
        try {
          return await fn();
        } finally {
          stack.pop();
        }
      },
      setActiveSpanAttributes: (attributes: Record<string, unknown>) => {
        const top = stack[stack.length - 1];
        if (top) Object.assign(top, attributes);
      },
      event: () => {},
      injectPromptContext: <T extends object>(value: T) => value,
    };
    const ch1 = makeShardChannel('span-one');
    const ch2 = makeShardChannel('span-two');
    const { bridge } = makeShardedBridge([ch1, ch2], {
      maxSessionsPerChild: 2,
      telemetry: telemetry as never,
    });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const newSpans = spans.filter((s) => s.operation === 'session.new');
    expect(newSpans).toHaveLength(3);
    expect(newSpans[1]!.attributes['qwen-code.daemon.channel.path']).toBe(
      'reused',
    );
    // The primary is at cap, so the third create spawns a shard. Deriving the
    // attribute before acquisition would stamp the most expensive path as the
    // cheapest one.
    expect(newSpans[2]!.attributes['qwen-code.daemon.channel.path']).toBe(
      'spawned_on_request',
    );
  });

  it('lets a coalesced caller observe the wedged-shard retry', async () => {
    const ch1 = makeShardChannel('coal-bad', {
      newSessionImpl: () => new Promise<never>(() => {}),
    });
    const ch2 = makeShardChannel('coal-ok');
    const { bridge } = makeShardedBridge([ch1, ch2], {
      maxSessionsPerChild: 1,
      sessionScope: 'single',
    });
    const owner = bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await vi.waitFor(() => expect(ch1.agent.newSessionCalls).toHaveLength(1));
    const coalesced = bridge.spawnOrAttach({ workspaceCwd: WS_A });
    ch1.crash();
    const [a, b] = await Promise.all([owner, coalesced]);
    // The owner retries after the stored promise settles; a coalesced caller
    // awaiting that promise must see the retried session, not the original
    // channel-closed rejection for a workspace whose session now exists.
    expect(a.sessionId).toBe(b.sessionId);
    expect(ch2.agent.newSessionCalls).toHaveLength(1);
  });

  it('keeps creating sessions when a shard soft-skips the runtime MCP replay', async () => {
    const okAdd = (params: Record<string, unknown>) => ({
      name: params['name'],
      transport: 'stdio',
      replaced: false,
      shadowedSettings: false,
      toolCount: 1,
      originatorClientId: 'test',
    });
    const ch1 = makeShardChannel('soft-owner', {
      extMethodImpl: (method, params) =>
        method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd
          ? okAdd(params)
          : {},
    });
    const ch2 = makeShardChannel('soft-shard', {
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd
          ? { name: 'runtime-a', skipped: true, reason: 'budget_warning_only' }
          : {},
    });
    const { bridge } = makeShardedBridge([ch1, ch2], {
      maxSessionsPerChild: 2,
      channelIdleTimeoutMs: 60_000,
    });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.addRuntimeMcpServer('runtime-a', { command: 'a' }, 'test');
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    // The direct-add path treats this reason as a soft refusal. Throwing here
    // would fail every later create on this shard identically, with nothing
    // marking it ineligible and the idle timer cancelled by each reservation.
    const third = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const fourth = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(third.sessionId).toBeTruthy();
    expect(fourth.sessionId).toBeTruthy();
    expect(ch2.agent.newSessionCalls.length).toBeGreaterThanOrEqual(2);
  });

  it('publishes mcp_server_removed when the primary reports not_present but a desired config was removed', async () => {
    const okAdd = (params: Record<string, unknown>) => ({
      name: params['name'],
      transport: 'stdio',
      replaced: false,
      shadowedSettings: false,
      toolCount: 1,
      originatorClientId: 't',
    });
    const ch1 = makeShardChannel('np-one', {
      extMethodImpl: (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd) {
          return okAdd(params);
        }
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove) {
          return { name: params['name'], skipped: true, reason: 'not_present' };
        }
        return {};
      },
    });
    const { bridge } = makeShardedBridge([ch1], { maxSessionsPerChild: 2 });
    const first = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.addRuntimeMcpServer('server-np', { command: 'n' }, 't');
    const events: Array<{ type?: string }> = [];
    const collect = (async () => {
      for await (const event of bridge.subscribeEvents(first.sessionId)) {
        events.push(event as { type?: string });
      }
    })();
    await bridge.removeRuntimeMcpServer('server-np', 't');
    // A workspace-level removal did happen even though the child no longer had
    // the server, so clients must not keep rendering it.
    await vi.waitFor(() =>
      expect(events.some((e) => e.type === 'mcp_server_removed')).toBe(true),
    );
    void collect;
  });
});
