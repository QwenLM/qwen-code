/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  baseOpts,
  createServeApp,
  fakeBridge,
  mockBranchOps,
  mockWt,
  request,
} from '../../__tests__/server-test-fixture.js';
import {
  bindBridgePromptLedger,
  createPromptLedgerSink,
} from '../../prompt-terminal-ledger.js';
import * as promptLedgerModule from '../../prompt-terminal-ledger.js';
import { createWorkspaceSkillsStatusProvider } from '../../workspace-skills-status.js';
import {
  createDeferredSkillsWatcherArmer,
  createLazyWorkspaceSkillsStatusProvider,
} from '../../server/lazy-route.js';

describe('POST /session workingDir / initialCwd, 0-git-spawn, and fresh 0-turn tail skip', () => {
  let tmpRoot: string;
  let workspaceDir: string;
  let subdir: string;
  let outsideDir: string;

  beforeEach(() => {
    tmpRoot = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'serve-initial-wd-')),
    );
    workspaceDir = path.join(tmpRoot, 'workspace');
    subdir = path.join(workspaceDir, 'packages', 'app');
    outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(subdir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
  });

  afterEach(() => {
    mockWt.impl = undefined;
    mockBranchOps.branchExists = undefined;
    mockBranchOps.isDirtyTree = undefined;
    mockBranchOps.getHeadCommit = undefined;
    mockBranchOps.createBranch = undefined;
    mockBranchOps.checkoutRef = undefined;
    mockBranchOps.deleteBranch = undefined;
    vi.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('passes validated subdirectory workingDir/initialCwd via initialCwd, forces thread scope, and avoids post-spawn cd when honored', async () => {
    for (const field of ['workingDir', 'initialCwd'] as const) {
      const changeSessionCwd = vi.fn();
      const bridge = fakeBridge({
        spawnImpl: async (req) => ({
          sessionId: `sess-${field}`,
          workspaceCwd: req.workspaceCwd,
          currentCwd: req.initialCwd?.path,
          attached: false,
          clientId: 'client-1',
        }),
      });
      bridge.changeSessionCwd = changeSessionCwd;
      const app = createServeApp(
        { ...baseOpts, workspace: workspaceDir },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ [field]: subdir });

      expect(res.status).toBe(200);
      expect(res.body.currentCwd).toBe(subdir);
      expect(bridge.calls[0]?.sessionScope).toBe('thread');
      expect(bridge.calls[0]?.initialCwd).toEqual({
        path: subdir,
        allowedRoots: [workspaceDir],
      });
      expect(changeSessionCwd).not.toHaveBeenCalled();
    }
  });

  it('forces thread scope when workingDir explicitly equals workspace root so a relocated single session is not reused', async () => {
    let singleSession: { sessionId: string; currentCwd?: string } | undefined;
    let seq = 0;
    const bridge = fakeBridge({
      spawnImpl: async (req) => {
        if (req.sessionScope === 'single' && singleSession) {
          return {
            sessionId: singleSession.sessionId,
            workspaceCwd: req.workspaceCwd,
            currentCwd: singleSession.currentCwd,
            attached: true,
            clientId: 'client-1',
          };
        }
        const created = {
          sessionId: `sess-${++seq}`,
          workspaceCwd: req.workspaceCwd,
          ...(req.initialCwd && req.initialCwd.path !== req.workspaceCwd
            ? { currentCwd: req.initialCwd.path }
            : {}),
          attached: false,
          clientId: 'client-1',
        };
        if (req.sessionScope === 'single' && !singleSession) {
          singleSession = { sessionId: created.sessionId };
        }
        return created;
      },
    });
    const app = createServeApp(
      { ...baseOpts, workspace: workspaceDir },
      undefined,
      { bridge },
    );

    const first = await request(app)
      .post('/session')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ sessionScope: 'single' });
    expect(first.status).toBe(200);
    // Simulate the single session relocating into a subdirectory.
    singleSession!.currentCwd = subdir;

    const second = await request(app)
      .post('/session')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ sessionScope: 'single', workingDir: workspaceDir });
    expect(second.status).toBe(200);
    expect(second.body.sessionId).not.toBe(first.body.sessionId);
    expect(second.body.attached).toBe(false);
    expect(second.body.currentCwd).toBeUndefined();
    expect(bridge.calls[1]?.sessionScope).toBe('thread');
    expect(bridge.calls[1]?.initialCwd).toEqual({
      path: workspaceDir,
      allowedRoots: [workspaceDir],
    });
  });

  it('falls back to changeSessionCwd for older ACP children and rolls back on failure', async () => {
    const changeSessionCwd = vi.fn().mockResolvedValue({ newCwd: subdir });
    const bridge = fakeBridge({
      spawnImpl: async (req) => ({
        sessionId: 'legacy-child',
        workspaceCwd: req.workspaceCwd,
        attached: false,
        clientId: 'client-1',
      }),
    });
    bridge.changeSessionCwd = changeSessionCwd;
    const app = createServeApp(
      { ...baseOpts, workspace: workspaceDir },
      undefined,
      { bridge },
    );

    const ok = await request(app)
      .post('/session')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ workingDir: subdir });

    expect(ok.status).toBe(200);
    expect(ok.body.currentCwd).toBe(subdir);
    expect(changeSessionCwd).toHaveBeenCalledWith('legacy-child', {
      path: subdir,
      allowedRoots: [workspaceDir],
    });

    const failingCd = vi.fn().mockRejectedValue(new Error('cd boom'));
    const killSession = vi.fn().mockResolvedValue(true);
    const bridge2 = fakeBridge({
      spawnImpl: async (req) => ({
        sessionId: 'legacy-fail',
        workspaceCwd: req.workspaceCwd,
        attached: false,
        clientId: 'client-1',
      }),
    });
    bridge2.changeSessionCwd = failingCd;
    bridge2.killSession = killSession;
    const app2 = createServeApp(
      { ...baseOpts, workspace: workspaceDir },
      undefined,
      { bridge: bridge2 },
    );

    const failed = await request(app2)
      .post('/session')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ workingDir: subdir });

    expect(failed.status).toBe(500);
    expect(failed.body.code).toBe('working_dir_relocate_failed');
    expect(killSession).toHaveBeenCalled();
  });

  it('maps JSON-RPC -32601 from fallback changeSessionCwd to HTTP 501 and rolls back', async () => {
    const methodNotFoundCd = vi.fn().mockRejectedValue({
      code: -32601,
      message: 'Method not found',
      data: { method: 'qwen/control/session/cd' },
    });
    const killSession = vi.fn().mockResolvedValue(true);
    const bridge = fakeBridge({
      spawnImpl: async (req) => ({
        sessionId: 'no-cd-child',
        workspaceCwd: req.workspaceCwd,
        attached: false,
        clientId: 'client-1',
      }),
    });
    bridge.changeSessionCwd = methodNotFoundCd;
    bridge.killSession = killSession;
    const app = createServeApp(
      { ...baseOpts, workspace: workspaceDir },
      undefined,
      { bridge },
    );

    const res = await request(app)
      .post('/session')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ workingDir: subdir });

    expect(res.status).toBe(501);
    expect(res.body).toMatchObject({
      code: 'not_implemented',
      errorKind: 'not_implemented',
      method: 'qwen/control/session/cd',
    });
    expect(killSession).toHaveBeenCalled();
  });

  it('preserves a newly created branch and clears inFlightBranchWorkspaces when relocation fails on a surviving attached session', async () => {
    const createBranch = vi.fn().mockResolvedValue(undefined);
    const checkoutRef = vi.fn().mockResolvedValue(undefined);
    const deleteBranch = vi.fn().mockResolvedValue(undefined);
    mockWt.impl = () => ({
      isGitRepository: async () => true,
      getCurrentBranch: async () => 'main',
    });
    mockBranchOps.branchExists = vi.fn().mockResolvedValue(false);
    mockBranchOps.isDirtyTree = vi.fn().mockResolvedValue(false);
    mockBranchOps.getHeadCommit = vi.fn().mockResolvedValue('a'.repeat(40));
    mockBranchOps.createBranch = createBranch;
    mockBranchOps.checkoutRef = checkoutRef;
    mockBranchOps.deleteBranch = deleteBranch;

    let survivingAlive = true;
    const bridge = fakeBridge({
      spawnImpl: async (req) => ({
        sessionId: survivingAlive ? 'branch-surviving' : 'branch-next',
        workspaceCwd: req.workspaceCwd,
        currentCwd: survivingAlive ? undefined : req.initialCwd?.path,
        attached: false,
        clientId: 'client-1',
      }),
    });
    bridge.changeSessionCwd = vi.fn().mockRejectedValue(new Error('cd boom'));
    bridge.killSession = vi.fn().mockResolvedValue(false);
    bridge.getSessionSummary = vi.fn((sid: string) => {
      if (sid === 'branch-surviving' && !survivingAlive) {
        throw new Error('session gone');
      }
      return {
        sessionId: sid,
        workspaceCwd: workspaceDir,
        attachedClients: 1,
      };
    }) as unknown as typeof bridge.getSessionSummary;

    const app = createServeApp(
      { ...baseOpts, workspace: workspaceDir },
      undefined,
      { bridge },
    );

    const failed = await request(app)
      .post('/session')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ branch: { name: 'feat/relocate' }, workingDir: subdir });

    expect(failed.status).toBe(500);
    expect(failed.body.code).toBe('working_dir_relocate_failed');
    expect(createBranch).toHaveBeenCalledTimes(1);
    expect(checkoutRef).not.toHaveBeenCalled();
    expect(deleteBranch).not.toHaveBeenCalled();

    // While the surviving session is still active, a second branch request sees the active conflict.
    const conflict = await request(app)
      .post('/session')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ branch: { name: 'feat/second' } });
    expect(conflict.status).toBe(409);

    // Once the surviving session ends, inFlightBranchWorkspaces is already clear and a new branch succeeds.
    survivingAlive = false;
    const recovered = await request(app)
      .post('/session')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ branch: { name: 'feat/second' } });
    expect(recovered.status).toBe(200);
    expect(recovered.body.sessionId).toBe('branch-next');
  });

  it('rejects containment escapes, symlink escapes, missing dirs, worktree conflict, mismatches, and malformed inputs before spawn', async () => {
    const escapeLink = path.join(workspaceDir, 'escape-link');
    fs.symlinkSync(outsideDir, escapeLink);
    const regularFile = path.join(workspaceDir, 'file.txt');
    fs.writeFileSync(regularFile, 'hi');

    const bridge = fakeBridge();
    const app = createServeApp(
      { ...baseOpts, workspace: workspaceDir },
      undefined,
      { bridge },
    );

    const cases: Array<{
      body: Record<string, unknown>;
      status: number;
      code: string;
    }> = [
      {
        body: { workingDir: outsideDir },
        status: 403,
        code: 'containment_violation',
      },
      {
        body: { workingDir: escapeLink },
        status: 403,
        code: 'containment_violation',
      },
      {
        body: { workingDir: path.join(workspaceDir, 'missing') },
        status: 400,
        code: 'directory_not_found',
      },
      {
        body: { workingDir: regularFile },
        status: 400,
        code: 'directory_not_found',
      },
      {
        body: { workingDir: subdir, worktree: {} },
        status: 400,
        code: 'working_dir_and_worktree_conflict',
      },
      {
        body: { workingDir: subdir, initialCwd: workspaceDir },
        status: 400,
        code: 'invalid_working_dir',
      },
      {
        body: { workingDir: 'relative/path' },
        status: 400,
        code: 'invalid_working_dir',
      },
      {
        body: { workingDir: `${subdir}\0bad` },
        status: 400,
        code: 'invalid_working_dir',
      },
      { body: { workingDir: '' }, status: 400, code: 'invalid_working_dir' },
    ];

    for (const tc of cases) {
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send(tc.body);
      expect(res.status).toBe(tc.status);
      expect(res.body.code).toBe(tc.code);
    }
    expect(bridge.calls).toHaveLength(0);
  });

  it('maps ACP child initialCwd rejection kinds when worktree is absent', async () => {
    const kinds: Array<{ kind: string; status: number }> = [
      { kind: 'directory_not_found', status: 400 },
      { kind: 'directory_not_trusted', status: 403 },
      { kind: 'restrictive_sandbox', status: 403 },
      { kind: 'containment_violation', status: 403 },
    ];
    for (const { kind, status } of kinds) {
      const bridge = fakeBridge({
        spawnImpl: async () => {
          throw Object.assign(new Error(`rejected: ${kind}`), {
            data: { errorKind: kind, path: subdir },
          });
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: workspaceDir },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ workingDir: subdir });
      expect(res.status).toBe(status);
      expect(res.body.code).toBe(kind);
    }
  });

  it('avoids git subprocess probes on plain POST /session for non-git and standard git workspaces, falling back on reftable', async () => {
    const getHeadCommitSpy = vi.fn().mockResolvedValue('fallback-sha');
    mockBranchOps.getHeadCommit = getHeadCommitSpy;

    // Non-git real directory -> baseCommit: null, 0 git calls.
    const bridgeNonGit = fakeBridge();
    const appNonGit = createServeApp(
      { ...baseOpts, workspace: workspaceDir },
      undefined,
      { bridge: bridgeNonGit },
    );
    const nonGitRes = await request(appNonGit)
      .post('/session')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({});
    expect(nonGitRes.status).toBe(200);
    expect(bridgeNonGit.calls[0]?.baseCommit).toBeNull();
    expect(getHeadCommitSpy).not.toHaveBeenCalled();

    // Standard .git directory -> resolved SHA, 0 git calls.
    const sha = 'b'.repeat(40);
    fs.mkdirSync(path.join(workspaceDir, '.git', 'refs', 'heads'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(workspaceDir, '.git', 'HEAD'),
      'ref: refs/heads/main\n',
    );
    fs.writeFileSync(
      path.join(workspaceDir, '.git', 'refs', 'heads', 'main'),
      `${sha}\n`,
    );
    const bridgeGit = fakeBridge();
    const appGit = createServeApp(
      { ...baseOpts, workspace: workspaceDir },
      undefined,
      { bridge: bridgeGit },
    );
    const gitRes = await request(appGit)
      .post('/session')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({});
    expect(gitRes.status).toBe(200);
    expect(bridgeGit.calls[0]?.baseCommit).toBe(sha);
    expect(getHeadCommitSpy).not.toHaveBeenCalled();

    // Reftable repo -> falls back to getHeadCommit.
    fs.mkdirSync(path.join(workspaceDir, '.git', 'reftable'), {
      recursive: true,
    });
    const bridgeReftable = fakeBridge();
    const appReftable = createServeApp(
      { ...baseOpts, workspace: workspaceDir },
      undefined,
      { bridge: bridgeReftable },
    );
    const reftableRes = await request(appReftable)
      .post('/session')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({});
    expect(reftableRes.status).toBe(200);
    expect(bridgeReftable.calls[0]?.baseCommit).toBe('fallback-sha');
    expect(getHeadCommitSpy).toHaveBeenCalledTimes(1);
  });

  it('skips prefetchBridgeTranscriptTailUuid on fresh 0-turn Turn 1 and reads normally on Turn 2', async () => {
    let fresh = true;
    const bridge = fakeBridge();
    bridge.isFreshZeroTurnSession = () => fresh;
    const sink = createPromptLedgerSink(workspaceDir, tmpRoot);
    bindBridgePromptLedger(bridge, sink);
    const prefetchSpy = vi.spyOn(
      promptLedgerModule,
      'prefetchBridgeTranscriptTailUuid',
    );
    const app = createServeApp(
      { ...baseOpts, workspace: workspaceDir },
      undefined,
      { bridge },
    );

    const created = await request(app)
      .post('/session')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({});
    const sessionId = created.body.sessionId as string;

    const turn1 = await request(app)
      .post(`/session/${sessionId}/prompt`)
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ prompt: [{ type: 'text', text: 'hello' }] });
    expect(turn1.status).toBe(202);
    expect(prefetchSpy).not.toHaveBeenCalled();

    fresh = false;
    const turn2 = await request(app)
      .post(`/session/${sessionId}/prompt`)
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ prompt: [{ type: 'text', text: 'second' }] });
    expect(turn2.status).toBe(202);
    expect(prefetchSpy).toHaveBeenCalledTimes(1);
  });

  it('defers WorkspaceSkillsStatusProvider watchers until armWatchers() and cancels cleanly', async () => {
    const direct = createWorkspaceSkillsStatusProvider({
      workspaceTrusted: true,
      autoDiscover: true,
      deferWatchers: true,
    });
    const lazy = createLazyWorkspaceSkillsStatusProvider({
      workspaceTrusted: true,
      autoDiscover: true,
      deferWatchers: true,
    });
    const armed = vi.fn();
    const armer = createDeferredSkillsWatcherArmer(
      [{ armWatchers: armed }],
      true,
    );
    armer.armOnce();
    armer.cancel();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(armed).not.toHaveBeenCalled();

    const armer2 = createDeferredSkillsWatcherArmer(
      [{ armWatchers: armed }],
      true,
    );
    armer2.armOnce();
    armer2.armOnce();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(armed).toHaveBeenCalledTimes(1);

    await direct.dispose?.();
    await lazy.dispose?.();
  });
});
