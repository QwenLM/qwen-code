/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import express, { type Response } from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { AtomicWriteFileOptions } from '@qwen-code/qwen-code-core/atomicFileWrite';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  flushWorkspaceInputHistoryWritesForTesting,
  resetPendingInputHistoryEchoesForTesting,
} from '../workspace-input-history.js';
import { registerWorkspaceInputHistoryRoutes } from './workspace-input-history.js';

interface AtomicWriteCall {
  filePath: string;
  options: AtomicWriteFileOptions | undefined;
}

const atomicWriteGate = vi.hoisted(() => ({
  calls: [] as AtomicWriteCall[],
  nextGates: [] as Array<{
    started: () => void;
    gate: Promise<void>;
    rejectWith?: Error;
  }>,
  defaultRejectWith: undefined as Error | undefined,
}));

vi.mock('@qwen-code/qwen-code-core/atomicFileWrite', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/qwen-code-core/atomicFileWrite')
    >();
  return {
    ...actual,
    atomicWriteFile: async (
      filePath: string,
      data: string | Buffer,
      options?: AtomicWriteFileOptions,
    ) => {
      atomicWriteGate.calls.push({ filePath, options });
      const scripted = atomicWriteGate.nextGates.shift();
      if (scripted) {
        scripted.started();
        await scripted.gate;
        if (scripted.rejectWith) {
          throw scripted.rejectWith;
        }
      } else if (atomicWriteGate.defaultRejectWith) {
        throw atomicWriteGate.defaultRejectWith;
      }
      return actual.atomicWriteFile(filePath, data, options);
    },
  };
});

import { registerSessionRoutes } from './session.js';

const tmpRoot = realpathSync(
  mkdtempSync(path.join(tmpdir(), 'session-prompt-history-decoupling-')),
);
afterAll(async () => {
  await flushWorkspaceInputHistoryWritesForTesting();
  rmSync(tmpRoot, { recursive: true, force: true });
});

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeHarness(opts?: {
  sendPromptImpl?: (
    id: string,
    body: unknown,
    signal?: AbortSignal,
    context?: { onPromptAdmitted?: () => void },
  ) => Promise<{ stopReason: string }>;
  onHistoryPostEntered?: () => void;
  onHistoryPatchEntered?: () => void;
  onHistoryDeleteEntered?: () => void;
}) {
  const workspaceDir = path.join(tmpRoot, randomUUID());
  const runtimeBaseDir = path.join(tmpRoot, randomUUID());
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(runtimeBaseDir, { recursive: true });
  const sessionId = randomUUID();
  const warn = vi.fn();
  const daemonLog = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
  } as unknown as DaemonLogger;

  const bridge = {
    getSessionSummary: vi.fn((requestedId: string) => {
      if (requestedId === sessionId) {
        return {
          sessionId,
          attached: true,
          hasActivePrompt: false,
          currentCwd: workspaceDir,
          lastEventId: 1,
          eventEpoch: 'epoch-1',
        };
      }
      throw new SessionNotFoundError(requestedId);
    }),
    getMidTurnMessages: vi.fn(() => ({
      messages: [],
      settledMessageIds: [],
      promotedMessageIds: [],
    })),
    enqueueMidTurnMessage: vi.fn(
      (_id: string, _text: string, _ctx?: unknown, messageId?: string) => ({
        accepted: true,
        messageId: messageId ?? 'mid-turn-1',
      }),
    ),
    getSessionLastEventId: vi.fn(() => 2),
    getSessionEventEpoch: vi.fn(() => 'epoch-1'),
    getSessionMetadata: vi.fn(() => ({})),
    sendPrompt: vi.fn(
      opts?.sendPromptImpl ??
        ((
          _id: string,
          _body: unknown,
          _signal?: AbortSignal,
          context?: { onPromptAdmitted?: () => void },
        ) => {
          context?.onPromptAdmitted?.();
          return Promise.resolve({ stopReason: 'end_turn' });
        }),
    ),
    getPromptReceipt: vi.fn(() => undefined),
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

  const app = express();
  app.use(express.json());
  const workspaceRegistry = createWorkspaceRegistry([runtime]);
  registerSessionRoutes(app, {
    boundWorkspace: workspaceDir,
    bridge,
    workspaceRegistry,
    archiveCoordinator: {
      runSharedMany: async (_sessionIds, fn) => await fn(),
    } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
    mutate: () => (_req, _res, next) => next(),
    sendBridgeError: (res: Response, err: unknown) => {
      res.status(500).json({
        error: 'test bridge error',
        detail:
          err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      });
    },
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
    daemonLog,
  });
  registerWorkspaceInputHistoryRoutes(app, {
    boundWorkspace: workspaceDir,
    workspaceRegistry,
    mutate: () => (_req, _res, next) => next(),
    safeBody: (req) => {
      if (req.method === 'POST') {
        opts?.onHistoryPostEntered?.();
      } else if (req.method === 'PATCH') {
        opts?.onHistoryPatchEntered?.();
      } else if (req.method === 'DELETE') {
        opts?.onHistoryDeleteEntered?.();
      }
      return req.body && typeof req.body === 'object'
        ? (req.body as Record<string, unknown>)
        : {};
    },
  });

  const historyFile = path.join(
    new Storage(workspaceDir, runtimeBaseDir).getProjectTempDir(),
    'input_history.json',
  );

  return { app, sessionId, warn, workspaceDir, historyFile };
}

