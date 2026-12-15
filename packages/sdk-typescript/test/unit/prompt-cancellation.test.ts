/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { normalizeDaemonEvent } from '../../src/daemon/ui/normalizer.js';
import {
  createDaemonTranscriptState,
  reduceDaemonTranscriptEvents,
  selectTranscriptBlocks,
} from '../../src/daemon/ui/transcript.js';

describe('prompt cancellation reason propagation', () => {
  it('preserves reason from prompt_cancelled, turn_complete, and history replay without losing elapsedMs', () => {
    // 1. Live prompt_cancelled with cancelReason merges with turn_complete timing.
    const liveCancel = normalizeDaemonEvent({
      v: 1,
      id: 1,
      type: 'prompt_cancelled',
      promptId: 'p-1',
      data: { sessionId: 's-1', cancelReason: 'permission_timeout' },
    });
    const liveComplete = normalizeDaemonEvent({
      v: 1,
      id: 2,
      type: 'turn_complete',
      promptId: 'p-1',
      data: {
        sessionId: 's-1',
        stopReason: 'cancelled',
        promptCancelled: { cancelledAt: 5000, elapsedMs: 156000 },
      },
    });
    let state = createDaemonTranscriptState();
    state = reduceDaemonTranscriptEvents(state, [
      ...liveCancel,
      ...liveComplete,
    ]);
    expect(selectTranscriptBlocks(state)).toHaveLength(1);
    expect(selectTranscriptBlocks(state)[0]).toMatchObject({
      kind: 'prompt_cancelled',
      promptId: 'p-1',
      reason: 'permission_timeout',
      elapsedMs: 156000,
    });

    // 2. Live prompt_cancelled without reason receives authoritative reason on turn_complete.
    const lateReason = normalizeDaemonEvent({
      v: 1,
      id: 3,
      type: 'prompt_cancelled',
      promptId: 'p-2',
      data: { sessionId: 's-1' },
    });
    const lateComplete = normalizeDaemonEvent({
      v: 1,
      id: 4,
      type: 'turn_complete',
      promptId: 'p-2',
      data: {
        sessionId: 's-1',
        stopReason: 'cancelled',
        reason: 'question_timeout',
        promptCancelled: { cancelledAt: 8000, elapsedMs: 90000 },
      },
    });
    state = reduceDaemonTranscriptEvents(state, [
      ...lateReason,
      ...lateComplete,
    ]);
    expect(selectTranscriptBlocks(state)).toHaveLength(2);
    expect(selectTranscriptBlocks(state)[1]).toMatchObject({
      kind: 'prompt_cancelled',
      promptId: 'p-2',
      reason: 'question_timeout',
      elapsedMs: 90000,
    });

    // 3. History replay discrete message carries promptCancelled.reason.
    const historyCancel = normalizeDaemonEvent({
      v: 1,
      id: 5,
      type: 'session_update',
      promptId: 'p-3',
      data: {
        sessionId: 's-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: {
            qwenDiscreteMessage: true,
            promptCancelled: {
              promptId: 'p-3',
              cancelledAt: 9000,
              elapsedMs: 12000,
              reason: 'user',
            },
          },
        },
      },
    });
    state = reduceDaemonTranscriptEvents(state, historyCancel);
    expect(selectTranscriptBlocks(state)).toHaveLength(3);
    expect(selectTranscriptBlocks(state)[2]).toMatchObject({
      kind: 'prompt_cancelled',
      promptId: 'p-3',
      reason: 'user',
      elapsedMs: 12000,
    });

    // 4. Terminal turn_complete with stopReason='cancelled' and explicit reason without timing.
    const reasonOnlyCancel = normalizeDaemonEvent({
      v: 1,
      id: 6,
      type: 'turn_complete',
      promptId: 'p-4',
      data: {
        sessionId: 's-1',
        stopReason: 'cancelled',
        reason: 'permission_timeout',
      },
    });
    state = reduceDaemonTranscriptEvents(state, reasonOnlyCancel);
    expect(selectTranscriptBlocks(state)).toHaveLength(4);
    expect(selectTranscriptBlocks(state)[3]).toMatchObject({
      kind: 'prompt_cancelled',
      promptId: 'p-4',
      reason: 'permission_timeout',
    });
  });
});
