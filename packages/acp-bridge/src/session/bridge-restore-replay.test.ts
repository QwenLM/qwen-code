/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { AgentSideConnection } from '@agentclientprotocol/sdk';
import type {
  LoadSessionResponse,
  ResumeSessionResponse,
} from '@agentclientprotocol/sdk';
import {
  RestoreInProgressError,
  SessionNotFoundError,
} from '../bridgeErrors.js';
import { SERVE_STATUS_EXT_METHODS } from '../status.js';
import type { ChannelFactory } from '../channel/channel.js';
import { createInMemoryChannel } from '../channel/inMemoryChannel.js';
import { EventBus } from '../eventBus.js';
import {
  DAEMON_SUPPRESS_WORKTREE_CONTEXT_RESTORE_META_KEY,
  DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY,
} from '../bridgeTypes.js';
import {
  FakeAgent,
  type ChannelHandle,
  makeBridge,
  makeChannel,
  WS_A,
} from '../internal/testUtils.js';
import { deferred } from '../internal/bridge-test-helpers.js';

describe('createAcpSessionBridge — session restore replay', () => {
  it('backfills historyAnchorRecordId from the transcript when the truncation marker carries no recordId', async () => {
    // Live-session regression: recordId is only stamped during replay of
    // the persisted transcript, never on the live stream. A seeded replay
    // whose events carry no recordId produces a truncation marker with no
    // anchor; an attach that falls back to the in-memory snapshot (no
    // historyPageSize) must then backfill `historyAnchorRecordId` from
    // the persisted transcript so the client can still page backward.
    let transcriptCalls = 0;
    const factory: ChannelFactory = async () =>
      makeChannel({
        loadSessionImpl: () => ({
          _meta: {
            'qwen.session.loadReplay': {
              v: 1,
              updates: [
                {
                  sessionUpdate: 'user_message_chunk',
                  content: { type: 'text', text: `old-${'x'.repeat(600)}` },
                },
                {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: `new-${'y'.repeat(600)}` },
                },
              ],
            },
          },
        }),
        extMethodImpl: (method, params) => {
          if (method !== SERVE_STATUS_EXT_METHODS.sessionTranscript) {
            throw new Error(`unexpected extMethod ${method}`);
          }
          transcriptCalls += 1;
          return {
            v: 1,
            sessionId: params['sessionId'],
            // Two-record page (chronological ascending): the backfill
            // must return the OLDEST recordId (first hit), not the
            // newest — a conservative anchor that cannot re-fetch
            // records the client already displays.
            events: [
              {
                v: 1,
                type: 'session_update',
                data: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'persisted oldest' },
                  _meta: { 'qwen.session.recordId': 'record-oldest' },
                },
              },
              {
                v: 1,
                type: 'session_update',
                data: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'persisted newest' },
                  _meta: { 'qwen.session.recordId': 'record-newest' },
                },
              },
            ],
            hasMore: true,
          };
        },
      }).channel;
    const bridge = makeBridge({
      channelFactory: factory,
      compactedReplayMaxBytes: 512,
    });

    // First load seeds the in-memory snapshot. The seeded updates carry
    // no recordId, so the truncation marker has none either.
    const loaded = await bridge.loadSession({
      sessionId: 'anchor-backfill',
      workspaceCwd: WS_A,
      historyReplay: 'response',
      historyPageSize: 100,
    });
    expect(loaded.compactedReplay?.[0]?.type).toBe('history_truncated');
    expect(loaded.compactedReplay?.[0]?.data).not.toHaveProperty('recordId');

    // Attach WITHOUT historyPageSize → in-memory snapshot path → marker
    // still has no recordId → daemon backfills from the transcript.
    const attached = await bridge.loadSession({
      sessionId: loaded.sessionId,
      workspaceCwd: WS_A,
      clientId: loaded.clientId,
      historyReplay: 'response',
    });
    expect(attached.historyAnchorRecordId).toBe('record-oldest');
    expect(transcriptCalls).toBeGreaterThan(0);

    await bridge.shutdown();
  });

  it('skips transcript backfill when the truncation marker already carries a recordId', async () => {
    // When the compaction engine stamps a recordId on the marker (e.g.
    // a prior turn boundary was ingested then evicted), the backfill
    // must not fire — the client can anchor on the marker directly.
    let transcriptCalls = 0;
    const factory: ChannelFactory = async () =>
      makeChannel({
        loadSessionImpl: () => ({
          _meta: {
            'qwen.session.loadReplay': {
              v: 1,
              updates: [
                {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: `old-${'x'.repeat(600)}` },
                  _meta: { 'qwen.session.recordId': 'record-seeded' },
                },
                {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: `new-${'y'.repeat(600)}` },
                },
              ],
            },
          },
        }),
        extMethodImpl: (method, params) => {
          if (method !== SERVE_STATUS_EXT_METHODS.sessionTranscript) {
            throw new Error(`unexpected extMethod ${method}`);
          }
          transcriptCalls += 1;
          return {
            v: 1,
            sessionId: params['sessionId'],
            events: [],
            hasMore: false,
          };
        },
      }).channel;
    const bridge = makeBridge({
      channelFactory: factory,
      compactedReplayMaxBytes: 512,
    });

    const loaded = await bridge.loadSession({
      sessionId: 'marker-has-anchor',
      workspaceCwd: WS_A,
      historyReplay: 'response',
      historyPageSize: 100,
    });
    // The seeded recordId survives on the marker via the pre-scan.
    expect(loaded.compactedReplay?.[0]?.type).toBe('history_truncated');
    expect(loaded.compactedReplay?.[0]?.data).toMatchObject({
      recordId: 'record-seeded',
    });

    // Attach WITHOUT historyPageSize → in-memory snapshot path → marker
    // already carries a recordId → no backfill RPC.
    transcriptCalls = 0;
    const attached = await bridge.loadSession({
      sessionId: loaded.sessionId,
      workspaceCwd: WS_A,
      clientId: loaded.clientId,
      historyReplay: 'response',
    });
    expect(attached.historyAnchorRecordId).toBeUndefined();
    expect(transcriptCalls).toBe(0);

    await bridge.shutdown();
  });

  it('rejects oversized response-mode load replay payloads', async () => {
    const factory: ChannelFactory = async () =>
      makeChannel({
        loadSessionImpl: () => ({
          _meta: {
            'qwen.session.loadReplay': {
              v: 1,
              updates: Array.from({ length: 10_001 }, () => ({
                sessionUpdate: 'agent_message_chunk',
              })),
            },
          },
        }),
      }).channel;
    const bridge = makeBridge({ channelFactory: factory });

    await expect(
      bridge.loadSession({
        sessionId: 'persisted-huge-bulk-history',
        workspaceCwd: WS_A,
        historyReplay: 'response',
      }),
    ).rejects.toThrow(
      'qwen.session.loadReplay updates exceed limit (10001 > 10000)',
    );

    await bridge.shutdown();
  });

  it('removes a response-mode restore entry if replay seeding throws', async () => {
    const seedSpy = vi
      .spyOn(EventBus.prototype, 'seedReplayEvents')
      .mockImplementationOnce(() => {
        throw new Error('seed boom');
      });
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel({
        loadSessionImpl: () => ({
          _meta: {
            'qwen.session.loadReplay': {
              v: 1,
              updates: [{ sessionUpdate: 'agent_message_chunk' }],
            },
          },
        }),
      });
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({ channelFactory: factory });

    try {
      await expect(
        bridge.loadSession({
          sessionId: 'persisted-seed-fails',
          workspaceCwd: WS_A,
          historyReplay: 'response',
        }),
      ).rejects.toThrow('seed boom');
      expect(bridge.sessionCount).toBe(0);
      expect(handles[0]?.killed).toBe(true);

      await expect(
        bridge.loadSession({
          sessionId: 'persisted-seed-fails',
          workspaceCwd: WS_A,
          historyReplay: 'response',
        }),
      ).resolves.toMatchObject({
        sessionId: 'persisted-seed-fails',
        attached: false,
      });
      expect(
        handles.reduce(
          (count, handle) => count + handle.agent.loadSessionCalls.length,
          0,
        ),
      ).toBe(2);
    } finally {
      seedSpy.mockRestore();
      await bridge.shutdown();
    }
  });

  it('reports the bad index when response-mode load replay is invalid', async () => {
    const factory: ChannelFactory = async () =>
      makeChannel({
        loadSessionImpl: () => ({
          _meta: {
            'qwen.session.loadReplay': {
              v: 1,
              updates: [
                { sessionUpdate: 'agent_message_chunk' },
                { sessionUpdate: 'future_update_type' },
              ],
            },
          },
        }),
      }).channel;
    const bridge = makeBridge({ channelFactory: factory });

    await expect(
      bridge.loadSession({
        sessionId: 'persisted-bad-bulk-history',
        workspaceCwd: WS_A,
        historyReplay: 'response',
      }),
    ).rejects.toThrow(
      /Invalid qwen\.session\.loadReplay update at index 1 .*count=2.*future_update_type/,
    );

    await bridge.shutdown();
  });

  it('orders response-mode replay before restore-time buffered events', async () => {
    let capturedConn: AgentSideConnection | undefined;
    const factory: ChannelFactory = async () => {
      const { clientStream, agentStream } = createInMemoryChannel();
      const fakeAgent = new FakeAgent({
        loadSessionImpl: async (p) => {
          void capturedConn!.extNotification(
            'qwen/notify/session/mcp-budget-event',
            {
              v: 1,
              sessionId: p.sessionId,
              kind: 'budget_warning',
              liveCount: 4,
              reservedCount: 4,
              budget: 4,
              thresholdRatio: 0.75,
              mode: 'warn',
            },
          );
          await new Promise((r) => setTimeout(r, 20));
          return {
            _meta: {
              'qwen.session.loadReplay': {
                v: 1,
                updates: [
                  {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'loaded answer' },
                  },
                ],
              },
            },
          };
        },
      });
      capturedConn = new AgentSideConnection(() => fakeAgent, agentStream);
      return {
        stream: clientStream,
        exited: new Promise<
          | { exitCode: number | null; signalCode: NodeJS.Signals | null }
          | undefined
        >(() => {}),
        kill: async () => {},
        killSync: () => {},
      };
    };
    const bridge = makeBridge({ channelFactory: factory });

    const loaded = await bridge.loadSession({
      sessionId: 'bulk-replay-plus-early-event',
      workspaceCwd: WS_A,
      historyReplay: 'response',
    });

    expect(loaded.compactedReplay?.map((event) => event.type)).toEqual([
      'session_update',
    ]);
    expect(loaded.liveJournal?.map((event) => event.type)).toEqual([
      'mcp_budget_warning',
    ]);
    expect(loaded.compactedReplay?.[0]?.id).toBe(1);
    expect(loaded.liveJournal?.[0]?.id).toBe(2);

    await bridge.shutdown();
  });

  it('keeps restore-time session updates after response-mode replay seeding', async () => {
    let capturedConn: AgentSideConnection | undefined;
    const factory: ChannelFactory = async () => {
      const { clientStream, agentStream } = createInMemoryChannel();
      const fakeAgent = new FakeAgent({
        loadSessionImpl: async (p) => {
          await capturedConn!.sessionUpdate({
            sessionId: p.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'restore-time notice' },
            },
          });
          await new Promise((r) => setTimeout(r, 20));
          return {
            _meta: {
              'qwen.session.loadReplay': {
                v: 1,
                updates: [
                  {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'loaded answer' },
                  },
                ],
              },
            },
          };
        },
      });
      capturedConn = new AgentSideConnection(() => fakeAgent, agentStream);
      return {
        stream: clientStream,
        exited: new Promise<
          | { exitCode: number | null; signalCode: NodeJS.Signals | null }
          | undefined
        >(() => {}),
        kill: async () => {},
        killSync: () => {},
      };
    };
    const bridge = makeBridge({ channelFactory: factory });

    const loaded = await bridge.loadSession({
      sessionId: 'bulk-replay-with-live-update',
      workspaceCwd: WS_A,
      historyReplay: 'response',
    });

    expect(loaded.compactedReplay?.map((event) => event.type)).toEqual([
      'session_update',
    ]);
    expect(loaded.liveJournal?.map((event) => event.type)).toEqual([
      'session_update',
    ]);
    expect(loaded.compactedReplay?.[0]?.data).toMatchObject({
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'loaded answer' },
      },
    });
    expect(loaded.liveJournal?.[0]?.id).toBeGreaterThan(
      loaded.compactedReplay?.[0]?.id ?? 0,
    );
    expect(loaded.liveJournal?.[0]?.data).toMatchObject({
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'restore-time notice' },
      },
    });

    await bridge.shutdown();
  });

  it('buffers load replay events until the restored session is registered', async () => {
    let capturedConn: AgentSideConnection | undefined;
    const factory: ChannelFactory = async () => {
      const { clientStream, agentStream } = createInMemoryChannel();
      const fakeAgent = new FakeAgent({
        loadSessionImpl: async (p) => {
          await capturedConn!.sessionUpdate({
            sessionId: p.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'replayed' },
            },
          });
          return {};
        },
      });
      capturedConn = new AgentSideConnection(() => fakeAgent, agentStream);
      return {
        stream: clientStream,
        exited: new Promise<
          | { exitCode: number | null; signalCode: NodeJS.Signals | null }
          | undefined
        >(() => {}),
        kill: async () => {},
        killSync: () => {},
      };
    };
    const bridge = makeBridge({ channelFactory: factory });

    const loaded = await bridge.loadSession({
      sessionId: 'persisted-history',
      workspaceCwd: WS_A,
    });
    const iterator = bridge
      .subscribeEvents(loaded.sessionId, { lastEventId: 0 })
      [Symbol.asyncIterator]();
    let timer: NodeJS.Timeout | undefined;
    const next = await Promise.race([
      iterator.next(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('timed out waiting for replay event')),
          500,
        );
      }),
    ]);
    if (timer) clearTimeout(timer);

    expect(next.value.type).toBe('session_update');
    expect(next.value.data).toMatchObject({
      sessionId: 'persisted-history',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { text: 'replayed' },
      },
    });

    await iterator.return?.();
    await bridge.shutdown();
  });

  it('keeps streamed load replay if response mode returns no bulk payload', async () => {
    let capturedConn: AgentSideConnection | undefined;
    const factory: ChannelFactory = async () => {
      const { clientStream, agentStream } = createInMemoryChannel();
      const fakeAgent = new FakeAgent({
        loadSessionImpl: async (p) => {
          expect(p._meta).toMatchObject({
            'qwen.session.loadReplayMode': 'bulk',
          });
          await capturedConn!.sessionUpdate({
            sessionId: p.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'legacy-streamed' },
            },
          });
          return {};
        },
      });
      capturedConn = new AgentSideConnection(() => fakeAgent, agentStream);
      return {
        stream: clientStream,
        exited: new Promise<
          | { exitCode: number | null; signalCode: NodeJS.Signals | null }
          | undefined
        >(() => {}),
        kill: async () => {},
        killSync: () => {},
      };
    };
    const bridge = makeBridge({ channelFactory: factory });

    const loaded = await bridge.loadSession({
      sessionId: 'persisted-history-response-fallback',
      workspaceCwd: WS_A,
      historyReplay: 'response',
    });

    expect(loaded.liveJournal).toHaveLength(1);
    expect(loaded.liveJournal?.[0]?.data).toMatchObject({
      sessionId: 'persisted-history-response-fallback',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { text: 'legacy-streamed' },
      },
    });

    await bridge.shutdown();
  });

  it('resumes an existing ACP session without calling session/load', async () => {
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel({
        resumeSessionImpl: () => ({ modes: null }),
      });
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({ channelFactory: factory });

    const resumed = await bridge.resumeSession({
      sessionId: 'persisted-2',
      workspaceCwd: WS_A,
      suppressWorktreeContextRestore: true,
      deferAutomaticWorkUntilCwdRestore: true,
    });

    expect(resumed).toEqual({
      sessionId: 'persisted-2',
      workspaceCwd: WS_A,
      attached: false,
      clientId: expect.stringMatching(/^client_/),
      createdAt: expect.any(String),
      hasActivePrompt: false,
      state: { modes: null },
      lastEventId: 0,
      eventEpoch: expect.any(String),
    });
    expect(handles[0]?.agent.loadSessionCalls).toHaveLength(0);
    expect(handles[0]?.agent.resumeSessionCalls).toEqual([
      {
        _meta: {
          [DAEMON_SUPPRESS_WORKTREE_CONTEXT_RESTORE_META_KEY]: true,
          [DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY]: true,
        },
        sessionId: 'persisted-2',
        cwd: WS_A,
        mcpServers: [],
      },
    ]);

    await bridge.shutdown();
  });

  it('replays restore-time updates after a fresh resume', async () => {
    let capturedConn: AgentSideConnection | undefined;
    const factory: ChannelFactory = async () => {
      const { clientStream, agentStream } = createInMemoryChannel();
      const fakeAgent = new FakeAgent({
        resumeSessionImpl: async (p) => {
          await capturedConn!.sessionUpdate({
            sessionId: p.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'resume-time notice' },
            },
          });
          return { modes: null };
        },
      });
      capturedConn = new AgentSideConnection(() => fakeAgent, agentStream);
      return {
        stream: clientStream,
        exited: new Promise<
          | { exitCode: number | null; signalCode: NodeJS.Signals | null }
          | undefined
        >(() => {}),
        kill: async () => {},
        killSync: () => {},
      };
    };
    const bridge = makeBridge({ channelFactory: factory });

    const resumed = await bridge.resumeSession({
      sessionId: 'resumed-with-live-update',
      workspaceCwd: WS_A,
    });
    expect(resumed.lastEventId).toBe(0);

    const iterator = bridge
      .subscribeEvents(resumed.sessionId, { lastEventId: resumed.lastEventId })
      [Symbol.asyncIterator]();
    let timer: NodeJS.Timeout | undefined;
    const next = await Promise.race([
      iterator.next(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('timed out waiting for resumed event')),
          500,
        );
      }),
    ]);
    if (timer) clearTimeout(timer);

    expect(next.value.type).toBe('session_update');
    expect(next.value.data).toMatchObject({
      sessionId: 'resumed-with-live-update',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { text: 'resume-time notice' },
      },
    });

    await iterator.return?.();
    await bridge.shutdown();
  });

  it('attaches to an already live session and returns the cached restore state', async () => {
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel({
        // `_meta` is the permissive escape hatch on the ACP response
        // schema — any record-shaped payload survives the wire. The
        // assertions only need the bridge to forward it intact.
        loadSessionImpl: () => ({ _meta: { tag: 'restored-foo' } }),
      });
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({ channelFactory: factory });

    const loaded = await bridge.loadSession({
      sessionId: 'persisted-3',
      workspaceCwd: WS_A,
    });
    const attached = await bridge.resumeSession({
      sessionId: 'persisted-3',
      workspaceCwd: WS_A,
    });

    expect(loaded.attached).toBe(false);
    expect(loaded.state).toEqual({ _meta: { tag: 'restored-foo' } });
    // Late attachers must observe the SAME restore state the original
    // caller saw — `entry.restoreState` is cached at load time.
    expect(attached).toEqual({
      sessionId: 'persisted-3',
      workspaceCwd: WS_A,
      attached: true,
      clientId: expect.stringMatching(/^client_/),
      createdAt: expect.any(String),
      hasActivePrompt: false,
      state: { _meta: { tag: 'restored-foo' } },
      lastEventId: expect.any(Number),
      eventEpoch: expect.any(String),
    });
    expect(attached.clientId).not.toBe(loaded.clientId);
    expect(handles[0]?.agent.loadSessionCalls).toHaveLength(1);
    expect(handles[0]?.agent.resumeSessionCalls).toHaveLength(0);

    await bridge.shutdown();
  });

  it('propagates the original ACP state to coalesced restore waiters', async () => {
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
      sessionId: 'coalesce-state',
      workspaceCwd: WS_A,
    });
    // Wait for the first call to register inFlight before issuing
    // the second.
    for (let i = 0; i < 50 && !releaseLoad; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(releaseLoad).toBeDefined();
    const second = bridge.loadSession({
      sessionId: 'coalesce-state',
      workspaceCwd: WS_A,
    });

    releaseLoad!({ _meta: { tag: 'restored-baz' } });
    const [r1, r2] = await Promise.all([first, second]);

    expect(r1.attached).toBe(false);
    expect(r1.state).toEqual({ _meta: { tag: 'restored-baz' } });
    expect(r2.attached).toBe(true);
    // Coalesced waiter sees the same state, not `{}`.
    expect(r2.state).toEqual({ _meta: { tag: 'restored-baz' } });

    await bridge.shutdown();
  });

  it('preserves summary replay when a restore loses the registration race', async () => {
    const load = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: () => load.promise,
      newSessionImpl: () => ({ sessionId: 'raced-summary' }),
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 5,
      maxJournalEvents: 2,
      channelFactory: async () => handle.channel,
    });

    const restoring = bridge.loadSession({
      sessionId: 'raced-summary',
      workspaceCwd: WS_A,
      historyReplay: 'response',
      liveReplayMode: 'summary',
    });
    await vi.waitFor(() => {
      expect(handle.agent.loadSessionCalls).toHaveLength(1);
    });
    await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
    });
    await handle.agentConnection.sessionUpdate({
      sessionId: 'raced-summary',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'agent-1',
        status: 'in_progress',
      },
    });
    await handle.agentConnection.sessionUpdate({
      sessionId: 'raced-summary',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'nested detail' },
        _meta: { parentToolCallId: 'agent-1' },
      },
    });
    await handle.agentConnection.sessionUpdate({
      sessionId: 'raced-summary',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'agent-1',
        status: 'completed',
      },
    });

    load.resolve({});
    const restored = await restoring;

    expect(restored.attached).toBe(true);
    expect(restored.liveJournal).not.toContainEqual(
      expect.objectContaining({ type: 'history_truncated' }),
    );
    expect(restored.liveJournal?.map((event) => event.id)).toEqual([1, 3]);

    await bridge.shutdown();
  });

  it('embeds the artifact snapshot when a restore loses the registration race', async () => {
    const load = deferred<LoadSessionResponse>();
    const handle = makeChannel({
      loadSessionImpl: () => load.promise,
      newSessionImpl: () => ({ sessionId: 'raced-artifacts' }),
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 5,
      channelFactory: async () => handle.channel,
    });

    const restoring = bridge.loadSession({
      sessionId: 'raced-artifacts',
      workspaceCwd: WS_A,
    });
    await vi.waitFor(() => {
      expect(handle.agent.loadSessionCalls).toHaveLength(1);
    });
    // Another caller registers the session while the restore is in flight.
    await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
    });
    await bridge.addSessionArtifact(
      'raced-artifacts',
      {
        title: 'Raced artifact',
        kind: 'link',
        storage: 'external_url',
        source: 'client',
        url: 'https://example.com/raced',
        retention: 'restorable',
        clientRetained: true,
      },
      {},
    );

    load.resolve({});
    const restored = await restoring;

    // The raced attach return must carry the live snapshot, like the fresh
    // restore and warm re-attach returns do.
    expect(restored.attached).toBe(true);
    expect(restored.artifacts).toMatchObject([
      { title: 'Raced artifact', url: 'https://example.com/raced' },
    ]);

    await bridge.shutdown();
  });

  it('coalesces response restores with the same history page', async () => {
    const sessionId = '5328e914-58a7-4a31-a966-e32e7fe9ef1a';
    const requestedSessionId = sessionId.toUpperCase();
    const load = deferred<LoadSessionResponse>();
    const handle = makeChannel({ loadSessionImpl: () => load.promise });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    expect(bridge.hasSessionOrPendingRegistration(sessionId)).toBe(false);

    const first = bridge.loadSession({
      sessionId: requestedSessionId,
      workspaceCwd: WS_A,
      historyReplay: 'response',
      historyPageSize: 100,
    });
    for (let i = 0; i < 50 && handle.agent.loadSessionCalls.length !== 1; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(() => bridge.getSessionSummary(requestedSessionId)).toThrow(
      SessionNotFoundError,
    );
    expect(bridge.hasSessionOrPendingRegistration(sessionId)).toBe(true);
    const second = bridge.loadSession({
      sessionId: requestedSessionId,
      workspaceCwd: WS_A,
      historyReplay: 'response',
      historyPageSize: 100,
    });

    load.resolve({ _meta: { tag: 'same-page' } });
    const [owner, waiter] = await Promise.all([first, second]);

    expect(handle.agent.loadSessionCalls).toHaveLength(1);
    expect(handle.agent.loadSessionCalls[0]?._meta).toMatchObject({
      'qwen.session.loadReplayMode': 'bulk',
      'qwen.session.loadReplayPageSize': 100,
    });
    expect(owner).toMatchObject({
      attached: false,
      state: { _meta: { tag: 'same-page' } },
    });
    expect(waiter).toMatchObject({
      attached: true,
      state: { _meta: { tag: 'same-page' } },
    });
    expect(waiter.clientId).not.toBe(owner.clientId);

    await bridge.shutdown();
  });

  it.each([0, 501, 1.5])(
    'rejects invalid response history page %s before restore',
    async (historyPageSize) => {
      const handle = makeChannel();
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
      });

      await expect(
        bridge.loadSession({
          sessionId: 'invalid-page',
          workspaceCwd: WS_A,
          historyReplay: 'response',
          historyPageSize,
        }),
      ).rejects.toThrow('Invalid historyPageSize');
      expect(handle.agent.loadSessionCalls).toHaveLength(0);
      await bridge.shutdown();
    },
  );

  it.each(['sumary', null, 0, false])(
    'rejects invalid live replay mode %j before restore',
    async (liveReplayMode) => {
      const handle = makeChannel();
      const channelFactory = vi.fn(async () => handle.channel);
      const bridge = makeBridge({ channelFactory });

      await expect(
        bridge.loadSession({
          sessionId: 'invalid-live-replay-mode',
          workspaceCwd: WS_A,
          liveReplayMode,
        } as unknown as Parameters<typeof bridge.loadSession>[0]),
      ).rejects.toThrow('Invalid liveReplayMode');
      expect(channelFactory).not.toHaveBeenCalled();
      expect(handle.agent.loadSessionCalls).toHaveLength(0);
      expect(() =>
        bridge.getSessionSummary('invalid-live-replay-mode'),
      ).toThrow(SessionNotFoundError);

      await bridge.shutdown();
    },
  );

  it('rejects an invalid live replay mode on resume', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({ channelFactory: async () => handle.channel });

    await expect(
      bridge.resumeSession({
        sessionId: 'invalid-resume-live-replay-mode',
        workspaceCwd: WS_A,
        liveReplayMode: 'sumary',
      } as unknown as Parameters<typeof bridge.resumeSession>[0]),
    ).rejects.toThrow('Invalid liveReplayMode');
    expect(handle.agent.resumeSessionCalls).toHaveLength(0);

    await bridge.shutdown();
  });

  it.each([
    ['a different explicit page', 500],
    ['an omitted page', undefined],
  ] as const)(
    'rejects response restore coalescing with %s',
    async (_label, historyPageSize) => {
      const load = deferred<LoadSessionResponse>();
      const handle = makeChannel({ loadSessionImpl: () => load.promise });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
      });

      const first = bridge.loadSession({
        sessionId: 'mismatched-page',
        workspaceCwd: WS_A,
        historyReplay: 'response',
        historyPageSize: 100,
      });
      for (
        let i = 0;
        i < 50 && handle.agent.loadSessionCalls.length !== 1;
        i++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      await expect(
        bridge.loadSession({
          sessionId: 'mismatched-page',
          workspaceCwd: WS_A,
          historyReplay: 'response',
          ...(historyPageSize !== undefined ? { historyPageSize } : {}),
        }),
      ).rejects.toBeInstanceOf(RestoreInProgressError);

      load.resolve({});
      const restored = await first;
      expect(handle.agent.loadSessionCalls).toHaveLength(1);
      await bridge.killSession(restored.sessionId, {
        requireZeroAttaches: true,
      });
      expect(bridge.sessionCount).toBe(0);
      await bridge.shutdown();
    },
  );

  it('ignores history pages when coalescing streamed loads', async () => {
    const load = deferred<LoadSessionResponse>();
    const handle = makeChannel({ loadSessionImpl: () => load.promise });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });

    const first = bridge.loadSession({
      sessionId: 'stream-pages-ignored',
      workspaceCwd: WS_A,
      historyReplay: 'stream',
      historyPageSize: 100,
    });
    for (let i = 0; i < 50 && handle.agent.loadSessionCalls.length !== 1; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const second = bridge.loadSession({
      sessionId: 'stream-pages-ignored',
      workspaceCwd: WS_A,
      historyReplay: 'stream',
      historyPageSize: 500,
    });

    load.resolve({});
    await Promise.all([first, second]);
    expect(handle.agent.loadSessionCalls).toHaveLength(1);
    expect(handle.agent.loadSessionCalls[0]?._meta).not.toHaveProperty(
      'qwen.session.loadReplayPageSize',
    );
    await bridge.shutdown();
  });

  it('ignores history pages when coalescing resumes', async () => {
    const resume = deferred<ResumeSessionResponse>();
    const handle = makeChannel({
      resumeSessionImpl: () => resume.promise,
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });

    const first = bridge.resumeSession({
      sessionId: 'resume-pages-ignored',
      workspaceCwd: WS_A,
      historyPageSize: 100,
    });
    for (
      let i = 0;
      i < 50 && handle.agent.resumeSessionCalls.length !== 1;
      i++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const second = bridge.resumeSession({
      sessionId: 'resume-pages-ignored',
      workspaceCwd: WS_A,
      historyPageSize: 500,
    });

    resume.resolve({});
    await Promise.all([first, second]);
    expect(handle.agent.resumeSessionCalls).toHaveLength(1);
    await bridge.shutdown();
  });
});
