import { describe, expect, it } from 'vitest';
import type { Message } from '../../adapters/types';
import {
  findRetryableManagedTurnError,
  markRetryableManagedTurnError,
} from './managed-turn-retry';

describe('managed-turn-retry', () => {
  it('identifies the latest turn_error system message and preceding plain-text user prompt', () => {
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'First prompt', timestamp: 1 },
      { id: 'a1', role: 'assistant', content: 'First reply', timestamp: 2 },
      {
        id: 'u2',
        role: 'user',
        content: 'Run release verification',
        timestamp: 3,
      },
      {
        id: 'err2',
        role: 'system',
        variant: 'error',
        source: 'turn_error',
        content: 'Upstream timed out',
        timestamp: 4,
      },
    ];

    const target = findRetryableManagedTurnError(messages, true);
    expect(target).toEqual({
      errorMessageId: 'err2',
      promptText: 'Run release verification',
    });

    const marked = markRetryableManagedTurnError(
      messages,
      target?.errorMessageId,
    );
    expect(
      marked.find((m) => m.id === 'err2' && m.role === 'system')?.retryable,
    ).toBe(true);
  });

  it('returns undefined when retry is disallowed, superseded by a newer turn, or already retried', () => {
    const failed: Message[] = [
      { id: 'u1', role: 'user', content: 'Check logs', timestamp: 1 },
      {
        id: 'err1',
        role: 'system',
        variant: 'error',
        source: 'turn_error',
        content: 'HTTP 504',
        timestamp: 2,
      },
    ];

    expect(findRetryableManagedTurnError(failed, false)).toBeUndefined();
    expect(findRetryableManagedTurnError(failed, true, 'err1')).toBeUndefined();

    const superseded: Message[] = [
      ...failed,
      { id: 'u2', role: 'user', content: 'Try again', timestamp: 3 },
      { id: 'a2', role: 'assistant', content: 'Succeeded', timestamp: 4 },
    ];
    expect(findRetryableManagedTurnError(superseded, true)).toBeUndefined();
  });

  it('ignores non-turn system errors and user messages with attachments that cannot be rebuilt as plain text', () => {
    const transcriptError: Message[] = [
      { id: 'u1', role: 'user', content: 'Check logs', timestamp: 1 },
      {
        id: 'err-load',
        role: 'system',
        variant: 'error',
        content: 'Failed to load transcript',
        timestamp: 2,
      },
    ];
    expect(
      findRetryableManagedTurnError(transcriptError, true),
    ).toBeUndefined();

    const withImage: Message[] = [
      {
        id: 'u1',
        role: 'user',
        content: 'Inspect screenshot',
        timestamp: 1,
        images: [{ data: 'abc', mimeType: 'image/png' }],
      },
      {
        id: 'err1',
        role: 'system',
        variant: 'error',
        source: 'turn_error',
        content: 'HTTP 504',
        timestamp: 2,
      },
    ];
    expect(findRetryableManagedTurnError(withImage, true)).toBeUndefined();
  });

  it('yields to a newer retryable system error so only one retry affordance is marked', () => {
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'Check logs', timestamp: 1 },
      {
        id: 'err1',
        role: 'system',
        variant: 'error',
        source: 'turn_error',
        content: 'HTTP 504',
        timestamp: 2,
      },
      {
        id: 'req-fail',
        role: 'system',
        variant: 'error',
        retryable: true,
        content: 'Failed to send',
        timestamp: 3,
      },
    ];
    expect(findRetryableManagedTurnError(messages, true)).toBeUndefined();

    const nonRetryableNotice: Message[] = [
      messages[0]!,
      messages[1]!,
      {
        id: 'notice',
        role: 'system',
        variant: 'error',
        content: 'Recovery notice',
        timestamp: 3,
      },
    ];
    expect(findRetryableManagedTurnError(nonRetryableNotice, true)).toEqual({
      errorMessageId: 'err1',
      promptText: 'Check logs',
    });
  });
});
