/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { makeBridge, makeChannel, WS_A } from '../../internal/testUtils.js';
import { SERVE_CONTROL_EXT_METHODS } from '../../status.js';

describe('generation control-plane cancelled completion handling', () => {
  it('closes generateSessionContent cleanly when the agent resolves { cancelled: true }', async () => {
    const channel = makeChannel({
      extMethodImpl: async (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionGenerationStart) {
          return {
            sessionId: params['sessionId'],
            requestId: params['requestId'],
            cancelled: true,
          };
        }
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => channel.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    const events = [];
    for await (const event of bridge.generateSessionContent!(
      session.sessionId,
      'classify',
      new AbortController().signal,
    )) {
      events.push(event);
    }
    expect(events).toEqual([]);
  });

  it('closes generateWorkspaceContent cleanly when the agent resolves { cancelled: true }', async () => {
    const channel = makeChannel({
      extMethodImpl: async (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceGenerationStart) {
          return {
            requestId: params['requestId'],
            cancelled: true,
          };
        }
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => channel.channel });

    const events = [];
    for await (const event of bridge.generateWorkspaceContent!(
      'classify',
      new AbortController().signal,
      undefined,
    )) {
      events.push(event);
    }
    expect(events).toEqual([]);
  });

  it('still rejects malformed non-cancelled generation completions', async () => {
    const channel = makeChannel({
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionGenerationStart) {
          return { unexpected: true };
        }
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => channel.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    const collect = async () => {
      for await (const _event of bridge.generateSessionContent!(
        session.sessionId,
        'classify',
        new AbortController().signal,
      )) {
        // drain
      }
    };
    await expect(collect()).rejects.toThrow('Malformed generation completion');
  });
});
