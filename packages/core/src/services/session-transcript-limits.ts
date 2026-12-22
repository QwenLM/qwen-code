/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const SESSION_TRANSCRIPT_MAX_INDEX_BYTES = 1024 * 1024 * 1024;

export type SessionTranscriptLimitDimension =
  | 'snapshot'
  | 'line'
  | 'index'
  | 'replay'
  | 'artifact_library';

export class SessionTranscriptTooLargeError extends Error {
  readonly dimension: SessionTranscriptLimitDimension;
  readonly measuredBytes?: number;
  readonly retryable?: boolean;

  constructor(
    readonly sessionId: string,
    readonly snapshotSize: number,
    readonly maxBytes: number,
    details?: {
      dimension?: SessionTranscriptLimitDimension;
      measuredBytes?: number;
      retryable?: boolean;
    },
  ) {
    const dimension = details?.dimension ?? 'snapshot';
    const measuredBytes = details?.measuredBytes;
    const message =
      dimension === 'snapshot'
        ? `Transcript snapshot for session ${sessionId} is too large to index (${snapshotSize} bytes, max ${maxBytes} bytes)`
        : `Transcript ${dimension} for session ${sessionId} exceeds limit (${measuredBytes ?? snapshotSize} bytes, max ${maxBytes} bytes; file size ${snapshotSize} bytes)`;
    super(message);
    this.name = 'SessionTranscriptTooLargeError';
    this.dimension = dimension;
    if (measuredBytes !== undefined) {
      this.measuredBytes = measuredBytes;
    }
    if (details?.retryable !== undefined) {
      this.retryable = details.retryable;
    }
  }
}

export function isIndexBudgetRefusal(
  error: unknown,
): error is SessionTranscriptTooLargeError {
  return (
    error instanceof SessionTranscriptTooLargeError &&
    error.dimension === 'index'
  );
}
