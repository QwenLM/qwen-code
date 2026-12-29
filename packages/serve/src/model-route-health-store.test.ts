/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resolveModelRouteKey,
  type ModelRouteHealthEvent,
} from '@qwen-code/qwen-code-core/telemetry/model-route-health.js';
import {
  DEFAULT_MODEL_HEALTH_BASELINE_WINDOW_MS,
  MAX_BASELINE_FILE_BYTES,
  ModelRouteHealthBaselineStore,
  computePercentileNearestRank,
  defaultModelRouteHealthBaselinePath,
  trimRouteTtftSamples,
  type PersistedBaselineHourBucket,
} from './model-route-health-store.js';

function makeEvent(
  overrides: Partial<ModelRouteHealthEvent> & {
    kind: 'success' | 'error';
    routeKey: string;
    timestamp: number;
  },
): ModelRouteHealthEvent {
  return {
    authType: 'openai',
    modelId: 'deepseek-v4.1-flash',
    durationMs: 1000,
    ...overrides,
  };
}

describe('ModelRouteHealthBaselineStore', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'model-health-store-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('computes nearest-rank TTFT P95 across samples', () => {
    expect(computePercentileNearestRank([], 0.95)).toBeUndefined();
    expect(computePercentileNearestRank([420], 0.95)).toBe(420);
    // 20 values: 100, 200, ..., 2000 -> ceil(0.95 * 20) - 1 = 18 -> 1900.
    const samples = Array.from({ length: 20 }, (_, i) => (i + 1) * 100);
    expect(computePercentileNearestRank(samples, 0.95)).toBe(1900);
  });

  it('persists 24h hourly buckets atomically with 0o600 permissions, reloads across restarts, and never writes secrets', async () => {
    const dir = await makeTempDir();
    const filePath = defaultModelRouteHealthBaselinePath(dir);
    let now = 1_700_000_000_000;
    const routeKey = resolveModelRouteKey(
      'openai',
      'deepseek-v4.1-flash',
      'https://secret-user:sk-super-secret@api.provider.example/v1/chat?token=leak',
    );

    const storeA = new ModelRouteHealthBaselineStore({
      filePath,
      now: () => now,
      debounceMs: 60_000,
    });

    try {
      for (let i = 0; i < 20; i += 1) {
        storeA.recordEvent(
          makeEvent({
            kind: 'success',
            routeKey,
            endpointHost: 'api.provider.example',
            sessionId: `secret-session-${i}`,
            timestamp: now + i * 1000,
            durationMs: 1000,
            ttftMs: (i + 1) * 100,
            generationMs: 600,
            outputTokens: 60,
            promptTokens: 1000,
            cachedTokens: 800,
            ...(i === 0 ? { isRetry: true } : {}),
          }),
          now + i * 1000,
        );
      }
      storeA.recordEvent(
        makeEvent({
          kind: 'error',
          routeKey,
          endpointHost: 'api.provider.example',
          sessionId: 'secret-session-err',
          timestamp: now + 25_000,
          durationMs: 200,
          statusCode: 429,
          errorType: 'RateLimitError: sensitive body should never persist',
          isRetry: true,
        }),
        now + 25_000,
      );

      await storeA.flush();
    } finally {
      storeA.dispose();
    }

    const rawText = await fs.readFile(filePath, 'utf8');
    expect(rawText).not.toContain('sk-super-secret');
    expect(rawText).not.toContain('secret-user');
    expect(rawText).not.toContain('token=leak');
    expect(rawText).not.toContain('secret-session-');
    expect(rawText).not.toContain('sensitive body');

    if (process.platform !== 'win32') {
      const stat = await fs.stat(filePath);
      expect(stat.mode & 0o777).toBe(0o600);
    }

    // Advance 30 minutes (past 15m live window, well inside 24h baseline) and reload.
    now += 30 * 60 * 1000;
    const storeB = new ModelRouteHealthBaselineStore({
      filePath,
      now: () => now,
    });
    try {
      const baseline = storeB.summarizeRoute(routeKey, now);
      expect(baseline).toBeDefined();
      expect(baseline).toMatchObject({
        windowMs: DEFAULT_MODEL_HEALTH_BASELINE_WINDOW_MS,
        requests: 21,
        sampleCount: 20,
        ttftP50Ms: 1050,
        ttftP95Ms: 1900,
        cacheReadRate: 0.8,
        errorRate: 0.048,
        retryRate: 0.095,
      });
      expect(baseline?.outputTokensPerSec).toBeGreaterThan(0);
      expect(baseline?.generationTokensPerSec).toBe(100);
    } finally {
      storeB.dispose();
    }
  });

  it('ignores missing, corrupted, wrong-version, oversized, and symlink baseline files safely', async () => {
    const dir = await makeTempDir();
    const now = 1_700_000_000_000;

    // Missing file
    const missingStore = new ModelRouteHealthBaselineStore({
      filePath: path.join(dir, 'does-not-exist.json'),
      now: () => now,
    });
    expect([...missingStore.keys()]).toEqual([]);
    missingStore.dispose();

    // Corrupted JSON
    const corruptPath = path.join(dir, 'corrupt.json');
    await fs.writeFile(corruptPath, '{not valid json', 'utf8');
    const corruptStore = new ModelRouteHealthBaselineStore({
      filePath: corruptPath,
      now: () => now,
    });
    expect([...corruptStore.keys()]).toEqual([]);
    corruptStore.dispose();

    const validPersistedRoute = {
      routeKey: 'openai/victim-route',
      authType: 'openai',
      modelId: 'victim-route',
      endpointHost: 'victim.example.com',
      updatedAt: now - 1_000,
      buckets: [
        {
          hourStart: Math.floor(now / 3_600_000) * 3_600_000,
          requests: 4,
          errors: 0,
          retries: 0,
          effectiveTokens: 400,
          effectiveDurationMs: 4_000,
          genTokens: 400,
          genDurationMs: 3_000,
          promptTokens: 1_000,
          cachedTokens: 600,
          cacheObserved: true,
          sampleCount: 4,
          ttfts: [250, 300, 350, 400],
        },
      ],
    };

    // Wrong schema version carrying a valid route payload must still be rejected
    const wrongVersionPath = path.join(dir, 'wrong-version.json');
    await fs.writeFile(
      wrongVersionPath,
      JSON.stringify({
        v: 99,
        savedAt: now,
        windowMs: DEFAULT_MODEL_HEALTH_BASELINE_WINDOW_MS,
        routes: [validPersistedRoute],
      }),
      'utf8',
    );
    const wrongVersionStore = new ModelRouteHealthBaselineStore({
      filePath: wrongVersionPath,
      now: () => now,
    });
    expect([...wrongVersionStore.keys()]).toEqual([]);
    wrongVersionStore.dispose();

    // Oversized file (> 256 KiB)
    const oversizedPath = path.join(dir, 'oversized.json');
    await fs.writeFile(
      oversizedPath,
      ' '.repeat(MAX_BASELINE_FILE_BYTES + 1024),
      'utf8',
    );
    const oversizedStore = new ModelRouteHealthBaselineStore({
      filePath: oversizedPath,
      now: () => now,
    });
    expect([...oversizedStore.keys()]).toEqual([]);
    oversizedStore.dispose();

    // Symlink targeting a valid persisted baseline JSON must not be followed on read or write
    if (process.platform !== 'win32') {
      const victimPath = path.join(dir, 'victim-baseline.json');
      const victimContent = JSON.stringify({
        v: 1,
        savedAt: now,
        windowMs: DEFAULT_MODEL_HEALTH_BASELINE_WINDOW_MS,
        routes: [validPersistedRoute],
      });
      await fs.writeFile(victimPath, victimContent, 'utf8');
      const linkPath = path.join(dir, 'baseline-link.json');
      await fs.symlink(victimPath, linkPath);

      const linkStore = new ModelRouteHealthBaselineStore({
        filePath: linkPath,
        now: () => now,
        debounceMs: 60_000,
      });
      expect([...linkStore.keys()]).toEqual([]);
      linkStore.recordEvent(
        makeEvent({
          kind: 'success',
          routeKey: 'openai/m',
          timestamp: now,
          outputTokens: 50,
        }),
        now,
      );
      await linkStore.flush();
      linkStore.dispose();

      expect(await fs.readFile(victimPath, 'utf8')).toBe(victimContent);
      const linkStat = await fs.lstat(linkPath);
      expect(linkStat.isSymbolicLink()).toBe(false);
    }
  });

  it('sanitizes persisted v1 baseline records and buckets on load', async () => {
    const dir = await makeTempDir();
    const now = 1_700_000_000_000;
    const hourStart = Math.floor(now / 3_600_000) * 3_600_000;
    const filePath = path.join(dir, 'sanitize.json');
    const bucket = (overrides: Record<string, unknown>) => ({
      hourStart,
      requests: 1,
      errors: 0,
      retries: 0,
      effectiveTokens: 0,
      effectiveDurationMs: 0,
      genTokens: 0,
      genDurationMs: 0,
      promptTokens: 0,
      cachedTokens: 0,
      sampleCount: 1,
      ttfts: [],
      ...overrides,
    });
    const route = (overrides: Record<string, unknown>) => ({
      routeKey: 'openai/sanitized',
      authType: 'openai',
      modelId: 'sanitized',
      updatedAt: now - 1_000,
      buckets: [bucket({ requests: 1 })],
      ...overrides,
    });
    await fs.writeFile(
      filePath,
      JSON.stringify({
        v: 1,
        savedAt: now,
        windowMs: DEFAULT_MODEL_HEALTH_BASELINE_WINDOW_MS,
        routes: [
          route({
            buckets: [
              bucket({
                requests: 5,
                errors: 9,
                retries: 7,
                promptTokens: 100,
                cachedTokens: 150,
                cacheObserved: true,
                sampleCount: 12,
                ttfts: [
                  ...Array.from({ length: 50 }, (_, i) => i + 1),
                  1_000_000_000,
                  -5,
                  'bad',
                ],
              }),
              bucket({
                requests: 3,
                errors: 2,
                retries: 4,
                promptTokens: 50,
                cachedTokens: 40,
                sampleCount: 9,
                ttfts: Array.from({ length: 25 }, (_, i) => i + 101),
              }),
              bucket({ hourStart: hourStart - 25 * 3_600_000, requests: 10 }),
              bucket({ hourStart: hourStart + 25 * 3_600_000, requests: 10 }),
              bucket({ hourStart: hourStart + 1_000, requests: 10 }),
            ],
          }),
          route({
            routeKey: 'openai/overlong-endpoint',
            endpointHost: 'h'.repeat(257),
            updatedAt: now - 2_000,
          }),
          route({
            routeKey: 'openai/overlong-model',
            modelId: 'm'.repeat(257),
          }),
          route({
            routeKey: 'openai/old-updated',
            updatedAt: now - 25 * 3_600_000,
          }),
          route({
            routeKey: 'openai/future-updated',
            updatedAt: now + 25 * 3_600_000,
          }),
          route({
            routeKey: 'openai/fractional-updated',
            updatedAt: now - 0.5,
          }),
        ],
      }),
      'utf8',
    );

    const store = new ModelRouteHealthBaselineStore({
      filePath,
      now: () => now,
    });
    try {
      expect([...store.keys()]).toEqual([
        'openai/sanitized',
        'openai/overlong-endpoint',
      ]);
      const sanitized = store.getRouteRecord('openai/sanitized')!;
      expect(sanitized.buckets).toHaveLength(1);
      expect(sanitized.buckets[0]).toMatchObject({
        hourStart,
        requests: 8,
        errors: 7,
        retries: 8,
        promptTokens: 150,
        cachedTokens: 140,
        cacheObserved: true,
        sampleCount: 8,
      });
      expect(sanitized.buckets[0]?.ttfts).toHaveLength(60);
      expect(sanitized.buckets[0]?.ttfts[0]).toBe(16);
      expect(sanitized.buckets[0]?.ttfts.at(-1)).toBe(125);
      expect(
        sanitized.buckets[0]?.ttfts.every((value) => value <= 86_400_000),
      ).toBe(true);
      expect(store.summarizeRoute('openai/sanitized', now)).toMatchObject({
        requests: 8,
        errorRate: 0.875,
        retryRate: 1,
        cacheReadRate: 0.933,
        sampleCount: 8,
      });
      const overlongEndpoint = store.getRouteRecord(
        'openai/overlong-endpoint',
      )!;
      expect(overlongEndpoint.endpointHost).toBeUndefined();
    } finally {
      store.dispose();
    }
  });

  it('retains dirty state after a failed save and persists on the next flush', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'blocked.json');
    const now = 1_700_000_000_000;
    await fs.mkdir(filePath);
    const store = new ModelRouteHealthBaselineStore({
      filePath,
      now: () => now,
      debounceMs: 60_000,
    });
    try {
      store.recordEvent(
        makeEvent({
          kind: 'success',
          routeKey: 'openai/retry-save',
          modelId: 'retry-save',
          timestamp: now,
          outputTokens: 40,
        }),
        now,
      );
      await store.flush();
      expect((await fs.stat(filePath)).isDirectory()).toBe(true);

      await fs.rm(filePath, { recursive: true, force: true });
      await store.flush();

      const reloaded = new ModelRouteHealthBaselineStore({
        filePath,
        now: () => now,
      });
      try {
        expect(
          reloaded.summarizeRoute('openai/retry-save', now)?.requests,
        ).toBe(1);
      } finally {
        reloaded.dispose();
      }
    } finally {
      store.dispose();
    }
  });

  it('normalizes fractional event timestamps so persisted updatedAt reloads intact', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'fractional.json');
    const now = 1_700_000_000_000;
    const routeKey = 'openai/fractional';
    const store = new ModelRouteHealthBaselineStore({
      filePath,
      now: () => now,
      debounceMs: 60_000,
    });
    try {
      store.recordEvent(
        makeEvent({
          kind: 'success',
          routeKey,
          modelId: 'fractional',
          timestamp: now - 4_999.4,
          outputTokens: 40,
        }),
        now - 4_999.4,
      );
      expect(store.summarizeRoute(routeKey, now)?.updatedAt).toBe(now - 4_999);
      await store.flush();

      const reloaded = new ModelRouteHealthBaselineStore({
        filePath,
        now: () => now,
      });
      try {
        expect(reloaded.summarizeRoute(routeKey, now)).toMatchObject({
          updatedAt: now - 4_999,
          requests: 1,
        });
      } finally {
        reloaded.dispose();
      }
    } finally {
      store.dispose();
    }
  });

  it('deterministically distributes TTFT samples across buckets at intermediate downsampling limits', () => {
    const makeBuckets = (): PersistedBaselineHourBucket[] => [
      {
        hourStart: 0,
        requests: 30,
        errors: 0,
        retries: 0,
        effectiveTokens: 0,
        effectiveDurationMs: 0,
        genTokens: 0,
        genDurationMs: 0,
        promptTokens: 0,
        cachedTokens: 0,
        sampleCount: 0,
        ttfts: Array.from({ length: 30 }, (_, i) => i + 1),
      },
      {
        hourStart: 3_600_000,
        requests: 30,
        errors: 0,
        retries: 0,
        effectiveTokens: 0,
        effectiveDurationMs: 0,
        genTokens: 0,
        genDurationMs: 0,
        promptTokens: 0,
        cachedTokens: 0,
        sampleCount: 0,
        ttfts: Array.from({ length: 30 }, (_, i) => i + 101),
      },
    ];

    const buckets16 = makeBuckets();
    trimRouteTtftSamples(buckets16, 16);
    expect(buckets16.map((bucket) => bucket.ttfts)).toEqual([
      [15, 17, 19, 21, 24, 26, 28, 30],
      [115, 117, 119, 121, 124, 126, 128, 130],
    ]);

    const buckets8 = makeBuckets();
    trimRouteTtftSamples(buckets8, 8);
    expect(buckets8.map((bucket) => bucket.ttfts)).toEqual([
      [23, 25, 28, 30],
      [123, 125, 128, 130],
    ]);

    const buckets4 = makeBuckets();
    trimRouteTtftSamples(buckets4, 4);
    expect(buckets4.map((bucket) => bucket.ttfts)).toEqual([
      [27, 30],
      [127, 130],
    ]);

    const buckets0 = makeBuckets();
    trimRouteTtftSamples(buckets0, 0);
    expect(buckets0.map((bucket) => bucket.ttfts)).toEqual([[], []]);
  });

  it('enforces the 256 KiB persisted file size cap even at 256 routes with 24 hourly buckets each', () => {
    const now = 1_700_000_000_000;
    const store = new ModelRouteHealthBaselineStore({
      now: () => now,
      maxRoutes: 256,
    });

    for (let r = 0; r < 256; r += 1) {
      const routeKey = `openai/model-${r}-${'a'.repeat(40)}#hash${r}`;
      for (let h = 0; h < 24; h += 1) {
        const ts = now - (23 - h) * 60 * 60 * 1000;
        for (let s = 0; s < 3; s += 1) {
          store.recordEvent(
            makeEvent({
              kind: 'success',
              routeKey,
              modelId: `model-${r}`,
              endpointHost: `host-${r}.provider.example.com`,
              timestamp: ts + s * 1000 + r * 100,
              durationMs: 1200,
              ttftMs: 200 + s * 50,
              generationMs: 900,
              outputTokens: 80,
              promptTokens: 500,
              cachedTokens: 300,
            }),
            ts + s * 1000 + r * 100,
          );
        }
      }
    }

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    let serialized: string;
    try {
      serialized = store.serializeBounded(now);
      // Bounded TTFT downsampling (<= 5 full encodes) + 1 empty envelope +
      // linear per-route sizing (at most kept + 1 routes) + 1 final encode —
      // never quadratic per-pop full re-serialization.
      const totalJsonStringifyBytes = stringifySpy.mock.results.reduce(
        (sum, r) => sum + (typeof r.value === 'string' ? r.value.length : 0),
        0,
      );
      expect(totalJsonStringifyBytes).toBeLessThan(8 * 1024 * 1024);
    } finally {
      stringifySpy.mockRestore();
    }
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(
      MAX_BASELINE_FILE_BYTES,
    );
    const parsed = JSON.parse(serialized) as {
      v: number;
      routes: Array<{ routeKey: string; updatedAt: number }>;
    };
    expect(parsed.v).toBe(1);
    expect(parsed.routes.length).toBeGreaterThan(0);
    const keptUpdatedAt = parsed.routes.map((route) => route.updatedAt);
    expect(keptUpdatedAt).toEqual([...keptUpdatedAt].sort((a, b) => b - a));
    expect(
      parsed.routes.map((route) =>
        Number(/hash(\d+)$/.exec(route.routeKey)?.[1]),
      ),
    ).toEqual(
      Array.from({ length: parsed.routes.length }, (_, index) => 255 - index),
    );
    store.dispose();
  });

  it('clears single-bucket TTFT arrays on the 0-sample pass before evicting route summaries', () => {
    const now = 1_700_000_000_000;
    const store = new ModelRouteHealthBaselineStore({
      now: () => now,
      maxRoutes: 256,
    });
    try {
      const routeCount = 182;
      for (let r = 0; r < routeCount; r += 1) {
        const suffix = String(r).padStart(3, '0');
        const routeKey = `openai/${'k'.repeat(501)}-${suffix}`;
        const modelId = `${'m'.repeat(252)}-${suffix}`;
        const endpointHost = `${'h'.repeat(246)}-${suffix}.test`;
        for (let s = 0; s < 60; s += 1) {
          store.recordEvent(
            makeEvent({
              kind: 'success',
              routeKey,
              authType: 'a'.repeat(64),
              modelId,
              endpointHost,
              timestamp: now - 10_000 + s * 10,
              durationMs: 1_000,
              ttftMs: 12_000 + s * 5,
              generationMs: 800,
              outputTokens: 80,
              promptTokens: 500,
              cachedTokens: 300,
            }),
            now - 10_000 + s * 10,
          );
        }
      }

      const serialized = store.serializeBounded(now);
      expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(
        MAX_BASELINE_FILE_BYTES,
      );
      const parsed = JSON.parse(serialized) as {
        routes: Array<{ buckets: Array<{ ttfts: number[] }> }>;
      };
      expect(parsed.routes).toHaveLength(routeCount);
      const maxTtfts = Math.max(
        0,
        ...parsed.routes.flatMap((route) =>
          route.buckets.map((bucket) => bucket.ttfts.length),
        ),
      );
      expect(maxTtfts).toBe(0);
    } finally {
      store.dispose();
    }
  });

  it('persists automatically via debounced timer without explicit flush', async () => {
    const dir = await makeTempDir();
    const filePath = defaultModelRouteHealthBaselinePath(dir);
    const now = 1_700_000_000_000;
    const store = new ModelRouteHealthBaselineStore({
      filePath,
      now: () => now,
      debounceMs: 25,
    });
    try {
      store.recordEvent(
        makeEvent({
          kind: 'success',
          routeKey: 'openai/debounced',
          modelId: 'debounced',
          timestamp: now,
          outputTokens: 40,
        }),
        now,
      );
      await new Promise((resolve) => setTimeout(resolve, 80));
      await store.flush();
      const reloaded = new ModelRouteHealthBaselineStore({
        filePath,
        now: () => now,
      });
      expect(reloaded.summarizeRoute('openai/debounced', now)?.requests).toBe(
        1,
      );
      reloaded.dispose();
    } finally {
      store.dispose();
    }
  });

  it('persists subsequent batches after an earlier completed save (both explicit flush and debounced timer)', async () => {
    const dir = await makeTempDir();
    const filePath = defaultModelRouteHealthBaselinePath(dir);
    let now = 1_700_000_000_000;
    const store = new ModelRouteHealthBaselineStore({
      filePath,
      now: () => now,
      debounceMs: 20,
    });
    try {
      // Round 1 via explicit flush
      store.recordEvent(
        makeEvent({
          kind: 'success',
          routeKey: 'openai/multi-save',
          modelId: 'multi-save',
          timestamp: now,
          outputTokens: 60,
        }),
        now,
      );
      await store.flush();

      const afterFirst = new ModelRouteHealthBaselineStore({
        filePath,
        now: () => now,
      });
      expect(
        afterFirst.summarizeRoute('openai/multi-save', now)?.requests,
      ).toBe(1);
      afterFirst.dispose();

      // Round 2 via explicit flush after Round 1 settled
      now += 1_000;
      store.recordEvent(
        makeEvent({
          kind: 'success',
          routeKey: 'openai/multi-save',
          modelId: 'multi-save',
          timestamp: now,
          outputTokens: 60,
        }),
        now,
      );
      await store.flush();

      const afterSecond = new ModelRouteHealthBaselineStore({
        filePath,
        now: () => now,
      });
      expect(
        afterSecond.summarizeRoute('openai/multi-save', now)?.requests,
      ).toBe(2);
      afterSecond.dispose();

      // Round 3 via debounced timer without explicit flush
      now += 1_000;
      store.recordEvent(
        makeEvent({
          kind: 'success',
          routeKey: 'openai/multi-save',
          modelId: 'multi-save',
          timestamp: now,
          outputTokens: 60,
        }),
        now,
      );
      await new Promise((resolve) => setTimeout(resolve, 80));

      const afterThird = new ModelRouteHealthBaselineStore({
        filePath,
        now: () => now,
      });
      expect(
        afterThird.summarizeRoute('openai/multi-save', now)?.requests,
      ).toBe(3);
      afterThird.dispose();
    } finally {
      store.dispose();
    }
  });

  it('ignores far-future timestamps and out-of-bounds TTFT without evicting valid 24h buckets', () => {
    const now = 1_700_000_000_000;
    const store = new ModelRouteHealthBaselineStore({ now: () => now });
    try {
      const routeKey = 'openai/skew-guard';
      store.recordEvent(
        makeEvent({
          kind: 'success',
          routeKey,
          modelId: 'skew-guard',
          timestamp: now - 60_000,
          ttftMs: 420,
          generationMs: 580,
          outputTokens: 80,
          promptTokens: 1000,
          cachedTokens: 800,
        }),
        now - 60_000,
      );

      // A skewed event 48h in the future must be rejected rather than advancing
      // pruning cutoff and wiping valid 24h buckets.
      store.recordEvent(
        makeEvent({
          kind: 'success',
          routeKey,
          modelId: 'skew-guard',
          timestamp: now + 48 * 3600_000,
          ttftMs: 500,
          generationMs: 500,
          outputTokens: 50,
        }),
        now + 48 * 3600_000,
      );

      // A request without cachedTokens and with an absurd TTFT (>24h) must not
      // dilute cacheReadRate or corrupt ttftP95Ms.
      store.recordEvent(
        makeEvent({
          kind: 'success',
          routeKey,
          modelId: 'skew-guard',
          timestamp: now,
          ttftMs: 100_000_000,
          generationMs: 500,
          outputTokens: 50,
          promptTokens: 9000,
        }),
        now,
      );

      const summary = store.summarizeRoute(routeKey, now);
      expect(summary).toMatchObject({
        requests: 2,
        ttftP50Ms: 420,
        ttftP95Ms: 420,
        cacheReadRate: 0.8,
      });
    } finally {
      store.dispose();
    }
  });
});
