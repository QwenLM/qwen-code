/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import request from 'supertest';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SessionOrganizationService,
  SessionService,
  Storage,
  WORKTREE_SESSION_FILE,
  createWorktreeSessionMarkerExclusive,
  sessionArtifactSummarySidecarPath,
  writeSessionArtifactSummarySidecar,
  writeWorktreeSession,
} from '@qwen-code/qwen-code-core';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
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
import { PersistedSessionListCache } from './persisted-session-list-cache.js';
import {
  clearPersistedSessionListCacheForTest,
  getPersistedSessionListCacheVersions,
} from './session-list.js';
import {
  captureSessionListEtagBefore,
  clearSessionListEtagCache,
  matchesIfNoneMatch,
  recordSessionListResponseEtag,
  resolveUsePersistedForSessionList,
  tryFastSessionListNotModified,
} from './session-list-etag.js';

describe('matchesIfNoneMatch', () => {
  it('supports weak comparison, wildcards, and comma-separated lists including quoted commas', () => {
    const etag = 'W/"sl-abcdef0123456789abcdef01"';
    expect(matchesIfNoneMatch(undefined, etag)).toBe(false);
    expect(matchesIfNoneMatch('', etag)).toBe(false);
    expect(matchesIfNoneMatch('*', etag)).toBe(true);
    expect(matchesIfNoneMatch(etag, etag)).toBe(true);
    expect(matchesIfNoneMatch('"sl-abcdef0123456789abcdef01"', etag)).toBe(
      true,
    );
    expect(
      matchesIfNoneMatch(
        '"other,with,comma", W/"sl-abcdef0123456789abcdef01"',
        etag,
      ),
    ).toBe(true);
    expect(matchesIfNoneMatch('"sl-000000000000000000000000"', etag)).toBe(
      false,
    );
    // RFC 9110 §8.8.3: whitespace after W/ is malformed, and a quoted `,*,` is not a wildcard.
    expect(matchesIfNoneMatch('W/ "sl-abcdef0123456789abcdef01"', etag)).toBe(
      false,
    );
    expect(matchesIfNoneMatch('"a,*,b"', etag)).toBe(false);
  });
});

