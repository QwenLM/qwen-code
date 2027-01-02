/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { createTranscriptReplayMachine } from './transcript-replay.js';
import type { TranscriptRecordInput } from '@qwen-code/qwen-code-core/transcriptRecords';

const PATCH = '@@ -1,1 +1,1 @@\n-oldA\n+newA\n';
const DISPLAY = 'Successfully modified file: /repo/a.txt';

function replayEditResult(toolCallResult: Record<string, unknown>) {
  const record: TranscriptRecordInput = {
    uuid: 'harness-edit-result',
    parentUuid: null,
    sessionId: 'session-1',
    timestamp: '2026-07-14T00:00:00.000Z',
    type: 'tool_result',
    toolCallResult,
    message: {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'call-edit',
            name: 'Edit',
            response: { output: DISPLAY },
          },
        },
      ],
    },
  };
  const projected = [...createTranscriptReplayMachine().project(record)].map(
    (emission) => emission.update,
  );
  expect(projected).toHaveLength(1);
  return projected[0] as {
    toolCallId?: string;
    status?: string;
    rawOutput?: unknown;
  };
}

describe('transcript replay of a persisted 1.x file patch', () => {
  it('carries the harness-persisted diff the display text does not hold', () => {
    expect(
      replayEditResult({
        callId: 'call-edit',
        toolName: 'Edit',
        status: 'success',
        resultDisplay: DISPLAY,
        fileDiff: PATCH,
        filePath: '/repo/a.txt',
      }).rawOutput,
    ).toEqual({ fileName: '/repo/a.txt', fileDiff: PATCH });
  });

  it('drops the persisted patch when the recorded call failed', () => {
    const update = replayEditResult({
      callId: 'call-edit',
      toolName: 'Edit',
      status: 'error',
      resultDisplay: DISPLAY,
      fileDiff: PATCH,
      filePath: '/repo/a.txt',
      error: { message: 'old_string not found in file' },
    });
    expect(update.status).toBe('failed');
    expect(update.rawOutput).toBe(DISPLAY);
  });

  it('keeps the bare display text when no patch was persisted', () => {
    expect(
      replayEditResult({
        callId: 'call-edit',
        toolName: 'Edit',
        status: 'success',
        resultDisplay: DISPLAY,
      }).rawOutput,
    ).toBe(DISPLAY);
  });
});
