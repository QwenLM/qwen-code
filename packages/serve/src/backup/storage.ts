/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Scoped to qwen-code/<repository-id>/. All storage errors reject. */
export interface BackupStorage {
  /** Atomically publish the entire value. Only an existing key returns false. */
  putIfAbsent(key: string, data: Uint8Array): Promise<boolean>;
  /** Only a missing key returns undefined. */
  get(key: string): Promise<Uint8Array | undefined>;
  list(
    prefix: string,
    cursor?: string,
  ): Promise<{
    keys: string[];
    nextCursor?: string;
  }>;
}
