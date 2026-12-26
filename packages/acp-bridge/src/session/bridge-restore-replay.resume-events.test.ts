/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { AgentSideConnection } from '@agentclientprotocol/sdk';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { BridgeEvent } from '../eventBus.js';
import type { ChannelFactory } from '../channel/channel.js';
import { createInMemoryChannel } from '../channel/inMemoryChannel.js';
import { FakeAgent, makeBridge, WS_A } from '../internal/testUtils.js';
import { deferred } from '../internal/bridge-test-helpers.js';
import { includeRecoveredShellNotices } from './recovered-shell-ack.js';

function makeConnectedFactory(
  handleSetup: (conn: AgentSideConnection, agent: FakeAgent) => void,
  agentOpts: ConstructorParameters<typeof FakeAgent>[0] = {},
): ChannelFactory {
  return async () => {
    const { clientStream, agentStream } = createInMemoryChannel();
    const agent = new FakeAgent(agentOpts);
    const conn = new AgentSideConnection(() => agent, agentStream);
    handleSetup(conn, agent);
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
}

async function firstEvent(
  bridge: ReturnType<typeof makeBridge>,
  sessionId: string,
  lastEventId: number,
) {
  const iterator = bridge
    .subscribeEvents(sessionId, { lastEventId })
    [Symbol.asyncIterator]();
  let timer: NodeJS.Timeout | undefined;
  const next = await Promise.race([
    iterator.next(),
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('timed out waiting for event')),
        500,
      );
    }),
  ]);
  if (timer) clearTimeout(timer);
  await iterator.return?.();
  return next.value;
}

