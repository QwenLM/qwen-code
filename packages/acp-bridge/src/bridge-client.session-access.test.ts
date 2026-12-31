/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, onTestFinished, vi } from 'vitest';
import type { BridgeOptions } from './bridgeOptions.js';
import { SESSION_INITIAL_CWD_META_KEY } from './bridgeTypes.js';
import { makeBridge, makeChannel, WS_A, WS_B } from './internal/testUtils.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';

async function startSession(
  resolveSessionAccess?: BridgeOptions['resolveSessionAccess'],
  sourceType?: 'channel',
) {
  const cwd = `${WS_A}/sub`;
  const handle = makeChannel({
    newSessionImpl: async () => ({
      sessionId: 'owned',
      _meta: { [SESSION_INITIAL_CWD_META_KEY]: cwd },
    }),
  });
  const bridge = makeBridge({
    sessionScope: 'thread',
    channelFactory: async () => handle.channel,
    resolveSessionAccess,
  });
  onTestFinished(() => bridge.shutdown());
  const session = await bridge.spawnOrAttach({
    workspaceCwd: WS_A,
    sourceType,
    initialCwd: { path: cwd, allowedRoots: [WS_A] },
  });
  expect(session.currentCwd).toBe(cwd);
  return (params: Record<string, unknown>) =>
    handle.agentConnection.extMethod(
      SERVE_CONTROL_EXT_METHODS.resolveSessionAccess,
      params,
    );
}

const params = { callerSessionId: 'owned', directory: `${WS_B}/docs` };

it('resolves an owned caller through its workspace even with a different cwd', async () => {
  const scope = { root: WS_B, generation: 'v1' };
  const resolve = vi.fn().mockReturnValue(scope);
  const request = await startSession(resolve);
  await expect(request(params)).resolves.toEqual(scope);
  expect(resolve).toHaveBeenCalledWith(WS_A, params.directory);
  for (const invalid of [
    { ...params, directory: 'relative' },
    { ...params, callerSessionId: 'foreign' },
    { directory: WS_B },
  ]) {
    await expect(request(invalid)).rejects.toMatchObject({ code: -32602 });
  }
  expect(resolve).toHaveBeenCalledOnce();
});

it('keeps one-time prompts when a wired resolver declines access', async () => {
  const resolve = vi.fn().mockReturnValue(undefined);
  const request = await startSession(resolve);
  await expect(request(params)).resolves.toEqual({});
  expect(resolve).toHaveBeenCalledWith(WS_A, params.directory);
});

it('keeps one-time prompts for channels and unwired hosts', async () => {
  const resolve = vi.fn().mockReturnValue({ root: WS_B });
  const channel = await startSession(resolve, 'channel');
  await expect(channel(params)).resolves.toEqual({});
  expect(resolve).not.toHaveBeenCalled();
  const unwired = await startSession();
  await expect(unwired(params)).resolves.toEqual({});
});
