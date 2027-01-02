/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, expectTypeOf, it } from 'vitest';
import type { ChildRequestHandlers } from './contract.js';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from './methods.js';

const { channelPing } = SERVE_STATUS_EXT_METHODS;
const { sessionClose } = SERVE_CONTROL_EXT_METHODS;

it('types the handlers of a child that implements some of the methods', async () => {
  const handlers: Partial<ChildRequestHandlers> = {
    [channelPing]: async ({ v, nonce }) => {
      expectTypeOf(nonce).toEqualTypeOf<number>();
      return { v, nonce };
    },
    // @ts-expect-error a refusal or a close says which one it is
    [sessionClose]: async ({ sessionId }) => ({ sessionId }),
  };

  expect(await handlers[channelPing]?.({ v: 1, nonce: 7 })).toEqual({
    v: 1,
    nonce: 7,
  });
});
