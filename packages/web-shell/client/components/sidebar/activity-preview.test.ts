import { describe, expect, it } from 'vitest';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { isTranscriptTooLargeError } from './activity-preview';

describe('isTranscriptTooLargeError', () => {
  it('matches only the capped-transcript rejection', () => {
    expect(
      isTranscriptTooLargeError(
        new DaemonHttpError(413, { code: 'transcript_too_large' }, 'too large'),
      ),
    ).toBe(true);
    expect(
      isTranscriptTooLargeError(new DaemonHttpError(413, {}, 'too large')),
    ).toBe(false);
    expect(
      isTranscriptTooLargeError(
        new DaemonHttpError(503, { code: 'transcript_too_large' }, 'offline'),
      ),
    ).toBe(false);
    expect(
      isTranscriptTooLargeError({
        status: 413,
        body: { code: 'transcript_too_large' },
      }),
    ).toBe(true);
    expect(isTranscriptTooLargeError(new Error('offline'))).toBe(false);
    expect(isTranscriptTooLargeError(undefined)).toBe(false);
  });
});
