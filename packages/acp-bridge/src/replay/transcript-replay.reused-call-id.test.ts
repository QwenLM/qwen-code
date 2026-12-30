/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { EVENT_TOOL_CALL } from '@qwen-code/qwen-code-core/telemetryConstants';
import { createTranscriptReplayMachine } from './transcript-replay.js';

function replay(includeTiming = false) {
  let machine = createTranscriptReplayMachine({ includeTiming });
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
    return frame.update;
  }
  return {
    project,
    start(id = 'X', name = 'skill') {
      return project({
        type: 'assistant',
        message: {
          role: 'model',
          parts: [{ functionCall: { id, name, args: { name: 'target' } } }],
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
    nextPage() {
      machine = createTranscriptReplayMachine({
        includeTiming,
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

  it('allocates orphan and duplicate results without stealing pending calls', () => {
    const page = replay();
    page.start('Y');
    expect(page.result()).toMatchObject({ toolCallId: 'X' });
    page.start();
    expect(page.result()).toMatchObject({ toolCallId: 'X:2' });
    expect(page.result()).toMatchObject({ toolCallId: 'X:3' });
    expect(page.finish()).toMatchObject([
      { update: { toolCallId: 'Y', status: 'failed' } },
    ]);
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
