/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WORKTREE_SESSION_FILE,
  createWorktreeSessionMarkerExclusive,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import { createServeApp } from '../server.js';
import { clearPersistedSessionListCacheForTest } from './session-list.js';
import { clearSessionListEtagCache } from './session-list-etag.js';
import {
  clearWorktreeStatCache,
  getSharedWorktreeMarkerStamp,
  runWorktreeStatSingleFlight,
} from './session-list-worktree-stat-cache.js';

describe('session-list worktree stat cache and single-flight', () => {
  let tmpRoot: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;
  let chatsDir: string;
  let liveSessions: BridgeSessionSummary[];
  let bridge: AcpSessionBridge;

  const sessionA = '550e8400-e29b-41d4-a716-446655440801';

  beforeEach(async () => {
    clearPersistedSessionListCacheForTest();
    clearSessionListEtagCache();
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'worktree-stat-cache-'));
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
      getSessionCatalogVersion: vi.fn(() => ({ generation: 1, revision: 0 })),
    } as unknown as AcpSessionBridge;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    clearPersistedSessionListCacheForTest();
    clearSessionListEtagCache();
    delete process.env['QWEN_RUNTIME_DIR'];
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('single-flights concurrent path probes and isolates individual waiter aborts', async () => {
    let calls = 0;
    let release!: (v: string) => void;
    const c1 = new AbortController();
    const c2 = new AbortController();

    const p1 = runWorktreeStatSingleFlight('file:/tmp/a', c1.signal, () => {
      calls += 1;
      return new Promise<string>((resolve) => {
        release = resolve;
      });
    });
    const p2 = runWorktreeStatSingleFlight('file:/tmp/a', c2.signal, () => {
      calls += 1;
      return Promise.resolve('duplicate');
    });

    c1.abort(new Error('cancel-1'));
    await expect(p1).rejects.toThrow('cancel-1');
    release('shared-value');
    expect(await p2).toBe('shared-value');
    expect(calls).toBe(1);
    clearWorktreeStatCache();
  });

  it('reuses realpath resolution for an unchanged removed-worktree parent directory', async () => {
    const sid = '550e8400-e29b-41d4-a716-446655440811';
    const archiveKey = `${sid}.1700000000000.1234.worktree-snapshot.tar.gz`;
    const metaKey = `${sid}.1700000000000.1234.worktree-snapshot.json`;
    const wtRoot = path.join(workspaceCwd, '.qwen', 'worktrees');
    const removedPath = path.join(wtRoot, 'removed-slug');
    await fs.mkdir(wtRoot, { recursive: true });
    await fs.mkdir(chatsDir, { recursive: true });
    await fs.writeFile(
      path.join(chatsDir, `${sid}.jsonl`),
      `${JSON.stringify({
        uuid: `${sid}-u1`,
        parentUuid: null,
        sessionId: sid,
        timestamp: '2026-06-01T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'removed worktree test' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    await fs.writeFile(path.join(chatsDir, archiveKey), 'fake-tar-gz');
    await fs.writeFile(
      path.join(chatsDir, metaKey),
      JSON.stringify({
        version: 2,
        sessionId: sid,
        slug: 'removed-slug',
        baseCommit: '0'.repeat(40),
        headCommit: '0'.repeat(40),
        branch: '',
        dirty: { tracked: 0, untracked: 0, deleted: [] },
        createdAt: 1700000000000,
      }),
    );
    await writeWorktreeSession(path.join(chatsDir, `${sid}.worktree.json`), {
      slug: 'removed-slug',
      worktreePath: removedPath,
      worktreeBranch: 'worktree/removed-slug',
      originalCwd: workspaceCwd,
      workspaceCwd,
      originalBranch: 'main',
      worktreeBase: '0'.repeat(40),
      originalHeadCommit: '0'.repeat(40),
      worktreeRemoved: { archiveKey },
    });
    await new Promise((r) => setTimeout(r, 80));

    const port = 43212;
    const token = 'wt-realpath-token';
    const app = createServeApp(
      {
        port,
        hostname: '127.0.0.1',
        workspace: workspaceCwd,
        token,
        mode: 'http-bridge',
      },
      undefined,
      { bridge, boundWorkspace: workspaceCwd, primaryWorkspaceTrusted: true },
    );
    const get = (url: string) =>
      request(app)
        .get(url)
        .set('Host', `127.0.0.1:${port}`)
        .set('Authorization', `Bearer ${token}`);
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=20`;
    const cold = await get(url).expect(200);
    const etag = cold.headers['etag'] as string;
    await new Promise((r) => setTimeout(r, 80));
    await get(url).set('If-None-Match', etag).expect(304);

    const realpathSpy = vi.spyOn(fs, 'realpath');
    // Unrelated sibling writes in an ancestor directory update its mtime/ctime
    // but must NOT invalidate the cached realpath resolution.
    await fs.writeFile(path.join(workspaceCwd, 'unrelated-sibling.tmp'), 'ok');
    await get(url).set('If-None-Match', etag).expect(304);
    expect(
      realpathSpy.mock.calls.filter(([target]) => String(target) === wtRoot),
    ).toHaveLength(0);
    realpathSpy.mockRestore();
  });

  it('reuses settled worktree marker stamps across rebuilt FastEtagRecords while catching immediate rewrites', async () => {
    await fs.mkdir(chatsDir, { recursive: true });
    await fs.writeFile(
      path.join(chatsDir, `${sessionA}.jsonl`),
      `${JSON.stringify({
        uuid: `${sessionA}-u1`,
        parentUuid: null,
        sessionId: sessionA,
        timestamp: '2026-06-01T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'worktree test' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    const worktreeDir = path.join(
      workspaceCwd,
      '.qwen',
      'worktrees',
      'shared-stamp-wt',
    );
    await fs.mkdir(worktreeDir, { recursive: true });
    await createWorktreeSessionMarkerExclusive(worktreeDir, sessionA);
    await writeWorktreeSession(
      path.join(chatsDir, `${sessionA}.worktree.json`),
      {
        slug: 'shared-stamp-wt',
        worktreePath: worktreeDir,
        worktreeBranch: 'worktree-shared-stamp-wt',
        originalCwd: workspaceCwd,
        workspaceCwd,
        originalBranch: 'main',
        originalHeadCommit: 'abc1234',
      },
    );
    const markerPath = path.join(worktreeDir, WORKTREE_SESSION_FILE);
    await new Promise((r) => setTimeout(r, 80));

    const port = 43211;
    const token = 'wt-cache-token';
    const app = createServeApp(
      {
        port,
        hostname: '127.0.0.1',
        workspace: workspaceCwd,
        token,
        mode: 'http-bridge',
      },
      undefined,
      { bridge, boundWorkspace: workspaceCwd, primaryWorkspaceTrusted: true },
    );
    const get = (url: string) =>
      request(app)
        .get(url)
        .set('Host', `127.0.0.1:${port}`)
        .set('Authorization', `Bearer ${token}`);

    const urlOrganized = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=20`;
    const urlDefault = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?size=20`;

    // Warm organized query & populate sharedWorktreeMarkerStamps on first 304.
    const r1 = await get(urlOrganized).expect(200);
    const etagOrg = r1.headers['etag'] as string;
    await new Promise((r) => setTimeout(r, 80));
    await get(urlOrganized).set('If-None-Match', etagOrg).expect(304);
    await new Promise((r) => setTimeout(r, 80));
    await get(urlOrganized).set('If-None-Match', etagOrg).expect(304);
    expect(getSharedWorktreeMarkerStamp(markerPath, sessionA)).toBeDefined();

    // Now build a brand-new FastEtagRecord for a different query shape (urlDefault).
    // Its VERY FIRST 304 must reuse the shared marker stamp (1 lstat, no marker open/read).
    const rDef = await get(urlDefault).expect(200);
    const etagDef = rDef.headers['etag'] as string;

    const origLstat = fs.lstat.bind(fs);
    let markerLstats = 0;
    vi.spyOn(fs, 'lstat').mockImplementation((async (
      p: Parameters<typeof fs.lstat>[0],
      opts?: Parameters<typeof fs.lstat>[1],
    ) => {
      if (String(p) === markerPath) markerLstats += 1;
      return origLstat(p, opts);
    }) as typeof fs.lstat);

    await get(urlDefault).set('If-None-Match', etagDef).expect(304);
    expect(markerLstats).toBe(1);

    // Rewriting the marker with a foreign session ID must still invalidate immediately -> 200.
    await fs.writeFile(
      markerPath,
      JSON.stringify({ sessionId: 'foreign-session' }),
    );
    const afterRewrite = await get(urlDefault)
      .set('If-None-Match', etagDef)
      .expect(200);
    expect(afterRewrite.headers['etag']).not.toBe(etagDef);
    expect(afterRewrite.body.sessions[0]?.worktree).toBeUndefined();

    clearSessionListEtagCache();
    expect(getSharedWorktreeMarkerStamp(markerPath, sessionA)).toBeUndefined();
  });

  it('invalidates cached directory resolution when a multi-level ancestor is swapped to a symlink', async () => {
    const ws = await fs.realpath(workspaceCwd);
    const escaped = path.join(tmpRoot, 'escaped-qwen');
    const qwenDir = path.join(ws, '.qwen');
    const wtDir = path.join(qwenDir, 'worktrees', 'wt-ancestor');
    await fs.mkdir(wtDir, { recursive: true });
    await createWorktreeSessionMarkerExclusive(wtDir, sessionA);

    const wsChatsDir = path.join(
      new Storage(ws, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(wsChatsDir, { recursive: true });
    await fs.writeFile(
      path.join(wsChatsDir, `${sessionA}.jsonl`),
      `${JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: sessionA,
        timestamp: '2026-12-16T00:00:00.000Z',
        type: 'user',
        cwd: ws,
        version: '0.30.3',
        message: { role: 'user', parts: [{ text: 'ancestor test' }] },
      })}\n`,
    );
    await writeWorktreeSession(
      path.join(wsChatsDir, `${sessionA}.worktree.json`),
      {
        slug: 'wt-ancestor',
        worktreePath: wtDir,
        worktreeBranch: 'worktree-wt-ancestor',
        originalCwd: ws,
        workspaceCwd: ws,
        originalBranch: 'main',
        originalHeadCommit: 'abc1234',
      },
    );
    await new Promise((r) => setTimeout(r, 80));

    const port = 43212;
    const token = 'wt-ancestor-token';
    const app = createServeApp(
      {
        port,
        hostname: '127.0.0.1',
        workspace: ws,
        token,
        mode: 'http-bridge',
      },
      undefined,
      { bridge, boundWorkspace: ws, primaryWorkspaceTrusted: true },
    );
    const get = (url: string) =>
      request(app)
        .get(url)
        .set('Host', `127.0.0.1:${port}`)
        .set('Authorization', `Bearer ${token}`);

    const url = `/workspaces/${encodeURIComponent(ws)}/sessions?size=20`;
    const first = await get(url).expect(200);
    const etag = first.headers['etag'] as string;
    expect(first.body.sessions[0]?.worktree?.path).toBe(wtDir);
    await new Promise((r) => setTimeout(r, 80));
    await get(url).set('If-None-Match', etag).expect(304);

    // Move grandparent `.qwen` outside the workspace and replace it with a
    // symlink: both `lstat(wtDir)` and `lstat(dirname(wtDir))` keep identical
    // dev/ino/mtime/ctime, while `realpath(wtDir)` escapes the workspace.
    await fs.rename(qwenDir, escaped);
    await fs.symlink(escaped, qwenDir);

    const origRealpath = fs.realpath.bind(fs);
    let realpathCallsForWt = 0;
    vi.spyOn(fs, 'realpath').mockImplementation((async (
      p: Parameters<typeof fs.realpath>[0],
      opts?: Parameters<typeof fs.realpath>[1],
    ) => {
      if (String(p) === wtDir) realpathCallsForWt += 1;
      return origRealpath(p, opts);
    }) as typeof fs.realpath);

    // Fast-304 must detect the 2-level ancestor symlink swap and re-resolve
    // realpath rather than hitting directoryResolutionCache.
    await get(url).set('If-None-Match', etag);
    expect(realpathCallsForWt).toBeGreaterThanOrEqual(1);
  });
});
