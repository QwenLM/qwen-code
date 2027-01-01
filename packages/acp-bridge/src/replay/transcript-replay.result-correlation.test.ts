/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createTranscriptReplayMachine } from './transcript-replay.js';
import {
  assistantWithToolCall,
  record,
  timingMachine,
  updates,
} from './transcript-replay.test-helpers.js';

describe('transcript replay result correlation', () => {
  function recordedResult(uuid: string, id: string, name = 'glob') {
    return record(uuid, 'tool_result', {
      message: {
        role: 'user',
        parts: [{ functionResponse: { id, name, response: {} } }],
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
    const onDiagnostic = vi.fn();
    const machine = createTranscriptReplayMachine({
      onDiagnostic,
      includeTiming: true,
    });
    updates(machine, assistantWithToolCall('a', 'same'));
    updates(machine, recordedResult('first', 'same'));
    updates(machine, assistantWithToolCall('b', 'same'));
    updates(machine, assistantWithToolCall('literal', 'same:2'));
    expect(
      updates(machine, recordedResult('literal-result', 'same:2'))[0],
    ).toMatchObject({ toolCallId: 'same:2:2' });
    updates(machine, assistantWithToolCall('c', 'same'));
    expect(
      updates(machine, recordedResult('ambiguous', 'same'))[0],
    ).toMatchObject({
      toolCallId: 'same:4',
    });
    expect(onDiagnostic).toHaveBeenCalledTimes(1);
    expect(onDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'ambiguous_tool_call_correlation',
        recordId: 'ambiguous',
        affectsCompleteness: true,
      }),
    );
    expect(
      machine.snapshot().pendingToolCalls.map((call) => call.callId),
    ).toEqual(['same:2', 'same:3']);
  });

  it('reports a standalone result as non-fatal and a missing tool name once', () => {
    const onDiagnostic = vi.fn();
    const machine = createTranscriptReplayMachine({ onDiagnostic });
    updates(machine, recordedResult('standalone', 'other'));
    expect(onDiagnostic).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        code: 'ambiguous_tool_call_correlation',
        recordId: 'standalone',
        affectsCompleteness: false,
      }),
    );
    onDiagnostic.mockClear();
    for (const uuid of ['a', 'b', 'c']) {
      updates(machine, assistantWithToolCall(uuid, 'same'));
    }
    updates(machine, recordedResult('first', 'same'));
    updates(machine, recordedResult('unnamed', 'same', ''));
    expect(onDiagnostic).toHaveBeenCalledTimes(1);
    expect(onDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'malformed_part', recordId: 'unnamed' }),
    );
  });

  it('keeps a mismatched result incomplete even if the right result later closes the call', () => {
    const onDiagnostic = vi.fn();
    const machine = createTranscriptReplayMachine({ onDiagnostic });
    updates(machine, assistantWithToolCall('a', 'same'));
    updates(machine, recordedResult('first', 'same'));
    updates(machine, assistantWithToolCall('b', 'same'));
    expect(
      updates(machine, recordedResult('wrong', 'same', 'read_file'))[0],
    ).toMatchObject({
      toolCallId: 'same:3',
    });
    expect(updates(machine, recordedResult('right', 'same'))[0]).toMatchObject({
      toolCallId: 'same:2',
    });
    expect([...machine.finalize()]).toEqual([]);
    expect(onDiagnostic).toHaveBeenCalledTimes(1);
    expect(onDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'ambiguous_tool_call_correlation',
        recordId: 'wrong',
        affectsCompleteness: true,
      }),
    );
  });
});