describe('session list ETag & pre-scan 304 short-circuit (issue #19442)', () => {
  let tmpRoot: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;
  let chatsDir: string;
  let liveSessions: BridgeSessionSummary[];
  let bridge: AcpSessionBridge;

  const sessionA = '550e8400-e29b-41d4-a716-446655440501';
  const sessionB = '550e8400-e29b-41d4-a716-446655440502';

  async function writeTranscript(
    sessionId: string,
    text: string,
    timestamp = '2026-06-01T00:00:00.000Z',
  ): Promise<void> {
    await fs.mkdir(chatsDir, { recursive: true });
    await fs.writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      `${JSON.stringify({
        uuid: `${sessionId}-u1`,
        parentUuid: null,
        sessionId,
        timestamp,
        type: 'user',
        message: { role: 'user', parts: [{ text }] },
        cwd: workspaceCwd,
      })}\n`,
    );
  }

  function makeApp(extraDeps?: { trusted?: boolean }) {
    const port = 43210;
    const token = 'etag-test-token';
    const app = createServeApp(
      {
        port,
        hostname: '127.0.0.1',
        workspace: workspaceCwd,
        token,
        mode: 'http-bridge',
      },
      undefined,
      {
        bridge,
        boundWorkspace: workspaceCwd,
        primaryWorkspaceTrusted: extraDeps?.trusted ?? true,
      },
    );
    const get = (url: string) =>
      request(app)
        .get(url)
        .set('Host', `127.0.0.1:${port}`)
        .set('Authorization', `Bearer ${token}`);
    return { app, get };
  }

  beforeEach(async () => {
    clearPersistedSessionListCacheForTest();
    clearSessionListEtagCache();
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'session-list-etag-'));
    workspaceCwd = path.join(tmpRoot, 'workspace');
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    await fs.mkdir(workspaceCwd, { recursive: true });
    process.env['QWEN_RUNTIME_DIR'] = runtimeBaseDir;
    chatsDir = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    liveSessions = [];
    bridge = {
      listWorkspaceSessions: vi.fn(() => liveSessions),
      getSessionCatalogVersion: vi.fn(() => ({
        generation: 1,
        revision: 0,
      })),
      getSessionSummary: vi.fn((id: string) => {
        const hit = liveSessions.find((s) => s.sessionId === id);
        if (!hit) {
          throw new SessionNotFoundError(id);
        }
        return hit;
      }),
    } as unknown as AcpSessionBridge;
  });

  afterEach(async () => {
    clearPersistedSessionListCacheForTest();
    clearSessionListEtagCache();
    delete process.env['QWEN_RUNTIME_DIR'];
    vi.restoreAllMocks();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('accepts recency sorting and invalidates conditional responses on a new live turn', async () => {
    await writeTranscript(sessionA, 'older', '2026-06-01T00:01:00.000Z');
    await writeTranscript(sessionB, 'newer', '2026-06-01T00:02:00.000Z');
    liveSessions = [
      {
        sessionId: sessionA,
        workspaceCwd,
        createdAt: '2026-06-01T00:01:00.000Z',
        updatedAt: '2026-06-01T00:10:00.000Z',
        recencyAt: '2026-06-01T00:01:00.000Z',
        clientCount: 1,
        hasActivePrompt: false,
      },
    ];
    const { get } = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?sortBy=recencyAt&size=20`;
    const initial = await get(url).expect(200);
    expect(
      initial.body.sessions.map((row: BridgeSessionSummary) => row.sessionId),
    ).toEqual([sessionB, sessionA]);
    liveSessions[0]!.recencyAt = '2026-06-01T00:20:00.000Z';
    const updated = await get(url)
      .set('If-None-Match', initial.headers['etag'])
      .expect(200);
    expect(
      updated.body.sessions.map((row: BridgeSessionSummary) => row.sessionId),
    ).toEqual([sessionA, sessionB]);
    expect(updated.body.sessions[0].recencyAt).toBe(liveSessions[0]!.recencyAt);
    const snapshot = await get(
      `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions/live-state`,
    ).expect(200);
    expect(snapshot.body.sessions[0].recencyAt).toBe(
      liveSessions[0]!.recencyAt,
    );
  });

  it('short-circuits 304 without scanning disk, preserves weak ETag under gzip, and invalidates on live, org, sidecar, or file mutations', async () => {
    await writeTranscript(
      sessionA,
      'first session '.repeat(80),
      '2026-06-01T00:01:00.000Z',
    );
    await writeTranscript(
      sessionB,
      'second session '.repeat(80),
      '2026-06-01T00:02:00.000Z',
    );

    const { get } = makeApp();
    const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');
    const promptSpy = vi.spyOn(SessionService.prototype, 'getLastUserPromptAt');
    const lookupSpy = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');

    // Wait past the 50ms coarse FS clock window after creating fixtures so the
    // cached directory stat settles before measuring the 304 fast path.
    await new Promise((r) => setTimeout(r, 80));

    // 1. Initial gzip response emits a weak ETag alongside gzip encoding.
    const initial = await get(
      `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
    )
      .set('Accept-Encoding', 'gzip')
      .expect(200);
    const etag = initial.headers['etag'];
    expect(typeof etag).toBe('string');
    expect(etag).toMatch(/^W\/"sl-[0-9a-f]{24}"$/);
    expect(initial.headers['cache-control']).toBe('private, no-cache');
    expect(initial.headers['content-encoding']).toBe('gzip');
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Wait past the 50ms coarse window from scan installation; the first 304
    // reconciles chats/ mtime after initial lazily persisted .prompt-time.json,
    // and once settled the next conditional request must hit the pre-scan 304
    // short-circuit without entering PersistedSessionListCache.lookup at all.
    await new Promise((r) => setTimeout(r, 80));
    const slowNotModified = await get(
      `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
    )
      .set('Accept-Encoding', 'gzip')
      .set('If-None-Match', etag as string)
      .expect(304);
    expect(slowNotModified.headers['cache-control']).toBe('private, no-cache');
    await new Promise((r) => setTimeout(r, 80));
    listSpy.mockClear();
    promptSpy.mockClear();
    lookupSpy.mockClear();

    // 2. Conditional request hits the pre-scan 304 short-circuit without even
    // entering PersistedSessionListCache.lookup, listSessions, or getLastUserPromptAt.
    const notModified = await get(
      `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
    )
      .set('Accept-Encoding', 'gzip')
      .set('If-None-Match', etag as string)
      .expect(304);
    expect(notModified.headers['etag']).toBe(etag);
    expect(notModified.headers['cache-control']).toBe('private, no-cache');
    expect(lookupSpy).not.toHaveBeenCalled();
    expect(listSpy).not.toHaveBeenCalled();
    expect(promptSpy).not.toHaveBeenCalled();

    // 3. Volatile live state change (no catalogVersion bump) invalidates fast 304 -> 200.
    liveSessions = [
      {
        sessionId: sessionA,
        workspaceCwd,
        createdAt: '2026-06-01T00:01:00.000Z',
        updatedAt: '2026-06-01T00:05:00.000Z',
        clientCount: 1,
        hasActivePrompt: true,
      },
    ];
    const afterLive = await get(
      `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
    )
      .set('If-None-Match', etag as string)
      .expect(200);
    const etagAfterLive = afterLive.headers['etag'] as string;
    expect(etagAfterLive).not.toBe(etag);
    expect(
      afterLive.body.sessions.find(
        (s: BridgeSessionSummary) => s.sessionId === sessionA,
      )?.hasActivePrompt,
    ).toBe(true);

    // Confirm etagAfterLive is memoized on the pre-scan 304 path before mutating
    // ONLY session-organization.json (chats/ and liveSessions stay untouched).
    lookupSpy.mockClear();
    await get(
      `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
    )
      .set('If-None-Match', etagAfterLive)
      .expect(304);
    expect(lookupSpy).not.toHaveBeenCalled();

    // 4. Organization store change (pin) invalidates fast 304 -> 200 via orgStamp.
    await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
      new SessionOrganizationService(workspaceCwd).updateSessionOrganization(
        sessionB,
        { isPinned: true },
      ),
    );
    const afterPin = await get(
      `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
    )
      .set('If-None-Match', etagAfterLive)
      .expect(200);
    const etagAfterPin = afterPin.headers['etag'] as string;
    expect(etagAfterPin).not.toBe(etagAfterLive);
    expect(afterPin.body.sessions[0]?.sessionId).toBe(sessionB);

    // 5. Row sidecar update (.artifacts.json) invalidates fast 304 -> 200 without rescanning transcripts.
    const isDarwin = process.platform === 'darwin';
    const artifactSidecar = sessionArtifactSummarySidecarPath(
      chatsDir,
      sessionB,
    );
    expect(writeSessionArtifactSummarySidecar(artifactSidecar, 4)).toBe(true);
    let etagAfterSidecar = '';
    if (isDarwin) {
      await vi.waitFor(
        async () => {
          const afterSidecar = await get(
            `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
          )
            .set('If-None-Match', etagAfterPin)
            .expect(200);
          expect(afterSidecar.headers['etag']).not.toBe(etagAfterPin);
          expect(afterSidecar.body.sessions[0]?.artifactCount).toBe(4);
          etagAfterSidecar = afterSidecar.headers['etag'] as string;
        },
        { timeout: 4_500 },
      );
    } else {
      await new Promise((r) => setTimeout(r, 80));
      const afterSidecar = await get(
        `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
      )
        .set('If-None-Match', etagAfterPin)
        .expect(200);
      expect(afterSidecar.headers['etag']).not.toBe(etagAfterPin);
      expect(afterSidecar.body.sessions[0]?.artifactCount).toBe(4);
      expect(listSpy).not.toHaveBeenCalled();
      etagAfterSidecar = afterSidecar.headers['etag'] as string;
    }

    // 6. Transcript append on disk invalidates fast 304 -> 200 via incremental refresh (still 0 full rescans on watched platforms).
    await fs.appendFile(
      path.join(chatsDir, `${sessionB}.jsonl`),
      `${JSON.stringify({
        uuid: `${sessionB}-title`,
        parentUuid: `${sessionB}-u1`,
        sessionId: sessionB,
        timestamp: '2026-06-01T00:09:00.000Z',
        type: 'system',
        subtype: 'custom_title',
        customTitle: 'Updated Incremental Title',
        titleSource: 'manual',
        cwd: workspaceCwd,
      })}\n`,
    );
    let etagAfterAppend = '';
    if (isDarwin) {
      await vi.waitFor(
        async () => {
          const afterAppend = await get(
            `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
          )
            .set('If-None-Match', etagAfterSidecar)
            .expect(200);
          expect(afterAppend.body.sessions[0]?.displayName).toBe(
            'Updated Incremental Title',
          );
          etagAfterAppend = afterAppend.headers['etag'] as string;
        },
        { timeout: 4_500 },
      );
    } else {
      await new Promise((r) => setTimeout(r, 80));
      const afterAppend = await get(
        `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
      )
        .set('If-None-Match', etagAfterSidecar)
        .expect(200);
      expect(afterAppend.body.sessions[0]?.displayName).toBe(
        'Updated Incremental Title',
      );
      expect(listSpy).not.toHaveBeenCalled();
      etagAfterAppend = afterAppend.headers['etag'] as string;
    }

    // 7. After an incremental refresh whose prompt-time sidecar atomically
    // updated chats/ mtime, wait past the 50ms coarse clock window so the
    // first conditional request reconciles the dir mtime with zero full scans
    // (304); once settled, subsequent conditional requests hit the zero-scan,
    // zero-prompt fast 304 short-circuit.
    await new Promise((r) => setTimeout(r, 80));
    listSpy.mockClear();
    const reconcile304 = await get(
      `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
    )
      .set('If-None-Match', etagAfterAppend)
      .expect(304);
    expect(reconcile304.headers['etag']).toBe(etagAfterAppend);
    expect(listSpy).not.toHaveBeenCalled();

    await new Promise((r) => setTimeout(r, 80));
    promptSpy.mockClear();
    lookupSpy.mockClear();
    const fastAfterAppend = await get(
      `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
    )
      .set('If-None-Match', etagAfterAppend)
      .expect(304);
    expect(fastAfterAppend.headers['etag']).toBe(etagAfterAppend);
    expect(lookupSpy).not.toHaveBeenCalled();
    expect(listSpy).not.toHaveBeenCalled();
    expect(promptSpy).not.toHaveBeenCalled();
  });

  it('short-circuits unchanged batch members and isolates their representation from single-workspace lists', async () => {
    await writeTranscript(sessionA, 'batch member');
    const { app } = makeApp();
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
      workspaces: [{ workspace: workspaceCwd }],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    const member = initial.body.workspaces[0];
    expect(member.sessions).toHaveLength(1);
    expect(member.etag).toMatch(/^W\/"sl-/);

    await new Promise((resolve) => setTimeout(resolve, 100));
    const settling = await post({
      workspaces: [{ workspace: workspaceCwd, etag: member.etag }],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    const settledEtag = settling.body.workspaces[0].etag as string;
    await new Promise((resolve) => setTimeout(resolve, 100));
    listSpy.mockClear();
    groupsSpy.mockClear();
    const cached = await post({
      workspaces: [{ workspace: workspaceCwd, etag: settledEtag }],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    expect(cached.body.workspaces).toEqual([
      {
        workspace: workspaceCwd,
        workspaceId: expect.any(String),
        cwd: workspaceCwd,
        ok: true,
        status: 304,
        notModified: true,
        etag: settledEtag,
      },
    ]);
    expect(listSpy).not.toHaveBeenCalled();
    expect(groupsSpy).not.toHaveBeenCalled();

    const single = await request(app)
      .get(`/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?size=20`)
      .set('Host', '127.0.0.1:43210')
      .set('Authorization', 'Bearer etag-test-token')
      .set('If-None-Match', member.etag)
      .expect(200);
    expect(single.body.sessions).toHaveLength(1);
  });

  it('invalidates groups-only changes and keeps changed, unchanged, and failed batch members independent', async () => {
    await writeTranscript(sessionA, 'changed workspace');
    const otherCwd = path.join(tmpRoot, 'other-workspace');
    const otherRuntimeBaseDir = path.join(tmpRoot, 'other-runtime');
    const otherSessionId = '550e8400-e29b-41d4-a716-446655440777';
    const otherChatsDir = path.join(
      new Storage(otherCwd, otherRuntimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(otherChatsDir, { recursive: true });
    await fs.writeFile(
      path.join(otherChatsDir, `${otherSessionId}.jsonl`),
      `${JSON.stringify({
        uuid: `${otherSessionId}-u1`,
        parentUuid: null,
        sessionId: otherSessionId,
        timestamp: '2026-06-01T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'unchanged workspace' }] },
        cwd: otherCwd,
      })}\n`,
    );
    const runtimes = [
      {
        workspaceId: 'workspace-a',
        workspaceCwd,
        sessionRuntimeBaseDir: runtimeBaseDir,
        primary: true,
        trusted: true,
        bridge,
      },
      {
        workspaceId: 'workspace-b',
        workspaceCwd: otherCwd,
        sessionRuntimeBaseDir: otherRuntimeBaseDir,
        primary: false,
        trusted: true,
        bridge,
      },
    ] as unknown as WorkspaceRuntime[];
    const app = express();
    app.use(express.json());
    registerSessionCatalogRoutes(app, createWorkspaceRegistry(runtimes));
    const post = (body: object) =>
      request(app).post('/sessions/catalog').send(body);
    const initial = await post({
      workspaces: [{ workspace: 'workspace-a' }, { workspace: 'workspace-b' }],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    const [firstA, firstB] = initial.body.workspaces;
    await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
      new SessionOrganizationService(workspaceCwd).createGroup({
        name: 'new-group',
        color: 'blue',
      }),
    );
    await fs.appendFile(
      path.join(chatsDir, `${sessionA}.jsonl`),
      `${JSON.stringify({
        uuid: `${sessionA}-title`,
        parentUuid: `${sessionA}-u1`,
        sessionId: sessionA,
        timestamp: '2026-06-01T00:03:00.000Z',
        type: 'system',
        subtype: 'custom_title',
        customTitle: 'changed title',
        titleSource: 'manual',
        cwd: workspaceCwd,
      })}\n`,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));

    const refreshed = await post({
      workspaces: [
        { workspace: 'workspace-a', etag: firstA.etag },
        { workspace: 'workspace-b', etag: firstB.etag },
        { workspace: '/missing' },
      ],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    const [changed, unchanged, failed] = refreshed.body.workspaces;
    expect(changed.etag).not.toBe(firstA.etag);
    expect(changed.notModified).toBeUndefined();
    expect(changed.groups.groups).toHaveLength(1);
    expect(changed.sessions[0].displayName).toBe('changed title');
    expect(unchanged).toMatchObject({
      workspace: 'workspace-b',
      status: 304,
      notModified: true,
      etag: firstB.etag,
    });
    expect(failed.error).toMatchObject({
      status: 404,
      code: 'workspace_not_found',
    });

    const cached = await post({
      workspaces: [{ workspace: 'workspace-a', etag: changed.etag }],
      options: { size: 20 },
      includeGroups: true,
    }).expect(200);
    expect(cached.body.workspaces[0]).toMatchObject({
      status: 304,
      notModified: true,
      etag: changed.etag,
    });
  });

  it('invalidates memoized fast 304 when an existing .ledger.jsonl sidecar is appended in place without changing chats/ mtime', async () => {
    await writeTranscript(
      sessionA,
      'ledger session',
      '2026-06-01T00:01:00.000Z',
    );
    const ledgerPath = path.join(chatsDir, `${sessionA}.ledger.jsonl`);
    await fs.writeFile(
      ledgerPath,
      [
        JSON.stringify({ v: 1, promptId: 'p1', state: 'in_flight', at: 1 }),
        JSON.stringify({ v: 1, promptId: 'p1', terminal: 'completed', at: 2 }),
      ].join('\n') + '\n',
    );

    const { get } = makeApp();
    const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');
    const lookupSpy = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=20`;

    await new Promise((r) => setTimeout(r, 80));
    const initial = await get(url).expect(200);
    expect(initial.body.sessions[0]?.needsContinuation).toBeUndefined();
    const etag = initial.headers['etag'] as string;
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Wait past coarse clock window and confirm fast 304 short-circuits lookup.
    // (If initial lazily wrote .prompt-time.json, one 304 reconciles dir mtime.)
    await new Promise((r) => setTimeout(r, 80));
    await get(url).set('If-None-Match', etag).expect(304);
    await new Promise((r) => setTimeout(r, 80));
    listSpy.mockClear();
    lookupSpy.mockClear();
    await get(url).set('If-None-Match', etag).expect(304);
    expect(lookupSpy).not.toHaveBeenCalled();

    // Append in place to the existing .ledger.jsonl: chats/ directory mtime does
    // not change, so only sidecarVersion guards against serving a stale 304.
    const dirStatBefore = await fs.stat(chatsDir);
    await fs.appendFile(
      ledgerPath,
      `${JSON.stringify({ v: 1, promptId: 'p2', state: 'in_flight', at: 3 })}\n`,
    );
    const dirStatAfter = await fs.stat(chatsDir);
    expect(dirStatAfter.mtimeMs).toBe(dirStatBefore.mtimeMs);

    if (process.platform === 'darwin') {
      await vi.waitFor(
        async () => {
          const afterLedgerAppend = await get(url)
            .set('If-None-Match', etag)
            .expect(200);
          expect(afterLedgerAppend.headers['etag']).not.toBe(etag);
          expect(afterLedgerAppend.body.sessions[0]?.needsContinuation).toBe(
            true,
          );
        },
        { timeout: 4_500 },
      );
    } else {
      await new Promise((r) => setTimeout(r, 80));
      const afterLedgerAppend = await get(url)
        .set('If-None-Match', etag)
        .expect(200);
      expect(afterLedgerAppend.headers['etag']).not.toBe(etag);
      expect(afterLedgerAppend.body.sessions[0]?.needsContinuation).toBe(true);
      expect(listSpy).not.toHaveBeenCalled();
    }
  });

  it('does not bypass workspace trust checks when a conditional If-None-Match header matches a cached ETag', async () => {
    await writeTranscript(sessionA, 'trust boundary test');
    const trusted = makeApp({ trusted: true });
    await new Promise((r) => setTimeout(r, 80));
    const warm = await trusted
      .get(`/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?size=20`)
      .expect(200);
    await new Promise((r) => setTimeout(r, 80));

    const untrusted = makeApp({ trusted: false });
    const res = await untrusted
      .get(`/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?size=20`)
      .set('If-None-Match', warm.headers['etag'] as string)
      .expect(403);
    expect(res.body.code).toBe('untrusted_workspace');
  });

  it('keeps contentVersion unchanged and serves 304 after appends to a hidden subagent transcript (R1-10)', async () => {
    const subagentId = '550e8400-e29b-41d4-a716-446655440999';
    await writeTranscript(sessionA, 'visible session');
    await fs.writeFile(
      path.join(chatsDir, `${subagentId}.jsonl`),
      [
        JSON.stringify({
          uuid: `${subagentId}-u1`,
          parentUuid: null,
          sessionId: subagentId,
          timestamp: '2026-06-01T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hidden subagent' }] },
          cwd: workspaceCwd,
        }),
        JSON.stringify({
          uuid: `${subagentId}-src`,
          parentUuid: `${subagentId}-u1`,
          sessionId: subagentId,
          timestamp: '2026-06-01T00:00:01.000Z',
          type: 'system',
          subtype: 'session_source',
          systemPayload: { sourceType: 'agent' },
          cwd: workspaceCwd,
        }),
      ].join('\n') + '\n',
    );

    const { get } = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=20`;
    await new Promise((r) => setTimeout(r, 80));
    const initial = await get(url).expect(200);
    const etag = initial.headers['etag'] as string;

    // Settle after initial prompt-time sidecar write.
    await new Promise((r) => setTimeout(r, 80));
    await get(url).set('If-None-Match', etag).expect(304);
    await new Promise((r) => setTimeout(r, 80));

    const scope = {
      runtimeBaseDir,
      workspaceCwd,
      archiveState: 'active' as const,
    };
    const versionBefore =
      getPersistedSessionListCacheVersions(scope)?.contentVersion;
    expect(versionBefore).toBeDefined();

    // Append to the hidden subagent transcript (in-place, no visible change).
    await fs.appendFile(
      path.join(chatsDir, `${subagentId}.jsonl`),
      `${JSON.stringify({
        uuid: `${subagentId}-a1`,
        parentUuid: `${subagentId}-src`,
        sessionId: subagentId,
        timestamp: '2026-06-01T00:02:00.000Z',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'subagent chunk' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 80));

    const afterSubagent = await get(url).set('If-None-Match', etag).expect(304);
    expect(afterSubagent.headers['etag']).toBe(etag);
    expect(getPersistedSessionListCacheVersions(scope)?.contentVersion).toBe(
      versionBefore,
    );
  });

  it('invalidates memoized fast 304 when a worktree checkout marker outside chats/ is removed or rewritten (R1-14)', async () => {
    await writeTranscript(sessionA, 'worktree session');
    const worktreeDir = path.join(
      workspaceCwd,
      '.qwen',
      'worktrees',
      'etag-task',
    );
    await fs.mkdir(worktreeDir, { recursive: true });
    await createWorktreeSessionMarkerExclusive(worktreeDir, sessionA);
    await writeWorktreeSession(
      path.join(chatsDir, `${sessionA}.worktree.json`),
      {
        slug: 'etag-task',
        worktreePath: worktreeDir,
        worktreeBranch: 'worktree-etag-task',
        originalCwd: workspaceCwd,
        workspaceCwd,
        originalBranch: 'main',
        originalHeadCommit: 'abc1234',
      },
    );

    const { get } = makeApp();
    const lookupSpy = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=20`;

    await new Promise((r) => setTimeout(r, 80));
    const initial = await get(url).expect(200);
    expect(initial.body.sessions[0]?.worktree?.path).toBe(worktreeDir);
    const etag = initial.headers['etag'] as string;

    // Reconcile lazy prompt-time sidecar write, then confirm pre-scan fast 304.
    await new Promise((r) => setTimeout(r, 80));
    await get(url).set('If-None-Match', etag).expect(304);
    await new Promise((r) => setTimeout(r, 80));
    lookupSpy.mockClear();
    await get(url).set('If-None-Match', etag).expect(304);
    expect(lookupSpy).not.toHaveBeenCalled();

    // Remove the worktree checkout directory outside chats/ (chats/ stays untouched).
    await fs.rm(worktreeDir, { recursive: true, force: true });

    const afterRemove = await get(url).set('If-None-Match', etag).expect(200);
    expect(afterRemove.headers['etag']).not.toBe(etag);
    expect(afterRemove.body.sessions[0]?.worktree).toBeUndefined();
  });

  it('refuses to bind a cold-start response ETag to a newer snapshot installed before recording completes (R2-2)', async () => {
    await writeTranscript(
      sessionA,
      'initial prompt text',
      '2026-06-01T00:01:00.000Z',
    );
    await fs.writeFile(
      path.join(chatsDir, `${sessionA}.title.json`),
      JSON.stringify({
        version: 1,
        displayName: 'Initial Title',
        source: 'manual',
        updatedAt: '2026-06-01T00:01:00.000Z',
      }),
    );
    await new Promise((r) => setTimeout(r, 80));

    const { get } = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=20`;

    let reachedPromptEnrich!: () => void;
    const promptEnrichStarted = new Promise<void>((resolve) => {
      reachedPromptEnrich = resolve;
    });
    let releaseRequestA!: () => void;
    const requestAGate = new Promise<void>((resolve) => {
      releaseRequestA = resolve;
    });

    const origGetLastUserPromptAt =
      SessionService.prototype.getLastUserPromptAt;
    let promptCalls = 0;
    const promptSpy = vi
      .spyOn(SessionService.prototype, 'getLastUserPromptAt')
      .mockImplementation(async function (this: SessionService, ...args) {
        promptCalls += 1;
        if (promptCalls === 1) {
          reachedPromptEnrich();
          await requestAGate;
        }
        return origGetLastUserPromptAt.apply(this, args);
      });

    try {
      // Request A starts on a completely cold cache (versionsBefore would be
      // undefined), installs snapshot S1 ("Initial Title"), and pauses during
      // prompt-time enrichment before recordSessionListResponseEtag runs.
      const requestAPromise = Promise.resolve().then(() =>
        get(url).expect(200),
      );
      await promptEnrichStarted;

      // While Request A is paused, atomically update the title sidecar so
      // chats/ mtime advances on every platform and Request B refreshes the
      // cache to a newer snapshot S2 ("Concurrently Updated Title").
      await new Promise((r) => setTimeout(r, 80));
      const tmpTitle = path.join(chatsDir, `${sessionA}.title.json.tmp`);
      await fs.writeFile(
        tmpTitle,
        JSON.stringify({
          version: 1,
          displayName: 'Concurrently Updated Title',
          source: 'manual',
          updatedAt: '2026-06-01T00:05:00.000Z',
        }),
      );
      await fs.rename(tmpTitle, path.join(chatsDir, `${sessionA}.title.json`));
      await new Promise((r) => setTimeout(r, 80));

      const requestB = await get(url).expect(200);
      expect(requestB.body.sessions[0]?.displayName).toBe(
        'Concurrently Updated Title',
      );
      const etagB = requestB.headers['etag'] as string;

      // Let chats/ settle past the 50ms coarse clock window and reconcile any
      // lazy .prompt-time.json write from Request B so fast 304 is genuinely
      // armed for S2 before Request A resumes (otherwise a stale dir mtime
      // would mask an accidental etagA overwrite on followUp).
      await new Promise((r) => setTimeout(r, 80));
      await get(url).set('If-None-Match', etagB).expect(304);
      await new Promise((r) => setTimeout(r, 80));

      // Resume Request A: it finishes serializing the older snapshot S1 and
      // attempts to record etagA. It must NOT overwrite fastEtagEntries with
      // etagA bound to S2's newer contentVersion.
      releaseRequestA();
      const requestA = await requestAPromise;
      expect(requestA.body.sessions[0]?.displayName).toBe('Initial Title');
      const etagA = requestA.headers['etag'] as string;
      expect(etagA).not.toBe(etagB);

      // Sending If-None-Match: etagA must return 200 with the newer title,
      // never a stale 304; and S2's memoized etagB remains intact.
      const followUp = await get(url).set('If-None-Match', etagA).expect(200);
      expect(followUp.body.sessions[0]?.displayName).toBe(
        'Concurrently Updated Title',
      );
      expect(followUp.headers['etag']).toBe(etagB);
    } finally {
      releaseRequestA();
      promptSpy.mockRestore();
    }
  });

  it('isolates fast-path ETag entries across every query key field (size, cursor, archiveState, view, group, sortBy, parentSessionId, sourceType, sourceId, conversationKind)', async () => {
    const sessionC = '550e8400-e29b-41d4-a716-446655440503';
    const tOldMtime = new Date('2026-06-01T00:01:00.000Z');
    const tMidMtime = new Date('2026-06-01T00:02:00.000Z');
    const tNewMtime = new Date('2026-06-01T00:03:00.000Z');

    // sessionA: older mtime, NEWEST lastUserPromptAt, sourceType=channel, sourceId=src-a
    await fs.mkdir(chatsDir, { recursive: true });
    await fs.writeFile(
      path.join(chatsDir, `${sessionA}.jsonl`),
      [
        JSON.stringify({
          uuid: `${sessionA}-u1`,
          parentUuid: null,
          sessionId: sessionA,
          timestamp: '2026-06-01T00:10:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'alpha newest prompt' }] },
          cwd: workspaceCwd,
        }),
        JSON.stringify({
          uuid: `${sessionA}-src`,
          parentUuid: `${sessionA}-u1`,
          sessionId: sessionA,
          timestamp: '2026-06-01T00:10:01.000Z',
          type: 'system',
          subtype: 'session_source',
          systemPayload: { sourceType: 'channel', sourceId: 'src-a' },
          cwd: workspaceCwd,
        }),
      ].join('\n') + '\n',
    );
    await fs.utimes(
      path.join(chatsDir, `${sessionA}.jsonl`),
      tOldMtime,
      tOldMtime,
    );

    // sessionB: middle mtime, older prompt, sourceType=channel, sourceId=src-b, parentSessionId=sessionA
    await fs.writeFile(
      path.join(chatsDir, `${sessionB}.jsonl`),
      [
        JSON.stringify({
          uuid: `${sessionB}-u1`,
          parentUuid: null,
          sessionId: sessionB,
          timestamp: '2026-06-01T00:02:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'beta child session' }] },
          cwd: workspaceCwd,
        }),
        JSON.stringify({
          uuid: `${sessionB}-parent`,
          parentUuid: `${sessionB}-u1`,
          sessionId: sessionB,
          timestamp: '2026-06-01T00:02:01.000Z',
          type: 'system',
          subtype: 'parent_session',
          systemPayload: { parentSessionId: sessionA },
          cwd: workspaceCwd,
        }),
        JSON.stringify({
          uuid: `${sessionB}-src`,
          parentUuid: `${sessionB}-parent`,
          sessionId: sessionB,
          timestamp: '2026-06-01T00:02:02.000Z',
          type: 'system',
          subtype: 'session_source',
          systemPayload: { sourceType: 'channel', sourceId: 'src-b' },
          cwd: workspaceCwd,
        }),
      ].join('\n') + '\n',
    );
    await fs.utimes(
      path.join(chatsDir, `${sessionB}.jsonl`),
      tMidMtime,
      tMidMtime,
    );

    // sessionC: newest mtime, oldest prompt, ungrouped top-level CLI session
    await writeTranscript(
      sessionC,
      'gamma newest mtime',
      '2026-06-01T00:01:00.000Z',
    );
    await fs.utimes(
      path.join(chatsDir, `${sessionC}.jsonl`),
      tNewMtime,
      tNewMtime,
    );

    const orgService = Storage.runWithResolvedRuntimeBaseDir(
      runtimeBaseDir,
      () => new SessionOrganizationService(workspaceCwd),
    );
    const grp = await orgService.createGroup({
      name: 'Group A',
      color: 'blue',
    });
    await orgService.updateSessionOrganization(sessionA, { groupId: grp.id });
    await new Promise((r) => setTimeout(r, 80));

    const { get } = makeApp();
    const base = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions`;

    async function settleFastEtag(query: string): Promise<{
      etag: string;
      body: { sessions: Array<{ sessionId: string }>; nextCursor?: string };
    }> {
      const first = await get(`${base}?${query}`).expect(200);
      const etag = first.headers['etag'] as string;
      await new Promise((r) => setTimeout(r, 80));
      await get(`${base}?${query}`).set('If-None-Match', etag).expect(304);
      await new Promise((r) => setTimeout(r, 80));
      // Confirm fast-304 cache entry is actively armed before testing variants.
      const lookupSpy = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
      try {
        await get(`${base}?${query}`).set('If-None-Match', etag).expect(304);
        expect(lookupSpy).not.toHaveBeenCalled();
      } finally {
        lookupSpy.mockRestore();
      }
      return { etag, body: first.body };
    }

    const size1Page = await settleFastEtag('size=1');
    expect(size1Page.body.nextCursor).toBeDefined();

    // Table-driven single-field isolation: each pair differs in ONLY the named
    // field while reusing the baseline's actively-settled ETag. Dropping that
    // field from buildFastEtagCacheKey causes a false 304 here.
    const singleFieldCases: Array<{
      field: string;
      baselineQuery: string;
      variantQuery: string;
    }> = [
      {
        field: 'size',
        baselineQuery: 'size=20',
        variantQuery: 'size=1',
      },
      {
        field: 'cursor',
        baselineQuery: 'size=1',
        variantQuery: `size=1&cursor=${encodeURIComponent(size1Page.body.nextCursor!)}`,
      },
      {
        field: 'archiveState',
        baselineQuery: 'size=20',
        variantQuery: 'size=20&archiveState=archived',
      },
      {
        field: 'view',
        baselineQuery: 'size=20',
        variantQuery: 'size=20&view=organized',
      },
      {
        field: 'group',
        baselineQuery: 'view=organized&size=20',
        variantQuery: `view=organized&size=20&group=${encodeURIComponent(grp.id)}`,
      },
      {
        // R3-19: baseline is organized without sortBy; variant adds ONLY sortBy
        // and reverses order (sessionA has older mtime but newer prompt time).
        field: 'sortBy',
        baselineQuery: 'view=organized&size=20',
        variantQuery: 'view=organized&size=20&sortBy=lastUserPromptAt',
      },
      {
        field: 'parentSessionId',
        baselineQuery: 'size=20',
        variantQuery: `size=20&parentSessionId=${encodeURIComponent(sessionA)}`,
      },
      {
        field: 'sourceType',
        baselineQuery: 'size=20',
        variantQuery: 'size=20&sourceType=channel',
      },
      {
        field: 'sourceId',
        baselineQuery: 'size=20&sourceType=channel&sourceId=src-a',
        variantQuery: 'size=20&sourceType=channel&sourceId=src-b',
      },
    ];

    const settledCache = new Map<string, string>();
    for (const tc of singleFieldCases) {
      let baseEtag = settledCache.get(tc.baselineQuery);
      if (baseEtag === undefined) {
        baseEtag = (await settleFastEtag(tc.baselineQuery)).etag;
        settledCache.set(tc.baselineQuery, baseEtag);
      }
      const res = await get(`${base}?${tc.variantQuery}`)
        .set('If-None-Match', baseEtag)
        .expect(200);
      expect(res.headers['etag'], `field=${tc.field}`).not.toBe(baseEtag);
    }

    // Programmatic-only field `conversationKind`: must also isolate cache keys.
    const versions = getPersistedSessionListCacheVersions({
      runtimeBaseDir,
      workspaceCwd,
      archiveState: 'active',
    });
    expect(versions).toBeDefined();
    const baseCtx = {
      bridge,
      workspaceCwd,
      runtimeBaseDir,
      worktreeRoot: undefined,
      usePersisted: true,
      liveOnly: false,
      mergeLive: true,
      allowSidecarWrite: true,
      options: { size: 20 },
    };
    const capture = await captureSessionListEtagBefore(baseCtx);
    const progEtag = 'W/"sl-0123456789abcdef01234567"';
    await recordSessionListResponseEtag(
      baseCtx,
      capture,
      { sessions: [] },
      progEtag,
      [],
      versions,
    );
    expect(await tryFastSessionListNotModified(progEtag, baseCtx)).toBe(
      progEtag,
    );
    expect(
      await tryFastSessionListNotModified(progEtag, {
        ...baseCtx,
        options: { size: 20, conversationKind: 'standalone-top-level' },
      }),
    ).toBeUndefined();
  });

  it('expires memoized fast 304 entries after UNWATCHED_ETAG_MAX_AGE_MS only when no healthy watcher is active (R3-21)', async () => {
    await writeTranscript(sessionA, 'unwatched ttl test');
    await new Promise((r) => setTimeout(r, 80));

    const { get } = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=20`;
    const initial = await get(url).expect(200);
    const etag = initial.headers['etag'] as string;

    // Reconcile initial lazy prompt-time write so fastEtagEntries is populated.
    await new Promise((r) => setTimeout(r, 80));
    await get(url).set('If-None-Match', etag).expect(304);
    await new Promise((r) => setTimeout(r, 80));

    const versions = getPersistedSessionListCacheVersions({
      runtimeBaseDir,
      workspaceCwd,
      archiveState: 'active',
    });
    expect(versions).toBeDefined();

    const lookupSpy = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
    const peekSpy = vi.spyOn(
      PersistedSessionListCache.prototype,
      'peekFreshVersion',
    );
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + 500);

    try {
      // 1. Healthy watcher: stays armed on fast 304 well past 2,000 ms (R3-21).
      peekSpy.mockResolvedValue({
        contentVersion: versions!.contentVersion,
        sidecarVersion: versions!.sidecarVersion,
        hasHealthyWatcher: true,
        recordedAt: versions!.recordedAt,
      });
      nowSpy.mockReturnValue(baseNow + 10_000);
      lookupSpy.mockClear();
      await get(url).set('If-None-Match', etag).expect(304);
      expect(lookupSpy).not.toHaveBeenCalled();

      // 2. Unwatched slot within 2,000 ms window -> fast 304 still hits.
      peekSpy.mockResolvedValue({
        contentVersion: versions!.contentVersion,
        sidecarVersion: versions!.sidecarVersion,
        hasHealthyWatcher: false,
        recordedAt: versions!.recordedAt,
      });
      nowSpy.mockReturnValue(baseNow + 500);
      lookupSpy.mockClear();
      await get(url).set('If-None-Match', etag).expect(304);
      expect(lookupSpy).not.toHaveBeenCalled();

      // 3. Unwatched slot once >= 2,000 ms elapsed -> expires and falls back to lookup.
      nowSpy.mockReturnValue(baseNow + 2_500);
      lookupSpy.mockClear();
      await get(url).set('If-None-Match', etag).expect(304);
      expect(lookupSpy).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
      peekSpy.mockRestore();
      lookupSpy.mockRestore();
    }
  });

  it('caps fastEtagEntries at 256 entries and evicts the least-recently-used entry (R3-22)', async () => {
    await writeTranscript(sessionA, 'lru cap test');
    await new Promise((r) => setTimeout(r, 80));

    const { get } = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?size=20`;
    const initial = await get(url).expect(200);
    await new Promise((r) => setTimeout(r, 80));
    await get(url)
      .set('If-None-Match', initial.headers['etag'] as string)
      .expect(304);
    await new Promise((r) => setTimeout(r, 80));

    const versions = getPersistedSessionListCacheVersions({
      runtimeBaseDir,
      workspaceCwd,
      archiveState: 'active',
    });
    expect(versions).toBeDefined();

    // Clear the settled route entry so the 256-slot budget starts clean.
    clearSessionListEtagCache();

    const makeCtx = (cursor: string) => ({
      bridge,
      workspaceCwd,
      runtimeBaseDir,
      worktreeRoot: undefined,
      usePersisted: true,
      liveOnly: false,
      mergeLive: true,
      allowSidecarWrite: true,
      options: { size: 20, cursor },
    });
    const etagFor = (i: number) => `W/"sl-${String(i).padStart(24, '0')}"`;

    // Fill all 256 slots (c-0 .. c-255).
    for (let i = 0; i < 256; i += 1) {
      const ctx = makeCtx(`c-${i}`);
      const capture = await captureSessionListEtagBefore(ctx);
      await recordSessionListResponseEtag(
        ctx,
        capture,
        { sessions: [] },
        etagFor(i),
        [],
        versions,
      );
    }

    // Re-touch c-0 so LRU recency moves c-0 to the tail and c-1 becomes oldest.
    expect(
      await tryFastSessionListNotModified(etagFor(0), makeCtx('c-0')),
    ).toBe(etagFor(0));

    // Inserting the 257th distinct key (c-256) must evict c-1 (LRU), keep c-0
    // (recently refreshed), and retain c-256.
    const ctx256 = makeCtx('c-256');
    const cap256 = await captureSessionListEtagBefore(ctx256);
    await recordSessionListResponseEtag(
      ctx256,
      cap256,
      { sessions: [] },
      etagFor(256),
      [],
      versions,
    );

    expect(
      await tryFastSessionListNotModified(etagFor(1), makeCtx('c-1')),
    ).toBeUndefined();
    expect(
      await tryFastSessionListNotModified(etagFor(0), makeCtx('c-0')),
    ).toBe(etagFor(0));
    expect(await tryFastSessionListNotModified(etagFor(256), ctx256)).toBe(
      etagFor(256),
    );
  });

  it('reuses orgStamp across fast-304 misses (<=2 org stats) and skips peekFreshVersion on live/org misses', async () => {
    await writeTranscript(sessionA, 'org stat reuse test');
    await new Promise((r) => setTimeout(r, 80));

    const { get } = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=20`;
    const initial = await get(url).expect(200);
    const etag1 = initial.headers['etag'] as string;

    await new Promise((r) => setTimeout(r, 80));
    await get(url).set('If-None-Match', etag1).expect(304);
    await new Promise((r) => setTimeout(r, 80));

    const orgStorePath = Storage.runWithResolvedRuntimeBaseDir(
      runtimeBaseDir,
      () => new SessionOrganizationService(workspaceCwd).getStorePath(),
    );
    const orgService = Storage.runWithResolvedRuntimeBaseDir(
      runtimeBaseDir,
      () => new SessionOrganizationService(workspaceCwd),
    );
    const fsPromisesObj = (await import('node:fs')).promises;
    const realStat = fsPromisesObj.stat.bind(fsPromisesObj);
    let orgStatCalls = 0;
    const statSpy = vi
      .spyOn(fsPromisesObj, 'stat')
      .mockImplementation(async (targetPath, ...rest) => {
        if (String(targetPath) === orgStorePath) {
          orgStatCalls += 1;
        }
        return realStat(targetPath, ...rest);
      });
    const peekSpy = vi.spyOn(
      PersistedSessionListCache.prototype,
      'peekFreshVersion',
    );

    try {
      // 1. Org-store mutation miss: orgStore stat'd at most 2x (reused in
      // capture, checked once in record), and peekFreshVersion skipped (0x).
      await orgService.updateSessionOrganization(sessionA, { isPinned: true });
      orgStatCalls = 0;
      peekSpy.mockClear();
      const afterPin = await get(url).set('If-None-Match', etag1).expect(200);
      expect(orgStatCalls).toBeLessThanOrEqual(2);
      expect(peekSpy).not.toHaveBeenCalled();
      const etag2 = afterPin.headers['etag'] as string;

      // 2. Live-session mutation miss: sync liveFingerprint short-circuits
      // before orgStore stat and peekFreshVersion in tryFast.
      liveSessions = [
        {
          sessionId: 'live-only-stat-test',
          cwd: workspaceCwd,
          title: 'Live session',
          createdAt: '2026-06-01T00:15:00.000Z',
          updatedAt: '2026-06-01T00:15:00.000Z',
        } as unknown as BridgeSessionSummary,
      ];
      orgStatCalls = 0;
      peekSpy.mockClear();
      await get(url).set('If-None-Match', etag2).expect(200);
      expect(orgStatCalls).toBeLessThanOrEqual(2);
      expect(peekSpy).not.toHaveBeenCalled();
    } finally {
      statSpy.mockRestore();
      peekSpy.mockRestore();
    }
  });

  it('validates worktree markers concurrently on 304 and uses settled lstat stamps on subsequent checks while catching rewrites/removals (issue #19594)', async () => {
    const wtRoot = path.join(workspaceCwd, '.qwen', 'worktrees');
    await fs.mkdir(wtRoot, { recursive: true });
    const count = 10;
    const sids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const sid = `550e8400-e29b-41d4-a716-4466554406${String(i).padStart(2, '0')}`;
      sids.push(sid);
      await writeTranscript(sid, `wt ${i}`);
      const wtPath = path.join(wtRoot, `slug-${i}`);
      await fs.mkdir(wtPath, { recursive: true });
      await createWorktreeSessionMarkerExclusive(wtPath, sid);
      await writeWorktreeSession(path.join(chatsDir, `${sid}.worktree.json`), {
        slug: `slug-${i}`,
        worktreePath: wtPath,
        worktreeBranch: `worktree/slug-${i}`,
        originalCwd: workspaceCwd,
        originalBranch: 'main',
        worktreeBase: '0'.repeat(40),
        originalHeadCommit: '0'.repeat(40),
      });
    }
    // Let marker timestamps settle past the 50ms coarse FS tick window.
    await new Promise((r) => setTimeout(r, 80));

    const { get } = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=50`;
    const initial = await get(url).expect(200);
    const etag = initial.headers['etag'] as string;
    expect(etag).toMatch(/^W\/"sl-/);
    // Warm past the initial prompt-time sidecar write + coarse clock tick so
    // fast-path ETag is recorded on a settled catalog snapshot.
    await new Promise((r) => setTimeout(r, 80));
    await get(url).set('If-None-Match', etag).expect(304);
    await new Promise((r) => setTimeout(r, 80));

    // Clear and re-record cleanly once prompt-time sidecars have settled so the
    // very next conditional request exercises the 1st fast-304 pass (cold
    // markerStamp) and the following one exercises the 2nd pass (cached stamp).
    clearSessionListEtagCache();
    const settled = await get(url).expect(200);
    const settledEtag = settled.headers['etag'] as string;

    const lookupSpy = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
    const origLstat = fs.lstat;
    let inFlightLstat = 0;
    let maxConcurrentLstat = 0;
    let markerLstatCalls = 0;
    const lstatSpy = vi
      .spyOn(fs, 'lstat')
      .mockImplementation(async (p, ...rest) => {
        if (String(p).endsWith(WORKTREE_SESSION_FILE)) {
          markerLstatCalls += 1;
          inFlightLstat += 1;
          if (inFlightLstat > maxConcurrentLstat) {
            maxConcurrentLstat = inFlightLstat;
          }
          try {
            await new Promise((r) => setTimeout(r, 15));
            return await origLstat(p, ...(rest as []));
          } finally {
            inFlightLstat -= 1;
          }
        }
        return origLstat(p, ...(rest as []));
      });

    try {
      // First 304 validates concurrently (maxConcurrentLstat > 1), doing preStat
      // + postStat around readWorktreeSessionMarker (2*count lstats on default
      // fsPromises) and populates settled marker stamps without calling lookup.
      await get(url).set('If-None-Match', settledEtag).expect(304);
      expect(lookupSpy).not.toHaveBeenCalled();
      expect(maxConcurrentLstat).toBeGreaterThan(1);
      expect(markerLstatCalls).toBe(count * 2);

      // Second 304 hits the lstat-stamp fast path: exactly 1 lstat per marker
      // (no preStat/postStat/readWorktreeSessionMarker round-trip).
      markerLstatCalls = 0;
      await get(url).set('If-None-Match', settledEtag).expect(304);
      expect(lookupSpy).not.toHaveBeenCalled();
      expect(markerLstatCalls).toBe(count);

      // Rewriting a marker file with a foreign session ID must still invalidate
      // fast 304 immediately even after markerStamp was cached.
      const mutatedPath = path.join(wtRoot, 'slug-0', WORKTREE_SESSION_FILE);
      await fs.writeFile(
        mutatedPath,
        '550e8400-e29b-41d4-a716-446655449999\n',
        'utf-8',
      );
      const afterRewrite = await get(url)
        .set('If-None-Match', settledEtag)
        .expect(200);
      expect(afterRewrite.headers['etag']).not.toBe(settledEtag);

      // R1-6: Unsettled marker timestamps (inside the 50ms coarse FS clock
      // window, pinned deterministically by setting mtime slightly ahead of
      // Date.now()) must NOT be cached into markerStamp, so consecutive 304
      // checks still run full two-pass lstat validation instead of the 1-lstat
      // shortcut.
      await fs.writeFile(mutatedPath, `${sids[0]}\n`, 'utf-8');
      const futureSec = (Date.now() + 10_000) / 1000;
      for (let i = 0; i < count; i += 1) {
        await fs.utimes(
          path.join(wtRoot, `slug-${i}`, WORKTREE_SESSION_FILE),
          futureSec,
          futureSec,
        );
      }
      clearSessionListEtagCache();
      const unsettled = await get(url).expect(200);
      const unsettledEtag = unsettled.headers['etag'] as string;
      markerLstatCalls = 0;
      await get(url).set('If-None-Match', unsettledEtag).expect(304);
      expect(markerLstatCalls).toBe(count * 2);
      markerLstatCalls = 0;
      await get(url).set('If-None-Match', unsettledEtag).expect(304);
      expect(markerLstatCalls).toBe(count * 2);
    } finally {
      lstatSpy.mockRestore();
      lookupSpy.mockRestore();
    }
  });

  it('memoizes fast 304 for pages containing removed worktrees and invalidates on snapshot, twin, checkout, or parent-symlink changes (issue #19594)', async () => {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: workspaceCwd });
    const wtRoot = path.join(workspaceCwd, '.qwen', 'worktrees');
    await fs.mkdir(wtRoot, { recursive: true });
    const remSid = '550e8400-e29b-41d4-a716-446655440701';
    const remArchiveKey = `${remSid}.1700000000000.1234.worktree-snapshot.tar.gz`;
    const remMetaKey = `${remSid}.1700000000000.1234.worktree-snapshot.json`;
    const remWtPath = path.join(wtRoot, 'removed-slug');
    const makeMeta = () =>
      JSON.stringify({
        version: 2,
        sessionId: remSid,
        slug: 'removed-slug',
        baseCommit: '0'.repeat(40),
        headCommit: '0'.repeat(40),
        branch: '',
        dirty: { tracked: 0, untracked: 0, deleted: [] },
        createdAt: 1700000000000,
      });

    await writeTranscript(remSid, 'removed worktree session');
    await fs.writeFile(path.join(chatsDir, remArchiveKey), 'fake-tar-gz');
    await fs.writeFile(path.join(chatsDir, remMetaKey), makeMeta());
    await writeWorktreeSession(path.join(chatsDir, `${remSid}.worktree.json`), {
      slug: 'removed-slug',
      worktreePath: remWtPath,
      worktreeBranch: 'worktree/removed-slug',
      originalCwd: workspaceCwd,
      workspaceCwd,
      originalBranch: 'main',
      worktreeBase: '0'.repeat(40),
      originalHeadCommit: '0'.repeat(40),
      worktreeRemoved: { archiveKey: remArchiveKey },
    });
    await new Promise((r) => setTimeout(r, 80));

    const { get } = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=20`;
    const cold = await get(url).expect(200);
    expect(cold.body.sessions[0]?.worktree?.worktreeRemoved?.archiveKey).toBe(
      remArchiveKey,
    );
    expect(cold.body.sessions[0]?.worktree?.canRestore).toBe(true);
    const etag1 = cold.headers['etag'] as string;
    // Settle past the initial prompt-time sidecar write on first cold list.
    await new Promise((r) => setTimeout(r, 80));
    await get(url).set('If-None-Match', etag1).expect(304);
    await new Promise((r) => setTimeout(r, 80));

    const lookupSpy = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
    try {
      // Steady-state conditional request hits fast 304 without touching lookup.
      await get(url).set('If-None-Match', etag1).expect(304);
      expect(lookupSpy).not.toHaveBeenCalled();

      // 1. Creating an archived twin in archived chats flips canRestore false
      // and must invalidate fast 304.
      const archivedDir = Storage.runWithResolvedRuntimeBaseDir(
        runtimeBaseDir,
        () =>
          new SessionService(workspaceCwd).getChatsDirForArchiveState(
            'archived',
          ),
      );
      await fs.mkdir(archivedDir, { recursive: true });
      await fs.writeFile(path.join(archivedDir, `${remSid}.jsonl`), '{}\n');
      const afterTwin = await get(url).set('If-None-Match', etag1).expect(200);
      expect(afterTwin.body.sessions[0]?.worktree?.canRestore).toBe(false);
      const etag2 = afterTwin.headers['etag'] as string;
      expect(etag2).not.toBe(etag1);

      // Remove the archived twin, wait past the 50ms coarse FS tick on chats/
      // (created by mkdir(chats/archive)), and re-warm fast 304.
      await fs.unlink(path.join(archivedDir, `${remSid}.jsonl`));
      await new Promise((r) => setTimeout(r, 80));
      const restoredCanRestore = await get(url)
        .set('If-None-Match', etag2)
        .expect(200);
      expect(restoredCanRestore.body.sessions[0]?.worktree?.canRestore).toBe(
        true,
      );
      const etag3 = restoredCanRestore.headers['etag'] as string;
      lookupSpy.mockClear();
      await get(url).set('If-None-Match', etag3).expect(304);
      expect(lookupSpy).not.toHaveBeenCalled();

      // 1b (R1-3): An out-of-tree hardlink to the snapshot archive raises
      // nlink 1 -> 2 without touching chats/ or chats/archive/ directory
      // entries; the fast path must re-validate the memoized pair stamps and
      // return 200 with canRestore=false.
      const outOfTreeLink = path.join(tmpRoot, 'out-of-tree-backup.tar.gz');
      await fs.link(path.join(chatsDir, remArchiveKey), outOfTreeLink);
      try {
        lookupSpy.mockClear();
        const afterHardlink = await get(url)
          .set('If-None-Match', etag3)
          .expect(200);
        expect(lookupSpy).toHaveBeenCalled();
        expect(afterHardlink.body.sessions[0]?.worktree?.canRestore).toBe(
          false,
        );
      } finally {
        await fs.unlink(outOfTreeLink);
      }
      const afterHardlinkRemoved = await get(url).expect(200);
      expect(afterHardlinkRemoved.body.sessions[0]?.worktree?.canRestore).toBe(
        true,
      );
      const etag3b = afterHardlinkRemoved.headers['etag'] as string;
      await new Promise((r) => setTimeout(r, 80));
      lookupSpy.mockClear();
      await get(url).set('If-None-Match', etag3b).expect(304);
      expect(lookupSpy).not.toHaveBeenCalled();

      // 2. Deleting the snapshot archive in chats/ flips canRestore false and
      // invalidates fast 304.
      await fs.unlink(path.join(chatsDir, remArchiveKey));
      await new Promise((r) => setTimeout(r, 80));
      const afterSnapshotDelete = await get(url)
        .set('If-None-Match', etag3b)
        .expect(200);
      expect(afterSnapshotDelete.body.sessions[0]?.worktree?.canRestore).toBe(
        false,
      );
      const etag4 = afterSnapshotDelete.headers['etag'] as string;
      // Let lastDirMutationAt recorded during the post-unlink reconcile settle.
      await new Promise((r) => setTimeout(r, 80));
      lookupSpy.mockClear();
      await get(url).set('If-None-Match', etag4).expect(304);
      expect(lookupSpy).not.toHaveBeenCalled();

      // 3 (R1-7). Reappearing directory at worktree.path invalidates fast 304
      // (even if the response body happens to stay 304 via full recompute,
      // lookup must run and response status must not be an error).
      await fs.mkdir(remWtPath, { recursive: true });
      lookupSpy.mockClear();
      const afterReappear = await get(url).set('If-None-Match', etag4);
      expect([200, 304]).toContain(afterReappear.status);
      expect(lookupSpy).toHaveBeenCalled();
      await fs.rm(remWtPath, { recursive: true, force: true });

      // 4. Replacing .qwen/worktrees with a symlink invalidates fast 304.
      await fs.writeFile(path.join(chatsDir, remArchiveKey), 'fake-tar-gz');
      await new Promise((r) => setTimeout(r, 80));
      const beforeSymlink = await get(url).expect(200);
      expect(beforeSymlink.body.sessions[0]?.worktree?.canRestore).toBe(true);
      const etag5 = beforeSymlink.headers['etag'] as string;
      await new Promise((r) => setTimeout(r, 80));
      lookupSpy.mockClear();
      await get(url).set('If-None-Match', etag5).expect(304);
      expect(lookupSpy).not.toHaveBeenCalled();

      const gitDirTarget = path.join(workspaceCwd, '.git');
      await fs.rm(wtRoot, { recursive: true, force: true });
      await fs.symlink(gitDirTarget, wtRoot);
      lookupSpy.mockClear();
      const afterSymlink = await get(url)
        .set('If-None-Match', etag5)
        .expect(200);
      expect(lookupSpy).toHaveBeenCalled();
      expect(afterSymlink.body.sessions[0]?.worktree?.canRestore).toBe(false);

      // 4b. Moving an ancestor (.qwen) into .git and symlinking it back
      // preserves .qwen/worktrees dev/ino/mode on lstat, so realpath must
      // invalidate fast 304 and flip canRestore to false.
      await fs.unlink(wtRoot);
      await fs.mkdir(wtRoot, { recursive: true });
      await new Promise((r) => setTimeout(r, 80));
      const beforeAncestorMove = await get(url).expect(200);
      expect(beforeAncestorMove.body.sessions[0]?.worktree?.canRestore).toBe(
        true,
      );
      const etag5b = beforeAncestorMove.headers['etag'] as string;
      await new Promise((r) => setTimeout(r, 80));
      lookupSpy.mockClear();
      await get(url).set('If-None-Match', etag5b).expect(304);
      expect(lookupSpy).not.toHaveBeenCalled();

      const qwenDir = path.join(workspaceCwd, '.qwen');
      const relocatedQwenDir = path.join(
        workspaceCwd,
        '.git',
        'relocated-qwen',
      );
      await fs.rename(qwenDir, relocatedQwenDir);
      await fs.symlink(relocatedQwenDir, qwenDir);
      lookupSpy.mockClear();
      const afterAncestorSymlink = await get(url)
        .set('If-None-Match', etag5b)
        .expect(200);
      expect(lookupSpy).toHaveBeenCalled();
      expect(afterAncestorSymlink.body.sessions[0]?.worktree?.canRestore).toBe(
        false,
      );
      await fs.unlink(qwenDir);
      await fs.rename(relocatedQwenDir, qwenDir);

      // 5. Fail-closed control: when active canRestore relies on an interrupted
      // two-phase snapshot move (hardlinked twin across chats/archive and chats/),
      // fast 304 memoization is skipped — first with meta already moved, then
      // with BOTH pair files present in chats/ at nlink === 2n (isolating the
      // nlink === 1n guard alone).
      await fs.link(
        path.join(chatsDir, remArchiveKey),
        path.join(archivedDir, remArchiveKey),
      );
      await fs.rename(
        path.join(chatsDir, remMetaKey),
        path.join(archivedDir, remMetaKey),
      );
      await new Promise((r) => setTimeout(r, 80));
      const interrupted = await get(url).expect(200);
      expect(interrupted.body.sessions[0]?.worktree?.canRestore).toBe(true);
      const etagInterrupted = interrupted.headers['etag'] as string;
      await new Promise((r) => setTimeout(r, 80));
      lookupSpy.mockClear();
      await get(url).set('If-None-Match', etagInterrupted).expect(304);
      expect(lookupSpy).toHaveBeenCalled();

      // 5b. Isolate the nlink === 1n guard: both archive and meta exist in
      // chats/, but both are hardlinked twins (nlink === 2n) with chats/archive/.
      await fs.link(
        path.join(archivedDir, remMetaKey),
        path.join(chatsDir, remMetaKey),
      );
      await new Promise((r) => setTimeout(r, 80));
      const bothTwins = await get(url).expect(200);
      expect(bothTwins.body.sessions[0]?.worktree?.canRestore).toBe(true);
      const etagBothTwins = bothTwins.headers['etag'] as string;
      await new Promise((r) => setTimeout(r, 80));
      lookupSpy.mockClear();
      await get(url).set('If-None-Match', etagBothTwins).expect(304);
      expect(lookupSpy).toHaveBeenCalled();

      // 5c. When canRestore is false because a corrupt same-key snapshot sits
      // in chats/archive, skip fast-304 memoization so an in-place repair (no
      // directory mtime change) cannot be masked by a stale 304.
      await fs.unlink(path.join(chatsDir, remMetaKey));
      await fs.writeFile(path.join(archivedDir, remMetaKey), '{corrupt');
      await new Promise((r) => setTimeout(r, 80));
      const corruptInArchive = await get(url).expect(200);
      expect(corruptInArchive.body.sessions[0]?.worktree?.canRestore).toBe(
        false,
      );
      const etagCorrupt = corruptInArchive.headers['etag'] as string;
      await new Promise((r) => setTimeout(r, 80));
      lookupSpy.mockClear();
      await get(url).set('If-None-Match', etagCorrupt).expect(304);
      expect(lookupSpy).toHaveBeenCalled();

      // 5d (R1-4): Transient read error (EIO) while both valid snapshot pair
      // files exist in chats/ yields canRestore=false; fast-304 memoization
      // must be skipped so the next conditional request self-heals to
      // canRestore=true instead of sticking at 304.
      await fs.unlink(path.join(archivedDir, remArchiveKey));
      await fs.unlink(path.join(archivedDir, remMetaKey));
      await fs.writeFile(path.join(chatsDir, remMetaKey), makeMeta());
      await new Promise((r) => setTimeout(r, 80));
      const origReadFile = fs.readFile;
      let injectedEio = false;
      const eioSpy = vi
        .spyOn(fs, 'readFile')
        .mockImplementation(async (filePath, ...rest) => {
          if (
            String(filePath) === path.join(chatsDir, remMetaKey) &&
            !injectedEio
          ) {
            injectedEio = true;
            const err = new Error('transient EIO') as NodeJS.ErrnoException;
            err.code = 'EIO';
            throw err;
          }
          return origReadFile(filePath, ...(rest as []));
        });
      let etagAfterEio: string;
      try {
        clearSessionListEtagCache();
        const transientRes = await get(url).expect(200);
        expect(injectedEio).toBe(true);
        expect(transientRes.body.sessions[0]?.worktree?.canRestore).toBe(false);
        etagAfterEio = transientRes.headers['etag'] as string;
      } finally {
        eioSpy.mockRestore();
      }
      lookupSpy.mockClear();
      const healedRes = await get(url)
        .set('If-None-Match', etagAfterEio)
        .expect(200);
      expect(lookupSpy).toHaveBeenCalled();
      expect(healedRes.body.sessions[0]?.worktree?.canRestore).toBe(true);
    } finally {
      lookupSpy.mockRestore();
    }
  });

  it('skips fast-304 memoization at record time when a non-restorable active removed row still has both pair files in chats/ or carries a hostile archiveKey', async () => {
    const remSid = '550e8400-e29b-41d4-a716-446655440811';
    const wtRoot = path.join(workspaceCwd, '.qwen', 'worktrees');
    const remWtPath = path.join(wtRoot, 'removed-direct');
    const remArchiveKey = `${remSid}.1700000000000.1.worktree-snapshot.tar.gz`;
    const remMetaKey = `${remSid}.1700000000000.1.worktree-snapshot.json`;
    await fs.mkdir(wtRoot, { recursive: true });
    await writeTranscript(remSid, 'direct record-boundary test');

    const { get } = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=50`;
    const resolvedRuntimeBaseDir = new Storage(
      workspaceCwd,
      runtimeBaseDir,
    ).getRuntimeBaseDir();
    const ctx = {
      bridge,
      workspaceCwd,
      runtimeBaseDir,
      worktreeRoot: undefined,
      usePersisted: true,
      liveOnly: false,
      mergeLive: true,
      allowSidecarWrite: false,
      options: { view: 'organized' as const, size: 50 },
    };
    const scope = {
      runtimeBaseDir: resolvedRuntimeBaseDir,
      workspaceCwd,
      archiveState: 'active' as const,
    };

    const makeRemovedResult = (archiveKey: string) => ({
      sessions: [
        {
          sessionId: remSid,
          workspaceCwd,
          createdAt: '2026-06-01T00:00:00.000Z',
          clientCount: 0,
          hasActivePrompt: false,
          worktree: {
            slug: 'removed-direct',
            path: remWtPath,
            branch: 'worktree/removed-direct',
            worktreeRemoved: { archiveKey },
            canRestore: false,
          },
        },
      ],
      hasMore: false,
    });

    const warmAndGetVersions = async () => {
      await get(url).expect(200);
      await new Promise((r) => setTimeout(r, 80));
      await get(url).expect(200);
      await new Promise((r) => setTimeout(r, 80));
      const versions = getPersistedSessionListCacheVersions(scope);
      expect(versions).toBeDefined();
      return versions!;
    };

    // 1. Positive control: valid archiveKey with pair absent from chats/ DOES
    // memoize fast-304 when versions are unchanged.
    let versions = await warmAndGetVersions();
    clearSessionListEtagCache();
    const posEtag = 'W/"sl-direct-positive-0001"';
    const posCapture = await captureSessionListEtagBefore(ctx);
    await recordSessionListResponseEtag(
      ctx,
      posCapture,
      makeRemovedResult(remArchiveKey),
      posEtag,
      [],
      versions,
    );
    expect(await tryFastSessionListNotModified(posEtag, ctx)).toBe(posEtag);

    // 2. Hostile archiveKey per-clause isolation: each clause (!.tar.gz, '/',
    // '\\', '..', '\0') must independently reject memoization BEFORE calling
    // fs.lstat on the derived path.
    const hostileKeys = [
      `${remSid}.worktree-snapshot.zip`,
      `sub/${remArchiveKey}`,
      `sub\\${remArchiveKey}`,
      `..${remArchiveKey}`,
      `${remSid}\0.worktree-snapshot.tar.gz`,
    ];
    for (const [idx, hostileKey] of hostileKeys.entries()) {
      clearSessionListEtagCache();
      const lstatSpy = vi.spyOn(fs, 'lstat');
      try {
        const hostileEtag = `W/"sl-direct-hostile-${idx}"`;
        const capture = await captureSessionListEtagBefore(ctx);
        await recordSessionListResponseEtag(
          ctx,
          capture,
          makeRemovedResult(hostileKey),
          hostileEtag,
          [],
          versions,
        );
        expect(await tryFastSessionListNotModified(hostileEtag, ctx)).toBe(
          undefined,
        );
        const touchedHostilePath = lstatSpy.mock.calls.some(([arg]) =>
          String(arg).includes(hostileKey),
        );
        expect(touchedHostilePath).toBe(false);
      } finally {
        lstatSpy.mockRestore();
      }
    }

    // 3. R1-4 direct record-boundary pin: when BOTH snapshot pair files exist
    // in chats/ yet the row reports canRestore=false (e.g. transient EIO or
    // temporary fence) with unchanged catalog versions, recordSessionListResponseEtag
    // must skip memoization so the fast-entry map stays empty.
    await fs.writeFile(path.join(chatsDir, remArchiveKey), 'fake-tar-gz');
    await fs.writeFile(path.join(chatsDir, remMetaKey), '{}');
    versions = await warmAndGetVersions();
    clearSessionListEtagCache();
    const r14Etag = 'W/"sl-direct-r14-both-exist"';
    const r14Capture = await captureSessionListEtagBefore(ctx);
    await recordSessionListResponseEtag(
      ctx,
      r14Capture,
      makeRemovedResult(remArchiveKey),
      r14Etag,
      [],
      versions,
    );
    expect(await tryFastSessionListNotModified(r14Etag, ctx)).toBe(undefined);
  });
});

describe('resolveUsePersistedForSessionList', () => {
  let tmpRoot: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    clearPersistedSessionListCacheForTest();
    tmpRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'resolve-use-persisted-'),
    );
    workspaceCwd = path.join(tmpRoot, 'workspace');
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    await fs.mkdir(workspaceCwd, { recursive: true });
  });

  afterEach(async () => {
    clearPersistedSessionListCacheForTest();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('routes primary, readOnlySecondary, persisted filters, cursors, and live-only guards correctly', async () => {
    const signal = new AbortController().signal;

    // Primary always uses persisted when not liveOnly.
    expect(
      await resolveUsePersistedForSessionList({
        readOnlySecondary: false,
        liveOnly: false,
        isPrimary: true,
        workspaceCwd,
        runtimeBaseDir,
        worktreeRoot: undefined,
        options: {},
        signal,
      }),
    ).toBe(true);

    // Secondary with no persisted sessions on disk stays on live path.
    expect(
      await resolveUsePersistedForSessionList({
        readOnlySecondary: false,
        liveOnly: false,
        isPrimary: false,
        workspaceCwd,
        runtimeBaseDir,
        worktreeRoot: undefined,
        options: {},
        signal,
      }),
    ).toBe(false);

    // Secondary with a persisted cursor uses persisted path.
    expect(
      await resolveUsePersistedForSessionList({
        readOnlySecondary: false,
        liveOnly: false,
        isPrimary: false,
        workspaceCwd,
        runtimeBaseDir,
        worktreeRoot: undefined,
        options: { cursor: '1700000000000|session.jsonl' },
        signal,
      }),
    ).toBe(true);

    // Secondary with a persisted transcript on disk detects active persisted sessions.
    const chatsDir = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chatsDir, { recursive: true });
    const sid = '550e8400-e29b-41d4-a716-446655440777';
    await fs.writeFile(
      path.join(chatsDir, `${sid}.jsonl`),
      `${JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: sid,
        timestamp: '2026-06-01T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hello' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    clearPersistedSessionListCacheForTest();
    expect(
      await resolveUsePersistedForSessionList({
        readOnlySecondary: false,
        liveOnly: false,
        isPrimary: false,
        workspaceCwd,
        runtimeBaseDir,
        worktreeRoot: undefined,
        options: {},
        signal,
      }),
    ).toBe(true);

    // liveOnly rejects persisted-only options fail-closed.
    await expect(
      resolveUsePersistedForSessionList({
        readOnlySecondary: false,
        liveOnly: true,
        isPrimary: true,
        workspaceCwd,
        runtimeBaseDir,
        worktreeRoot: undefined,
        options: { view: 'organized' },
        signal,
      }),
    ).rejects.toThrow('session list live path received persisted-only options');
  });
});
