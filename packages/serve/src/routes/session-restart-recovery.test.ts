/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs, {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatRecord } from '@qwen-code/qwen-code-core';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { parseLineTolerantWithIntegrity } from '@qwen-code/qwen-code-core/utils/jsonl-utils.js';
import {
  appendPromptLedgerAutoContinueAttempt,
  appendPromptLedgerRecord,
  type PromptLedgerRecord,
} from '@qwen-code/acp-bridge/promptLedger';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';
import { createPromptLedgerSink } from '../prompt-terminal-ledger.js';
import { registerSessionRoutes } from './session.js';

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

interface Fixture {
  runtime: WorkspaceRuntime;
  primaryRuntime?: WorkspaceRuntime;
  primaryBridge?: AcpSessionBridge;
  app: express.Express;
  registry: ReturnType<typeof createWorkspaceRegistry>;
  sessionService: SessionService;
  seed(
    sessionId: string,
    records: readonly PromptLedgerRecord[],
    cwd?: string,
    recordSessionId?: string,
    sourceType?: string,
  ): void;
}

function makeFixture(trusted = true, primary = true): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), 'session-restart-recovery-'));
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
  const app = express();
  const primaryBridge = {
    getSessionSummary: vi.fn(() => ({
      sourceType: 'channel',
      hasActivePrompt: false,
      pendingPromptCount: 0,
    })),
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
  app.use(express.json());
  registerSessionRoutes(app, {
    boundWorkspace: workspaceDir,
    bridge: runtime.bridge,
    workspaceRegistry: registry,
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
  });
  return {
    runtime,
    ...(primary ? {} : { primaryRuntime, primaryBridge }),
    app,
    registry,
    sessionService,
    seed(
      sessionId,
      records,
      cwd = workspaceDir,
      recordSessionId = sessionId,
      sourceType,
    ) {
      const transcriptPath = path.join(
        path.dirname(sessionService.getPromptLedgerPath(sessionId)),
        `${sessionId}.jsonl`,
      );
      mkdirSync(path.dirname(transcriptPath), { recursive: true });
      if (sourceType !== undefined) {
        writeFileSync(
          transcriptPath,
          `${JSON.stringify({
            uuid: 'source-1',
            parentUuid: null,
            sessionId,
            timestamp: new Date().toISOString(),
            type: 'system',
            subtype: 'session_source',
            systemPayload: { sourceType },
            cwd,
            version: '1.0.0',
          })}\n`,
          'utf8',
        );
      }
      const record: ChatRecord = {
        uuid: 'u1',
        parentUuid: null,
        sessionId: recordSessionId,
        timestamp: new Date().toISOString(),
        type: 'user',
        provenance: 'real_user',
        cwd,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'hello' }] },
      };
      writeFileSync(transcriptPath, `${JSON.stringify(record)}\n`, {
        encoding: 'utf8',
        flag: 'a',
      });
      const ledgerPath = sessionService.getPromptLedgerPath(sessionId);
      for (const ledgerRecord of records) {
        appendPromptLedgerRecord(ledgerPath, ledgerRecord);
      }
    },
  };
}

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
    ...(code === undefined ? {} : { code }),
    at,
  };
}

