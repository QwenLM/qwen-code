/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { getCronFilePath } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { createWorktreeSessionMarkerExclusive } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { resetSessionScannerCacheForTesting } from '@qwen-code/qwen-code-core/services/session-scanner.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import { registerSessionCatalogRoutes } from '../routes/session-catalog.js';
import { createServeApp } from '../server.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { PersistedSessionListCache } from './persisted-session-list-cache.js';
import {
  clearPersistedSessionListCacheForTest,
  getPersistedSessionListCacheVersions,
} from './session-list.js';
import {
  captureSessionListEtagBefore,
  clearSessionListEtagCache,
  recordSessionListResponseEtag,
  tryFastSessionListNotModified,
  type SessionListEtagContext,
} from './session-list-etag.js';

async function writeTranscript(
  chatsDir: string,
  workspaceCwd: string,
  sessionId: string,
  options: {
    text?: string;
    timestamp?: string;
    sourceType?: string;
    sourceId?: string;
    includeUserPrompt?: boolean;
  } = {},
): Promise<void> {
  const {
    text = `prompt-${sessionId}`,
    timestamp = '2026-06-01T00:00:00.000Z',
    sourceType,
    sourceId,
    includeUserPrompt = true,
  } = options;
  await fs.mkdir(chatsDir, { recursive: true });
  const lines: string[] = [];
  if (includeUserPrompt) {
    lines.push(
      JSON.stringify({
        uuid: `${sessionId}-u1`,
        parentUuid: null,
        sessionId,
        timestamp,
        type: 'user',
        message: { role: 'user', parts: [{ text }] },
        cwd: workspaceCwd,
      }),
    );
  }
  if (sourceType !== undefined) {
    lines.push(
      JSON.stringify({
        uuid: `${sessionId}-src`,
        parentUuid: includeUserPrompt ? `${sessionId}-u1` : null,
        sessionId,
        timestamp,
        type: 'system',
        subtype: 'session_source',
        systemPayload: {
          sourceType,
          ...(sourceId !== undefined ? { sourceId } : {}),
        },
        cwd: workspaceCwd,
      }),
    );
  }
  await fs.writeFile(
    path.join(chatsDir, `${sessionId}.jsonl`),
    `${lines.join('\n')}\n`,
  );
}

