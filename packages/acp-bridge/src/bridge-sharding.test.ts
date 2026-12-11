/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LoadSessionResponse } from '@agentclientprotocol/sdk';
import {
  AcpChildCapacityExceededError,
  RestoreInProgressError,
} from './bridgeErrors.js';
import type { AcpSessionBridge } from './bridgeTypes.js';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
  SessionRestoreTimeoutError,
} from './status.js';
import {
  makeBridge,
  makeChannel,
  WS_A,
  type ChannelHandle,
} from './internal/testUtils.js';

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

    const skillsRes = await bridge.invokeWorkspaceCommand<{
      sessionsRefreshed: number;
      configsRefreshed: number;
    }>(SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh, { reason: 'all' });
    expect(skillsRes.sessionsRefreshed).toBe(2);
    expect(skillsRes.configsRefreshed).toBe(2);

    await bridge.invokeWorkspaceCommand('qwen/permissions/setRules', {
      scope: 'workspace',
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
});
