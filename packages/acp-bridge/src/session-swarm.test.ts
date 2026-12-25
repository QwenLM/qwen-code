/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { AgentSideConnection } from '@agentclientprotocol/sdk';
import { CHILD_NOTIFICATIONS } from '@qwen-code/acp-protocol/child/methods.js';
import type { ChannelFactory } from './channel/channel.js';
import { createInMemoryChannel } from './channel/inMemoryChannel.js';
import { FakeAgent, makeBridge, WS_A } from './internal/testUtils.js';
import { SWARM_UPDATED_EVENT } from './daemonEventTypes.js';
import {
  SERVE_STATUS_EXT_METHODS,
  STATUS_SCHEMA_VERSION,
  type ServeSessionSwarmStatus,
} from './status.js';

vi.mock('./channel/channel-process-sample.js', () => ({
  sampleChannelProcess: vi.fn(() => undefined),
}));

const swarmChannelFactory =
  (
    capture: (conn: AgentSideConnection) => void,
    onExtMethod?: (
      method: string,
      params: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>,
  ): ChannelFactory =>
  async () => {
    const { clientStream, agentStream } = createInMemoryChannel();
    const agent = new FakeAgent();
    if (onExtMethod) {
      (agent as unknown as { extMethod: typeof onExtMethod }).extMethod =
        onExtMethod;
    }
    capture(new AgentSideConnection(() => agent, agentStream));
    return {
      stream: clientStream,
      exited: new Promise<undefined>(() => {}),
      close: () => {},
      kill: async () => {},
      killSync: () => {},
    };
  };

describe('AcpSessionBridge Swarm status & SSE notifications', () => {
  it('queries qwen/status/session/swarm and forwards valid SSE swarm_updated events', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> =
      [];
    let capturedConn: AgentSideConnection | undefined;
    const expected: ServeSessionSwarmStatus = {
      v: STATUS_SCHEMA_VERSION,
      sessionId: 'will-be-replaced',
      snapshot: {
        state: 'live',
        unchanged: false,
        etag: 'etag-1',
        revision: 3,
        rosterKey: 'rk-1',
        swarm: {
          swarmId: 'swarm-1',
          sessionId: 'will-be-replaced',
          title: 'Investigate bug',
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_010_000,
          head: 4,
          revision: 3,
          rosterKey: 'rk-1',
        },
        members: [],
        plan: null,
        head: 4,
        posts: [],
        incremental: true,
      },
    };
    const bridge = makeBridge({
      channelFactory: swarmChannelFactory(
        (conn) => {
          capturedConn = conn;
        },
        async (method, params) => {
          calls.push({ method, params });
          return method === SERVE_STATUS_EXT_METHODS.sessionSwarm
            ? ({
                ...expected,
                sessionId: String(params['sessionId']),
              } as unknown as Record<string, unknown>)
            : {};
        },
      ),
    });

    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const result = await bridge.getSessionSwarmStatus!(session.sessionId, {
      swarmId: 'swarm-1',
      sinceSeq: 2,
      etag: 'etag-0',
      rosterKey: 'rk-1',
    });
    expect(result.sessionId).toBe(session.sessionId);
    expect(result.snapshot).toEqual(expected.snapshot);
    expect(calls).toContainEqual({
      method: 'qwen/status/session/swarm',
      params: {
        sessionId: session.sessionId,
        swarmId: 'swarm-1',
        sinceSeq: 2,
        etag: 'etag-0',
        rosterKey: 'rk-1',
      },
    });

    const observed: Array<Record<string, unknown>> = [];
    const abort = new AbortController();
    const consume = (async () => {
      for await (const ev of bridge.subscribeEvents(session.sessionId, {
        signal: abort.signal,
      })) {
        if (ev.type === SWARM_UPDATED_EVENT) {
          observed.push(ev.data as Record<string, unknown>);
        }
      }
    })();
    await new Promise((r) => setTimeout(r, 15));

    for (const payload of [
      { sessionId: 'foreign', swarmId: 'swarm-1', head: 1, revision: 1 },
      { sessionId: session.sessionId, swarmId: '', head: 1, revision: 1 },
      {
        sessionId: session.sessionId,
        swarmId: 'swarm-1',
        head: -1,
        revision: 1,
      },
      {
        sessionId: session.sessionId,
        swarmId: 'swarm-1',
        head: 5,
        revision: 7,
      },
    ]) {
      await capturedConn!.extNotification(
        CHILD_NOTIFICATIONS.swarmUpdated,
        payload,
      );
    }
    await new Promise((r) => setTimeout(r, 25));

    expect(observed).toEqual([
      {
        sessionId: session.sessionId,
        swarmId: 'swarm-1',
        head: 5,
        revision: 7,
      },
    ]);
    abort.abort();
    await consume;
    await bridge.shutdown();
  });
});
