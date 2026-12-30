import { extractHttpStatus, isRecord } from '../../daemon/session/httpErrors';

/** Raised when the daemon rejects a preview with `413 transcript_too_large`. */
export class ActivityPreviewTooLargeError extends Error {
  constructor() {
    super('Session transcript is too large to preview.');
    this.name = 'ActivityPreviewTooLargeError';
  }
}

// A 413 that will answer the same way however often it is retried: the whole
// transcript is over the daemon's cap (`transcript_too_large`), or the single
// page being previewed is (`transcript_page_too_large`, raised when a page
// cannot be serialized inside the response cap or holds an over-cap record
// line). Both are permanent against the same append-only tail, so both drop
// the Retry preview button.
const PERMANENT_TOO_LARGE_CODES = new Set([
  'transcript_too_large',
  'transcript_page_too_large',
]);

export function isTranscriptTooLargeError(error: unknown): boolean {
  if (extractHttpStatus(error) !== 413 || !isRecord(error)) return false;
  const body = isRecord(error['body']) ? error['body'] : undefined;
  // Not every 413 is permanent: when the transcript is inside the cap but the
  // daemon is under heap pressure, `buildIndex` throws the index-dimension
  // variant with `retryable: true`, and a retry once the heap eases renders
  // the preview. Treating that as the cap would strand a recoverable row.
  if (body?.['retryable'] === true) return false;
  const code = body?.['code'];
  return typeof code === 'string' && PERMANENT_TOO_LARGE_CODES.has(code);
}
