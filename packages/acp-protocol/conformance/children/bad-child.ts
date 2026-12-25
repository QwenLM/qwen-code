/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { fileURLToPath } from 'node:url';
import * as methods from '../../src/child/methods.js';
import type { ChildUnderTest, MethodName } from '../child-under-test.js';

const names = Object.values(methods).flatMap((value): MethodName[] =>
  typeof value === 'string' ? [value] : Object.values(value),
);
const all = Object.fromEntries(names.map((name) => [name, 'bad child']));

/**
 * A child that only pretends: it completes the handshake, opens sessions and
 * runs prompts, and has no private method. BAD_CHILD_ANSWER says how it answers
 * them; with BAD_CHILD_ADMITS it also lists every one as unsupported.
 */
const badChild: ChildUnderTest = {
  name: 'bad-child',
  launch: ({ modelBaseUrl, env }) => ({
    command: process.execPath,
    args: [fileURLToPath(new URL('./bad-child.mjs', import.meta.url))],
    env: {
      ...env,
      MODEL_BASE_URL: modelBaseUrl,
      BAD_CHILD_ANSWER: process.env['BAD_CHILD_ANSWER'] ?? 'not-found',
    },
  }),
  toolCalls: {
    readFile: (input) => ({ name: 'read', input }),
  },
  unsupported: process.env['BAD_CHILD_ADMITS']
    ? {
        daemonToChildRequests: all,
        childToDaemonRequests: all,
        childToDaemonNotifications: all,
      }
    : {},
  // It never sends anything late.
  waitMs: 100,
};

export default badChild;
