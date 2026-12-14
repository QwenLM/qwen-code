/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';

describe('createAcpSessionBridge — session-scoped runtime MCP servers', () => {
  it('routes add and remove with optional firstParty flag to the selected live session only', async () => {
    const calls: Array<{
      method: string;
      params: Record<string, unknown>;
    }> = [];
    const bridge = makeBridge({
      sessionScope: 'thread',
      channelFactory: async () =>
        makeChannel({
          extMethodImpl: (method, params) => {
            calls.push({ method, params });
            if (method === SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd) {
              return Promise.resolve({
                name: params['name'],
                transport: 'sdk',
                replaced: false,
                shadowedSettings: params['firstParty'] === true,
                ...(params['firstParty'] === true
                  ? { shadowedLiveSettings: false }
                  : {}),
                toolCount: 1,
                originatorClientId: params['originatorClientId'],
              });
            }
            if (method === SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove) {
              return Promise.resolve({
                name: params['name'],
                removed: true,
                wasShadowingSettings: false,
                originatorClientId: params['originatorClientId'],
              });
            }
            return Promise.resolve({});
          },
        }).channel,
    });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const target = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    const result = await bridge.addSessionRuntimeMcpServer(
      target.sessionId,
      'channel_loop',
      { type: 'sdk' },
      'daemon-channel',
      { firstParty: true },
    );
    expect(result).toMatchObject({
      shadowedSettings: true,
      shadowedLiveSettings: false,
    });
    await bridge.removeSessionRuntimeMcpServer(
      target.sessionId,
      'channel_loop',
      'daemon-channel',
      { firstParty: true },
    );

    expect(calls.slice(-2)).toEqual([
      {
        method: SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd,
        params: {
          sessionId: target.sessionId,
          name: 'channel_loop',
          config: { type: 'sdk' },
          originatorClientId: 'daemon-channel',
          firstParty: true,
        },
      },
      {
        method: SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove,
        params: {
          sessionId: target.sessionId,
          name: 'channel_loop',
          originatorClientId: 'daemon-channel',
          firstParty: true,
        },
      },
    ]);

    await bridge.addSessionRuntimeMcpServer(
      target.sessionId,
      'plain-server',
      { command: 'node' },
      'client-1',
    );
    await bridge.removeSessionRuntimeMcpServer(
      target.sessionId,
      'plain-server',
      'client-1',
    );
    const plainCalls = calls.slice(-2);
    expect(plainCalls).toEqual([
      {
        method: SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd,
        params: {
          sessionId: target.sessionId,
          name: 'plain-server',
          config: { command: 'node' },
          originatorClientId: 'client-1',
        },
      },
      {
        method: SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove,
        params: {
          sessionId: target.sessionId,
          name: 'plain-server',
          originatorClientId: 'client-1',
        },
      },
    ]);
    for (const { params } of plainCalls) {
      expect(Object.hasOwn(params, 'firstParty')).toBe(false);
    }
    await bridge.shutdown();
  });
});
