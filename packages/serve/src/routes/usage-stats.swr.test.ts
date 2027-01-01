/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { resolveSessionScanner } from '@qwen-code/qwen-code-core/services/session-scanner.js';
import {
  getTokenUsageFilePath,
  type TokenUsageRecord,
} from '@qwen-code/qwen-code-core/services/tokenUsageService.js';
import { getUsageSummaryCachePath } from '@qwen-code/qwen-code-core/services/usage-summary-cache.js';
import {
  _flushPendingUsageSummaryCacheWritesForTest,
  _resetReplayCacheForTest,
  type UsageSummaryRecord,
} from '@qwen-code/qwen-code-core/services/usageHistoryService.js';
import {
  _resetDashboardCompletedMonthCacheForTest,
  type UsageDashboardSources,
} from '@qwen-code/qwen-code-core/services/usage-dashboard-service.js';
import {
  registerUsageStatsRoutes,
  type RegisterUsageStatsRoutesDeps,
} from './usage-stats.js';

const native = Boolean(resolveSessionScanner());

function makeRec(timestamp: number, totalTokens: number): UsageSummaryRecord {
  return {
    version: 1,
    sessionId: `s-${totalTokens}`,
    timestamp,
    startTime: timestamp - 1000,
    project: '/proj',
    durationMs: 1000,
    totalLatencyMs: 50,
    models: {
      'qwen-max': {
        requests: 1,
        inputTokens: totalTokens,
        outputTokens: 0,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens,
        totalLatencyMs: 50,
      },
    },
    tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
    files: { linesAdded: 0, linesRemoved: 0 },
  };
}

function mount(deps: RegisterUsageStatsRoutesDeps, onRequest?: () => void) {
  const app = express();
  if (onRequest) {
    app.use((_req, _res, next) => {
      onRequest();
      next();
    });
  }
  registerUsageStatsRoutes(app, deps);
  return app;
}

