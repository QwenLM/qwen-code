/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ClientSideConnection } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi, type MockInstance } from 'vitest';
import type { AcpSessionBridge } from '../../bridgeTypes.js';
import {
  collectedAfterGc,
  makeBridge,
  makeChannel,
  nativeRaceRetainsValues,
  WS_A,
} from '../../internal/testUtils.js';
import { BridgeChannelClosedError } from '../../status.js';
import { WorkspaceDrainingError } from '../../bridgeErrors.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Switches in a frame of its own, so nothing but the returned WeakRef points
// at the first response once it returns. The spy records every value it
// returns, so its history is cleared after each switch.
async function switchModels(
  bridge: AcpSessionBridge,
  sessionId: string,
  setModel: MockInstance<ClientSideConnection['unstable_setSessionModel']>,
): Promise<WeakRef<object>> {
  let first: WeakRef<object> | undefined;
  for (let call = 0; call < 3; call++) {
    const response = {};
    setModel.mockResolvedValueOnce(response);
    await bridge.setSessionModel(sessionId, {
      sessionId,
      modelId: `model-${call}`,
    });
    setModel.mockClear();
    first ??= new WeakRef(response);
  }
  return first!;
}

describe('session calls racing the transport', () => {
  it('retries unconfirmed shutdown without reopening the bridge', async () => {
    const handle = makeChannel();
    const exitAllowed = deferred<void>();
    const kill = handle.channel.kill;
    handle.channel.kill = vi
      .fn(async () => {
        await exitAllowed.promise;
        await kill();
      })
      .mockRejectedValueOnce(new Error('exit not confirmed'));
    handle.channel.killSync = vi.fn();
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    await expect(bridge.shutdown()).rejects.toThrow('exit not confirmed');
    expect(handle.channel.killSync).toHaveBeenCalledOnce();

    const retry = bridge.shutdown();
    try {
      expect(bridge.shutdown()).toBe(retry);
      expect(handle.channel.kill).toHaveBeenCalledTimes(2);
      await expect(bridge.closeSession(sessionId)).rejects.toBeInstanceOf(
        WorkspaceDrainingError,
      );
      expect(handle.killed).toBe(false);
    } finally {
      exitAllowed.resolve();
      await retry;
    }
    expect(handle.killed).toBe(true);
  });

  it.each(['shutdown', 'killAllSync'] as const)(
    'does not report a session stopped while %s is still terminating its child',
    async (operation) => {
      const exitAllowed = deferred<void>();
      const handle = makeChannel();
      const kill = handle.channel.kill;
      handle.channel.kill = async () => {
        await exitAllowed.promise;
        await kill();
      };
      handle.channel.killSync = () => {
        handle.killed = true;
      };
      let exited = false;
      void handle.channel.exited.then(() => {
        exited = true;
      });
      const bridge = makeBridge({ channelFactory: async () => handle.channel });
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(bridge.getSessionSummary(sessionId).sessionId).toBe(sessionId);
      const shutdown = operation === 'shutdown' ? bridge.shutdown() : undefined;
      if (operation === 'killAllSync') bridge.killAllSync();
      try {
        expect(bridge.sessionCount).toBe(0);
        expect(exited).toBe(false);
        await expect(bridge.closeSession(sessionId)).rejects.toBeInstanceOf(
          WorkspaceDrainingError,
        );
      } finally {
        exitAllowed.resolve();
        await (shutdown ?? bridge.shutdown());
      }
    },
  );

  it('fail when the transport fails before the reply arrives', async () => {
    const transportFailure = deferred<unknown>();
    const requested = deferred<void>();
    const reply = deferred<Record<string, never>>();
    const handle = makeChannel();
    handle.channel = {
      ...handle.channel,
      transportFailed: transportFailure.promise,
    };
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const setModel = vi
      .spyOn(ClientSideConnection.prototype, 'unstable_setSessionModel')
      .mockImplementation(() => {
        requested.resolve();
        return reply.promise;
      });
    try {
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const switching = bridge
        .setSessionModel(sessionId, { sessionId, modelId: 'other-model' })
        .then(
          () => 'switched',
          (error: unknown) => error,
        );
      await requested.promise;
      // Same job: any extra hop on the closed-signal side lets the reply win.
      transportFailure.reject(new Error('transport failed'));
      reply.resolve({});
      expect(await switching).toBeInstanceOf(BridgeChannelClosedError);
    } finally {
      setModel.mockRestore();
      reply.resolve({});
      await bridge.shutdown();
    }
  });

  it('leave each model switch response collectable while the session stays open', async ({
    skip,
  }) => {
    skip(
      !(await nativeRaceRetainsValues()),
      'native Promise.race does not retain finished values on this runtime',
    );
    const handle = makeChannel();
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const setModel = vi.spyOn(
      ClientSideConnection.prototype,
      'unstable_setSessionModel',
    );
    try {
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const first = await switchModels(bridge, sessionId, setModel);
      expect(await collectedAfterGc(first)).toBe(true);
    } finally {
      setModel.mockRestore();
      await bridge.shutdown();
    }
  });
});
