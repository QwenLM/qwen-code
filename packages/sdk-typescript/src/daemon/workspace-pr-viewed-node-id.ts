/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export class WorkspacePrViewedNodeIdStore {
  private readonly ids = new Map<string, string>();
  private readonly ambiguous = new Set<string>();

  recordFilesRead(
    number: number,
    cwd: string | undefined,
    sessionId: string | undefined,
    repo: string | undefined,
    result: {
      available: boolean;
      viewedStateStatus?: string;
      prNodeId?: string;
    },
  ): void {
    if (cwd != null || sessionId != null) return;
    const key = this.key(number, repo);
    if (result.prNodeId) {
      const previous = this.ids.get(key);
      if (previous !== undefined && previous !== result.prNodeId) {
        this.ambiguous.add(key);
        this.ids.delete(key);
      } else if (!this.ambiguous.has(key)) {
        this.ids.set(key, result.prNodeId);
      }
    } else if (
      !result.available ||
      result.viewedStateStatus === 'unavailable'
    ) {
      this.ids.delete(key);
    }
  }

  expectedPrNodeId(number: number, repo?: string): string | undefined {
    const key = this.key(number, repo);
    if (this.ambiguous.has(key)) return undefined;
    return this.ids.get(key);
  }

  private key(number: number, repo?: string): string {
    return `${number}\u0000${(repo ?? '').trim().toLowerCase()}`;
  }
}
