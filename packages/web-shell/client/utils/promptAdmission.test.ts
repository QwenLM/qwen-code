import { describe, expect, it } from 'vitest';
import {
  DaemonHttpError,
  DaemonPendingPromptLimitError,
  type DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import {
  createPromptIdempotencyKey,
  getRetryableTurnError,
  isDefinitelyRejectedPromptAdmission,
  isMcpAppPromptAdmissionRejected,
  PromptDispatchCancelledError,
} from './promptAdmission';

describe('MCP App admission rejection', () => {
  it.each([400, 401, 403, 404, 409, 413, 429, 501])(
    'recognizes HTTP %s rejection',
    (status) => {
      expect(
        isMcpAppPromptAdmissionRejected(
          new DaemonHttpError(status, undefined, 'refused'),
        ),
      ).toBe(true);
    },
  );

  it.each([408, 499, 500, 502, 503])(
    'leaves HTTP %s acceptance unknown',
    (status) => {
      expect(
        isMcpAppPromptAdmissionRejected(
          new DaemonHttpError(status, undefined, 'uncertain'),
        ),
      ).toBe(false);
    },
  );

  it('distinguishes a pre-dispatch veto from an aborted or lost HTTP response', () => {
    expect(
      isMcpAppPromptAdmissionRejected(
        new PromptDispatchCancelledError('source changed'),
      ),
    ).toBe(true);
    expect(
      isMcpAppPromptAdmissionRejected(
        new DaemonPendingPromptLimitError('session-a', 10, 10),
      ),
    ).toBe(true);
    expect(
      isMcpAppPromptAdmissionRejected(
        new DOMException('Aborted', 'AbortError'),
      ),
    ).toBe(false);
    expect(
      isMcpAppPromptAdmissionRejected(new TypeError('Failed to fetch')),
    ).toBe(false);
  });
});

describe('isDefinitelyRejectedPromptAdmission', () => {
  it.each([400, 401, 403, 404, 409, 413, 429, 501])(
    'classifies HTTP %s as definitely rejected',
    (status) => {
      expect(
        isDefinitelyRejectedPromptAdmission(
          new DaemonHttpError(status, undefined, 'rejected'),
        ),
      ).toBe(true);
    },
  );

  it.each([408, 499, 500, 502, 503, 504])(
    'classifies HTTP %s as unknown',
    (status) => {
      expect(
        isDefinitelyRejectedPromptAdmission(
          new DaemonHttpError(status, undefined, 'unknown'),
        ),
      ).toBe(false);
    },
  );

  it('classifies pre-dispatch vetoes and queue limit errors as definitely rejected', () => {
    expect(
      isDefinitelyRejectedPromptAdmission(
        new PromptDispatchCancelledError('source changed'),
      ),
    ).toBe(true);
    expect(
      isDefinitelyRejectedPromptAdmission(
        new DaemonPendingPromptLimitError('session-a', 10, 10),
      ),
    ).toBe(true);
  });

  it('does not classify a non-error status as a rejection', () => {
    expect(
      isDefinitelyRejectedPromptAdmission(
        new DaemonHttpError(302, undefined, 'redirect'),
      ),
    ).toBe(false);
  });

  it('classifies explicit JSON-RPC rejections as definitely rejected', () => {
    expect(
      isDefinitelyRejectedPromptAdmission(
        Object.assign(new Error('SESSION_SUBMISSION_UNRESOLVED'), {
          rpcRejected: true,
        }),
      ),
    ).toBe(true);
    expect(
      isDefinitelyRejectedPromptAdmission(
        Object.assign(new Error('gateway timeout'), {
          rpcRejected: false,
        }),
      ),
    ).toBe(false);
  });

  it('classifies aborts and transport errors as unknown', () => {
    expect(
      isDefinitelyRejectedPromptAdmission(
        new DOMException('Aborted', 'AbortError'),
      ),
    ).toBe(false);
    expect(
      isDefinitelyRejectedPromptAdmission(new TypeError('disconnected')),
    ).toBe(false);
  });
});

describe('createPromptIdempotencyKey', () => {
  it('returns unique non-empty keys within the server length cap', () => {
    const first = createPromptIdempotencyKey();
    const second = createPromptIdempotencyKey();
    expect(first.length).toBeGreaterThan(0);
    expect(first.length).toBeLessThanOrEqual(200);
    expect(second.length).toBeGreaterThan(0);
    expect(second.length).toBeLessThanOrEqual(200);
    expect(first).not.toBe(second);
  });
});

describe('getRetryableTurnError', () => {
  const turnError: DaemonTranscriptBlock = {
    id: 'err-1',
    kind: 'error',
    source: 'turn_error',
    text: 'Model overloaded',
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  };

  it('skips replayed and live compaction dividers alongside model and effort dividers', () => {
    const replayedCompaction: DaemonTranscriptBlock = {
      id: 'cmp-replay',
      kind: 'assistant',
      text: 'Context compressed (128000 -> 32000).',
      meta: {
        source: 'chat_compression',
        contextCompression: {
          phase: 'done',
          originalTokenCount: 128_000,
          newTokenCount: 32_000,
          originalTokenCountIsEstimated: false,
          newTokenCountIsEstimated: false,
        },
      },
      clientReceivedAt: 2,
      createdAt: 2,
      updatedAt: 2,
    };
    const liveCompaction: DaemonTranscriptBlock = {
      id: 'cmp-live',
      kind: 'assistant',
      text: 'Compressing context...',
      meta: {
        source: 'slash_command',
        contextCompression: { phase: 'progress' },
      },
      clientReceivedAt: 3,
      createdAt: 3,
      updatedAt: 3,
    };
    const modelDivider: DaemonTranscriptBlock = {
      id: 'mdl-1',
      kind: 'assistant',
      text: 'Model switched: model-b',
      meta: { source: 'model_change' },
      clientReceivedAt: 4,
      createdAt: 4,
      updatedAt: 4,
    };
    const effortDivider: DaemonTranscriptBlock = {
      id: 'eff-1',
      kind: 'assistant',
      text: 'Thinking Effort: high',
      meta: { source: 'reasoning_effort_change' },
      clientReceivedAt: 5,
      createdAt: 5,
      updatedAt: 5,
    };

    expect(
      getRetryableTurnError([
        turnError,
        replayedCompaction,
        liveCompaction,
        modelDivider,
        effortDivider,
      ]),
    ).toBe(turnError);
  });

  it('stops on a normal assistant message after a turn error', () => {
    const assistantReply: DaemonTranscriptBlock = {
      id: 'asst-1',
      kind: 'assistant',
      text: 'Recovered reply',
      clientReceivedAt: 2,
      createdAt: 2,
      updatedAt: 2,
    };
    expect(getRetryableTurnError([turnError, assistantReply])).toBeUndefined();
  });
});