describe('POST /session/:id/prompt input-history 202 decoupling', () => {
  beforeEach(async () => {
    await flushWorkspaceInputHistoryWritesForTesting();
    resetPendingInputHistoryEchoesForTesting();
    atomicWriteGate.calls = [];
    atomicWriteGate.nextGates = [];
    atomicWriteGate.defaultRejectWith = undefined;
  });

  it('returns 202 immediately while disk write is blocked, serves read-your-own-writes immediately, and flushes without fsync', async () => {
    const { app, sessionId, historyFile } = makeHarness();
    const initial = await request(app).get(
      '/workspace/input-history?kind=prompt',
    );
    expect(initial.status).toBe(200);
    expect(initial.body.entries).toEqual([]);
    const initialEtag = initial.headers['etag'] as string;

    const writeStarted = createDeferred();
    const releaseWrite = createDeferred();
    atomicWriteGate.nextGates.push({
      started: writeStarted.resolve,
      gate: releaseWrite.promise,
    });

    try {
      const res = await request(app)
        .post(`/session/${sessionId}/prompt`)
        .send({ prompt: [{ type: 'text', text: 'fast 202 prompt' }] });
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ promptId: expect.any(String) });

      await writeStarted.promise;
      // Disk file has not landed yet because atomicWriteFile is still gated.
      await expect(fsp.access(historyFile)).rejects.toThrow();

      // Both unconditional and conditional GET see the newly admitted prompt
      // immediately without waiting for the slow disk write.
      const immediate = await request(app).get(
        '/workspace/input-history?kind=prompt',
      );
      expect(immediate.status).toBe(200);
      expect(immediate.body.entries).toEqual(['fast 202 prompt']);
      expect(immediate.body.items).toEqual([
        expect.objectContaining({ text: 'fast 202 prompt', count: 1 }),
      ]);

      const conditionalMiss = await request(app)
        .get('/workspace/input-history?kind=prompt')
        .set('If-None-Match', initialEtag);
      expect(conditionalMiss.status).toBe(200);
      expect(conditionalMiss.body.entries).toEqual(['fast 202 prompt']);

      const conditionalHit = await request(app)
        .get('/workspace/input-history?kind=prompt')
        .set('If-None-Match', immediate.headers['etag'] as string);
      expect(conditionalHit.status).toBe(304);
    } finally {
      releaseWrite.resolve();
    }

    await flushWorkspaceInputHistoryWritesForTesting();
    const persisted = JSON.parse(await fsp.readFile(historyFile, 'utf8'));
    expect(persisted).toMatchObject({
      version: 2,
      items: [expect.objectContaining({ text: 'fast 202 prompt', count: 1 })],
    });
    expect(atomicWriteGate.calls).toHaveLength(1);
    expect(atomicWriteGate.calls[0]?.options).toEqual({
      mode: 0o600,
      forceMode: true,
      flush: false,
    });
  });

  it('preserves order, deduplication, pinning, and 5s cross-source echo while a disk write is in flight', async () => {
    const clientEchoEntered = createDeferred();
    const { app, sessionId, historyFile } = makeHarness({
      onHistoryPostEntered: clientEchoEntered.resolve,
    });

    // Seed an existing pinned entry on disk first.
    await request(app)
      .patch('/workspace/input-history')
      .send({ kind: 'prompt', entry: 'pinned-cmd', pinned: true })
      .expect(200);

    const writeStarted = createDeferred();
    const releaseWrite = createDeferred();
    atomicWriteGate.nextGates.push({
      started: writeStarted.resolve,
      gate: releaseWrite.promise,
    });

    let clientEchoPromise: Promise<request.Response>;
    try {
      await request(app)
        .post(`/session/${sessionId}/prompt`)
        .send({ prompt: [{ type: 'text', text: '/review --effort high' }] })
        .expect(202);
      await writeStarted.promise;

      // Queue a second prompt and a client echo while the first write is still
      // blocked on disk.
      await request(app)
        .post(`/session/${sessionId}/prompt`)
        .send({ prompt: [{ type: 'text', text: 'pinned-cmd' }] })
        .expect(202);

      clientEchoPromise = request(app)
        .post('/workspace/input-history')
        .send({ kind: 'prompt', entry: '/review --effort high' })
        .then((r) => r);

      await clientEchoEntered.promise;
      const snap = await request(app).get(
        '/workspace/input-history?kind=prompt',
      );
      expect(snap.status).toBe(200);
      expect(snap.body.entries).toEqual([
        '/review --effort high',
        'pinned-cmd',
      ]);
      const reviewItem = snap.body.items.find(
        (i: { text: string }) => i.text === '/review --effort high',
      );
      const pinnedItem = snap.body.items.find(
        (i: { text: string }) => i.text === 'pinned-cmd',
      );
      expect(reviewItem?.count).toBe(1);
      expect(pinnedItem).toMatchObject({
        text: 'pinned-cmd',
        count: 1,
        pinned: true,
      });
    } finally {
      releaseWrite.resolve();
    }

    const clientEcho = await clientEchoPromise!;
    expect(clientEcho.status).toBe(200);
    expect(
      clientEcho.body.items.find(
        (i: { text: string }) => i.text === '/review --effort high',
      )?.count,
    ).toBe(1);

    await flushWorkspaceInputHistoryWritesForTesting();
    const persisted = JSON.parse(await fsp.readFile(historyFile, 'utf8'));
    expect(persisted.items.map((i: { text: string }) => i.text)).toEqual([
      '/review --effort high',
      'pinned-cmd',
    ]);
    expect(
      persisted.items.find(
        (i: { text: string }) => i.text === '/review --effort high',
      )?.count,
    ).toBe(1);
    expect(
      persisted.items.find((i: { text: string }) => i.text === 'pinned-cmd')
        ?.pinned,
    ).toBe(true);
  });

  it('logs warn without unhandledRejection on background write failure, rolls back in-memory state, and lets queued client writes succeed', async () => {
    const { app, sessionId, warn, historyFile } = makeHarness();

    await request(app)
      .post('/workspace/input-history')
      .send({ kind: 'prompt', entry: 'existing-on-disk' })
      .expect(200);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    const writeStarted = createDeferred();
    const releaseWrite = createDeferred();
    atomicWriteGate.nextGates.push({
      started: writeStarted.resolve,
      gate: releaseWrite.promise,
      rejectWith: new Error('ENOSPC simulated'),
    });

    try {
      const res = await request(app)
        .post(`/session/${sessionId}/prompt`)
        .send({ prompt: [{ type: 'text', text: '/slash-fail-first' }] });
      expect(res.status).toBe(202);
      await writeStarted.promise;

      // Release the failing write while no follow-up is queued: memory reverts
      // to the authoritative on-disk snapshot.
      releaseWrite.resolve();
      await vi.waitFor(() => {
        expect(warn).toHaveBeenCalledWith(
          'failed to record workspace input history',
          expect.objectContaining({
            sessionId,
            kind: 'prompt',
            error: 'ENOSPC simulated',
          }),
        );
      });
      await flushWorkspaceInputHistoryWritesForTesting();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);

      const afterFailure = await request(app).get(
        '/workspace/input-history?kind=prompt',
      );
      expect(afterFailure.status).toBe(200);
      expect(afterFailure.body.entries).toEqual(['existing-on-disk']);

      // Because the failed session write did not commit its echo token, a
      // subsequent client write for the same slash command must succeed cleanly
      // instead of being silently swallowed as an echo.
      const clientRetry = await request(app)
        .post('/workspace/input-history')
        .send({ kind: 'prompt', entry: '/slash-fail-first' });
      expect(clientRetry.status).toBe(200);
      expect(clientRetry.body.entries).toEqual([
        'existing-on-disk',
        '/slash-fail-first',
      ]);
      const persisted = JSON.parse(await fsp.readFile(historyFile, 'utf8'));
      expect(persisted.items.map((i: { text: string }) => i.text)).toEqual([
        'existing-on-disk',
        '/slash-fail-first',
      ]);
    } finally {
      releaseWrite.resolve();
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('persists an already-queued client write when the in-flight session write fails for the same text', async () => {
    const clientPostEntered = createDeferred();
    const { app, sessionId, warn, historyFile } = makeHarness({
      onHistoryPostEntered: clientPostEntered.resolve,
    });

    const writeStarted = createDeferred();
    const releaseWrite = createDeferred();
    atomicWriteGate.nextGates.push({
      started: writeStarted.resolve,
      gate: releaseWrite.promise,
      rejectWith: new Error('transient disk error'),
    });

    let clientWritePromise: Promise<request.Response>;
    try {
      await request(app)
        .post(`/session/${sessionId}/prompt`)
        .send({ prompt: [{ type: 'text', text: '/concurrent-slash' }] })
        .expect(202);
      await writeStarted.promise;

      // Queue the client leg while the failing session write is still in flight.
      clientWritePromise = request(app)
        .post('/workspace/input-history')
        .send({ kind: 'prompt', entry: '/concurrent-slash' })
        .then((r) => r);

      // `safeBody` runs synchronously right before `enqueuePromptMutation`, so
      // once it fires and yields a microtask the client op is deterministically
      // sitting in `queuedOps` before we fail the in-flight session write.
      await clientPostEntered.promise;
    } finally {
      releaseWrite.resolve();
    }

    const clientRes = await clientWritePromise!;
    expect(clientRes.status).toBe(200);
    expect(clientRes.body.entries).toEqual(['/concurrent-slash']);
    expect(clientRes.body.items).toEqual([
      expect.objectContaining({ text: '/concurrent-slash', count: 1 }),
    ]);

    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith(
        'failed to record workspace input history',
        expect.objectContaining({
          sessionId,
          kind: 'prompt',
          error: 'transient disk error',
        }),
      );
    });

    await flushWorkspaceInputHistoryWritesForTesting();
    const persisted = JSON.parse(await fsp.readFile(historyFile, 'utf8'));
    expect(persisted.items).toEqual([
      expect.objectContaining({ text: '/concurrent-slash', count: 1 }),
    ]);
  });

  it('reflects queued PATCH pin and DELETE operations immediately in GET /workspace/input-history while a disk write is in flight', async () => {
    const patchEntered = createDeferred();
    const deleteEntered = createDeferred();
    const { app, sessionId, historyFile } = makeHarness({
      onHistoryPatchEntered: patchEntered.resolve,
      onHistoryDeleteEntered: deleteEntered.resolve,
    });

    // Seed an entry on disk that will be deleted while a later write is gated.
    await request(app)
      .post('/workspace/input-history')
      .send({ kind: 'prompt', entry: 'to-be-deleted' })
      .expect(200);

    const writeStarted = createDeferred();
    const releaseWrite = createDeferred();
    atomicWriteGate.nextGates.push({
      started: writeStarted.resolve,
      gate: releaseWrite.promise,
    });

    let patchPromise: Promise<request.Response>;
    let deletePromise: Promise<request.Response>;
    try {
      await request(app)
        .post(`/session/${sessionId}/prompt`)
        .send({ prompt: [{ type: 'text', text: 'in-flight-prompt' }] })
        .expect(202);
      await writeStarted.promise;

      // Queue a PATCH pin (seeding a brand-new entry) and a DELETE (removing
      // the pre-existing entry) while the first write is still blocked on disk.
      patchPromise = request(app)
        .patch('/workspace/input-history')
        .send({ kind: 'prompt', entry: 'queued-seeded-pin', pinned: true })
        .then((r) => r);
      await patchEntered.promise;

      deletePromise = request(app)
        .delete('/workspace/input-history')
        .send({ kind: 'prompt', entry: 'to-be-deleted' })
        .then((r) => r);
      await deleteEntered.promise;

      // Yield once so both synchronous enqueuePromptMutation calls have pushed
      // into state.queuedOps before we read the optimistic projection.
      await new Promise<void>((resolve) => setImmediate(resolve));

      const immediate = await request(app).get(
        '/workspace/input-history?kind=prompt',
      );
      expect(immediate.status).toBe(200);
      expect(immediate.body.entries).toEqual([
        'queued-seeded-pin',
        'in-flight-prompt',
      ]);
      expect(
        immediate.body.items.find(
          (i: { text: string }) => i.text === 'queued-seeded-pin',
        ),
      ).toMatchObject({ text: 'queued-seeded-pin', pinned: true });
      expect(
        immediate.body.items.find(
          (i: { text: string }) => i.text === 'to-be-deleted',
        ),
      ).toBeUndefined();
    } finally {
      releaseWrite.resolve();
    }

    const [patchRes, deleteRes] = await Promise.all([
      patchPromise!,
      deletePromise!,
    ]);
    expect(patchRes.status).toBe(200);
    expect(deleteRes.status).toBe(200);

    await flushWorkspaceInputHistoryWritesForTesting();
    const persisted = JSON.parse(await fsp.readFile(historyFile, 'utf8'));
    expect(persisted.items.map((i: { text: string }) => i.text)).toEqual([
      'queued-seeded-pin',
      'in-flight-prompt',
    ]);
    expect(
      persisted.items.find(
        (i: { text: string }) => i.text === 'queued-seeded-pin',
      )?.pinned,
    ).toBe(true);
  });

  it('does not record input history on deduplicated retries or failed prompt admission', async () => {
    const { app, sessionId } = makeHarness();

    const key = `idem-${randomUUID()}`;
    await request(app)
      .post(`/session/${sessionId}/prompt`)
      .send({
        prompt: [{ type: 'text', text: 'idempotent prompt' }],
        idempotencyKey: key,
      })
      .expect(202);
    await flushWorkspaceInputHistoryWritesForTesting();

    const retry = await request(app)
      .post(`/session/${sessionId}/prompt`)
      .send({
        prompt: [{ type: 'text', text: 'idempotent prompt' }],
        idempotencyKey: key,
      })
      .expect(202);
    expect(retry.body.deduplicated).toBe(true);
    await flushWorkspaceInputHistoryWritesForTesting();

    const snap = await request(app).get('/workspace/input-history?kind=prompt');
    expect(snap.status).toBe(200);
    expect(snap.body.items).toEqual([
      expect.objectContaining({ text: 'idempotent prompt', count: 1 }),
    ]);

    // When admission throws before onPromptAdmitted, no history entry is written.
    const failingHarness = makeHarness({
      sendPromptImpl: () => {
        throw new Error('bridge rejected');
      },
    });
    await request(failingHarness.app)
      .post(`/session/${failingHarness.sessionId}/prompt`)
      .send({ prompt: [{ type: 'text', text: 'never admitted' }] })
      .expect(500);
    await flushWorkspaceInputHistoryWritesForTesting();

    const failedSnap = await request(failingHarness.app).get(
      '/workspace/input-history?kind=prompt',
    );
    expect(failedSnap.status).toBe(200);
    expect(failedSnap.body.entries).toEqual([]);
  });

  it('flushWorkspaceInputHistoryWritesForTesting(workspaceCwd) waits for writes under a custom runtime base dir without blocking sibling workspaces', async () => {
    const wsA = makeHarness();
    const wsB = makeHarness();

    const writeStarted = createDeferred();
    const releaseWrite = createDeferred();
    atomicWriteGate.nextGates.push({
      started: writeStarted.resolve,
      gate: releaseWrite.promise,
    });

    try {
      await request(wsA.app)
        .post(`/session/${wsA.sessionId}/prompt`)
        .send({ prompt: [{ type: 'text', text: 'custom-runtime-a' }] })
        .expect(202);

      await writeStarted.promise;

      // Flushing an unrelated workspace resolves immediately even while wsA is gated.
      await flushWorkspaceInputHistoryWritesForTesting(wsB.workspaceDir);

      // Flushing wsA by workspaceCwd must remain pending until wsA's write finishes,
      // even though this call runs outside wsA's custom sessionRuntimeBaseDir context.
      let flushedA = false;
      const flushAPromise = flushWorkspaceInputHistoryWritesForTesting(
        wsA.workspaceDir,
      ).then(() => {
        flushedA = true;
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(flushedA).toBe(false);

      releaseWrite.resolve();
      await flushAPromise;
      expect(flushedA).toBe(true);

      const persisted = JSON.parse(await fsp.readFile(wsA.historyFile, 'utf8'));
      expect(persisted.items).toEqual([
        expect.objectContaining({ text: 'custom-runtime-a', count: 1 }),
      ]);
    } finally {
      releaseWrite.resolve();
    }
  });
});
