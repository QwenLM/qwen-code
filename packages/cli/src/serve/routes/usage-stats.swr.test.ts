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

function mount(deps: RegisterUsageStatsRoutesDeps) {
  const app = express();
  registerUsageStatsRoutes(app, deps);
  return app;
}

describe('usage-stats route SWR duration, trust invalidation, and background cache flush', () => {
  let tmpHome: string;
  let originalQwenHome: string | undefined;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-usage-swr-'));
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
});
