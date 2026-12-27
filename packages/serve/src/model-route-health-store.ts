/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {
  ModelRouteHealthBaseline,
  ModelRouteHealthEvent,
} from '@qwen-code/qwen-code-core/telemetry/model-route-health.js';
import { atomicWriteFile } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';

export const MODEL_ROUTE_HEALTH_BASELINE_SCHEMA_VERSION = 1 as const;
export const DEFAULT_MODEL_HEALTH_BASELINE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_BASELINE_PERSIST_DEBOUNCE_MS = 5_000;
export const MAX_BASELINE_FILE_BYTES = 256 * 1024;
export const MAX_BASELINE_TTFT_SAMPLES_PER_ROUTE = 60;
export const BASELINE_HOUR_BUCKET_MS = 60 * 60 * 1000;

const MAX_ROUTE_KEY_LENGTH = 512;
const MAX_AUTH_TYPE_LENGTH = 128;
const MAX_MODEL_ID_LENGTH = 256;
const MAX_ENDPOINT_HOST_LENGTH = 256;
const MAX_COUNTER_VALUE = 1_000_000_000_000;
const MAX_LATENCY_MS = 86_400_000;
const MAX_FUTURE_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

export interface PersistedBaselineHourBucket {
  hourStart: number;
  requests: number;
  errors: number;
  retries: number;
  effectiveTokens: number;
  effectiveDurationMs: number;
  genTokens: number;
  genDurationMs: number;
  promptTokens: number;
  cachedTokens: number;
  cacheObserved?: boolean;
  sampleCount: number;
  ttfts: number[];
}

export interface BaselineRouteRecord {
  routeKey: string;
  authType: string;
  modelId: string;
  endpointHost?: string;
  updatedAt: number;
  buckets: PersistedBaselineHourBucket[];
}

interface PersistedBaselinePayload {
  v: typeof MODEL_ROUTE_HEALTH_BASELINE_SCHEMA_VERSION;
  savedAt: number;
  windowMs: number;
  routes: BaselineRouteRecord[];
}

export interface ModelRouteHealthBaselineStoreOptions {
  filePath?: string;
  windowMs?: number;
  maxRoutes?: number;
  debounceMs?: number;
  now?: () => number;
}

export function defaultModelRouteHealthBaselinePath(
  globalQwenDir: string,
): string {
  return path.join(globalQwenDir, 'daemon-model-health-baseline.json');
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function computeMedian(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return Math.round(sorted[mid]!);
  }
  return Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

export function computePercentileNearestRank(
  values: readonly number[],
  percentile: number,
): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(percentile * sorted.length) - 1),
  );
  return Math.round(sorted[index]!);
}

function floorToHour(timestamp: number): number {
  return (
    Math.floor(timestamp / BASELINE_HOUR_BUCKET_MS) * BASELINE_HOUR_BUCKET_MS
  );
}

function downsampleDeterministic(
  values: readonly number[],
  limit: number,
): number[] {
  if (limit <= 0) return [];
  if (values.length <= limit) return [...values];
  if (limit === 1) return [values[values.length - 1]!];
  const result: number[] = [];
  const lastIdx = values.length - 1;
  for (let i = 0; i < limit; i += 1) {
    const idx = Math.round((i * lastIdx) / (limit - 1));
    result.push(values[idx]!);
  }
  return result;
}

