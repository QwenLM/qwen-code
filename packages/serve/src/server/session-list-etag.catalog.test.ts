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
import { createWorktreeSessionMarkerExclusive } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { resolveSessionScanner } from '@qwen-code/qwen-code-core/services/session-scanner.js';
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

// A genuine fast-record hit returns before the page builder runs. Counting
// listSessions/listGroups is not decisive: a rebuild can also skip both when
// the persisted snapshot and page.groups are already warm.
const pageReads = vi.hoisted(() => ({ count: 0 }));
vi.mock('./session-list.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./session-list.js')>();
  return {
    ...actual,
    listWorkspaceSessionsForResponse: (
      ...args: Parameters<typeof actual.listWorkspaceSessionsForResponse>
    ) => {
      pageReads.count += 1;
      return actual.listWorkspaceSessionsForResponse(...args);
    },
  };
});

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

  function makePrimaryApp() {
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
    const authorized = <T extends { set: (k: string, v: string) => T }>(r: T) =>
      r
        .set('Host', '127.0.0.1:43210')
        .set('Authorization', 'Bearer etag-test-token');
    return {
      post: (body: object) =>
        authorized(request(app).post('/sessions/catalog')).send(body),
      postRaw: (rawBody: string) =>
        authorized(request(app).post('/sessions/catalog'))
          .set('Content-Type', 'application/json')
          .send(rawBody),
      get: (query: string, etag?: string) => {
        const r = authorized(
          request(app).get(
            `/workspaces/${encodeURIComponent(workspaceA)}/sessions?${query}`,
          ),
        );
        return etag ? r.set('If-None-Match', etag) : r;
      },
    };
  }

  // Poll until a genuine fast-record hit: `notModified` alone is not enough,
  // because a full rebuild whose recomputed tag re-matches the client validator
  // answers identically. Require that the page builder did not run.
  async function settleFastRecord(
    post: (body: object) => request.Test,
    workspace: string,
    options: object,
    includeGroups: boolean,
    initialEtag: string,
  ): Promise<string> {
    let etag = initialEtag;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const readsBefore = pageReads.count;
      const res = await post({
        workspaces: [{ workspace, etag }],
        options,
        includeGroups,
      }).expect(200);
      const member = res.body.workspaces[0];
      etag = member.etag as string;
      if (member.notModified === true && pageReads.count === readsBefore) {
        return etag;
      }
    }
    throw new Error(`fast record never settled for ${workspace}`);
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

  it.skipIf(process.platform === 'darwin' || !resolveSessionScanner())(
    'invalidates a masked worktree on a dotted declared ID without rescanning',
    async () => {
      const id = 'test.dotted';
      const slug = 'test';
      const worktreePath = path.join(workspaceA, '.qwen', 'worktrees', slug);
      await fs.mkdir(worktreePath, { recursive: true });
      await createWorktreeSessionMarkerExclusive(worktreePath, id);
      await writeTranscript(chatsDirA, workspaceA, id, 'dotted');
      await fs.rename(
        path.join(chatsDirA, `${id}.jsonl`),
        path.join(chatsDirA, `${sessionA}.jsonl`),
      );
      const { post } = makeMultiWorkspaceApp();
      const scan = vi.spyOn(SessionService.prototype, 'listSessions');
      const probe = vi.spyOn(
        SessionService.prototype,
        'getWorktreeSessionPathForArchiveState',
      );
      const read = async () =>
        (
          await post({
            workspaces: [{ workspace: 'workspace-a' }],
            options: { size: 10 },
          }).expect(200)
        ).body.workspaces[0].sessions[0] as BridgeSessionSummary;
      vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', '0');
      try {
        const cold = await read();
        expect(cold.sessionId).toBe(id);
        expect(cold).not.toHaveProperty('sidecarMask');
        expect(probe).not.toHaveBeenCalled();
        await writeWorktreeSession(
          path.join(chatsDirA, `${id}.worktree.json`),
          {
            slug,
            worktreePath,
            worktreeBranch: 'worktree-test',
            originalCwd: workspaceA,
            workspaceCwd: workspaceA,
            originalBranch: 'main',
            originalHeadCommit: 'source-sha',
            worktreeBase: 'base-sha',
          },
        );
        await vi.waitFor(
          async () => expect((await read()).worktree?.slug).toBe(slug),
          { timeout: 3000 },
        );
        expect(scan).toHaveBeenCalledTimes(1);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('short-circuits unchanged batch members, shares validators across id/cwd selectors, and isolates from single-workspace lists', async () => {
    await writeTranscript(chatsDirA, workspaceA, sessionA, 'batch member');
    const { post, get } = makePrimaryApp();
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
    const readsBefore = pageReads.count;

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
    expect(pageReads.count).toBe(readsBefore);

    // Representation isolation: includeGroups=false and single-workspace GET
    // must not reuse the includeGroups=true batch validator.
    const withoutGroups = await post({
      workspaces: [{ workspace: workspaceA, etag: settledEtag }],
      options: { size: 20 },
      includeGroups: false,
    }).expect(200);
    expect(withoutGroups.body.workspaces[0].notModified).toBeUndefined();
    expect(withoutGroups.body.workspaces[0].groups).toBeUndefined();

    const single = await get('size=20', settledEtag).expect(200);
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

  it.each(['catalog', 'GET'])(
    'does not cache late continuation suppression under an idle fingerprint (%s)',
    async (route) => {
      await writeTranscript(chatsDirA, workspaceA, sessionA, 'interrupted');
      await fs.writeFile(
        path.join(chatsDirA, `${sessionA}.ledger.jsonl`),
        JSON.stringify({ v: 1, promptId: 'p1', state: 'in_flight', at: 1 }) +
          '\n',
      );
      const idle: BridgeSessionSummary = {
        sessionId: sessionA,
        workspaceCwd: workspaceA,
        createdAt: '2026-06-01T00:00:00.000Z',
        clientCount: 1,
        hasActivePrompt: false,
      };
      liveSessions = [idle];
      const summary = vi.fn(() => idle);
      Object.assign(bridge, { getSessionSummary: summary });
      const { post, get } = makePrimaryApp();
      const read = async (etag?: string) => {
        if (route === 'catalog') {
          const res = await post({
            workspaces: [{ workspace: workspaceA, etag }],
            options: { size: 20 },
          }).expect(200);
          return res.body.workspaces[0];
        }
        const res = await get('size=20', etag);
        return { ...res.body, status: res.status, etag: res.headers['etag'] };
      };
      const initial = await read();
      expect(initial.sessions[0].needsContinuation).toBe(true);
      await vi.waitFor(
        async () => {
          const before = pageReads.count;
          expect((await read(initial.etag)).status).toBe(304);
          expect(pageReads.count).toBe(before);
        },
        { timeout: 3000, interval: 100 },
      );

      // Work is visible only at the final per-row check, not at either list observation.
      summary.mockReturnValueOnce({ ...idle, hasRunningBackgroundTasks: true });
      const transient = await read();
      expect(transient.sessions[0].needsContinuation).toBeUndefined();
      expect(transient.etag).toMatch(/^W\//);
      expect(transient.etag).not.toBe(initial.etag);
      const refreshed = await read(transient.etag);
      expect(refreshed.status).not.toBe(304);
      expect(refreshed.sessions[0].needsContinuation).toBe(true);
      expect(refreshed.etag).toBe(initial.etag);
    },
  );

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

    // Settle a fast entry so the next conditional request can only answer 304
    // from the fast record, not from a rebuild that re-matches the validator.
    const settledEtag = await settleFastRecord(
      post,
      'workspace-a',
      { size: 20 },
      true,
      member.etag,
    );
    expect(settledEtag).toBe(member.etag);

    liveSessions = [
      {
        ...liveSessions[0]!,
        runtimeRevision: 'v2',
      } as unknown as BridgeSessionSummary,
    ];
    const readsBefore = pageReads.count;
    const second = await post({
      workspaces: [{ workspace: 'workspace-a', etag: settledEtag }],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    expect(second.body.workspaces[0].notModified).toBe(true);
    expect(second.body.workspaces[0].etag).toBe(settledEtag);
    // Without this the 304 could come from a rebuild that re-matches the
    // client validator, which would leave the fingerprint half unpinned.
    expect(pageReads.count).toBe(readsBefore);

    liveSessions = [
      {
        ...liveSessions[0]!,
        displayName: 'updated title',
      } as unknown as BridgeSessionSummary,
    ];
    const third = await post({
      workspaces: [{ workspace: 'workspace-a', etag: settledEtag }],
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

  it('separates organized-view includeGroups representations by the fast-cache key bit', async () => {
    await writeTranscript(chatsDirA, workspaceA, sessionA, 'organized member');
    const { post } = makeMultiWorkspaceApp();
    const options = { size: 20, view: 'organized' as const };
    const warm = await post({
      workspaces: [{ workspace: 'workspace-a' }],
      options,
      includeGroups: true,
    }).expect(200);
    const etag = await settleFastRecord(
      post,
      'workspace-a',
      options,
      true,
      warm.body.workspaces[0].etag,
    );

    // Organized view reads the same org-store stamp for both includeGroups
    // values, so only the includeGroups key bit can separate them here.
    const withoutGroups = await post({
      workspaces: [{ workspace: 'workspace-a', etag }],
      options,
      includeGroups: false,
    }).expect(200);
    expect(withoutGroups.body.workspaces[0].notModified).toBeUndefined();
    expect(withoutGroups.body.workspaces[0].groups).toBeUndefined();
    expect(withoutGroups.body.workspaces[0].sessions).toHaveLength(1);
  });

  it('does not let a single-workspace GET reuse the batch paginateMerged record', async () => {
    await writeTranscript(chatsDirA, workspaceA, sessionA, 'batch then get');
    const { post, get } = makePrimaryApp();
    // includeGroups:false on both sides so that bit cannot be what separates
    // the batch record from the single-workspace GET cache key.
    const options = { size: 20 };
    const warm = await post({
      workspaces: [{ workspace: workspaceA }],
      options,
      includeGroups: false,
    }).expect(200);
    const etag = await settleFastRecord(
      post,
      workspaceA,
      options,
      false,
      warm.body.workspaces[0].etag,
    );

    // The GET payload shape differs from the batch canonical member, so
    // reusing the batch record would answer 304 for bytes the GET never sent.
    const single = await get('size=20', etag).expect(200);
    expect(single.body.sessions).toHaveLength(1);
  });

  it('sets Cache-Control: no-store on body-parser rejections for POST /sessions/catalog without altering single-workspace GET', async () => {
    const { postRaw, get } = makePrimaryApp();

    const malformed = await postRaw('{"workspaces": [').expect(400);
    expect(malformed.headers['cache-control']).toBe('no-store');

    const oversized = await postRaw(
      `{"workspaces":"all","pad":"${'a'.repeat(10 * 1024 * 1024 + 64)}"}`,
    ).expect(413);
    expect(oversized.headers['cache-control']).toBe('no-store');

    // Negative control: sibling GET must keep its documented private, no-cache header.
    const single = await get('size=20').expect(200);
    expect(single.headers['cache-control']).toBe('private, no-cache');
  });

  it('sorts by the last user prompt before paging a conditional catalog request', async () => {
    const lastPrompt = '2026-06-01T00:03:00.000Z';
    await writeTranscript(chatsDirB, workspaceB, sessionA, 'first');
    const fileA = path.join(chatsDirB, `${sessionA}.jsonl`);
    await fs.appendFile(
      fileA,
      `${JSON.stringify({
        uuid: `${sessionA}-u2`,
        parentUuid: `${sessionA}-u1`,
        sessionId: sessionA,
        timestamp: lastPrompt,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'follow-up' }] },
        cwd: workspaceB,
      })}\n`,
    );
    await writeTranscript(
      chatsDirB,
      workspaceB,
      sessionB,
      'second',
      '2026-06-01T00:02:00.000Z',
    );
    // B was created and modified later, but A has the newest question.
    const modified = new Date(lastPrompt);
    await fs.utimes(fileA, modified, modified);
    const later = new Date('2026-06-01T00:04:00.000Z');
    await fs.utimes(path.join(chatsDirB, `${sessionB}.jsonl`), later, later);

    const { post } = makeMultiWorkspaceApp();
    const workspace = 'workspace-b';
    const options = { size: 1, sortBy: 'updatedAt' };
    const initial = await post({ workspaces: [{ workspace }], options }).expect(
      200,
    );
    const first = initial.body.workspaces[0];
    expect(first.sessions).toMatchObject([{ sessionId: sessionB }]);
    const etag = await settleFastRecord(
      post,
      workspace,
      options,
      false,
      first.etag,
    );

    const sorted = await post({
      workspaces: [{ workspace, etag }],
      options: { size: 1, sortBy: 'lastUserPromptAt' },
    }).expect(200);
    const member = sorted.body.workspaces[0];
    expect(member.sessions).toMatchObject([
      { sessionId: sessionA, lastUserPromptAt: lastPrompt },
    ]);
    expect(member.etag).toMatch(/^W\/"sl-/);
    expect(member.etag).not.toBe(etag);
  });

  it('isolates batch catalog ETags and member order between createdAt and recencyAt', async () => {
    await writeTranscript(
      chatsDirA,
      workspaceA,
      sessionA,
      'older',
      '2026-06-01T00:01:00.000Z',
    );
    await writeTranscript(
      chatsDirA,
      workspaceA,
      sessionB,
      'newer',
      '2026-06-01T00:02:00.000Z',
    );
    liveSessions = [
      {
        sessionId: sessionA,
        workspaceCwd: workspaceA,
        createdAt: '2026-06-01T00:01:00.000Z',
        recencyAt: '2026-06-01T00:10:00.000Z',
        clientCount: 1,
        hasActivePrompt: false,
      },
    ];
    const { post } = makePrimaryApp();
    const recency = await post({
      workspaces: [{ workspace: workspaceA }],
      options: { size: 20, sortBy: 'recencyAt' },
      includeGroups: false,
    }).expect(200);
    expect(
      recency.body.workspaces[0].sessions.map(
        (s: { sessionId: string }) => s.sessionId,
      ),
    ).toEqual([sessionA, sessionB]);

    const created = await post({
      workspaces: [
        { workspace: workspaceA, etag: recency.body.workspaces[0].etag },
      ],
      options: { size: 20, sortBy: 'createdAt' },
      includeGroups: false,
    }).expect(200);
    expect(created.body.workspaces[0].notModified).toBeUndefined();
    expect(
      created.body.workspaces[0].sessions.map(
        (s: { sessionId: string }) => s.sessionId,
      ),
    ).toEqual([sessionB, sessionA]);

    const createdSettledEtag = await settleFastRecord(
      post,
      workspaceA,
      { size: 20, sortBy: 'createdAt' },
      false,
      created.body.workspaces[0].etag,
    );
    const created304 = await post({
      workspaces: [{ workspace: workspaceA, etag: createdSettledEtag }],
      options: { size: 20, sortBy: 'createdAt' },
      includeGroups: false,
    }).expect(200);
    expect(created304.body.workspaces[0]).toMatchObject({
      status: 304,
      notModified: true,
      etag: createdSettledEtag,
    });
  });
});
