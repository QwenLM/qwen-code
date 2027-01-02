import { describe, expect, it } from 'vitest';
import type { Message } from '../../adapters/types';
import {
  findRetryableManagedTurnError,
  hasManagedAsset,
  markRetryableManagedTurnError,
} from './managed-turn-retry';
import { ASSET_PREFIX } from '../../utils/composerTag';
import { replyQuote } from '../../test/replyQuoteHelper';
import { expandPromptWithReplyQuotes } from '../../utils/reply-quote';

describe('managed-turn-retry', () => {
  it('uses asset provenance before the legacy text heuristic', () => {
    const text = ASSET_PREFIX + 'literal';
    expect(hasManagedAsset(text)).toBe(true);
    const quoted = expandPromptWithReplyQuotes(
      [replyQuote('a', 'snippet')],
      text,
    );
    expect(hasManagedAsset(quoted)).toBe(true);
    expect(hasManagedAsset(quoted, false)).toBe(false);
    expect(hasManagedAsset(text, false)).toBe(false);
    expect(hasManagedAsset('other', true)).toBe(true);
    expect(hasManagedAsset('other')).toBe(false);
  });

  it('offers no retry for a background Turn, which no prompt started', () => {
    const error = {
      role: 'system',
      variant: 'error',
      source: 'turn_error',
    } as const;
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'Failed prompt', timestamp: 1 },
      { ...error, id: 'err1', content: 'Upstream timed out', timestamp: 2 },
      {
        id: 'marker',
        role: 'system',
        variant: 'info',
        source: 'background_notification_turn_started',
        content: 'loop',
        timestamp: 3,
      },
      { id: 'a1', role: 'assistant', content: 'Partial', timestamp: 4 },
      { ...error, id: 'err2', content: 'The Turn failed', timestamp: 5 },
    ];
    expect(findRetryableManagedTurnError(messages, true)).toBeUndefined();
  });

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
    const markedError = marked.find((message) => message.id === 'err2');
    expect(
      markedError?.role === 'system' ? markedError.retryable : undefined,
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

  it('returns undefined for a non-retryable failure class such as loop_detected', () => {
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'Looping prompt', timestamp: 1 },
      {
        id: 'err-loop',
        role: 'system',
        variant: 'error',
        source: 'turn_error',
        content: 'Stopped for loop protection',
        data: { errorKind: 'loop_detected' },
        timestamp: 2,
      },
    ];
    expect(findRetryableManagedTurnError(messages, true)).toBeUndefined();

    const codeShape: Message[] = [
      messages[0]!,
      {
        id: 'err-loop-code',
        role: 'system',
        variant: 'error',
        source: 'turn_error',
        content: 'Stopped for loop protection',
        data: { code: 'loop_detected' },
        timestamp: 2,
      },
    ];
    expect(findRetryableManagedTurnError(codeShape, true)).toBeUndefined();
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