export function trimRouteTtftSamples(
  buckets: PersistedBaselineHourBucket[],
  maxSamples: number,
): void {
  if (buckets.length === 0) return;
  if (maxSamples <= 0) {
    for (const bucket of buckets) {
      bucket.ttfts = [];
    }
    return;
  }
  if (buckets.length === 1) {
    const only = buckets[0]!;
    if (only.ttfts.length > maxSamples) {
      only.ttfts = only.ttfts.slice(-maxSamples);
    }
    return;
  }

  let total = 0;
  for (const bucket of buckets) {
    if (bucket.ttfts.length > maxSamples) {
      bucket.ttfts = bucket.ttfts.slice(-maxSamples);
    }
    total += bucket.ttfts.length;
  }
  if (total <= maxSamples) return;

  const nonEmpty = buckets.filter((b) => b.ttfts.length > 0);
  if (nonEmpty.length >= maxSamples) {
    // Keep one sample from each of the most recent buckets up to maxSamples.
    const dropCount = nonEmpty.length - maxSamples;
    for (let i = 0; i < nonEmpty.length; i += 1) {
      const bucket = nonEmpty[i]!;
      bucket.ttfts =
        i < dropCount ? [] : [bucket.ttfts[bucket.ttfts.length - 1]!];
    }
    return;
  }

  const quotas = nonEmpty.map((bucket) =>
    Math.max(1, Math.floor((bucket.ttfts.length / total) * maxSamples)),
  );
  let assigned = quotas.reduce((sum, q) => sum + q, 0);
  for (let i = 0; i < quotas.length && assigned > maxSamples; i += 1) {
    while (quotas[i]! > 1 && assigned > maxSamples) {
      quotas[i]! -= 1;
      assigned -= 1;
    }
  }
  for (let i = quotas.length - 1; i >= 0 && assigned < maxSamples; i -= 1) {
    const room = nonEmpty[i]!.ttfts.length - quotas[i]!;
    if (room <= 0) continue;
    const add = Math.min(room, maxSamples - assigned);
    quotas[i]! += add;
    assigned += add;
  }

  for (let i = 0; i < nonEmpty.length; i += 1) {
    const bucket = nonEmpty[i]!;
    bucket.ttfts = downsampleDeterministic(bucket.ttfts, quotas[i]!);
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function readBoundedString(
  value: unknown,
  maxLength: number,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return undefined;
  return trimmed;
}

function readNonNegNumber(
  value: unknown,
  max = MAX_COUNTER_VALUE,
): number | undefined {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= max
    ? value
    : undefined;
}

function readNonNegInt(
  value: unknown,
  max = MAX_COUNTER_VALUE,
): number | undefined {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= max
    ? value
    : undefined;
}

function sanitizeHourBucket(
  raw: unknown,
  cutoffMs: number,
  maxFutureMs: number,
): PersistedBaselineHourBucket | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const rawHourStart = readNonNegInt(rec['hourStart'], Number.MAX_SAFE_INTEGER);
  if (
    rawHourStart === undefined ||
    rawHourStart % BASELINE_HOUR_BUCKET_MS !== 0 ||
    rawHourStart + BASELINE_HOUR_BUCKET_MS <= cutoffMs ||
    rawHourStart > maxFutureMs
  ) {
    return undefined;
  }

  const requests = readNonNegInt(rec['requests']);
  if (requests === undefined || requests === 0) return undefined;
  const rawErrors = readNonNegInt(rec['errors']) ?? 0;
  const rawRetries = readNonNegInt(rec['retries']) ?? 0;
  const effectiveTokens = readNonNegNumber(rec['effectiveTokens']) ?? 0;
  const effectiveDurationMs = readNonNegNumber(rec['effectiveDurationMs']) ?? 0;
  const genTokens = readNonNegNumber(rec['genTokens']) ?? 0;
  const genDurationMs = readNonNegNumber(rec['genDurationMs']) ?? 0;
  const promptTokens = readNonNegInt(rec['promptTokens']) ?? 0;
  const rawCachedTokens = readNonNegInt(rec['cachedTokens']) ?? 0;
  const clampedCachedTokens = Math.min(rawCachedTokens, promptTokens);
  const cacheObserved =
    rec['cacheObserved'] === true || clampedCachedTokens > 0;
  const rawSampleCount = readNonNegInt(rec['sampleCount']) ?? 0;

  const ttfts: number[] = [];
  if (Array.isArray(rec['ttfts'])) {
    for (const sample of rec['ttfts']) {
      const parsed = readNonNegNumber(sample, MAX_LATENCY_MS);
      if (parsed !== undefined) {
        ttfts.push(Math.round(parsed));
      }
      if (ttfts.length >= MAX_BASELINE_TTFT_SAMPLES_PER_ROUTE) break;
    }
  }

  return {
    hourStart: rawHourStart,
    requests,
    errors: Math.min(rawErrors, requests),
    retries: Math.min(rawRetries, requests),
    effectiveTokens,
    effectiveDurationMs,
    genTokens,
    genDurationMs,
    promptTokens,
    cachedTokens: clampedCachedTokens,
    ...(cacheObserved ? { cacheObserved: true } : {}),
    sampleCount: Math.min(rawSampleCount, requests),
    ttfts,
  };
}

function sanitizeBaselineRouteRecord(
  raw: unknown,
  cutoffMs: number,
  maxFutureMs: number,
): BaselineRouteRecord | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const routeKey = readBoundedString(rec['routeKey'], MAX_ROUTE_KEY_LENGTH);
  const authType = readBoundedString(rec['authType'], MAX_AUTH_TYPE_LENGTH);
  const modelId = readBoundedString(rec['modelId'], MAX_MODEL_ID_LENGTH);
  const updatedAt = readNonNegInt(rec['updatedAt'], Number.MAX_SAFE_INTEGER);
  if (
    !routeKey ||
    !authType ||
    !modelId ||
    updatedAt === undefined ||
    updatedAt <= cutoffMs ||
    updatedAt > maxFutureMs
  ) {
    return undefined;
  }
  const endpointHost = readBoundedString(
    rec['endpointHost'],
    MAX_ENDPOINT_HOST_LENGTH,
  );
  if (!Array.isArray(rec['buckets'])) return undefined;

  const byHour = new Map<number, PersistedBaselineHourBucket>();
  for (const rawBucket of rec['buckets']) {
    const bucket = sanitizeHourBucket(rawBucket, cutoffMs, maxFutureMs);
    if (!bucket) continue;
    const existing = byHour.get(bucket.hourStart);
    if (!existing) {
      byHour.set(bucket.hourStart, bucket);
    } else {
      existing.requests += bucket.requests;
      existing.errors = Math.min(
        existing.errors + bucket.errors,
        existing.requests,
      );
      existing.retries = Math.min(
        existing.retries + bucket.retries,
        existing.requests,
      );
      existing.effectiveTokens += bucket.effectiveTokens;
      existing.effectiveDurationMs += bucket.effectiveDurationMs;
      existing.genTokens += bucket.genTokens;
      existing.genDurationMs += bucket.genDurationMs;
      existing.promptTokens += bucket.promptTokens;
      existing.cachedTokens = Math.min(
        existing.cachedTokens + bucket.cachedTokens,
        existing.promptTokens,
      );
      if (bucket.cacheObserved) {
        existing.cacheObserved = true;
      }
      existing.sampleCount = Math.min(
        existing.sampleCount + bucket.sampleCount,
        existing.requests,
      );
      existing.ttfts.push(...bucket.ttfts);
    }
  }

  const buckets = [...byHour.values()].sort(
    (a, b) => a.hourStart - b.hourStart,
  );
  if (buckets.length === 0) return undefined;
  trimRouteTtftSamples(buckets, MAX_BASELINE_TTFT_SAMPLES_PER_ROUTE);

  return {
    routeKey,
    authType,
    modelId,
    ...(endpointHost ? { endpointHost } : {}),
    updatedAt,
    buckets,
  };
}

