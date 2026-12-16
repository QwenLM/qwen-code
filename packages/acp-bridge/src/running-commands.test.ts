/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import {
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_NOTIFICATION_METHOD,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
} from './bridgeTypes.js';
import { makeBridge, makeChannel, WS_A, WS_B } from './internal/testUtils.js';

it('only exposes fresh owner samples on opted-in workspace lists and strips arbitrary data', async () => {
  vi.useFakeTimers();
  const handle = makeChannel({
    initializeImpl: () => ({
      protocolVersion: PROTOCOL_VERSION,
      authMethods: [],
      agentCapabilities: {},
      _meta: {
        [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
          v: ACTIVE_WORK_HEARTBEAT_VERSION,
          intervalMs: ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
          categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
        },
      },
    }),
  });
  const bridge = makeBridge({
    channelFactory: async () => handle.channel,
    sessionReapIntervalMs: 0,
  });
  try {
    const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const read = () =>
      bridge.listWorkspaceSessions(WS_A, { includeRunningCommands: true })[0]
        ?.runningCommands;
    const sample = { kind: 'foreground', runtimeMs: 4200, silentMs: 3800 };
    const send = async (seq: number, runningCommands: unknown[]) => {
      await handle.agentConnection.extNotification(
        ACTIVE_WORK_NOTIFICATION_METHOD,
        {
          v: ACTIVE_WORK_HEARTBEAT_VERSION,
          seq,
          sessions: [
            {
              sessionId,
              holds: [],
              runningCommands,
              hasRunningBackgroundTasks: true,
            },
          ],
        },
      );
      await vi.advanceTimersByTimeAsync(1);
    };
    await send(2, [{ ...sample, command: 'secret', label: 'secret' }]);
    expect(read()).toEqual([sample]);
    expect(
      bridge.listWorkspaceSessions(WS_A)[0]?.runningCommands,
    ).toBeUndefined();
    expect(
      bridge.listWorkspaceSessions(WS_B, { includeRunningCommands: true }),
    ).toEqual([]);
    await send(1, []);
    expect(read()).toEqual([sample]);
    await vi.advanceTimersByTimeAsync(ACTIVE_WORK_HEARTBEAT_INTERVAL_MS * 10);
    expect(read()).toBeUndefined();
    let seq = 3;
    for (const invalid of [
      [{ ...sample, kind: 'secret' }],
      [{ ...sample, silentMs: -1 }],
      Array(17).fill(sample),
      [],
    ]) {
      await send(seq++, [sample]);
      expect(read()).toEqual([sample]);
      await send(seq++, invalid);
      expect(read()).toBeUndefined();
      expect(
        bridge.getSessionSummary(sessionId).hasRunningBackgroundTasks,
      ).toBe(true);
    }
  } finally {
    await bridge.shutdown();
    vi.useRealTimers();
  }
});
