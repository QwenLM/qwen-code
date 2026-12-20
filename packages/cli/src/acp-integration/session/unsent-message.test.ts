/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Content } from '@google/genai';
import { SendMessageType } from '@qwen-code/qwen-code-core/core/client.js';
import {
  keepsUnsentMessageWhole,
  unsentMessageToKeep,
} from './unsent-message.js';

describe('unsent messages', () => {
  it.each([
    [SendMessageType.ToolResult, true],
    [SendMessageType.Steer, true],
    [SendMessageType.UserQuery, false],
    [SendMessageType.Retry, false],
    [SendMessageType.Cron, false],
    [SendMessageType.Notification, false],
  ])('keeps a %s round whole: %s', (type, whole) => {
    expect(keepsUnsentMessageWhole(type)).toBe(whole);
  });

  it('keeps the whole message or only its tool results', () => {
    const result = {
      functionResponse: {
        id: 'call-read',
        name: 'read_file',
        response: { output: 'done' },
      },
    };
    const input = { text: 'also check the changelog' };
    const message: Content = { role: 'user', parts: [result, input] };

    expect(unsentMessageToKeep(message, true)).toBe(message);
    expect(unsentMessageToKeep(message, false)).toEqual({
      role: 'user',
      parts: [result],
    });
    expect(
      unsentMessageToKeep({ role: 'user', parts: [input] }, false),
    ).toBeNull();
  });
});
