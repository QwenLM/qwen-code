/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import type { LoadSessionResponse } from '@agentclientprotocol/sdk';
import type { ChannelFactory } from '../../channel.js';
import { JOURNAL_GROWTH_HARD_CAP_BYTES } from '../../replayWindowLimits.js';
import {
  type ChannelHandle,
  makeBridge,
  makeChannel,
  WS_A,
} from '../../internal/testUtils.js';
import {
  deferred,
  makeGrowthAggregator,
} from '../../internal/bridge-test-helpers.js';

describe('createAcpSessionBridge — adaptive live-journal growth pool', () => {
  describe('adaptive live-journal growth pool', () => {
    it('grows a breaching session from the pool instead of truncating', async () => {
      const gate = deferred<void>();
      const handle = makeChannel({
        promptImpl: async () => {
          await gate.promise;
          return { stopReason: 'end_turn' };
        },
      });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        maxJournalEvents: 2,
        journalGrowthPoolBytes: 64 * 1024 * 1024,
      });
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const prompt = bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'grow' }],
        },
        undefined,
        { clientId: session.clientId, promptId: 'prompt-grow' },
      );
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
      for (const text of ['chunk-a', 'chunk-b', 'chunk-c']) {
        await handle.agentConnection.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text },
          },
        });
      }

      const snap = await bridge.loadSession({
        sessionId: session.sessionId,
        workspaceCwd: WS_A,
        historyReplay: 'response',
      });
      expect(
        snap.liveJournal?.find((event) => event.type === 'history_truncated'),
      ).toBeUndefined();
      for (const text of ['chunk-a', 'chunk-b', 'chunk-c']) {
        expect(JSON.stringify(snap.liveJournal)).toContain(text);
      }

      gate.resolve();
      await prompt;
      await bridge.shutdown();
    });

    it('keeps granting across repeated doublings for one runaway turn', async () => {
      // The production failure truncated 230,123 of 247,413 events; the
      // three-event breach above exercises one tiny grant. Forty events
      // at a two-entry baseline need five grants (2 -> 4 -> 8 -> 16 ->
      // 32 -> 64 entries) before the caps alone retain them, so an
      // integration that stopped granting — or stopped propagating the
      // grown caps — after the first doubling fails here.
      const gate = deferred<void>();
      const handle = makeChannel({
        promptImpl: async () => {
          await gate.promise;
          return { stopReason: 'end_turn' };
        },
      });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        maxJournalEvents: 2,
        maxJournalBytes: 8 * 1024 * 1024,
        journalGrowthPoolBytes: 256 * 1024 * 1024,
      });
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const prompt = bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'grow' }],
        },
        undefined,
        { clientId: session.clientId, promptId: 'prompt-multi-grow' },
      );
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
      for (let i = 0; i < 40; i++) {
        await handle.agentConnection.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: `chunk-${i}` },
          },
        });
      }

      const snap = await bridge.loadSession({
        sessionId: session.sessionId,
        workspaceCwd: WS_A,
        historyReplay: 'response',
      });
      expect(
        snap.liveJournal?.find((event) => event.type === 'history_truncated'),
      ).toBeUndefined();
      for (const text of ['chunk-0', 'chunk-19', 'chunk-39']) {
        expect(JSON.stringify(snap.liveJournal)).toContain(text);
      }
      // The effective limits grew through every doubling up to the hard
      // cap; a regression that grants once and then stops propagating
      // caps would leave these at an intermediate value.
      const status = bridge.getDaemonStatusSnapshot();
      expect(status.sessions[0]?.maxJournalBytes).toBe(
        JOURNAL_GROWTH_HARD_CAP_BYTES,
      );
      expect(status.sessions[0]?.maxJournalEvents).toBe(64);

      gate.resolve();
      await prompt;
      await bridge.shutdown();
    });

    it('refuses growth for a second session once the first consumes the pool', async () => {
      // Cross-session accounting is the pool's reason to exist: growth
      // granted to one session must shrink the headroom every other live
      // session sees. A pool equal to the baseline byte cap is fully
      // consumed by the first session's first doubling.
      const gates = new Map<
        string,
        { promise: Promise<void>; resolve: (value: void) => void }
      >();
      const handle = makeChannel({
        promptImpl: async (req) => {
          const gate = gates.get(req.sessionId);
          if (gate) await gate.promise;
          return { stopReason: 'end_turn' };
        },
      });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        // 'thread' scope: each spawn creates its own session (the default
        // 'single' scope would attach the second spawn to the first).
        sessionScope: 'thread',
        maxJournalEvents: 2,
        maxJournalBytes: 8 * 1024 * 1024,
        journalGrowthPoolBytes: 8 * 1024 * 1024,
      });

      const first = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      gates.set(first.sessionId, deferred<void>());
      const firstPrompt = bridge.sendPrompt(
        first.sessionId,
        {
          sessionId: first.sessionId,
          prompt: [{ type: 'text', text: 'first' }],
        },
        undefined,
        { clientId: first.clientId, promptId: 'prompt-first' },
      );
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
      for (const text of ['a-1', 'a-2', 'a-3']) {
        await handle.agentConnection.sessionUpdate({
          sessionId: first.sessionId,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text },
          },
        });
      }

      const second = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      gates.set(second.sessionId, deferred<void>());
      const secondPrompt = bridge.sendPrompt(
        second.sessionId,
        {
          sessionId: second.sessionId,
          prompt: [{ type: 'text', text: 'second' }],
        },
        undefined,
        { clientId: second.clientId, promptId: 'prompt-second' },
      );
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(2));
      for (const text of ['b-1', 'b-2', 'b-3']) {
        await handle.agentConnection.sessionUpdate({
          sessionId: second.sessionId,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text },
          },
        });
      }

      const firstSnap = await bridge.loadSession({
        sessionId: first.sessionId,
        workspaceCwd: WS_A,
        historyReplay: 'response',
      });
      expect(
        firstSnap.liveJournal?.find(
          (event) => event.type === 'history_truncated',
        ),
      ).toBeUndefined();
      // Positive content pin: the marker-absence check also passes on an
      // empty journal, which would skip the grown session entirely.
      for (const text of ['a-1', 'a-2', 'a-3']) {
        expect(JSON.stringify(firstSnap.liveJournal)).toContain(text);
      }

      const secondSnap = await bridge.loadSession({
        sessionId: second.sessionId,
        workspaceCwd: WS_A,
        historyReplay: 'response',
      });
      expect(
        secondSnap.liveJournal?.find(
          (event) => event.type === 'history_truncated',
        ),
      ).toMatchObject({ data: { scope: 'live_journal' } });
      // Pin the retained window too: marker presence alone also passes on
      // an over-eviction that drops one extra entry.
      expect(JSON.stringify(secondSnap.liveJournal)).toContain('b-2');
      expect(JSON.stringify(secondSnap.liveJournal)).toContain('b-3');

      gates.get(first.sessionId)?.resolve();
      gates.get(second.sessionId)?.resolve();
      await firstPrompt;
      await secondPrompt;
      await bridge.shutdown();
    });

    it('charges a mid-restore session for growth granted before registration', async () => {
      // During a restore the bus exists in pendingRestoreEvents but the
      // session is not registered in byId yet; a second breach before
      // registration completes must still see the first grant charged
      // against the pool, or the pool is over-granted.
      const load = deferred<LoadSessionResponse>();
      const handle = makeChannel({ loadSessionImpl: () => load.promise });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        maxJournalEvents: 2,
        maxJournalBytes: 8 * 1024 * 1024,
        journalGrowthPoolBytes: 8 * 1024 * 1024,
      });

      const restore = bridge.loadSession({
        sessionId: 'restore-twice',
        workspaceCwd: WS_A,
      });
      await vi.waitFor(() =>
        expect(handle.agent.loadSessionCalls).toHaveLength(1),
      );

      // First breach doubles the caps (consuming the 8 MiB pool); the
      // second breach must observe the grown cap and be refused.
      for (const text of ['r-1', 'r-2', 'r-3', 'r-4', 'r-5']) {
        await handle.agentConnection.sessionUpdate({
          sessionId: 'restore-twice',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text },
          },
        });
      }

      load.resolve({});
      await restore;

      const snap = await bridge.loadSession({
        sessionId: 'restore-twice',
        workspaceCwd: WS_A,
        historyReplay: 'response',
      });
      expect(
        snap.liveJournal?.find((event) => event.type === 'history_truncated'),
      ).toMatchObject({ data: { scope: 'live_journal' } });
      // Pin the retained window too: marker presence alone also passes on
      // an over-eviction that drops one extra entry.
      expect(JSON.stringify(snap.liveJournal)).toContain('r-2');
      expect(JSON.stringify(snap.liveJournal)).toContain('r-3');
      expect(JSON.stringify(snap.liveJournal)).toContain('r-4');
      expect(JSON.stringify(snap.liveJournal)).toContain('r-5');

      await bridge.shutdown();
    });

    it('releases granted growth when the mid-restore session fails', async () => {
      // Mid-restore growth accounting is covered elsewhere only on the
      // restore-success exit. A restore that FAILs after its pending bus
      // grew must leave the pool accounting with its dead cap: the
      // failure-path cleanup deletes the pending bus, so a sibling session
      // breaching afterwards grows from the returned headroom instead of
      // truncating against a phantom grant.
      const handles: ChannelHandle[] = [];
      const load = deferred<LoadSessionResponse>();
      const gate = deferred<void>();
      const factory: ChannelFactory = async () => {
        const h = makeChannel({
          // Route by id: the failing restore holds its deferred promise;
          // the later snapshot load for the sibling session resolves.
          loadSessionImpl: (p) =>
            p.sessionId === 'restore-fails' ? load.promise : {},
          promptImpl: async () => {
            await gate.promise;
            return { stopReason: 'end_turn' };
          },
        });
        handles.push(h);
        return h.channel;
      };
      const bridge = makeBridge({
        channelFactory: factory,
        maxJournalEvents: 2,
        maxJournalBytes: 8 * 1024 * 1024,
        journalGrowthPoolBytes: 8 * 1024 * 1024,
      });

      const restore = bridge.loadSession({
        sessionId: 'restore-fails',
        workspaceCwd: WS_A,
      });
      await vi.waitFor(() => {
        expect(handles).toHaveLength(1);
        expect(handles[0]!.agent.loadSessionCalls).toHaveLength(1);
      });

      // Breach the pending bus so it grows (consuming the whole pool).
      for (const text of ['f-1', 'f-2', 'f-3']) {
        await handles[0]!.agentConnection.sessionUpdate({
          sessionId: 'restore-fails',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text },
          },
        });
      }

      // Fail the restore; its grown cap must leave the pool accounting.
      load.reject(new Error('restore failed'));
      await expect(restore).rejects.toThrow();

      // A sibling session breaching now receives the returned headroom.
      const second = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const secondPrompt = bridge.sendPrompt(
        second.sessionId,
        {
          sessionId: second.sessionId,
          prompt: [{ type: 'text', text: 'second' }],
        },
        undefined,
        { clientId: second.clientId, promptId: 'prompt-second' },
      );
      await vi.waitFor(() => {
        expect(handles).toHaveLength(2);
        expect(handles[1]!.agent.promptCalls).toHaveLength(1);
      });
      for (const text of ['s-1', 's-2', 's-3']) {
        await handles[1]!.agentConnection.sessionUpdate({
          sessionId: second.sessionId,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text },
          },
        });
      }

      const snap = await bridge.loadSession({
        sessionId: second.sessionId,
        workspaceCwd: WS_A,
        historyReplay: 'response',
      });
      expect(
        snap.liveJournal?.find((event) => event.type === 'history_truncated'),
      ).toBeUndefined();
      for (const text of ['s-1', 's-2', 's-3']) {
        expect(JSON.stringify(snap.liveJournal)).toContain(text);
      }

      gate.resolve();
      await secondPrompt;
      await bridge.shutdown();
    });

    it('accounts concurrent in-flight restores against the shared pool', async () => {
      // Two concurrent restores for different session ids hold buses in
      // pendingRestoreEvents (not yet in byId); each ask must charge the
      // other restore's already-granted growth, or both see the full pool
      // as available and the pool is over-granted.
      const loadA = deferred<LoadSessionResponse>();
      const loadB = deferred<LoadSessionResponse>();
      const handle = makeChannel({
        loadSessionImpl: (p) =>
          p.sessionId === 'restore-a' ? loadA.promise : loadB.promise,
      });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        maxJournalEvents: 2,
        maxJournalBytes: 8 * 1024 * 1024,
        journalGrowthPoolBytes: 8 * 1024 * 1024,
      });

      const restoreA = bridge.loadSession({
        sessionId: 'restore-a',
        workspaceCwd: WS_A,
      });
      const restoreB = bridge.loadSession({
        sessionId: 'restore-b',
        workspaceCwd: WS_A,
      });
      await vi.waitFor(() =>
        expect(handle.agent.loadSessionCalls).toHaveLength(2),
      );

      // Breach A's journal mid-restore: the pool (one baseline's worth)
      // fully funds A's doubling.
      for (const text of ['a-1', 'a-2', 'a-3']) {
        await handle.agentConnection.sessionUpdate({
          sessionId: 'restore-a',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text },
          },
        });
      }
      // Breach B's journal: with A's in-flight restore accounted, no
      // headroom remains and B falls back to eviction.
      for (const text of ['b-1', 'b-2', 'b-3']) {
        await handle.agentConnection.sessionUpdate({
          sessionId: 'restore-b',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text },
          },
        });
      }

      loadA.resolve({});
      loadB.resolve({});
      await Promise.all([restoreA, restoreB]);

      const snapA = await bridge.loadSession({
        sessionId: 'restore-a',
        workspaceCwd: WS_A,
        historyReplay: 'response',
      });
      expect(
        snapA.liveJournal?.find((event) => event.type === 'history_truncated'),
      ).toBeUndefined();
      // Positive content pin: the marker-absence check also passes on an
      // empty journal, which would skip the grown session entirely.
      for (const text of ['a-1', 'a-2', 'a-3']) {
        expect(JSON.stringify(snapA.liveJournal)).toContain(text);
      }

      const snapB = await bridge.loadSession({
        sessionId: 'restore-b',
        workspaceCwd: WS_A,
        historyReplay: 'response',
      });
      expect(
        snapB.liveJournal?.find((event) => event.type === 'history_truncated'),
      ).toMatchObject({ data: { scope: 'live_journal' } });
      // Pin the retained window too: marker presence alone also passes on
      // an over-eviction that drops one extra entry.
      expect(JSON.stringify(snapB.liveJournal)).toContain('b-2');
      expect(JSON.stringify(snapB.liveJournal)).toContain('b-3');

      await bridge.shutdown();
    });

    it('returns granted headroom to the pool when the grown session is closed', async () => {
      // The accounting is stateless — current caps are read from byId on
      // each ask — so once a grown session is closed, another session can
      // grow into the returned headroom.
      const gates = new Map<
        string,
        { promise: Promise<void>; resolve: (value: void) => void }
      >();
      const handle = makeChannel({
        promptImpl: async (req) => {
          const gate = gates.get(req.sessionId);
          if (gate) await gate.promise;
          return { stopReason: 'end_turn' };
        },
      });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        sessionScope: 'thread',
        channelIdleTimeoutMs: 60_000,
        maxJournalEvents: 2,
        maxJournalBytes: 8 * 1024 * 1024,
        journalGrowthPoolBytes: 8 * 1024 * 1024,
      });

      const first = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      gates.set(first.sessionId, deferred<void>());
      const firstPrompt = bridge.sendPrompt(
        first.sessionId,
        {
          sessionId: first.sessionId,
          prompt: [{ type: 'text', text: 'first' }],
        },
        undefined,
        { clientId: first.clientId, promptId: 'prompt-first' },
      );
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
      for (const text of ['a-1', 'a-2', 'a-3']) {
        await handle.agentConnection.sessionUpdate({
          sessionId: first.sessionId,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text },
          },
        });
      }
      gates.get(first.sessionId)?.resolve();
      await firstPrompt;
      // The first session's doubling consumed the whole pool; closing it
      // returns the headroom.
      await bridge.closeSession(first.sessionId);

      const second = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      gates.set(second.sessionId, deferred<void>());
      const secondPrompt = bridge.sendPrompt(
        second.sessionId,
        {
          sessionId: second.sessionId,
          prompt: [{ type: 'text', text: 'second' }],
        },
        undefined,
        { clientId: second.clientId, promptId: 'prompt-second' },
      );
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(2));
      for (const text of ['b-1', 'b-2', 'b-3']) {
        await handle.agentConnection.sessionUpdate({
          sessionId: second.sessionId,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text },
          },
        });
      }

      const snap = await bridge.loadSession({
        sessionId: second.sessionId,
        workspaceCwd: WS_A,
        historyReplay: 'response',
      });
      expect(
        snap.liveJournal?.find((event) => event.type === 'history_truncated'),
      ).toBeUndefined();
      // Positively pin that session 2 breached and grew from the returned
      // headroom: the negative marker check also passes on an empty
      // journal, which would skip the returned-headroom path entirely.
      for (const text of ['b-1', 'b-2', 'b-3']) {
        expect(JSON.stringify(snap.liveJournal)).toContain(text);
      }

      gates.get(second.sessionId)?.resolve();
      await secondPrompt;
      await bridge.shutdown();
    });

    it('reports the growth pool and grown caps on the daemon status snapshot', async () => {
      const gate = deferred<void>();
      const handle = makeChannel({
        promptImpl: async () => {
          await gate.promise;
          return { stopReason: 'end_turn' };
        },
      });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        maxJournalEvents: 2,
        journalGrowthPoolBytes: 64 * 1024 * 1024,
      });
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const prompt = bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'grow' }],
        },
        undefined,
        { clientId: session.clientId, promptId: 'prompt-status' },
      );
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
      for (const text of ['chunk-a', 'chunk-b', 'chunk-c']) {
        await handle.agentConnection.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text },
          },
        });
      }

      const snap = bridge.getDaemonStatusSnapshot();
      expect(snap.limits.journalGrowth).toEqual({
        poolBytes: 64 * 1024 * 1024,
        hardCapBytes: JOURNAL_GROWTH_HARD_CAP_BYTES,
      });
      expect(snap.sessions).toHaveLength(1);
      expect(snap.sessions[0]?.maxJournalEvents).toBeGreaterThan(
        snap.limits.maxJournalEvents,
      );
      expect(snap.sessions[0]?.maxJournalBytes).toBeGreaterThan(
        snap.limits.maxJournalBytes,
      );

      gate.resolve();
      await prompt;
      await bridge.shutdown();

      const unmanaged = makeBridge({
        channelFactory: async () => handle.channel,
      });
      expect(
        unmanaged.getDaemonStatusSnapshot().limits.journalGrowth,
      ).toBeNull();
      await unmanaged.shutdown();
    });
  });

  it('accounts growth across bridges sharing one daemon-wide pool', async () => {
    // `runQwenServe` wires every bridge to ONE aggregate: a shared
    // provider set plus one aggregator handed to each bridge. Two
    // sibling workspaces breaching concurrently must therefore share a
    // single pool — the first growth exhausts it and the second bridge
    // truncates, where per-bridge pools would have funded both.
    const {
      providers,
      journalGrowthSessionLimits,
      registerJournalGrowthSessionLimits,
    } = makeGrowthAggregator();
    const sharedGrowthOpts = {
      maxJournalEvents: 2,
      maxJournalBytes: 8 * 1024 * 1024,
      journalGrowthPoolBytes: 8 * 1024 * 1024,
      journalGrowthSessionLimits,
      registerJournalGrowthSessionLimits,
    };
    const gates = new Map<
      string,
      { promise: Promise<void>; resolve: (value: void) => void }
    >();
    const heldPromptImpl = async (req: { sessionId: string }) => {
      const gate = gates.get(req.sessionId);
      if (gate) await gate.promise;
      return { stopReason: 'end_turn' as const };
    };
    const handleA = makeChannel({ promptImpl: heldPromptImpl });
    // A distinct agent-side id prefix keeps the two sessions' gates
    // apart — the default prefix would synthesize the same
    // `sess:<cwd>` id on both channels.
    const handleB = makeChannel({
      promptImpl: heldPromptImpl,
      sessionIdPrefix: 'sess-b',
    });
    const bridgeA = makeBridge({
      channelFactory: async () => handleA.channel,
      ...sharedGrowthOpts,
    });
    const bridgeB = makeBridge({
      channelFactory: async () => handleB.channel,
      ...sharedGrowthOpts,
    });

    const sessionA = await bridgeA.spawnOrAttach({ workspaceCwd: WS_A });
    gates.set(sessionA.sessionId, deferred<void>());
    const promptA = bridgeA.sendPrompt(
      sessionA.sessionId,
      {
        sessionId: sessionA.sessionId,
        prompt: [{ type: 'text', text: 'first' }],
      },
      undefined,
      { clientId: sessionA.clientId, promptId: 'prompt-a' },
    );
    await vi.waitFor(() => expect(handleA.agent.promptCalls).toHaveLength(1));
    for (const text of ['a-1', 'a-2', 'a-3']) {
      await handleA.agentConnection.sessionUpdate({
        sessionId: sessionA.sessionId,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
        },
      });
    }

    const sessionB = await bridgeB.spawnOrAttach({ workspaceCwd: WS_A });
    gates.set(sessionB.sessionId, deferred<void>());
    const promptB = bridgeB.sendPrompt(
      sessionB.sessionId,
      {
        sessionId: sessionB.sessionId,
        prompt: [{ type: 'text', text: 'second' }],
      },
      undefined,
      { clientId: sessionB.clientId, promptId: 'prompt-b' },
    );
    await vi.waitFor(() => expect(handleB.agent.promptCalls).toHaveLength(1));
    for (const text of ['b-1', 'b-2', 'b-3']) {
      await handleB.agentConnection.sessionUpdate({
        sessionId: sessionB.sessionId,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
        },
      });
    }

    // A's doubling consumed the whole shared pool; B's breach must see
    // A's grown cap through the aggregator and fall back to eviction.
    const snapA = await bridgeA.loadSession({
      sessionId: sessionA.sessionId,
      workspaceCwd: WS_A,
      historyReplay: 'response',
    });
    expect(
      snapA.liveJournal?.find((event) => event.type === 'history_truncated'),
    ).toBeUndefined();
    // Positive content pin: the marker-absence check also passes on an
    // empty journal, which would skip the grown session entirely.
    for (const text of ['a-1', 'a-2', 'a-3']) {
      expect(JSON.stringify(snapA.liveJournal)).toContain(text);
    }

    const snapB = await bridgeB.loadSession({
      sessionId: sessionB.sessionId,
      workspaceCwd: WS_A,
      historyReplay: 'response',
    });
    expect(
      snapB.liveJournal?.find((event) => event.type === 'history_truncated'),
    ).toMatchObject({ data: { scope: 'live_journal' } });
    // Pin the retained window too: marker presence alone also passes on an
    // over-eviction that drops one extra entry.
    expect(JSON.stringify(snapB.liveJournal)).toContain('b-2');
    expect(JSON.stringify(snapB.liveJournal)).toContain('b-3');

    gates.get(sessionA.sessionId)?.resolve();
    gates.get(sessionB.sessionId)?.resolve();
    await promptA;
    await promptB;
    // The shared view carries the grown cap from A's doubling (the whole
    // pool) plus B's untouched baseline, each with its own baseline.
    expect(journalGrowthSessionLimits()).toEqual([
      { limitBytes: 16 * 1024 * 1024, baselineBytes: 8 * 1024 * 1024 },
      { limitBytes: 8 * 1024 * 1024, baselineBytes: 8 * 1024 * 1024 },
    ]);
    await bridgeA.shutdown();
    // A shut-down bridge's provider must leave the daemon-wide aggregator:
    // left registered it keeps reporting (and leaks) until daemon restart.
    expect(providers.size).toBe(1);
    expect(journalGrowthSessionLimits()).toEqual([
      { limitBytes: 8 * 1024 * 1024, baselineBytes: 8 * 1024 * 1024 },
    ]);
    await bridgeB.shutdown();
    expect(providers.size).toBe(0);
    expect(journalGrowthSessionLimits()).toEqual([]);
  }, 15_000);

  it('does not mischarge an untouched sibling baseline against the shared pool', async () => {
    // Bridges sharing one pool may run different baselines. A session on
    // the 16 MiB-baseline bridge sitting AT its baseline has not grown;
    // the 8 MiB-baseline bridge's policy must not read it as 8 MiB of
    // granted growth — that would exhaust the pool while it is unused
    // and refuse every grant.
    const { journalGrowthSessionLimits, registerJournalGrowthSessionLimits } =
      makeGrowthAggregator();
    const sharedGrowthOpts = {
      journalGrowthPoolBytes: 8 * 1024 * 1024,
      journalGrowthSessionLimits,
      registerJournalGrowthSessionLimits,
    };
    const gates = new Map<
      string,
      { promise: Promise<void>; resolve: (value: void) => void }
    >();
    const heldPromptImpl = async (req: { sessionId: string }) => {
      const gate = gates.get(req.sessionId);
      if (gate) await gate.promise;
      return { stopReason: 'end_turn' as const };
    };
    const handleA = makeChannel({ promptImpl: heldPromptImpl });
    // A distinct agent-side id prefix keeps the two sessions' gates
    // apart — the default prefix would synthesize the same
    // `sess:<cwd>` id on both channels.
    const handleB = makeChannel({
      promptImpl: heldPromptImpl,
      sessionIdPrefix: 'sess-b',
    });
    // A breaches at a two-entry / 8 MiB baseline; B runs a 16 MiB
    // baseline and never breaches, so its session stays exactly at its
    // own baseline.
    const bridgeA = makeBridge({
      channelFactory: async () => handleA.channel,
      maxJournalEvents: 2,
      maxJournalBytes: 8 * 1024 * 1024,
      ...sharedGrowthOpts,
    });
    const bridgeB = makeBridge({
      channelFactory: async () => handleB.channel,
      maxJournalEvents: 10,
      maxJournalBytes: 16 * 1024 * 1024,
      ...sharedGrowthOpts,
    });

    const sessionB = await bridgeB.spawnOrAttach({ workspaceCwd: WS_A });
    gates.set(sessionB.sessionId, deferred<void>());
    const promptB = bridgeB.sendPrompt(
      sessionB.sessionId,
      {
        sessionId: sessionB.sessionId,
        prompt: [{ type: 'text', text: 'baseline-holder' }],
      },
      undefined,
      { clientId: sessionB.clientId, promptId: 'prompt-b' },
    );
    await vi.waitFor(() => expect(handleB.agent.promptCalls).toHaveLength(1));
    for (const text of ['b-1', 'b-2', 'b-3']) {
      await handleB.agentConnection.sessionUpdate({
        sessionId: sessionB.sessionId,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
        },
      });
    }

    const sessionA = await bridgeA.spawnOrAttach({ workspaceCwd: WS_A });
    gates.set(sessionA.sessionId, deferred<void>());
    const promptA = bridgeA.sendPrompt(
      sessionA.sessionId,
      {
        sessionId: sessionA.sessionId,
        prompt: [{ type: 'text', text: 'grow' }],
      },
      undefined,
      { clientId: sessionA.clientId, promptId: 'prompt-a' },
    );
    await vi.waitFor(() => expect(handleA.agent.promptCalls).toHaveLength(1));
    for (const text of ['a-1', 'a-2', 'a-3']) {
      await handleA.agentConnection.sessionUpdate({
        sessionId: sessionA.sessionId,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
        },
      });
    }

    // B's untouched 16 MiB baseline is not growth: A's breach must still
    // receive the full pool and retain all three events.
    const snapA = await bridgeA.loadSession({
      sessionId: sessionA.sessionId,
      workspaceCwd: WS_A,
      historyReplay: 'response',
    });
    expect(
      snapA.liveJournal?.find((event) => event.type === 'history_truncated'),
    ).toBeUndefined();
    for (const text of ['a-1', 'a-2', 'a-3']) {
      expect(JSON.stringify(snapA.liveJournal)).toContain(text);
    }

    gates.get(sessionA.sessionId)?.resolve();
    gates.get(sessionB.sessionId)?.resolve();
    await promptA;
    await promptB;
    await bridgeA.shutdown();
    await bridgeB.shutdown();
  }, 15_000);
});
