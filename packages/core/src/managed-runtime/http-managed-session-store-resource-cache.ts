/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parsePositiveIntegerEnv } from '../utils/env.js';
import { MANAGED_MESSAGE_KIND } from './managed-message-chunks.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';

export interface VerifiedResourceEntry {
  readonly ref: ManagedSessionDurableRef;
  readonly bytes: Buffer;
}

// Covers what most Turns read back. Every resident Session holds its own cache,
// so the memory this allows grows with the number of Sessions.
const MAX_CACHED_RESOURCES = parsePositiveIntegerEnv(
  process.env['QWEN_HOSTED_HARNESS_RESOURCE_CACHE_ENTRIES'],
  256,
);
const MAX_CACHED_RESOURCE_BYTES = 32 * 1024 * 1024;
const MAX_SINGLE_CACHED_RESOURCE_BYTES = 4 * 1024 * 1024;

/**
 * Bounded LRU cache of server-verified immutable session-store resource bytes.
 * Entries are keyed by resourceId and validated by caller via requireSameRef
 * before use, avoiding repeated HTTP GET /resources/{id} round-trips within a
 * session while returning defensive copies to prevent mutation.
 */
export class VerifiedResourceCache {
  private readonly entries = new Map<string, VerifiedResourceEntry>();
  private totalBytes = 0;

  get(resourceId: string): VerifiedResourceEntry | undefined {
    const entry = this.entries.get(resourceId);
    if (entry === undefined) return undefined;
    this.entries.delete(resourceId);
    this.entries.set(resourceId, entry);
    return entry;
  }

  peek(resourceId: string): VerifiedResourceEntry | undefined {
    return this.entries.get(resourceId);
  }

  set(ref: ManagedSessionDurableRef, bytes: Buffer): void {
    if (bytes.byteLength > MAX_SINGLE_CACHED_RESOURCE_BYTES) return;
    const existing = this.entries.get(ref.resourceId);
    if (existing !== undefined) {
      this.totalBytes -= existing.bytes.byteLength;
      this.entries.delete(ref.resourceId);
    }
    // Unpooled: a pooled copy would keep its whole shared slab (64 KiB on
    // Node 24) alive for as long as the entry stays cached.
    const copy = Buffer.allocUnsafeSlow(bytes.byteLength);
    copy.set(bytes);
    while (
      this.entries.size >= MAX_CACHED_RESOURCES ||
      (this.entries.size > 0 &&
        this.totalBytes + copy.byteLength > MAX_CACHED_RESOURCE_BYTES)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest !== undefined) this.totalBytes -= oldest.bytes.byteLength;
    }
    this.entries.set(ref.resourceId, { ref, bytes: copy });
    this.totalBytes += copy.byteLength;
  }

  /**
   * Caches a resource that was read back, except a message body that would push
   * out another one. A Turn reads all message bodies of its Session in order,
   * so once they exceed the cache, the oldest one is the next to be read.
   */
  setReadBack(ref: ManagedSessionDurableRef, bytes: Buffer): void {
    const oldest = this.entries.values().next().value;
    if (
      ref.kind === MANAGED_MESSAGE_KIND &&
      oldest?.ref.kind === MANAGED_MESSAGE_KIND &&
      (this.entries.size >= MAX_CACHED_RESOURCES ||
        this.totalBytes + bytes.byteLength > MAX_CACHED_RESOURCE_BYTES)
    )
      return;
    this.set(ref, bytes);
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}
