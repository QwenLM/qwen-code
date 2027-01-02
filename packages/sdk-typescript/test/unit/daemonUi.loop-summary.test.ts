/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  createDaemonTranscriptState,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
} from '../../src/daemon/index.js';

describe('daemon UI loop stop default_cap and toolCallSummary propagation', () => {
  it('preserves default_cap and toolCallSummary across normalizer and transcript reducer', () => {
    const summary =
      'read_file ×759, grep_search ×217, 0 writes, repeated read: autofix-pr.ts ×161';
    const turnError = {
      id: 101,
      v: 1,
      type: 'turn_error',
      data: {
        sessionId: 'session-1',
        message: 'Loop detection halted the run.',
        code: 'LOOP_DETECTED',
        errorKind: 'loop_detected',
        loopType: 'turn_tool_call_cap',
        loopReason: 'default_cap',
        toolCallCount: 1001,
        toolCallLimit: 1000,
        toolCallSummary: summary,
        promptId: 'prompt-1',
      },
    } as const;

    const expectedLoop = {
      loopType: 'turn_tool_call_cap',
      loopReason: 'default_cap',
      toolCallCount: 1001,
      toolCallLimit: 1000,
      toolCallSummary: summary,
    };

    const events = normalizeDaemonEvent(turnError);
    expect(events).toMatchObject([
      {
        type: 'error',
        errorKind: 'loop_detected',
        loop: expectedLoop,
      },
    ]);

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 100 }),
      events,
      { now: 101 },
    );
    expect(state.blocks).toMatchObject([
      {
        kind: 'error',
        errorKind: 'loop_detected',
        loop: expectedLoop,
      },
    ]);
  });
});
