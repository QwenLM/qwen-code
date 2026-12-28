/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import express, { type Response } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatRecord } from '@qwen-code/qwen-code-core';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  appendPromptLedgerRecord,
  isPromptLedgerRecoveryDismissedRecord,
  readPromptLedgerEntriesAsync,
  readPromptLedgerRecordsAsync,
  type PromptLedgerRecord,
} from '@qwen-code/acp-bridge/promptLedger';
import {
  SessionArchivingError,
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import { DaemonDrainingError } from '../server/session-archive.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';
import { RestartRecoveryCache } from '../restart-recovery-cache.js';
import { readRestartRecoveryState } from '../restart-recovery-scan.js';
import { createVirtualSubagentSessionId } from '../virtual-subagent-sessions.js';
import { registerSessionRoutes } from './session.js';

const appendDismissObserver = vi.hoisted(() => ({
  onCall: undefined as ((ledgerPath: string) => void) | undefined,
}));

vi.mock('@qwen-code/acp-bridge/promptLedger', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/acp-bridge/promptLedger')>();
  return {
    ...actual,
    appendPromptLedgerRecoveryDismissed: (
      ...args: Parameters<typeof actual.appendPromptLedgerRecoveryDismissed>
    ) => {
      appendDismissObserver.onCall?.(args[0]);
      actual.appendPromptLedgerRecoveryDismissed(...args);
    },
  };
});

const roots: string[] = [];

afterEach(() => {
  appendDismissObserver.onCall = undefined;
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function inFlight(promptId: string, at: number): PromptLedgerRecord {
  return { v: 1, promptId, state: 'in_flight', at };
}

function terminal(
  promptId: string,
  at: number,
  outcome: 'completed' | 'error' | 'interrupted',
  code?: string,
): PromptLedgerRecord {
  return {
    v: 1,
    promptId,
    terminal: outcome,
    ...(code !== undefined ? { code } : {}),
    at,
  };
}

interface Fixture {
  runtime: WorkspaceRuntime;
  primaryRuntime?: WorkspaceRuntime;
  primaryBridge?: AcpSessionBridge;
  app: express.Express;
  registry: ReturnType<typeof createWorkspaceRegistry>;
  sessionService: SessionService;
  archiveRunShared: ReturnType<typeof vi.fn>;
  lockDepth: () => number;
  daemonLogError: ReturnType<typeof vi.fn>;
  seed(
    sessionId: string,
    records: readonly PromptLedgerRecord[],
    options?: {
      cwd?: string;
      sourceType?: string;
      tornTranscript?: boolean;
      archiveState?: 'active' | 'archived';
    },
  ): void;
}

function makeFixture(
  options: { trusted?: boolean; primary?: boolean } = {},
): Fixture {
  const { trusted = true, primary = true } = options;
  const root = mkdtempSync(
    path.join(tmpdir(), 'session-restart-recovery-dismiss-'),
  );
  roots.push(root);
  const workspaceDir = path.join(root, 'workspace');
  const runtimeBaseDir = path.join(root, 'runtime');
  mkdirSync(workspaceDir, { recursive: true });
  const runtime = {
    workspaceId: randomUUID(),
    workspaceCwd: workspaceDir,
    sessionRuntimeBaseDir: runtimeBaseDir,
    primary,
    trusted,
    bridge: {
      getSessionSummary: vi.fn(() => {
        throw new SessionNotFoundError('cold');
      }),
    } as unknown as AcpSessionBridge,
    routeFileSystemFactory: {
      forRequest: vi.fn(),
      assertCanWrite: vi.fn(),
    } as WorkspaceFileSystemFactory,
  } as WorkspaceRuntime;
  const sessionService = new SessionService(workspaceDir, { runtimeBaseDir });
  const primaryBridge = {
    getSessionSummary: vi.fn(() => {
      throw new SessionNotFoundError('cold');
    }),
  } as unknown as AcpSessionBridge;
  const primaryRuntime = {
    ...runtime,
    workspaceId: randomUUID(),
    workspaceCwd: path.join(root, 'primary'),
    primary: true as const,
    bridge: primaryBridge,
  };
  const registry = createWorkspaceRegistry(
    primary ? [runtime] : [primaryRuntime, runtime],
  );
  let lockDepth = 0;
  const archiveRunShared = vi.fn(
    async (_sessionIds: readonly string[], fn: () => Promise<unknown>) => {
      lockDepth += 1;
      try {
        return await fn();
      } finally {
        lockDepth -= 1;
      }
    },
  );
  const daemonLogError = vi.fn();
  const app = express();
  app.use(express.json());
  registerSessionRoutes(app, {
    boundWorkspace: workspaceDir,
    bridge: runtime.bridge,
    workspaceRegistry: registry,
    archiveCoordinator: {
      runSharedMany: archiveRunShared,
    } as unknown as Parameters<
      typeof registerSessionRoutes
    >[1]['archiveCoordinator'],
    daemonLog: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: daemonLogError,
    } as unknown as Parameters<typeof registerSessionRoutes>[1]['daemonLog'],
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
  });
  return {
    runtime,
    ...(primary ? {} : { primaryRuntime, primaryBridge }),
    app,
    registry,
    sessionService,
    archiveRunShared,
    lockDepth: () => lockDepth,
    daemonLogError,
    seed(sessionId, records, seedOpts = {}) {
      const cwd = seedOpts.cwd ?? workspaceDir;
      const chatsDir = sessionService.getChatsDirForArchiveState(
        seedOpts.archiveState ?? 'active',
      );
      const transcriptPath = path.join(chatsDir, `${sessionId}.jsonl`);
      mkdirSync(path.dirname(transcriptPath), { recursive: true });
      if (seedOpts.sourceType !== undefined) {
        writeFileSync(
          transcriptPath,
          `${JSON.stringify({
            uuid: 'source-1',
            parentUuid: null,
            sessionId,
            timestamp: new Date().toISOString(),
            type: 'system',
            subtype: 'session_source',
            systemPayload: { sourceType: seedOpts.sourceType },
            cwd,
            version: '1.0.0',
          })}\n`,
          'utf8',
        );
      }
      const record: ChatRecord = {
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        timestamp: new Date().toISOString(),
        type: 'user',
        provenance: 'real_user',
        cwd,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'hello' }] },
      };
      writeFileSync(
        transcriptPath,
        seedOpts.tornTranscript
          ? '{"uuid":"u1","type":"user","broken'
          : `${JSON.stringify(record)}\n`,
        { encoding: 'utf8', flag: 'a' },
      );
      const ledgerPath = path.join(chatsDir, `${sessionId}.ledger.jsonl`);
      for (const ledgerRecord of records) {
        appendPromptLedgerRecord(ledgerPath, ledgerRecord);
      }
    },
  };
}