describe('usage-stats route SWR duration, trust invalidation, and background cache flush', () => {
  let tmpHome: string;
  let originalQwenHome: string | undefined;

  beforeEach(() => {
    tmpHome = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-usage-swr-')),
    );
    originalQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = path.join(tmpHome, '.qwen');
    fs.mkdirSync(process.env['QWEN_HOME'], { recursive: true });
  });

  afterEach(async () => {
    await _flushPendingUsageSummaryCacheWritesForTest();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    _resetReplayCacheForTest();
    _resetDashboardCompletedMonthCacheForTest();
    if (originalQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = originalQwenHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('keeps the default SWR snapshot reusable across the fall-back DST day until the local date changes', async () => {
    vi.useFakeTimers();
    try {
      vi.stubEnv('TZ', 'America/New_York');
      const start = new Date('2026-11-01T00:05:00-04:00').getTime();
      vi.setSystemTime(start);
      let loads = 0;
      const app = mount({
        loadSources: async () => {
          loads++;
          return {
            records: [makeRec(Date.now(), loads * 100)],
            ledgerDaily: new Map(),
          };
        },
      });

      const r1 = await request(app).get('/usage/dashboard');
      expect(r1.status).toBe(200);
      expect(r1.body.summary.totalTokens).toBe(100);
      expect(loads).toBe(1);

      // 23:55 EST on the same local date is 24h50m after 00:05 EDT.
      vi.setSystemTime(new Date('2026-11-02T04:55:00Z').getTime());
      const r2 = await request(app).get('/usage/dashboard');
      expect(r2.status).toBe(200);
      expect(r2.body.summary.totalTokens).toBe(100);
      expect(loads).toBe(2);

      // After local midnight the date-keyed rootsKey changes and forces a foreground load.
      vi.setSystemTime(new Date('2026-11-02T05:05:00Z').getTime());
      const r3 = await request(app).get('/usage/dashboard');
      expect(r3.status).toBe(200);
      expect(r3.body.summary.totalTokens).toBe(300);
      expect(loads).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('interprets staleWhileRevalidateMs as a duration after cacheTtlMs and disables SWR when cacheTtlMs is 0', async () => {
    vi.useFakeTimers();
    try {
      const baseTime = new Date('2026-12-14T12:00:00Z').getTime();
      vi.setSystemTime(baseTime);
      let loads = 0;
      let resolvePending: (s: UsageDashboardSources) => void = () => {};
      let notifyLoad3: () => void = () => {};
      const load3Started = new Promise<void>((resolve) => {
        notifyLoad3 = resolve;
      });
      const app = mount({
        cacheTtlMs: 1_000,
        staleWhileRevalidateMs: 1_500,
        loadSources: () => {
          loads++;
          if (loads === 1) {
            return Promise.resolve({
              records: [makeRec(baseTime, 25)],
              ledgerDaily: new Map(),
            });
          }
          if (loads === 3) notifyLoad3();
          return new Promise<UsageDashboardSources>((resolve) => {
            resolvePending = resolve;
          });
        },
      });

      const r1 = await request(app).get('/usage/dashboard');
      expect(r1.body.summary.totalTokens).toBe(25);
      expect(loads).toBe(1);

      // At T+2_000 (past 1_000ms TTL, within 1_000 + 1_500 = 2_500ms SWR window):
      // returns settled snapshot immediately while triggering 1 background refresh.
      vi.setSystemTime(baseTime + 2_000);
      const r2 = await request(app).get('/usage/dashboard');
      expect(r2.status).toBe(200);
      expect(r2.body.summary.totalTokens).toBe(25);
      expect(loads).toBe(2);

      // Resolve background refresh, then advance beyond ttlMs + staleTtlMs (2_500ms):
      // must await foreground load #3 rather than serving stale.
      resolvePending({
        records: [makeRec(baseTime, 40)],
        ledgerDaily: new Map(),
      });
      await Promise.resolve();
      await Promise.resolve();

      vi.setSystemTime(baseTime + 5_000);
      const r3Promise = Promise.resolve(request(app).get('/usage/dashboard'));
      await load3Started;
      expect(loads).toBe(3);
      resolvePending({
        records: [makeRec(baseTime, 88)],
        ledgerDaily: new Map(),
      });
      const r3 = await r3Promise;
      expect(r3.body.summary.totalTokens).toBe(88);

      // Explicit positive staleWhileRevalidateMs must still stay off when cacheTtlMs === 0.
      let zeroTtlLoads = 0;
      const zeroTtlApp = mount({
        cacheTtlMs: 0,
        staleWhileRevalidateMs: 60_000,
        loadSources: async () => {
          zeroTtlLoads++;
          return {
            records: [makeRec(baseTime, zeroTtlLoads * 10)],
            ledgerDaily: new Map(),
          };
        },
      });
      const z1 = await request(zeroTtlApp).get('/usage/dashboard');
      const z2 = await request(zeroTtlApp).get('/usage/dashboard');
      expect(z1.body.summary.totalTokens).toBe(10);
      expect(z2.body.summary.totalTokens).toBe(20);
      expect(zeroTtlLoads).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidates the settled snapshot immediately when getLedgerRuntimeBaseDirs revokes a workspace root', async () => {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const localMonth = `${yyyy}-${mm}`;
    const localDate = `${localMonth}-${dd}`;

    const rootA = path.join(tmpHome, 'ws-a');
    const rootB = path.join(tmpHome, 'ws-b');
    for (const [root, id, tokens] of [
      [rootA, 'row-a', 100],
      [rootB, 'row-b', 400],
    ] as const) {
      await Storage.runWithResolvedRuntimeBaseDir(root, async () => {
        const ledgerFile = getTokenUsageFilePath(localMonth);
        fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
        const row: TokenUsageRecord = {
          schemaVersion: 1,
          id,
          timestamp: now.toISOString(),
          localDate,
          localMonth,
          sessionId: id,
          model: 'qwen-max',
          authType: 'qwen-oauth',
          source: 'main',
          inputTokens: tokens,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: tokens,
          apiDurationMs: 10,
        };
        fs.writeFileSync(ledgerFile, JSON.stringify(row) + '\n');
      });
    }

    let trustedRoots = [rootA, rootB];
    const app = mount({
      cacheTtlMs: 60_000,
      staleWhileRevalidateMs: 10 * 60_000,
      getLedgerRuntimeBaseDirs: () => [...trustedRoots],
    });

    const first = await request(app).get('/usage/dashboard?range=today');
    expect(first.status).toBe(200);
    expect(first.body.summary.totalTokens).toBe(500);

    // Revoke rootB inside the TTL/SWR window — the very next GET must drop rootB immediately.
    trustedRoots = [rootA];
    const afterRevoke = await request(app).get('/usage/dashboard?range=today');
    expect(afterRevoke.status).toBe(200);
    expect(afterRevoke.body.summary.totalTokens).toBe(100);
  });

  it.skipIf(!native)(
    'default loader serves GET /usage/dashboard without awaiting usage-summary disk cache rename',
    async () => {
      vi.stubEnv('QWEN_USAGE_REPLAY_MIN_FILES', '0');
      vi.stubEnv('QWEN_USAGE_REPLAY_MIN_BYTES', '0');
      vi.stubEnv('QWEN_USAGE_DISCOVERY_MIN_DIRS', '0');
      const qwenHome = process.env['QWEN_HOME']!;
      const chatsDir = path.join(
        new Storage('/proj', qwenHome).getProjectDir(),
        'chats',
      );
      fs.mkdirSync(chatsDir, { recursive: true });
      const nowIso = new Date().toISOString();
      fs.writeFileSync(
        path.join(chatsDir, 'route-bg.jsonl'),
        [
          JSON.stringify({
            sessionId: 'route-bg',
            cwd: '/proj',
            timestamp: nowIso,
            type: 'user',
          }),
          JSON.stringify({
            sessionId: 'route-bg',
            cwd: '/proj',
            timestamp: nowIso,
            type: 'system',
            subtype: 'ui_telemetry',
            systemPayload: {
              uiEvent: {
                'event.name': 'qwen-code.api_response',
                'event.timestamp': nowIso,
                execution_id: 'route-bg-1',
                model: 'qwen-max',
                duration_ms: 15,
                input_token_count: 320,
                output_token_count: 30,
                total_token_count: 350,
                cached_content_token_count: 0,
                thoughts_token_count: 0,
              },
            },
          }),
        ].join('\n') + '\n',
      );

      const cachePath = getUsageSummaryCachePath(qwenHome);
      const origRename = fs.promises.rename.bind(fs.promises);
      let releaseRename: () => void = () => {};
      const renameGate = new Promise<void>((resolve) => {
        releaseRename = resolve;
      });
      let renameEntered = false;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === cachePath) {
          renameEntered = true;
          await renameGate;
        }
        return origRename(src, dst);
      });

      // Mount with default loader (no loadSources override) so the production
      // `{ persistCacheInBackground: true }` wiring is directly exercised.
      const app = mount({
        cacheTtlMs: 0,
        getLedgerRuntimeBaseDirs: () => [qwenHome],
      });

      const res = await request(app).get('/usage/dashboard?range=today');
      expect(res.status).toBe(200);
      expect(res.body.summary.totalTokens).toBe(350);
      // Response returned while the summary-cache rename is still gated.
      expect(fs.existsSync(cachePath)).toBe(false);

      releaseRename();
      await _flushPendingUsageSummaryCacheWritesForTest();
      expect(renameEntered).toBe(true);
      expect(fs.existsSync(cachePath)).toBe(true);
    },
  );

  it('non-forcing retry reuses a slow cold load that settled after the first client abandoned, while ?refresh=1 forces a reload', async () => {
    const baseTime = Date.now();
    let loads = 0;
    let resolveCold: (s: UsageDashboardSources) => void = () => {};
    let notifyColdStarted: () => void = () => {};
    const coldStarted = new Promise<void>((resolve) => {
      notifyColdStarted = resolve;
    });

    const app = mount({
      cacheTtlMs: 60_000,
      loadSources: () => {
        loads++;
        if (loads === 1) {
          notifyColdStarted();
          return new Promise<UsageDashboardSources>((resolve) => {
            resolveCold = resolve;
          });
        }
        return Promise.resolve({
          records: [makeRec(baseTime, 999)],
          ledgerDaily: new Map(),
        });
      },
    });

    // Simulate client #1 hitting a client-side timeout and aborting mid-flight.
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('failed to bind ephemeral port');
      }
      const url = `http://127.0.0.1:${addr.port}/usage/dashboard?range=today`;
      const controller = new AbortController();
      const abandoned = fetch(url, { signal: controller.signal }).catch(
        (err: unknown) => err,
      );
      await coldStarted;
      expect(loads).toBe(1);
      controller.abort();
      await abandoned;

      // Server finishes the cold load after client #1 timed out.
      resolveCold({
        records: [makeRec(baseTime, 420)],
        ledgerDaily: new Map(),
      });
      await Promise.resolve();
      await Promise.resolve();

      // Non-forcing Retry (`reload({ refresh: false })`) immediately receives
      // the settled snapshot without starting a second slow load.
      const retryRes = await fetch(url);
      expect(retryRes.status).toBe(200);
      const retryBody = (await retryRes.json()) as {
        summary: { totalTokens: number };
      };
      expect(retryBody.summary.totalTokens).toBe(420);
      expect(loads).toBe(1);

      // Contrast: explicit Refresh (`?refresh=1`) bypasses the settled cache.
      const forcedRes = await fetch(`${url}&refresh=1`);
      expect(forcedRes.status).toBe(200);
      const forcedBody = (await forcedRes.json()) as {
        summary: { totalTokens: number };
      };
      expect(forcedBody.summary.totalTokens).toBe(999);
      expect(loads).toBe(2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('reuses the settled snapshot for a stable roots-bearing mount within the TTL', async () => {
    const rootA = path.join(tmpHome, 'stable-ws');
    fs.mkdirSync(rootA, { recursive: true });
    let loads = 0;
    const app = mount({
      cacheTtlMs: 60_000,
      getLedgerRuntimeBaseDirs: () => [rootA],
      loadSources: async () => {
        loads++;
        return {
          records: [makeRec(Date.now(), 33)],
          ledgerDaily: new Map(),
        };
      },
    });
    const r1 = await request(app).get('/usage/dashboard');
    const r2 = await request(app).get('/usage/dashboard');
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r1.body.summary.totalTokens).toBe(33);
    expect(r2.body.summary.totalTokens).toBe(33);
    expect(loads).toBe(1);
  });

  it('keys in-flight loads by rootsKey so A->B->A coalesces onto the still-pending roots-A load', async () => {
    const rootA = path.join(tmpHome, 'inflight-a');
    const rootB = path.join(tmpHome, 'inflight-b');
    fs.mkdirSync(rootA, { recursive: true });
    fs.mkdirSync(rootB, { recursive: true });
    let roots = [rootA];
    let loads = 0;
    const pending = new Map<number, (s: UsageDashboardSources) => void>();
    let arrivals = 0;
    let waitArrival: (() => void) | null = null;
    const app = mount(
      {
        cacheTtlMs: 60_000,
        getLedgerRuntimeBaseDirs: () => [...roots],
        loadSources: () => {
          loads++;
          return new Promise<UsageDashboardSources>((resolve) => {
            pending.set(loads, resolve);
          });
        },
      },
      () => {
        arrivals++;
        waitArrival?.();
        waitArrival = null;
      },
    );
    const nextArrival = () => {
      const target = arrivals + 1;
      return new Promise<void>((resolve) => {
        if (arrivals >= target) resolve();
        else waitArrival = resolve;
      });
    };

    const a1 = nextArrival();
    const p1 = request(app)
      .get('/usage/dashboard')
      .then((r) => r);
    await a1;
    while (loads < 1) await new Promise<void>((r) => setImmediate(r));

    roots = [rootB];
    const a2 = nextArrival();
    const p2 = request(app)
      .get('/usage/dashboard')
      .then((r) => r);
    await a2;
    while (loads < 2) await new Promise<void>((r) => setImmediate(r));

    roots = [rootA];
    const a3 = nextArrival();
    const p3 = request(app)
      .get('/usage/dashboard')
      .then((r) => r);
    await a3;
    expect(loads).toBe(2);

    pending.get(1)!({
      records: [makeRec(Date.now(), 11)],
      ledgerDaily: new Map(),
    });
    pending.get(2)!({
      records: [makeRec(Date.now(), 22)],
      ledgerDaily: new Map(),
    });
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1.body.summary.totalTokens).toBe(11);
    expect(r2.body.summary.totalTokens).toBe(22);
    expect(r3.body.summary.totalTokens).toBe(11);
  });

  it('keeps a newer roots-B settle when an older roots-A background load resolves late', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const baseTime = new Date('2026-12-14T12:00:00Z').getTime();
      vi.setSystemTime(baseTime);
      const rootA = path.join(tmpHome, 'late-a');
      const rootB = path.join(tmpHome, 'late-b');
      fs.mkdirSync(rootA, { recursive: true });
      fs.mkdirSync(rootB, { recursive: true });
      let roots = [rootA];
      let loads = 0;
      const pending = new Map<number, (s: UsageDashboardSources) => void>();
      const app = mount({
        cacheTtlMs: 1_000,
        staleWhileRevalidateMs: 10_000,
        getLedgerRuntimeBaseDirs: () => [...roots],
        loadSources: () => {
          loads++;
          const idx = loads;
          if (idx === 1) {
            return Promise.resolve({
              records: [makeRec(baseTime, 10)],
              ledgerDaily: new Map(),
            });
          }
          if (idx === 2 || idx === 3) {
            return new Promise<UsageDashboardSources>((resolve) => {
              pending.set(idx, resolve);
            });
          }
          return Promise.resolve({
            records: [makeRec(baseTime, 777)],
            ledgerDaily: new Map(),
          });
        },
      });

      const r1 = await request(app).get('/usage/dashboard');
      expect(r1.body.summary.totalTokens).toBe(10);
      vi.setSystemTime(baseTime + 2_000);
      const r2 = await request(app).get('/usage/dashboard');
      expect(r2.body.summary.totalTokens).toBe(10);
      expect(loads).toBe(2);

      roots = [rootB];
      const p3 = request(app)
        .get('/usage/dashboard')
        .then((r) => r);
      while (!pending.has(3)) await new Promise<void>((r) => setImmediate(r));
      pending.get(3)!({
        records: [makeRec(baseTime, 99)],
        ledgerDaily: new Map(),
      });
      const r3 = await p3;
      expect(r3.body.summary.totalTokens).toBe(99);
      expect(loads).toBe(3);

      // Old background roots-A load settles last; it must not overwrite B.
      pending.get(2)!({
        records: [makeRec(baseTime, 10)],
        ledgerDaily: new Map(),
      });
      await new Promise<void>((r) => setImmediate(r));
      const r4 = await request(app).get('/usage/dashboard');
      expect(r4.body.summary.totalTokens).toBe(99);
      expect(loads).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('serves the settled snapshot during the default 10-minute SWR window after the 60s TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const baseTime = new Date('2026-12-14T12:00:00Z').getTime();
      vi.setSystemTime(baseTime);
      let loads = 0;
      const app = mount({
        loadSources: async () => {
          loads++;
          return {
            records: [makeRec(baseTime, loads === 1 ? 1 : 77)],
            ledgerDaily: new Map(),
          };
        },
      });
      const r1 = await request(app).get('/usage/dashboard');
      expect(r1.body.summary.totalTokens).toBe(1);
      expect(loads).toBe(1);

      vi.setSystemTime(baseTime + 60_000 + 1);
      const r2 = await request(app).get('/usage/dashboard');
      expect(r2.body.summary.totalTokens).toBe(1);
      expect(loads).toBe(2);
      await new Promise<void>((r) => setImmediate(r));
      const r3 = await request(app).get('/usage/dashboard');
      expect(r3.body.summary.totalTokens).toBe(77);
      expect(loads).toBe(2);

      vi.setSystemTime(baseTime + 60_000 + 10 * 60_000 + 2);
      const r4 = await request(app).get('/usage/dashboard');
      expect(r4.body.summary.totalTokens).toBe(77);
      expect(loads).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds the per-snapshot dashboard cache at 32 entries', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const baseTime = new Date('2026-12-14T12:00:00Z').getTime();
      vi.setSystemTime(baseTime);
      let loads = 0;
      const app = mount({
        cacheTtlMs: 60_000,
        loadSources: async () => {
          loads++;
          return {
            records: [makeRec(baseTime, 42)],
            ledgerDaily: new Map(),
          };
        },
      });
      const first = await request(app).get('/usage/dashboard?heatmapDays=1');
      expect(first.body.summary.totalTokens).toBe(42);
      for (let days = 2; days <= 32; days++) {
        vi.setSystemTime(baseTime + days);
        const res = await request(app).get(
          `/usage/dashboard?heatmapDays=${days}`,
        );
        expect(res.status).toBe(200);
      }
      // The 33rd distinct key clears the per-snapshot cache.
      vi.setSystemTime(baseTime + 40);
      const thirtyThird = await request(app).get(
        '/usage/dashboard?heatmapDays=33',
      );
      expect(thirtyThird.status).toBe(200);
      vi.setSystemTime(baseTime + 50);
      const again = await request(app).get('/usage/dashboard?heatmapDays=1');
      expect(again.status).toBe(200);
      expect(again.body.generatedAt).not.toBe(first.body.generatedAt);
      expect(loads).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('serves a settled snapshot immediately during SWR and refreshes once in the background', async () => {
    vi.useFakeTimers();
    try {
      const baseTime = new Date('2026-12-14T12:00:00').getTime();
      vi.setSystemTime(baseTime);
      let loads = 0;
      let resolveRefresh: (r: UsageDashboardSources) => void = () => {};
      const app = mount({
        cacheTtlMs: 1_000,
        staleWhileRevalidateMs: 600_000,
        loadSources: () => {
          loads++;
          if (loads === 1) {
            return Promise.resolve({
              records: [makeRec(baseTime, 10)],
              ledgerDaily: new Map(),
            });
          }
          return new Promise<UsageDashboardSources>((resolve) => {
            resolveRefresh = resolve;
          });
        },
      });

      const r1 = await request(app).get('/usage/dashboard?range=today');
      expect(r1.status).toBe(200);
      expect(r1.body.summary.totalTokens).toBe(10);
      expect(loads).toBe(1);

      // Advance past cacheTtlMs (still inside staleWhileRevalidateMs): returns
      // the settled snapshot immediately while triggering one background load.
      vi.setSystemTime(baseTime + 2_000);
      const r2 = await request(app).get('/usage/dashboard?range=today');
      const r3 = await request(app).get('/usage/dashboard?range=today');
      expect(r2.status).toBe(200);
      expect(r2.body.summary.totalTokens).toBe(10);
      expect(r3.body.summary.totalTokens).toBe(10);
      expect(loads).toBe(2);

      // A new range or date rebuilds the dashboard, not the underlying sources.
      vi.setSystemTime(baseTime + 6 * 60_000);
      const rebuiltAt = new Date().toISOString();
      for (const query of ['range=week', 'date=yesterday']) {
        const rebuilt = await request(app).get(`/usage/dashboard?${query}`);
        expect(rebuilt.body.generatedAt).toBe(rebuiltAt);
        expect(rebuilt.body.serverTime).toBe(rebuiltAt);
        expect(rebuilt.body.dataAsOf).toBe(new Date(baseTime).toISOString());
      }
      expect(r2.body.dataAsOf).toBe(new Date(baseTime).toISOString());
      expect(loads).toBe(2);

      // Once background refresh settles, subsequent reads see the new totals.
      resolveRefresh({
        records: [makeRec(baseTime, 99)],
        ledgerDaily: new Map(),
      });
      await Promise.resolve();
      await Promise.resolve();
      const r4 = await request(app).get('/usage/dashboard?range=today');
      expect(r4.status).toBe(200);
      expect(r4.body.summary.totalTokens).toBe(99);
      expect(r4.body.dataAsOf).toBe(rebuiltAt);
      expect(loads).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves the last settled snapshot when a background SWR refresh fails and honors ?refresh=1', async () => {
    vi.useFakeTimers();
    try {
      const baseTime = new Date('2026-12-14T12:00:00Z').getTime();
      vi.setSystemTime(baseTime);
      let loads = 0;
      let resolveThird: (r: UsageDashboardSources) => void = () => {};
      const app = mount({
        cacheTtlMs: 1_000,
        staleWhileRevalidateMs: 10_000,
        loadSources: async () => {
          loads++;
          if (loads === 1) {
            return {
              records: [makeRec(baseTime, 15)],
              ledgerDaily: new Map(),
            };
          }
          if (loads === 2) {
            throw new Error('transient bg failure');
          }
          if (loads === 3) {
            return await new Promise<UsageDashboardSources>((resolve) => {
              resolveThird = resolve;
            });
          }
          return {
            records: [makeRec(baseTime, 77)],
            ledgerDaily: new Map(),
          };
        },
      });

      const r1 = await request(app).get('/usage/dashboard');
      expect(r1.body.summary.totalTokens).toBe(15);

      // Background failure starts on r2 and settles asynchronously.
      vi.setSystemTime(baseTime + 2_000);
      const r2 = await request(app).get('/usage/dashboard');
      expect(r2.status).toBe(200);
      expect(r2.body.summary.totalTokens).toBe(15);
      await Promise.resolve();
      await Promise.resolve();

      // After the rejection settles, a non-forced GET still receives the
      // preserved settled snapshot immediately (without waiting on load #3).
      const rAfterFail = await request(app).get('/usage/dashboard');
      expect(rAfterFail.status).toBe(200);
      expect(rAfterFail.body.summary.totalTokens).toBe(15);
      expect(loads).toBe(3);

      // Complete load #3, then verify explicit ?refresh=1 awaits a fresh load #4.
      resolveThird({
        records: [makeRec(baseTime, 55)],
        ledgerDaily: new Map(),
      });
      await Promise.resolve();
      await Promise.resolve();

      const r3 = await request(app).get('/usage/dashboard?refresh=1');
      expect(r3.status).toBe(200);
      expect(r3.body.summary.totalTokens).toBe(77);
      expect(loads).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reuses built dashboard per (localDay, range, heatmapDays) and invalidates at local midnight', async () => {
    vi.useFakeTimers();
    try {
      const beforeMidnight = new Date(2026, 11, 14, 23, 59, 50).getTime();
      const afterMidnight = new Date(2026, 11, 15, 0, 0, 10).getTime();
      vi.setSystemTime(beforeMidnight);
      const app = mount({
        cacheTtlMs: 60_000,
        loadSources: async () => ({
          records: [makeRec(beforeMidnight, 50)],
          ledgerDaily: new Map(),
        }),
      });

      const r1 = await request(app).get(
        '/usage/dashboard?range=today&heatmapDays=365',
      );
      vi.setSystemTime(beforeMidnight + 1_000);
      const r2 = await request(app).get(
        '/usage/dashboard?range=today&heatmapDays=365',
      );
      expect(r1.body.generatedAt).toBe(r2.body.generatedAt);
      expect(r1.body.summary.totalTokens).toBe(50);

      // Crossing local midnight invalidates the cached dashboard even inside cacheTtlMs.
      vi.setSystemTime(afterMidnight);
      const r3 = await request(app).get(
        '/usage/dashboard?range=today&heatmapDays=365',
      );
      expect(r3.body.generatedAt).not.toBe(r1.body.generatedAt);
      expect(r3.body.summary.totalTokens).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('serves the settled snapshot without blocking well past 10 minutes on the same local day while honoring ?refresh=1 and workspace trust changes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const baseTime = new Date(2026, 11, 14, 9, 0, 0).getTime();
      vi.setSystemTime(baseTime);
      let loads = 0;
      let roots: readonly string[] = ['/ws-a'];
      let resolveBackground: (value: UsageDashboardSources) => void = () => {};
      const app = mount({
        getLedgerRuntimeBaseDirs: () => roots,
        loadSources: async () => {
          loads++;
          if (loads === 1) {
            return {
              records: [makeRec(baseTime, 100)],
              ledgerDaily: new Map(),
            };
          }
          if (loads === 2) {
            return await new Promise<UsageDashboardSources>((resolve) => {
              resolveBackground = resolve;
            });
          }
          return {
            records: [makeRec(baseTime, 300)],
            ledgerDaily: new Map(),
          };
        },
      });

      const r1 = await request(app).get('/usage/dashboard');
      expect(r1.status).toBe(200);
      expect(r1.body.summary.totalTokens).toBe(100);
      expect(loads).toBe(1);

      // Two hours later on the same local day: still serves the settled
      // snapshot immediately without blocking on load #2.
      vi.setSystemTime(baseTime + 2 * 60 * 60_000);
      const r2 = await request(app).get('/usage/dashboard');
      expect(r2.status).toBe(200);
      expect(r2.body.summary.totalTokens).toBe(100);
      expect(loads).toBe(2);

      // Finish background refresh #2; next request observes updated totals.
      resolveBackground({
        records: [makeRec(baseTime, 200)],
        ledgerDaily: new Map(),
      });
      await new Promise<void>((r) => setImmediate(r));
      const r3 = await request(app).get('/usage/dashboard');
      expect(r3.status).toBe(200);
      expect(r3.body.summary.totalTokens).toBe(200);

      // Explicit ?refresh=1 still awaits a fresh foreground load.
      const rRefresh = await request(app).get('/usage/dashboard?refresh=1');
      expect(rRefresh.status).toBe(200);
      expect(rRefresh.body.summary.totalTokens).toBe(300);
      expect(loads).toBe(3);

      // Revoking workspace trust invalidates immediately without serving stale.
      roots = ['/ws-a', '/ws-b'];
      const rTrust = await request(app).get('/usage/dashboard');
      expect(rTrust.status).toBe(200);
      expect(rTrust.body.summary.totalTokens).toBe(300);
      expect(loads).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
