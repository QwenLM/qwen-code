/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const DEFAULT_ETAG_CACHE_MAX_ENTRIES = 64;
export const DEFAULT_ETAG_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const DEFAULT_ETAG_CACHE_MAX_ENTRY_BYTES = 4 * 1024 * 1024;

export interface DaemonEtagCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
  maxEntryBytes?: number;
}

interface EtagCacheEntry {
  etag: string;
  value: unknown;
  bytes: number;
}

export interface PreparedConditionalGet {
  key: string;
  generation: number;
  entry: EtagCacheEntry | undefined;
  extraHeaders: Record<string, string> | undefined;
}

function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function estimatePrimitiveBytes(value: unknown): number {
  if (typeof value === 'string') return 16 + value.length * 2;
  return 8;
}

function estimateEntryBytes(
  key: string,
  etag: string,
  value: unknown,
  limit: number,
): number {
  let total = 64 + key.length * 2 + etag.length * 2;
  if (total > limit) return total;
  const seen = new Set<object>();
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (
      current === null ||
      current === undefined ||
      typeof current !== 'object'
    ) {
      total += estimatePrimitiveBytes(current);
      if (total > limit) return total;
      continue;
    }
    if (seen.has(current)) continue;
    seen.add(current);
    if (Array.isArray(current)) {
      total += 32 + current.length * 8;
      if (total > limit) return total;
      for (let i = 0; i < current.length; i += 1) {
        const item = current[i];
        if (item !== null && typeof item === 'object') {
          stack.push(item);
        } else if (typeof item === 'string') {
          total += 16 + item.length * 2;
          if (total > limit) return total;
        }
      }
    } else if (ArrayBuffer.isView(current)) {
      total += 32 + current.byteLength;
    } else if (current instanceof ArrayBuffer) {
      total += 32 + current.byteLength;
    } else if (current instanceof Date) {
      total += 32;
    } else if (current instanceof Map) {
      total += 48;
      for (const [mapKey, mapVal] of current.entries()) {
        total += 16;
        if (total > limit) return total;
        stack.push(mapKey, mapVal);
      }
    } else if (current instanceof Set) {
      total += 48;
      for (const setVal of current.values()) {
        total += 8;
        if (total > limit) return total;
        stack.push(setVal);
      }
    } else {
      total += 48;
      for (const propKey of Object.keys(current)) {
        total += 16 + propKey.length * 2;
        const propVal = (current as Record<string, unknown>)[propKey];
        if (propVal !== null && typeof propVal === 'object') {
          stack.push(propVal);
        } else {
          total += estimatePrimitiveBytes(propVal);
        }
        if (total > limit) return total;
      }
    }
    if (total > limit) return total;
  }
  return total;
}

/**
 * Bounded LRU cache of `ETag` validators and cloned JSON payloads for
 * cacheable daemon GET routes. Callers always receive fresh clones so
 * downstream mutations cannot corrupt retained entries.
 */
export class DaemonEtagCache {
  private readonly entries = new Map<string, EtagCacheEntry>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly maxEntryBytes: number;
  private currentBytes = 0;
  private generation = 0;

  constructor(
    maxEntriesOrOptions:
      | number
      | DaemonEtagCacheOptions = DEFAULT_ETAG_CACHE_MAX_ENTRIES,
  ) {
    if (typeof maxEntriesOrOptions === 'number') {
      this.maxEntries = normalizeLimit(
        maxEntriesOrOptions,
        DEFAULT_ETAG_CACHE_MAX_ENTRIES,
      );
      this.maxBytes = DEFAULT_ETAG_CACHE_MAX_BYTES;
      this.maxEntryBytes = DEFAULT_ETAG_CACHE_MAX_ENTRY_BYTES;
    } else {
      this.maxEntries = normalizeLimit(
        maxEntriesOrOptions.maxEntries,
        DEFAULT_ETAG_CACHE_MAX_ENTRIES,
      );
      this.maxBytes = normalizeLimit(
        maxEntriesOrOptions.maxBytes,
        DEFAULT_ETAG_CACHE_MAX_BYTES,
      );
      this.maxEntryBytes = normalizeLimit(
        maxEntriesOrOptions.maxEntryBytes,
        DEFAULT_ETAG_CACHE_MAX_ENTRY_BYTES,
      );
    }
  }

