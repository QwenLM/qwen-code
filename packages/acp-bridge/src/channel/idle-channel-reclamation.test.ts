/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeBridge, makeChannel, WS_A } from '../internal/testUtils.js';
import type { AcpSessionBridge } from '../bridgeTypes.js';
import {
  createIdleWorkspaceMcpStatus,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../status.js';

const bridges: AcpSessionBridge[] = [];
afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.shutdown()));
  vi.restoreAllMocks();
});

function setup() {
  const channels = [makeChannel(), makeChannel()];
  const factory = vi
    .fn()
    .mockResolvedValueOnce(channels[0].channel)
    .mockResolvedValueOnce(channels[1].channel);
  const bridge = makeBridge({
    channelFactory: factory,
    channelIdleTimeoutMs: 60_000,
  });
  bridges.push(bridge);
  return { bridge, channels, factory };
}

describe('idle channel reclamation', () => {
  it('ends soft keepalive without sealing the bridge and can cold-start again', async () => {
    const { bridge, channels, factory } = setup();
    expect(bridge.getIdleChannelCandidate!()).toBeUndefined();
    await bridge.preheat({ keepAliveMs: 600_000 });
    const candidate = bridge.getIdleChannelCandidate!()!;
    expect(candidate.runtimeEpoch).toBe(1);
    await expect(bridge.reclaimIdleChannel!(candidate)).resolves.toBe(true);
    expect(channels[0].killed).toBe(true);
    await bridge.preheat({ keepAliveMs: 600_000 });
    expect(factory).toHaveBeenCalledTimes(2);
    expect(bridge.getIdleChannelCandidate!()!.runtimeEpoch).toBe(2);
    await expect(bridge.reclaimIdleChannel!(candidate)).resolves.toBe(false);
    expect(channels[1].killed).toBe(false);
  });

  it('preserves a loaded idle session without sending close or kill', async () => {
    const { bridge, channels } = setup();
    await bridge.preheat();
    const candidate = bridge.getIdleChannelCandidate!()!;
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(bridge.getIdleChannelCandidate!()).toBeUndefined();
    await expect(bridge.reclaimIdleChannel!(candidate)).resolves.toBe(false);
    expect(bridge.getSessionSummary(session.sessionId)).toBeDefined();
    expect(channels[0].killed).toBe(false);
  });

  it('does not refresh LRU on status polls but does on workspace commands and preheat', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { bridge } = setup();
    await bridge.preheat();
    const original = bridge.getIdleChannelCandidate!()!;
    now += 1000;
    await bridge.queryWorkspaceStatus(
      SERVE_STATUS_EXT_METHODS.workspaceHooks,
      vi.fn(),
    );
    expect(bridge.getIdleChannelCandidate!()).toEqual(original);
    await bridge.invokeWorkspaceCommand(
      SERVE_CONTROL_EXT_METHODS.workspaceHooksReload,
      { cwd: WS_A },
    );
    expect(bridge.getIdleChannelCandidate!()!.lastUsedAt).toBe(now);
    await expect(bridge.reclaimIdleChannel!(original)).resolves.toBe(false);
    now += 1000;
    await bridge.preheat();
    expect(bridge.getIdleChannelCandidate!()!.lastUsedAt).toBe(now);
  });

  it('refreshes recency once when polling observes pending MCP discovery finish', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let completed = false;
    const channel = makeChannel({
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize)
          return { accepted: true };
        return {
          discoveryState: completed ? 'completed' : 'in_progress',
          servers: [],
        };
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => channel.channel,
      channelIdleTimeoutMs: 60_000,
    });
    bridges.push(bridge);
    await bridge.initializeWorkspaceMcp();
    const poll = () =>
      bridge.queryWorkspaceStatus(SERVE_STATUS_EXT_METHODS.workspaceMcp, () =>
        createIdleWorkspaceMcpStatus(WS_A),
      );
    await poll();
    expect(bridge.getIdleChannelCandidate!()).toBeUndefined();
    completed = true;
    now += 1000;
    await poll();
    const candidate = bridge.getIdleChannelCandidate!()!;
    expect(candidate.lastUsedAt).toBe(now);
    now += 1000;
    await poll();
    expect(bridge.getIdleChannelCandidate!()).toEqual(candidate);
  });

  it('protects workspace control in flight, and does not reclaim after abort', async () => {
    let release!: (value: Record<string, unknown>) => void;
    const pending = new Promise<Record<string, unknown>>((resolve) => {
      release = resolve;
    });
    const channel = makeChannel({ extMethodImpl: async () => pending });
    const bridge = makeBridge({
      channelFactory: async () => channel.channel,
      channelIdleTimeoutMs: 60_000,
    });
    bridges.push(bridge);
    await bridge.preheat();
    const candidate = bridge.getIdleChannelCandidate!()!;
    const control = bridge.invokeWorkspaceCommand(
      SERVE_CONTROL_EXT_METHODS.workspaceHooksReload,
      { cwd: WS_A },
    );
    await vi.waitFor(() =>
      expect(bridge.getIdleChannelCandidate!()).toBeUndefined(),
    );
    await expect(bridge.reclaimIdleChannel!(candidate)).resolves.toBe(false);
    release({});
    await control;
    const controller = new AbortController();
    controller.abort();
    await expect(
      bridge.reclaimIdleChannel!(
        bridge.getIdleChannelCandidate!()!,
        controller.signal,
      ),
    ).resolves.toBe(false);
    expect(channel.killed).toBe(false);
  });

  it('waits for teardown and skips a concurrent reclaim of the same child', async () => {
    const { bridge, channels } = setup();
    await bridge.preheat();
    const candidate = bridge.getIdleChannelCandidate!()!;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const kill = channels[0].channel.kill;
    vi.spyOn(channels[0].channel, 'kill').mockImplementation(async () => {
      await pending;
      await kill();
    });
    let done = false;
    const reclaim = bridge.reclaimIdleChannel!(candidate).then((value) => {
      done = true;
      return value;
    });
    expect(bridge.getIdleChannelCandidate!()).toBeUndefined();
    await expect(bridge.reclaimIdleChannel!(candidate)).resolves.toBe(false);
    expect(done).toBe(false);
    release();
    await expect(reclaim).resolves.toBe(true);
  });

  it('closes a detached client SSE stream, reclaims the idle ACP child, and restores transparently', async () => {
    const channels = [makeChannel(), makeChannel()];
    const factory = vi
      .fn()
      .mockResolvedValueOnce(channels[0].channel)
      .mockResolvedValueOnce(channels[1].channel);
    const bridge = makeBridge({
      channelFactory: factory,
      channelIdleTimeoutMs: 0,
      sessionIdleTimeoutMs: 30 * 60_000,
    });
    bridges.push(bridge);

    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const abort = new AbortController();
    const iter = bridge
      .subscribeEvents(session.sessionId, {
        signal: abort.signal,
        clientId: session.clientId,
      })
      [Symbol.asyncIterator]();

    // Client sends detach without closing its SSE socket first.
    await bridge.detachClient(session.sessionId, session.clientId);

    expect(await iter.next()).toEqual({ value: undefined, done: true });
    expect(bridge.sessionCount).toBe(0);
    expect(bridge.isChannelLive()).toBe(false);
    expect(channels[0].killed).toBe(true);

    // Subsequent transparent session restore spawns a fresh ACP child cleanly.
    const restored = await bridge.loadSession({
      sessionId: session.sessionId,
      workspaceCwd: WS_A,
    });
    expect(restored.sessionId).toBe(session.sessionId);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(bridge.isChannelLive()).toBe(true);
    expect(channels[1].killed).toBe(false);
    abort.abort();
  });

  it('reclaims the idle ACP child once a trailing anonymous SSE stream disconnects after detach', async () => {
    const channels = [makeChannel(), makeChannel()];
    const factory = vi
      .fn()
      .mockResolvedValueOnce(channels[0].channel)
      .mockResolvedValueOnce(channels[1].channel);
    const bridge = makeBridge({
      channelFactory: factory,
      channelIdleTimeoutMs: 0,
      sessionIdleTimeoutMs: 30 * 60_000,
    });
    bridges.push(bridge);

    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const abort = new AbortController();
    bridge.subscribeEvents(session.sessionId, { signal: abort.signal });

    // Detach arrives before the anonymous SSE socket closes.
    await bridge.detachClient(session.sessionId, session.clientId);
    expect(bridge.sessionCount).toBe(1);
    expect(channels[0].killed).toBe(false);

    // When the trailing SSE stream finishes closing, idle teardown runs immediately.
    abort.abort();
    await vi.waitFor(() => {
      expect(bridge.sessionCount).toBe(0);
      expect(channels[0].killed).toBe(true);
    });
    expect(bridge.isChannelLive()).toBe(false);

    const restored = await bridge.loadSession({
      sessionId: session.sessionId,
      workspaceCwd: WS_A,
    });
    expect(restored.sessionId).toBe(session.sessionId);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('preserves echoed clientId ref-counts and sibling client streams on partial detach', async () => {
    const channel = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => channel.channel,
      channelIdleTimeoutMs: 0,
    });
    bridges.push(bridge);

    const first = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    // Second attach echoing first.clientId bumps its registration ref-count to 2.
    const second = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      clientId: first.clientId,
    });
    expect(second.clientId).toBe(first.clientId);
    // Distinct sibling client also attaches.
    const sibling = await bridge.loadSession({
      sessionId: first.sessionId,
      workspaceCwd: WS_A,
    });
    expect(sibling.clientId).not.toBe(first.clientId);

    const sharedIter = bridge
      .subscribeEvents(first.sessionId, { clientId: first.clientId })
      [Symbol.asyncIterator]();
    const siblingIter = bridge
      .subscribeEvents(first.sessionId, { clientId: sibling.clientId })
      [Symbol.asyncIterator]();

    // First detach of first.clientId leaves ref-count at 1: its SSE must stay open.
    await bridge.detachClient(first.sessionId, first.clientId);
    expect(bridge.sessionCount).toBe(1);
    expect(channel.killed).toBe(false);

    // Second detach of first.clientId drops its ref-count to 0: closes only first.clientId's SSE.
    await bridge.detachClient(first.sessionId, first.clientId);
    expect(await sharedIter.next()).toEqual({ value: undefined, done: true });
    expect(bridge.sessionCount).toBe(1);
    expect(channel.killed).toBe(false);

    // Detaching sibling closes sibling's SSE and reclaims the now-idle ACP child.
    await bridge.detachClient(first.sessionId, sibling.clientId);
    expect(await siblingIter.next()).toEqual({ value: undefined, done: true });
    expect(bridge.sessionCount).toBe(0);
    expect(channel.killed).toBe(true);
  });

  it('keeps an active prompt running after detached SSE eviction and reclaims once settled', async () => {
    let resolvePrompt!: () => void;
    const channel = makeChannel({
      promptImpl: async () => {
        await new Promise<void>((resolve) => {
          resolvePrompt = resolve;
        });
        return { stopReason: 'end_turn' as const };
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => channel.channel,
      channelIdleTimeoutMs: 0,
      sessionPromptSettledCloseGraceMs: 0,
    });
    bridges.push(bridge);

    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const iter = bridge
      .subscribeEvents(session.sessionId, { clientId: session.clientId })
      [Symbol.asyncIterator]();

    const promptPromise = bridge.sendPrompt(session.sessionId, {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'working' }],
    });
    await vi.waitFor(() => expect(resolvePrompt).toBeTypeOf('function'));

    // Client detaches while prompt is still running: its SSE closes, session & child stay alive.
    await bridge.detachClient(session.sessionId, session.clientId);
    expect(await iter.next()).toEqual({ value: undefined, done: true });
    expect(bridge.sessionCount).toBe(1);
    expect(channel.killed).toBe(false);

    // Once the prompt settles, the detached idle session closes and the ACP child is reclaimed.
    resolvePrompt();
    await promptPromise;
    await vi.waitFor(() => {
      expect(bridge.sessionCount).toBe(0);
      expect(channel.killed).toBe(true);
    });
  });

  it('does not re-enter closeSession when subscribers drop during bridge.shutdown() or killAllSync()', async () => {
    let closeCalls = 0;
    let releaseClose!: () => void;
    const channel1 = makeChannel({
      extMethodImpl: async (method) => {
        if (method === 'qwen/control/session/close') {
          closeCalls += 1;
          await new Promise<void>((resolve) => {
            releaseClose = resolve;
          });
          return { closed: true };
        }
        return {};
      },
    });
    const bridge1 = makeBridge({
      channelFactory: async () => channel1.channel,
      channelIdleTimeoutMs: 0,
      sessionPromptSettledCloseGraceMs: 30_000,
    });
    bridges.push(bridge1);

    const session1 = await bridge1.spawnOrAttach({ workspaceCwd: WS_A });
    const abort1 = new AbortController();
    bridge1.subscribeEvents(session1.sessionId, { signal: abort1.signal });

    // Start explicit close, then drop the live subscriber mid-close and run shutdown:
    // onLastSubscriberRemoved must not re-enter closeSessionImpl or arm a stray timer.
    const closing = bridge1.closeSession(session1.sessionId);
    await vi.waitFor(() => expect(closeCalls).toBe(1));
    abort1.abort();
    releaseClose();
    await closing;
    await bridge1.shutdown();
    expect(closeCalls).toBe(1);

    // Also verify bridge.shutdown() and bridge.killAllSync() with live subscribers
    // do not fire extra close RPCs when tearing down buses.
    let shutdownCloseCalls = 0;
    const channel2 = makeChannel({
      extMethodImpl: async (method) => {
        if (method === 'qwen/control/session/close') {
          shutdownCloseCalls += 1;
          return { closed: true };
        }
        return {};
      },
    });
    const bridge2 = makeBridge({
      channelFactory: async () => channel2.channel,
      channelIdleTimeoutMs: 0,
    });
    bridges.push(bridge2);
    const session2 = await bridge2.spawnOrAttach({ workspaceCwd: WS_A });
    const abort2 = new AbortController();
    bridge2.subscribeEvents(session2.sessionId, {
      signal: abort2.signal,
      clientId: session2.clientId,
    });
    await bridge2.shutdown();
    abort2.abort();
    expect(shutdownCloseCalls).toBe(0);

    let killSyncCloseCalls = 0;
    const channel3 = makeChannel({
      extMethodImpl: async (method) => {
        if (method === 'qwen/control/session/close') {
          killSyncCloseCalls += 1;
          return { closed: true };
        }
        return {};
      },
    });
    const bridge3 = makeBridge({
      channelFactory: async () => channel3.channel,
      channelIdleTimeoutMs: 0,
    });
    bridges.push(bridge3);
    const session3 = await bridge3.spawnOrAttach({ workspaceCwd: WS_A });
    const abort3 = new AbortController();
    bridge3.subscribeEvents(session3.sessionId, {
      signal: abort3.signal,
      clientId: session3.clientId,
    });
    bridge3.killAllSync();
    abort3.abort();
    expect(killSyncCloseCalls).toBe(0);
  });
});
