/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  SessionMetadataUpdate,
  SessionPrInfo,
} from '@qwen-code/acp-bridge/bridgeTypes';
import {
  readSessionPrsDetailed,
  upsertSessionPr,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerSessionRoutes } from './session.js';
import { registerSessionPrBindingsRoutes } from './session-pr-bindings.js';

const SESSION_LIVE = '11111111-1111-4111-8111-111111111111';
const SESSION_PERSISTED = '22222222-2222-4222-8222-222222222222';
const SESSION_ARCHIVED = '33333333-3333-4333-8333-333333333333';

function makeChatLine(sessionId: string, cwd: string): string {
  return `${JSON.stringify({
    uuid: randomUUID(),
    parentUuid: null,
    sessionId,
    timestamp: '2026-12-15T00:00:00.000Z',
    type: 'user',
    cwd,
    version: '1.0.0',
    message: { role: 'user', parts: [{ text: 'hello' }] },
  })}\n`;
}

describe('session PR unbind routes', () => {
  let tmpRoot: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-pr-unbind-'));
    workspaceCwd = path.join(tmpRoot, 'repo');
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    await fs.mkdir(workspaceCwd, { recursive: true });
    await fs.mkdir(runtimeBaseDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  function makeFixture(liveIds: Set<string>) {
    const livePrs = new Map<string, SessionPrInfo[]>();
    let catalogRevision = 0;
    const setSessionPrs = vi.fn(
      (
        sessionId: string,
        prs: SessionPrInfo[],
        _options?: { forceNotify?: boolean },
      ) => {
        livePrs.set(sessionId, prs);
      },
    );
    const initializeSessionTitle = vi.fn(() => ({ displayName: 'Init' }));
    const markSessionCatalogChanged = vi.fn(() => {
      catalogRevision += 1;
    });
    const updateSessionMetadata = vi.fn(
      (sessionId: string, metadata: SessionMetadataUpdate) => {
        if (!liveIds.has(sessionId)) {
          throw new SessionNotFoundError(sessionId);
        }
        const current = livePrs.get(sessionId) ?? [];
        if (metadata.pr) {
          const next = [
            ...current.filter((p) => p.number !== metadata.pr!.number),
            metadata.pr,
          ];
          livePrs.set(sessionId, next);
          catalogRevision += 1;
          return { prs: next };
        }
        if (metadata.unbindPr) {
          const next = current.filter(
            (p) => p.number !== metadata.unbindPr!.number,
          );
          if (next.length !== current.length) {
            livePrs.set(sessionId, next);
            catalogRevision += 1;
          }
          return { prs: next };
        }
        return {};
      },
    );
    const bridge = {
      hasSession: (id: string) => liveIds.has(id),
      getSessionCatalogVersion: () => ({ revision: catalogRevision }),
      getSessionSummary: (id: string) =>
        liveIds.has(id)
          ? { sessionId: id, workspaceCwd, prs: livePrs.get(id) }
          : undefined,
      listSessions: () =>
        Array.from(liveIds).map((sessionId) => ({
          sessionId,
          workspaceCwd,
          prs: livePrs.get(sessionId),
        })),
      listWorkspaceSessions: () =>
        Array.from(liveIds).map((sessionId) => ({
          sessionId,
          workspaceCwd,
          prs: livePrs.get(sessionId),
        })),
      seedSessionPrs: (sessionId: string, prs: SessionPrInfo[]) => {
        if (!livePrs.has(sessionId) || livePrs.get(sessionId)!.length === 0) {
          livePrs.set(sessionId, prs);
        }
      },
      setSessionPrs,
      updateSessionMetadata,
      initializeSessionTitle,
      markSessionCatalogChanged,
    } as unknown as AcpSessionBridge;

    const runtime = {
      workspaceId: randomUUID(),
      workspaceCwd,
      sessionRuntimeBaseDir: runtimeBaseDir,
      primary: true,
      trusted: true,
      routeFileSystemFactory: { sshWorkspace: false },
      env: {
        mode: 'parent-process',
        overlayKeys: [],
        effectiveEnv: process.env,
      },
      bridge,
    } as unknown as WorkspaceRuntime;

    const registry = createWorkspaceRegistry([runtime]);
    const archiveCoordinator = new SessionArchiveCoordinator();
    const app = express();
    app.use(express.json());
    registerSessionPrBindingsRoutes(app, {
      workspaceRegistry: registry,
      sendBridgeError,
    });
    registerSessionRoutes(app, {
      boundWorkspace: workspaceCwd,
      bridge,
      workspaceRegistry: registry,
      archiveCoordinator,
      mutate: () => (_req, _res, next) => next(),
      sendBridgeError,
      sessionShellCommandEnabled: true,
      languageCodes: ['en'],
    });
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    return {
      app,
      archiveCoordinator,
      service,
      livePrs,
      setSessionPrs,
      updateSessionMetadata,
      initializeSessionTitle,
      markSessionCatalogChanged,
    };
  }

  it('unbinds on PATCH /session/:id/metadata, writes {"prs": []} tombstone, and surfaces observed unbind on /sessions/pr-bindings', async () => {
    const f = makeFixture(new Set([SESSION_LIVE]));
    const sidecarPath = f.service.getPrSessionPathForArchiveState(
      SESSION_LIVE,
      'active',
    );
    await upsertSessionPr(sidecarPath, {
      number: 42,
      url: 'https://github.com/QwenLM/qwen-code/pull/42',
      state: 'open',
      source: 'create',
    });

    const before = await request(f.app).get('/sessions/pr-bindings');
    expect(before.status).toBe(200);
    expect(before.body.bindings).toEqual([
      expect.objectContaining({
        sessionId: SESSION_LIVE,
        prs: [expect.objectContaining({ number: 42 })],
      }),
    ]);

    const res = await request(f.app)
      .patch(`/session/${SESSION_LIVE}/metadata`)
      .send({
        unbindPr: {
          number: 42,
          url: 'https://github.com/QwenLM/qwen-code/pull/42',
        },
      });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sessionId: SESSION_LIVE, prs: [] });
    expect(f.setSessionPrs).toHaveBeenCalledWith(SESSION_LIVE, []);
    expect(await readSessionPrsDetailed(sidecarPath)).toEqual({
      status: 'ok',
      prs: [],
    });

    const after = await request(f.app).get('/sessions/pr-bindings');
    expect(after.status).toBe(200);
    expect(after.body.bindings).toEqual([
      expect.objectContaining({
        sessionId: SESSION_LIVE,
        prs: [],
      }),
    ]);
  });

  it('unbinds non-live persisted active and archived sessions on PATCH /workspaces/:workspace/session/:id/metadata', async () => {
    const f = makeFixture(new Set());
    const activeSidecar = f.service.getPrSessionPathForArchiveState(
      SESSION_PERSISTED,
      'active',
    );
    const activeJsonl = path.join(
      path.dirname(activeSidecar),
      `${SESSION_PERSISTED}.jsonl`,
    );
    await fs.mkdir(path.dirname(activeJsonl), { recursive: true });
    await fs.writeFile(
      activeJsonl,
      makeChatLine(SESSION_PERSISTED, workspaceCwd),
      'utf8',
    );
    await upsertSessionPr(activeSidecar, {
      number: 100,
      url: 'https://github.com/QwenLM/qwen-code/pull/100',
      state: 'open',
      source: 'create',
    });
    await upsertSessionPr(activeSidecar, {
      number: 200,
      url: 'https://github.com/QwenLM/qwen-code/pull/200',
      state: 'merged',
      source: 'create',
    });

    const archivedSidecar = f.service.getPrSessionPathForArchiveState(
      SESSION_ARCHIVED,
      'archived',
    );
    const archivedJsonl = path.join(
      path.dirname(archivedSidecar),
      `${SESSION_ARCHIVED}.jsonl`,
    );
    await fs.mkdir(path.dirname(archivedJsonl), { recursive: true });
    await fs.writeFile(
      archivedJsonl,
      makeChatLine(SESSION_ARCHIVED, workspaceCwd),
      'utf8',
    );
    await upsertSessionPr(archivedSidecar, {
      number: 300,
      url: 'https://github.com/QwenLM/qwen-code/pull/300',
      state: 'closed',
      source: 'create',
    });

    const encodedWs = encodeURIComponent(workspaceCwd);
    const activeRes = await request(f.app)
      .patch(`/workspaces/${encodedWs}/session/${SESSION_PERSISTED}/metadata`)
      .send({ unbindPr: { number: 100 } });
    expect(activeRes.status).toBe(200);
    expect(activeRes.body.prs).toEqual([
      expect.objectContaining({ number: 200, state: 'merged' }),
    ]);

    const archivedRes = await request(f.app)
      .patch(`/workspaces/${encodedWs}/session/${SESSION_ARCHIVED}/metadata`)
      .send({ unbindPr: { number: 300 } });
    expect(archivedRes.status).toBe(200);
    expect(archivedRes.body.prs).toEqual([]);
    expect(await readSessionPrsDetailed(archivedSidecar)).toEqual({
      status: 'ok',
      prs: [],
    });
    expect(f.markSessionCatalogChanged).toHaveBeenCalled();
  });

  it('rejects pr + unbindPr together, rejects malformed unbindPr, and does not short-circuit initialDisplayName', async () => {
    const f = makeFixture(new Set([SESSION_LIVE]));
    const combined = await request(f.app)
      .patch(`/session/${SESSION_LIVE}/metadata`)
      .send({
        pr: { number: 10, url: 'https://github.com/o/r/pull/10' },
        unbindPr: { number: 10 },
      });
    expect(combined.status).toBe(400);
    expect(combined.body).toMatchObject({
      code: 'invalid_metadata',
      field: 'unbindPr',
    });
    expect(f.updateSessionMetadata).not.toHaveBeenCalled();

    const badShape = await request(f.app)
      .patch(`/session/${SESSION_LIVE}/metadata`)
      .send({ unbindPr: { number: 0 } });
    expect(badShape.status).toBe(400);
    expect(badShape.body).toMatchObject({
      code: 'invalid_metadata',
      field: 'unbindPr',
    });

    const badUrl = await request(f.app)
      .patch(`/session/${SESSION_LIVE}/metadata`)
      .send({ unbindPr: { number: 10, url: 'javascript:alert(1)' } });
    expect(badUrl.status).toBe(400);
    expect(badUrl.body).toMatchObject({
      code: 'invalid_metadata',
      field: 'unbindPr',
    });

    const withInit = await request(f.app)
      .patch(`/session/${SESSION_LIVE}/metadata`)
      .send({
        initialDisplayName: 'Should not shortcut',
        unbindPr: { number: 10 },
      });
    expect(withInit.status).toBe(200);
    expect(f.initializeSessionTitle).not.toHaveBeenCalled();
    expect(f.updateSessionMetadata).toHaveBeenCalledTimes(1);
  });

  it('leaves a corrupt sidecar untouched and preserves surviving live bindings', async () => {
    const f = makeFixture(new Set([SESSION_LIVE]));
    f.livePrs.set(SESSION_LIVE, [
      { number: 10, url: 'https://github.com/o/r/pull/10' },
      { number: 20, url: 'https://github.com/o/r/pull/20' },
    ]);
    const sidecarPath = f.service.getPrSessionPathForArchiveState(
      SESSION_LIVE,
      'active',
    );
    await fs.mkdir(path.dirname(sidecarPath), { recursive: true });
    await fs.writeFile(sidecarPath, '{corrupt', 'utf8');

    const res = await request(f.app)
      .patch(`/session/${SESSION_LIVE}/metadata`)
      .send({ unbindPr: { number: 10 } });
    expect(res.status).toBe(200);
    expect(res.body.prs).toEqual([
      { number: 20, url: 'https://github.com/o/r/pull/20' },
    ]);
    expect(await fs.readFile(sidecarPath, 'utf8')).toBe('{corrupt');
  });

  it('allows workspace metadata unbind concurrently with shared readers while still rejecting during an exclusive archive lease', async () => {
    const f = makeFixture(new Set([SESSION_LIVE]));
    const sidecarPath = f.service.getPrSessionPathForArchiveState(
      SESSION_LIVE,
      'active',
    );
    await upsertSessionPr(sidecarPath, {
      number: 42,
      url: 'https://github.com/QwenLM/qwen-code/pull/42',
      state: 'open',
      source: 'create',
    });
    const encodedWs = encodeURIComponent(workspaceCwd);

    // While a shared reader (active prompt / transcript / PR refresh) holds
    // runSharedMany, workspace-qualified metadata unbind must succeed.
    let releaseShared!: () => void;
    const sharedHeld = new Promise<void>((resolve) => {
      releaseShared = resolve;
    });
    let sharedStarted!: () => void;
    const sharedReady = new Promise<void>((resolve) => {
      sharedStarted = resolve;
    });
    const sharedTask = f.archiveCoordinator.runSharedMany(
      [SESSION_LIVE],
      async () => {
        sharedStarted();
        await sharedHeld;
      },
    );
    await sharedReady;
    try {
      const res = await request(f.app)
        .patch(`/workspaces/${encodedWs}/session/${SESSION_LIVE}/metadata`)
        .send({ unbindPr: { number: 42 } });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ sessionId: SESSION_LIVE, prs: [] });
    } finally {
      releaseShared();
      await sharedTask;
    }

    // While an exclusive archive/delete lease holds runExclusiveMany, the
    // route must still reject with 409.
    let releaseExclusive!: () => void;
    const exclusiveHeld = new Promise<void>((resolve) => {
      releaseExclusive = resolve;
    });
    let exclusiveStarted!: () => void;
    const exclusiveReady = new Promise<void>((resolve) => {
      exclusiveStarted = resolve;
    });
    const exclusiveTask = f.archiveCoordinator.runExclusiveMany(
      [SESSION_LIVE],
      async () => {
        exclusiveStarted();
        await exclusiveHeld;
      },
    );
    await exclusiveReady;
    try {
      const blocked = await request(f.app)
        .patch(`/workspaces/${encodedWs}/session/${SESSION_LIVE}/metadata`)
        .send({ unbindPr: { number: 42 } });
      expect(blocked.status).toBe(409);
      expect(blocked.body.error).toContain('is being archived or unarchived');
    } finally {
      releaseExclusive();
      await exclusiveTask;
    }
  });

  it('forces catalog/event notification when unbinding an out-of-band disk PR absent from live entry.prs', async () => {
    const f = makeFixture(new Set([SESSION_LIVE]));
    const pr1 = {
      number: 100,
      url: 'https://github.com/QwenLM/qwen-code/pull/100',
      state: 'open' as const,
    };
    const pr2 = {
      number: 200,
      url: 'https://github.com/QwenLM/qwen-code/pull/200',
      state: 'open' as const,
    };
    // Live bridge memory holds only #100 while the sidecar also holds an
    // out-of-band #200 (e.g. written by `gh pr create` or CLI `/pr`).
    f.livePrs.set(SESSION_LIVE, [pr1]);
    const sidecarPath = f.service.getPrSessionPathForArchiveState(
      SESSION_LIVE,
      'active',
    );
    await upsertSessionPr(sidecarPath, { ...pr1, source: 'create' });
    await upsertSessionPr(sidecarPath, { ...pr2, source: 'create' });

    const res = await request(f.app)
      .patch(`/session/${SESSION_LIVE}/metadata`)
      .send({ unbindPr: { number: 200 } });
    expect(res.status).toBe(200);
    expect(res.body.prs).toEqual([expect.objectContaining(pr1)]);
    expect(f.setSessionPrs).toHaveBeenCalledWith(
      SESSION_LIVE,
      [expect.objectContaining(pr1)],
      { forceNotify: true },
    );
  });
});
