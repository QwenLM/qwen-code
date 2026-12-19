/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import express, { type Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionTranscriptReader } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../../acp-session-bridge.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../../workspace-registry.js';
import type { WorkspaceFileSystemFactory } from '../../fs/index.js';
import { registerSessionRoutes } from '../session.js';
import { TranscriptSingleFlight } from './transcript-response-cache.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeBridge(): AcpSessionBridge {
  return {
    getSessionSummary: vi.fn((sessionId: string) => {
      throw new SessionNotFoundError(sessionId);
    }),
    getSessionTranscriptPage: vi.fn(async () => ({ records: [] })),
    getSessionTurnIndexPage: vi.fn(async () => ({ turns: [] })),
    flushSessionTranscript: vi.fn(async () => {}),
  } as unknown as AcpSessionBridge;
}

function makeRuntime(opts: {
  workspaceId: string;
  workspaceCwd: string;
  primary: boolean;
  trusted: boolean;
  runtimeBaseDir: string;
}): WorkspaceRuntime {
  return {
    workspaceId: opts.workspaceId,
    workspaceCwd: opts.workspaceCwd,
    primary: opts.primary,
    trusted: opts.trusted,
    bridge: makeBridge(),
    sessionRuntimeBaseDir: opts.runtimeBaseDir,
    routeFileSystemFactory: {
      forRequest: vi.fn(),
      assertCanWrite: vi.fn(),
    } as WorkspaceFileSystemFactory,
  } as WorkspaceRuntime;
}

function makeApp(runtimes: WorkspaceRuntime[]) {
  const app = express();
  app.use(express.json());
  const registry = createWorkspaceRegistry(runtimes);
  const primary = registry.primary;
  registerSessionRoutes(app, {
    boundWorkspace: primary.workspaceCwd,
    bridge: primary.bridge,
    workspaceRegistry: registry,
    archiveCoordinator: {
      runSharedMany: async (_sessionIds, fn) => await fn(),
    } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
    mutate: () => (_req, _res, next) => next(),
    sendBridgeError: (res: Response, err: unknown) => {
      res.status(500).json({
        error: err instanceof Error ? err.message : String(err),
      });
    },
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
  });
  return app;
}

