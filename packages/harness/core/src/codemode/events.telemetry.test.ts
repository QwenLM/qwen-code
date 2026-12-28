/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sessionEvent: vi.fn(),
}));

vi.mock('../utils/sessionLogger.js', () => ({
  sessionLogger: { event: mocks.sessionEvent },
}));

import {
  emitCodeModeGuardRejected,
  emitCodeModeScriptEvent,
} from './events.js';

describe('CodeMode 本地诊断', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('仅记录本地脚本和守卫计数，不携带脚本或工具参数', () => {
    emitCodeModeScriptEvent(
      { sessionId: 's1', promptId: 'prompt', callId: 'call', mode: 'only' },
      {
        cellId: 'cell',
        status: 'cancelled',
        errorKind: 'tool_call',
        calls: [],
        pendingCalls: 1,
        durationMs: 1200,
        outputBytes: 10,
        truncated: false,
        resultBytes: 2048,
        lookups: 2,
        waitReason: 'timer',
        yieldMs: 30000,
        cancelReason: 'turn_end',
        undelivered: true,
      },
    );
    emitCodeModeGuardRejected(
      { sessionId: 's2', promptId: 'prompt', callId: 'call', mode: 'on' },
      'Read',
      'builtin',
    );
    expect(mocks.sessionEvent.mock.calls.map(([event]) => event.type)).toEqual([
      'codemode.completed',
      'codemode.guard_rejected',
    ]);
    for (const [event] of mocks.sessionEvent.mock.calls) {
      expect(event.data).not.toHaveProperty('script');
      expect(event.data).not.toHaveProperty('tool_args_json');
    }
    expect(mocks.sessionEvent.mock.calls[0][0]).toMatchObject({
      ids: { turn_id: 'prompt', tool_call_id: 'call' },
      data: {
        cell_id: 'cell',
        mode: 'only',
        status: 'cancelled',
        error_kind: 'cancelled',
        duration_ms: 1200,
        pending_calls: 1,
        output_bytes: 10,
        truncated: false,
        result_bytes: 2048,
        lookups: 2,
        wait_reason: 'timer',
        yield_ms: 30000,
        cancel_reason: 'turn_end',
        undelivered: true,
      },
    });
  });
});
