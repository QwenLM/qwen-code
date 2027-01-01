/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ClassifierResult } from './classifier.js';

export class ClassifierHealth {
  private sequence = 0;
  private ignoreThrough = 0;
  private failed = 0;
  private delay = 0;
  private retryAt = 0;
  private probing = false;

  snapshot() {
    if (this.probing) return { state: 'probing' } as const;
    if (this.delay) {
      return {
        state: Date.now() < this.retryAt ? 'cooldown' : 'eligible',
        retryAt: this.retryAt,
      } as const;
    }
    return { state: this.failed ? 'failure' : 'closed' } as const;
  }

  async review(
    classify: () => Promise<ClassifierResult>,
  ): Promise<ClassifierResult | undefined> {
    if (this.probing || Date.now() < this.retryAt) return undefined;
    const id = ++this.sequence;
    const probe = this.delay > 0;
    if (probe) this.probing = true;
    try {
      const result = await classify();
      if (id <= this.ignoreThrough) return result;
      if (!result.unavailable) {
        this.ignoreThrough = id;
        // Only a success dispatched after the latest failure clears it.
        if (id > this.failed) this.failed = 0;
        this.delay = this.retryAt = 0;
      } else if (result.serviceFailure) {
        if (this.failed) {
          // Outstanding reviews can no longer update state, not just the one
          // that opened it.
          this.ignoreThrough = this.sequence;
          this.delay = Math.min(this.delay * 2 || 30_000, 300_000);
          this.retryAt = Date.now() + this.delay;
        }
        this.failed = id;
      }
      return result;
    } finally {
      if (probe) this.probing = false;
    }
  }
}
