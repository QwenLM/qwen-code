import { extractHttpStatus, isRecord } from '../../daemon/session/httpErrors';

/** Raised when the daemon rejects a preview with `413 transcript_too_large`. */
export class ActivityPreviewTooLargeError extends Error {
  constructor() {
    super('Session transcript is too large to preview.');
    this.name = 'ActivityPreviewTooLargeError';
  }
}

export function isTranscriptTooLargeError(error: unknown): boolean {
  if (extractHttpStatus(error) !== 413 || !isRecord(error)) return false;
  const body = isRecord(error['body']) ? error['body'] : undefined;
  return body?.['code'] === 'transcript_too_large';
}
