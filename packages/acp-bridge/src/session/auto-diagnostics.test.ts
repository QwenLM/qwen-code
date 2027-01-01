/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, onTestFinished, vi } from 'vitest';
import { makeBridge, makeChannel, WS_A } from '../internal/testUtils.js';
import { SERVE_STATUS_EXT_METHODS } from '../status.js';

it('discards diagnostics if the live entry closes during the child request', async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const read = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockReturnValueOnce(pending);
  const handle = makeChannel({
    extMethodImpl: async (method, params) => {
      if (method !== SERVE_STATUS_EXT_METHODS.sessionAutoDiagnostics) return {};
      await read();
      return { sessionId: params['sessionId'], autoDiagnostics: null };
    },
  });
  const bridge = makeBridge({
    sessionScope: 'thread',
    maxSessionsPerChild: 2,
    channelFactory: async () => handle.channel,
  });
  onTestFinished(async () => {
    finish();
    await bridge.shutdown();
  });
  const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
  await bridge.spawnOrAttach({ workspaceCwd: WS_A });
  const diagnostics = () => bridge.getSessionAutoDiagnostics!(sessionId);
  expect(await diagnostics()).toEqual({ sessionId, autoDiagnostics: null });
  const late = diagnostics();
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  await bridge.closeSession(sessionId);
  finish();
  expect(await late).toBeUndefined();
  expect(await diagnostics()).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(2);
});
