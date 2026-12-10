/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const DEFAULT_ETAG_CACHE_MAX_ENTRIES = 64;

interface EtagCacheEntry {
  etag: string;
  value: unknown;
}

export interface PreparedConditionalGet {
  key: string;
  generation: number;
  entry: EtagCacheEntry | undefined;
  extraHeaders: Record<string, string> | undefined;
}

/**
 * Bounded LRU cache of `ETag` validators and cloned JSON payloads for
 * cacheable daemon GET routes. Callers always receive fresh clones so
 * downstream mutations cannot corrupt retained entries.
 */
export class DaemonEtagCache {
  private readonly entries = new Map<string, EtagCacheEntry>();
  private generation = 0;

  constructor(private readonly maxEntries = DEFAULT_ETAG_CACHE_MAX_ENTRIES) {}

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
            this.set(prepared.key, refreshedEtag, prepared.entry.value);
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
        this.entries.delete(prepared.key);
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
        this.entries.delete(prepared.key);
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
        this.entries.delete(prepared.key);
      }
    }
    return data;
  }

  clear(): void {
    this.generation += 1;
    this.entries.clear();
  }

  private touch(key: string, entry: EtagCacheEntry): void {
    if (this.entries.get(key) !== entry) return;
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  private set(key: string, etag: string, value: unknown): void {
    this.entries.delete(key);
    this.entries.set(key, { etag, value: structuredClone(value) });
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }
}
