/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import {
  activeWorkInitializeResponse,
  agentHold,
  sendActiveWorkSnapshot,
} from './internal/bridge-test-helpers.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';

it.each(['unsupported', 'unknown', 'active', 'late hold'] as const)(
  'reports %s on an idle-only close without removing the session',
  async (scenario) => {
    const handle = makeChannel({
      initializeImpl:
        scenario === 'unsupported'
          ? undefined
          : () => activeWorkInitializeResponse(),
      extMethodImpl: async (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionClose
          ? { closed: false, holds: [agentHold('late')] }
          : {},
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      if (scenario === 'active' || scenario === 'late hold') {
        await sendActiveWorkSnapshot(handle, 1, [
          {
            sessionId,
            holds: scenario === 'active' ? [agentHold('running')] : [],
          },
        ]);
      }
      const state = scenario === 'late hold' ? 'active' : scenario;
      await expect(
        bridge.closeSession(sessionId, undefined, { requireIdle: true }),
      ).rejects.toMatchObject({
        name: 'SessionBusyError',
        message: expect.stringContaining(`(state: ${state})`),
      });
      expect(bridge.sessionCount).toBe(1);
    } finally {
      await bridge.shutdown();
    }
  },
);

it('treats a reported running monitor hold as active for idle-only close', async () => {
  const handle = makeChannel({
    initializeImpl: () => activeWorkInitializeResponse(),
    extMethodImpl: async (method) =>
      method === SERVE_CONTROL_EXT_METHODS.sessionClose
        ? { closed: false, holds: [] }
        : {},
  });
  const bridge = makeBridge({ channelFactory: async () => handle.channel });
  try {
    const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await sendActiveWorkSnapshot(handle, 1, [
      {
        sessionId,
        holds: [{ category: 'monitor', id: 'mon-running' }],
      },
    ]);
    await expect(
      bridge.closeSession(sessionId, undefined, { requireIdle: true }),
    ).rejects.toMatchObject({
      name: 'SessionBusyError',
      message: expect.stringContaining('(state: active)'),
    });
    expect(bridge.sessionCount).toBe(1);
  } finally {
    await bridge.shutdown();
  }
});
