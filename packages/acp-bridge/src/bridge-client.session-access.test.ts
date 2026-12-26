/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { BridgeClient, type BridgeClientSessionEntry } from './bridgeClient.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';

it('resolves session access only for an owned, non-channel caller', async () => {
  const entry = {
    sessionId: 'owned',
    workspaceCwd: '/workspace',
    effectiveCwd: '/workspace/sub',
  } as BridgeClientSessionEntry;
  const args: ConstructorParameters<typeof BridgeClient> = [
    () => entry,
    () => undefined,
    {} as never,
    0,
    Infinity,
  ];
  args[9] = (id) => id === entry.sessionId;
  const method = SERVE_CONTROL_EXT_METHODS.resolveSessionAccess;
  const params = { callerSessionId: 'owned', directory: '/other/docs' };
  await expect(
    new BridgeClient(...args).extMethod(method, params),
  ).resolves.toEqual({});

  const scope = { root: '/other', generation: 'v1' };
  const resolve = vi.fn().mockReturnValue(scope);
  args[36] = resolve;
  const client = new BridgeClient(...args);
  await expect(client.extMethod(method, params)).resolves.toEqual(scope);
  expect(resolve).toHaveBeenCalledWith('/workspace', '/other/docs');
  for (const invalid of [
    { ...params, directory: 'relative' },
    { ...params, callerSessionId: 'foreign' },
    { directory: '/other' },
  ]) {
    await expect(client.extMethod(method, invalid)).rejects.toMatchObject({
      code: -32602,
    });
  }
  entry.sourceType = 'channel';
  await expect(client.extMethod(method, params)).resolves.toEqual({});
  expect(resolve).toHaveBeenCalledOnce();
});
