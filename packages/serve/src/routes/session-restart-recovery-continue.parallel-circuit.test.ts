/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer } from 'node:http';
import * as http from 'node:http';
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import express, { type Response } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  SESSION_TRANSCRIPT_DEFAULT_LIMIT,
  SessionTranscriptTooLargeError,
} from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import {
  appendPromptLedgerRecord,
  type PromptLedgerRecord,
} from '@qwen-code/acp-bridge/promptLedger';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  RestoreInProgressError,
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';
import {
  isPermanentRecoveryTranscriptFailure,
  readRecoveryTranscriptFingerprint,
  RecoveryContinuePermanentFailureCache,
  RESTART_RECOVERY_CONTINUE_CONCURRENCY,
  runRestartRecoveryContinueBatch,
} from './session-restart-recovery-continue.js';

const restoreMocks = vi.hoisted(() => ({
  restoreSessionCore: vi.fn(),
}));

vi.mock('../server/session-restore.js', () => ({
  restoreSessionCore: restoreMocks.restoreSessionCore,
}));

import { registerSessionRoutes } from './session.js';

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function inFlight(promptId: string, at: number): PromptLedgerRecord {
  return {
    v: 1,
    promptId,
    state: 'in_flight',
    at,
  };
}

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFixture() {
  const root = mkdtempSync(
    path.join(tmpdir(), 'restart-recovery-parallel-circuit-'),
  );
  roots.push(root);
  const workspaceDir = path.join(root, 'workspace');
  const runtimeBaseDir = path.join(root, 'runtime');
  mkdirSync(workspaceDir, { recursive: true });
  const sessionService = new SessionService(workspaceDir, { runtimeBaseDir });
  const bridge = {
    getSessionSummary: vi.fn((sessionId: string) => {
      throw new SessionNotFoundError(sessionId);
    }),
    getSessionContextStatus: vi.fn(async (sessionId: string) => ({
      sessionId,
      v: 1,
      workspaceCwd: workspaceDir,
      recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
      state: {},
    })),
    detachClient: vi.fn(async () => {}),
    continueSession: vi.fn(async (sessionId: string) => ({
      accepted: true,
      interruption: 'interrupted_prompt' as const,
      promptId: `prompt-${sessionId}`,
    })),
  } as unknown as AcpSessionBridge;
  const runtime = {
    workspaceId: randomUUID(),
    workspaceCwd: workspaceDir,
    sessionRuntimeBaseDir: runtimeBaseDir,
    primary: true,
    trusted: true,
    bridge,
    routeFileSystemFactory: {
      forRequest: vi.fn(),
      assertCanWrite: vi.fn(),
    } as WorkspaceFileSystemFactory,
  } as WorkspaceRuntime;
  const registry = createWorkspaceRegistry([runtime]);
  const daemonLog = {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  };
  const app = express();
  app.use(express.json());
  registerSessionRoutes(app, {
    boundWorkspace: workspaceDir,
    bridge,
    daemonLog: daemonLog as unknown as DaemonLogger,
    workspaceRegistry: registry,
    archiveCoordinator: {
      runSharedMany: vi.fn(async (_ids: string[], fn: () => Promise<unknown>) =>
        fn(),
      ),
    } as unknown as Parameters<
      typeof registerSessionRoutes
    >[1]['archiveCoordinator'],
    mutate: () => (_req, _res, next) => next(),
    sendBridgeError: (res: Response, err: unknown) => {
      res.status(500).json({ error: String(err) });
    },
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
  });

  const seed = (sessionId: string, extraText = 'prompt'): string => {
    const ledgerPath = sessionService.getPromptLedgerPath(sessionId);
    const chatsDir = path.dirname(ledgerPath);
    mkdirSync(chatsDir, { recursive: true });
    const transcriptPath = path.join(chatsDir, `${sessionId}.jsonl`);
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        uuid: `u-${sessionId}`,
        parentUuid: null,
        sessionId,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: workspaceDir,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: extraText }] },
      })}\n`,
      'utf8',
    );
    appendPromptLedgerRecord(ledgerPath, inFlight('p1', Date.now()));
    return transcriptPath;
  };

  return {
    root,
    workspaceDir,
    runtime,
    bridge,
    daemonLog,
    app,
    sessionService,
    seed,
  };
}

describe('POST /sessions/recovery/continue bounded concurrency and permanent failure circuit breaker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    restoreMocks.restoreSessionCore.mockImplementation(
      async (opts: { sessionId: string }) => ({
        kind: 'restored',
        session: { sessionId: opts.sessionId, clientId: 'batch-client' },
      }),
    );
  });

  it('runs a 6-session batch with concurrency capped at 3 and preserves exact input order even on out-of-order completion', async () => {
    const fixture = makeFixture();
    const sessionIds = Array.from({ length: 6 }, () => randomUUID());
    for (const sid of sessionIds) {
      fixture.seed(sid);
    }

    const gates = new Map<string, Deferred<void>>(
      sessionIds.map((sid) => [sid, createDeferred()]),
    );
    const started: string[] = [];
    let active = 0;
    let peak = 0;

    restoreMocks.restoreSessionCore.mockImplementation(
      async (opts: { sessionId: string }) => {
        active += 1;
        peak = Math.max(peak, active);
        started.push(opts.sessionId);
        try {
          await gates.get(opts.sessionId)!.promise;
          return {
            kind: 'restored',
            session: { sessionId: opts.sessionId, clientId: 'batch-client' },
          };
        } finally {
          active -= 1;
        }
      },
    );

    const pending = request(fixture.app)
      .post('/sessions/recovery/continue')
      .send({
        sessions: sessionIds.map((sessionId) => ({
          workspace: fixture.runtime.workspaceId,
          sessionId,
        })),
      })
      .then((res) => res);

    await vi.waitFor(() => expect(started).toHaveLength(3));
    expect(peak).toBe(RESTART_RECOVERY_CONTINUE_CONCURRENCY);
    expect(active).toBe(3);

    // Release first wave strictly in reverse order (2, 1, 0) so completion
    // order diverges from input order.
    gates.get(started[2]!)!.resolve();
    gates.get(started[1]!)!.resolve();
    gates.get(started[0]!)!.resolve();

    await vi.waitFor(() => expect(started).toHaveLength(6));
    expect(peak).toBe(RESTART_RECOVERY_CONTINUE_CONCURRENCY);

    // Release second wave in reverse order as well.
    gates.get(started[5]!)!.resolve();
    gates.get(started[4]!)!.resolve();
    gates.get(started[3]!)!.resolve();

    const response = await pending;
    expect(response.status).toBe(200);
    expect(
      response.body.results.map((r: { sessionId: string }) => r.sessionId),
    ).toEqual(sessionIds);
    expect(
      response.body.results.every(
        (r: { status: string }) => r.status === 'accepted',
      ),
    ).toBe(true);
    expect(peak).toBe(3);
  });

  it('isolates per-session failures across concurrent workers while preserving order', async () => {
    const fixture = makeFixture();
    const s0 = randomUUID();
    const s1 = randomUUID();
    const s2 = randomUUID();
    const s3 = randomUUID();
    const s4 = randomUUID();
    const s5 = randomUUID();
    for (const sid of [s0, s1, s2, s3, s5]) {
      fixture.seed(sid);
    }

    restoreMocks.restoreSessionCore.mockImplementation(
      async (opts: { sessionId: string }) => {
        if (opts.sessionId === s1) {
          throw new Error('transient boom');
        }
        if (opts.sessionId === s3) {
          throw {
            code: -32011,
            message: 'Transcript snapshot exceeds 1 GiB limit',
            data: { errorKind: 'transcript_too_large', sessionId: s3 },
          };
        }
        return {
          kind: 'restored',
          session: { sessionId: opts.sessionId, clientId: 'batch-client' },
        };
      },
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send({
        sessions: [
          { workspace: fixture.runtime.workspaceId, sessionId: s0 },
          { workspace: fixture.runtime.workspaceId, sessionId: s1 },
          { workspace: fixture.runtime.workspaceId, sessionId: s2 },
          { workspace: fixture.runtime.workspaceId, sessionId: s3 },
          { workspace: '/missing/workspace', sessionId: s4 },
          { workspace: fixture.runtime.workspaceId, sessionId: s5 },
        ],
      });

    expect(response.status).toBe(200);
    expect(response.body.results).toEqual([
      expect.objectContaining({ sessionId: s0, status: 'accepted' }),
      expect.objectContaining({
        sessionId: s1,
        status: 'error',
        code: 'continue_failed',
      }),
      expect.objectContaining({ sessionId: s2, status: 'accepted' }),
      expect.objectContaining({
        sessionId: s3,
        status: 'error',
        code: 'continue_failed',
      }),
      expect.objectContaining({
        sessionId: s4,
        status: 'error',
        code: 'workspace_not_found',
      }),
      expect.objectContaining({ sessionId: s5, status: 'accepted' }),
    ]);
  });

  it('serializes duplicate sessionId entries within a batch while allowing distinct sessions to run concurrently', async () => {
    const fixture = makeFixture();
    const dupId = randomUUID();
    const otherId = randomUUID();
    fixture.seed(dupId);
    fixture.seed(otherId);

    let dupActive = 0;
    let dupOverlap = false;
    let otherRanWhileDupInFlight = false;
    const dupFirstEntered = createDeferred<void>();
    const releaseDupFirst = createDeferred<void>();
    let dupCalls = 0;

    restoreMocks.restoreSessionCore.mockImplementation(
      async (opts: { sessionId: string }) => {
        if (opts.sessionId === dupId) {
          dupCalls += 1;
          dupActive += 1;
          if (dupActive > 1) dupOverlap = true;
          try {
            if (dupCalls === 1) {
              dupFirstEntered.resolve();
              await releaseDupFirst.promise;
            }
            throw {
              code: -32011,
              message: 'Transcript too large',
              data: { errorKind: 'transcript_too_large', sessionId: dupId },
            };
          } finally {
            dupActive -= 1;
          }
        }
        await dupFirstEntered.promise;
        if (dupActive === 1) otherRanWhileDupInFlight = true;
        releaseDupFirst.resolve();
        return {
          kind: 'restored',
          session: { sessionId: otherId, clientId: 'batch-client' },
        };
      },
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send({
        sessions: [
          { workspace: fixture.runtime.workspaceId, sessionId: dupId },
          { workspace: fixture.runtime.workspaceId, sessionId: dupId },
          { workspace: fixture.runtime.workspaceId, sessionId: otherId },
        ],
      });

    expect(response.status).toBe(200);
    expect(dupOverlap).toBe(false);
    expect(otherRanWhileDupInFlight).toBe(true);
    // Second duplicate entry saw the permanent -32011 recorded by the first and
    // short-circuited without calling restoreSessionCore a second time.
    expect(dupCalls).toBe(1);
    expect(response.body.results).toEqual([
      expect.objectContaining({
        sessionId: dupId,
        status: 'error',
        code: 'continue_failed',
      }),
      expect.objectContaining({
        sessionId: dupId,
        status: 'error',
        code: 'continue_failed',
      }),
      expect.objectContaining({ sessionId: otherId, status: 'accepted' }),
    ]);
  });

  it('short-circuits repeated permanent -32011 failures on unchanged fingerprint and invalidates on size, mtime, or inode change', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    const transcriptPath = fixture.seed(sessionId, 'oversized-initial-payload');

    restoreMocks.restoreSessionCore.mockRejectedValueOnce({
      code: -32011,
      message: 'Transcript snapshot exceeds 1 GiB ceiling',
      data: {
        errorKind: 'transcript_too_large',
        sessionId,
      },
    });

    const first = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send({
        sessions: [{ workspace: fixture.runtime.workspaceId, sessionId }],
      });
    expect(first.body.results[0]).toMatchObject({
      status: 'error',
      code: 'continue_failed',
    });
    expect(restoreMocks.restoreSessionCore).toHaveBeenCalledTimes(1);
    expect(fixture.daemonLog.error).toHaveBeenCalledTimes(1);

    // Repeat click while file is unchanged -> short-circuits immediately.
    const second = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send({
        sessions: [{ workspace: fixture.runtime.workspaceId, sessionId }],
      });
    expect(second.body.results[0]).toMatchObject({
      status: 'error',
      code: 'continue_failed',
    });
    expect(restoreMocks.restoreSessionCore).toHaveBeenCalledTimes(1);
    expect(fixture.daemonLog.error).toHaveBeenCalledTimes(1);
    expect(fixture.daemonLog.info).toHaveBeenCalledWith(
      'restart recovery continue short-circuited cached permanent transcript failure',
      expect.objectContaining({
        route: 'POST /sessions/recovery/continue',
        workspaceId: fixture.runtime.workspaceId,
        sessionId,
        code: -32011,
        errorKind: 'transcript_too_large',
        snapshotSize: expect.any(Number),
      }),
    );

    // Touch mtime only (same size & inode) -> cache invalidates and retries.
    const future = new Date(Date.now() + 5000);
    utimesSync(transcriptPath, future, future);
    restoreMocks.restoreSessionCore.mockRejectedValueOnce({
      code: -32011,
      message: 'Still oversized',
      data: {
        errorKind: 'transcript_too_large',
        dimension: 'snapshot',
        sessionId,
      },
    });
    const third = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send({
        sessions: [{ workspace: fixture.runtime.workspaceId, sessionId }],
      });
    expect(third.body.results[0]).toMatchObject({
      status: 'error',
      code: 'continue_failed',
    });
    expect(restoreMocks.restoreSessionCore).toHaveBeenCalledTimes(2);

    // Simulate PR #20463 atomic compaction (new inode + smaller size + new mtime).
    const compactTmp = `${transcriptPath}.compact.tmp`;
    writeFileSync(
      compactTmp,
      `${JSON.stringify({
        uuid: `u-${sessionId}`,
        parentUuid: null,
        sessionId,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: fixture.workspaceDir,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'slim' }] },
      })}\n`,
      'utf8',
    );
    renameSync(compactTmp, transcriptPath);
    restoreMocks.restoreSessionCore.mockResolvedValueOnce({
      kind: 'restored',
      session: { sessionId, clientId: 'batch-client' },
    });

    const fourth = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send({
        sessions: [{ workspace: fixture.runtime.workspaceId, sessionId }],
      });
    expect(fourth.body.results[0]).toMatchObject({
      status: 'accepted',
      kind: 'interrupted_prompt',
    });
    expect(restoreMocks.restoreSessionCore).toHaveBeenCalledTimes(3);
  });

  it('short-circuits exhausted bounded-page -32012 failures without repeating the 2-attempt dance', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    fixture.seed(sessionId);

    restoreMocks.restoreSessionCore.mockRejectedValue({
      code: -32012,
      message: 'Transcript page exceeds 32 MiB budget',
      data: {
        errorKind: 'transcript_page_too_large',
        reason: 'bytes',
        sessionId,
      },
    });

    const first = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send({
        sessions: [{ workspace: fixture.runtime.workspaceId, sessionId }],
      });
    expect(first.body.results[0]).toMatchObject({
      status: 'error',
      code: 'continue_failed',
    });
    expect(restoreMocks.restoreSessionCore).toHaveBeenCalledTimes(2);
    expect(restoreMocks.restoreSessionCore.mock.calls[1]![0]).toMatchObject({
      historyPageSize: SESSION_TRANSCRIPT_DEFAULT_LIMIT,
    });

    const second = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send({
        sessions: [{ workspace: fixture.runtime.workspaceId, sessionId }],
      });
    expect(second.body.results[0]).toMatchObject({
      status: 'error',
      code: 'continue_failed',
    });
    expect(restoreMocks.restoreSessionCore).toHaveBeenCalledTimes(2);
  });

  it('never caches transient retryable -32011, session_not_found, RestoreInProgressError, or generic errors', async () => {
    const cases: unknown[] = [
      {
        code: -32011,
        message: 'Transient heap pressure',
        data: {
          errorKind: 'transcript_too_large',
          dimension: 'index',
          retryable: true,
        },
      },
      {
        code: -32011,
        message: 'Not found',
        data: { errorKind: 'session_not_found' },
      },
      new RestoreInProgressError('s', 'load', 'load', { retryAfterSeconds: 3 }),
      new Error('transient io failure'),
    ];

    for (const err of cases) {
      const fixture = makeFixture();
      const sessionId = randomUUID();
      fixture.seed(sessionId);
      restoreMocks.restoreSessionCore.mockReset();
      restoreMocks.restoreSessionCore
        .mockRejectedValueOnce(err)
        .mockResolvedValueOnce({
          kind: 'restored',
          session: { sessionId, clientId: 'batch-client' },
        });

      const first = await request(fixture.app)
        .post('/sessions/recovery/continue')
        .send({
          sessions: [{ workspace: fixture.runtime.workspaceId, sessionId }],
        });
      expect(first.body.results[0].status).toBe('error');

      const second = await request(fixture.app)
        .post('/sessions/recovery/continue')
        .send({
          sessions: [{ workspace: fixture.runtime.workspaceId, sessionId }],
        });
      expect(second.body.results[0]).toMatchObject({ status: 'accepted' });
      expect(restoreMocks.restoreSessionCore).toHaveBeenCalledTimes(2);
    }
  });

  it('binds recorded failures to the pre-attempt fingerprint so concurrent compaction is never poisoned', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    const transcriptPath = fixture.seed(
      sessionId,
      'pre-compaction-large-content',
    );

    restoreMocks.restoreSessionCore.mockImplementationOnce(async () => {
      // File gets compacted and atomically swapped while the old restore fails.
      const tmp = `${transcriptPath}.new`;
      writeFileSync(
        tmp,
        `${JSON.stringify({
          uuid: `u-${sessionId}`,
          parentUuid: null,
          sessionId,
          timestamp: new Date().toISOString(),
          type: 'user',
          cwd: fixture.workspaceDir,
          version: '1.0.0',
          message: { role: 'user', parts: [{ text: 'ok' }] },
        })}\n`,
        'utf8',
      );
      renameSync(tmp, transcriptPath);
      throw {
        code: -32011,
        message: 'Old snapshot too large',
        data: { errorKind: 'transcript_too_large', sessionId },
      };
    });

    const first = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send({
        sessions: [{ workspace: fixture.runtime.workspaceId, sessionId }],
      });
    expect(first.body.results[0]).toMatchObject({
      status: 'error',
      code: 'continue_failed',
    });

    restoreMocks.restoreSessionCore.mockResolvedValueOnce({
      kind: 'restored',
      session: { sessionId, clientId: 'batch-client' },
    });
    const second = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send({
        sessions: [{ workspace: fixture.runtime.workspaceId, sessionId }],
      });
    expect(second.body.results[0]).toMatchObject({ status: 'accepted' });
    expect(restoreMocks.restoreSessionCore).toHaveBeenCalledTimes(2);
  });

  it('stops dispatching queued sessions when AbortSignal aborts mid-batch', async () => {
    const controller = new AbortController();
    const started: string[] = [];
    const gate = createDeferred<void>();

    const batchPromise = runRestartRecoveryContinueBatch(
      [
        { sessionId: 's1' },
        { sessionId: 's2' },
        { sessionId: 's3' },
        { sessionId: 's4' },
        { sessionId: 's5' },
      ],
      async (item) => {
        started.push(item.sessionId);
        await gate.promise;
        return item.sessionId;
      },
      { concurrency: 2, signal: controller.signal },
    );

    await vi.waitFor(() => expect(started).toEqual(['s1', 's2']));
    controller.abort();
    gate.resolve();

    const results = await batchPromise;
    expect(results).toBeUndefined();
    expect(started).toEqual(['s1', 's2']);
  });

  it('propagates HTTP client disconnect to in-flight isCancelled and prevents queued sessions from starting', async () => {
    const fixture = makeFixture();
    const sessionIds = Array.from({ length: 6 }, () => randomUUID());
    for (const sid of sessionIds) {
      fixture.seed(sid);
    }

    const started: string[] = [];
    const cancelledChecks: Array<() => boolean> = [];
    const releaseInFlight = createDeferred<void>();

    restoreMocks.restoreSessionCore.mockImplementation(
      async (opts: { sessionId: string; isCancelled: () => boolean }) => {
        started.push(opts.sessionId);
        cancelledChecks.push(opts.isCancelled);
        await releaseInFlight.promise;
        if (opts.isCancelled()) {
          return { kind: 'cancelled' };
        }
        return {
          kind: 'restored',
          session: { sessionId: opts.sessionId, clientId: 'batch-client' },
        };
      },
    );

    const server = createServer(fixture.app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const body = JSON.stringify({
        sessions: sessionIds.map((sessionId) => ({
          workspace: fixture.runtime.workspaceId,
          sessionId,
        })),
      });
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/sessions/recovery/continue',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      });
      req.on('error', () => {});
      req.end(body);

      await vi.waitFor(() => expect(started).toHaveLength(3));
      expect(cancelledChecks.every((fn) => fn() === false)).toBe(true);

      req.destroy();

      await vi.waitFor(() =>
        expect(cancelledChecks.every((fn) => fn() === true)).toBe(true),
      );
      releaseInFlight.resolve();
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(started).toHaveLength(3);
      expect(fixture.bridge.continueSession).not.toHaveBeenCalled();
    } finally {
      releaseInFlight.resolve();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('evicts oldest entries at LRU capacity, ignores symlinks, and classifies in-process errors accurately', async () => {
    const cache = new RecoveryContinuePermanentFailureCache(2);
    const fp = (filePath: string, size = 100) => ({
      filePath,
      dev: 1,
      ino: 2,
      size,
      mtimeMs: 1000,
    });
    cache.record('s1', fp('/a'), {
      code: -32011,
      errorKind: 'transcript_too_large',
    });
    cache.record('s2', fp('/b'), {
      code: -32011,
      errorKind: 'transcript_too_large',
    });
    // Touch s1 so s2 becomes least-recently-used.
    expect(cache.lookup('s1', fp('/a'))).toBeDefined();
    cache.record('s3', fp('/c'), {
      code: -32011,
      errorKind: 'transcript_too_large',
    });
    expect(cache.size).toBe(2);
    expect(cache.lookup('s2', fp('/b'))).toBeUndefined();
    expect(cache.lookup('s1', fp('/a'))).toBeDefined();
    expect(cache.lookup('s3', fp('/c'))).toBeDefined();

    // Symlinks fail open (never fingerprinted/cached).
    const dir = mkdtempSync(path.join(tmpdir(), 'recovery-fp-symlink-'));
    roots.push(dir);
    const target = path.join(dir, 'target.jsonl');
    const link = path.join(dir, 'link.jsonl');
    writeFileSync(target, '{}\n', 'utf8');
    symlinkSync(target, link);
    expect(await readRecoveryTranscriptFingerprint(target)).toBeDefined();
    expect(await readRecoveryTranscriptFingerprint(link)).toBeUndefined();

    // In-process error classifier boundaries.
    expect(
      isPermanentRecoveryTranscriptFailure(
        new SessionTranscriptTooLargeError('s1', 2_000_000_000, 1_000_000_000),
      ),
    ).toEqual({ errorKind: 'transcript_too_large' });
    expect(
      isPermanentRecoveryTranscriptFailure(
        new SessionTranscriptTooLargeError('s1', 2_000_000_000, 1_000_000_000, {
          retryable: true,
        }),
      ),
    ).toBeUndefined();
    expect(
      isPermanentRecoveryTranscriptFailure(
        new SessionTranscriptTooLargeError('s1', 300_000_000, 256_000_000, {
          dimension: 'replay',
        }),
      ),
    ).toBeUndefined();
  });
});
