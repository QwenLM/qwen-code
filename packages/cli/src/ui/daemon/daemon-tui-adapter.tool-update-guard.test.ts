/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  createDaemonTuiReducerState,
  reduceDaemonEventToTuiUpdates,
} from './daemon-tui-adapter.js';

describe('daemon-tui-adapter status-less tool updates', () => {
  it.each([
    ['title', 'Read config.yaml'],
    ['kind', 'fetch'],
    ['rawInput', { path: 'a' }],
    ['rawOutput', 'ok'],
    ['locations', [{ path: 'a.ts', line: 1 }]],
  ])('keeps a single-field %s tool_call_update', (field, value) => {
    const state = createDaemonTuiReducerState();
    const updates = reduceDaemonEventToTuiUpdates(
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-1',
            [field]: value,
          },
        },
      },
      state,
    );
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      type: 'tool_group_update',
      item: {
        type: 'tool_group',
        tools: [expect.objectContaining({ callId: 'call-1' })],
      },
    });
  });
});
