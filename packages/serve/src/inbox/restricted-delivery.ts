/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export class RestrictedNotDeliveredError extends Error {
  constructor(cause?: unknown) {
    super('Restricted thread was not delivered', { cause });
    this.name = 'RestrictedNotDeliveredError';
  }
}

export function isRestrictedNotDeliveredError(
  error: unknown,
): error is RestrictedNotDeliveredError {
  return error instanceof RestrictedNotDeliveredError;
}
