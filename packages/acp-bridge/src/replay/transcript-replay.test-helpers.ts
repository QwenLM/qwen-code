/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TranscriptRecordInput } from '@qwen-code/qwen-code-core/transcriptRecords';
import { createTranscriptReplayMachine } from './transcript-replay.js';

export function record(
  uuid: string,
  type: TranscriptRecordInput['type'],
  overrides: Partial<TranscriptRecordInput> = {},
): TranscriptRecordInput {
  return {
    uuid,
    parentUuid: null,
    sessionId: 'session-1',
    timestamp: '2026-07-14T00:00:00.000Z',
    type,
    ...overrides,
  };
}

export function updates(
  machine: ReturnType<typeof createTranscriptReplayMachine>,
  item: TranscriptRecordInput,
) {
  return [...machine.project(item)].map((emission) => emission.update);
}

export function timingMachine() {
  return createTranscriptReplayMachine({ includeTiming: true });
}

export function assistantWithToolCall(
  uuid: string,
  callId: string,
): TranscriptRecordInput {
  return record(uuid, 'assistant', {
    message: {
      role: 'model',
      parts: [{ functionCall: { id: callId, name: 'glob', args: {} } }],
    },
  });
}