describe('POST /sessions/recovery', () => {
  it.each(['agent', 'agent-host'])(
    'omits hidden %s sessions but retains an ordinary session',
    async (sourceType) => {
      const sessionListItemSpy = vi.spyOn(
        SessionService.prototype,
        'getSessionListItem',
      );
      const fixture = makeFixture();
      const ordinary = randomUUID();
      fixture.seed(
        ordinary,
        [inFlight('p1', Date.now() - 1)],
        undefined,
        undefined,
        'channel',
      );
      fixture.seed(
        randomUUID(),
        [inFlight('p1', Date.now())],
        undefined,
        undefined,
        sourceType,
      );

      const response = await request(fixture.app)
        .post('/sessions/recovery')
        .send({ workspaces: [fixture.runtime.workspaceId] });

      expect(response.status).toBe(200);
      expect(
        response.body.workspaces[0].items.map(
          (item: { sessionId: string }) => item.sessionId,
        ),
      ).toEqual([ordinary]);
      expect(sessionListItemSpy).not.toHaveBeenCalled();
    },
  );

  it('checks the live source independently of the persisted source', async () => {
    const fixture = makeFixture();
    const ordinary = randomUUID();
    const hidden = randomUUID();
    fixture.seed(
      ordinary,
      [inFlight('p1', Date.now() - 1)],
      undefined,
      undefined,
      'default',
    );
    fixture.seed(
      hidden,
      [inFlight('p1', Date.now())],
      undefined,
      undefined,
      'default',
    );
    vi.mocked(fixture.runtime.bridge.getSessionSummary).mockImplementation(
      (sessionId) =>
        ({
          sessionId,
          sourceType: sessionId === hidden ? 'agent' : 'channel',
          hasActivePrompt: false,
          pendingPromptCount: 0,
        }) as ReturnType<AcpSessionBridge['getSessionSummary']>,
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([
      expect.objectContaining({ sessionId: ordinary }),
    ]);
  });

  it('omits a session when the persisted source is indeterminate', async () => {
    const fixture = makeFixture();
    const hidden = randomUUID();
    fixture.seed(
      hidden,
      [inFlight('p1', Date.now())],
      undefined,
      undefined,
      'agent',
    );
    writeFileSync(
      path.join(
        path.dirname(fixture.sessionService.getPromptLedgerPath(hidden)),
        `${hidden}.jsonl`,
      ),
      '{torn-json\n',
      { encoding: 'utf8', flag: 'a' },
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([]);
  });

  it('omits a session with a torn source record after the metadata head', async () => {
    const fixture = makeFixture();
    const hidden = randomUUID();
    fixture.seed(hidden, [inFlight('p1', Date.now())]);
    const transcriptPath = path.join(
      path.dirname(fixture.sessionService.getPromptLedgerPath(hidden)),
      `${hidden}.jsonl`,
    );
    const history = Array.from({ length: 9 }, (_, index) =>
      JSON.stringify({
        uuid: `history-${index}`,
        parentUuid: null,
        sessionId: hidden,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: fixture.runtime.workspaceCwd,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'history' }] },
      }),
    ).join('\n');
    writeFileSync(
      transcriptPath,
      `${history}\n{"type":"system","subtype":"session_source","systemPayload":{"sourceType":"agent"\n`,
      { encoding: 'utf8', flag: 'a' },
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([]);
  });

  it('omits a session whose source record is torn before its subtype', async () => {
    const fixture = makeFixture();
    const hidden = randomUUID();
    fixture.seed(hidden, [inFlight('p1', Date.now())]);
    const transcriptPath = path.join(
      path.dirname(fixture.sessionService.getPromptLedgerPath(hidden)),
      `${hidden}.jsonl`,
    );
    const history = Array.from({ length: 9 }, (_, index) =>
      JSON.stringify({
        uuid: `history-${index}`,
        parentUuid: null,
        sessionId: hidden,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: fixture.runtime.workspaceCwd,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'history' }] },
      }),
    ).join('\n');
    writeFileSync(
      transcriptPath,
      `${history}\n{"type":"system","subtype":"se`,
      {
        encoding: 'utf8',
        flag: 'a',
      },
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([]);
  });

  it('keeps a source-less session with canonical glued tail records', async () => {
    const fixture = makeFixture();
    const ordinary = randomUUID();
    fixture.seed(ordinary, [inFlight('p1', Date.now())]);
    const transcriptPath = path.join(
      path.dirname(fixture.sessionService.getPromptLedgerPath(ordinary)),
      `${ordinary}.jsonl`,
    );
    const serialized = [0, 1].map((index) =>
      JSON.stringify({
        uuid: `canonical-glued-${index}`,
        parentUuid: null,
        sessionId: ordinary,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: fixture.runtime.workspaceCwd,
        version: '1.0.0',
        message: {
          role: 'user',
          parts: [{ text: `canonical glued history ${index}` }],
        },
      }),
    );
    const gluedLine = serialized.join('');
    const parsed = parseLineTolerantWithIntegrity(gluedLine, transcriptPath);
    expect(parsed.complete).toBe(true);
    expect(parsed.records).toHaveLength(2);
    writeFileSync(transcriptPath, `${gluedLine}\n`, {
      encoding: 'utf8',
      flag: 'a',
    });

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([
      expect.objectContaining({ sessionId: ordinary }),
    ]);
  });

  it('omits a session when a torn record spans the whole tail window', async () => {
    const fixture = makeFixture();
    const hidden = randomUUID();
    fixture.seed(hidden, [inFlight('p1', Date.now())]);
    const transcriptPath = path.join(
      path.dirname(fixture.sessionService.getPromptLedgerPath(hidden)),
      `${hidden}.jsonl`,
    );
    const history = Array.from({ length: 12 }, (_, index) =>
      JSON.stringify({
        uuid: `history-${index}`,
        parentUuid: null,
        sessionId: hidden,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: fixture.runtime.workspaceCwd,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'history' }] },
      }),
    ).join('\n');
    const tornTail = '{"type":"system","subtype":"se' + 'x'.repeat(70 * 1024);
    expect(Buffer.byteLength(tornTail)).toBeGreaterThan(64 * 1024);
    writeFileSync(transcriptPath, `${history}\n${tornTail}`, {
      encoding: 'utf8',
      flag: 'a',
    });

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([]);
  });

  it('omits a session when a clipped tail leaves no complete record', async () => {
    const fixture = makeFixture();
    const torn = randomUUID();
    fixture.seed(torn, [inFlight('p1', Date.now())]);
    const transcriptPath = path.join(
      path.dirname(fixture.sessionService.getPromptLedgerPath(torn)),
      `${torn}.jsonl`,
    );
    const history = Array.from({ length: 12 }, (_, index) =>
      JSON.stringify({
        uuid: `history-${index}`,
        parentUuid: null,
        sessionId: torn,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: fixture.runtime.workspaceCwd,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'history' }] },
      }),
    ).join('\n');
    const tornTail = '{"type":"system","subtype":"se' + 'x'.repeat(70 * 1024);
    expect(Buffer.byteLength(tornTail)).toBeGreaterThan(64 * 1024);
    // Keep a trailing empty line after the clipped prefix's shift.
    writeFileSync(transcriptPath, `${history}\n${tornTail}\n`, {
      encoding: 'utf8',
      flag: 'a',
    });

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([]);
  });

  it('keeps a complete large final record followed by a newline', async () => {
    const fixture = makeFixture();
    const ordinary = randomUUID();
    fixture.seed(ordinary, [inFlight('p1', Date.now())]);
    const transcriptPath = path.join(
      path.dirname(fixture.sessionService.getPromptLedgerPath(ordinary)),
      `${ordinary}.jsonl`,
    );
    const largeRecord = JSON.stringify({
      uuid: 'complete-large-record',
      parentUuid: null,
      sessionId: ordinary,
      timestamp: new Date().toISOString(),
      type: 'user',
      cwd: fixture.runtime.workspaceCwd,
      version: '1.0.0',
      message: {
        role: 'user',
        parts: [{ text: 'complete-' + 'y'.repeat(70 * 1024) }],
      },
    });
    expect(Buffer.byteLength(largeRecord)).toBeGreaterThan(64 * 1024);
    expect(JSON.parse(largeRecord).uuid).toBe('complete-large-record');
    writeFileSync(transcriptPath, `${largeRecord}\n`, {
      encoding: 'utf8',
      flag: 'a',
    });

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([
      expect.objectContaining({ sessionId: ordinary }),
    ]);
  });

  it('rejects a record whose start is beyond the bounded boundary probe', async () => {
    const fixture = makeFixture();
    const unknown = randomUUID();
    fixture.seed(unknown, [inFlight('p1', Date.now())]);
    const transcriptPath = path.join(
      path.dirname(fixture.sessionService.getPromptLedgerPath(unknown)),
      `${unknown}.jsonl`,
    );
    const largeRecord = JSON.stringify({
      uuid: 'outside-boundary-evidence',
      parentUuid: null,
      sessionId: unknown,
      timestamp: new Date().toISOString(),
      type: 'user',
      cwd: fixture.runtime.workspaceCwd,
      version: '1.0.0',
      message: {
        role: 'user',
        parts: [{ text: 'z'.repeat(128 * 1024) }],
      },
    });
    expect(Buffer.byteLength(largeRecord)).toBeGreaterThan(128 * 1024);
    writeFileSync(transcriptPath, `${largeRecord}\n`, {
      encoding: 'utf8',
      flag: 'a',
    });

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([]);
  });

  it('reads source metadata only for recovery candidates', async () => {
    const metadataRead = vi.spyOn(
      SessionService.prototype,
      'readCreationMetadataIfReadable',
    );
    const fixture = makeFixture();
    const now = Date.now();
    const ordinary = randomUUID();
    const hidden = randomUUID();
    const settled = randomUUID();
    fixture.seed(
      ordinary,
      [inFlight('p1', now - 2)],
      undefined,
      undefined,
      'channel',
    );
    fixture.seed(
      hidden,
      [inFlight('p1', now - 1)],
      undefined,
      undefined,
      'agent',
    );
    fixture.seed(settled, [
      inFlight('p1', now - 4),
      terminal('p1', now - 3, 'completed'),
    ]);

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([
      expect.objectContaining({ sessionId: ordinary }),
    ]);
    const inspected = metadataRead.mock.calls.map(([sessionId]) => sessionId);
    expect(inspected.sort()).toEqual([ordinary, hidden].sort());
  });

  it('filters hidden candidates before the visible cap with bounded concurrency', async () => {
    const originalRead =
      SessionService.prototype.readCreationMetadataIfReadable;
    let active = 0;
    let maxActive = 0;
    vi.spyOn(
      SessionService.prototype,
      'readCreationMetadataIfReadable',
    ).mockImplementation(async (...args) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        return await originalRead.apply(fixture.sessionService, args);
      } finally {
        active -= 1;
      }
    });
    const fixture = makeFixture();
    const now = Date.now();
    for (let index = 0; index < 200; index += 1) {
      fixture.seed(
        randomUUID(),
        [inFlight('p1', now + index)],
        undefined,
        undefined,
        'agent',
      );
    }
    const ordinary = randomUUID();
    fixture.seed(
      ordinary,
      [inFlight('p1', now - 1)],
      undefined,
      undefined,
      'channel',
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([
      {
        sessionId: ordinary,
        interruption: 'in_flight',
        lastActivityAt: new Date(now - 1).toISOString(),
      },
    ]);
    expect(response.body.workspaces[0].truncated).toBe(false);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(4);
  });

  it('truncates only after filtering visible candidates', async () => {
    const fixture = makeFixture();
    const now = Date.now();
    const sessionIds = Array.from({ length: 201 }, () => randomUUID());
    for (const [index, sessionId] of sessionIds.entries()) {
      fixture.seed(
        sessionId,
        [inFlight('p1', now + index)],
        undefined,
        undefined,
        'channel',
      );
    }

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toHaveLength(200);
    expect(response.body.workspaces[0].truncated).toBe(true);

    rmSync(fixture.sessionService.getPromptLedgerPath(sessionIds[0]!), {
      force: true,
    });
    const atCap = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });
    expect(atCap.body.workspaces[0].items).toHaveLength(200);
    expect(atCap.body.workspaces[0].truncated).toBe(false);
  });

  it('stops further metadata batches after the client disconnects', async () => {
    const fixture = makeFixture();
    for (let index = 0; index < 6; index += 1) {
      fixture.seed(randomUUID(), [inFlight('p1', Date.now())]);
    }
    let release: () => void = () => {};
    const firstBatch = new Promise<void>((resolve) => {
      release = resolve;
    });
    const metadataRead = vi
      .spyOn(SessionService.prototype, 'readCreationMetadataIfReadable')
      .mockImplementation(async () => {
        await firstBatch;
        return { sourceType: 'channel' };
      });
    const server = fixture.app.listen(0);
    const closed = new Promise<void>((resolve) => {
      server.once('request', (_req: Request, res: Response) => {
        res.once('close', () => resolve());
      });
    });
    const pending = request(server)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });
    pending.end(() => {});
    try {
      await vi.waitFor(() => expect(metadataRead).toHaveBeenCalledTimes(4));
      pending.abort();
      await closed;
      release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(metadataRead).toHaveBeenCalledTimes(4);
    } finally {
      release();
      pending.abort();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it('lists only sessions whose newest prompt is interrupted', async () => {
    const fixture = makeFixture();
    const now = Date.now();
    const crashed = randomUUID();
    const shutdown = randomUUID();
    const settled = randomUUID();
    fixture.seed(crashed, [inFlight('p1', now - 2000)]);
    fixture.seed(shutdown, [
      inFlight('p1', now - 3000),
      terminal('p1', now - 1000, 'error', 'daemon_shutdown'),
    ]);
    fixture.seed(settled, [
      inFlight('p1', now - 4000),
      terminal('p1', now - 500, 'completed'),
    ]);

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.status).toBe(200);
    const member = response.body.workspaces[0];
    expect(member).toMatchObject({
      workspace: fixture.runtime.workspaceId,
      workspaceId: fixture.runtime.workspaceId,
      cwd: fixture.runtime.workspaceCwd,
      v: 1,
      truncated: false,
    });
    expect(
      member.items.map((item: { sessionId: string }) => item.sessionId),
    ).toEqual([shutdown, crashed]);
    expect(
      member.items.map((item: { interruption: string }) => item.interruption),
    ).toEqual(['daemon_shutdown', 'in_flight']);
  });

  it('omits a session whose live prompt is still running', async () => {
    const fixture = makeFixture();
    fixture.seed(randomUUID(), [inFlight('p1', Date.now())]);
    Object.assign(fixture.runtime.bridge, {
      getSessionSummary: (() => ({
        hasActivePrompt: true,
      })) as unknown as AcpSessionBridge['getSessionSummary'],
    });

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.status).toBe(200);
    expect(response.body.workspaces[0].items).toEqual([]);
  });

  it('drops a transcript whose record id is not a persisted session id', async () => {
    const fixture = makeFixture();
    const fileId = randomUUID();
    const invalidRecordId = 'not-a-persisted-session-id';
    fixture.seed(
      fileId,
      [inFlight('p1', Date.now())],
      undefined,
      invalidRecordId,
    );
    appendPromptLedgerRecord(
      fixture.sessionService.getPromptLedgerPath(invalidRecordId),
      inFlight('p1', Date.now()),
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.status).toBe(200);
    expect(response.body.workspaces[0].items).toEqual([]);
  });

  it('drops a transcript whose record id names a different valid session id', async () => {
    const fixture = makeFixture();
    const owned = randomUUID();
    const fileId = randomUUID();
    const otherId = randomUUID();
    fixture.seed(owned, [inFlight('p1', Date.now())]);
    fixture.seed(fileId, [inFlight('p1', Date.now())], undefined, otherId);

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.status).toBe(200);
    expect(
      response.body.workspaces[0].items.map(
        (item: { sessionId: string }) => item.sessionId,
      ),
    ).toEqual([owned]);
  });

  it('omits sessions moved to the archive', async () => {
    const fixture = makeFixture();
    const archived = randomUUID();
    fixture.seed(archived, [inFlight('p1', Date.now())]);
    await fixture.sessionService.archiveSessions([archived]);

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.status).toBe(200);
    expect(response.body.workspaces[0].items).toEqual([]);
  });

  it('omits an orphaned active ledger after its transcript was archived', async () => {
    const fixture = makeFixture();
    const owned = randomUUID();
    const archived = randomUUID();
    fixture.seed(owned, [inFlight('p1', Date.now())]);
    fixture.seed(archived, [inFlight('p1', Date.now())]);
    await fixture.sessionService.archiveSessions([archived]);
    appendPromptLedgerRecord(
      fixture.sessionService.getPromptLedgerPath(archived),
      inFlight('p2', Date.now()),
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.status).toBe(200);
    expect(
      response.body.workspaces[0].items.map(
        (item: { sessionId: string }) => item.sessionId,
      ),
    ).toEqual([owned]);
  });

  it('omits cross-project ledgers sharing the same chats directory', async () => {
    const metadataRead = vi.spyOn(
      SessionService.prototype,
      'readCreationMetadataIfReadable',
    );
    const fixture = makeFixture();
    const owned = randomUUID();
    const foreign = randomUUID();
    const otherWorkspaceCwd = path.join(
      path.dirname(fixture.runtime.workspaceCwd),
      'other-workspace',
    );
    fixture.seed(
      owned,
      [inFlight('p1', Date.now() - 10)],
      fixture.runtime.workspaceCwd,
      owned,
      'channel',
    );
    fixture.seed(
      foreign,
      [inFlight('p1', Date.now())],
      otherWorkspaceCwd,
      foreign,
      'channel',
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.status).toBe(200);
    expect(
      response.body.workspaces[0].items.map(
        (item: { sessionId: string }) => item.sessionId,
      ),
    ).toEqual([owned]);
    expect(
      metadataRead.mock.calls.map(([sessionId]) => sessionId).sort(),
    ).toEqual([owned, foreign].sort());
  });

  it('omits a candidate whose active transcript is a symlink', async () => {
    if (process.platform === 'win32') return;
    const fixture = makeFixture();
    const owned = randomUUID();
    const linked = randomUUID();
    fixture.seed(
      owned,
      [inFlight('p1', Date.now() - 10)],
      undefined,
      undefined,
      'channel',
    );
    const chatsDir = path.dirname(
      fixture.sessionService.getPromptLedgerPath(linked),
    );
    const externalTarget = path.join(
      path.dirname(chatsDir),
      'external-target.jsonl',
    );
    writeFileSync(
      externalTarget,
      `${JSON.stringify({
        uuid: 'source-1',
        parentUuid: null,
        sessionId: linked,
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'session_source',
        systemPayload: { sourceType: 'channel' },
        cwd: fixture.runtime.workspaceCwd,
        version: '1.0.0',
      })}\n`,
      'utf8',
    );
    symlinkSync(externalTarget, path.join(chatsDir, `${linked}.jsonl`));
    appendPromptLedgerRecord(
      fixture.sessionService.getPromptLedgerPath(linked),
      inFlight('p1', Date.now()),
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.status).toBe(200);
    expect(
      response.body.workspaces[0].items.map(
        (item: { sessionId: string }) => item.sessionId,
      ),
    ).toEqual([owned]);
  });

  it('filters recent ledgers before reading transcripts and never reads out-of-window histories', async () => {
    const fixture = makeFixture();
    const now = Date.now();
    const sevenDaysAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);
    const recentInterrupted = randomUUID();
    const recentPlainInterrupted = randomUUID();
    const recentSettled = randomUUID();
    const oldLedgerIds = Array.from({ length: 3 }, () => randomUUID());
    const ledgerlessIds = Array.from({ length: 5 }, () => randomUUID());

    fixture.seed(
      recentInterrupted,
      [inFlight('p1', now)],
      undefined,
      undefined,
      'channel',
    );
    fixture.seed(recentPlainInterrupted, [inFlight('p1', now - 100)]);
    fixture.seed(
      recentSettled,
      [inFlight('p1', now - 1000), terminal('p1', now - 500, 'completed')],
      undefined,
      undefined,
      'channel',
    );
    for (const oldId of oldLedgerIds) {
      fixture.seed(
        oldId,
        [inFlight('p1', sevenDaysAgo.getTime())],
        undefined,
        undefined,
        'channel',
      );
      const oldLedgerPath = fixture.sessionService.getPromptLedgerPath(oldId);
      utimesSync(oldLedgerPath, sevenDaysAgo, sevenDaysAgo);
    }
    const chatsDir =
      fixture.sessionService.getChatsDirForArchiveState('active');
    for (const historyId of ledgerlessIds) {
      writeFileSync(
        path.join(chatsDir, `${historyId}.jsonl`),
        `${JSON.stringify({
          uuid: 'u1',
          parentUuid: null,
          sessionId: historyId,
          timestamp: sevenDaysAgo.toISOString(),
          type: 'user',
          cwd: fixture.runtime.workspaceCwd,
          version: '1.0.0',
          message: { role: 'user', parts: [{ text: 'historical' }] },
        })}\n`,
        'utf8',
      );
    }

    const listAllSpy = vi.spyOn(
      SessionService.prototype,
      'listAllProjectSessionIds',
    );
    const metadataReadSpy = vi.spyOn(
      SessionService.prototype,
      'readCreationMetadataIfReadable',
    );
    const openSpy = vi.spyOn(fs.promises, 'open');
    const createReadStreamSpy = vi.spyOn(fs, 'createReadStream');

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.status).toBe(200);
    expect(
      response.body.workspaces[0].items.map(
        (item: { sessionId: string }) => item.sessionId,
      ),
    ).toEqual([recentInterrupted, recentPlainInterrupted]);
    expect(listAllSpy).not.toHaveBeenCalled();
    expect(
      metadataReadSpy.mock.calls.map(([sessionId]) => sessionId).sort(),
    ).toEqual([recentInterrupted, recentPlainInterrupted].sort());
    expect(createReadStreamSpy).not.toHaveBeenCalled();
    const openedPaths = openSpy.mock.calls.map(([filePath]) =>
      String(filePath),
    );
    const openedLedgers = openedPaths
      .filter((filePath) => filePath.endsWith('.ledger.jsonl'))
      .sort();
    expect(openedLedgers).toEqual(
      [
        fixture.sessionService.getPromptLedgerPath(recentInterrupted),
        fixture.sessionService.getPromptLedgerPath(recentPlainInterrupted),
        fixture.sessionService.getPromptLedgerPath(recentSettled),
      ].sort(),
    );
    const openedTranscripts = openedPaths
      .filter(
        (filePath) =>
          filePath.endsWith('.jsonl') && !filePath.endsWith('.ledger.jsonl'),
      )
      .sort();
    expect(openedTranscripts).toEqual(
      [
        path.join(chatsDir, `${recentInterrupted}.jsonl`),
        path.join(chatsDir, `${recentPlainInterrupted}.jsonl`),
        path.join(chatsDir, `${recentPlainInterrupted}.jsonl`),
        path.join(chatsDir, `${recentPlainInterrupted}.jsonl`),
      ].sort(),
    );
  });

  it('accepts an absolute workspace path', async () => {
    const fixture = makeFixture();
    fixture.seed(randomUUID(), [inFlight('p1', Date.now())]);

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceCwd] });

    expect(response.status).toBe(200);
    expect(response.body.workspaces[0].items).toHaveLength(1);
  });

  it('honours the requested window', async () => {
    const fixture = makeFixture();
    const day = 24 * 60 * 60 * 1000;
    fixture.seed(randomUUID(), [inFlight('p1', Date.now() - 2 * day)]);

    const withinDefault = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });
    expect(withinDefault.body.workspaces[0].items).toEqual([]);

    const withinThreeDays = await request(fixture.app)
      .post('/sessions/recovery')
      .send({
        workspaces: [fixture.runtime.workspaceId],
        sinceMs: 3 * day,
      });
    expect(withinThreeDays.body.workspaces[0].items).toHaveLength(1);
  });

  it('clamps the requested window to 30 days', async () => {
    const fixture = makeFixture();
    const day = 24 * 60 * 60 * 1000;
    fixture.seed(randomUUID(), [inFlight('p1', Date.now() - 40 * day)]);

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({
        workspaces: [fixture.runtime.workspaceId],
        sinceMs: 60 * day,
      });

    expect(response.status).toBe(200);
    expect(response.body.workspaces[0].items).toEqual([]);
  });

  it('reports an unknown workspace as a member error', async () => {
    const fixture = makeFixture();
    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: ['/no/such/workspace'] });

    expect(response.status).toBe(200);
    expect(response.body.workspaces[0]).toMatchObject({
      workspace: '/no/such/workspace',
      error: { code: 'workspace_not_found', status: 404 },
    });
  });

  it('never reads recoveries from a healthy primary for an unavailable secondary', async () => {
    const fixture = makeFixture(true, false);
    const primaryRuntime = fixture.primaryRuntime!;
    const primaryBridge = fixture.primaryBridge!;
    const primaryService = new SessionService(primaryRuntime.workspaceCwd, {
      runtimeBaseDir: fixture.runtime.sessionRuntimeBaseDir,
    });
    const primarySession = randomUUID();
    const ledgerDirectory = path.dirname(
      primaryService.getPromptLedgerPath(primarySession),
    );
    mkdirSync(ledgerDirectory, { recursive: true });
    writeFileSync(
      path.join(ledgerDirectory, `${primarySession}.jsonl`),
      `${JSON.stringify({
        uuid: 'user-1',
        parentUuid: null,
        sessionId: primarySession,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: primaryRuntime.workspaceCwd,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'primary' }] },
      })}\n`,
      'utf8',
    );
    appendPromptLedgerRecord(
      primaryService.getPromptLedgerPath(primarySession),
      inFlight('p1', Date.now()),
    );
    const entry = fixture.registry.getEntryByWorkspaceId(
      fixture.runtime.workspaceId,
    );
    entry!.current!.guard.close();

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0]).toMatchObject({
      workspace: fixture.runtime.workspaceId,
      error: { code: 'workspace_runtime_unavailable', status: 503 },
    });
    expect(primaryBridge.getSessionSummary).not.toHaveBeenCalled();
  });

  it('reports an unavailable runtime without falling back to primary', async () => {
    const fixture = makeFixture();
    const entry = fixture.registry.getEntryByWorkspaceId(
      fixture.runtime.workspaceId,
    );
    expect(entry?.current).toBeDefined();
    entry!.current!.guard.close();

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0]).toMatchObject({
      workspace: fixture.runtime.workspaceId,
      error: { code: 'workspace_runtime_unavailable', status: 503 },
    });
  });

  it('rejects an untrusted workspace', async () => {
    const fixture = makeFixture(false);
    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.status).toBe(200);
    expect(response.body.workspaces[0]).toMatchObject({
      workspace: fixture.runtime.workspaceId,
      error: { code: 'untrusted_workspace', status: 403 },
    });
  });

  it('reports a member read failure as restart_recovery_failed', async () => {
    const fixture = makeFixture();
    vi.spyOn(
      SessionService.prototype,
      'listPromptLedgerSessionIds',
    ).mockRejectedValueOnce(new Error('storage read failed'));

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.status).toBe(200);
    expect(response.body.workspaces[0]).toMatchObject({
      workspace: fixture.runtime.workspaceId,
      error: { code: 'restart_recovery_failed', status: 500 },
    });
  });

  it('rejects an over-limit workspace batch', async () => {
    const fixture = makeFixture();
    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({
        workspaces: Array.from(
          { length: 21 },
          () => fixture.runtime.workspaceId,
        ),
      });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('invalid_restart_recovery_batch_request');
  });

  it('rejects an invalid batch body', async () => {
    const fixture = makeFixture();
    for (const body of [
      {},
      { workspaces: [] },
      { workspaces: [fixture.runtime.workspaceId], sinceMs: 0 },
      { workspaces: [fixture.runtime.workspaceId], extra: true },
    ]) {
      const response = await request(fixture.app)
        .post('/sessions/recovery')
        .send(body);
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('invalid_restart_recovery_batch_request');
    }
  });

  it('reuses cached ledger state on warm requests while reflecting live active-prompt flips immediately', async () => {
    let liveActive = true;
    const interruptedId = randomUUID();
    const fixture = makeFixture();
    vi.mocked(fixture.runtime.bridge.getSessionSummary).mockImplementation(
      (sessionId) => {
        if (sessionId === interruptedId && liveActive) {
          return {
            sessionId,
            hasActivePrompt: true,
            pendingPromptCount: 0,
            sourceType: 'user',
          } as ReturnType<AcpSessionBridge['getSessionSummary']>;
        }
        throw new SessionNotFoundError(sessionId);
      },
    );
    const oldTime = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
    for (let i = 0; i < 6; i += 1) {
      const id = randomUUID();
      fixture.seed(id, [
        inFlight('p1', oldTime.getTime() - 1000),
        terminal('p1', oldTime.getTime(), 'completed'),
      ]);
      utimesSync(
        fixture.sessionService.getPromptLedgerPath(id),
        oldTime,
        oldTime,
      );
    }
    fixture.seed(interruptedId, [inFlight('p1', Date.now() - 60_000)]);
    const recentTs = new Date(Date.now() - 60_000);
    utimesSync(
      fixture.sessionService.getPromptLedgerPath(interruptedId),
      recentTs,
      recentTs,
    );

    // Wait past the 50ms coarse clock tick so chatsDir ctime/mtime settle.
    await new Promise((resolve) => setTimeout(resolve, 75));

    const first = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });
    expect(first.status).toBe(200);
    expect(first.body.workspaces[0].items).toEqual([]);

    // Flip live active state off without touching disk: warm cache must NOT
    // re-list or re-stat ledgers yet must immediately surface the session.
    liveActive = false;
    const listSpy = vi.spyOn(
      SessionService.prototype,
      'listPromptLedgerSessionIds',
    );
    const lstatSpy = vi.spyOn(fs.promises, 'lstat');

    const second = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });
    expect(second.status).toBe(200);
    expect(
      second.body.workspaces[0].items.map(
        (item: { sessionId: string }) => item.sessionId,
      ),
    ).toEqual([interruptedId]);
    expect(listSpy).not.toHaveBeenCalled();
    expect(lstatSpy).not.toHaveBeenCalled();
  });

  it('incrementally refreshes only the written ledger after createPromptLedgerSink appends a terminal', async () => {
    const fixture = makeFixture();
    const interruptedId = randomUUID();
    const oldTime = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
    for (let i = 0; i < 6; i += 1) {
      const id = randomUUID();
      fixture.seed(id, [
        inFlight('p1', oldTime.getTime() - 1000),
        terminal('p1', oldTime.getTime(), 'completed'),
      ]);
      utimesSync(
        fixture.sessionService.getPromptLedgerPath(id),
        oldTime,
        oldTime,
      );
    }
    const recentTime = new Date(Date.now() - 60_000);
    fixture.seed(interruptedId, [inFlight('p1', recentTime.getTime())]);
    utimesSync(
      fixture.sessionService.getPromptLedgerPath(interruptedId),
      recentTime,
      recentTime,
    );

    await new Promise((resolve) => setTimeout(resolve, 75));

    const before = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });
    expect(before.status).toBe(200);
    expect(before.body.workspaces[0].items).toHaveLength(1);

    const listSpy = vi.spyOn(
      SessionService.prototype,
      'listPromptLedgerSessionIds',
    );
    const lstatSpy = vi.spyOn(fs.promises, 'lstat');

    const sink = createPromptLedgerSink(
      fixture.runtime.workspaceCwd,
      fixture.runtime.sessionRuntimeBaseDir,
    );
    sink.appendSync(interruptedId, terminal('p1', Date.now(), 'completed'));

    const after = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });
    expect(after.status).toBe(200);
    expect(after.body.workspaces[0].items).toEqual([]);
    expect(listSpy).not.toHaveBeenCalled();
    expect(lstatSpy).toHaveBeenCalledTimes(1);
  });

  it('preserves request order across a multi-workspace batch executed concurrently', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'qwen-recovery-batch-'));
    roots.push(root);
    const runtimeBaseDir = path.join(root, 'runtime');
    const makeRt = (name: string, primary: boolean, trusted = true) => {
      const cwd = path.join(root, name);
      mkdirSync(cwd, { recursive: true });
      return {
        workspaceId: name,
        workspaceCwd: cwd,
        sessionRuntimeBaseDir: runtimeBaseDir,
        primary,
        trusted,
        env: { mode: 'parent-process' as const, overlayKeys: [] },
        bridge: {
          getSessionSummary: (id: string) => {
            throw new SessionNotFoundError(id);
          },
        } as unknown as AcpSessionBridge,
        workspaceService: {} as WorkspaceRuntime['workspaceService'],
        routeFileSystemFactory: {} as WorkspaceFileSystemFactory,
        clientMcpSenderRegistry:
          {} as WorkspaceRuntime['clientMcpSenderRegistry'],
      };
    };

    const runtimes = [
      makeRt('ws-a', true, true),
      makeRt('ws-b', false, true),
      makeRt('ws-c', false, false),
      makeRt('ws-d', false, true),
      makeRt('ws-e', false, true),
      makeRt('ws-f', false, true),
      makeRt('ws-g', false, true),
    ];
    // Seed ws-d with an interrupted session.
    const wsDService = new SessionService(runtimes[3]!.workspaceCwd, {
      runtimeBaseDir,
    });
    const interruptedId = randomUUID();
    const chatsDir = wsDService.getChatsDirForArchiveState('active');
    mkdirSync(chatsDir, { recursive: true });
    writeFileSync(
      path.join(chatsDir, `${interruptedId}.jsonl`),
      `${JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: interruptedId,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: runtimes[3]!.workspaceCwd,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'hello' }] },
      })}\n`,
      'utf8',
    );
    appendPromptLedgerRecord(
      wsDService.getPromptLedgerPath(interruptedId),
      inFlight('p1', Date.now()),
    );

    const app = express();
    app.use(express.json());
    registerSessionRoutes(app, {
      boundWorkspace: runtimes[0]!.workspaceCwd,
      bridge: runtimes[0]!.bridge,
      workspaceRegistry: createWorkspaceRegistry(runtimes),
      archiveCoordinator: {} as Parameters<
        typeof registerSessionRoutes
      >[1]['archiveCoordinator'],
      mutate: () => (_req: Request, _res: Response, next) => next(),
      sendBridgeError: (res: Response, error: unknown) => {
        res.status(500).json({ error: String(error) });
      },
      languageCodes: [],
      promptDeadlineMs: 1000,
      sessionShellCommandEnabled: false,
    });

    // Count overlapping member reads so replacing the bounded-concurrency
    // batch with a serial loop turns this test red.
    const origList = SessionService.prototype.listPromptLedgerSessionIds;
    let activeMembers = 0;
    let maxActiveMembers = 0;
    vi.spyOn(
      SessionService.prototype,
      'listPromptLedgerSessionIds',
    ).mockImplementation(async function (this: SessionService, state, signal) {
      activeMembers += 1;
      maxActiveMembers = Math.max(maxActiveMembers, activeMembers);
      try {
        await new Promise((resolve) => setImmediate(resolve));
        return await origList.call(this, state, signal);
      } finally {
        activeMembers -= 1;
      }
    });

    // Six healthy members (ws-c is untrusted and missing-ws unknown, so both
    // short-circuit before any enumeration): the cap of 4 is now observable.
    const selectors = [
      'ws-e',
      'ws-c',
      'missing-ws',
      'ws-d',
      'ws-a',
      'ws-b',
      'ws-f',
      'ws-g',
    ];
    const response = await request(app)
      .post('/sessions/recovery')
      .send({ workspaces: selectors });

    expect(response.status).toBe(200);
    expect(
      response.body.workspaces.map(
        (entry: { workspace: string }) => entry.workspace,
      ),
    ).toEqual(selectors);
    expect(response.body.workspaces[1].error).toMatchObject({
      code: 'untrusted_workspace',
      status: 403,
    });
    expect(response.body.workspaces[2].error).toMatchObject({
      code: 'workspace_not_found',
      status: 404,
    });
    expect(
      response.body.workspaces[3].items.map(
        (item: { sessionId: string }) => item.sessionId,
      ),
    ).toEqual([interruptedId]);
    expect(maxActiveMembers).toBeGreaterThan(1);
    expect(maxActiveMembers).toBeLessThanOrEqual(4);
  });

  it('stops starting batch members after the client disconnects mid-batch', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'qwen-recovery-batch-abort-'));
    roots.push(root);
    const runtimeBaseDir = path.join(root, 'runtime');
    const runtimes = Array.from({ length: 6 }, (_, index) => {
      const name = `abort-ws-${index}`;
      const cwd = path.join(root, name);
      mkdirSync(cwd, { recursive: true });
      return {
        workspaceId: name,
        workspaceCwd: cwd,
        sessionRuntimeBaseDir: runtimeBaseDir,
        primary: index === 0,
        trusted: true,
        env: { mode: 'parent-process' as const, overlayKeys: [] },
        bridge: {
          getSessionSummary: (id: string) => {
            throw new SessionNotFoundError(id);
          },
        } as unknown as AcpSessionBridge,
        workspaceService: {} as WorkspaceRuntime['workspaceService'],
        routeFileSystemFactory: {} as WorkspaceFileSystemFactory,
        clientMcpSenderRegistry:
          {} as WorkspaceRuntime['clientMcpSenderRegistry'],
      };
    });

    const registry = createWorkspaceRegistry(runtimes);
    const app = express();
    app.use(express.json());
    registerSessionRoutes(app, {
      boundWorkspace: runtimes[0]!.workspaceCwd,
      bridge: runtimes[0]!.bridge,
      workspaceRegistry: registry,
      archiveCoordinator: {} as Parameters<
        typeof registerSessionRoutes
      >[1]['archiveCoordinator'],
      mutate: () => (_req: Request, _res: Response, next) => next(),
      sendBridgeError: (res: Response, error: unknown) => {
        res.status(500).json({ error: String(error) });
      },
      languageCodes: [],
      promptDeadlineMs: 1000,
      sessionShellCommandEnabled: false,
    });
    // Rethrowing the disconnect AbortError would reach this handler.
    let routeErrors = 0;
    app.use(
      (
        _error: unknown,
        _req: Request,
        _res: Response,
        _next: (error?: unknown) => void,
      ) => {
        routeErrors += 1;
      },
    );

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const origList = SessionService.prototype.listPromptLedgerSessionIds;
    const listSpy = vi
      .spyOn(SessionService.prototype, 'listPromptLedgerSessionIds')
      .mockImplementation(async function (this: SessionService, state, signal) {
        await gate;
        return origList.call(this, state, signal);
      });

    const server = app.listen(0);
    let writesAfterClose = 0;
    let closedFlag = false;
    const closed = new Promise<void>((resolve) => {
      server.once('request', (_req: Request, res: Response) => {
        const json = res.json.bind(res);
        const send = res.send.bind(res);
        res.json = ((...args: Parameters<typeof json>) => {
          if (closedFlag) writesAfterClose += 1;
          return json(...args);
        }) as typeof res.json;
        res.send = ((...args: Parameters<typeof send>) => {
          if (closedFlag) writesAfterClose += 1;
          return send(...args);
        }) as typeof res.send;
        res.once('close', () => {
          closedFlag = true;
          resolve();
        });
      });
    });
    // Selector resolution is the first thing a member does, before any abort
    // check, so it counts members the scheduler actually started.
    const origResolve = registry.getEntryByWorkspaceId.bind(registry);
    const startedSelectors = new Set<string>();
    vi.spyOn(registry, 'getEntryByWorkspaceId').mockImplementation(
      (selector) => {
        startedSelectors.add(selector);
        return origResolve(selector);
      },
    );

    const pending = request(server)
      .post('/sessions/recovery')
      .send({ workspaces: runtimes.map((runtime) => runtime.workspaceId) });
    pending.end(() => {});
    try {
      // The scheduler admits four members; the remaining two must never start.
      await vi.waitFor(() => expect(listSpy).toHaveBeenCalledTimes(4));
      pending.abort();
      await closed;
      release();
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      expect(listSpy).toHaveBeenCalledTimes(4);
      expect(startedSelectors.size).toBe(4);
      expect(writesAfterClose).toBe(0);
      expect(routeErrors).toBe(0);
    } finally {
      release();
      pending.abort();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it('keeps the ledger cache warm across a persistence-only organization PATCH', async () => {
    const fixture = makeFixture();
    const pinned = randomUUID();
    const recent = Date.now() - 60_000;
    fixture.seed(pinned, [inFlight('p1', recent)]);
    const old = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
    for (let i = 0; i < 6; i += 1) {
      const id = randomUUID();
      fixture.seed(id, [
        inFlight('p1', old.getTime() - 1000),
        terminal('p1', old.getTime(), 'completed'),
      ]);
      utimesSync(fixture.sessionService.getPromptLedgerPath(id), old, old);
    }
    const recentDate = new Date(recent);
    utimesSync(
      fixture.sessionService.getPromptLedgerPath(pinned),
      recentDate,
      recentDate,
    );
    await new Promise((resolve) => setTimeout(resolve, 75));

    const first = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });
    expect(first.status).toBe(200);
    expect(first.body.workspaces[0].items).toHaveLength(1);

    const listSpy = vi.spyOn(
      SessionService.prototype,
      'listPromptLedgerSessionIds',
    );
    const lstatSpy = vi.spyOn(fs.promises, 'lstat');

    // Pinning only rewrites session-organization.v1.json: no ledger moves, so
    // the recovery cache must stay on its warm path.
    const patch = await request(fixture.app)
      .patch(`/session/${pinned}/organization`)
      .send({ isPinned: true });
    expect(patch.status).toBe(200);
    // The warm-path claim only means something if the PATCH really wrote.
    expect(patch.body.isPinned).toBe(true);

    const after = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });
    expect(after.status).toBe(200);
    expect(after.body.workspaces[0].items).toHaveLength(1);
    expect(listSpy).not.toHaveBeenCalled();
    expect(lstatSpy).not.toHaveBeenCalled();
  });

  it('detects an archive from the directory change without an invalidation hook', async () => {
    const fixture = makeFixture();
    const archived = randomUUID();
    const recent = Date.now() - 60_000;
    fixture.seed(archived, [inFlight('p1', recent)]);
    const recentDate = new Date(recent);
    utimesSync(
      fixture.sessionService.getPromptLedgerPath(archived),
      recentDate,
      recentDate,
    );
    await new Promise((resolve) => setTimeout(resolve, 75));

    const before = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });
    expect(before.status).toBe(200);
    expect(before.body.workspaces[0].items).toHaveLength(1);

    const listSpy = vi.spyOn(
      SessionService.prototype,
      'listPromptLedgerSessionIds',
    );
    const readdirSpy = vi.spyOn(fs.promises, 'readdir');
    await fixture.sessionService.archiveSessions([archived]);

    const after = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });
    expect(after.status).toBe(200);
    expect(after.body.workspaces[0].items).toEqual([]);
    // Moving the ledger out changed the chats directory, so the warm path
    // reconciled by listing it instead of trusting the cached verdict.
    expect(readdirSpy).toHaveBeenCalled();
    expect(listSpy).not.toHaveBeenCalled();
  });

  it('surfaces autoContinueCircuitBroken and unplannedRecoveryCount on circuit-broken items', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    const now = Date.now();
    fixture.seed(sessionId, [inFlight('p1', now - 4_000)]);
    const ledgerPath = fixture.sessionService.getPromptLedgerPath(sessionId);
    for (let i = 1; i <= 3; i += 1) {
      appendPromptLedgerAutoContinueAttempt(ledgerPath, {
        promptId: `p${i}`,
        cause: 'in_flight',
        attempt: i,
        at: now - (4 - i) * 1_000 + 500,
      });
      appendPromptLedgerRecord(
        ledgerPath,
        inFlight(`p${i + 1}`, now - (3 - i) * 1_000),
      );
    }

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });
    expect(response.status).toBe(200);
    expect(response.body.workspaces[0].items).toEqual([
      expect.objectContaining({
        sessionId,
        interruption: 'in_flight',
        autoContinueCircuitBroken: true,
        unplannedRecoveryCount: 3,
      }),
    ]);
  });
});