describe('createAcpSessionBridge — resume restore-time event delivery', () => {
  it('keeps cursor 0 on resume retry until a cursor subscriber attaches', async () => {
    let conn!: AgentSideConnection;
    let fakeAgent!: FakeAgent;
    const factory = makeConnectedFactory(
      (connected, agent) => {
        conn = connected;
        fakeAgent = agent;
      },
      {
        resumeSessionImpl: async (p) => {
          await conn.sessionUpdate({
            sessionId: p.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'retry notice' },
            },
          });
          return { modes: null };
        },
      },
    );
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 5,
      channelFactory: factory,
    });

    const first = await bridge.resumeSession({
      sessionId: 'retry-resume',
      workspaceCwd: WS_A,
    });
    expect(first.attached).toBe(false);
    expect(first.lastEventId).toBe(0);
    expect(
      fakeAgent.extMethodCalls.filter(
        (call) =>
          call.method ===
          SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered,
      ),
    ).toHaveLength(0);

    const highCursor = bridge
      .subscribeEvents(first.sessionId, { lastEventId: 1 })
      [Symbol.asyncIterator]();
    await highCursor.next();
    await highCursor.return?.();
    expect(
      fakeAgent.extMethodCalls.filter(
        (call) =>
          call.method ===
          SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered,
      ),
    ).toHaveLength(0);

    const retry = await bridge.resumeSession({
      sessionId: 'retry-resume',
      workspaceCwd: WS_A,
    });
    expect(retry.attached).toBe(true);
    expect(retry.lastEventId).toBe(0);

    const aborted = new AbortController();
    aborted.abort();
    const abortedIterator = bridge
      .subscribeEvents(retry.sessionId, {
        lastEventId: 0,
        signal: aborted.signal,
      })
      [Symbol.asyncIterator]();
    await abortedIterator.next();
    const staleEpochIterator = bridge
      .subscribeEvents(retry.sessionId, {
        lastEventId: 0,
        epoch: 'stale-epoch',
      })
      [Symbol.asyncIterator]();
    await staleEpochIterator.next();
    expect(
      fakeAgent.extMethodCalls.filter(
        (call) =>
          call.method ===
          SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered,
      ),
    ).toHaveLength(0);

    const event = await firstEvent(
      bridge,
      retry.sessionId,
      retry.lastEventId ?? 0,
    );
    expect(event.type).toBe('session_update');
    expect(event.data).toMatchObject({
      sessionId: 'retry-resume',
      update: { content: { text: 'retry notice' } },
    });
    await vi.waitFor(() => {
      expect(fakeAgent.extMethodCalls).toContainEqual({
        method: SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered,
        params: { sessionId: 'retry-resume' },
      });
    });

    const third = await bridge.resumeSession({
      sessionId: 'retry-resume',
      workspaceCwd: WS_A,
    });
    expect(third.lastEventId).toBeGreaterThan(0);
    await bridge.shutdown();
  });

  it('transfers restore-time events emitted before the racing entry registered', async () => {
    let conn!: AgentSideConnection;
    const updateSent = deferred<void>();
    const releaseResume = deferred<void>();
    const factory = makeConnectedFactory(
      (connected) => {
        conn = connected;
      },
      {
        resumeSessionImpl: async (p) => {
          await conn.sessionUpdate({
            sessionId: p.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'early raced notice' },
            },
          });
          updateSent.resolve();
          await releaseResume.promise;
          return { modes: null };
        },
        newSessionImpl: () => ({ sessionId: 'raced-early-resume' }),
      },
    );
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 5,
      channelFactory: factory,
    });

    const restoring = bridge.resumeSession({
      sessionId: 'raced-early-resume',
      workspaceCwd: WS_A,
    });
    await updateSent.promise;
    await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
    });
    releaseResume.resolve();

    const restored = await restoring;
    expect(restored.attached).toBe(true);
    expect(restored.lastEventId).toBe(0);

    const event = await firstEvent(
      bridge,
      restored.sessionId,
      restored.lastEventId ?? 0,
    );
    expect(event.type).toBe('session_update');
    expect(event.data).toMatchObject({
      sessionId: 'raced-early-resume',
      update: { content: { text: 'early raced notice' } },
    });
    await bridge.shutdown();
  });

  it('transfers recovered-shell notices for a raced stream load', async () => {
    let conn!: AgentSideConnection;
    let fakeAgent!: FakeAgent;
    const updateSent = deferred<void>();
    const releaseLoad = deferred<void>();
    const factory = makeConnectedFactory(
      (connected, agent) => {
        conn = connected;
        fakeAgent = agent;
      },
      {
        loadSessionImpl: async (p) => {
          await conn.sessionUpdate({
            sessionId: p.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'early stream notice' },
              _meta: {
                source: 'background_task_completed',
                backgroundTask: {
                  taskId: 'bg_aaaa0001',
                  kind: 'shell',
                  status: 'cancelled',
                  displayOnly: true,
                },
              },
            },
          });
          updateSent.resolve();
          await releaseLoad.promise;
          return {};
        },
        newSessionImpl: () => ({ sessionId: 'raced-stream-load' }),
      },
    );
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 5,
      channelFactory: factory,
    });

    const restoring = bridge.loadSession({
      sessionId: 'raced-stream-load',
      workspaceCwd: WS_A,
    });
    await updateSent.promise;
    await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
    });
    releaseLoad.resolve();

    const restored = await restoring;
    expect(restored.attached).toBe(true);
    expect(JSON.stringify(restored.liveJournal)).toContain(
      'early stream notice',
    );
    expect(fakeAgent.extMethodCalls).toContainEqual({
      method: SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered,
      params: { sessionId: 'raced-stream-load' },
    });
    await bridge.shutdown();
  });

  it('defers load shell acknowledgements until the caller confirms delivery', async () => {
    let fakeAgent!: FakeAgent;
    const factory = makeConnectedFactory(
      (_connected, agent) => {
        fakeAgent = agent;
      },
      {
        loadSessionImpl: async () => ({}),
      },
    );
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 5,
      channelFactory: factory,
    });

    const loaded = await bridge.loadSession({
      sessionId: 'deferred-ack-load',
      workspaceCwd: WS_A,
      deferShellAck: true,
    });
    const ackCalls = () =>
      fakeAgent.extMethodCalls.filter(
        (call) =>
          call.method ===
          SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered,
      );
    expect(ackCalls()).toHaveLength(0);

    await bridge.ackRecoveredShells?.(loaded.sessionId);
    expect(ackCalls()).toEqual([
      {
        method: SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered,
        params: { sessionId: 'deferred-ack-load' },
      },
    ]);
    await bridge.shutdown();
  });

  it('acks only the recovered notices a warm load actually returns', async () => {
    let conn!: AgentSideConnection;
    let fakeAgent!: FakeAgent;
    const factory = makeConnectedFactory(
      (connected, agent) => {
        conn = connected;
        fakeAgent = agent;
      },
      {
        resumeSessionImpl: async (p) => {
          await conn.sessionUpdate({
            sessionId: p.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'warm notice' },
              _meta: {
                source: 'background_task_completed',
                backgroundTask: {
                  taskId: 'bg_aaaa0001',
                  kind: 'shell',
                  status: 'cancelled',
                  displayOnly: true,
                },
              },
            },
          });
          return { modes: null };
        },
      },
    );
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 5,
      channelFactory: factory,
    });

    await bridge.resumeSession({
      sessionId: 'warm-ack-load',
      workspaceCwd: WS_A,
    });
    await bridge.loadSession({
      sessionId: 'warm-ack-load',
      workspaceCwd: WS_A,
    });
    expect(fakeAgent.extMethodCalls).toContainEqual({
      method: SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered,
      params: { sessionId: 'warm-ack-load', taskIds: ['bg_aaaa0001'] },
    });
    await bridge.shutdown();
  });

  it('keeps live recovered notices that the transcript page does not carry', () => {
    const notice = {
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'pending notice' },
          _meta: {
            source: 'background_task_completed',
            backgroundTask: {
              taskId: 'bg_bbbb0002',
              kind: 'shell',
              status: 'cancelled',
              displayOnly: true,
            },
          },
        },
      },
    } satisfies BridgeEvent;
    const recorded = {
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'recorded notice' },
          _meta: {
            source: 'background_task_completed',
            backgroundTask: {
              taskId: 'bg_bbbb0001',
              kind: 'shell',
              status: 'cancelled',
              displayOnly: true,
            },
          },
        },
      },
    } satisfies BridgeEvent;
    const modLog = { v: 1, type: 'mod_log', data: {} } satisfies BridgeEvent;
    expect(
      includeRecoveredShellNotices([recorded, notice, modLog], [recorded]).map(
        (event) => event.type,
      ),
    ).toEqual(['session_update', 'mod_log']);
  });
});
