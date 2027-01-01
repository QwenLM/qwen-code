/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { TranscriptProjectionDiagnostic } from '@qwen-code/qwen-code-core/transcriptRecords';
import { EVENT_TOOL_CALL } from '@qwen-code/qwen-code-core/telemetryConstants';
import { createTranscriptReplayMachine } from './transcript-replay.js';

function replay(includeTiming = false) {
  const diagnostics: TranscriptProjectionDiagnostic[] = [];
  const options = {
    includeTiming,
    onDiagnostic: (event: TranscriptProjectionDiagnostic) =>
      diagnostics.push(event),
  };
  let machine = createTranscriptReplayMachine(options);
  let index = 0;
  function project(record: Partial<Parameters<typeof machine.project>[0]>) {
    const [frame] = [
      ...machine.project({
        uuid: `r${++index}`,
        parentUuid: null,
        sessionId: 'session',
        timestamp: '2026-07-14T00:00:00.000Z',
        type: 'system',
        ...record,
      }),
    ];
    return frame?.update;
  }
  return {
    project,
    start(id = 'X', name = 'skill', target = 'target') {
      return project({
        type: 'assistant',
        message: {
          role: 'model',
          parts: [{ functionCall: { id, name, args: { name: target } } }],
        },
      });
    },
    result(id = 'X', name = 'skill', status = 'success') {
      return project({
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [{ functionResponse: { id, name, response: {} } }],
        },
        toolCallResult: { callId: id, status },
      });
    },
    diagnostics,
    snapshot: () => machine.snapshot(),
    nextPage() {
      machine = createTranscriptReplayMachine({
        ...options,
        initialState: JSON.parse(JSON.stringify(machine.snapshot())),
      });
    },
    finish: () => [...machine.finalize()],
  };
}