  get size(): number {
    return this.entries.size;
  }

  get totalBytes(): number {
    return this.currentBytes;
  }

  prepare(key: string): PreparedConditionalGet {
    const entry = this.entries.get(key);
    return {
      key,
      generation: this.generation,
      entry,
      extraHeaders: entry ? { 'If-None-Match': entry.etag } : undefined,
    };
  }

  async handleResponse<T>(
    res: Response,
    prepared: PreparedConditionalGet,
    failOnError: (res: Response) => Promise<Error>,
    validate?: (value: unknown) => T,
  ): Promise<T> {
    if (res.status === 304 && prepared.entry) {
      const cloned = structuredClone(prepared.entry.value);
      const validated = validate ? validate(cloned) : (cloned as T);
      if (prepared.generation === this.generation) {
        const refreshedEtag = res.headers?.get?.('etag')?.trim();
        if (this.entries.get(prepared.key) === prepared.entry) {
          if (refreshedEtag && refreshedEtag !== prepared.entry.etag) {
            this.refreshEntryEtag(prepared.key, prepared.entry, refreshedEtag);
          } else {
            this.touch(prepared.key, prepared.entry);
          }
        }
      }
      return validated;
    }
    if (!res.ok) {
      if (
        prepared.generation === this.generation &&
        this.entries.get(prepared.key) === prepared.entry
      ) {
        this.deleteKey(prepared.key);
      }
      throw await failOnError(res);
    }
    let data: T;
    try {
      const raw: unknown = await res.json();
      data = validate ? validate(raw) : (raw as T);
    } catch (error) {
      if (
        prepared.generation === this.generation &&
        this.entries.get(prepared.key) === prepared.entry
      ) {
        this.deleteKey(prepared.key);
      }
      throw error;
    }
    if (
      prepared.generation === this.generation &&
      this.entries.get(prepared.key) === prepared.entry
    ) {
      const etag = res.headers?.get?.('etag')?.trim();
      if (etag) {
        this.set(prepared.key, etag, data);
      } else {
        this.deleteKey(prepared.key);
      }
    }
    return data;
  }

  clear(): void {
    this.generation += 1;
    this.entries.clear();
    this.currentBytes = 0;
  }

  private deleteKey(key: string): void {
    const existing = this.entries.get(key);
    if (!existing) return;
    this.entries.delete(key);
    this.currentBytes -= existing.bytes;
  }

  private refreshEntryEtag(
    key: string,
    entry: EtagCacheEntry,
    refreshedEtag: string,
  ): void {
    const entryLimit = Math.min(this.maxEntryBytes, this.maxBytes);
    const updatedBytes =
      entry.bytes + (refreshedEtag.length - entry.etag.length) * 2;
    this.deleteKey(key);
    if (this.maxEntries < 1 || entryLimit < 1 || updatedBytes > entryLimit) {
      return;
    }
    this.entries.set(key, {
      etag: refreshedEtag,
      value: entry.value,
      bytes: updatedBytes,
    });
    this.currentBytes += updatedBytes;
    this.evictOverBudget();
  }

  private touch(key: string, entry: EtagCacheEntry): void {
    if (this.entries.get(key) !== entry) return;
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  private set(key: string, etag: string, value: unknown): void {
    this.deleteKey(key);
    const entryLimit = Math.min(this.maxEntryBytes, this.maxBytes);
    if (this.maxEntries < 1 || entryLimit < 1) return;
    const bytes = estimateEntryBytes(key, etag, value, entryLimit);
    if (bytes > entryLimit) return;
    this.entries.set(key, { etag, value: structuredClone(value), bytes });
    this.currentBytes += bytes;
    this.evictOverBudget();
  }

  private evictOverBudget(): void {
    while (
      this.entries.size > this.maxEntries ||
      this.currentBytes > this.maxBytes
    ) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.deleteKey(oldest);
    }
  }
}
