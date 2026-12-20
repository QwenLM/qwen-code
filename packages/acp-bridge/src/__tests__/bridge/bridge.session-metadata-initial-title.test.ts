/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { SERVE_CONTROL_EXT_METHODS } from '../../status.js';
import type { BridgeEvent } from '../../eventBus.js';
import { makeBridge, makeChannel, WS_A } from '../../internal/testUtils.js';

describe('updateSessionMetadata folded initial title', () => {
  it('persists a folded initial auto title through initialDisplayName with one metadata event', async () => {
    const titleUpdates: unknown[] = [];
    const bridge = makeBridge({
      channelFactory: async () =>
        makeChannel({
          extMethodImpl: (method, params) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionTitle) {
              titleUpdates.push(params);
            }
            return { persisted: true };
          },
        }).channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const events: BridgeEvent[] = [];
    const sub = bridge.subscribeEvents(session.sessionId);
    const drain = (async () => {
      for await (const event of sub) events.push(event);
    })();
    await new Promise((resolve) => setImmediate(resolve));

    const effective = bridge.updateSessionMetadata(session.sessionId, {
      displayName: 'Folded initial title',
      titleSource: 'auto',
      initialTitle: true,
    });

    expect(effective.displayName).toBe('Folded initial title');
    await vi.waitFor(() => expect(titleUpdates).toHaveLength(1));
    expect(titleUpdates[0]).toEqual({
      sessionId: session.sessionId,
      initialDisplayName: 'Folded initial title',
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(
      events.filter((event) => event.type === 'session_metadata_updated'),
    ).toHaveLength(1);

    await bridge.closeSession(session.sessionId);
    await drain;
    await bridge.shutdown();
  });

  it('does not clobber an existing title with a late folded initial auto title', async () => {
    const titleUpdates: unknown[] = [];
    const bridge = makeBridge({
      channelFactory: async () =>
        makeChannel({
          extMethodImpl: (method, params) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionTitle) {
              titleUpdates.push(params);
            }
            return { persisted: true };
          },
        }).channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    bridge.updateSessionMetadata(session.sessionId, {
      displayName: 'Manual rename',
      titleSource: 'manual',
    });
    await vi.waitFor(() => expect(titleUpdates).toHaveLength(1));

    const events: BridgeEvent[] = [];
    const sub = bridge.subscribeEvents(session.sessionId);
    const drain = (async () => {
      for await (const event of sub) events.push(event);
    })();
    await new Promise((resolve) => setImmediate(resolve));

    const effective = bridge.updateSessionMetadata(session.sessionId, {
      displayName: 'Late folded auto title',
      titleSource: 'auto',
      initialTitle: true,
    });

    expect(effective.displayName).toBe('Manual rename');
    await new Promise((resolve) => setImmediate(resolve));
    expect(titleUpdates).toHaveLength(1);
    expect(
      events.filter((event) => event.type === 'session_metadata_updated'),
    ).toHaveLength(0);

    await bridge.closeSession(session.sessionId);
    await drain;
    await bridge.shutdown();
  });
});