function readRegularFileNoFollowSync(
  filePath: string,
  maxBytes: number,
): string | undefined {
  let fd: number | undefined;
  try {
    if (process.platform === 'win32') {
      const lstat = fsSync.lstatSync(filePath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) return undefined;
      fd = fsSync.openSync(filePath, fsSync.constants.O_RDONLY);
    } else {
      const noFollow = fsSync.constants.O_NOFOLLOW ?? 0;
      fd = fsSync.openSync(filePath, fsSync.constants.O_RDONLY | noFollow);
    }
    const stat = fsSync.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) {
      return undefined;
    }
    return fsSync.readFileSync(fd, 'utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fsSync.closeSync(fd);
      } catch {
        // Ignore close errors on best-effort read.
      }
    }
  }
}

export class ModelRouteHealthBaselineStore {
  private readonly filePath?: string;
  private readonly windowMs: number;
  private readonly maxRoutes: number;
  private readonly debounceMs: number;
  private readonly now: () => number;
  private readonly routes = new Map<string, BaselineRouteRecord>();

  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private inFlightSave: Promise<void> | undefined;
  private dirty = false;
  private disposed = false;

  constructor(options: ModelRouteHealthBaselineStoreOptions = {}) {
    this.filePath = options.filePath;
    this.windowMs = options.windowMs ?? DEFAULT_MODEL_HEALTH_BASELINE_WINDOW_MS;
    this.maxRoutes = options.maxRoutes ?? 256;
    this.debounceMs =
      options.debounceMs ?? DEFAULT_BASELINE_PERSIST_DEBOUNCE_MS;
    this.now = options.now ?? (() => Date.now());
    if (this.filePath) {
      this.loadSync();
    }
  }

  getWindowMs(): number {
    return this.windowMs;
  }

  keys(): IterableIterator<string> {
    return this.routes.keys();
  }

