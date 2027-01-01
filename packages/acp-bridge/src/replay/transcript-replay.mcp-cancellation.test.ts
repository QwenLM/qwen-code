/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { createTranscriptReplayMachine } from './transcript-replay.js';

describe('tool cancellation in record replay', () => {
  it.each([
    ['mcp__browser__click', 'cancelled', 'failed', true],
    ['mcp__browser__click', 'error', 'failed', undefined],
    ['mcp__browser__click', 'success', 'completed', undefined],
    ['skill', 'cancelled', 'failed', true],
    ['skill', 'error', 'failed', undefined],
    ['run_shell_command', 'cancelled', 'failed', undefined],
  ] as const)('%s with status %s', (name, status, wireStatus, marker) => {
    const machine = createTranscriptReplayMachine();
    const [{ update }] = [
      ...machine.project({
        uuid: 'result',
        parentUuid: null,
        sessionId: 'session',
        timestamp: '2026-07-14T00:00:00.000Z',
        type: 'tool_result',
        toolCallResult: { callId: 'call', status },
        message: {
          role: 'user',
          parts: [{ functionResponse: { id: 'call', name, response: {} } }],
        },
      }),
    ];
    expect(update).toMatchObject({
      sessionUpdate: 'tool_call_update',
      status: wireStatus,
      _meta: { toolName: name },
    });
    expect(update._meta?.['wasCancelled']).toBe(marker);
  });
});
