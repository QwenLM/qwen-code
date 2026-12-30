/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { fileURLToPath } from 'node:url';
import {
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  CHANNEL_LIVENESS_META_KEY,
  CHANNEL_STARTUP_PROFILE_META_KEY,
  SESSION_RETIREMENT_RECEIPT_META_KEY,
} from '../../src/child/meta-keys.js';
import type { MethodName } from '../../src/child/contract.js';
import * as methods from '../../src/child/methods.js';
import type {
  ChildUnderTest,
  OptionalCapability,
} from '../child-under-test.js';

const names = Object.values(methods).flatMap((value): MethodName[] =>
  typeof value === 'string' ? [value] : Object.values(value),
);
const all = Object.fromEntries(names.map((name) => [name, 'bad child']));
const capabilities: Record<OptionalCapability, string> = {
  [ACTIVE_WORK_HEARTBEAT_META_KEY]: 'bad child',
  [CHANNEL_LIVENESS_META_KEY]: 'bad child',
  [CHANNEL_STARTUP_PROFILE_META_KEY]: 'bad child',
  [SESSION_RETIREMENT_RECEIPT_META_KEY]: 'bad child',
};

/**
 * A child that only pretends: it completes the handshake, opens sessions and
 * runs prompts, and has no private method. These variables change it:
 *
 * - BAD_CHILD_ANSWER: how it answers private requests, `not-found` or `empty`.
 * - BAD_CHILD_DECLINES: it accepts no capability; otherwise it claims them all.
 * - BAD_CHILD_LAST_PROMPT: it sends the last-user-prompt message after a
 *   prompt, `valid`, for an `other-session`, or as a `request`.
 * - BAD_CHILD_ADMITS: it lists as unsupported all `methods`, or `everything`,
 *   capabilities included.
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
      BAD_CHILD_DECLINES: process.env['BAD_CHILD_DECLINES'] ?? '',
      BAD_CHILD_LAST_PROMPT: process.env['BAD_CHILD_LAST_PROMPT'] ?? '',
      BAD_CHILD_LAST_PROMPT_METHOD: methods.CHILD_NOTIFICATIONS.lastUserPrompt,
    },
  }),
  toolCalls: {
    readFile: (input) => ({ name: 'read', input }),
    createFile: (input) => ({ name: 'write', input }),
  },
  unsupported: process.env['BAD_CHILD_ADMITS']
    ? {
        ...(process.env['BAD_CHILD_ADMITS'] === 'everything' && {
          capabilities,
        }),
        daemonToChildRequests: all,
        childToDaemonRequests: all,
        childToDaemonNotifications: all,
      }
    : {},
  // It never sends anything late.
  waitMs: 100,
};

export default badChild;