  getRouteRecord(routeKey: string): BaselineRouteRecord | undefined {
    return this.routes.get(routeKey);
  }

  recordEvent(event: ModelRouteHealthEvent, timestamp: number): void {
    const currentNow = this.now();
    if (!Number.isFinite(timestamp)) return;
    const eventTimestamp = Math.round(timestamp);
    if (eventTimestamp > currentNow + MAX_FUTURE_CLOCK_SKEW_MS) {
      return;
    }
    const routeKey = readBoundedString(event.routeKey, MAX_ROUTE_KEY_LENGTH);
    const authType = readBoundedString(event.authType, MAX_AUTH_TYPE_LENGTH);
    const modelId = readBoundedString(event.modelId, MAX_MODEL_ID_LENGTH);
    if (!routeKey || !authType || !modelId) {
      return;
    }
    const endpointHost = readBoundedString(
      event.endpointHost,
      MAX_ENDPOINT_HOST_LENGTH,
    );
    const cutoffMs = currentNow - this.windowMs;
    const hourStart = floorToHour(eventTimestamp);
    if (hourStart + BASELINE_HOUR_BUCKET_MS <= cutoffMs) {
      return;
    }

    let record = this.routes.get(routeKey);
    if (!record) {
      this.evictOldestIfNeeded();
      record = {
        routeKey,
        authType,
        modelId,
        ...(endpointHost ? { endpointHost } : {}),
        updatedAt: eventTimestamp,
        buckets: [],
      };
      this.routes.set(routeKey, record);
    } else {
      record.updatedAt = Math.max(record.updatedAt, eventTimestamp);
      if (endpointHost) {
        record.endpointHost = endpointHost;
      }
    }

    let bucket = record.buckets.find((b) => b.hourStart === hourStart);
    if (!bucket) {
      bucket = {
        hourStart,
        requests: 0,
        errors: 0,
        retries: 0,
        effectiveTokens: 0,
        effectiveDurationMs: 0,
        genTokens: 0,
        genDurationMs: 0,
        promptTokens: 0,
        cachedTokens: 0,
        sampleCount: 0,
        ttfts: [],
      };
      record.buckets.push(bucket);
      record.buckets.sort((a, b) => a.hourStart - b.hourStart);
    }

    bucket.requests += 1;
    if (event.isRetry) bucket.retries += 1;

    if (event.kind === 'success') {
      if (
        event.ttftMs !== undefined &&
        Number.isFinite(event.ttftMs) &&
        event.ttftMs >= 0 &&
        event.ttftMs <= MAX_LATENCY_MS
      ) {
        bucket.ttfts.push(Math.round(event.ttftMs));
      }
      const tokens = event.outputTokens ?? 0;
      if (tokens > 0) {
        if (
          event.ttftMs !== undefined &&
          event.generationMs !== undefined &&
          event.ttftMs + event.generationMs > 0
        ) {
          bucket.effectiveTokens += tokens;
          bucket.effectiveDurationMs += event.ttftMs + event.generationMs;
          bucket.sampleCount += 1;
          if (event.generationMs > 0) {
            bucket.genTokens += tokens;
            bucket.genDurationMs += event.generationMs;
          }
        } else if (event.durationMs > 0) {
          bucket.effectiveTokens += tokens;
          bucket.effectiveDurationMs += event.durationMs;
          bucket.sampleCount += 1;
        }
      }
      if (
        event.promptTokens !== undefined &&
        Number.isFinite(event.promptTokens) &&
        event.promptTokens > 0 &&
        event.cachedTokens !== undefined &&
        Number.isFinite(event.cachedTokens) &&
        event.cachedTokens >= 0
      ) {
        const prompt = Math.floor(event.promptTokens);
        bucket.promptTokens += prompt;
        bucket.cachedTokens += Math.min(Math.floor(event.cachedTokens), prompt);
        bucket.cacheObserved = true;
      }
    } else {
      bucket.errors += 1;
    }

    this.pruneRecord(record, currentNow);
    trimRouteTtftSamples(record.buckets, MAX_BASELINE_TTFT_SAMPLES_PER_ROUTE);

    if (this.filePath && !this.disposed) {
      this.dirty = true;
      this.scheduleSave();
    }
  }

  prune(currentNow: number): void {
    for (const [key, record] of this.routes.entries()) {
      this.pruneRecord(record, currentNow);
      if (record.buckets.length === 0) {
        this.routes.delete(key);
      }
    }
  }

