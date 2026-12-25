/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export class WorkspacePrViewedNodeIdStore {
  private readonly current = new Map<string, string>();
  private readonly seen = new Map<string, Set<string>>();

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
      const seen = this.seen.get(key) ?? new Set<string>();
      seen.add(result.prNodeId);
      this.seen.set(key, seen);
      if (seen.size === 1) this.current.set(key, result.prNodeId);
      else this.current.delete(key);
    } else if (
      !result.available ||
      result.viewedStateStatus === 'unavailable'
    ) {
      this.current.delete(key);
    }
  }

  hasConflict(number: number, repo?: string): boolean {
    return (this.seen.get(this.key(number, repo))?.size ?? 0) > 1;
  }

  expectedPrNodeId(number: number, repo?: string): string | undefined {
    return this.current.get(this.key(number, repo));
  }

  private key(number: number, repo?: string): string {
    return `${number}\u0000${(repo ?? '').trim().toLowerCase()}`;
  }
}
