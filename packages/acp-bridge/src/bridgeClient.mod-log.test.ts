/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MOD_LOG_NOTIFICATION } from '@qwen-code/acp-protocol/child/methods.js';
import { describe, expect, it, vi } from 'vitest';
import { BridgeClient, type BridgeClientSessionEntry } from './bridgeClient.js';
import { EventBus } from './eventBus.js';

function setup(owner?: 'local' | 'foreign', spawning = false) {
  const sessionId = 'session-1';
  const plugin = 'zh-display';
  const events = new EventBus();
  const publish = vi.spyOn(events, 'publish');
  const entry = {
    sessionId,
    events,
  } as unknown as BridgeClientSessionEntry;
  const client = new BridgeClient(
    (id) => (owner === 'local' && id === sessionId ? entry : undefined),
    () => undefined,
    {
      request: () => {
        throw new Error('test: permission flow should not run');
      },
    } as never,
    0,
    Infinity,
    undefined,
    undefined,
    undefined,
    undefined,
    (id) => owner === 'local' && id === sessionId,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (id) => spawning && (id === undefined || owner === undefined),
  );
  const send = (text: string) =>
    client.extNotification(MOD_LOG_NOTIFICATION, { sessionId, plugin, text });
  const register = () => {
    owner = 'local';
    client.drainEarlyEvents(sessionId, entry);
  };
  return { client, sessionId, plugin, events, publish, send, register };
}

describe('BridgeClient — Mod log lines', () => {
  it("forwards a Mod's log line to the session's stream", async () => {
    const { publish, send, sessionId, plugin } = setup('local');
    await send('translated 3 blocks');
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      type: 'mod_log',
      data: { sessionId, plugin, text: 'translated 3 blocks' },
    });
  });

  it('drops malformed, unknown and foreign session logs', async () => {
    const local = setup('local');
    await local.client.extNotification(MOD_LOG_NOTIFICATION, {
      sessionId: local.sessionId,
      plugin: local.plugin,
    });
    expect(local.publish).not.toHaveBeenCalled();
    const unknown = setup();
    await unknown.send('unknown');
    unknown.register();
    expect(unknown.publish).not.toHaveBeenCalled();
    const foreign = setup('foreign', true);
    await foreign.send('foreign');
    foreign.register();
    expect(foreign.publish).not.toHaveBeenCalled();
  });

  it.each(['restore', 'requested id', 'assigned id'])(
    'delivers an early Mod log once after registration with %s',
    async (kind) => {
      const { client, publish, register, send, sessionId } = setup(
        undefined,
        kind === 'assigned id',
      );
      if (kind !== 'assigned id') client.markSessionClosed(sessionId);
      if (kind === 'restore') client.markRestoreInFlight(sessionId);
      if (kind === 'requested id') {
        client.markSessionRegistrationInFlight(sessionId);
      }
      await send('This Mod did not load: invalid options');
      expect(publish).not.toHaveBeenCalled();
      register();
      register();
      expect(publish).toHaveBeenCalledExactlyOnceWith({
        type: 'mod_log',
        data: {
          sessionId,
          plugin: 'zh-display',
          text: 'This Mod did not load: invalid options',
        },
      });
    },
  );

  it('drops old logs when an abandoned restore is retried', async () => {
    const { client, publish, register, send, sessionId, plugin } = setup();
    client.markRestoreInFlight(sessionId);
    await send('first attempt');
    client.markRestoreAbandoned(sessionId);
    await send('late first attempt');
    client.markRestoreInFlight(sessionId);
    await send('second attempt');
    register();
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      type: 'mod_log',
      data: { sessionId, plugin, text: 'second attempt' },
    });
  });

  it('drops a buffered log from before an explicit registration starts', async () => {
    const { client, publish, register, send, sessionId, plugin } = setup(
      undefined,
      true,
    );
    await send('unrelated spawn');
    client.markRestoreInFlight(sessionId);
    await send('restore');
    register();
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      type: 'mod_log',
      data: { sessionId, plugin, text: 'restore' },
    });
  });

  it('retains registered startup logs even if the caller delays the first prompt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { client, sessionId, plugin, events, publish, send, register } =
        setup();
      client.markSessionRegistrationInFlight(sessionId);
      await send('before registration');
      events.setPublishSuppressed(true);
      register();

      vi.setSystemTime(Date.now() + 61_000);
      await send('after registration');
      expect(events.lastEventId).toBe(0);
      expect(publish).not.toHaveBeenCalled();

      events.setPublishSuppressed(false);
      register();
      expect(publish.mock.calls.map(([frame]) => frame.data)).toEqual([
        { sessionId, plugin, text: 'before registration' },
        { sessionId, plugin, text: 'after registration' },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('discards paused startup logs on close before the first prompt', async () => {
    const { client, sessionId, events, publish, send, register } = setup();
    client.markSessionRegistrationInFlight(sessionId);
    await send('before registration');
    events.setPublishSuppressed(true);
    register();
    await send('after registration');

    client.markSessionClosed(sessionId);
    events.setPublishSuppressed(false);
    register();
    expect(publish).not.toHaveBeenCalled();
  });
});
