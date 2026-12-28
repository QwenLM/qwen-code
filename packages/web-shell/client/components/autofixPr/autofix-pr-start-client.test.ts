/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { AutofixPrDirectStartRequest } from './AutofixPrContext';
import {
  buildStartWatchPath,
  createAutofixPrStartClient,
  executeBatchWatchStarts,
} from './autofix-pr-start-client';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('autofix-pr-start-client', () => {
  it('posts Slice 1 start payload to encoded workspace/session route and surfaces queued state', async () => {
    const requestRest = vi
      .fn()
      .mockResolvedValue(
        jsonResponse({ ok: true, status: 'queued', queued: true }, 202),
      );
    const client = createAutofixPrStartClient({ requestRest });

    const result = await client.startWatch({
      workspaceSelector: '/repo/my project',
      sessionId: 'sess/1',
      prUrl: 'https://github.com/acme/widgets/pull/42',
      prNumber: 42,
      mode: 'auto',
      autonomous: true,
      auditOnStart: true,
    });

    expect(result).toEqual({ ok: true, queued: true, state: 'queued' });
    expect(buildStartWatchPath('/repo/my project', 'sess/1')).toBe(
      '/workspaces/%2Frepo%2Fmy%20project/sessions/sess%2F1/autofix-pr/start',
    );
    expect(requestRest).toHaveBeenCalledWith(
      '/workspaces/%2Frepo%2Fmy%20project/sessions/sess%2F1/autofix-pr/start',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prUrl: 'https://github.com/acme/widgets/pull/42',
          prNumber: 42,
          mode: 'auto',
          autonomous: true,
          auditOnStart: true,
        }),
      }),
    );
  });

  it('marks 404/405/501 responses as unsupported while surfacing real 500 errors', async () => {
    for (const status of [404, 405, 501]) {
      const client = createAutofixPrStartClient({
        requestRest: vi
          .fn()
          .mockResolvedValue(new Response('Cannot POST', { status })),
      });
      const res = await client.startWatch({
        workspaceSelector: 'ws-1',
        sessionId: 'sess-1',
        prUrl: 'https://github.com/acme/widgets/pull/7',
        prNumber: 7,
        mode: 'auto',
        autonomous: false,
        auditOnStart: false,
      });
      expect(res).toEqual({ ok: false, unsupported: true, status });
    }

    const failingClient = createAutofixPrStartClient({
      requestRest: vi
        .fn()
        .mockResolvedValue(jsonResponse({ error: 'workspace untrusted' }, 403)),
    });
    expect(
      await failingClient.startWatch({
        workspaceSelector: 'ws-1',
        sessionId: 'sess-1',
        prUrl: 'https://github.com/acme/widgets/pull/7',
        prNumber: 7,
        mode: 'auto',
        autonomous: true,
        auditOnStart: false,
      }),
    ).toEqual({
      ok: false,
      unsupported: false,
      status: 403,
      error: 'workspace untrusted',
    });
  });

  it('treats a scoped 404 workspace_not_found as a per-target error instead of an unsupported route', async () => {
    const client = createAutofixPrStartClient({
      requestRest: vi
        .fn()
        .mockResolvedValue(jsonResponse({ error: 'workspace_not_found' }, 404)),
    });
    expect(
      await client.startWatch({
        workspaceSelector: 'ws-missing',
        sessionId: 'sess-1',
        prUrl: 'https://github.com/acme/widgets/pull/7',
        prNumber: 7,
        mode: 'auto',
        autonomous: true,
        auditOnStart: false,
      }),
    ).toEqual({
      ok: false,
      unsupported: false,
      status: 404,
      error: 'workspace_not_found',
    });

    const sessionMissingClient = createAutofixPrStartClient({
      requestRest: vi
        .fn()
        .mockResolvedValue(
          new Response('{"code":"session_not_found"}', { status: 404 }),
        ),
    });
    expect(
      await sessionMissingClient.startWatch({
        workspaceSelector: 'ws-1',
        sessionId: 'sess-missing',
        prUrl: 'https://github.com/acme/widgets/pull/7',
        prNumber: 7,
        mode: 'auto',
        autonomous: true,
        auditOnStart: false,
      }),
    ).toEqual({
      ok: false,
      unsupported: false,
      status: 404,
      error: 'session_not_found',
    });
  });

  it('classifies an unparseable 2xx fleet payload as a transient error, not unsupported', async () => {
    const client = createAutofixPrStartClient({
      requestRest: vi.fn().mockResolvedValue(
        new Response('<html>proxy error</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
      ),
    });
    const res = await client.getFleet();
    expect(res.supported).toBe(true);
    expect(res.snapshot).toBeNull();
    expect(res.error).toEqual(expect.any(String));

    const legacy = createAutofixPrStartClient({
      requestRest: vi
        .fn()
        .mockResolvedValue(new Response('Not found', { status: 404 })),
    });
    expect(await legacy.getFleet()).toEqual({
      supported: false,
      snapshot: null,
    });
  });

  it('fetches, pauses, and resumes Slice 3 fleet routes and degrades silently on 404', async () => {
    const requestRest = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/autofix-pr/fleet' && init?.method === 'GET') {
        return jsonResponse({
          paused: false,
          running: 2,
          maxConcurrent: 5,
          queued: 3,
          items: [
            {
              prUrl: 'https://github.com/acme/widgets/pull/99',
              state: 'queued',
              queuePosition: 1,
            },
          ],
        });
      }
      if (path === '/autofix-pr/fleet/pause') {
        return jsonResponse({
          paused: true,
          running: 2,
          maxConcurrent: 5,
          queued: 3,
          items: [],
        });
      }
      if (path === '/autofix-pr/fleet/resume') {
        return jsonResponse({
          paused: false,
          running: 2,
          maxConcurrent: 5,
          queued: 3,
          items: [],
        });
      }
      return new Response('Not found', { status: 404 });
    });

    const client = createAutofixPrStartClient({ requestRest });
    const fetched = await client.getFleet();
    expect(fetched.supported).toBe(true);
    expect(fetched.snapshot).toMatchObject({
      paused: false,
      running: 2,
      maxConcurrent: 5,
      queued: 3,
    });

    const paused = await client.pauseFleet();
    expect(paused).toMatchObject({
      ok: true,
      supported: true,
      snapshot: expect.objectContaining({ paused: true }),
    });

    const resumed = await client.resumeFleet();
    expect(resumed).toMatchObject({
      ok: true,
      supported: true,
      snapshot: expect.objectContaining({ paused: false }),
    });

    const legacyClient = createAutofixPrStartClient({
      requestRest: vi
        .fn()
        .mockResolvedValue(new Response('Not found', { status: 404 })),
    });
    expect(await legacyClient.getFleet()).toEqual({
      supported: false,
      snapshot: null,
    });
    expect(await legacyClient.pauseFleet()).toEqual({
      ok: false,
      supported: false,
      snapshot: null,
    });
    expect(await legacyClient.resumeFleet()).toEqual({
      ok: false,
      supported: false,
      snapshot: null,
    });
  });

  it('parses real Slice 3 gate snapshots and treats ack-only mutations as snapshotless', async () => {
    const requestRest = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/autofix-pr/fleet' && init?.method === 'GET') {
        return jsonResponse({
          v: 1,
          paused: false,
          maxConcurrentRounds: 3,
          centralDriverEnabled: false,
          running: [
            {
              prKey: 'github.com/acme/widgets#9',
              sessionId: 'sess-9',
              workspaceCwd: '/ws',
              startedAt: '2026-12-15T01:00:00Z',
            },
          ],
          queued: [
            {
              prKey: 'github.com/acme/widgets#10',
              sessionId: 'sess-10',
              workspaceCwd: '/ws',
              enqueuedAt: '2026-12-15T01:00:01Z',
              reason: 'ci_failure',
            },
          ],
        });
      }
      if (path === '/autofix-pr/fleet/pause') {
        return jsonResponse({ ok: true, paused: true });
      }
      if (path === '/autofix-pr/fleet/resume') {
        return jsonResponse({ ok: true, paused: false });
      }
      return new Response('Not found', { status: 404 });
    });
    const client = createAutofixPrStartClient({ requestRest });
    const fetched = await client.getFleet();
    expect(fetched.supported).toBe(true);
    expect(fetched.snapshot).toMatchObject({
      paused: false,
      running: 1,
      maxConcurrent: 3,
      queued: 1,
    });
    expect(fetched.snapshot?.items).toEqual([
      expect.objectContaining({
        prKey: 'github.com/acme/widgets#9',
        state: 'running',
        sessionId: 'sess-9',
      }),
      expect.objectContaining({
        prKey: 'github.com/acme/widgets#10',
        state: 'queued',
        queuePosition: 1,
        reason: 'ci_failure',
      }),
    ]);

    expect(await client.pauseFleet()).toEqual({
      ok: true,
      supported: true,
      snapshot: null,
    });
    expect(await client.resumeFleet()).toEqual({
      ok: true,
      supported: true,
      snapshot: null,
    });
  });

  it('returns unsupported cleanly when no baseUrl or requestRest is configured', async () => {
    const client = createAutofixPrStartClient({});
    expect(await client.getFleet()).toEqual({
      supported: false,
      snapshot: null,
    });
    expect(
      await client.startWatch({
        workspaceSelector: 'ws',
        sessionId: 's',
        prUrl: 'https://github.com/acme/widgets/pull/1',
        prNumber: 1,
        mode: 'auto',
        autonomous: true,
        auditOnStart: false,
      }),
    ).toEqual({ ok: false, unsupported: true, status: 404 });
    expect(
      await client.triggerAudit!({
        sessionId: 's',
        prKey: 'github.com/acme/widgets#1',
        workspaceId: 'ws',
      }),
    ).toEqual({ ok: false, supported: false, status: 404 });
  });

  it('dispatches POST /autofix-pr/fleet/audit and distinguishes route 404/405/501 from scoped workspace errors', async () => {
    const requestRest = vi.fn(async (path: string, init?: RequestInit) => {
      expect(path).toBe('/autofix-pr/fleet/audit');
      expect(init?.method).toBe('POST');
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (body['prKey'] === 'github.com/acme/widgets#1') {
        return new Response(
          JSON.stringify({
            ok: true,
            status: 'started',
            auditSessionId: 'audit-1',
            prKey: 'github.com/acme/widgets#1',
          }),
          { status: 202 },
        );
      }
      if (body['prKey'] === 'github.com/acme/widgets#2') {
        return new Response(
          JSON.stringify({
            code: 'workspace_not_found',
            error: 'Workspace not found',
          }),
          { status: 404 },
        );
      }
      if (body['prKey'] === 'github.com/acme/widgets#3') {
        return new Response(
          JSON.stringify({
            code: 'workspace_untrusted',
            error: 'Target workspace is not trusted',
          }),
          { status: 403 },
        );
      }
      if (body['prKey'] === 'github.com/acme/widgets#4') {
        return new Response(
          JSON.stringify({
            code: 'audit_disabled',
            error: 'Audit disabled',
          }),
          { status: 501 },
        );
      }
      return new Response('Cannot POST /autofix-pr/fleet/audit', {
        status: 404,
      });
    });

    const client = createAutofixPrStartClient({ requestRest });
    expect(
      await client.triggerAudit!({
        sessionId: 'sess-1',
        prKey: 'github.com/acme/widgets#1',
        workspaceId: 'ws-1',
        force: true,
      }),
    ).toEqual({
      ok: true,
      supported: true,
      response: {
        ok: true,
        status: 'started',
        auditSessionId: 'audit-1',
        prKey: 'github.com/acme/widgets#1',
      },
    });

    // Scoped 404 keeps endpoint supported and surfaces error.
    expect(
      await client.triggerAudit!({
        sessionId: 'sess-2',
        prKey: 'github.com/acme/widgets#2',
        workspaceId: 'ws-missing',
      }),
    ).toEqual({
      ok: false,
      supported: true,
      status: 404,
      code: 'workspace_not_found',
      error: 'Workspace not found',
    });

    // Untrusted workspace 403 keeps endpoint supported and surfaces error.
    expect(
      await client.triggerAudit!({
        sessionId: 'sess-3',
        prKey: 'github.com/acme/widgets#3',
        workspaceId: 'ws-untrusted',
      }),
    ).toEqual({
      ok: false,
      supported: true,
      status: 403,
      code: 'workspace_untrusted',
      error: 'Target workspace is not trusted',
    });

    // 501 audit_disabled and route-level 404 mark endpoint unsupported for silent hide.
    expect(
      await client.triggerAudit!({
        sessionId: 'sess-4',
        prKey: 'github.com/acme/widgets#4',
        workspaceId: 'ws-1',
      }),
    ).toEqual({ ok: false, supported: false, status: 501 });

    expect(
      await client.triggerAudit!({
        sessionId: 'sess-5',
        prKey: 'github.com/acme/widgets#5',
        workspaceId: 'ws-1',
      }),
    ).toEqual({ ok: false, supported: false, status: 404 });
  });
});