describe('POST /sessions/recovery/dismiss', () => {
  it('dismisses interrupted sessions, immediately clears the warm recovery scan, and re-surfaces on a newer interruption', async () => {
    const fixture = makeFixture();
    const sessionA = randomUUID();
    const sessionB = randomUUID();
    const now = Date.now();
    fixture.seed(sessionA, [inFlight('p1', now - 2000)]);
    fixture.seed(sessionB, [
      inFlight('p2', now - 3000),
      terminal('p2', now - 1000, 'error', 'daemon_shutdown'),
    ]);

    // Warm the recovery cache first.
    const before = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceCwd] });
    expect(before.status).toBe(200);
    expect(
      before.body.workspaces[0].items.map(
        (item: { sessionId: string }) => item.sessionId,
      ),
    ).toEqual([sessionB, sessionA]);

    const dismissRes = await request(fixture.app)
      .post('/sessions/recovery/dismiss')
      .send({
        sessions: [
          { workspace: fixture.runtime.workspaceCwd, sessionId: sessionA },
          { workspace: fixture.runtime.workspaceCwd, sessionId: sessionB },
          // Duplicate in the same batch becomes already_settled without appending twice.
          { workspace: fixture.runtime.workspaceCwd, sessionId: sessionA },
        ],
      });
    expect(dismissRes.status).toBe(200);
    expect(dismissRes.headers['cache-control']).toBe('no-store');
    expect(dismissRes.body).toEqual({
      results: [
        {
          workspace: fixture.runtime.workspaceCwd,
          sessionId: sessionA,
          status: 'dismissed',
        },
        {
          workspace: fixture.runtime.workspaceCwd,
          sessionId: sessionB,
          status: 'dismissed',
        },
        {
          workspace: fixture.runtime.workspaceCwd,
          sessionId: sessionA,
          status: 'already_settled',
          code: 'already_moved',
        },
      ],
    });

    // Warm cache must observe dismissal immediately without waiting for TTL.
    const after = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceCwd] });
    expect(after.status).toBe(200);
    expect(after.body.workspaces[0].items).toEqual([]);

    // Prompt-record readers must not see a fake prompt terminal.
    const ledgerA = fixture.sessionService.getPromptLedgerPath(sessionA);
    expect(await readPromptLedgerRecordsAsync(ledgerA)).toEqual([
      inFlight('p1', now - 2000),
    ]);
    const entriesA = await readPromptLedgerEntriesAsync(ledgerA);
    expect(entriesA).toHaveLength(2);
    expect(entriesA[1]).toMatchObject({ v: 1, kind: 'recovery_dismissed' });

    // A brand-new prompt crashing later must surface again.
    appendPromptLedgerRecord(ledgerA, inFlight('p3', Date.now()));
    const resurfaced = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceCwd] });
    expect(resurfaced.status).toBe(200);
    expect(resurfaced.body.workspaces[0].items).toHaveLength(1);
    expect(resurfaced.body.workspaces[0].items[0].sessionId).toBe(sessionA);
  });

  it('reports already_settled without creating a missing ledger file', async () => {
    const fixture = makeFixture();
    const missingId = randomUUID();
    const settledId = randomUUID();
    const now = Date.now();
    fixture.seed(settledId, [
      inFlight('p1', now - 2000),
      terminal('p1', now - 1000, 'completed'),
    ]);

    const res = await request(fixture.app)
      .post('/sessions/recovery/dismiss')
      .send({
        sessions: [
          { workspace: fixture.runtime.workspaceCwd, sessionId: missingId },
          { workspace: fixture.runtime.workspaceCwd, sessionId: settledId },
        ],
      });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      results: [
        {
          workspace: fixture.runtime.workspaceCwd,
          sessionId: missingId,
          status: 'already_settled',
          code: 'no_evidence',
        },
        {
          workspace: fixture.runtime.workspaceCwd,
          sessionId: settledId,
          status: 'already_settled',
          code: 'already_moved',
        },
      ],
    });
    expect(
      existsSync(fixture.sessionService.getPromptLedgerPath(missingId)),
    ).toBe(false);
  });

  it('rejects active, hidden, torn-metadata, virtual-subagent, and invalid-id sessions without writing to the ledger', async () => {
    const fixture = makeFixture();
    const activeId = randomUUID();
    const hiddenId = randomUUID();
    const tornId = randomUUID();
    const now = Date.now();
    fixture.seed(activeId, [inFlight('p1', now - 1000)]);
    fixture.seed(hiddenId, [inFlight('p2', now - 1000)], {
      sourceType: 'agent',
    });
    fixture.seed(tornId, [inFlight('p3', now - 1000)], {
      tornTranscript: true,
    });
    vi.mocked(fixture.runtime.bridge.getSessionSummary).mockImplementation(
      (id) => {
        if (id === activeId) {
          return {
            hasActivePrompt: true,
            pendingPromptCount: 1,
          } as ReturnType<AcpSessionBridge['getSessionSummary']>;
        }
        throw new SessionNotFoundError('cold');
      },
    );

    const virtualSubagentId = createVirtualSubagentSessionId(
      activeId,
      'child-1',
    );
    const res = await request(fixture.app)
      .post('/sessions/recovery/dismiss')
      .send({
        sessions: [
          { workspace: fixture.runtime.workspaceCwd, sessionId: activeId },
          { workspace: fixture.runtime.workspaceCwd, sessionId: hiddenId },
          { workspace: fixture.runtime.workspaceCwd, sessionId: tornId },
          {
            workspace: fixture.runtime.workspaceCwd,
            sessionId: virtualSubagentId,
          },
          {
            workspace: fixture.runtime.workspaceCwd,
            sessionId: '../escape',
          },
        ],
      });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      results: [
        {
          workspace: fixture.runtime.workspaceCwd,
          sessionId: activeId,
          status: 'rejected',
          code: 'session_active',
        },
        {
          workspace: fixture.runtime.workspaceCwd,
          sessionId: hiddenId,
          status: 'rejected',
          code: 'hidden_session',
        },
        {
          workspace: fixture.runtime.workspaceCwd,
          sessionId: tornId,
          status: 'rejected',
          code: 'metadata_unreadable',
        },
        {
          workspace: fixture.runtime.workspaceCwd,
          sessionId: virtualSubagentId,
          status: 'rejected',
          code: 'virtual_subagent',
        },
        {
          workspace: fixture.runtime.workspaceCwd,
          sessionId: '../escape',
          status: 'rejected',
          code: 'invalid_session_id',
        },
      ],
    });

    // None of those ledgers should have a dismissal record appended.
    for (const id of [activeId, hiddenId, tornId]) {
      const entries = await readPromptLedgerEntriesAsync(
        fixture.sessionService.getPromptLedgerPath(id),
      );
      expect(entries).toHaveLength(1);
    }
  });

  it('enforces workspace trust, workspace ownership without primary fallback, and draining/archiving errors', async () => {
    const untrusted = makeFixture({ trusted: false, primary: false });
    const sessionId = randomUUID();
    untrusted.seed(sessionId, [inFlight('p1', Date.now() - 1000)]);

    const res = await request(untrusted.app)
      .post('/sessions/recovery/dismiss')
      .send({
        sessions: [
          { workspace: untrusted.runtime.workspaceCwd, sessionId },
          { workspace: '/does/not/exist', sessionId },
        ],
      });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      results: [
        {
          workspace: untrusted.runtime.workspaceCwd,
          sessionId,
          status: 'error',
          code: 'untrusted_workspace',
        },
        {
          workspace: '/does/not/exist',
          sessionId,
          status: 'error',
          code: 'workspace_not_found',
        },
      ],
    });
    const draining = makeFixture();
    draining.seed(sessionId, [inFlight('p1', Date.now() - 1000)]);
    draining.archiveRunShared
      .mockRejectedValueOnce(new DaemonDrainingError())
      .mockRejectedValueOnce(new SessionArchivingError(sessionId));

    const errRes = await request(draining.app)
      .post('/sessions/recovery/dismiss')
      .send({
        sessions: [
          { workspace: draining.runtime.workspaceCwd, sessionId },
          { workspace: draining.runtime.workspaceCwd, sessionId },
        ],
      });
    expect(errRes.status).toBe(200);
    expect(errRes.body).toEqual({
      results: [
        {
          workspace: draining.runtime.workspaceCwd,
          sessionId,
          status: 'error',
          code: 'daemon_draining',
        },
        {
          workspace: draining.runtime.workspaceCwd,
          sessionId,
          status: 'error',
          code: 'session_archiving',
        },
      ],
    });
  });

  it('refuses symlinked ledgers without writing through the link', async () => {
    if (process.platform === 'win32') return;
    const fixture = makeFixture();
    const sessionId = randomUUID();
    fixture.seed(sessionId, [inFlight('p1', Date.now() - 1000)]);
    const ledgerPath = fixture.sessionService.getPromptLedgerPath(sessionId);
    // The link must hide a *valid interrupted ledger*: with a non-ledger
    // payload, following the link and refusing it both yield `missing`, so the
    // refusal would be unwitnessed.
    const outsideTarget = path.join(
      path.dirname(ledgerPath),
      'outside-ledger.jsonl',
    );
    appendPromptLedgerRecord(outsideTarget, inFlight('p1', Date.now() - 1000));
    const beforeTarget = readFileSync(outsideTarget, 'utf8');
    rmSync(ledgerPath);
    symlinkSync(outsideTarget, ledgerPath);

    const res = await request(fixture.app)
      .post('/sessions/recovery/dismiss')
      .send({
        sessions: [{ workspace: fixture.runtime.workspaceCwd, sessionId }],
      });
    expect(res.status).toBe(200);
    // Symlink read fails closed in readRestartRecoveryState -> no_evidence, and
    // outsideTarget must remain untouched.
    expect(res.body.results[0]).toEqual({
      workspace: fixture.runtime.workspaceCwd,
      sessionId,
      status: 'already_settled',
      code: 'no_evidence',
    });
    expect(readFileSync(outsideTarget, 'utf8')).toBe(beforeTarget);
  });

  it('returns dismiss_failed and logs when a ledger is swapped to a symlink after pre-read, and no_evidence when unlinked after pre-read', async () => {
    if (process.platform === 'win32') return;
    const fixture = makeFixture();
    const swappedId = randomUUID();
    const unlinkedId = randomUUID();
    const now = Date.now();
    fixture.seed(swappedId, [inFlight('p1', now - 2000)]);
    fixture.seed(unlinkedId, [inFlight('p2', now - 1000)]);

    const swappedLedger = fixture.sessionService.getPromptLedgerPath(swappedId);
    const outsideTarget = path.join(
      path.dirname(swappedLedger),
      'post-read-outside.txt',
    );
    writeFileSync(outsideTarget, 'untouched-after-swap\n', 'utf8');
    const unlinkedLedger =
      fixture.sessionService.getPromptLedgerPath(unlinkedId);

    // Swap/unlink inside the second getSessionSummary call (which runs inside
    // inspectRestartRecoverySession, after readRestartRecoveryState succeeds
    // and before the watermark append opens for write).
    const callsBySession = new Map<string, number>();
    vi.mocked(fixture.runtime.bridge.getSessionSummary).mockImplementation(
      (id) => {
        const count = (callsBySession.get(id) ?? 0) + 1;
        callsBySession.set(id, count);
        if (count === 2 && id === swappedId) {
          rmSync(swappedLedger);
          symlinkSync(outsideTarget, swappedLedger);
        }
        if (count === 2 && id === unlinkedId) {
          rmSync(unlinkedLedger);
        }
        throw new SessionNotFoundError('cold');
      },
    );

    const res = await request(fixture.app)
      .post('/sessions/recovery/dismiss')
      .send({
        sessions: [
          { workspace: fixture.runtime.workspaceCwd, sessionId: swappedId },
          { workspace: fixture.runtime.workspaceCwd, sessionId: unlinkedId },
        ],
      });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      results: [
        {
          workspace: fixture.runtime.workspaceCwd,
          sessionId: swappedId,
          status: 'error',
          code: 'dismiss_failed',
        },
        {
          workspace: fixture.runtime.workspaceCwd,
          sessionId: unlinkedId,
          status: 'already_settled',
          code: 'no_evidence',
        },
      ],
    });
    expect(readFileSync(outsideTarget, 'utf8')).toBe('untouched-after-swap\n');
    expect(existsSync(unlinkedLedger)).toBe(false);
    expect(fixture.daemonLogError).toHaveBeenCalledTimes(1);
    expect(fixture.daemonLogError.mock.calls[0]?.[2]).toMatchObject({
      route: 'POST /sessions/recovery/dismiss',
      sessionId: swappedId,
    });
  });

  it('returns workspace_runtime_unavailable when the workspace generation closes mid-request', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    fixture.seed(sessionId, [inFlight('p1', Date.now() - 1000)]);
    const ledgerPath = fixture.sessionService.getPromptLedgerPath(sessionId);

    // Close the runtime generation inside the first live-active check after the
    // route has already resolved the workspace entry.
    let closed = false;
    vi.mocked(fixture.runtime.bridge.getSessionSummary).mockImplementation(
      () => {
        if (!closed) {
          closed = true;
          const entry = fixture.registry.getEntryByWorkspaceId(
            fixture.runtime.workspaceId,
          );
          entry!.current!.guard.close();
        }
        throw new SessionNotFoundError('cold');
      },
    );

    const res = await request(fixture.app)
      .post('/sessions/recovery/dismiss')
      .send({
        sessions: [{ workspace: fixture.runtime.workspaceCwd, sessionId }],
      });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      results: [
        {
          workspace: fixture.runtime.workspaceCwd,
          sessionId,
          status: 'error',
          code: 'workspace_runtime_unavailable',
        },
      ],
    });
    expect(await readPromptLedgerEntriesAsync(ledgerPath)).toHaveLength(1);
  });

  it('returns workspace_runtime_unavailable when the workspace entry has no current generation', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    fixture.seed(sessionId, [inFlight('p1', Date.now() - 1000)]);
    const ledgerPath = fixture.sessionService.getPromptLedgerPath(sessionId);
    const entry = fixture.registry.getEntryByWorkspaceId(
      fixture.runtime.workspaceId,
    );
    entry!.current = undefined;

    const res = await request(fixture.app)
      .post('/sessions/recovery/dismiss')
      .send({
        sessions: [{ workspace: fixture.runtime.workspaceCwd, sessionId }],
      });

    expect(res.status).toBe(200);
    expect(res.body.results[0]).toEqual({
      workspace: fixture.runtime.workspaceCwd,
      sessionId,
      status: 'error',
      code: 'workspace_runtime_unavailable',
    });
    expect(fixture.runtime.bridge.getSessionSummary).not.toHaveBeenCalled();
    expect(fixture.archiveRunShared).not.toHaveBeenCalled();
    const entries = await readPromptLedgerEntriesAsync(ledgerPath);
    expect(entries).toHaveLength(1);
    expect(entries.some(isPromptLedgerRecoveryDismissedRecord)).toBe(false);
  });

  it('synchronously invalidates unwatched warm recovery caches on dismiss', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    const realNow = Date.now();
    fixture.seed(sessionId, [inFlight('p1', realNow - 5000)]);

    // Simulate unwatched mode (no fs.watch) with a settled clock past the
    // coarse-clock window so only synchronous `notifyRestartRecoveryLedgerChanged`
    // can invalidate the warm cache for an in-place ledger append.
    const virtualNow = realNow + 60_000;
    const cache = new RestartRecoveryCache({
      watchDirectory: null,
      now: () => virtualNow,
    });
    try {
      const before = await cache.scan({
        sessionService: fixture.sessionService,
        sinceMs: virtualNow - 24 * 60 * 60 * 1000,
      });
      expect(before.map((item) => item.sessionId)).toEqual([sessionId]);

      const dismissRes = await request(fixture.app)
        .post('/sessions/recovery/dismiss')
        .send({
          sessions: [{ workspace: fixture.runtime.workspaceCwd, sessionId }],
        });
      expect(dismissRes.status).toBe(200);
      expect(dismissRes.body.results[0]).toEqual({
        workspace: fixture.runtime.workspaceCwd,
        sessionId,
        status: 'dismissed',
      });

      const after = await cache.scan({
        sessionService: fixture.sessionService,
        sinceMs: virtualNow - 24 * 60 * 60 * 1000,
      });
      expect(after).toEqual([]);
    } finally {
      cache.close();
    }
  });

  it('rejects invalid request envelopes with 400 invalid_restart_recovery_dismiss_request', async () => {
    const fixture = makeFixture();
    const tooMany = Array.from({ length: 11 }, () => ({
      workspace: fixture.runtime.workspaceCwd,
      sessionId: randomUUID(),
    }));
    for (const payload of [
      {},
      { sessions: [] },
      { sessions: tooMany },
      {
        sessions: [
          {
            workspace: fixture.runtime.workspaceCwd,
            sessionId: randomUUID(),
            extra: true,
          },
        ],
      },
      {
        sessions: [
          { workspace: fixture.runtime.workspaceCwd, sessionId: randomUUID() },
        ],
        unknownKey: 1,
      },
    ]) {
      const res = await request(fixture.app)
        .post('/sessions/recovery/dismiss')
        .send(payload);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_restart_recovery_dismiss_request');
    }
  });

  it('resolves a trusted non-primary workspace without ever consulting the primary bridge', async () => {
    // The untrusted fixture short-circuits before any bridge call, so it cannot
    // witness the no-primary-fallback rule. A trusted *secondary* runtime can.
    const fixture = makeFixture({ trusted: true, primary: false });
    const sessionId = randomUUID();
    fixture.seed(sessionId, [inFlight('p1', Date.now() - 1000)]);

    const res = await request(fixture.app)
      .post('/sessions/recovery/dismiss')
      .send({
        sessions: [{ workspace: fixture.runtime.workspaceCwd, sessionId }],
      });
    expect(res.status).toBe(200);
    expect(res.body.results[0]).toEqual({
      workspace: fixture.runtime.workspaceCwd,
      sessionId,
      status: 'dismissed',
    });
    expect(fixture.runtime.bridge.getSessionSummary).toHaveBeenCalled();
    expect(fixture.primaryBridge?.getSessionSummary).not.toHaveBeenCalled();
  });

  it('refuses on the pre-inspection live-active guard alone', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    fixture.seed(sessionId, [inFlight('p1', Date.now() - 1000)]);
    // Active on the FIRST summary call only: deleting the guard that runs
    // before readRestartRecoveryState must turn this red on its own.
    let calls = 0;
    vi.mocked(fixture.runtime.bridge.getSessionSummary).mockImplementation(
      () => {
        calls += 1;
        if (calls === 1) {
          return {
            hasActivePrompt: true,
            pendingPromptCount: 1,
          } as ReturnType<AcpSessionBridge['getSessionSummary']>;
        }
        throw new SessionNotFoundError('cold');
      },
    );

    const res = await request(fixture.app)
      .post('/sessions/recovery/dismiss')
      .send({
        sessions: [{ workspace: fixture.runtime.workspaceCwd, sessionId }],
      });
    expect(res.body.results[0]).toEqual({
      workspace: fixture.runtime.workspaceCwd,
      sessionId,
      status: 'rejected',
      code: 'session_active',
    });
    expect(
      await readPromptLedgerEntriesAsync(
        fixture.sessionService.getPromptLedgerPath(sessionId),
      ),
    ).toHaveLength(1);
  });

  it('refuses on the post-inspection live-active guard alone', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    fixture.seed(sessionId, [inFlight('p1', Date.now() - 1000)]);
    // Call order is guard #1, the source inspection's own summary read (#2),
    // then the post-inspection re-check (#3). Active only on #3, so deleting
    // that re-check alone must turn this red.
    let calls = 0;
    vi.mocked(fixture.runtime.bridge.getSessionSummary).mockImplementation(
      () => {
        calls += 1;
        if (calls === 3) {
          return {
            hasActivePrompt: true,
            pendingPromptCount: 1,
          } as ReturnType<AcpSessionBridge['getSessionSummary']>;
        }
        throw new SessionNotFoundError('cold');
      },
    );

    const res = await request(fixture.app)
      .post('/sessions/recovery/dismiss')
      .send({
        sessions: [{ workspace: fixture.runtime.workspaceCwd, sessionId }],
      });
    expect(res.body.results[0]).toEqual({
      workspace: fixture.runtime.workspaceCwd,
      sessionId,
      status: 'rejected',
      code: 'session_active',
    });
    expect(
      await readPromptLedgerEntriesAsync(
        fixture.sessionService.getPromptLedgerPath(sessionId),
      ),
    ).toHaveLength(1);
  });

  it('keeps the final liveness guard and watermark append in one synchronous turn', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    const now = Date.now();
    fixture.seed(sessionId, [inFlight('p1', now - 5000)]);
    const ledgerPath = fixture.sessionService.getPromptLedgerPath(sessionId);
    const admittedAt = now - 1000;
    let calls = 0;
    vi.mocked(fixture.runtime.bridge.getSessionSummary).mockImplementation(
      (candidateId: string) => {
        calls += 1;
        if (calls === 3) {
          // A prompt admission already queued on the event loop would write
          // its in_flight record before an awaited watermark append; with the
          // guard and append in one turn it can only land after the watermark.
          queueMicrotask(() => {
            appendPromptLedgerRecord(ledgerPath, inFlight('p2', admittedAt));
          });
        }
        throw new SessionNotFoundError(candidateId);
      },
    );

    const res = await request(fixture.app)
      .post('/sessions/recovery/dismiss')
      .send({
        sessions: [{ workspace: fixture.runtime.workspaceCwd, sessionId }],
      });

    expect(res.body.results[0]).toEqual({
      workspace: fixture.runtime.workspaceCwd,
      sessionId,
      status: 'dismissed',
    });
    const entries = await readPromptLedgerEntriesAsync(ledgerPath);
    const watermarkIndex = entries.findIndex(
      isPromptLedgerRecoveryDismissedRecord,
    );
    const admittedIndex = entries.findIndex(
      (entry) =>
        !isPromptLedgerRecoveryDismissedRecord(entry) &&
        entry.promptId === 'p2',
    );
    expect(watermarkIndex).toBeGreaterThan(-1);
    expect(admittedIndex).toBeGreaterThan(watermarkIndex);
    expect(await readRestartRecoveryState(ledgerPath)).toEqual({
      kind: 'interrupted',
      interruption: 'in_flight',
      lastActivityAt: new Date(admittedAt).toISOString(),
    });
  });

  it('accepts the full 10-member dismissal batch', async () => {
    const fixture = makeFixture();
    const now = Date.now();
    const ids = Array.from({ length: 10 }, () => randomUUID());
    ids.forEach((sessionId, index) => {
      fixture.seed(sessionId, [inFlight(`p-${index}`, now - 1000)]);
    });

    const res = await request(fixture.app)
      .post('/sessions/recovery/dismiss')
      .send({
        sessions: ids.map((sessionId) => ({
          workspace: fixture.runtime.workspaceCwd,
          sessionId,
        })),
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      results: ids.map((sessionId) => ({
        workspace: fixture.runtime.workspaceCwd,
        sessionId,
        status: 'dismissed',
      })),
    });
    for (const sessionId of ids) {
      expect(
        await readPromptLedgerEntriesAsync(
          fixture.sessionService.getPromptLedgerPath(sessionId),
        ),
      ).toHaveLength(2);
    }
  });

  it('rejects a queued-only live summary with no active prompt', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    fixture.seed(sessionId, [inFlight('p1', Date.now() - 1000)]);
    vi.mocked(fixture.runtime.bridge.getSessionSummary).mockReturnValue({
      hasActivePrompt: false,
      pendingPromptCount: 1,
    } as ReturnType<AcpSessionBridge['getSessionSummary']>);

    const res = await request(fixture.app)
      .post('/sessions/recovery/dismiss')
      .send({
        sessions: [{ workspace: fixture.runtime.workspaceCwd, sessionId }],
      });

    expect(res.body.results[0]).toEqual({
      workspace: fixture.runtime.workspaceCwd,
      sessionId,
      status: 'rejected',
      code: 'session_active',
    });
    expect(
      await readPromptLedgerEntriesAsync(
        fixture.sessionService.getPromptLedgerPath(sessionId),
      ),
    ).toHaveLength(1);
  });

  it('resolves a case-variant session id and rejects it when the stored lowercase session is active', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID().toLowerCase();
    fixture.seed(sessionId, [inFlight('p1', Date.now() - 1000)]);
    const ledgerPath = fixture.sessionService.getPromptLedgerPath(sessionId);
    vi.mocked(fixture.runtime.bridge.getSessionSummary).mockImplementation(
      (candidateId: string) => {
        if (candidateId === sessionId) {
          return {
            hasActivePrompt: true,
            pendingPromptCount: 0,
          } as ReturnType<AcpSessionBridge['getSessionSummary']>;
        }
        throw new SessionNotFoundError(candidateId);
      },
    );
    const upperSessionId = sessionId.toUpperCase();

    const res = await request(fixture.app)
      .post('/sessions/recovery/dismiss')
      .send({
        sessions: [
          {
            workspace: fixture.runtime.workspaceCwd,
            sessionId: upperSessionId,
          },
        ],
      });

    expect(res.body.results[0]).toEqual({
      workspace: fixture.runtime.workspaceCwd,
      sessionId: upperSessionId,
      status: 'rejected',
      code: 'session_active',
    });
    const entries = await readPromptLedgerEntriesAsync(ledgerPath);
    expect(entries).toHaveLength(1);
    expect(entries.some(isPromptLedgerRecoveryDismissedRecord)).toBe(false);
  });

  it('rejects an active/archived case-variant twin without touching either ledger', async () => {
    const fixture = makeFixture();
    const lowerSessionId = randomUUID().toLowerCase();
    const upperSessionId = lowerSessionId.toUpperCase();
    fixture.seed(lowerSessionId, [inFlight('p1', Date.now() - 1000)]);
    fixture.seed(upperSessionId, [inFlight('p2', Date.now() - 500)], {
      archiveState: 'archived',
    });
    const lowerLedgerPath =
      fixture.sessionService.getPromptLedgerPath(lowerSessionId);
    const upperLedgerPath = path.join(
      fixture.sessionService.getChatsDirForArchiveState('archived'),
      `${upperSessionId}.ledger.jsonl`,
    );

    const res = await request(fixture.app)
      .post('/sessions/recovery/dismiss')
      .send({
        sessions: [
          {
            workspace: fixture.runtime.workspaceCwd,
            sessionId: upperSessionId,
          },
        ],
      });

    expect(res.body.results[0]).toEqual({
      workspace: fixture.runtime.workspaceCwd,
      sessionId: upperSessionId,
      status: 'rejected',
      code: 'invalid_session_id',
    });
    for (const ledgerPath of [lowerLedgerPath, upperLedgerPath]) {
      const entries = await readPromptLedgerEntriesAsync(ledgerPath);
      expect(entries).toHaveLength(1);
      expect(entries.some(isPromptLedgerRecoveryDismissedRecord)).toBe(false);
    }
  });

  it('dismisses with a case-variant session id using the canonical ledger path and invalidates the warm cache', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID().toLowerCase();
    const realNow = Date.now();
    fixture.seed(sessionId, [inFlight('p1', realNow - 5000)]);
    const upperSessionId = sessionId.toUpperCase();

    const virtualNow = realNow + 60_000;
    const cache = new RestartRecoveryCache({
      watchDirectory: null,
      now: () => virtualNow,
    });
    try {
      const before = await cache.scan({
        sessionService: fixture.sessionService,
        sinceMs: virtualNow - 24 * 60 * 60 * 1000,
      });
      expect(before.map((item) => item.sessionId)).toEqual([sessionId]);

      const res = await request(fixture.app)
        .post('/sessions/recovery/dismiss')
        .send({
          sessions: [
            {
              workspace: fixture.runtime.workspaceCwd,
              sessionId: upperSessionId,
            },
          ],
        });
      expect(res.body.results[0]).toEqual({
        workspace: fixture.runtime.workspaceCwd,
        sessionId: upperSessionId,
        status: 'dismissed',
      });

      const after = await cache.scan({
        sessionService: fixture.sessionService,
        sinceMs: virtualNow - 24 * 60 * 60 * 1000,
      });
      expect(after).toEqual([]);
    } finally {
      cache.close();
    }

    const scanAfter = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceCwd] });
    expect(
      scanAfter.body.workspaces[0].items.map(
        (item: { sessionId: string }) => item.sessionId,
      ),
    ).not.toContain(sessionId);
    const entries = await readPromptLedgerEntriesAsync(
      fixture.sessionService.getPromptLedgerPath(sessionId),
    );
    expect(entries.some(isPromptLedgerRecoveryDismissedRecord)).toBe(true);
  });

  it('holds the archive shared lock while appending the dismissal watermark', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    fixture.seed(sessionId, [inFlight('p1', Date.now() - 1000)]);
    const appendDepths: number[] = [];
    appendDismissObserver.onCall = () => {
      appendDepths.push(fixture.lockDepth());
    };

    const res = await request(fixture.app)
      .post('/sessions/recovery/dismiss')
      .send({
        sessions: [{ workspace: fixture.runtime.workspaceCwd, sessionId }],
      });

    expect(res.body.results[0]).toEqual({
      workspace: fixture.runtime.workspaceCwd,
      sessionId,
      status: 'dismissed',
    });
    expect(fixture.archiveRunShared).toHaveBeenCalledWith(
      [sessionId],
      expect.any(Function),
    );
    expect(appendDepths).toEqual([1]);
    expect(fixture.lockDepth()).toBe(0);
  });

  it('refuses without calling the bridge when the generation closes while waiting for the archive lock', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    fixture.seed(sessionId, [inFlight('p1', Date.now() - 1000)]);
    const ledgerPath = fixture.sessionService.getPromptLedgerPath(sessionId);
    fixture.archiveRunShared.mockImplementationOnce(
      async (_ids: readonly string[], fn: () => Promise<unknown>) => {
        const entry = fixture.registry.getEntryByWorkspaceId(
          fixture.runtime.workspaceId,
        );
        entry!.current!.guard.close();
        return await fn();
      },
    );

    const res = await request(fixture.app)
      .post('/sessions/recovery/dismiss')
      .send({
        sessions: [{ workspace: fixture.runtime.workspaceCwd, sessionId }],
      });

    expect(res.body.results[0]).toEqual({
      workspace: fixture.runtime.workspaceCwd,
      sessionId,
      status: 'error',
      code: 'workspace_runtime_unavailable',
    });
    expect(fixture.runtime.bridge.getSessionSummary).not.toHaveBeenCalled();
    expect(await readPromptLedgerEntriesAsync(ledgerPath)).toHaveLength(1);
  });

  it('does not append a watermark after the client disconnects mid-request', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    fixture.seed(sessionId, [inFlight('p1', Date.now() - 1000)]);
    const ledgerPath = fixture.sessionService.getPromptLedgerPath(sessionId);

    const server = fixture.app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) =>
      server.once('listening', () => resolve()),
    );
    try {
      const address = server.address() as { port: number };
      // Park inside the archive lock, drop the client socket, and let the
      // route's abort wiring fire before the locked section proceeds.
      fixture.archiveRunShared.mockImplementationOnce(
        async (_ids: readonly string[], fn: () => Promise<unknown>) => {
          clientRequest.destroy();
          await new Promise((resolve) => setTimeout(resolve, 50));
          return await fn();
        },
      );
      const clientRequest = httpRequest({
        host: '127.0.0.1',
        port: address.port,
        method: 'POST',
        path: '/sessions/recovery/dismiss',
        headers: { 'Content-Type': 'application/json' },
      });
      clientRequest.on('error', () => {
        // The socket is destroyed on purpose.
      });
      clientRequest.end(
        JSON.stringify({
          sessions: [{ workspace: fixture.runtime.workspaceCwd, sessionId }],
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(fixture.archiveRunShared).toHaveBeenCalledTimes(1);
      expect(fixture.archiveRunShared).toHaveBeenCalledWith(
        [sessionId],
        expect.any(Function),
      );
      const entries = await readPromptLedgerEntriesAsync(ledgerPath);
      expect(entries).toHaveLength(1);
      expect(entries.some(isPromptLedgerRecoveryDismissedRecord)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
