/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  createSharedAbortableTask,
  type SharedAbortableTask,
} from '@qwen-code/qwen-code-core/services/session-transcript-turn-projection-flight.js';

export interface TranscriptFileStamp {
  dev: string;
  ino: string;
  size: string;
  mtimeNs: string;
  ctimeNs: string;
}

export function createWeakTranscriptEtag(material: string): string {
  const digest = createHash('sha256')
    .update(material)
    .digest('base64url')
    .slice(0, 27);
  // Weak validator: the gzip response middleware drops strong ETags on the
  // compressed representation (RFC 9110 §8.8.3), and If-None-Match comparisons
  // here are always weak anyway, so a weak tag survives both encodings.
  return `W/"tr-${digest}"`;
}

export interface TranscriptResponseCacheOptions {
  maxEntries?: number;
  maxTotalBytes?: number;
  maxEntryBytes?: number;
}

export interface CachedTranscriptResponse {
  readonly etag: string;
  readonly body: string;
}

export const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_BYTES = 8 * 1024 * 1024;

interface CacheEntry extends CachedTranscriptResponse {
  readonly bytes: number;
}

export class TranscriptResponseCache {
  private readonly entries = new Map<string, CacheEntry>();
  private totalBytes = 0;
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly maxEntryBytes: number;

  constructor(options: TranscriptResponseCacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    this.maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  }

  get(material: string): CachedTranscriptResponse | undefined {
    const entry = this.entries.get(material);
    if (!entry) return undefined;
    this.entries.delete(material);
    this.entries.set(material, entry);
    return { etag: entry.etag, body: entry.body };
  }

  has(material: string): boolean {
    return this.entries.has(material);
  }

  set(material: string, etag: string, body: string): void {
    const bytes = Buffer.byteLength(body);
    if (bytes > this.maxEntryBytes) return;
    const existing = this.entries.get(material);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.entries.delete(material);
    }
    this.entries.set(material, { etag, body, bytes });
    this.totalBytes += bytes;
    while (
      this.entries.size > this.maxEntries ||
      this.totalBytes > this.maxTotalBytes
    ) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this.entries.get(oldest);
      if (evicted === undefined) break;
      this.entries.delete(oldest);
      this.totalBytes -= evicted.bytes;
    }
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }
}

export class TranscriptSingleFlight<T> {
  private readonly tasks = new Map<string, SharedAbortableTask<T>>();

  run(
    key: string,
    signal: AbortSignal | undefined,
    runner: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    let task = this.tasks.get(key);
    if (task === undefined || task.aborted()) {
      const owner: { task?: SharedAbortableTask<T> } = {};
      const clear = (): void => {
        if (owner.task && this.tasks.get(key) === owner.task) {
          this.tasks.delete(key);
        }
      };
      const created = createSharedAbortableTask<T>(
        async (sharedSignal) => await runner(sharedSignal),
        clear,
      );
      owner.task = created;
      this.tasks.set(key, created);
      void created.promise.then(clear, clear);
      task = created;
    }
    return task.attach(signal);
  }

  get inFlightCount(): number {
    return this.tasks.size;
  }

  clear(): void {
    this.tasks.clear();
  }
}

export interface TranscriptFlushState {
  readonly active: boolean;
  readonly summaryStamp: string;
}

export interface TranscriptFlushCoalescerOptions {
  freshReuseMs?: number;
  maxEntries?: number;
  now?: () => number;
}

interface FlushEntry {
  inFlight?: Promise<void>;
  completedAt?: number;
  completedSummaryStamp?: string;
}

const DEFAULT_FLUSH_FRESH_REUSE_MS = 250;
const DEFAULT_FLUSH_MAX_ENTRIES = 256;

function attachToPromise<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export class TranscriptFlushCoalescer {
  private readonly entries = new Map<string, FlushEntry>();
  private readonly freshReuseMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: TranscriptFlushCoalescerOptions = {}) {
    this.freshReuseMs = options.freshReuseMs ?? DEFAULT_FLUSH_FRESH_REUSE_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_FLUSH_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
  }

  async flush(params: {
    key: string;
    signal?: AbortSignal;
    state: TranscriptFlushState;
    captureState: () => TranscriptFlushState;
    run: () => Promise<void>;
  }): Promise<void> {
    const { key, signal, state } = params;
    if (signal?.aborted) throw signal.reason;
    let entry = this.entries.get(key);
    if (entry === undefined) {
      entry = {};
      this.entries.set(key, entry);
    } else {
      this.entries.delete(key);
      this.entries.set(key, entry);
    }
    this.prune();
    const now = this.now();
    if (
      !state.active &&
      entry.inFlight === undefined &&
      entry.completedAt !== undefined &&
      entry.completedSummaryStamp === state.summaryStamp &&
      now - entry.completedAt < this.freshReuseMs
    ) {
      return;
    }
    if (entry.inFlight === undefined) {
      let runPromise: Promise<void>;
      try {
        runPromise = params.run();
      } catch (error) {
        runPromise = Promise.reject(error);
      }
      entry.inFlight = runPromise;
      void runPromise.then(
        () => {
          if (entry.inFlight !== runPromise) return;
          entry.inFlight = undefined;
          entry.completedAt = this.now();
          try {
            entry.completedSummaryStamp = params.captureState().summaryStamp;
          } catch {
            entry.completedSummaryStamp = undefined;
          }
        },
        () => {
          if (entry.inFlight !== runPromise) return;
          entry.inFlight = undefined;
          entry.completedAt = undefined;
          entry.completedSummaryStamp = undefined;
        },
      );
    }
    await attachToPromise(entry.inFlight, signal);
  }

  clear(): void {
    this.entries.clear();
  }

  private prune(): void {
    while (this.entries.size > this.maxEntries) {
      let evicted = false;
      for (const [key, entry] of this.entries) {
        if (entry.inFlight !== undefined) continue;
        this.entries.delete(key);
        evicted = true;
        break;
      }
      if (!evicted) return;
    }
  }
}
