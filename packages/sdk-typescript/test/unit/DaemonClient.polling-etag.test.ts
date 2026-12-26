/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  type DaemonSessionStatsStatus,
  type DaemonSessionTasksStatus,
  type DaemonSessionWorkflowTasksStatus,
  type DaemonStatusHealthReport,
} from '../../src/daemon/index.js';
import {
  isSeedableDaemonCapabilities,
  parseAttachmentChunkCapability,
} from '../../src/daemon/capabilities-cache.js';
import { daemonStatusQuerySuffix } from '../../src/daemon/query-suffixes.js';

describe('daemonStatusQuerySuffix lightweight options', () => {
  it('encodes detail=health and metricsSince cleanly while omitting invalid or ignored options', () => {
    expect(daemonStatusQuerySuffix('health')).toBe('?detail=health');
    expect(
      daemonStatusQuerySuffix('health', {
        includeMetrics: false,
        metricsSince: 1_700_000_000_000,
      }),
    ).toBe('?detail=health');
    expect(
      daemonStatusQuerySuffix('summary', { metricsSince: 1_700_000_000_000 }),
    ).toBe('?metricsSince=1700000000000');
    expect(daemonStatusQuerySuffix('full', { metricsSince: 0 })).toBe(
      '?detail=full&metricsSince=0',
    );
    expect(
      daemonStatusQuerySuffix('summary', {
        includeMetrics: false,
        metricsSince: 1_700_000_000_000,
      }),
    ).toBe('?metrics=0');
    expect(daemonStatusQuerySuffix('summary', { metricsSince: -1 })).toBe('');
    expect(daemonStatusQuerySuffix('summary', { metricsSince: 1.5 })).toBe('');
    expect(
      daemonStatusQuerySuffix('summary', { metricsSince: Number.NaN }),
    ).toBe('');
  });
});

