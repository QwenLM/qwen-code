/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Scoped to qwen-code/<repository-id>/. All storage errors reject. */
export interface BackupStorage {
  /** Atomically publish the entire value. Only an existing key returns false. */
  putIfAbsent(key: string, data: Uint8Array): Promise<boolean>;
  /** Read at most the first maxBytes bytes. Only a missing key returns undefined. */
  get(key: string, maxBytes: number): Promise<Uint8Array | undefined>;
  /** List keys under prefix. `candidatesOnly` asks for enumeration without
   *  proving each entry is a publishable file, so a caller can validate every
   *  candidate on its own terms; a backend with no such per-entry proof to
   *  skip simply ignores it. */
  list(
    prefix: string,
    cursor?: string,
    candidatesOnly?: boolean,
  ): Promise<{
    keys: string[];
    nextCursor?: string;
  }>;
}
