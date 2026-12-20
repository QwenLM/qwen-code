/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  LoadSessionResponse,
  NewSessionResponse,
  PromptResponse,
} from '@agentclientprotocol/sdk';
import {
  SESSION_EXECUTION_ENGINE_META_KEY,
  type BridgeTelemetry,
} from '../../bridgeOptions.js';
import type { AcpSessionBridge } from '../../bridgeTypes.js';
import {
  BridgeChannelQuarantinedError,
  SessionNotFoundError,
} from '../../bridgeErrors.js';
import {
  canClearWorkspaceChangeQuarantine,
  type ChannelQuarantineSubject,
} from '../../channel-quarantine.js';
import { SERVE_CONTROL_EXT_METHODS } from '../../status.js';
import { makeBridge, makeChannel, WS_A } from '../../internal/testUtils.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function makeTelemetryRecorder() {
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const telemetry: BridgeTelemetry = {
    captureContext: () => undefined,
    runWithContext: (_ctx, fn) => fn(),
    withSpan: (_op, _attrs, fn) => fn(),
    event: (name, attrs) => {
      events.push({ name, attrs: { ...(attrs ?? {}) } });
    },
    injectPromptContext: (request) => request,
  };
  const named = (suffix: string) =>
    events.filter((e) => e.name === `channel.quarantine.${suffix}`);
  return { telemetry, events, named };
}

const promptReq = (sessionId: string, text: string) => ({
  sessionId,
  prompt: [{ type: 'text' as const, text }],
});

