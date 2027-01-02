/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Distinguish failed requests from preconditions like a stale hierarchy item. */
export class LspAllRequestsFailedError extends Error {
  override name = 'LspAllRequestsFailedError';
}
