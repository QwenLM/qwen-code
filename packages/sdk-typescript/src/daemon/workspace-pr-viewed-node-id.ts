/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export class WorkspacePrViewedNodeIdStore {
  private readonly ids = new Map<string, string>();

  set(
    workspaceSelector: string,
    key: string,
    prNodeId: string | undefined,
  ): void {
    const scopedKey = `${workspaceSelector}\u0000${key}`;
    if (prNodeId !== undefined) this.ids.set(scopedKey, prNodeId);
    else this.ids.delete(scopedKey);
  }

  get(workspaceSelector: string, key: string): string | undefined {
    return this.ids.get(`${workspaceSelector}\u0000${key}`);
  }
}