describe('single-factory channel quarantine drain and diagnostics', () => {
  const bridges: AcpSessionBridge[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (bridges.length > 0) {
      const bridge = bridges.pop()!;
      await bridge.shutdown().catch(() => undefined);
    }
  });

  it('recycles a channel stuck in restore_settlement_overdue at the drain deadline and recovers fresh session operations', async () => {
    vi.useFakeTimers();
    const stuckLoad = deferred<LoadSessionResponse>();
    const activeTurn = deferred<PromptResponse>();
    const first = makeChannel({
      loadSessionImpl: () => stuckLoad.promise,
      promptImpl: () => activeTurn.promise,
    });
    const second = makeChannel({
      newSessionImpl: (_req, agent) => ({
        sessionId: `fresh-${agent.newSessionCalls.length}`,
      }),
      loadSessionImpl: () => ({}),
      resumeSessionImpl: () => ({}),
    });
    let spawns = 0;
    const quarantine = makeTelemetryRecorder();
    const bridge = makeBridge({
      channelFactory: async () =>
        spawns++ === 0 ? first.channel : second.channel,
      sessionScope: 'thread',
      sessionRestoreTimeoutMs: 50,
      quarantineDrainTimeoutMs: 1_000,
      telemetry: quarantine.telemetry,
    });
    bridges.push(bridge);

    const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const restoreCall = bridge.loadSession({
      sessionId: 'wedged-restore',
      workspaceCwd: WS_A,
    });
    await Promise.all([
      expect(restoreCall).rejects.toThrow('timed out'),
      vi.advanceTimersByTimeAsync(50),
    ]);

    // Cross the settlement grace window (equals sessionRestoreTimeoutMs = 50ms).
    await vi.advanceTimersByTimeAsync(50);

    // Fresh create, load, and resume are all refused with 503-mapped error.
    await expect(
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({
      name: 'BridgeChannelQuarantinedError',
      reason: 'restore_settlement_overdue',
    });
    await expect(
      bridge.loadSession({ sessionId: 'other-load', workspaceCwd: WS_A }),
    ).rejects.toBeInstanceOf(BridgeChannelQuarantinedError);
    await expect(
      bridge.resumeSession({ sessionId: 'other-resume', workspaceCwd: WS_A }),
    ).rejects.toBeInstanceOf(BridgeChannelQuarantinedError);

    // Diagnostics surface the quarantined channel with its exact drain deadline.
    const reported = bridge.getQuarantinedChannels?.() ?? [];
    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({
      reason: 'restore_settlement_overdue',
      exitUnverified: false,
    });
    expect(reported[0]!.startedAt).toEqual(expect.any(Number));
    expect(reported[0]!.drainDeadlineAt).toBe(reported[0]!.startedAt! + 1_000);
    expect(reported[0]!.executionEngine).toBeUndefined();
    expect(bridge.getDaemonStatusSnapshot().quarantinedChannels).toEqual(
      reported,
    );
    expect(quarantine.named('started')).toHaveLength(1);

    // Existing sibling can still run a prompt before the drain deadline.
    const siblingPrompt = bridge.sendPrompt(
      sibling.sessionId,
      promptReq(sibling.sessionId, 'still working'),
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(first.killed).toBe(false);
    expect(first.agent.cancelCalls).toHaveLength(0);

    // Reaching the drain deadline cancels the unsettled sibling and kills the channel.
    const promptError = siblingPrompt.catch((err) => err);
    await vi.advanceTimersByTimeAsync(500);
    expect(quarantine.named('deadline')).toEqual([
      expect.objectContaining({
        attrs: expect.objectContaining({
          'qwen-code.daemon.acp_channel.unsettled_session_count': 1,
        }),
      }),
    ]);
    expect(quarantine.named('ended')).toHaveLength(1);
    expect(first.killed).toBe(true);
    await promptError;
    expect(() => bridge.getSessionSummary(sibling.sessionId)).toThrow(
      SessionNotFoundError,
    );

    // Diagnostics clear and all fresh operations succeed on the replacement channel.
    expect(bridge.getQuarantinedChannels?.()).toEqual([]);
    expect(
      bridge.getDaemonStatusSnapshot().quarantinedChannels,
    ).toBeUndefined();
    await expect(
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ sessionId: 'fresh-1' });
    await expect(
      bridge.loadSession({ sessionId: 'other-load', workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ sessionId: 'other-load' });
    await expect(
      bridge.resumeSession({ sessionId: 'other-resume', workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ sessionId: 'other-resume' });
  });

  it('cancels the drain timer and clears diagnostics when an overdue restore settles cleanly before the deadline', async () => {
    vi.useFakeTimers();
    const lateRestore = deferred<LoadSessionResponse>();
    const channel = makeChannel({
      loadSessionImpl: () => lateRestore.promise,
      extMethodImpl: () => ({ closed: true }),
    });
    const quarantine = makeTelemetryRecorder();
    const bridge = makeBridge({
      channelFactory: async () => channel.channel,
      sessionScope: 'thread',
      sessionRestoreTimeoutMs: 50,
      quarantineDrainTimeoutMs: 1_000,
      channelIdleTimeoutMs: 60_000,
      telemetry: quarantine.telemetry,
    });
    bridges.push(bridge);

    const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await Promise.all([
      expect(
        bridge.loadSession({ sessionId: 'slow-load', workspaceCwd: WS_A }),
      ).rejects.toThrow('timed out'),
      vi.advanceTimersByTimeAsync(50),
    ]);
    await vi.advanceTimersByTimeAsync(50);
    expect(bridge.getQuarantinedChannels?.()).toHaveLength(1);
    expect(quarantine.named('started')).toHaveLength(1);

    // Settle cleanly halfway to the deadline.
    await vi.advanceTimersByTimeAsync(400);
    lateRestore.resolve({});
    await vi.advanceTimersByTimeAsync(0);

    expect(quarantine.named('cleared')).toHaveLength(1);
    expect(bridge.getQuarantinedChannels?.()).toEqual([]);
    expect(
      bridge.getDaemonStatusSnapshot().quarantinedChannels,
    ).toBeUndefined();

    // Advancing well past the original 1_000ms deadline must NOT kill the recovered channel.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(channel.killed).toBe(false);
    expect(quarantine.named('deadline')).toEqual([]);
    expect(bridge.getSessionSummary(sibling.sessionId).sessionId).toBe(
      sibling.sessionId,
    );
    await expect(
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ workspaceCwd: WS_A });
  });

  it('cancels the drain timer when an overdue newSession settles cleanly before the deadline', async () => {
    vi.useFakeTimers();
    const lateNew = deferred<NewSessionResponse>();
    const channel = makeChannel({
      newSessionImpl: (_req, agent) =>
        agent.newSessionCalls.length === 2
          ? lateNew.promise
          : { sessionId: `sess-${agent.newSessionCalls.length}` },
      extMethodImpl: () => ({ closed: true }),
    });
    const quarantine = makeTelemetryRecorder();
    const bridge = makeBridge({
      channelFactory: async () => channel.channel,
      sessionScope: 'thread',
      initializeTimeoutMs: 50,
      quarantineDrainTimeoutMs: 1_000,
      telemetry: quarantine.telemetry,
    });
    bridges.push(bridge);

    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await Promise.all([
      expect(bridge.spawnOrAttach({ workspaceCwd: WS_A })).rejects.toThrow(
        'timed out',
      ),
      vi.advanceTimersByTimeAsync(50),
    ]);
    await vi.advanceTimersByTimeAsync(50);
    expect(bridge.getQuarantinedChannels?.()).toEqual([
      expect.objectContaining({ reason: 'new_session_settlement_overdue' }),
    ]);

    lateNew.resolve({ sessionId: 'late-new' });
    await vi.advanceTimersByTimeAsync(0);
    expect(quarantine.named('cleared')).toHaveLength(1);
    expect(bridge.getQuarantinedChannels?.()).toEqual([]);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(channel.killed).toBe(false);
    expect(quarantine.named('deadline')).toEqual([]);
  });

  it('surfaces channel_exit_unverified and blocks replacement until registryReleased resolves after deadline termination', async () => {
    vi.useFakeTimers();
    const stuckLoad = deferred<LoadSessionResponse>();
    const released = deferred<void>();
    const first = makeChannel({
      loadSessionImpl: () => stuckLoad.promise,
    });
    first.channel.registryReleased = released.promise;
    const second = makeChannel({
      newSessionImpl: () => ({ sessionId: 'after-release' }),
    });
    let spawns = 0;
    const quarantine = makeTelemetryRecorder();
    const bridge = makeBridge({
      channelFactory: async () =>
        spawns++ === 0 ? first.channel : second.channel,
      sessionScope: 'thread',
      sessionRestoreTimeoutMs: 50,
      quarantineDrainTimeoutMs: 1_000,
      telemetry: quarantine.telemetry,
    });
    bridges.push(bridge);

    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await Promise.all([
      expect(
        bridge.loadSession({ sessionId: 'wedged', workspaceCwd: WS_A }),
      ).rejects.toThrow('timed out'),
      vi.advanceTimersByTimeAsync(50),
    ]);
    await vi.advanceTimersByTimeAsync(50);

    // Hit the drain deadline: channel exits, but registryReleased is still pending.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(first.killed).toBe(true);
    expect(bridge.getWorkspaceRuntimeLifecycleSnapshot?.()).toMatchObject({
      state: 'stopping',
      runtimeLive: false,
      activeWork: true,
    });
    expect(bridge.getQuarantinedChannels?.()).toEqual([
      expect.objectContaining({
        reason: 'restore_settlement_overdue',
        drainDeadlineAt: null,
        exitUnverified: false,
      }),
    ]);

    // Rejecting the hung restore while registryReleased is still pending must not reopen admission.
    stuckLoad.reject(new Error('transport closed'));
    await vi.advanceTimersByTimeAsync(0);
    await expect(
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({ reason: 'restore_settlement_overdue' });
    expect(bridge.getWorkspaceRuntimeLifecycleSnapshot?.()).toMatchObject({
      state: 'stopping',
      runtimeLive: false,
      activeWork: true,
    });

    // Exceed the 15s exit-check floor: transitions to channel_exit_unverified.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(quarantine.named('exit_unverified')).toHaveLength(1);
    expect(bridge.getQuarantinedChannels?.()).toEqual([
      expect.objectContaining({
        reason: 'channel_exit_unverified',
        drainDeadlineAt: null,
        exitUnverified: true,
      }),
    ]);
    await expect(
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({ reason: 'channel_exit_unverified' });

    // Once the process tree actually releases, quarantine ends and replacement succeeds.
    released.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(quarantine.named('ended')).toHaveLength(1);
    expect(bridge.getQuarantinedChannels?.()).toEqual([]);
    expect(bridge.getWorkspaceRuntimeLifecycleSnapshot?.()).toMatchObject({
      state: 'cold',
      runtimeLive: false,
      activeWork: false,
    });
    await expect(
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ sessionId: 'after-release' });
  });

  it('locks strict quarantine and disarms the drain deadline when a single-factory channel drains naturally before the deadline', async () => {
    vi.useFakeTimers();
    const stuckLoad = deferred<LoadSessionResponse>();
    const released = deferred<void>();
    const first = makeChannel({
      loadSessionImpl: () => stuckLoad.promise,
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionClose
          ? { closed: true }
          : {},
    });
    first.channel.registryReleased = released.promise;
    const second = makeChannel({
      newSessionImpl: () => ({ sessionId: 'reaped-replacement' }),
    });
    let spawns = 0;
    const quarantine = makeTelemetryRecorder();
    const bridge = makeBridge({
      channelFactory: async () =>
        spawns++ === 0 ? first.channel : second.channel,
      sessionScope: 'thread',
      sessionRestoreTimeoutMs: 50,
      quarantineDrainTimeoutMs: 1_000,
      telemetry: quarantine.telemetry,
    });
    bridges.push(bridge);

    const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await Promise.all([
      expect(
        bridge.loadSession({ sessionId: 'wedged-drain', workspaceCwd: WS_A }),
      ).rejects.toThrow('timed out'),
      vi.advanceTimersByTimeAsync(50),
    ]);
    await vi.advanceTimersByTimeAsync(50);

    // Sibling detaches naturally before the 1_000ms deadline → channel reaps.
    await bridge.detachClient(sibling.sessionId, sibling.clientId);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.killed).toBe(true);

    // Even if the hung load rejects during teardown, admission stays blocked
    // until registryReleased resolves, and no spurious deadline event fires.
    stuckLoad.reject(new Error('channel closed'));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(quarantine.named('deadline')).toEqual([]);
    await expect(
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({ reason: 'restore_settlement_overdue' });

    released.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.getQuarantinedChannels?.()).toEqual([]);
    await expect(
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ sessionId: 'reaped-replacement' });
  });

  it('recycles a channel stuck in restore_cleanup_failed at the drain deadline', async () => {
    vi.useFakeTimers();
    const lateRestore = deferred<LoadSessionResponse>();
    const first = makeChannel({
      loadSessionImpl: () => lateRestore.promise,
      extMethodImpl: (method, params) => ({
        closed:
          method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
          params['sessionId'] !== 'stuck-cleanup',
      }),
    });
    const second = makeChannel({
      newSessionImpl: () => ({ sessionId: 'after-cleanup-failed' }),
    });
    let spawns = 0;
    const bridge = makeBridge({
      channelFactory: async () =>
        spawns++ === 0 ? first.channel : second.channel,
      sessionScope: 'thread',
      sessionRestoreTimeoutMs: 50,
      quarantineDrainTimeoutMs: 1_000,
    });
    bridges.push(bridge);

    const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await Promise.all([
      expect(
        bridge.loadSession({
          sessionId: 'stuck-cleanup',
          workspaceCwd: WS_A,
        }),
      ).rejects.toThrow('timed out'),
      vi.advanceTimersByTimeAsync(50),
    ]);
    lateRestore.resolve({});
    await vi.advanceTimersByTimeAsync(0);

    await expect(
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({ reason: 'restore_cleanup_failed' });
    expect(bridge.getQuarantinedChannels?.()).toEqual([
      expect.objectContaining({
        reason: 'restore_cleanup_failed',
        exitUnverified: false,
      }),
    ]);
    // Sibling still prompts before the deadline.
    await expect(
      bridge.sendPrompt(sibling.sessionId, promptReq(sibling.sessionId, 'ok')),
    ).resolves.toMatchObject({ stopReason: 'end_turn' });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(first.killed).toBe(true);
    expect(bridge.getQuarantinedChannels?.()).toEqual([]);
    await expect(
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ sessionId: 'after-cleanup-failed' });
  });

  it('admits peer background turns before the drain deadline and refuses them once strict termination starts', async () => {
    vi.useFakeTimers();
    const stuckLoad = deferred<LoadSessionResponse>();
    const killGate = deferred<void>();
    const first = makeChannel({
      loadSessionImpl: () => stuckLoad.promise,
    });
    const originalKill = first.channel.kill;
    first.channel.kill = async () => {
      await killGate.promise;
      await originalKill();
    };
    const bridge = makeBridge({
      channelFactory: async () => first.channel,
      sessionScope: 'thread',
      sessionRestoreTimeoutMs: 50,
      quarantineDrainTimeoutMs: 1_000,
    });
    bridges.push(bridge);

    const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await Promise.all([
      expect(
        bridge.loadSession({ sessionId: 'wedged-bg', workspaceCwd: WS_A }),
      ).rejects.toThrow('timed out'),
      vi.advanceTimersByTimeAsync(50),
    ]);
    await vi.advanceTimersByTimeAsync(50);

    try {
      // Pre-deadline (strict === false): peer background turn on existing sibling is admitted.
      await expect(
        first.agentConnection.extMethod('_qwencode/start_turn', {
          sessionId: sibling.sessionId,
          source: 'background_notification',
          turnId: 'peer-before',
          taskId: 'msg-before',
          kind: 'peer',
          startedAt: 1000,
        }),
      ).resolves.toEqual({ accepted: true });
      await first.agentConnection.extNotification('_qwencode/end_turn', {
        sessionId: sibling.sessionId,
        turnId: 'peer-before',
        endedAt: 1050,
      });

      // At the drain deadline (kill still in flight so channel is strict & dying):
      // new peer background turn is refused.
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(
        first.agentConnection.extMethod('_qwencode/start_turn', {
          sessionId: sibling.sessionId,
          source: 'background_notification',
          turnId: 'peer-after',
          taskId: 'msg-after',
          kind: 'peer',
          startedAt: 2000,
        }),
      ).resolves.toEqual({ accepted: false });
    } finally {
      killGate.resolve();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('does not arm or fire exit_unverified while the bridge is shutting down', async () => {
    vi.useFakeTimers();

    // Case (a): shutdown starts BEFORE termination arms exitTimer.
    {
      const stuckLoad = deferred<LoadSessionResponse>();
      const released = deferred<void>();
      const first = makeChannel({ loadSessionImpl: () => stuckLoad.promise });
      first.channel.registryReleased = released.promise;
      const quarantine = makeTelemetryRecorder();
      const bridge = makeBridge({
        channelFactory: async () => first.channel,
        sessionScope: 'thread',
        sessionRestoreTimeoutMs: 50,
        quarantineDrainTimeoutMs: 1_000,
        telemetry: quarantine.telemetry,
      });
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await Promise.all([
        expect(
          bridge.loadSession({ sessionId: 'sd-before', workspaceCwd: WS_A }),
        ).rejects.toThrow('timed out'),
        vi.advanceTimersByTimeAsync(50),
      ]);
      await vi.advanceTimersByTimeAsync(50);

      await bridge.shutdown();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(quarantine.named('exit_unverified')).toEqual([]);
      expect(bridge.getQuarantinedChannels?.()[0]?.exitUnverified).toBe(false);
      released.resolve();
      await vi.advanceTimersByTimeAsync(0);
    }

    // Case (b): exitTimer is already armed, then shutdown runs before it fires.
    {
      const stuckLoad = deferred<LoadSessionResponse>();
      const released = deferred<void>();
      const first = makeChannel({ loadSessionImpl: () => stuckLoad.promise });
      first.channel.registryReleased = released.promise;
      const quarantine = makeTelemetryRecorder();
      const bridge = makeBridge({
        channelFactory: async () => first.channel,
        sessionScope: 'thread',
        sessionRestoreTimeoutMs: 50,
        quarantineDrainTimeoutMs: 1_000,
        telemetry: quarantine.telemetry,
      });
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await Promise.all([
        expect(
          bridge.loadSession({ sessionId: 'sd-after', workspaceCwd: WS_A }),
        ).rejects.toThrow('timed out'),
        vi.advanceTimersByTimeAsync(50),
      ]);
      await vi.advanceTimersByTimeAsync(50);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(first.killed).toBe(true);

      await bridge.shutdown();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(quarantine.named('exit_unverified')).toEqual([]);
      expect(bridge.getQuarantinedChannels?.()[0]?.exitUnverified).toBe(false);
      released.resolve();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('includes executionEngine in quarantine snapshots and keeps legacy workspaceControl cold while only managed is releasing', async () => {
    vi.useFakeTimers();
    const stuckNew = deferred<NewSessionResponse>();
    const released = deferred<void>();
    const managed = makeChannel({
      newSessionImpl: (_req, agent) =>
        agent.newSessionCalls.length === 2
          ? stuckNew.promise
          : {
              sessionId: `managed-${agent.newSessionCalls.length}`,
              _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
            },
      extMethodImpl: () => ({ closed: true }),
    });
    managed.channel.registryReleased = released.promise;
    const legacy = makeChannel({
      newSessionImpl: () => ({
        sessionId: 'legacy-1',
        _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'legacy' },
      }),
    });
    const bridge = makeBridge({
      executionEngines: {
        legacy: async () => legacy.channel,
        managed: async () => managed.channel,
        select: () => 'managed',
      },
      sessionScope: 'thread',
      initializeTimeoutMs: 50,
      quarantineDrainTimeoutMs: 1_000,
    });
    bridges.push(bridge);

    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await Promise.all([
      expect(bridge.spawnOrAttach({ workspaceCwd: WS_A })).rejects.toThrow(
        'timed out',
      ),
      vi.advanceTimersByTimeAsync(50),
    ]);
    // Grace expires -> paired quarantine drains the settled managed sibling immediately,
    // leaving managed in releasingQuarantines while legacy was never spawned.
    await vi.advanceTimersByTimeAsync(50);
    expect(managed.killed).toBe(true);

    const expected = [
      expect.objectContaining({
        reason: 'new_session_settlement_overdue',
        executionEngine: 'managed',
        drainDeadlineAt: null,
        exitUnverified: false,
      }),
    ];
    expect(bridge.getQuarantinedChannels?.()).toEqual(expected);
    expect(bridge.getDaemonStatusSnapshot().quarantinedChannels).toEqual(
      expected,
    );
    // Overall runtime is stopping/activeWork while managed releases, while
    // legacy workspaceControl stays 'cold' (not falsely marked 'stopping').
    expect(bridge.getWorkspaceRuntimeLifecycleSnapshot?.()).toMatchObject({
      state: 'stopping',
      runtimeLive: false,
      activeWork: true,
      workspaceControl: 'cold',
    });

    released.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.getQuarantinedChannels?.()).toEqual([]);
    expect(bridge.getWorkspaceRuntimeLifecycleSnapshot?.()).toMatchObject({
      state: 'cold',
      runtimeLive: false,
      activeWork: false,
      workspaceControl: 'cold',
    });
  });

  it('keeps quarantine and its original drain deadline when one of two overdue restores settles, clearing only once the last settles', async () => {
    vi.useFakeTimers();
    const slowA = deferred<LoadSessionResponse>();
    const slowB = deferred<LoadSessionResponse>();
    const channel = makeChannel({
      loadSessionImpl: (req) =>
        req.sessionId === 'slow-a' ? slowA.promise : slowB.promise,
      extMethodImpl: () => ({ closed: true }),
    });
    const quarantine = makeTelemetryRecorder();
    const bridge = makeBridge({
      channelFactory: async () => channel.channel,
      sessionScope: 'thread',
      sessionRestoreTimeoutMs: 50,
      quarantineDrainTimeoutMs: 1_000,
      channelIdleTimeoutMs: 60_000,
      telemetry: quarantine.telemetry,
    });
    bridges.push(bridge);

    const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const reqA = bridge.loadSession({
      sessionId: 'slow-a',
      workspaceCwd: WS_A,
    });
    const reqB = bridge.loadSession({
      sessionId: 'slow-b',
      workspaceCwd: WS_A,
    });
    await Promise.all([
      expect(reqA).rejects.toThrow('timed out'),
      expect(reqB).rejects.toThrow('timed out'),
      vi.advanceTimersByTimeAsync(50),
    ]);

    // Cross settlement grace: both slow-a and slow-b are overdue under one quarantine episode.
    await vi.advanceTimersByTimeAsync(50);
    expect(quarantine.named('started')).toHaveLength(1);
    const initialSnapshot = bridge.getQuarantinedChannels?.() ?? [];
    expect(initialSnapshot).toHaveLength(1);
    const initialDeadlineAt = initialSnapshot[0]!.drainDeadlineAt;
    expect(initialDeadlineAt).toBe(initialSnapshot[0]!.startedAt! + 1_000);

    // Settling only slow-a must NOT clear quarantine, must NOT extend the deadline,
    // and must keep refusing fresh sessions while slow-b remains overdue.
    await vi.advanceTimersByTimeAsync(300);
    slowA.resolve({});
    await vi.advanceTimersByTimeAsync(0);
    expect(quarantine.named('cleared')).toEqual([]);
    expect(bridge.getQuarantinedChannels?.()).toEqual([
      expect.objectContaining({
        reason: 'restore_settlement_overdue',
        drainDeadlineAt: initialDeadlineAt,
      }),
    ]);
    await expect(
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({ reason: 'restore_settlement_overdue' });

    // Once the second overdue restore also settles cleanly, quarantine clears
    // and the cancelled drain timer never kills the recovered channel.
    await vi.advanceTimersByTimeAsync(200);
    slowB.resolve({});
    await vi.advanceTimersByTimeAsync(0);
    expect(quarantine.named('cleared')).toHaveLength(1);
    expect(bridge.getQuarantinedChannels?.()).toEqual([]);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(channel.killed).toBe(false);
    expect(quarantine.named('deadline')).toEqual([]);
    expect(bridge.getSessionSummary(sibling.sessionId).sessionId).toBe(
      sibling.sessionId,
    );
    await expect(
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ workspaceCwd: WS_A });
  });

  it('canClearWorkspaceChangeQuarantine handles non-strict, paired strict, mixed-cause, and exit-check states', () => {
    const subject = (
      overrides: Partial<{
        isDying: boolean;
        strict: boolean;
        reason:
          | 'workspace_change_unacknowledged'
          | 'restore_settlement_overdue';
        exitTimer: ReturnType<typeof setTimeout>;
        exitUnverified: boolean;
      }> = {},
    ): ChannelQuarantineSubject => ({
      id: 'chan-wc',
      harness: { isDying: overrides.isDying ?? false },
      sessionIds: new Set(),
      quarantine: {
        startedAt: 1_000,
        reason: overrides.reason ?? 'workspace_change_unacknowledged',
        strict: overrides.strict ?? false,
        exitTimer: overrides.exitTimer,
        exitUnverified: overrides.exitUnverified ?? false,
      },
    });

    // Non-strict single-factory episode clears iff no other cause remains and it started for workspace_change_unacknowledged.
    expect(
      canClearWorkspaceChangeQuarantine(
        subject({ strict: false }),
        undefined,
        false,
      ),
    ).toBe(true);
    expect(
      canClearWorkspaceChangeQuarantine(
        subject({ strict: false }),
        'restore_settlement_overdue',
        false,
      ),
    ).toBe(false);
    expect(
      canClearWorkspaceChangeQuarantine(
        subject({ strict: false, reason: 'restore_settlement_overdue' }),
        undefined,
        false,
      ),
    ).toBe(false);
    // Single-factory episode that latched strict (e.g. deadline/termination) never clears.
    expect(
      canClearWorkspaceChangeQuarantine(
        subject({ strict: true }),
        'workspace_change_unacknowledged',
        false,
      ),
    ).toBe(false);

    // Paired strict episode clears iff no other cause took precedence and exit check has not started.
    expect(
      canClearWorkspaceChangeQuarantine(
        subject({ strict: true }),
        'workspace_change_unacknowledged',
        true,
      ),
    ).toBe(true);
    expect(
      canClearWorkspaceChangeQuarantine(
        subject({ strict: true }),
        'restore_cleanup_failed',
        true,
      ),
    ).toBe(false);
    const fakeTimer = setTimeout(() => undefined, 10_000);
    fakeTimer.unref();
    try {
      expect(
        canClearWorkspaceChangeQuarantine(
          subject({ strict: true, exitTimer: fakeTimer }),
          'workspace_change_unacknowledged',
          true,
        ),
      ).toBe(false);
    } finally {
      clearTimeout(fakeTimer);
    }
    expect(
      canClearWorkspaceChangeQuarantine(
        subject({ strict: true, exitUnverified: true }),
        'workspace_change_unacknowledged',
        true,
      ),
    ).toBe(false);
    expect(
      canClearWorkspaceChangeQuarantine(
        subject({ strict: true, isDying: true }),
        'workspace_change_unacknowledged',
        true,
      ),
    ).toBe(false);
  });

  it('locks strict quarantine, disarms drainTimer, and escalates to channel_exit_unverified if a quarantined single-factory channel loses its transport without exiting', async () => {
    vi.useFakeTimers();
    const stuckLoad = deferred<LoadSessionResponse>();
    const transportFailed = deferred<Error>();
    const first = makeChannel({
      loadSessionImpl: () => stuckLoad.promise,
    });
    first.channel.transportFailed = transportFailed.promise;
    const second = makeChannel({
      newSessionImpl: () => ({ sessionId: 'after-broken-pipe' }),
    });
    let spawns = 0;
    const quarantine = makeTelemetryRecorder();
    const bridge = makeBridge({
      channelFactory: async () =>
        spawns++ === 0 ? first.channel : second.channel,
      sessionScope: 'thread',
      sessionRestoreTimeoutMs: 50,
      quarantineDrainTimeoutMs: 1_000,
      telemetry: quarantine.telemetry,
    });
    bridges.push(bridge);

    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await Promise.all([
      expect(
        bridge.loadSession({ sessionId: 'wedged-pipe', workspaceCwd: WS_A }),
      ).rejects.toThrow('timed out'),
      vi.advanceTimersByTimeAsync(50),
    ]);
    await vi.advanceTimersByTimeAsync(50);

    // Transport breaks while the child process does not exit: armQuarantineExitCheck
    // locks strict=true, clears drainTimer (so the 1_000ms deadline never fires),
    // and arms the 15s exit check.
    transportFailed.resolve(new Error('EPIPE'));
    await vi.advanceTimersByTimeAsync(0);

    // Rejecting the hung restore over the broken pipe must NOT clear quarantine.
    stuckLoad.reject(new Error('EPIPE'));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(quarantine.named('cleared')).toEqual([]);
    expect(quarantine.named('deadline')).toEqual([]);
    await expect(
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({ reason: 'restore_settlement_overdue' });
    expect(bridge.getWorkspaceRuntimeLifecycleSnapshot!().activeWork).toBe(
      true,
    );

    // Remaining 13s reaches the 15s exit-check floor -> channel_exit_unverified.
    await vi.advanceTimersByTimeAsync(13_000);
    expect(quarantine.named('exit_unverified')).toHaveLength(1);
    expect(bridge.getQuarantinedChannels?.()).toEqual([
      expect.objectContaining({
        reason: 'channel_exit_unverified',
        drainDeadlineAt: null,
        exitUnverified: true,
      }),
    ]);

    // Once the wedged process finally exits, quarantine ends and replacement succeeds.
    await first.channel.kill();
    await vi.advanceTimersByTimeAsync(0);
    expect(quarantine.named('ended')).toHaveLength(1);
    expect(bridge.getQuarantinedChannels?.()).toEqual([]);
    await expect(
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ sessionId: 'after-broken-pipe' });
  });
});
