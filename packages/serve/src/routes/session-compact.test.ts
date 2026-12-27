/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerSessionCompactRoutes } from './session-compact.js';

const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';
const SESSION_MISSING = '33333333-3333-4333-8333-333333333333';

const U1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const A1 = 'aaaaaaaa-0000-4000-8000-000000000002';
const U2 = 'aaaaaaaa-0000-4000-8000-000000000003';
const T1 = 'aaaaaaaa-0000-4000-8000-000000000004';
const T2 = 'aaaaaaaa-0000-4000-8000-000000000005';
const U3 = 'aaaaaaaa-0000-4000-8000-000000000006';

function compactableRecords(sessionId: string, cwd: string): string[] {
  const base = {
    sessionId,
    cwd,
    timestamp: '2026-12-10T00:00:00.000Z',
    version: '0.30.0',
  };
  const title = { customTitle: 'T', titleSource: 'manual' };
  return [
    JSON.stringify({
      ...base,
      uuid: U1,
      parentUuid: null,
      type: 'user',
      message: { role: 'user', parts: [{ text: 'Hello' }] },
    }),
    JSON.stringify({
      ...base,
      uuid: A1,
      parentUuid: U1,
      type: 'system',
      subtype: 'attribution_snapshot',
      systemPayload: {
        snapshot: {
          type: 'attribution-snapshot',
          version: 1,
          surface: 'cli',
          fileStates: {},
          promptCount: 1,
          promptCountAtLastCommit: 0,
        },
      },
    }),
    JSON.stringify({
      ...base,
      uuid: U2,
      parentUuid: A1,
      type: 'assistant',
      message: { role: 'model', parts: [{ text: 'Hi' }] },
    }),
    JSON.stringify({
      ...base,
      uuid: T1,
      parentUuid: U2,
      type: 'system',
      subtype: 'custom_title',
      systemPayload: title,
    }),
    JSON.stringify({
      ...base,
      uuid: T2,
      parentUuid: T1,
      type: 'system',
      subtype: 'custom_title',
      systemPayload: title,
    }),
  ];
}

async function writePersistedSession(
  runtimeBaseDir: string,
  workspaceCwd: string,
  sessionId: string,
  opts: { archived?: boolean; compactable?: boolean } = {},
): Promise<string> {
  return Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, async () => {
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const dir = service.getChatsDirForArchiveState(
      opts.archived ? 'archived' : 'active',
    );
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, `${sessionId}.jsonl`);
    const lines = opts.compactable
      ? compactableRecords(sessionId, workspaceCwd)
      : [
          JSON.stringify({
            uuid: 'u-1',
            parentUuid: null,
            sessionId,
            cwd: workspaceCwd,
            timestamp: '2026-12-10T00:00:00.000Z',
            type: 'user',
            message: { role: 'user', parts: [{ text: 'Hello' }] },
          }),
        ];
    await fs.writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
    return filePath;
  });
}

function makeRuntime(opts: {
  workspaceId: string;
  workspaceCwd: string;
  runtimeBaseDir: string;
  primary: boolean;
  trusted: boolean;
  liveSessionIds?: string[];
}): WorkspaceRuntime {
  const liveSet = new Set(opts.liveSessionIds ?? []);
  const bridge = {
    getSessionSummary: vi.fn((id: string) => {
      if (!liveSet.has(id)) throw new SessionNotFoundError(id);
      return { sessionId: id };
    }),
    listSessions: vi.fn(() => [...liveSet].map((sessionId) => ({ sessionId }))),
    getLiveAndPendingSessionIds: vi.fn(() => [...liveSet]),
  } as unknown as AcpSessionBridge;
  return {
    workspaceId: opts.workspaceId,
    workspaceCwd: opts.workspaceCwd,
    sessionRuntimeBaseDir: opts.runtimeBaseDir,
    primary: opts.primary,
    trusted: opts.trusted,
    bridge,
    dispose: vi.fn(async () => undefined),
  } as unknown as WorkspaceRuntime;
}

