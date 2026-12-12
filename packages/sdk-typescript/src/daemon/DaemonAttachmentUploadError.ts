/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonHttpError } from './DaemonHttpError.js';

export function addAttachmentProxyLimitHint(error: DaemonHttpError): void {
  if (
    error.status === 413 &&
    (typeof error.body !== 'object' || error.body === null)
  ) {
    error.message +=
      '; a reverse proxy request-body limit may be rejecting this attachment';
  }
}

/** A negotiated chunk upload failed; callers must not replay it as inline content. */
export class DaemonAttachmentUploadError extends Error {
  readonly status: number | undefined;
  readonly httpStatus: number | undefined;
  readonly body: unknown;

  constructor(cause: unknown) {
    super(
      `Attachment upload failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name = 'DaemonAttachmentUploadError';
    this.httpStatus =
      cause instanceof DaemonHttpError ? cause.status : undefined;
    // An expired upload ID is not the legacy endpoint's unsupported-route 404.
    this.status = this.httpStatus === 404 ? undefined : this.httpStatus;
    this.body = cause instanceof DaemonHttpError ? cause.body : undefined;
  }
}

export function waitForAttachmentRequest<T>(
  request: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return request;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    request
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort));
    if (signal.aborted) {
      signal.removeEventListener('abort', onAbort);
      onAbort();
    }
  });
}
