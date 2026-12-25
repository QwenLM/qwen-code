/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { createTranscriptReplayMachine } from './transcript-replay.js';
import {
  assistantWithToolCall,
  record,
  timingMachine,
  updates,
} from './transcript-replay.test-helpers.js';

describe('transcript replay result correlation', () => {
  function recordedResult(uuid: string, id: string) {
    return record(uuid, 'tool_result', {
      message: {
        role: 'user',
        parts: [{ functionResponse: { id, name: 'glob', response: {} } }],
      },
    });
  }

  it('closes a rewritten call using its recorded result ID after a page break', () => {
    const first = timingMachine();
    updates(first, assistantWithToolCall('a', 'call_0'));
    updates(first, recordedResult('a-result', 'call_0'));
    updates(first, assistantWithToolCall('b', 'call_0'));
    const next = createTranscriptReplayMachine({
      initialState: first.snapshot(),
    });
    expect(
      updates(next, recordedResult('b-result', 'call_0'))[0],
    ).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_0:2',
      status: 'completed',
    });
    expect([...next.finalize()]).toEqual([]);
  });

  it('does not close a rewritten call on a literal suffix or guess between owners', () => {
    const machine = timingMachine();
    updates(machine, assistantWithToolCall('a', 'same'));
    updates(machine, recordedResult('first', 'same'));
    updates(machine, assistantWithToolCall('b', 'same'));
    updates(machine, assistantWithToolCall('literal', 'same:2'));
    expect(
      updates(machine, recordedResult('literal-result', 'same:2'))[0],
    ).toMatchObject({ toolCallId: 'same:2:2' });
    updates(machine, assistantWithToolCall('c', 'same'));
    updates(machine, recordedResult('ambiguous', 'same'));
    expect(
      machine.snapshot().pendingToolCalls.map((call) => call.callId),
    ).toEqual(['same:2', 'same:3']);
  });
});