describe('executeBatchWatchStarts', () => {
  const makeTarget = (n: number): AutofixPrDirectStartRequest => ({
    prNumber: n,
    prUrl: `https://github.com/acme/widgets/pull/${n}`,
    sessionId: `sess-${n}`,
    workspaceCwd: '/repo',
    fallbackPrompt: `/autofix-pr https://github.com/acme/widgets/pull/${n}`,
  });

  it('runs remaining targets concurrently when first target succeeds via Slice 1 REST', async () => {
    let active = 0;
    let peak = 0;
    const progress: Array<[number, number]> = [];
    const summary = await executeBatchWatchStarts({
      targets: [1, 2, 3, 4, 5].map(makeTarget),
      concurrency: 3,
      onProgress: (done, total) => progress.push([done, total]),
      startOne: async (target) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        return {
          ok: true,
          transport: 'rest',
          queued: target.prNumber >= 4,
        };
      },
    });

    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(3);
    expect(summary).toEqual({
      total: 5,
      started: 5,
      queued: 2,
      degradedCount: 0,
      failed: [],
    });
    expect(progress[0]).toEqual([0, 5]);
    expect(progress[progress.length - 1]).toEqual([5, 5]);
  });

  it('runs sequentially when first target degrades to legacy session fallback', async () => {
    let active = 0;
    let peak = 0;
    const order: number[] = [];
    const summary = await executeBatchWatchStarts({
      targets: [10, 11, 12].map(makeTarget),
      startOne: async (target) => {
        active += 1;
        peak = Math.max(peak, active);
        order.push(target.prNumber);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return {
          ok: true,
          transport: 'legacy_session',
          degraded: true,
        };
      },
    });

    expect(peak).toBe(1);
    expect(order).toEqual([10, 11, 12]);
    expect(summary).toEqual({
      total: 3,
      started: 3,
      queued: 0,
      degradedCount: 3,
      failed: [],
    });
  });

  it('collects partial failures without aborting remaining targets', async () => {
    const summary = await executeBatchWatchStarts({
      targets: [1, 2, 3].map(makeTarget),
      startOne: async (target) =>
        target.prNumber === 2
          ? { ok: false, transport: 'rest', error: 'rate limited' }
          : { ok: true, transport: 'rest' },
    });

    expect(summary).toEqual({
      total: 3,
      started: 2,
      queued: 0,
      degradedCount: 0,
      failed: [
        {
          prNumber: 2,
          prUrl: 'https://github.com/acme/widgets/pull/2',
          error: 'rate limited',
        },
      ],
    });
  });

  it('keeps the paused marker on a failed batch start beside a successful target', async () => {
    const summary = await executeBatchWatchStarts({
      targets: [1, 2].map(makeTarget),
      startOne: async (target) =>
        target.prNumber === 2
          ? {
              ok: false,
              transport: 'rest',
              error: 'All PR watches are paused.',
              paused: true,
            }
          : { ok: true, transport: 'rest' },
    });

    expect(summary.started).toBe(1);
    expect(summary.failed).toEqual([
      {
        prNumber: 2,
        prUrl: 'https://github.com/acme/widgets/pull/2',
        error: 'All PR watches are paused.',
        paused: true,
      },
    ]);
  });

  it('counts an already-in-flight target as failed instead of started', async () => {
    const summary = await executeBatchWatchStarts({
      targets: [1, 2].map(makeTarget),
      startOne: async (target) =>
        target.prNumber === 1
          ? {
              ok: true,
              transport: 'rest',
              queued: false,
              alreadyInFlight: true,
            }
          : { ok: true, transport: 'rest', queued: false },
    });

    expect(summary).toEqual({
      total: 2,
      started: 1,
      queued: 0,
      degradedCount: 0,
      failed: [
        {
          prNumber: 1,
          prUrl: 'https://github.com/acme/widgets/pull/1',
          error: 'Already starting',
        },
      ],
    });
  });

  it('stops the batch after a cancelled outcome and counts it without failure', async () => {
    const startOne = vi.fn(async () => ({
      ok: false,
      transport: 'legacy_new_session' as const,
      cancelled: true,
    }));
    const summary = await executeBatchWatchStarts({
      targets: [1, 2].map(makeTarget),
      startOne,
    });
    expect(startOne).toHaveBeenCalledOnce();
    expect(summary).toEqual({
      total: 2,
      started: 0,
      queued: 0,
      degradedCount: 0,
      failed: [],
      cancelled: 1,
    });
  });
});
