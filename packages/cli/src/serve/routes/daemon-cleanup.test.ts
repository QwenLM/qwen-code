/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DAEMON_CLEANUP_CATEGORIES,
  DaemonCleanupInProgressError,
  type DaemonCleanupReport,
  type DaemonCleanupController,
} from '../daemon-cleanup.js';
import { tagListener } from '../local-control/listener-identity.js';
import { installJsonBodyParser } from '../server/error-handlers.js';
import { registerDaemonCleanupRoutes } from './daemon-cleanup.js';

function makeReport(dryRun: boolean): DaemonCleanupReport {
  return {
    dryRun,
    reason: 'manual',
    startedAt: '2026-12-10T12:00:00.000Z',
    finishedAt: '2026-12-10T12:00:01.000Z',
    durationMs: 1000,
    totalRemoved: 3,
    totalReclaimedBytes: 4096,
    totalErrors: 0,
    categories: [
      {
        category: 'updates',
        removed: 3,
        reclaimedBytes: 4096,
        errors: 0,
      },
    ],
  };
}

describe('registerDaemonCleanupRoutes', () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
    );
  });

  async function startApp(opts: {
    runtimeToken?: string;
    listenerKind?: 'primary' | 'local-control' | 'remote-access';
    runCleanup?: DaemonCleanupController['runCleanup'];
    mutate?: (opts?: { strict?: boolean }) => RequestHandler;
  }) {
    const app = express();
    // Mirror the production mount: `express.json({ limit: '10mb' })` keeps
    // body-parser's default strict mode, which rejects scalar JSON before the
    // route's own object validation ever runs.
    installJsonBodyParser(app);

    const runCleanup =
      opts.runCleanup ??
      vi.fn(async (runOpts) => makeReport(runOpts?.dryRun === true));

    const cleanupController = {
      runCleanup,
      getStatus: () => ({
        enabled: true,
        running: false,
        intervalMs: 21_600_000,
        lastRun: null,
      }),
    } as unknown as DaemonCleanupController;

    const mutate =
      opts.mutate ??
      vi.fn(
        () => (_req: Request, _res: Response, next: NextFunction) => next(),
      );
    registerDaemonCleanupRoutes(app, {
      cleanup: cleanupController,
      runtimeToken: opts.runtimeToken,
      mutate,
    });

    const server = http.createServer(app);
    if (opts.listenerKind) {
      tagListener(server, { kind: opts.listenerKind });
    }
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    return {
      url: `http://127.0.0.1:${port}`,
      runCleanup,
      mutate,
    };
  }

  it('enforces the strict mutation gate on POST without invoking runCleanup (R5-10)', async () => {
    const mutate = vi.fn((opts?: { strict?: boolean }): RequestHandler => {
      if (opts?.strict) {
        return (_req: Request, res: Response) => {
          res.status(401).json({ code: 'token_required' });
        };
      }
      return (_req: Request, _res: Response, next: NextFunction) => next();
    });
    const { url, runCleanup } = await startApp({ mutate });

    const getRes = await fetch(`${url}/daemon/cleanup`);
    expect(getRes.status).toBe(200);

    const postRes = await fetch(`${url}/daemon/cleanup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(mutate).toHaveBeenCalledWith({ strict: true });
    expect(postRes.status).toBe(401);
    expect(runCleanup).not.toHaveBeenCalled();
  });

  it('serves GET /daemon/cleanup status and executes POST /daemon/cleanup with dryRun & category filtering', async () => {
    const { url, runCleanup } = await startApp({});

    const getRes = await fetch(`${url}/daemon/cleanup`);
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      categories: string[];
      cleanupStatus: { enabled: boolean };
    };
    expect(getBody.categories).toEqual([...DAEMON_CLEANUP_CATEGORIES]);
    expect(getBody.cleanupStatus.enabled).toBe(true);

    const dryRes = await fetch(`${url}/daemon/cleanup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: true, categories: ['updates'] }),
    });
    expect(dryRes.status).toBe(200);
    expect(runCleanup).toHaveBeenCalledWith({
      dryRun: true,
      categories: ['updates'],
      reason: 'manual',
      force: true,
    });
    const dryBody = (await dryRes.json()) as { cleanup: DaemonCleanupReport };
    expect(dryBody.cleanup.dryRun).toBe(true);

    const realRes = await fetch(`${url}/daemon/cleanup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(realRes.status).toBe(200);
    const realBody = (await realRes.json()) as {
      cleanup: DaemonCleanupReport;
    };
    expect(realBody.cleanup.dryRun).toBe(false);
  });

  it('validates request payloads and returns 400 on unknown keys, invalid types, or unknown categories', async () => {
    const { url, runCleanup } = await startApp({});

    for (const badBody of [
      [],
      { unknownKey: true },
      { dryRun: 'yes' },
      { categories: [] },
      { categories: ['not-a-category'] },
    ]) {
      const res = await fetch(`${url}/daemon/cleanup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badBody),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe(
        'invalid_cleanup_request',
      );
    }
    expect(runCleanup).not.toHaveBeenCalled();
  });

  it('rejects scalar JSON bodies at the production strict parser', async () => {
    // The daemon mounts body-parser in its default strict mode, so these never
    // reach the route's own object validation. Asserting only "400" would also
    // pass under a `strict: false` parser, where the route answers with its own
    // error code — a response production does not produce.
    const { url, runCleanup } = await startApp({});
    for (const badBody of ['not-an-object', 123, null, true]) {
      const res = await fetch(`${url}/daemon/cleanup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badBody),
      });
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain('invalid_cleanup_request');
    }
    expect(runCleanup).not.toHaveBeenCalled();
  });

  it('returns 409 when a cleanup pass is already in progress', async () => {
    const { url } = await startApp({
      runCleanup: vi.fn(async () => {
        throw new DaemonCleanupInProgressError();
      }),
    });
    const res = await fetch(`${url}/daemon/cleanup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: false }),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe(
      'cleanup_in_progress',
    );
  });

  it('rejects non-primary listeners and missing/wrong runtime bearer tokens with 403', async () => {
    const remote = await startApp({ listenerKind: 'remote-access' });
    const remoteRes = await fetch(`${remote.url}/daemon/cleanup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: true }),
    });
    expect(remoteRes.status).toBe(403);

    const authed = await startApp({ runtimeToken: 'secret-token' });
    const noAuth = await fetch(`${authed.url}/daemon/cleanup`);
    expect(noAuth.status).toBe(403);

    const wrongAuth = await fetch(`${authed.url}/daemon/cleanup`, {
      headers: { Authorization: 'Bearer wrong' },
    });
    expect(wrongAuth.status).toBe(403);

    const okAuth = await fetch(`${authed.url}/daemon/cleanup`, {
      headers: { Authorization: 'Bearer secret-token' },
    });
    expect(okAuth.status).toBe(200);
  });

  it('rejects a non-JSON body carrying parameters instead of reading it as no parameters (R2-4)', async () => {
    const { url, runCleanup } = await startApp({});
    // curl -d defaults to application/x-www-form-urlencoded; express.json()
    // skips it, leaving req.body undefined. It must NOT become a forced,
    // all-category destructive sweep that ignores the caller's dryRun:true.
    const res = await fetch(`${url}/daemon/cleanup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: '{"dryRun":true}',
    });
    expect(res.status).toBe(415);
    expect(((await res.json()) as { code: string }).code).toBe(
      'unsupported_cleanup_media_type',
    );
    expect(runCleanup).not.toHaveBeenCalled();
  });

  it('rejects a chunked non-JSON body instead of reading it as no parameters', async () => {
    // A chunked request carries no content-length, so only the
    // transfer-encoding half of the unparsed-body guard can catch it. Without
    // that half this becomes a forced, all-category destructive sweep.
    const { url, runCleanup } = await startApp({});
    const { port } = new URL(url);
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: Number(port),
          path: '/daemon/cleanup',
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Transfer-Encoding': 'chunked',
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end('{"dryRun":true}');
    });
    expect(status).toBe(415);
    expect(runCleanup).not.toHaveBeenCalled();
  });

  it('still treats a genuinely empty body as a real run', async () => {
    const { url, runCleanup } = await startApp({});
    const res = await fetch(`${url}/daemon/cleanup`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(runCleanup).toHaveBeenCalledWith({
      dryRun: false,
      categories: undefined,
      reason: 'manual',
      force: true,
    });
  });
});
