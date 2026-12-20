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

  it('leaves the retryable index-dimension 413 to the retry path (R1-1)', () => {
    // Inside the cap but under heap pressure: buildIndex raises the
    // index-dimension variant with retryable: true, and a later attempt can
    // still render, so the row must keep its Retry preview button.
    expect(
      isTranscriptTooLargeError(
        new DaemonHttpError(
          413,
          { code: 'transcript_too_large', retryable: true },
          'index build out of memory',
        ),
      ),
    ).toBe(false);
    expect(
      isTranscriptTooLargeError({
        status: 413,
        body: { code: 'transcript_too_large', retryable: true },
      }),
    ).toBe(false);
    // Absent or false keeps the permanent meaning.
    for (const retryable of [undefined, false]) {
      const body =
        retryable === undefined
          ? { code: 'transcript_too_large' }
          : { code: 'transcript_too_large', retryable };
      expect(
        isTranscriptTooLargeError(new DaemonHttpError(413, body, 'cap')),
      ).toBe(true);
    }
  });

  it('treats the page-level 413 as permanent too (R1-2)', () => {
    // The preview's own cap: a page the route cannot serialize, or one holding
    // an over-cap record line. Retrying re-issues the identical request.
    expect(
      isTranscriptTooLargeError(
        new DaemonHttpError(413, { code: 'transcript_page_too_large' }, 'page'),
      ),
    ).toBe(true);
    // A retryable variant stays retryable regardless of which code it names.
    expect(
      isTranscriptTooLargeError(
        new DaemonHttpError(
          413,
          { code: 'transcript_page_too_large', retryable: true },
          'page',
        ),
      ),
    ).toBe(false);
  });
});