describe('session-compact routes', () => {
  let tmpRoot: string;
  let wsA: string;
  let wsB: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-compact-route-'));
    wsA = path.join(tmpRoot, 'ws-a');
    wsB = path.join(tmpRoot, 'ws-b');
    runtimeBaseDir = path.join(tmpRoot, 'qwen-home');
    await fs.mkdir(wsA, { recursive: true });
    await fs.mkdir(wsB, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  function buildApp(runtimes: WorkspaceRuntime[]) {
    const registry = createWorkspaceRegistry(runtimes);
    const app = express();
    app.use(express.json());
    const pass: RequestHandler = (_req, _res, next) => next();
    const mutate = vi.fn(() => pass);
    const archiveCoordinator = new SessionArchiveCoordinator();
    const runSharedManySpy = vi.spyOn(archiveCoordinator, 'runSharedMany');
    registerSessionCompactRoutes(app, {
      workspaceRegistry: registry,
      archiveCoordinator,
      mutate,
      sendBridgeError,
    });
    return { app, registry, mutate, runSharedManySpy };
  }

  function secondaryRuntime() {
    return makeRuntime({
      workspaceId: 'ws-b',
      workspaceCwd: wsB,
      runtimeBaseDir,
      primary: false,
      trusted: true,
    });
  }

  function primaryRuntime(liveSessionIds?: string[]) {
    return makeRuntime({
      workspaceId: 'ws-a',
      workspaceCwd: wsA,
      runtimeBaseDir,
      primary: true,
      trusted: true,
      ...(liveSessionIds ? { liveSessionIds } : {}),
    });
  }

  it('rejects invalid traversal session ids with 400 before runtime lookup', async () => {
    const { app } = buildApp([primaryRuntime()]);
    const legacy = await request(app).post('/session/..%2Fescape/compact');
    expect(legacy.status).toBe(400);
    expect(legacy.body.code).toBe('invalid_session_id');
    const qualified = await request(app).post(
      `/workspaces/${encodeURIComponent(wsA)}/session/..%2Fescape/compact`,
    );
    expect(qualified.status).toBe(400);
    expect(qualified.body.code).toBe('invalid_session_id');
  });

  it('compacts a cold secondary-workspace session and returns the exact contract body', async () => {
    const filePath = await writePersistedSession(
      runtimeBaseDir,
      wsB,
      SESSION_B,
      { compactable: true },
    );
    const before = (await fs.stat(filePath)).size;
    const { app, mutate, runSharedManySpy } = buildApp([
      primaryRuntime(),
      secondaryRuntime(),
    ]);
    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(wsB)}/session/${SESSION_B}/compact`,
      )
      .send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      v: 1,
      sessionId: SESSION_B,
      status: 'compacted',
      beforeBytes: before,
      afterBytes: expect.any(Number),
      savedBytes: expect.any(Number),
      removedRecords: { attributionSnapshots: 1, redundantReanchors: 1 },
      rewiredParentUuids: 2,
      migratedAttributionSidecar: true,
    });
    expect(res.body.afterBytes).toBeLessThan(before);
    expect(res.body.savedBytes).toBe(before - res.body.afterBytes);
    expect((await fs.stat(filePath)).size).toBe(res.body.afterBytes);
    expect(mutate).toHaveBeenCalledTimes(2);
    expect(mutate).toHaveBeenNthCalledWith(1, { strict: true });
    expect(mutate).toHaveBeenNthCalledWith(2, { strict: true });
    expect(runSharedManySpy).toHaveBeenCalledWith(
      [SESSION_B],
      expect.any(Function),
    );
  });

  it('compacts an archived session without changing its archive state', async () => {
    const filePath = await writePersistedSession(
      runtimeBaseDir,
      wsB,
      SESSION_B,
      { compactable: true, archived: true },
    );
    const before = (await fs.stat(filePath)).size;
    const { app } = buildApp([primaryRuntime(), secondaryRuntime()]);
    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(wsB)}/session/${SESSION_B}/compact`,
      )
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('compacted');
    const after = await fs.stat(filePath);
    expect(after.size).toBe(res.body.afterBytes);
    expect(after.size).toBeLessThan(before);
    const location = await Storage.runWithResolvedRuntimeBaseDir(
      runtimeBaseDir,
      () =>
        new SessionService(wsB, { runtimeBaseDir }).getSessionLocation(
          SESSION_B,
        ),
    );
    expect(location).toBe('archived');
    const activePath = await Storage.runWithResolvedRuntimeBaseDir(
      runtimeBaseDir,
      async () =>
        path.join(
          new SessionService(wsB, {
            runtimeBaseDir,
          }).getChatsDirForArchiveState('active'),
          `${SESSION_B}.jsonl`,
        ),
    );
    await expect(fs.stat(activePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a present non-boolean dryRun with 400 and leaves the transcript alone', async () => {
    const filePath = await writePersistedSession(
      runtimeBaseDir,
      wsB,
      SESSION_B,
      { compactable: true },
    );
    const before = await fs.readFile(filePath, 'utf8');
    const { app } = buildApp([primaryRuntime(), secondaryRuntime()]);
    for (const route of [
      `/workspaces/${encodeURIComponent(wsB)}/session/${SESSION_B}/compact`,
      `/session/${SESSION_B}/compact`,
    ]) {
      const res = await request(app).post(route).send({ dryRun: 'true' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_dry_run');
    }
    expect(await fs.readFile(filePath, 'utf8')).toBe(before);
  });

  it('returns workspace_runtime_unavailable when the session lives in a draining workspace', async () => {
    const secondary = secondaryRuntime();
    const { app, registry } = buildApp([primaryRuntime(), secondary]);
    expect(registry.beginDrain(secondary)).toBe(true);
    const filePath = await writePersistedSession(
      runtimeBaseDir,
      wsB,
      SESSION_B,
      { compactable: true },
    );
    const before = await fs.readFile(filePath, 'utf8');
    const res = await request(app)
      .post(`/session/${SESSION_B}/compact`)
      .send({});
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(await fs.readFile(filePath, 'utf8')).toBe(before);
  });

  it('returns 409 session_busy for a live session and leaves the bytes alone', async () => {
    const filePath = await writePersistedSession(
      runtimeBaseDir,
      wsA,
      SESSION_A,
      { compactable: true },
    );
    const before = await fs.readFile(filePath, 'utf8');
    const { app } = buildApp([primaryRuntime([SESSION_A])]);
    const res = await request(app)
      .post(`/session/${SESSION_A}/compact`)
      .send({});
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: expect.any(String),
      code: 'session_busy',
      sessionId: SESSION_A,
    });
    expect(await fs.readFile(filePath, 'utf8')).toBe(before);
  });

  it('returns 404 session_not_found for an unknown session', async () => {
    const { app } = buildApp([primaryRuntime(), secondaryRuntime()]);
    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(wsB)}/session/${SESSION_MISSING}/compact`,
      )
      .send({});
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: expect.any(String),
      code: 'session_not_found',
      sessionId: SESSION_MISSING,
    });
  });

  it('dry-run reports the projection without rewriting the transcript', async () => {
    const filePath = await writePersistedSession(
      runtimeBaseDir,
      wsB,
      SESSION_B,
      { compactable: true },
    );
    const before = await fs.stat(filePath);
    const { app } = buildApp([primaryRuntime(), secondaryRuntime()]);
    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(wsB)}/session/${SESSION_B}/compact`,
      )
      .send({ dryRun: true });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('dry_run');
    expect(res.body.afterBytes).toBeLessThan(before.size);
    const after = await fs.stat(filePath);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it('reports already_compact for a transcript without redundancy', async () => {
    await writePersistedSession(runtimeBaseDir, wsB, SESSION_B);
    const { app } = buildApp([primaryRuntime(), secondaryRuntime()]);
    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(wsB)}/session/${SESSION_B}/compact`,
      )
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('already_compact');
    expect(res.body.savedBytes).toBe(0);
  });

  it('refuses an untrusted workspace without falling back to primary', async () => {
    await writePersistedSession(runtimeBaseDir, wsA, SESSION_A, {
      compactable: true,
    });
    const untrusted = makeRuntime({
      workspaceId: 'ws-b',
      workspaceCwd: wsB,
      runtimeBaseDir,
      primary: false,
      trusted: false,
    });
    const { app } = buildApp([primaryRuntime(), untrusted]);
    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(wsB)}/session/${SESSION_A}/compact`,
      )
      .send({});
    expect(res.status).toBe(403);
  });

  it('rejects an untrusted selector on the legacy route with 403', async () => {
    await writePersistedSession(runtimeBaseDir, wsB, SESSION_B, {
      compactable: true,
    });
    const untrusted = makeRuntime({
      workspaceId: 'ws-b',
      workspaceCwd: wsB,
      runtimeBaseDir,
      primary: false,
      trusted: false,
    });
    const { app } = buildApp([primaryRuntime(), untrusted]);
    const res = await request(app)
      .post(`/session/${SESSION_B}/compact`)
      .send({ workspace: 'ws-b' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('untrusted_workspace');
  });

  it('rejects an unknown workspace selector with workspace_mismatch', async () => {
    const { app } = buildApp([primaryRuntime()]);
    const res = await request(app)
      .post(`/workspaces/not-a-workspace/session/${SESSION_A}/compact`)
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('workspace_mismatch');
  });

  it('honors a body workspace selector on the legacy route', async () => {
    const filePath = await writePersistedSession(
      runtimeBaseDir,
      wsB,
      SESSION_B,
      { compactable: true },
    );
    const { app } = buildApp([primaryRuntime(), secondaryRuntime()]);
    const res = await request(app)
      .post(`/session/${SESSION_B}/compact`)
      .send({ workspace: 'ws-b' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('compacted');
    expect((await fs.stat(filePath)).size).toBe(res.body.afterBytes);
  });

  it('honors a query workspace selector on the legacy route', async () => {
    await writePersistedSession(runtimeBaseDir, wsB, SESSION_B, {
      compactable: true,
    });
    const { app } = buildApp([primaryRuntime(), secondaryRuntime()]);
    const res = await request(app)
      .post(`/session/${SESSION_B}/compact?workspace=ws-b`)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('compacted');
  });

  it('resolves the persisted owner across runtimes without a selector', async () => {
    const filePath = await writePersistedSession(
      runtimeBaseDir,
      wsB,
      SESSION_B,
      { compactable: true },
    );
    const { app } = buildApp([primaryRuntime(), secondaryRuntime()]);
    const res = await request(app)
      .post(`/session/${SESSION_B}/compact`)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('compacted');
    expect((await fs.stat(filePath)).size).toBe(res.body.afterBytes);
  });

  it('returns 404 when no managed runtime owns the persisted session', async () => {
    const { app } = buildApp([primaryRuntime(), secondaryRuntime()]);
    const res = await request(app)
      .post(`/session/${SESSION_MISSING}/compact`)
      .send({});
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('session_not_found');
  });

  it('fails closed with 422 when a removed record is referenced outside parentUuid', async () => {
    const filePath = await Storage.runWithResolvedRuntimeBaseDir(
      runtimeBaseDir,
      async () => {
        const service = new SessionService(wsB, { runtimeBaseDir });
        const dir = service.getChatsDirForArchiveState('active');
        await fs.mkdir(dir, { recursive: true });
        const target = path.join(dir, `${SESSION_B}.jsonl`);
        const records = compactableRecords(SESSION_B, wsB);
        records.push(
          JSON.stringify({
            uuid: U3,
            parentUuid: T2,
            sessionId: SESSION_B,
            cwd: wsB,
            timestamp: '2026-12-10T00:00:02.000Z',
            type: 'user',
            toolCallsMetadata: [{ recordId: A1 }],
          }),
        );
        await fs.writeFile(target, `${records.join('\n')}\n`, 'utf8');
        return target;
      },
    );
    const before = await fs.readFile(filePath, 'utf8');
    const { app } = buildApp([primaryRuntime(), secondaryRuntime()]);
    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(wsB)}/session/${SESSION_B}/compact`,
      )
      .send({});
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('transcript_compact_unsafe');
    expect(await fs.readFile(filePath, 'utf8')).toBe(before);
  });
});
