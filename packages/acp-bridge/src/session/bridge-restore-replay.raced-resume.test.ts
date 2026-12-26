/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import type { ResumeSessionResponse } from '@agentclientprotocol/sdk';
import { makeBridge, makeChannel, WS_A } from '../internal/testUtils.js';
import { deferred } from '../internal/bridge-test-helpers.js';

describe('createAcpSessionBridge — raced fresh resume replay', () => {
  it('replays events published on the raced entry after a fresh resume', async () => {
    const resume = deferred<ResumeSessionResponse>();
    const handle = makeChannel({
      resumeSessionImpl: () => resume.promise,
      newSessionImpl: () => ({ sessionId: 'raced-resume' }),
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      maxSessions: 5,
      channelFactory: async () => handle.channel,
    });

    const restoring = bridge.resumeSession({
      sessionId: 'raced-resume',
      workspaceCwd: WS_A,
    });
    await vi.waitFor(() => {
      expect(handle.agent.resumeSessionCalls).toHaveLength(1);
    });
    await handle.agentConnection.sessionUpdate({
      sessionId: 'raced-resume',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'before registration' },
      },
    });
    await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
    });
    await handle.agentConnection.sessionUpdate({
      sessionId: 'raced-resume',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'after registration' },
      },
    });

    resume.resolve({ modes: null });
    const restored = await restoring;

    expect(restored.attached).toBe(true);
    expect(restored.lastEventId).toBe(0);

    const iterator = bridge
      .subscribeEvents(restored.sessionId, {
        lastEventId: restored.lastEventId,
      })
      [Symbol.asyncIterator]();
    const events = await Promise.race([
      Promise.all([iterator.next(), iterator.next()]),
      new Promise<never>((_, reject) => {
        setTimeout(
          () => reject(new Error('timed out waiting for raced resume events')),
          500,
        );
      }),
    ]);
    expect(events.map(({ value }) => value.data)).toMatchObject([
      { update: { content: { text: 'before registration' } } },
      { update: { content: { text: 'after registration' } } },
    ]);

    await iterator.return?.();
    await bridge.shutdown();
  });
});