describe('recorded call id reuse', () => {
  it.each([false, true])(
    'closes each turn without timing (split: %s)',
    (split) => {
      const page = replay();
      const ids = split ? ['X', 'X:2', 'X'] : ['X', 'X:2', 'X:3'];
      for (const toolCallId of ids) {
        page.project({
          type: 'user',
          message: { role: 'user', parts: [{ text: 'go' }] },
        });
        expect(page.start()).toMatchObject({
          toolCallId,
          status: 'in_progress',
        });
        if (split && toolCallId === 'X:2') page.nextPage();
        expect(page.result()).toMatchObject({
          toolCallId,
          status: 'completed',
        });
      }
      expect(page.finish()).toEqual([]);
    },
  );

  it('leaves cancellation timing for the next call after unmeasured results', () => {
    const page = replay(true);
    for (let i = 0; i < 2; i++) {
      page.start();
      page.result();
    }
    expect(page.start()).toMatchObject({ toolCallId: 'X:3' });
    const uiEvent = {
      'event.name': EVENT_TOOL_CALL,
      call_id: 'X',
      function_name: 'skill',
      duration_ms: 17,
      status: 'cancelled',
    };
    expect(
      page.project({ subtype: 'ui_telemetry', systemPayload: { uiEvent } }),
    ).toMatchObject({
      _meta: {
        timing: { callId: 'X:3', toolStatus: 'cancelled', durationMs: 17 },
      },
    });
    expect(page.result('X', 'skill', 'cancelled')).toMatchObject({
      toolCallId: 'X:3',
      status: 'failed',
    });
    expect(page.finish()).toEqual([]);
  });

  it('distinguishes a literal suffix from a replay allocation across pages', () => {
    const page = replay();
    page.start();
    page.result();
    page.start();
    expect(page.start('X:2')).toMatchObject({ toolCallId: 'X:2:2' });
    page.nextPage();
    expect(page.result('X:2')).toMatchObject({ toolCallId: 'X:2:2' });
    expect(page.result()).toMatchObject({ toolCallId: 'X:2' });
    expect(page.finish()).toEqual([]);
  });

  it('does not diagnose an intentionally omitted todo_write start', () => {
    const page = replay();
    expect(page.start('X', 'todo_write')).toBeUndefined();
    page.result('X', 'todo_write');
    expect(page.diagnostics).toEqual([]);
  });

  it.each([
    { ids: ['X', 1] },
    { ids: ['X'.repeat(129)] },
    { ids: Array.from({ length: 33 }, (_, i) => `id${i}`) },
  ])('normalizes malformed or excessive ambiguity on restore', ({ ids }) => {
    const machine = createTranscriptReplayMachine({
      includeTiming: true,
      initialState: JSON.parse(
        JSON.stringify({ ...replay().snapshot(), ambiguousTimingIds: ids }),
      ),
    });
    expect(machine.snapshot().ambiguousTimingIds).toBe(true);
  });

  it('allocates orphan and duplicate results without stealing pending calls', () => {
    const page = replay();
    page.start('Y');
    expect(page.result()).toMatchObject({ toolCallId: 'X' });
    page.start();
    expect(page.result()).toMatchObject({ toolCallId: 'X:2' });
    expect(page.result()).toMatchObject({ toolCallId: 'X:3' });
    expect(page.diagnostics).toMatchObject([
      {
        code: 'ambiguous_tool_call_correlation',
        recordId: 'r2',
        affectsCompleteness: false,
      },
      { code: 'ambiguous_tool_call_correlation', recordId: 'r5' },
    ]);
    expect(page.finish()).toMatchObject([
      { update: { toolCallId: 'Y', status: 'failed' } },
    ]);
  });

  it.each([true, false])(
    'routes readiness to the Agent after id reuse (first closed: %s)',
    (closed) => {
      const page = replay();
      page.start();
      if (closed) page.result();
      page.start('X', 'agent');
      page.nextPage();
      for (const subagentSessionReady of [false, true]) {
        expect(
          page.project({
            subtype: 'agent_session_ready',
            systemPayload: { callId: 'X', subagentSessionReady },
          }),
        ).toMatchObject({ toolCallId: 'X:2', _meta: { subagentSessionReady } });
      }
      expect(page.result('X', 'agent')).toMatchObject({ toolCallId: 'X:2' });
      if (!closed) page.result();
      expect(page.finish()).toEqual([]);
      expect(page.diagnostics).toEqual([]);
    },
  );

  it('recognizes a deferred Agent with a mixed-case target after a page split', () => {
    const page = replay(true);
    page.start();
    page.start('X', 'tool_call', 'aGeNt');
    page.nextPage();
    expect(
      page.project({
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': EVENT_TOOL_CALL,
            call_id: 'X',
            function_name: 'agent',
            duration_ms: 23,
          },
        },
      }),
    ).toMatchObject({ _meta: { timing: { callId: 'X:2' } } });
    expect(
      page.project({
        subtype: 'agent_session_ready',
        systemPayload: { callId: 'X', subagentSessionReady: true },
      }),
    ).toMatchObject({ toolCallId: 'X:2' });
    expect(page.result('X', 'tool_call')).toMatchObject({ toolCallId: 'X:2' });
    page.result();
    expect(page.finish()).toEqual([]);
    expect(page.diagnostics).toEqual([]);
  });

  it('prefers an exact name before matching a case-folded deferred builtin', () => {
    const page = replay(true);
    page.start('X', 'tool_call', 'AGENT');
    page.start('X', 'agent');
    expect(page.result('X', 'agent')).toMatchObject({ toolCallId: 'X:2' });
    page.nextPage();
    expect(
      page.project({
        subtype: 'agent_session_ready',
        systemPayload: { callId: 'X', subagentSessionReady: true },
      }),
    ).toMatchObject({ toolCallId: 'X' });
    expect(page.result('X', 'agent')).toMatchObject({ toolCallId: 'X' });
    expect(page.finish()).toEqual([]);
    expect(page.diagnostics).toEqual([]);
  });

  it.each(['Agent', 'task', 'Task'])(
    'pairs a recorded %s with its canonical Agent result',
    (name) => {
      const page = replay();
      page.start('X', name);
      expect(
        page.project({
          subtype: 'agent_session_ready',
          systemPayload: { callId: 'X', subagentSessionReady: true },
        }),
      ).toMatchObject({ toolCallId: 'X' });
      expect(page.result('X', 'agent')).toMatchObject({ toolCallId: 'X' });
      expect(page.finish()).toEqual([]);
      expect(page.diagnostics).toEqual([]);
    },
  );

  it('does not guess between concurrent Agents sharing a recorded id', () => {
    const page = replay();
    page.start('X', 'task');
    page.start('X', 'agent');
    const ready = {
      subtype: 'agent_session_ready',
      systemPayload: { callId: 'X', subagentSessionReady: true },
    };
    expect(page.project(ready)).toBeUndefined();
    expect(page.diagnostics).toMatchObject([
      { code: 'ambiguous_tool_call_correlation', recordId: 'r3' },
    ]);
    page.result('X', 'agent');
    expect(page.project(ready)).toMatchObject({ toolCallId: 'X' });
  });

  it('does not attribute a late timing to the first of two completed calls', () => {
    const page = replay(true);
    for (let i = 0; i < 2; i++) {
      page.start();
      page.result();
    }
    const uiEvent = {
      'event.name': EVENT_TOOL_CALL,
      call_id: 'X',
      function_name: 'skill',
      duration_ms: 33,
    };
    const frame = page.project({
      subtype: 'ui_telemetry',
      systemPayload: { uiEvent },
    });
    expect(frame).toMatchObject({ _meta: { timing: { durationMs: 33 } } });
    expect(frame).not.toHaveProperty('_meta.timing.callId');
  });

  it.each(
    [['X'.repeat(129)], Array.from({ length: 33 }, (_, i) => `id${i}`)].map(
      (ids) => ({ ids }),
    ),
  )(
    'bounds ambiguous IDs without losing pending matches ($ids.length IDs)',
    ({ ids }) => {
      const page = replay(true);
      for (const id of ids) {
        page.start(id);
        page.result(id);
        page.start(id);
        page.result(id);
      }
      expect(page.snapshot().ambiguousTimingIds).toBe(true);
      page.nextPage();
      const timing = {
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': EVENT_TOOL_CALL,
            call_id: 'Y',
            function_name: 'skill',
            duration_ms: 8,
          },
        },
      };
      expect(page.project(timing)).toMatchObject({
        _meta: { timing: { durationMs: 8 } },
      });
      expect(page.project(timing)).not.toHaveProperty('_meta.timing.callId');
      page.start('Y');
      expect(page.project(timing)).toMatchObject({
        _meta: { timing: { callId: 'Y' } },
      });
    },
  );

  it('does not let an explicitly identified subagent claim main tool timing', () => {
    const page = replay(true);
    page.start();
    page.start();
    const uiEvent = {
      'event.name': EVENT_TOOL_CALL,
      call_id: 'X',
      function_name: 'skill',
      duration_ms: 7,
    };
    page.project({
      subtype: 'ui_telemetry',
      systemPayload: { uiEvent: { ...uiEvent, subagent_id: 'child' } },
    });
    expect(
      page.project({ subtype: 'ui_telemetry', systemPayload: { uiEvent } }),
    ).toMatchObject({ _meta: { timing: { callId: 'X' } } });
  });

  it('matches the resolved tool first and consumes identical calls in allocation order', () => {
    const page = replay();
    page.start();
    page.start('X', 'tool_call');
    page.start();
    expect(page.result('X', 'target')).toMatchObject({ toolCallId: 'X:2' });
    expect(page.result()).toMatchObject({ toolCallId: 'X' });
    expect(page.result()).toMatchObject({ toolCallId: 'X:3' });
    expect(page.finish()).toEqual([]);
  });
});