  summarizeRoute(
    routeKey: string,
    currentNow: number,
  ): ModelRouteHealthBaseline | undefined {
    const record = this.routes.get(routeKey);
    if (!record) return undefined;
    const cutoffMs = currentNow - this.windowMs;

    let requests = 0;
    let errors = 0;
    let retries = 0;
    let effectiveTokens = 0;
    let effectiveDurationMs = 0;
    let genTokens = 0;
    let genDurationMs = 0;
    let promptTokens = 0;
    let cachedTokens = 0;
    let cacheObserved = false;
    let sampleCount = 0;
    const ttfts: number[] = [];

    for (const bucket of record.buckets) {
      if (bucket.hourStart + BASELINE_HOUR_BUCKET_MS <= cutoffMs) continue;
      requests += bucket.requests;
      errors += bucket.errors;
      retries += bucket.retries;
      effectiveTokens += bucket.effectiveTokens;
      effectiveDurationMs += bucket.effectiveDurationMs;
      genTokens += bucket.genTokens;
      genDurationMs += bucket.genDurationMs;
      promptTokens += bucket.promptTokens;
      cachedTokens += bucket.cachedTokens;
      if (bucket.cacheObserved || bucket.cachedTokens > 0) {
        cacheObserved = true;
      }
      sampleCount += bucket.sampleCount;
      for (const sample of bucket.ttfts) {
        ttfts.push(sample);
      }
    }

    if (requests === 0) return undefined;

    const outputTokensPerSec =
      effectiveTokens > 0 && effectiveDurationMs > 0
        ? round1(effectiveTokens / (effectiveDurationMs / 1000))
        : undefined;
    const generationTokensPerSec =
      genTokens > 0 && genDurationMs > 0
        ? round1(genTokens / (genDurationMs / 1000))
        : undefined;
    const ttftP50Ms = computeMedian(ttfts);
    const ttftP95Ms = computePercentileNearestRank(ttfts, 0.95);
    const errorRate = round3(Math.min(1, errors / requests));
    const retryRate = round3(Math.min(1, retries / requests));
    const cacheReadRate =
      cacheObserved && promptTokens > 0
        ? round3(Math.min(cachedTokens, promptTokens) / promptTokens)
        : undefined;

    return {
      windowMs: this.windowMs,
      updatedAt: record.updatedAt,
      ...(outputTokensPerSec !== undefined ? { outputTokensPerSec } : {}),
      ...(generationTokensPerSec !== undefined
        ? { generationTokensPerSec }
        : {}),
      ...(ttftP50Ms !== undefined ? { ttftP50Ms } : {}),
      ...(ttftP95Ms !== undefined ? { ttftP95Ms } : {}),
      errorRate,
      retryRate,
      ...(cacheReadRate !== undefined ? { cacheReadRate } : {}),
      requests,
      sampleCount,
    };
  }

  loadSync(): void {
    if (!this.filePath) return;
    const rawText = readRegularFileNoFollowSync(
      this.filePath,
      MAX_BASELINE_FILE_BYTES,
    );
    if (!rawText) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return;
    }
    const root = asRecord(parsed);
    if (!root || root['v'] !== MODEL_ROUTE_HEALTH_BASELINE_SCHEMA_VERSION) {
      return;
    }
    const rawRoutes = root['routes'];
    if (!Array.isArray(rawRoutes)) return;

    const currentNow = this.now();
    const cutoffMs = currentNow - this.windowMs;
    const maxFutureMs = currentNow + MAX_FUTURE_CLOCK_SKEW_MS;

    const validRoutes: BaselineRouteRecord[] = [];
    for (const item of rawRoutes) {
      const sanitized = sanitizeBaselineRouteRecord(
        item,
        cutoffMs,
        maxFutureMs,
      );
      if (sanitized) {
        validRoutes.push(sanitized);
      }
    }

