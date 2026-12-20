/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { RequestError } from '@agentclientprotocol/sdk';
import type {
  LoadSessionResponse,
  NewSessionResponse,
  ResumeSessionResponse,
} from '@agentclientprotocol/sdk';
import {
  RestoreInProgressError,
  SessionNotFoundError,
} from '../../bridgeErrors.js';
import { SERVE_STATUS_EXT_METHODS } from '../../status.js';
import type { ChannelFactory } from '../../channel.js';
import {
  type ChannelHandle,
  makeBridge,
  makeChannel,
  WS_A,
} from '../../internal/testUtils.js';
import { deferred } from '../../internal/bridge-test-helpers.js';

describe('createAcpSessionBridge — session restore coalescing', () => {
  it('rejects restore coalescing with different inherited-history policies', async () => {
    const load = deferred<LoadSessionResponse>();
    const handle = makeChannel({ loadSessionImpl: () => load.promise });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });

    const first = bridge.loadSession({
      sessionId: 'coalesce-inherited-policy',
      workspaceCwd: WS_A,
      hideInheritedHistory: true,
    });
    for (let i = 0; i < 50 && handle.agent.loadSessionCalls.length !== 1; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    await expect(
      bridge.loadSession({
        sessionId: 'coalesce-inherited-policy',
        workspaceCwd: WS_A,
        hideInheritedHistory: false,
      }),
    ).rejects.toBeInstanceOf(RestoreInProgressError);

    load.resolve({});
    await first;
    expect(handle.agent.loadSessionCalls).toHaveLength(1);
    await bridge.shutdown();
  });

  it('rejects coalescing load requests with incompatible replay modes', async () => {
    let releaseLoad: ((value: LoadSessionResponse) => void) | undefined;
    const factory: ChannelFactory = async () =>
      makeChannel({
        loadSessionImpl: () =>
          new Promise<LoadSessionResponse>((resolve) => {
            releaseLoad = resolve;
          }),
      }).channel;
    const bridge = makeBridge({ channelFactory: factory });

    const first = bridge.loadSession({
      sessionId: 'coalesce-replay-mode',
      workspaceCwd: WS_A,
      historyReplay: 'stream',
    });
    for (let i = 0; i < 50 && !releaseLoad; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(releaseLoad).toBeDefined();

    await expect(
      bridge.loadSession({
        sessionId: 'coalesce-replay-mode',
        workspaceCwd: WS_A,
        historyReplay: 'response',
      }),
    ).rejects.toBeInstanceOf(RestoreInProgressError);

    releaseLoad!({});
    await first;
    await bridge.shutdown();
  });

  it.each([undefined, 10])(
    'lets a summary load coalesce onto an in-flight full restore with page size %s',
    async (historyPageSize) => {
      const load = deferred<LoadSessionResponse>();
      const handle = makeChannel({
        loadSessionImpl: () => load.promise,
        extMethodImpl: (_method, params) => ({
          v: 1,
          sessionId: params['sessionId'],
          events: ['root-before', 'root-after'].map((text) => ({
            v: 1,
            type: 'session_update',
            data: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text },
            },
          })),
          hasMore: false,
        }),
      });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        maxJournalEvents: 2,
      });

      const first = bridge.loadSession({
        sessionId: 'coalesce-live-replay-mode',
        workspaceCwd: WS_A,
        historyReplay: 'response',
        liveReplayMode: 'full',
        historyPageSize,
      });
      await vi.waitFor(() => {
        expect(handle.agent.loadSessionCalls).toHaveLength(1);
      });

      // Flood the in-flight restore's journals past the two-entry cap: root
      // frames around a burst of nested subagent chunks. The full journal
      // truncates and evicts the early root frame; the summary journal keeps
      // both root frames marker-free.
      await handle.agentConnection.sessionUpdate({
        sessionId: 'coalesce-live-replay-mode',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'root-before' },
        },
      });
      for (const text of ['nested-a', 'nested-b', 'nested-c']) {
        await handle.agentConnection.sessionUpdate({
          sessionId: 'coalesce-live-replay-mode',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
            _meta: { parentToolCallId: 'agent-1' },
          },
        });
      }
      await handle.agentConnection.sessionUpdate({
        sessionId: 'coalesce-live-replay-mode',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'root-after' },
        },
      });

      // The two journals can diverge under cap pressure (each evicts
      // independently against the shared caps), so the summary waiter shares
      // the in-flight full restore only because once the restore settles the
      // bridge recomputes the waiter's own-mode replay fields from the
      // registered entry — the owner's projected fields are never reused or
      // filtered down for a waiter of a different mode.
      const second = bridge.loadSession({
        sessionId: 'coalesce-live-replay-mode',
        workspaceCwd: WS_A,
        historyReplay: 'response',
        liveReplayMode: 'summary',
        historyPageSize,
      });

      load.resolve({});
      const [r1, r2] = await Promise.all([first, second]);
      expect(r1.attached).toBe(false);
      expect(r2.attached).toBe(true);
      expect(r1.replayProjectionWatermark).toBe(0);
      expect(r2).not.toHaveProperty('replayProjectionWatermark');
      expect(handle.agent.loadSessionCalls).toHaveLength(1);

      // The owner's full-mode view carries the truncation marker; the
      // coalesced summary waiter must NOT inherit it — its re-projected
      // journal retains the root frames, excludes the nested frames, and
      // never truncated.
      expect(r1.liveJournal).toContainEqual(
        expect.objectContaining({ type: 'history_truncated' }),
      );
      expect(r2.liveJournal).not.toContainEqual(
        expect.objectContaining({ type: 'history_truncated' }),
      );
      const waiterReplay = JSON.stringify(
        historyPageSize === undefined ? r2.liveJournal : r2.compactedReplay,
      );
      expect(waiterReplay).toContain('root-before');
      expect(waiterReplay).toContain('root-after');
      expect(waiterReplay).not.toContain('nested-');
      if (historyPageSize !== undefined) expect(r2.liveJournal).toEqual([]);
      await bridge.shutdown();
    },
  );

  it('rejects a full load joining an in-flight summary restore', async () => {
    const load = deferred<LoadSessionResponse>();
    const handle = makeChannel({ loadSessionImpl: () => load.promise });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxJournalEvents: 2,
    });

    const first = bridge.loadSession({
      sessionId: 'coalesce-live-replay-mode-full-after-summary',
      workspaceCwd: WS_A,
      historyReplay: 'response',
      liveReplayMode: 'summary',
    });
    await vi.waitFor(() => {
      expect(handle.agent.loadSessionCalls).toHaveLength(1);
    });

    // Flood the in-flight restore past the two-entry cap so the owner's
    // response exercises the summary projection on the fresh-restore path.
    await handle.agentConnection.sessionUpdate({
      sessionId: 'coalesce-live-replay-mode-full-after-summary',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'root-before' },
      },
    });
    for (const text of ['nested-a', 'nested-b', 'nested-c']) {
      await handle.agentConnection.sessionUpdate({
        sessionId: 'coalesce-live-replay-mode-full-after-summary',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
          _meta: { parentToolCallId: 'agent-1' },
        },
      });
    }
    await handle.agentConnection.sessionUpdate({
      sessionId: 'coalesce-live-replay-mode-full-after-summary',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'root-after' },
      },
    });

    // A full request cannot share the in-flight summary restore — the
    // projection lacks the nested detail the full client expects — so it
    // stays fenced instead of coalescing onto the wrong replay.
    await expect(
      bridge.loadSession({
        sessionId: 'coalesce-live-replay-mode-full-after-summary',
        workspaceCwd: WS_A,
        historyReplay: 'response',
        liveReplayMode: 'full',
      }),
    ).rejects.toBeInstanceOf(RestoreInProgressError);

    load.resolve({});
    const owner = await first;
    // The owner's fresh-restore replay fields are projected for its own
    // summary mode: root frames retained, nested frames excluded, and no
    // truncation marker inherited from the full journal.
    expect(owner.liveJournal).not.toContainEqual(
      expect.objectContaining({ type: 'history_truncated' }),
    );
    expect(owner.liveJournal).not.toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          update: expect.objectContaining({
            _meta: { parentToolCallId: 'agent-1' },
          }),
        }),
      }),
    );
    const ownerJournal = JSON.stringify(owner.liveJournal);
    expect(ownerJournal).toContain('root-before');
    expect(ownerJournal).toContain('root-after');
    expect(ownerJournal).not.toContain('nested-');
    await bridge.shutdown();
  });

  it('coalesces a summary load onto an in-flight summary restore', async () => {
    const load = deferred<LoadSessionResponse>();
    const handle = makeChannel({ loadSessionImpl: () => load.promise });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxJournalEvents: 2,
    });

    const first = bridge.loadSession({
      sessionId: 'coalesce-summary-onto-summary',
      workspaceCwd: WS_A,
      historyReplay: 'response',
      liveReplayMode: 'summary',
    });
    await vi.waitFor(() => {
      expect(handle.agent.loadSessionCalls).toHaveLength(1);
    });

    // Flood the in-flight restore past the two-entry cap so both responses
    // carry a real summary projection to assert on.
    await handle.agentConnection.sessionUpdate({
      sessionId: 'coalesce-summary-onto-summary',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'root-before' },
      },
    });
    for (const text of ['nested-a', 'nested-b', 'nested-c']) {
      await handle.agentConnection.sessionUpdate({
        sessionId: 'coalesce-summary-onto-summary',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
          _meta: { parentToolCallId: 'agent-1' },
        },
      });
    }
    await handle.agentConnection.sessionUpdate({
      sessionId: 'coalesce-summary-onto-summary',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'root-after' },
      },
    });

    // Same-mode coalescing: a second summary client shares the in-flight
    // summary restore instead of failing with RestoreInProgressError.
    const second = bridge.loadSession({
      sessionId: 'coalesce-summary-onto-summary',
      workspaceCwd: WS_A,
      historyReplay: 'response',
      liveReplayMode: 'summary',
    });

    load.resolve({});
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.attached).toBe(false);
    expect(r2.attached).toBe(true);
    expect(handle.agent.loadSessionCalls).toHaveLength(1);

    // Both responses carry the owner's marker-free summary projection.
    for (const restored of [r1, r2]) {
      expect(restored.liveJournal).not.toContainEqual(
        expect.objectContaining({ type: 'history_truncated' }),
      );
      expect(restored.liveJournal).not.toContainEqual(
        expect.objectContaining({
          data: expect.objectContaining({
            update: expect.objectContaining({
              _meta: { parentToolCallId: 'agent-1' },
            }),
          }),
        }),
      );
      const journal = JSON.stringify(restored.liveJournal);
      expect(journal).toContain('root-before');
      expect(journal).toContain('root-after');
      expect(journal).not.toContain('nested-');
    }
    await bridge.shutdown();
  });

  it('re-projects a history-paged coalesced waiter from its own replay mode', async () => {
    const load = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: () => load.promise,
      // Fail the transcript page fetch deterministically so the waiter's
      // recomputation falls back to the in-memory replay — the branch this
      // test fences — instead of depending on the fake's default response.
      extMethodImpl: (method) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionTranscript) {
          throw new Error('transcript unavailable');
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxJournalEvents: 2,
    });

    const first = bridge.loadSession({
      sessionId: 'coalesce-waiter-history-page',
      workspaceCwd: WS_A,
      historyReplay: 'response',
      historyPageSize: 100,
      liveReplayMode: 'full',
    });
    await vi.waitFor(() => {
      expect(handle.agent.loadSessionCalls).toHaveLength(1);
    });

    // Flood the in-flight restore past the two-entry cap so the two modes'
    // projections observably differ.
    await handle.agentConnection.sessionUpdate({
      sessionId: 'coalesce-waiter-history-page',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'root-before' },
      },
    });
    for (const text of ['nested-a', 'nested-b', 'nested-c']) {
      await handle.agentConnection.sessionUpdate({
        sessionId: 'coalesce-waiter-history-page',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
          _meta: { parentToolCallId: 'agent-1' },
        },
      });
    }
    await handle.agentConnection.sessionUpdate({
      sessionId: 'coalesce-waiter-history-page',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'root-after' },
      },
    });

    const second = bridge.loadSession({
      sessionId: 'coalesce-waiter-history-page',
      workspaceCwd: WS_A,
      historyReplay: 'response',
      historyPageSize: 100,
      liveReplayMode: 'summary',
    });

    load.resolve({});
    const [r1, r2] = await Promise.all([first, second]);
    expect(handle.agent.loadSessionCalls).toHaveLength(1);

    // The owner keeps its full-mode replay, truncation marker included.
    expect(r1.liveJournal).toContainEqual(
      expect.objectContaining({ type: 'history_truncated' }),
    );

    // The waiter requested a history page, so its recompute takes the
    // refreshedReplayFieldsFor arm; the settle fallback must project with
    // the WAITER's mode, not the owner's.
    expect(
      handle.agent.extMethodCalls.some(
        (call) => call.method === SERVE_STATUS_EXT_METHODS.sessionTranscript,
      ),
    ).toBe(true);
    expect(r2.liveJournal).not.toContainEqual(
      expect.objectContaining({ type: 'history_truncated' }),
    );
    expect(r2.liveJournal).not.toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          update: expect.objectContaining({
            _meta: { parentToolCallId: 'agent-1' },
          }),
        }),
      }),
    );
    const waiterJournal = JSON.stringify(r2.liveJournal);
    expect(waiterJournal).toContain('root-before');
    expect(waiterJournal).toContain('root-after');
    expect(waiterJournal).not.toContain('nested-');
    await bridge.shutdown();
  });

  it('rejects a coalesced summary waiter when the channel dies during its replay recompute', async () => {
    const load = deferred<LoadSessionResponse>();
    const transcript = deferred<Record<string, unknown>>();
    const handle = makeChannel({
      loadSessionImpl: () => load.promise,
      // Park the waiter's transcript-page fetch on a deferred so the
      // channel can die deterministically mid-await.
      extMethodImpl: (method) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionTranscript) {
          return transcript.promise;
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
    });

    const first = bridge.loadSession({
      sessionId: 'coalesce-waiter-channel-death',
      workspaceCwd: WS_A,
      historyReplay: 'response',
      historyPageSize: 100,
      liveReplayMode: 'full',
    });
    await vi.waitFor(() => {
      expect(handle.agent.loadSessionCalls).toHaveLength(1);
    });

    // A summary load with a history page coalesces onto the in-flight full
    // restore; its recompute takes the `refreshedReplayFieldsFor` arm.
    const second = bridge.loadSession({
      sessionId: 'coalesce-waiter-channel-death',
      workspaceCwd: WS_A,
      historyReplay: 'response',
      historyPageSize: 100,
      liveReplayMode: 'summary',
    });

    load.resolve({});
    const owner = await first;
    expect(owner.attached).toBe(false);

    // Once the waiter is parked on the transcript fetch, kill the channel
    // out from under it. `refreshedReplayFieldsFor` swallows the fetch
    // failure into the in-memory fallback, so only the post-recompute
    // re-assert can stop the waiter attaching to the torn-down session.
    await vi.waitFor(() => {
      expect(
        handle.agent.extMethodCalls.some(
          (call) => call.method === SERVE_STATUS_EXT_METHODS.sessionTranscript,
        ),
      ).toBe(true);
    });
    handle.crash({ exitCode: null, signalCode: 'SIGKILL' });
    transcript.reject(new Error('channel gone'));

    await expect(second).rejects.toBeInstanceOf(SessionNotFoundError);
    expect(bridge.sessionCount).toBe(0);
    await bridge.shutdown();
  });

  it('survives spawn-owner disconnect kill while a coalesced restore is mid-flight', async () => {
    let releaseLoad: ((value: LoadSessionResponse) => void) | undefined;
    const factory: ChannelFactory = async () =>
      makeChannel({
        loadSessionImpl: () =>
          new Promise<LoadSessionResponse>((resolve) => {
            releaseLoad = resolve;
          }),
      }).channel;
    const bridge = makeBridge({ channelFactory: factory });

    const first = bridge.loadSession({
      sessionId: 'race-target',
      workspaceCwd: WS_A,
    });
    for (let i = 0; i < 50 && !releaseLoad; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(releaseLoad).toBeDefined();

    // Second caller coalesces synchronously and reserves the attach.
    const second = bridge.loadSession({
      sessionId: 'race-target',
      workspaceCwd: WS_A,
    });

    releaseLoad!({});
    const r1 = await first;
    expect(r1.attached).toBe(false);

    // First caller "disconnected" — simulate by issuing the same
    // disconnect-cleanup the route handler would. The
    // `requireZeroAttaches` guard MUST see B's reserved attach and
    // skip the kill, otherwise B observes a 404'd sessionId on its
    // next call.
    await bridge.killSession(r1.sessionId, { requireZeroAttaches: true });

    // The session must still be alive for B.
    expect(bridge.sessionCount).toBe(1);
    const r2 = await second;
    expect(r2.attached).toBe(true);
    expect(r2.sessionId).toBe('race-target');

    await bridge.shutdown();
  });

  it('does not kill the channel when the last live session leaves while a restore is pending', async () => {
    let releaseLoad: ((value: LoadSessionResponse) => void) | undefined;
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel({
        loadSessionImpl: () =>
          new Promise<LoadSessionResponse>((resolve) => {
            releaseLoad = resolve;
          }),
      });
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({ channelFactory: factory });

    // Spawn a regular session first, then kick off a slow restore on
    // the same channel.
    const spawned = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const restore = bridge.loadSession({
      sessionId: 'pending-restore',
      workspaceCwd: WS_A,
    });
    for (let i = 0; i < 50 && !releaseLoad; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(releaseLoad).toBeDefined();

    // Kill the only registered session; the channel must NOT die
    // because pendingRestoreIds is non-empty.
    await bridge.killSession(spawned.sessionId);
    expect(handles[0]?.killed).toBe(false);

    // Let the restore finish — it joins the channel as the new
    // sole session.
    releaseLoad!({});
    const restored = await restore;
    expect(restored.sessionId).toBe('pending-restore');
    expect(bridge.sessionCount).toBe(1);
    expect(handles[0]?.killed).toBe(false);

    await bridge.shutdown();
  });

  it('does not kill the channel when restore fails while a spawn is pending', async () => {
    const handles: ChannelHandle[] = [];
    const newSession = deferred<NewSessionResponse>();
    const factory: ChannelFactory = async () => {
      const h = makeChannel({
        newSessionImpl: () => newSession.promise,
        loadSessionImpl: () => {
          throw new Error('restore failed while spawn pending');
        },
      });
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({ channelFactory: factory });

    const spawn = bridge.spawnOrAttach({ workspaceCwd: WS_A });
    for (
      let i = 0;
      i < 50 && handles[0]?.agent.newSessionCalls.length !== 1;
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(handles).toHaveLength(1);
    expect(handles[0]!.agent.newSessionCalls).toHaveLength(1);

    await expect(
      bridge.loadSession({
        sessionId: 'failed-restore',
        workspaceCwd: WS_A,
      }),
    ).rejects.toThrow();
    expect(handles[0]!.killed).toBe(false);

    newSession.resolve({ sessionId: 'spawned-after-restore-failure' });
    const spawned = await spawn;
    expect(spawned.sessionId).toBe('spawned-after-restore-failure');
    expect(handles[0]!.killed).toBe(false);

    await bridge.shutdown();
  });

  it('reaps a sole failed restore even with a positive idle timeout', async () => {
    const handle = makeChannel({
      loadSessionImpl: () => {
        throw new Error('restore failed on an empty channel');
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      channelIdleTimeoutMs: 60_000,
    });

    await expect(
      bridge.loadSession({
        sessionId: 'failed-restore',
        workspaceCwd: WS_A,
      }),
    ).rejects.toThrow();
    expect(handle.killed).toBe(true);

    await bridge.shutdown();
  });

  it('keeps a shared channel usable when restore fails beside a live session', async () => {
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel({
        loadSessionImpl: () => {
          throw new Error('restore failed beside live session');
        },
        extMethodImpl: () => ({
          language: 'en',
          outputLanguage: null,
          refreshed: false,
        }),
      });
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({
      channelFactory: factory,
      channelIdleTimeoutMs: 60_000,
    });

    const live = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await expect(
      bridge.loadSession({
        sessionId: 'failed-restore',
        workspaceCwd: WS_A,
      }),
    ).rejects.toThrow();
    expect(handles[0]!.killed).toBe(false);

    await expect(
      bridge.setSessionLanguage(live.sessionId, {
        language: 'en',
        syncOutputLanguage: false,
      }),
    ).resolves.toMatchObject({
      language: 'en',
      outputLanguage: null,
      refreshed: false,
    });
    expect(handles).toHaveLength(1);
    expect(handles[0]!.agent.extMethodCalls).toHaveLength(1);

    await bridge.closeSession(live.sessionId);
    expect(handles[0]!.killed).toBe(false);

    const next = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(next.sessionId).toBeTruthy();
    expect(handles).toHaveLength(1);

    await bridge.shutdown();
  });

  it('does not promote a restored session into the omitted-id attach default', async () => {
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel({
        loadSessionImpl: () => ({}),
      });
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({ channelFactory: factory });

    await bridge.loadSession({
      sessionId: 'persisted-explicit',
      workspaceCwd: WS_A,
    });
    // A subsequent omitted-id `POST /session` (single scope) MUST
    // create a fresh session rather than silently attaching to the
    // explicitly restored one.
    const spawned = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(spawned.sessionId).not.toBe('persisted-explicit');
    expect(spawned.attached).toBe(false);
    expect(bridge.sessionCount).toBe(2);

    await bridge.shutdown();
  });

  it('maps a missing persisted session and arms idle channel reaping', async () => {
    vi.useFakeTimers();
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel({
        loadSessionImpl: (p) => {
          throw RequestError.resourceNotFound(`session:${p.sessionId}`);
        },
      });
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({
      channelFactory: factory,
      channelIdleTimeoutMs: 5_000,
    });

    try {
      await expect(
        bridge.loadSession({
          sessionId: 'missing-persisted',
          workspaceCwd: WS_A,
        }),
      ).rejects.toMatchObject({
        name: 'SessionNotFoundError',
        sessionId: 'missing-persisted',
      });
      expect(bridge.sessionCount).toBe(0);
      expect(handles[0]?.killed).toBe(false);

      await vi.advanceTimersByTimeAsync(5_001);

      expect(handles[0]?.killed).toBe(true);
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  // The `isAcpSessionResourceNotFound` `message`-fallback path can't
  // be exercised through the FakeAgent end-to-end: the ACP SDK
  // normalizes non-RequestError throws to `-32603 Internal error`,
  // so a fake-agent thrown plain Object with `code: -32002` arrives
  // at the bridge as -32603 with the original message buried under
  // `data.details`. The fallback covers ACP variants that emit the
  // URI in `message` directly (without `data.uri`); the primary
  // `data.uri` path is covered by the test above. The exact-match
  // tightening (vs. substring) is exercised by inspection.

  it('rejects load while a resume for the same session is in flight', async () => {
    let releaseResume: (() => void) | undefined;
    const factory: ChannelFactory = async () =>
      makeChannel({
        resumeSessionImpl: () =>
          new Promise<ResumeSessionResponse>((resolve) => {
            releaseResume = () => resolve({});
          }),
      }).channel;
    const bridge = makeBridge({ channelFactory: factory });

    const resume = bridge.resumeSession({
      sessionId: 'persisted-race',
      workspaceCwd: WS_A,
    });
    for (let i = 0; i < 50 && !releaseResume; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(releaseResume).toBeDefined();

    await expect(
      bridge.loadSession({
        sessionId: 'persisted-race',
        workspaceCwd: WS_A,
      }),
    ).rejects.toBeInstanceOf(RestoreInProgressError);

    releaseResume?.();
    await resume;
    await bridge.shutdown();
  });

  it('rejects resume while a load for the same session is in flight (mirror of load-on-resume)', async () => {
    let releaseLoad: (() => void) | undefined;
    const factory: ChannelFactory = async () =>
      makeChannel({
        loadSessionImpl: () =>
          new Promise<LoadSessionResponse>((resolve) => {
            releaseLoad = () => resolve({});
          }),
      }).channel;
    const bridge = makeBridge({ channelFactory: factory });

    const load = bridge.loadSession({
      sessionId: 'persisted-mirror',
      workspaceCwd: WS_A,
    });
    for (let i = 0; i < 50 && !releaseLoad; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(releaseLoad).toBeDefined();

    // Resume coalescing onto load would silently subscribe the
    // resume client to history-replay frames it explicitly opted
    // out of; it must throw instead.
    await expect(
      bridge.resumeSession({
        sessionId: 'persisted-mirror',
        workspaceCwd: WS_A,
      }),
    ).rejects.toBeInstanceOf(RestoreInProgressError);

    releaseLoad?.();
    await load;
    await bridge.shutdown();
  });

  it('does not kill a shared channel when one of multiple pending restores fails', async () => {
    let releaseGood: (() => void) | undefined;
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel({
        loadSessionImpl: (p) => {
          if (p.sessionId === 'bad-restore') {
            throw RequestError.resourceNotFound(`session:${p.sessionId}`);
          }
          return new Promise<LoadSessionResponse>((resolve) => {
            releaseGood = () => resolve({});
          });
        },
      });
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({ channelFactory: factory });

    const good = bridge.loadSession({
      sessionId: 'good-restore',
      workspaceCwd: WS_A,
    });
    for (
      let i = 0;
      i < 50 && handles[0]?.agent.loadSessionCalls.length !== 1;
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(handles[0]?.agent.loadSessionCalls[0]?.sessionId).toBe(
      'good-restore',
    );

    await expect(
      bridge.loadSession({
        sessionId: 'bad-restore',
        workspaceCwd: WS_A,
      }),
    ).rejects.toBeInstanceOf(SessionNotFoundError);
    expect(handles[0]?.killed).toBe(false);

    releaseGood?.();
    await expect(good).resolves.toMatchObject({
      sessionId: 'good-restore',
      attached: false,
    });

    await bridge.shutdown();
  });
});
