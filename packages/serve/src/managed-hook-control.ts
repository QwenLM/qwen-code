/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export class ManagedHookError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