    validRoutes.sort((a, b) => b.updatedAt - a.updatedAt);
    this.routes.clear();
    for (const route of validRoutes.slice(0, this.maxRoutes)) {
      this.routes.set(route.routeKey, route);
    }
  }

  async flush(): Promise<void> {
    if (!this.filePath) {
      if (this.saveTimer !== undefined) {
        clearTimeout(this.saveTimer);
        this.saveTimer = undefined;
      }
      return;
    }
    for (let attempt = 0; attempt < 16; attempt += 1) {
      if (this.saveTimer !== undefined) {
        clearTimeout(this.saveTimer);
        this.saveTimer = undefined;
      }
      if (this.inFlightSave) {
        await this.inFlightSave;
        continue;
      }
      if (this.dirty) {
        await this.startSave();
        continue;
      }
      break;
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.saveTimer !== undefined) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer !== undefined || !this.filePath || this.disposed) {
      return;
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.startSave();
    }, this.debounceMs);
    this.saveTimer.unref?.();
  }

  private startSave(): Promise<void> {
    if (!this.filePath) return Promise.resolve();
    if (this.inFlightSave) return this.inFlightSave;

    const run = (async () => {
      while (this.dirty) {
        this.dirty = false;
        const currentNow = this.now();
        const serialized = this.serializeBounded(currentNow);
        try {
          await fs.mkdir(path.dirname(this.filePath!), { recursive: true });
          await atomicWriteFile(this.filePath!, serialized, {
            mode: 0o600,
            forceMode: true,
            noFollow: true,
            flush: true,
          });
        } catch {
          // Best-effort telemetry persistence must never crash the daemon;
          // keep dirty so a later flush can retry.
          this.dirty = true;
          break;
        }
      }
    })();

    const tracked: Promise<void> = run.finally(() => {
      if (this.inFlightSave === tracked) {
        this.inFlightSave = undefined;
      }
    });
    this.inFlightSave = tracked;
    return tracked;
  }

  serializeBounded(currentNow: number): string {
    this.prune(currentNow);
    const sortedRoutes = [...this.routes.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, this.maxRoutes)
      .map((route) => ({
        routeKey: route.routeKey,
        authType: route.authType,
        modelId: route.modelId,
        ...(route.endpointHost ? { endpointHost: route.endpointHost } : {}),
        updatedAt: route.updatedAt,
        buckets: route.buckets.map((bucket) => ({
          ...bucket,
          ttfts: [...bucket.ttfts],
        })),
      }));

    const encode = (routes: BaselineRouteRecord[]): string => {
      const payload: PersistedBaselinePayload = {
        v: MODEL_ROUTE_HEALTH_BASELINE_SCHEMA_VERSION,
        savedAt: currentNow,
        windowMs: this.windowMs,
        routes,
      };
      return JSON.stringify(payload);
    };

    let serialized = encode(sortedRoutes);
    if (Buffer.byteLength(serialized, 'utf8') <= MAX_BASELINE_FILE_BYTES) {
      return serialized;
    }

    for (const ttftLimit of [16, 8, 4, 0]) {
      for (const route of sortedRoutes) {
        trimRouteTtftSamples(route.buckets, ttftLimit);
      }
      serialized = encode(sortedRoutes);
      if (Buffer.byteLength(serialized, 'utf8') <= MAX_BASELINE_FILE_BYTES) {
        return serialized;
      }
    }

    const emptyPayload = encode([]);
    let totalBytes = Buffer.byteLength(emptyPayload, 'utf8');
    const kept: BaselineRouteRecord[] = [];
    for (const route of sortedRoutes) {
      const entryBytes =
        Buffer.byteLength(JSON.stringify(route), 'utf8') +
        (kept.length > 0 ? 1 : 0);
      if (totalBytes + entryBytes > MAX_BASELINE_FILE_BYTES) {
        break;
      }
      kept.push(route);
      totalBytes += entryBytes;
    }

    return kept.length === 0 ? emptyPayload : encode(kept);
  }

  private pruneRecord(record: BaselineRouteRecord, currentNow: number): void {
    const cutoffMs = currentNow - this.windowMs;
    const maxBuckets = Math.max(
      1,
      Math.ceil(this.windowMs / BASELINE_HOUR_BUCKET_MS) + 1,
    );
    record.buckets = record.buckets.filter(
      (b) => b.hourStart + BASELINE_HOUR_BUCKET_MS > cutoffMs,
    );
    if (record.buckets.length > maxBuckets) {
      record.buckets.splice(0, record.buckets.length - maxBuckets);
    }
  }

  private evictOldestIfNeeded(): void {
    if (this.routes.size < this.maxRoutes) return;
    let oldestKey: string | undefined;
    let oldestAt = Infinity;
    for (const [key, record] of this.routes.entries()) {
      if (record.updatedAt < oldestAt) {
        oldestAt = record.updatedAt;
        oldestKey = key;
      }
    }
    if (oldestKey !== undefined) {
      this.routes.delete(oldestKey);
    }
  }
}