async function writeSessionTranscript(
  workspaceCwd: string,
  sessionId: string,
): Promise<string> {
  const reader = new SessionTranscriptReader(workspaceCwd);
  const filePath = reader.getSessionFilePath(sessionId);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const lines = [
    {
      uuid: 'u1',
      parentUuid: null,
      sessionId,
      timestamp: '2026-12-07T00:00:00.000Z',
      type: 'user',
      cwd: workspaceCwd,
      version: '0.30.6',
      message: { role: 'user', parts: [{ text: 'hello' }] },
    },
    {
      uuid: 'a1',
      parentUuid: 'u1',
      sessionId,
      timestamp: '2026-12-07T00:00:01.000Z',
      type: 'assistant',
      cwd: workspaceCwd,
      version: '0.30.6',
      message: { role: 'model', parts: [{ text: 'reply' }] },
    },
  ];
  await fs.writeFile(
    filePath,
    `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`,
    'utf8',
  );
  return filePath;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('TranscriptSingleFlight synchronous in-flight map cleanup on abort', () => {
  it('clears the in-flight map immediately when the last waiter aborts even if the runner hangs', async () => {
    const flight = new TranscriptSingleFlight<string>();
    const neverSettles = new Promise<string>(() => {});
    let firstSignal!: AbortSignal;

    const ac1 = new AbortController();
    const p1 = flight.run('k1', ac1.signal, (signal) => {
      firstSignal = signal;
      return neverSettles;
    });
    expect(flight.inFlightCount).toBe(1);
    expect(firstSignal.aborted).toBe(false);

    ac1.abort(new DOMException('client gone', 'AbortError'));
    // Must abort underlying signal AND drop in-flight map entry synchronously without leaking.
    expect(firstSignal.aborted).toBe(true);
    expect(flight.inFlightCount).toBe(0);
    await expect(p1).rejects.toThrow('client gone');

    // Subsequent caller starts a fresh run rather than joining the dead hung task.
    let secondCalls = 0;
    const value = await flight.run('k1', undefined, async (signal) => {
      secondCalls += 1;
      expect(signal.aborted).toBe(false);
      return 'fresh';
    });
    expect(secondCalls).toBe(1);
    expect(value).toBe('fresh');
    expect(flight.inFlightCount).toBe(0);
  });

  it('keeps the shared task alive when 1 of 2 waiters aborts, and clears map immediately when the 2nd also aborts', async () => {
    const flight = new TranscriptSingleFlight<string>();
    const neverSettles = new Promise<string>(() => {});
    let sharedSignal!: AbortSignal;

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = flight.run('shared', ac1.signal, (signal) => {
      sharedSignal = signal;
      return neverSettles;
    });
    const p2 = flight.run('shared', ac2.signal, () => {
      throw new Error('should coalesce');
    });
    expect(flight.inFlightCount).toBe(1);

    ac1.abort(new DOMException('first gone', 'AbortError'));
    await expect(p1).rejects.toThrow('first gone');
    expect(sharedSignal.aborted).toBe(false);
    expect(flight.inFlightCount).toBe(1);

    ac2.abort(new DOMException('second gone', 'AbortError'));
    expect(sharedSignal.aborted).toBe(true);
    expect(flight.inFlightCount).toBe(0);
    await expect(p2).rejects.toThrow('second gone');
  });
});

describe('HTTP GET /transcript and GET /turn-index client disconnect single-flight abort', () => {
  let tmpDir: string;
  let runtimeBaseDir: string;
  let workspaceCwd: string;
  let server: http.Server;
  let baseUrl: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-route-abort-'));
    runtimeBaseDir = path.join(tmpDir, 'runtime');
    workspaceCwd = path.join(tmpDir, 'workspace');
    await fs.mkdir(runtimeBaseDir, { recursive: true });
    await fs.mkdir(workspaceCwd, { recursive: true });
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(runtimeBaseDir);

    const runtime = makeRuntime({
      workspaceId: 'ws-main',
      workspaceCwd,
      primary: true,
      trusted: true,
      runtimeBaseDir,
    });
    const app = makeApp([runtime]);
    server = http.createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('GET /transcript aborts underlying readPage on single-client disconnect and never caches a late/partial result', async () => {
    const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await writeSessionTranscript(workspaceCwd, sessionId);

    const realReadPage = SessionTranscriptReader.prototype.readPage;
    const firstEntered = deferred<void>();
    const releaseLate = deferred<void>();
    let firstSignal: AbortSignal | undefined;
    let callCount = 0;

    vi.spyOn(SessionTranscriptReader.prototype, 'readPage').mockImplementation(
      async function (
        this: SessionTranscriptReader,
        id: string,
        opts?: Parameters<SessionTranscriptReader['readPage']>[1],
      ) {
        callCount += 1;
        if (callCount === 1) {
          firstSignal = opts?.signal;
          firstEntered.resolve();
          // Intentionally ignore abort and resolve late with a real page to prove
          // computeSerializedWithCache refuses to cache aborted computations.
          await releaseLate.promise;
          return realReadPage.call(this, id, { ...opts, signal: undefined });
        }
        return realReadPage.call(this, id, opts);
      },
    );

    const ac = new AbortController();
    const abortedFetch = fetch(
      `${baseUrl}/session/${sessionId}/transcript?direction=backward&limit=20`,
      { signal: ac.signal },
    ).catch((err: unknown) => err);

    await firstEntered.promise;
    expect(firstSignal).toBeDefined();
    expect(firstSignal!.aborted).toBe(false);

    ac.abort();
    await abortedFetch;
    await waitForCondition(() => firstSignal!.aborted === true);
    expect(firstSignal!.aborted).toBe(true);

    // Resolve the late first call AFTER abort; response cache must NOT be polluted.
    releaseLate.resolve();
    await new Promise((r) => setTimeout(r, 40));

    // A fresh client must invoke readPage again (callCount=2) and get a clean 200.
    const res = await fetch(
      `${baseUrl}/session/${sessionId}/transcript?direction=backward&limit=20`,
    );
    expect(res.status).toBe(200);
    expect(callCount).toBe(2);
    const body = (await res.json()) as { events: unknown[] };
    expect(body.events.length).toBeGreaterThan(0);
  });

  it('GET /transcript keeps shared single-flight alive when 1 of 2 clients disconnects, serving 200 to the survivor', async () => {
    const sessionId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await writeSessionTranscript(workspaceCwd, sessionId);

    const realReadPage = SessionTranscriptReader.prototype.readPage;
    const entered = deferred<void>();
    const gate = deferred<void>();
    let sharedSignal: AbortSignal | undefined;
    let callCount = 0;

    vi.spyOn(SessionTranscriptReader.prototype, 'readPage').mockImplementation(
      async function (
        this: SessionTranscriptReader,
        id: string,
        opts?: Parameters<SessionTranscriptReader['readPage']>[1],
      ) {
        callCount += 1;
        sharedSignal = opts?.signal;
        entered.resolve();
        await gate.promise;
        opts?.signal?.throwIfAborted();
        return realReadPage.call(this, id, opts);
      },
    );

    const url = `${baseUrl}/session/${sessionId}/transcript?direction=backward&limit=20`;
    const ac1 = new AbortController();
    const req1 = fetch(url, { signal: ac1.signal }).catch(
      (err: unknown) => err,
    );
    await entered.promise;

    // Second client joins the in-flight single-flight for the same material.
    const req2 = fetch(url);
    await new Promise((r) => setTimeout(r, 40));
    expect(callCount).toBe(1);

    // Client 1 disconnects: shared computation MUST NOT abort!
    ac1.abort();
    await req1;
    await new Promise((r) => setTimeout(r, 50));
    expect(sharedSignal?.aborted).toBe(false);

    // Complete shared computation -> Client 2 receives full 200 + weak ETag.
    gate.resolve();
    const res2 = await req2;
    expect(res2.status).toBe(200);
    expect(res2.headers.get('etag')).toMatch(/^W\/"tr-/);
    const body2 = (await res2.json()) as { events: unknown[] };
    expect(body2.events.length).toBeGreaterThan(0);
    expect(callCount).toBe(1);

    // Subsequent client hits response cache without re-scanning.
    const res3 = await fetch(url);
    expect(res3.status).toBe(200);
    expect(callCount).toBe(1);
  });

  it('GET /turn-index keeps shared single-flight alive when 1 of 2 clients disconnects, and aborts once the 2nd disconnects', async () => {
    const sessionId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    await writeSessionTranscript(workspaceCwd, sessionId);

    const realReadTurnIndex =
      SessionTranscriptReader.prototype.readTurnIndexPage;
    const firstEntered = deferred<void>();
    const releaseLate = deferred<void>();
    let firstSignal: AbortSignal | undefined;
    let callCount = 0;

    vi.spyOn(
      SessionTranscriptReader.prototype,
      'readTurnIndexPage',
    ).mockImplementation(async function (
      this: SessionTranscriptReader,
      id: string,
      opts?: Parameters<SessionTranscriptReader['readTurnIndexPage']>[1],
    ) {
      callCount += 1;
      if (callCount === 1) {
        firstSignal = opts?.signal;
        firstEntered.resolve();
        await releaseLate.promise;
        return realReadTurnIndex.call(this, id, { ...opts, signal: undefined });
      }
      return realReadTurnIndex.call(this, id, opts);
    });

    const url = `${baseUrl}/workspaces/ws-main/session/${sessionId}/turn-index?limit=50`;
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const req1 = fetch(url, { signal: ac1.signal }).catch(
      (err: unknown) => err,
    );
    await firstEntered.promise;

    const req2 = fetch(url, { signal: ac2.signal }).catch(
      (err: unknown) => err,
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(callCount).toBe(1);

    // Client 1 disconnects -> shared signal must remain active for Client 2.
    ac1.abort();
    await req1;
    await new Promise((r) => setTimeout(r, 50));
    expect(firstSignal?.aborted).toBe(false);

    // Client 2 also disconnects -> refcount hits 0, shared signal aborts immediately.
    ac2.abort();
    await req2;
    await waitForCondition(() => firstSignal?.aborted === true);
    expect(firstSignal?.aborted).toBe(true);

    // Late resolution after abort must NOT poison the cache.
    releaseLate.resolve();
    await new Promise((r) => setTimeout(r, 40));

    // Client 3 starts a fresh single-flight (callCount=2) and receives full 200.
    const res3 = await fetch(url);
    expect(res3.status).toBe(200);
    expect(callCount).toBe(2);
    const body3 = (await res3.json()) as { turns: unknown[] };
    expect(body3.turns).toHaveLength(1);
  });

  it('GET /turn-index serves 200 to surviving client when 1 of 2 concurrent clients disconnects', async () => {
    const sessionId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    await writeSessionTranscript(workspaceCwd, sessionId);

    const realReadTurnIndex =
      SessionTranscriptReader.prototype.readTurnIndexPage;
    const entered = deferred<void>();
    const gate = deferred<void>();
    let sharedSignal: AbortSignal | undefined;
    let callCount = 0;

    vi.spyOn(
      SessionTranscriptReader.prototype,
      'readTurnIndexPage',
    ).mockImplementation(async function (
      this: SessionTranscriptReader,
      id: string,
      opts?: Parameters<SessionTranscriptReader['readTurnIndexPage']>[1],
    ) {
      callCount += 1;
      sharedSignal = opts?.signal;
      entered.resolve();
      await gate.promise;
      opts?.signal?.throwIfAborted();
      return realReadTurnIndex.call(this, id, opts);
    });

    const url = `${baseUrl}/session/${sessionId}/turn-index?limit=50`;
    const ac1 = new AbortController();
    const req1 = fetch(url, { signal: ac1.signal }).catch(
      (err: unknown) => err,
    );
    await entered.promise;

    const req2 = fetch(url);
    await new Promise((r) => setTimeout(r, 40));
    expect(callCount).toBe(1);

    ac1.abort();
    await req1;
    await new Promise((r) => setTimeout(r, 50));
    expect(sharedSignal?.aborted).toBe(false);

    gate.resolve();
    const res2 = await req2;
    expect(res2.status).toBe(200);
    expect(res2.headers.get('etag')).toMatch(/^W\/"tr-/);
    const body2 = (await res2.json()) as { turns: unknown[] };
    expect(body2.turns).toHaveLength(1);
    expect(callCount).toBe(1);
  });

  it('skips follow-up getSessionLocation disk probes when aborted readPage or readTurnIndexPage rejects with ENOENT', async () => {
    const sessionId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    await writeSessionTranscript(workspaceCwd, sessionId);
    const locationSpy = vi.spyOn(
      SessionService.prototype,
      'getSessionLocation',
    );

    // 1. GET /transcript: abort first, then reject readPage with ENOENT -> catch must short-circuit.
    const trEntered = deferred<void>();
    const trRelease = deferred<void>();
    let trSignal: AbortSignal | undefined;
    vi.spyOn(SessionTranscriptReader.prototype, 'readPage').mockImplementation(
      async (_id, opts) => {
        trSignal = opts?.signal;
        trEntered.resolve();
        await trRelease.promise;
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      },
    );

    const ac1 = new AbortController();
    const p1 = fetch(
      `${baseUrl}/session/${sessionId}/transcript?direction=backward&limit=20`,
      { signal: ac1.signal },
    ).catch((err: unknown) => err);
    await trEntered.promise;
    locationSpy.mockClear();
    ac1.abort();
    await p1;
    await waitForCondition(() => trSignal?.aborted === true);
    trRelease.resolve();
    await new Promise((r) => setTimeout(r, 40));
    expect(locationSpy).not.toHaveBeenCalled();

    // 2. GET /turn-index: abort first, then reject readTurnIndexPage with ENOENT -> catch must short-circuit.
    const tiEntered = deferred<void>();
    const tiRelease = deferred<void>();
    let tiSignal: AbortSignal | undefined;
    vi.spyOn(
      SessionTranscriptReader.prototype,
      'readTurnIndexPage',
    ).mockImplementation(async (_id, opts) => {
      tiSignal = opts?.signal;
      tiEntered.resolve();
      await tiRelease.promise;
      throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    });

    const ac2 = new AbortController();
    const p2 = fetch(`${baseUrl}/session/${sessionId}/turn-index?limit=50`, {
      signal: ac2.signal,
    }).catch((err: unknown) => err);
    await tiEntered.promise;
    locationSpy.mockClear();
    ac2.abort();
    await p2;
    await waitForCondition(() => tiSignal?.aborted === true);
    tiRelease.resolve();
    await new Promise((r) => setTimeout(r, 40));
    expect(locationSpy).not.toHaveBeenCalled();
  });
});
