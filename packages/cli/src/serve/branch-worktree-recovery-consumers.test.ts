/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import { SessionNotFoundError } from './acp-session-bridge.js';
import { registerSessionRoutes } from './routes/session.js';
import { sendBridgeError } from './server/error-response.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';
import { restoreWorktreeFromSessionSnapshot } from './server/session-worktree-restore.js';
import { sweepWorktreeRetentionOnce } from './server/worktree-retention.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  WorkspaceGenerationClosedError,
  type WorkspaceRuntime,
} from './workspace-registry.js';

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('waitForBranchWorktreeRecovery consumer barriers', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-recovery-consumers-')),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function makeRouteFixture(
    waitForBranchWorktreeRecovery: () => Promise<void>,
  ) {
    const workspaceDir = path.join(tmpRoot, `ws-${randomUUID()}`);
    const runtimeBaseDir = path.join(tmpRoot, `rt-${randomUUID()}`);
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(runtimeBaseDir, { recursive: true });

    const generationGuard = createWorkspaceGenerationGuard();
    const getSessionSummary = vi.fn((sessionId: string) => {
      throw new SessionNotFoundError(sessionId);
    });
    const bridge = {
      getSessionSummary,
      getSessionExecutionSnapshot: vi.fn(),
      listWorkspaceSessions: vi.fn(() => []),
      markSessionCatalogChanged: vi.fn(),
      clearSessionWorktree: vi.fn(),
      severSessionClients: vi.fn(async () => true),
      setSessionResetPending: vi.fn(() => true),
      clearSessionResetPending: vi.fn(),
    } as unknown as AcpSessionBridge;

    const runtime = {
      workspaceId: randomUUID(),
      workspaceCwd: workspaceDir,
      sessionRuntimeBaseDir: runtimeBaseDir,
      primary: true,
      trusted: true,
      routeFileSystemFactory: {},
      generationGuard,
      waitForBranchWorktreeRecovery,
      env: {
        mode: 'parent-process',
        overlayKeys: [],
        effectiveEnv: process.env,
      },
      bridge,
    } as unknown as WorkspaceRuntime;

    const app = express();
    app.use(express.json());
    const registry = createWorkspaceRegistry([runtime]);
    registerSessionRoutes(app, {
      boundWorkspace: workspaceDir,
      bridge,
      workspaceRegistry: registry,
      archiveCoordinator: new SessionArchiveCoordinator(),
      mutate: () => (_req, _res, next) => next(),
      sendBridgeError,
      sessionShellCommandEnabled: true,
      languageCodes: ['en'],
    });

    return { app, runtime, registry, generationGuard, getSessionSummary };
  }

  it('holds POST /session/:id/branch (worktree) behind waitForBranchWorktreeRecovery and re-checks generationGuard', async () => {
    const gate = createDeferred<void>();
    const waitSpy = vi.fn(() => gate.promise);
    const { app, generationGuard, getSessionSummary } =
      makeRouteFixture(waitSpy);
    const sessionId = randomUUID();

    // Start branch request while recovery barrier is held.
    let settled = false;
    const reqPromise = request(app)
      .post(`/session/${sessionId}/branch`)
      .send({ worktree: { slug: 'barrier-test' } })
      .then((res) => {
        settled = true;
        return res;
      });

    await vi.waitFor(() => expect(waitSpy).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 25));
    expect(settled).toBe(false);
    expect(getSessionSummary).not.toHaveBeenCalled();

    // Close generation before releasing barrier -> route aborts without reaching bridge.
    generationGuard.close();
    gate.resolve();
    const closedRes = await reqPromise;
    // The declared fail-closed pair clients retry on, not merely "some error":
    // a generic rethrow falls back to 500 and would still satisfy >= 400.
    expect(closedRes.status).toBe(503);
    expect(closedRes.body?.code).toBe('workspace_runtime_unavailable');
    expect(getSessionSummary).not.toHaveBeenCalled();

    // Open generation: releasing barrier proceeds immediately into getSessionSummary.
    const gate2 = createDeferred<void>();
    const waitSpy2 = vi.fn(() => gate2.promise);
    const openFixture = makeRouteFixture(waitSpy2);
    const req2 = request(openFixture.app)
      .post(`/session/${sessionId}/branch`)
      .send({ worktree: { slug: 'barrier-open' } })
      .then((res) => res);
    await vi.waitFor(() => expect(waitSpy2).toHaveBeenCalledTimes(1));
    expect(openFixture.getSessionSummary).not.toHaveBeenCalled();
    gate2.resolve();
    const openRes = await req2;
    expect(openFixture.getSessionSummary).toHaveBeenCalledWith(sessionId);
    // Past the barrier the route reaches session lookup and reports that
    // session's own outcome (404 here), never a barrier/generation abort.
    expect(openRes.status).toBe(404);
    expect(openRes.body?.code).not.toBe('workspace_runtime_unavailable');
    expect(openRes.body?.code).not.toBe('workspace_generation_closed');
  });

  it('does not hold an ordinary POST /session behind worktree recovery', async () => {
    const gate = createDeferred<void>();
    const waitSpy = vi.fn(() => gate.promise);
    const { app, runtime } = makeRouteFixture(waitSpy);
    const spawnOrAttach = vi.fn(async () => {
      throw new SessionNotFoundError(randomUUID());
    });
    runtime.bridge.spawnOrAttach = spawnOrAttach;

    const res = await request(app).post('/session').send({});
    expect(res.status).toBe(404);
    expect(spawnOrAttach).toHaveBeenCalledTimes(1);
    expect(waitSpy).not.toHaveBeenCalled();
  });

  it('holds POST /session worktree creation behind recovery before preheat or colliding with stale output', async () => {
    const gate = createDeferred<void>();
    const waitSpy = vi.fn(() => gate.promise);
    const { app, runtime, generationGuard } = makeRouteFixture(waitSpy);
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: runtime.workspaceCwd,
        stdio: 'pipe',
      });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@e.com');
    git('config', 'user.name', 't');
    fs.writeFileSync(path.join(runtime.workspaceCwd, 'README.md'), 'base\n');
    git('add', '.');
    git('commit', '-qm', 'init', '--no-verify');
    const stale = await new GitWorktreeService(
      runtime.workspaceCwd,
    ).createUserWorktree('recovery-create', 'main', { detached: true });
    if (!stale.success || !stale.worktree) throw new Error(stale.error);
    const stalePath = stale.worktree.path;
    const create = vi.spyOn(GitWorktreeService.prototype, 'createUserWorktree');
    runtime.bridge.isWorkspaceControlLive = vi.fn(() => false);
    const preheat = vi.fn(async () => {});
    runtime.bridge.preheat = preheat;

    let outcome: { status: number; code?: string; text: string } | undefined;
    const reqPromise = request(app)
      .post('/session')
      .send({ worktree: { slug: 'recovery-create' } })
      .then((res) => {
        outcome = {
          status: res.status,
          code: res.body?.code,
          text: res.text,
        };
        return res;
      });
    await vi.waitFor(() => {
      expect(waitSpy.mock.calls.length > 0 || outcome !== undefined).toBe(true);
    });
    expect(outcome).toBeUndefined();
    expect(waitSpy).toHaveBeenCalledTimes(1);
    expect(preheat).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(fs.existsSync(stalePath)).toBe(true);

    generationGuard.close();
    gate.resolve();
    const res = await reqPromise;
    expect(res.status).toBe(503);
    expect(res.body?.code).toBe('workspace_runtime_unavailable');
    expect(preheat).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(fs.existsSync(stalePath)).toBe(true);
  });

  it('holds POST /session/:id/worktree-reset behind waitForBranchWorktreeRecovery and aborts if generation closes while waiting', async () => {
    const gate = createDeferred<void>();
    const waitSpy = vi.fn(() => gate.promise);
    const { app, generationGuard } = makeRouteFixture(waitSpy);
    const sessionId = randomUUID();

    let settled = false;
    const reqPromise = request(app)
      .post(`/session/${sessionId}/worktree-reset`)
      .send({})
      .then((res) => {
        settled = true;
        return res;
      });

    await vi.waitFor(() => expect(waitSpy).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 25));
    expect(settled).toBe(false);

    // Generation closes while waiting -> route rejects with workspace_runtime_unavailable (503), not 404.
    generationGuard.close();
    gate.resolve();
    const res = await reqPromise;
    expect(res.status).toBe(503);
    expect(res.body?.code).toBe('workspace_runtime_unavailable');

    // Open generation: the reset proceeds past the barrier into session
    // resolution and reports that session's own outcome, not a barrier abort.
    const gate2 = createDeferred<void>();
    const waitSpy2 = vi.fn(() => gate2.promise);
    const open = makeRouteFixture(waitSpy2);
    const req2 = request(open.app)
      .post(`/session/${sessionId}/worktree-reset`)
      .send({})
      .then((r) => r);
    await vi.waitFor(() => expect(waitSpy2).toHaveBeenCalledTimes(1));
    gate2.resolve();
    const openRes = await req2;
    // Pin the session's OWN outcome, like the sibling branch arm: a broken
    // post-barrier path returning 500 would satisfy a mere `not.toBe(503)`.
    expect(open.getSessionSummary).toHaveBeenCalledWith(sessionId);
    expect(openRes.status).toBe(404);
    expect(openRes.body?.code).not.toBe('workspace_runtime_unavailable');
    expect(openRes.body?.code).not.toBe('workspace_generation_closed');
  });

  it('holds restoreWorktreeFromSessionSnapshot behind waitForBranchWorktreeRecovery and re-checks assertRuntimeGenerationOpen', async () => {
    const gate = createDeferred<void>();
    const waitSpy = vi.fn(() => gate.promise);
    const { runtime } = makeRouteFixture(waitSpy);
    const assertOpen = vi.fn(() => {
      throw new WorkspaceGenerationClosedError();
    });

    let settled = false;
    const restorePromise = restoreWorktreeFromSessionSnapshot({
      runtime,
      sessionId: randomUUID(),
      archiveCoordinator: new SessionArchiveCoordinator(),
      assertRuntimeGenerationOpen: assertOpen,
    }).finally(() => {
      settled = true;
    });

    await vi.waitFor(() => expect(waitSpy).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 25));
    expect(settled).toBe(false);
    expect(assertOpen).not.toHaveBeenCalled();

    gate.resolve();
    await expect(restorePromise).rejects.toThrow(
      WorkspaceGenerationClosedError,
    );
    expect(assertOpen).toHaveBeenCalledTimes(1);

    // Open generation: restore runs to completion past the barrier and returns
    // its own result rather than a generation abort.
    const gate2 = createDeferred<void>();
    const waitSpy2 = vi.fn(() => gate2.promise);
    const open = makeRouteFixture(waitSpy2);
    const openAssert = vi.fn();
    const p2 = restoreWorktreeFromSessionSnapshot({
      runtime: open.runtime,
      sessionId: randomUUID(),
      archiveCoordinator: new SessionArchiveCoordinator(),
      assertRuntimeGenerationOpen: openAssert,
    });
    await vi.waitFor(() => expect(waitSpy2).toHaveBeenCalledTimes(1));
    expect(openAssert).not.toHaveBeenCalled();
    gate2.resolve();
    // Past the barrier restore reaches snapshot lookup and reports its OWN
    // domain outcome (no archived candidate for this fresh session id), never a
    // barrier/generation abort.
    await expect(p2).rejects.toThrow('No owned snapshot restoration candidate');
    expect(openAssert).toHaveBeenCalledTimes(1);
  });

  it('holds sweepWorktreeRetentionOnce behind waitForBranchWorktreeRecovery before checking canContinue', async () => {
    const gate = createDeferred<void>();
    const waitSpy = vi.fn(() => gate.promise);
    const { runtime, registry } = makeRouteFixture(waitSpy);
    const canContinue = vi.fn(() => false);

    let settled = false;
    const sweepPromise = sweepWorktreeRetentionOnce(
      runtime,
      registry,
      new SessionArchiveCoordinator(),
      canContinue,
    ).finally(() => {
      settled = true;
    });

    await vi.waitFor(() => expect(waitSpy).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 25));
    expect(settled).toBe(false);
    expect(canContinue).not.toHaveBeenCalled();

    gate.resolve();
    const report = await sweepPromise;
    expect(canContinue).toHaveBeenCalled();
    expect(report.skipped).toContain('runtime is not active');
  });
});
