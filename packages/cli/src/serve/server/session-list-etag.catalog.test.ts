/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import { createServeApp } from '../server.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerSessionCatalogRoutes } from '../routes/session-catalog.js';
import { clearPersistedSessionListCacheForTest } from './session-list.js';
import { clearSessionListEtagCache } from './session-list-etag.js';

describe('POST /sessions/catalog conditional ETags (real filesystem)', () => {
  let tmpRoot: string;
  let workspaceA: string;
  let runtimeBaseDirA: string;
  let chatsDirA: string;
  let workspaceB: string;
  let runtimeBaseDirB: string;
  let chatsDirB: string;
  let prevRuntimeDir: string | undefined;
  let liveSessions: BridgeSessionSummary[];
  let bridge: AcpSessionBridge;

  const sessionA = '550e8400-e29b-41d4-a716-446655440201';
  const sessionB = '550e8400-e29b-41d4-a716-446655440202';

  async function writeTranscript(
    chatsDir: string,
    cwd: string,
    sessionId: string,
    prompt: string,
    timestamp = '2026-06-01T00:00:00.000Z',
  ): Promise<void> {
    await fs.writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      `${JSON.stringify({
        uuid: `${sessionId}-u1`,
        parentUuid: null,
        sessionId,
        timestamp,
        type: 'user',
        message: { role: 'user', parts: [{ text: prompt }] },
        cwd,
      })}\n`,
    );
  }

  function makeMultiWorkspaceApp() {
    const runtimes = [
      {
        workspaceId: 'workspace-a',
        workspaceCwd: workspaceA,
        sessionRuntimeBaseDir: runtimeBaseDirA,
        primary: true,
        trusted: true,
        bridge,
        env: { effectiveEnv: process.env },
      },
      {
        workspaceId: 'workspace-b',
        workspaceCwd: workspaceB,
        sessionRuntimeBaseDir: runtimeBaseDirB,
        primary: false,
        trusted: true,
        bridge,
        env: { effectiveEnv: process.env },
      },
    ] as unknown as WorkspaceRuntime[];
    const app = express();
    app.use(express.json());
    registerSessionCatalogRoutes(app, createWorkspaceRegistry(runtimes));
    return {
      app,
      post: (body: object) => request(app).post('/sessions/catalog').send(body),
    };
  }

  beforeEach(async () => {
    clearPersistedSessionListCacheForTest();
    clearSessionListEtagCache();
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'catalog-etag-test-'));
    workspaceA = path.join(tmpRoot, 'workspace-a');
    runtimeBaseDirA = path.join(tmpRoot, 'runtime-a');
    workspaceB = path.join(tmpRoot, 'workspace-b');
    runtimeBaseDirB = path.join(tmpRoot, 'runtime-b');
    prevRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    process.env['QWEN_RUNTIME_DIR'] = runtimeBaseDirA;
    await fs.mkdir(workspaceA, { recursive: true });
    await fs.mkdir(workspaceB, { recursive: true });
    chatsDirA = path.join(
      new Storage(workspaceA, runtimeBaseDirA).getProjectDir(),
      'chats',
    );
    chatsDirB = path.join(
      new Storage(workspaceB, runtimeBaseDirB).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chatsDirA, { recursive: true });
    await fs.mkdir(chatsDirB, { recursive: true });
    liveSessions = [];
    bridge = {
      listWorkspaceSessions: vi.fn((cwd: string) =>
        cwd === workspaceA ? liveSessions : [],
      ),
      isSessionRetirementFenced: vi.fn(() => false),
    } as unknown as AcpSessionBridge;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (prevRuntimeDir === undefined) {
      delete process.env['QWEN_RUNTIME_DIR'];
    } else {
      process.env['QWEN_RUNTIME_DIR'] = prevRuntimeDir;
    }
    clearPersistedSessionListCacheForTest();
    clearSessionListEtagCache();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('short-circuits unchanged batch members, shares validators across id/cwd selectors, and isolates from single-workspace lists', async () => {
    await writeTranscript(chatsDirA, workspaceA, sessionA, 'batch member');
    const app = createServeApp(
      {
        port: 43210,
        hostname: '127.0.0.1',
        workspace: workspaceA,
        token: 'etag-test-token',
        mode: 'http-bridge',
      },
      undefined,
      {
        bridge,
        boundWorkspace: workspaceA,
        primaryWorkspaceTrusted: true,
      },
    );
    const post = (body: object) =>
      request(app)
        .post('/sessions/catalog')
        .set('Host', '127.0.0.1:43210')
        .set('Authorization', 'Bearer etag-test-token')
        .send(body);
    const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');
    const groupsSpy = vi.spyOn(
      SessionOrganizationService.prototype,
      'listGroups',
    );

    const initial = await post({
      workspaces: [{ workspace: workspaceA }],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    const first = initial.body.workspaces[0];
    expect(first.sessions).toHaveLength(1);
    expect(first.etag).toMatch(/^W\/"sl-/);

    await new Promise((resolve) => setTimeout(resolve, 100));
    const settling = await post({
      workspaces: [{ workspace: workspaceA, etag: first.etag }],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    const settledEtag = settling.body.workspaces[0].etag as string;
    const workspaceId = settling.body.workspaces[0].workspaceId as string;

    await new Promise((resolve) => setTimeout(resolve, 100));
    listSpy.mockClear();
    groupsSpy.mockClear();

    const cachedByCwd = await post({
      workspaces: [{ workspace: workspaceA, etag: settledEtag }],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    expect(cachedByCwd.body.workspaces).toEqual([
      {
        workspace: workspaceA,
        workspaceId,
        cwd: workspaceA,
        ok: true,
        status: 304,
        notModified: true,
        etag: settledEtag,
      },
    ]);

    // Addressing the same workspace by id shares the canonical validator and
    // hits the same fast-cache slot without rebuilding the page or groups.
    const cachedById = await post({
      workspaces: [{ workspace: workspaceId, etag: settledEtag }],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    expect(cachedById.body.workspaces).toEqual([
      {
        workspace: workspaceId,
        workspaceId,
        cwd: workspaceA,
        ok: true,
        status: 304,
        notModified: true,
        etag: settledEtag,
      },
    ]);
    expect(listSpy).not.toHaveBeenCalled();
    expect(groupsSpy).not.toHaveBeenCalled();

    // Representation isolation: includeGroups=false and single-workspace GET
    // must not reuse the includeGroups=true batch validator.
    const withoutGroups = await post({
      workspaces: [{ workspace: workspaceA, etag: settledEtag }],
      options: { size: 20 },
      includeGroups: false,
    }).expect(200);
    expect(withoutGroups.body.workspaces[0].notModified).toBeUndefined();
    expect(withoutGroups.body.workspaces[0].groups).toBeUndefined();

    const single = await request(app)
      .get(`/workspaces/${encodeURIComponent(workspaceA)}/sessions?size=20`)
      .set('Host', '127.0.0.1:43210')
      .set('Authorization', 'Bearer etag-test-token')
      .set('If-None-Match', settledEtag)
      .expect(200);
    expect(single.body.sessions).toHaveLength(1);

    // Full rebuilds by id and by cwd must compute identical canonical ETags.
    const rebuildByCwd = await post({
      workspaces: [{ workspace: workspaceA }],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    const rebuildById = await post({
      workspaces: [{ workspace: workspaceId }],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    expect(rebuildByCwd.body.workspaces[0].etag).toBe(
      rebuildById.body.workspaces[0].etag,
    );
    expect(rebuildById.body.workspaces[0].workspace).toBe(workspaceId);
    expect(rebuildByCwd.body.workspaces[0].workspace).toBe(workspaceA);
  });

  it('projects undeclared bridge properties off catalog member sessions so wire bytes match the fingerprint', async () => {
    await writeTranscript(chatsDirA, workspaceA, sessionA, 'projected member');
    liveSessions = [
      {
        sessionId: sessionA,
        workspaceCwd: workspaceA,
        createdAt: '2026-06-01T00:00:00.000Z',
        updatedAt: '2026-06-01T00:01:00.000Z',
        clientCount: 0,
        hasActivePrompt: false,
        displayName: 'projected title',
        runtimeRevision: 'v1',
        internalBookkeeping: 123,
      } as unknown as BridgeSessionSummary,
    ];
    const { post } = makeMultiWorkspaceApp();
    const first = await post({
      workspaces: [{ workspace: 'workspace-a' }],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    const member = first.body.workspaces[0];
    expect(member.sessions).toHaveLength(1);
    expect(member.sessions[0].displayName).toBe('projected title');
    expect(member.sessions[0]).not.toHaveProperty('runtimeRevision');
    expect(member.sessions[0]).not.toHaveProperty('internalBookkeeping');

    liveSessions = [
      {
        ...liveSessions[0]!,
        runtimeRevision: 'v2',
      } as unknown as BridgeSessionSummary,
    ];
    const second = await post({
      workspaces: [{ workspace: 'workspace-a', etag: member.etag }],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    expect(second.body.workspaces[0].notModified).toBe(true);
    expect(second.body.workspaces[0].etag).toBe(member.etag);

    liveSessions = [
      {
        ...liveSessions[0]!,
        displayName: 'updated title',
      } as unknown as BridgeSessionSummary,
    ];
    const third = await post({
      workspaces: [{ workspace: 'workspace-a', etag: member.etag }],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    expect(third.body.workspaces[0].notModified).toBeUndefined();
    expect(third.body.workspaces[0].sessions[0].displayName).toBe(
      'updated title',
    );
    expect(third.body.workspaces[0].sessions[0]).not.toHaveProperty(
      'runtimeRevision',
    );
  });

  it('invalidates fast 304 on groups-only writes without touching transcripts and keeps siblings independent', async () => {
    await writeTranscript(chatsDirA, workspaceA, sessionA, 'workspace a');
    await writeTranscript(chatsDirB, workspaceB, sessionB, 'workspace b');
    const { post } = makeMultiWorkspaceApp();
    const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');
    const groupsSpy = vi.spyOn(
      SessionOrganizationService.prototype,
      'listGroups',
    );

    // Warm and settle both workspaces until both hit fast 304.
    const initial = await post({
      workspaces: [{ workspace: 'workspace-a' }, { workspace: 'workspace-b' }],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    let [etagA, etagB] = initial.body.workspaces.map(
      (member: { etag: string }) => member.etag,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    const settled = await post({
      workspaces: [
        { workspace: 'workspace-a', etag: etagA },
        { workspace: 'workspace-b', etag: etagB },
      ],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    [etagA, etagB] = settled.body.workspaces.map(
      (member: { etag: string }) => member.etag,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));

    listSpy.mockClear();
    groupsSpy.mockClear();
    const fastBoth = await post({
      workspaces: [
        { workspace: 'workspace-a', etag: etagA },
        { workspace: 'workspace-b', etag: etagB },
      ],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    expect(fastBoth.body.workspaces[0].notModified).toBe(true);
    expect(fastBoth.body.workspaces[1].notModified).toBe(true);
    expect(listSpy).not.toHaveBeenCalled();
    expect(groupsSpy).not.toHaveBeenCalled();

    // Mutate ONLY the organization store of workspace-a; touch no transcripts
    // or sidecars in either workspace.
    await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDirA, () =>
      new SessionOrganizationService(workspaceA).createGroup({
        name: 'groups-only-change',
        color: 'blue',
      }),
    );

    const refreshed = await post({
      workspaces: [
        { workspace: 'workspace-a', etag: etagA },
        { workspace: 'workspace-b', etag: etagB },
        { workspace: '/missing' },
      ],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    const [changed, unchanged, failed] = refreshed.body.workspaces;
    expect(changed.notModified).toBeUndefined();
    expect(changed.etag).not.toBe(etagA);
    expect(changed.groups.groups).toHaveLength(1);
    expect(changed.groups.groups[0].name).toBe('groups-only-change');
    expect(unchanged).toMatchObject({
      workspace: 'workspace-b',
      status: 304,
      notModified: true,
      etag: etagB,
    });
    expect(failed.error).toMatchObject({
      status: 404,
      code: 'workspace_not_found',
    });

    // Wildcard "*" must never trigger a synthetic 304 even when a fast record
    // is warm for the workspace.
    const wildcard = await post({
      workspaces: [{ workspace: 'workspace-b', etag: '*' }],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    expect(wildcard.body.workspaces[0].notModified).toBeUndefined();
    expect(wildcard.body.workspaces[0].sessions).toHaveLength(1);
    expect(wildcard.body.workspaces[0].etag).toBe(etagB);

    // Representation isolation on the same multi-workspace registry with
    // matching effectiveEnv: includeGroups=false must not reuse the
    // includeGroups=true validator.
    const withoutGroups = await post({
      workspaces: [{ workspace: 'workspace-b', etag: etagB }],
      options: { size: 20 },
      includeGroups: false,
    }).expect(200);
    expect(withoutGroups.body.workspaces[0].notModified).toBeUndefined();
    expect(withoutGroups.body.workspaces[0].groups).toBeUndefined();
    expect(withoutGroups.body.workspaces[0].etag).toMatch(/^W\/"sl-/);
    expect(withoutGroups.body.workspaces[0].etag).not.toBe(etagB);
  });
});