describe('DaemonClient daemonStatus health/metricsSince & conditionalGet for tasks/stats', () => {
  it('requests GET /daemon/status?detail=health and ?metricsSince=<ts>', async () => {
    const urls: string[] = [];
    const healthReport: DaemonStatusHealthReport = {
      v: 1,
      detail: 'health',
      generatedAt: '2026-12-14T00:00:00.000Z',
      status: 'ok',
      issues: [],
      daemon: { pid: 123, uptimeMs: 1000, qwenCodeVersion: '0.30.0' },
      runtime: {
        activity: {
          activePrompts: 0,
          pendingPrompts: 0,
          queuedPrompts: 0,
          lastActivityAt: null,
          idleSinceMs: null,
        },
      },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify(healthReport), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      fetch: fetchMock as typeof fetch,
    });
    const res = await client.daemonStatus('health');
    expect(res.detail).toBe('health');
    await client.daemonStatus('summary', { metricsSince: 1_700_000_005_000 });

    expect(urls).toEqual([
      'http://127.0.0.1:4170/daemon/status?detail=health',
      'http://127.0.0.1:4170/daemon/status?metricsSince=1700000005000',
    ]);
  });

  it('uses conditionalGet (If-None-Match / 304) for sessionStats, sessionTasks, and sessionWorkflowTasks without cross-query collisions', async () => {
    const statsV1: DaemonSessionStatsStatus = {
      v: 1,
      sessionId: 's1',
      workspaceCwd: '/w',
      sessionStartTimeMs: 1_700_000_000_000,
      durationMs: 1_000,
      promptCount: 1,
      models: {},
      sources: [],
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        byName: {},
      },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
      skills: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
    };
    const statsV2: DaemonSessionStatsStatus = {
      ...statsV1,
      durationMs: 9_000,
      promptCount: 2,
    };
    const tasksBasic: DaemonSessionTasksStatus = {
      v: 1,
      sessionId: 's1',
      now: 1_700_000_001_000,
      tasks: [],
    };
    const tasksWorkflow: DaemonSessionWorkflowTasksStatus = {
      v: 1,
      sessionId: 's1',
      now: 1_700_000_002_000,
      tasks: [],
    };

    let statsVersion = 1;
    const seenIfNoneMatch: Array<{ url: string; inm: string | null }> = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        const inm = headers.get('if-none-match');
        seenIfNoneMatch.push({ url, inm });

        if (url.endsWith('/session/s1/stats')) {
          const etag = statsVersion === 1 ? 'W/"ss-v1"' : 'W/"ss-v2"';
          if (inm === etag) {
            return new Response(null, { status: 304, headers: { etag } });
          }
          return new Response(
            JSON.stringify(statsVersion === 1 ? statsV1 : statsV2),
            {
              status: 200,
              headers: { 'content-type': 'application/json', etag },
            },
          );
        }

        if (url.endsWith('/session/s1/tasks?includeWorkflows=true')) {
          const etag = 'W/"st-wf"';
          if (inm === etag) {
            return new Response(null, { status: 304, headers: { etag } });
          }
          return new Response(JSON.stringify(tasksWorkflow), {
            status: 200,
            headers: { 'content-type': 'application/json', etag },
          });
        }

        const etag = 'W/"st-basic"';
        if (inm === etag) {
          return new Response(null, { status: 304, headers: { etag } });
        }
        return new Response(JSON.stringify(tasksBasic), {
          status: 200,
          headers: { 'content-type': 'application/json', etag },
        });
      },
    );

    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      fetch: fetchMock as typeof fetch,
    });

    // sessionStats: 200 -> 304 (returns cached) -> 200 (updated)
    expect(await client.sessionStats('s1')).toEqual(statsV1);
    expect(await client.sessionStats('s1')).toEqual(statsV1);
    statsVersion = 2;
    expect(await client.sessionStats('s1')).toEqual(statsV2);

    // sessionTasks and sessionWorkflowTasks cache independently by URL.
    expect(await client.sessionTasks('s1')).toEqual(tasksBasic);
    expect(await client.sessionWorkflowTasks('s1')).toEqual(tasksWorkflow);
    expect(await client.sessionTasks('s1')).toEqual(tasksBasic);
    expect(await client.sessionWorkflowTasks('s1')).toEqual(tasksWorkflow);

    expect(seenIfNoneMatch).toEqual([
      { url: 'http://127.0.0.1:4170/session/s1/stats', inm: null },
      { url: 'http://127.0.0.1:4170/session/s1/stats', inm: 'W/"ss-v1"' },
      { url: 'http://127.0.0.1:4170/session/s1/stats', inm: 'W/"ss-v1"' },
      { url: 'http://127.0.0.1:4170/session/s1/tasks', inm: null },
      {
        url: 'http://127.0.0.1:4170/session/s1/tasks?includeWorkflows=true',
        inm: null,
      },
      { url: 'http://127.0.0.1:4170/session/s1/tasks', inm: 'W/"st-basic"' },
      {
        url: 'http://127.0.0.1:4170/session/s1/tasks?includeWorkflows=true',
        inm: 'W/"st-wf"',
      },
    ]);
  });

  it('normalizes standby-only boolean-map /capabilities features to string[] without mutating cached ETag payloads', async () => {
    const raw = {
      v: 1 as const,
      mode: 'http-bridge' as const,
      features: {
        session_events: true,
        session_attachment_chunk_upload: true,
        standbyBind: true,
        bootstrapAndPromptV1: false,
      },
      modelServices: [],
      workspaceCwd: '/ws',
    };
    const h = { 'content-type': 'application/json', etag: 'W/"sb-1"' };
    const f = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) =>
      new Headers(init?.headers).get('if-none-match') === h.etag
        ? new Response(null, { status: 304, headers: { etag: h.etag } })
        : new Response(JSON.stringify(raw), { status: 200, headers: h }),
    );
    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      fetch: f as typeof fetch,
    });
    const want = [
      'session_events',
      'session_attachment_chunk_upload',
      'standbyBind',
    ];
    expect((await client.capabilities()).features).toEqual(want);
    expect((await client.capabilities()).features).toEqual(want);
    expect((await client.sessionHistoryCapabilities()).features).toEqual(want);
    await expect(
      client.requireCapability('standbyBind'),
    ).resolves.toBeUndefined();
    const badCap = client.requireCapability('bootstrapAndPromptV1');
    await expect(badCap).rejects.toThrow('bootstrapAndPromptV1');
    expect(isSeedableDaemonCapabilities(raw)).toBe(true);
    expect(parseAttachmentChunkCapability(raw).chunked).toBe(true);
    const badRaw = { v: 1, features: { bad: 'yes' } };
    expect(isSeedableDaemonCapabilities(badRaw)).toBe(false);
  });
});