describe('session-list S1 ETag & sidecar performance regressions', () => {
  let tmpRoot: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;
  let chatsDir: string;
  let liveSessions: BridgeSessionSummary[];
  let bridge: AcpSessionBridge;

  beforeEach(async () => {
    clearPersistedSessionListCacheForTest();
    clearSessionListEtagCache();
    resetSessionScannerCacheForTesting();
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'session-list-s1-'));
    workspaceCwd = await fs.realpath(
      await fs
        .mkdir(path.join(tmpRoot, 'workspace'), { recursive: true })
        .then(() => path.join(tmpRoot, 'workspace')),
    );
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    await fs.mkdir(runtimeBaseDir, { recursive: true });
    process.env['QWEN_RUNTIME_DIR'] = runtimeBaseDir;
    chatsDir = Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
      new SessionService(workspaceCwd).getChatsDirForArchiveState('active'),
    );
    await fs.mkdir(chatsDir, { recursive: true });
    liveSessions = [];
    bridge = {
      listWorkspaceSessions: vi.fn(() => liveSessions),
      getSessionSummary: (sessionId: string) => {
        const found = liveSessions.find((s) => s.sessionId === sessionId);
        if (!found) throw new SessionNotFoundError(sessionId);
        return found;
      },
      getSessionCatalogVersion: vi.fn(() => ({ generation: 1, revision: 0 })),
    } as unknown as AcpSessionBridge;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    clearPersistedSessionListCacheForTest();
    clearSessionListEtagCache();
    resetSessionScannerCacheForTesting();
    delete process.env['QWEN_RUNTIME_DIR'];
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  function makeApp() {
    const port = 43220;
    const token = 's1-etag-token';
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
        primaryWorkspaceTrusted: true,
      },
    );
    const get = (url: string) =>
      request(app)
        .get(url)
        .set('Host', `127.0.0.1:${port}`)
        .set('Authorization', `Bearer ${token}`);
    return { app, get };
  }

  function makeCatalogApp() {
    const runtime = {
      workspaceId: 'ws-s1',
      workspaceCwd,
      sessionRuntimeBaseDir: runtimeBaseDir,
      primary: true,
      trusted: true,
      bridge,
      env: { effectiveEnv: process.env },
    } as unknown as WorkspaceRuntime;
    const app = express();
    app.use(express.json());
    registerSessionCatalogRoutes(app, createWorkspaceRegistry([runtime]));
    return {
      post: (body: object) => request(app).post('/sessions/catalog').send(body),
    };
  }

  it('hits fast-304 for pages with scheduled_task sessions, invalidates on cron file changes, and supports POST /sessions/catalog', async () => {
    const taskSid = '550e8400-e29b-41d4-a716-446655440901';
    const normalSid = '550e8400-e29b-41d4-a716-446655440902';
    await writeTranscript(chatsDir, workspaceCwd, normalSid, {
      text: 'regular session',
    });
    await writeTranscript(chatsDir, workspaceCwd, taskSid, {
      sourceType: 'scheduled_task',
      sourceId: 'task-1',
      includeUserPrompt: false,
    });
    const cronFile = Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
      getCronFilePath(workspaceCwd),
    );
    const baseTask = {
      id: 'task-1',
      sessionId: taskSid,
      cron: '0 9 * * *',
      prompt: 'daily check',
      recurring: true,
      createdAt: 61_000,
      lastFiredAt: 60_000,
    };
    await fs.mkdir(path.dirname(cronFile), { recursive: true });
    await fs.writeFile(cronFile, JSON.stringify([baseTask]));
    await new Promise((r) => setTimeout(r, 80));

    const { get } = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?size=50`;

    // Warm request + settle prompt-time sidecars.
    const r1 = await get(url).expect(200);
    const etag1 = r1.headers['etag'] as string;
    const taskRow1 = r1.body.sessions.find(
      (s: BridgeSessionSummary) => s.sessionId === taskSid,
    );
    expect(taskRow1?.scheduledTaskPending).toBe(true);

    await new Promise((r) => setTimeout(r, 80));
    await get(url).set('If-None-Match', etag1).expect(304);
    await new Promise((r) => setTimeout(r, 80));

    // Confirm a true fast-304 hit (no PersistedSessionListCache.lookup call).
    const lookupSpy = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
    await get(url).set('If-None-Match', etag1).expect(304);
    expect(lookupSpy).not.toHaveBeenCalled();

    // Also verify POST /sessions/catalog hits fast-304 for the same workspace.
    const catalog = makeCatalogApp();
    const catCold = await catalog
      .post({ workspaces: [{ workspace: 'ws-s1' }], options: { size: 50 } })
      .expect(200);
    const catEtag = catCold.body.workspaces[0]?.etag as string;
    expect(catEtag).toMatch(/^W\/"sl-/);
    lookupSpy.mockClear();
    const catWarm = await catalog
      .post({
        workspaces: [{ workspace: 'ws-s1', etag: catEtag }],
        options: { size: 50 },
      })
      .expect(200);
    expect(catWarm.body.workspaces[0]).toMatchObject({
      status: 304,
      notModified: true,
      etag: catEtag,
    });
    expect(lookupSpy).not.toHaveBeenCalled();

    // Mutate scheduled_tasks.json to record a run -> immediate invalidation to 200.
    await fs.writeFile(
      cronFile,
      JSON.stringify([
        { ...baseTask, runs: [{ at: 120_000, kind: 'manual' }] },
      ]),
    );
    const rAfterRun = await get(url).set('If-None-Match', etag1).expect(200);
    expect(rAfterRun.headers['etag']).not.toBe(etag1);
    const taskRowAfterRun = rAfterRun.body.sessions.find(
      (s: BridgeSessionSummary) => s.sessionId === taskSid,
    );
    expect(taskRowAfterRun?.scheduledTaskPending).toBeUndefined();

    // Delete scheduled_tasks.json -> ENOENT state also hits fast-304, then
    // creating the file again invalidates immediately.
    await fs.unlink(cronFile);
    const rAbsent = await get(url).expect(200);
    const etagAbsent = rAbsent.headers['etag'] as string;
    lookupSpy.mockClear();
    await get(url).set('If-None-Match', etagAbsent).expect(304);
    expect(lookupSpy).not.toHaveBeenCalled();

    await fs.writeFile(cronFile, JSON.stringify([baseTask]));
    const rRecreated = await get(url)
      .set('If-None-Match', etagAbsent)
      .expect(200);
    expect(
      rRecreated.body.sessions.find(
        (s: BridgeSessionSummary) => s.sessionId === taskSid,
      )?.scheduledTaskPending,
    ).toBe(true);
  });

  it('refuses fast-304 memoization while a freshly written cron file is inside the settle window', async () => {
    const taskSid = '550e8400-e29b-41d4-a716-446655440905';
    await writeTranscript(chatsDir, workspaceCwd, taskSid, {
      sourceType: 'scheduled_task',
      sourceId: 'task-settle',
      includeUserPrompt: false,
    });
    const cronFile = Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
      getCronFilePath(workspaceCwd),
    );
    await fs.mkdir(path.dirname(cronFile), { recursive: true });
    const { get } = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?size=20`;
    // Warm sidecars and catalog versions with the cron file absent, so the
    // only fence left for a freshly written cron is the 50ms settle window.
    const warm = await get(url).expect(200);
    await new Promise((r) => setTimeout(r, 80));
    await get(url).set('If-None-Match', warm.headers['etag'] as string);
    await new Promise((r) => setTimeout(r, 80));

    await fs.writeFile(cronFile, '[]');
    const ctx: SessionListEtagContext = {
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
    const taskRow = {
      sessionId: taskSid,
      workspaceCwd,
      createdAt: '2026-06-01T00:00:00.000Z',
      clientCount: 0,
      hasActivePrompt: false,
      sourceType: 'scheduled_task',
      sourceId: 'task-settle',
    };
    const capture = await captureSessionListEtagBefore(ctx);
    const liveVersions = getPersistedSessionListCacheVersions({
      runtimeBaseDir: capture.resolvedRuntimeBaseDir,
      workspaceCwd,
      archiveState: capture.archiveState,
    });
    expect(liveVersions).toBeDefined();
    await recordSessionListResponseEtag(
      ctx,
      capture,
      { sessions: [taskRow] },
      'W/"sl-settle-test"',
      [],
      liveVersions!,
    );
    // The cron mtime is <50ms old at record time: refuse to memoize.
    expect(
      await tryFastSessionListNotModified('W/"sl-settle-test"', ctx),
    ).toBeUndefined();

    await new Promise((r) => setTimeout(r, 80));
    const settledCapture = await captureSessionListEtagBefore(ctx);
    const settledVersions = getPersistedSessionListCacheVersions({
      runtimeBaseDir: settledCapture.resolvedRuntimeBaseDir,
      workspaceCwd,
      archiveState: settledCapture.archiveState,
    });
    await recordSessionListResponseEtag(
      ctx,
      settledCapture,
      { sessions: [taskRow] },
      'W/"sl-settle-test"',
      [],
      settledVersions!,
    );
    expect(
      await tryFastSessionListNotModified('W/"sl-settle-test"', ctx),
    ).toBeDefined();
  });

  it('fails closed when scheduled_tasks.json is a symlink or mutates between capture and record', async () => {
    const taskSid = '550e8400-e29b-41d4-a716-446655440903';
    await writeTranscript(chatsDir, workspaceCwd, taskSid, {
      sourceType: 'scheduled_task',
      sourceId: 'task-sym',
      includeUserPrompt: false,
    });
    const cronFile = Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
      getCronFilePath(workspaceCwd),
    );
    const externalTarget = path.join(tmpRoot, 'external-tasks.json');
    await fs.mkdir(path.dirname(cronFile), { recursive: true });
    await fs.writeFile(externalTarget, '[]');
    await fs.symlink(externalTarget, cronFile);
    await new Promise((r) => setTimeout(r, 80));

    const { get } = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?size=20`;
    const rSym = await get(url).expect(200);
    const etagSym = rSym.headers['etag'] as string;

    // A follow-symlink stat mutant sees a regular settled file and memoizes on
    // the settling poll; the no-follow lstat head arm must keep taking the
    // slow path (lookup runs) on every conditional poll.
    await get(url).set('If-None-Match', etagSym).expect(304);
    await new Promise((r) => setTimeout(r, 80));
    const lookupSpy = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
    await get(url).set('If-None-Match', etagSym).expect(304);
    expect(lookupSpy).toHaveBeenCalled();
    lookupSpy.mockRestore();

    // Direct record-boundary TOCTOU check: mutating cron file between capture
    // and record must refuse to memoize.
    await fs.unlink(cronFile);
    await fs.writeFile(cronFile, '[]');
    await new Promise((r) => setTimeout(r, 80));
    clearSessionListEtagCache();
    await get(url).expect(200);
    const ctx: SessionListEtagContext = {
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
    const capture = await captureSessionListEtagBefore(ctx);
    // Swap in a different inode whose mtime/ctime have settled: the settle
    // fence passes, so only the stamp-equality fence can refuse memoization.
    const replacement = path.join(tmpRoot, 'replacement-tasks.json');
    await fs.writeFile(replacement, '[{"id":"mutated"}]');
    await new Promise((r) => setTimeout(r, 80));
    await fs.rename(replacement, cronFile);
    // Live cache versions: hard-coded {1,1} would return at the version check
    // before reaching the stamp-equality fence.
    const liveVersions = getPersistedSessionListCacheVersions({
      runtimeBaseDir: capture.resolvedRuntimeBaseDir,
      workspaceCwd,
      archiveState: capture.archiveState,
    });
    expect(liveVersions).toBeDefined();
    await recordSessionListResponseEtag(
      ctx,
      capture,
      {
        sessions: [
          {
            sessionId: taskSid,
            workspaceCwd,
            createdAt: '2026-06-01T00:00:00.000Z',
            clientCount: 0,
            hasActivePrompt: false,
            sourceType: 'scheduled_task',
            sourceId: 'task-sym',
          },
        ],
      },
      'W/"sl-toctou-test"',
      [],
      liveVersions!,
    );
    expect(
      await tryFastSessionListNotModified('W/"sl-toctou-test"', ctx),
    ).toBeUndefined();
  });

  it('refuses memoization on a settled cron stamp mismatch at the record boundary', async () => {
    const taskSid = '550e8400-e29b-41d4-a716-446655440906';
    await writeTranscript(chatsDir, workspaceCwd, taskSid, {
      sourceType: 'scheduled_task',
      sourceId: 'task-adj',
      includeUserPrompt: false,
    });
    const cronFile = Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
      getCronFilePath(workspaceCwd),
    );
    await fs.mkdir(path.dirname(cronFile), { recursive: true });
    await fs.writeFile(cronFile, '[]');
    await new Promise((r) => setTimeout(r, 80));
    const { get } = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?size=20`;
    const warm = await get(url).expect(200);
    await new Promise((r) => setTimeout(r, 80));
    await get(url).set('If-None-Match', warm.headers['etag'] as string);
    await new Promise((r) => setTimeout(r, 80));

    const ctx: SessionListEtagContext = {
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
    const capture = await captureSessionListEtagBefore(ctx);
    const replacement = path.join(tmpRoot, 'adj-replacement.json');
    await fs.writeFile(replacement, '[{"id":"adj"}]');
    await new Promise((r) => setTimeout(r, 80));
    await fs.rename(replacement, cronFile);
    // rename bumps ctime, so let the replacement settle before placing the
    // settle reference after the swap.
    await new Promise((r) => setTimeout(r, 80));
    // Coarse-clock adjudication: the stamp was read before the swap but the
    // settle reference lands after it, so only stamp equality can refuse.
    capture.startedAtMs = Date.now();
    const liveVersions = getPersistedSessionListCacheVersions({
      runtimeBaseDir: capture.resolvedRuntimeBaseDir,
      workspaceCwd,
      archiveState: capture.archiveState,
    });
    expect(liveVersions).toBeDefined();
    await recordSessionListResponseEtag(
      ctx,
      capture,
      {
        sessions: [
          {
            sessionId: taskSid,
            workspaceCwd,
            createdAt: '2026-06-01T00:00:00.000Z',
            clientCount: 0,
            hasActivePrompt: false,
            sourceType: 'scheduled_task',
            sourceId: 'task-adj',
          },
        ],
      },
      'W/"sl-adj-stamp"',
      [],
      liveVersions!,
    );
    expect(
      await tryFastSessionListNotModified('W/"sl-adj-stamp"', ctx),
    ).toBeUndefined();
  });

  it('skips fast-304 memoization when readCronTasks fails on a settled corrupt cron file', async () => {
    const taskSid = '550e8400-e29b-41d4-a716-446655440904';
    await writeTranscript(chatsDir, workspaceCwd, taskSid, {
      sourceType: 'scheduled_task',
      sourceId: 'task-corrupt',
      includeUserPrompt: false,
    });
    const cronFile = Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
      getCronFilePath(workspaceCwd),
    );
    await fs.mkdir(path.dirname(cronFile), { recursive: true });
    await fs.writeFile(
      cronFile,
      JSON.stringify([
        {
          id: 'task-corrupt',
          sessionId: taskSid,
          cron: '0 9 * * *',
          prompt: 'warm',
          recurring: true,
          createdAt: 61_000,
          lastFiredAt: 60_000,
        },
      ]),
    );
    await new Promise((r) => setTimeout(r, 80));

    const { get } = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?size=20`;
    const rWarm = await get(url).expect(200);
    const etagWarm = rWarm.headers['etag'] as string;
    // Warm the fast path so versions settle; a cold corrupt start would skip
    // memoization for unrelated version reasons and mask the read-failure fence.
    // The warm request can lazily write prompt-time sidecars, so let the
    // directory clock settle before the first conditional poll revalidates it.
    // The first conditional poll settles catalog versions; the second is fast.
    await new Promise((r) => setTimeout(r, 80));
    await get(url).set('If-None-Match', etagWarm).expect(304);
    await new Promise((r) => setTimeout(r, 80));
    const warmSpy = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
    await get(url).set('If-None-Match', etagWarm).expect(304);
    expect(warmSpy).not.toHaveBeenCalled();
    warmSpy.mockRestore();

    await fs.writeFile(cronFile, '{not-valid-json');
    await new Promise((r) => setTimeout(r, 80));
    const rCorrupt = await get(url).set('If-None-Match', etagWarm);
    expect(rCorrupt.status).toBe(200);
    const etagCorrupt = rCorrupt.headers['etag'] as string;
    expect(
      rCorrupt.body.sessions.find(
        (s: BridgeSessionSummary) => s.sessionId === taskSid,
      )?.scheduledTaskPending,
    ).toBeUndefined();

    // A corrupt cron file must NOT be memoized into fastEtagEntries even though
    // its lstat is regular and settled. The slow path may itself answer 304
    // from the persisted cache; the pin is that lookup runs.
    const lookupSpy = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
    await get(url).set('If-None-Match', etagCorrupt);
    expect(lookupSpy).toHaveBeenCalled();
    lookupSpy.mockRestore();

    // Once valid JSON is restored and settled, fast-304 works normally again.
    await fs.writeFile(
      cronFile,
      JSON.stringify([
        {
          id: 'task-corrupt',
          sessionId: taskSid,
          cron: '0 9 * * *',
          prompt: 'recovered',
          recurring: true,
          createdAt: 61_000,
          lastFiredAt: 60_000,
        },
      ]),
    );
    await new Promise((r) => setTimeout(r, 80));
    const rValid = await get(url).set('If-None-Match', etagCorrupt).expect(200);
    const etagValid = rValid.headers['etag'] as string;
    expect(
      rValid.body.sessions.find(
        (s: BridgeSessionSummary) => s.sessionId === taskSid,
      )?.scheduledTaskPending,
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 80));
    await get(url).set('If-None-Match', etagValid);
    await new Promise((r) => setTimeout(r, 80));
    const lookupSpyAfter = vi.spyOn(
      PersistedSessionListCache.prototype,
      'lookup',
    );
    await get(url).set('If-None-Match', etagValid).expect(304);
    expect(lookupSpyAfter).not.toHaveBeenCalled();
  });

  it('deduplicates shared ancestor directory lstats across worktree targets on 304 while still catching ancestor symlink swaps', async () => {
    const qwenDir = path.join(workspaceCwd, '.qwen');
    const wtRoot = path.join(qwenDir, 'worktrees');
    await fs.mkdir(wtRoot, { recursive: true });
    // >32 targets span multiple concurrency waves; within a single 32-worker
    // batch the base single-flight already coalesces ancestors and would mask
    // the request-scoped cache.
    const count = 64;
    for (let i = 0; i < count; i += 1) {
      const sid = `550e8400-e29b-41d4-a716-4466554409${String(10 + i)}`;
      await writeTranscript(chatsDir, workspaceCwd, sid, { text: `wt-${i}` });
      const wtDir = path.join(wtRoot, `slug-${i}`);
      await fs.mkdir(wtDir, { recursive: true });
      await createWorktreeSessionMarkerExclusive(wtDir, sid);
      await writeWorktreeSession(path.join(chatsDir, `${sid}.worktree.json`), {
        slug: `slug-${i}`,
        worktreePath: wtDir,
        worktreeBranch: `worktree/slug-${i}`,
        originalCwd: workspaceCwd,
        workspaceCwd,
        originalBranch: 'main',
        worktreeBase: '0'.repeat(40),
        originalHeadCommit: '0'.repeat(40),
      });
    }
    await new Promise((r) => setTimeout(r, 80));

    const { get } = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?size=100`;
    const cold = await get(url).expect(200);
    const etag = cold.headers['etag'] as string;
    await new Promise((r) => setTimeout(r, 80));
    // First 304 populates settled marker stamps and directoryResolutionCache.
    await get(url).set('If-None-Match', etag).expect(304);
    await new Promise((r) => setTimeout(r, 80));

    // Measure a confirmed FAST 304 (lookup never runs): the request-scoped
    // ancestor cache inside worktreeTargetsStillMatch must dedupe the shared
    // ancestors across the sequential 32-worker waves of this validation.
    const fastLookupSpy = vi.spyOn(
      PersistedSessionListCache.prototype,
      'lookup',
    );
    const origLstat = fs.lstat.bind(fs);
    const lstatCounts = new Map<string, number>();
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation((async (
      p: Parameters<typeof fs.lstat>[0],
      opts?: Parameters<typeof fs.lstat>[1],
    ) => {
      const key = String(p);
      lstatCounts.set(key, (lstatCounts.get(key) ?? 0) + 1);
      return origLstat(p, opts);
    }) as typeof fs.lstat);

    try {
      await get(url).set('If-None-Match', etag).expect(304);
      expect(fastLookupSpy).not.toHaveBeenCalled();
      // Every shared ancestor along `.qwen/worktrees` must be lstat'd exactly
      // once per validation pass, not once per worktree target.
      expect(lstatCounts.get(wtRoot)).toBe(1);
      expect(lstatCounts.get(qwenDir)).toBe(1);
      expect(lstatCounts.get(workspaceCwd)).toBe(1);
    } finally {
      lstatSpy.mockRestore();
      fastLookupSpy.mockRestore();
    }

    // Swapping grandparent `.qwen` to a symlink must still invalidate on the
    // very next request because ancestor caches are strictly per-validation.
    const escaped = path.join(tmpRoot, 'escaped-qwen');
    await fs.rename(qwenDir, escaped);
    await fs.symlink(escaped, qwenDir);

    const origRealpath = fs.realpath.bind(fs);
    let realpathReprobes = 0;
    const realpathSpy = vi.spyOn(fs, 'realpath').mockImplementation((async (
      p: Parameters<typeof fs.realpath>[0],
      opts?: Parameters<typeof fs.realpath>[1],
    ) => {
      if (String(p).startsWith(`${wtRoot}${path.sep}`)) {
        realpathReprobes += 1;
      }
      return origRealpath(p, opts);
    }) as typeof fs.realpath);

    try {
      await get(url).set('If-None-Match', etag);
      expect(realpathReprobes).toBeGreaterThanOrEqual(1);
    } finally {
      realpathSpy.mockRestore();
    }
  });

  it('deduplicates shared ancestor directory lstats across worktree targets on the record path while still catching ancestor symlink swaps', async () => {
    const qwenDir = path.join(workspaceCwd, '.qwen');
    const wtRoot = path.join(qwenDir, 'worktrees');
    await fs.mkdir(wtRoot, { recursive: true });
    // >32 targets span multiple concurrency waves; within a single 32-worker
    // batch the base single-flight already coalesces ancestors and would mask
    // the request-scoped cache.
    const count = 64;
    for (let i = 0; i < count; i += 1) {
      const sid = `550e8400-e29b-41d4-a716-4466554409${String(10 + i)}`;
      await writeTranscript(chatsDir, workspaceCwd, sid, { text: `wt-${i}` });
      const wtDir = path.join(wtRoot, `slug-${i}`);
      await fs.mkdir(wtDir, { recursive: true });
      await createWorktreeSessionMarkerExclusive(wtDir, sid);
      await writeWorktreeSession(path.join(chatsDir, `${sid}.worktree.json`), {
        slug: `slug-${i}`,
        worktreePath: wtDir,
        worktreeBranch: `worktree/slug-${i}`,
        originalCwd: workspaceCwd,
        workspaceCwd,
        originalBranch: 'main',
        worktreeBase: '0'.repeat(40),
        originalHeadCommit: '0'.repeat(40),
      });
    }
    await new Promise((r) => setTimeout(r, 80));

    const { get } = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?size=100`;
    const cold = await get(url).expect(200);
    const etag = cold.headers['etag'] as string;
    await new Promise((r) => setTimeout(r, 80));
    // First 304 populates settled marker stamps and directoryResolutionCache.
    await get(url).set('If-None-Match', etag).expect(304);
    await new Promise((r) => setTimeout(r, 80));

    // Cold module-level resolution cache + sequential 32-worker waves is the
    // only shape where the request-scoped ancestor cache saves lstats. Clearing
    // the fast entry forces the slow path, so the measured ancestor lstats come
    // from recordSessionListResponseEtag (the record path), not the fast-304
    // validation path pinned by the previous test.
    clearSessionListEtagCache();
    const recordLookupSpy = vi.spyOn(
      PersistedSessionListCache.prototype,
      'lookup',
    );
    const origLstat = fs.lstat.bind(fs);
    const lstatCounts = new Map<string, number>();
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation((async (
      p: Parameters<typeof fs.lstat>[0],
      opts?: Parameters<typeof fs.lstat>[1],
    ) => {
      const key = String(p);
      lstatCounts.set(key, (lstatCounts.get(key) ?? 0) + 1);
      return origLstat(p, opts);
    }) as typeof fs.lstat);

    try {
      await get(url).set('If-None-Match', etag).expect(304);
      // The fast entry was cleared, so this 304 came from the slow path
      // (persisted lookup ran) and the record step re-validated the targets.
      expect(recordLookupSpy).toHaveBeenCalled();
      // Every shared ancestor along `.qwen/worktrees` must be lstat'd exactly
      // once per recording pass, not once per worktree target.
      expect(lstatCounts.get(wtRoot)).toBe(1);
      expect(lstatCounts.get(qwenDir)).toBe(1);
      expect(lstatCounts.get(workspaceCwd)).toBe(1);
    } finally {
      lstatSpy.mockRestore();
      recordLookupSpy.mockRestore();
    }

    // Swapping grandparent `.qwen` to a symlink must still invalidate on the
    // very next request because ancestor caches are strictly per-recording.
    const escaped = path.join(tmpRoot, 'escaped-qwen');
    await fs.rename(qwenDir, escaped);
    await fs.symlink(escaped, qwenDir);

    const origRealpath = fs.realpath.bind(fs);
    let realpathReprobes = 0;
    const realpathSpy = vi.spyOn(fs, 'realpath').mockImplementation((async (
      p: Parameters<typeof fs.realpath>[0],
      opts?: Parameters<typeof fs.realpath>[1],
    ) => {
      if (String(p).startsWith(`${wtRoot}${path.sep}`)) {
        realpathReprobes += 1;
      }
      return origRealpath(p, opts);
    }) as typeof fs.realpath);

    try {
      await get(url).set('If-None-Match', etag);
      expect(realpathReprobes).toBeGreaterThanOrEqual(1);
    } finally {
      realpathSpy.mockRestore();
    }
  });
});
