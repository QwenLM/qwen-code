/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeDaemonLog,
  deferred,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  mockWt,
  baseOpts,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';
import { readFileSync, promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  appendPromptLedgerRecord,
  readPromptLedgerRecordsAsync,
} from '@qwen-code/acp-bridge/promptLedger';
import { type AcpSessionBridge } from './acp-session-bridge.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
} from './workspace-registry.js';

describe('createServeApp', () => {
  describe('POST /session/:id/load and /resume', () => {
    it('restores worktree isolation on load when sidecar exists', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      // Identity realpath so the containment check passes in the test env.
      mockWt.realpath = (p) => p;
      mockWt.readMarker = () =>
        Promise.resolve({ state: 'valid', sessionId: 'wt-session' });
      mockWt.readSidecar = () =>
        Promise.resolve({
          slug: 'my-task',
          worktreePath: `${WS_BOUND}/.qwen/worktrees/my-task`,
          worktreeBranch: 'worktree-my-task',
          originalCwd: WS_BOUND,
          workspaceCwd: WS_BOUND,
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
        });

      try {
        const res = await request(app)
          .post('/session/wt-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(200);
        expect(res.body.currentCwd).toBe(`${WS_BOUND}/.qwen/worktrees/my-task`);
        expect(res.body.worktree).toEqual({
          slug: 'my-task',
          path: `${WS_BOUND}/.qwen/worktrees/my-task`,
          branch: 'worktree-my-task',
          baseCommit: 'abc123',
          baseBranch: 'main',
        });
        expect(res.body.worktreeState).toBe('persisted-v1');
        expect(bridge.changeSessionCwdCalls).toHaveLength(1);
        expect(bridge.changeSessionCwdCalls[0].path).toBe(
          `${WS_BOUND}/.qwen/worktrees/my-task`,
        );
        expect(bridge.setSessionWorktreeCalls).toHaveLength(1);
      } finally {
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.readMarkerLenient = undefined;
        mockWt.realpath = undefined;
      }
    });

    it('restores the worktree base commit from worktreeBase, not originalHeadCommit', async () => {
      // worktreeBase is the commit the worktree itself was created at;
      // originalHeadCommit is the source checkout's HEAD, which differs when
      // the worktree was created from a sibling managed worktree. The start
      // commit must prefer worktreeBase.
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.realpath = (p) => p;
      mockWt.readMarker = () =>
        Promise.resolve({ state: 'valid', sessionId: 'wt-session' });
      mockWt.readSidecar = () =>
        Promise.resolve({
          slug: 'my-task',
          worktreePath: `${WS_BOUND}/.qwen/worktrees/my-task`,
          worktreeBranch: 'worktree-my-task',
          originalCwd: WS_BOUND,
          workspaceCwd: WS_BOUND,
          originalBranch: 'main',
          originalHeadCommit: 'sourcehead',
          worktreeBase: 'worktreebase',
        });

      try {
        const res = await request(app)
          .post('/session/wt-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(200);
        expect(res.body.worktree).toMatchObject({
          baseCommit: 'worktreebase',
          baseBranch: 'main',
        });
      } finally {
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.readMarkerLenient = undefined;
        mockWt.realpath = undefined;
      }
    });

    it('restores the worktree base commit from originalHeadCommit for a legacy sidecar', async () => {
      // A released daemon's sidecar has originalHeadCommit (required) and no
      // worktreeBase (optional). The sibling above sets both, so dropping the
      // `|| sidecar.originalHeadCommit` fallback would leave it green. This
      // sidecar omits worktreeBase, so the restore must fall back to
      // originalHeadCommit or a pre-upgrade session reverts to the mutable
      // <baseBranch>..HEAD window.
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.realpath = (p) => p;
      mockWt.readMarker = () =>
        Promise.resolve({ state: 'valid', sessionId: 'wt-session' });
      mockWt.readSidecar = () =>
        Promise.resolve({
          slug: 'my-task',
          worktreePath: `${WS_BOUND}/.qwen/worktrees/my-task`,
          worktreeBranch: 'worktree-my-task',
          originalCwd: WS_BOUND,
          workspaceCwd: WS_BOUND,
          originalBranch: 'main',
          originalHeadCommit: 'legacyhead',
        });

      try {
        const res = await request(app)
          .post('/session/wt-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(200);
        expect(res.body.worktree).toMatchObject({
          baseCommit: 'legacyhead',
          baseBranch: 'main',
        });
      } finally {
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.readMarkerLenient = undefined;
        mockWt.realpath = undefined;
      }
    });

    it('restores worktree isolation for a case-normalized session id', async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440150';
      const storageSessionId = sessionId.toUpperCase();
      const findSessionId = vi
        .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
        .mockResolvedValue(storageSessionId);
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.realpath = (p) => p;
      mockWt.readSidecar = () =>
        Promise.resolve({
          slug: 'case-task',
          worktreePath: `${WS_BOUND}/.qwen/worktrees/case-task`,
          worktreeBranch: 'worktree-case-task',
          originalCwd: WS_BOUND,
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
        });
      mockWt.readMarker = () =>
        Promise.resolve({ state: 'valid', sessionId: storageSessionId });

      try {
        const res = await request(app)
          .post(`/session/${sessionId}/load`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(200);
        expect(res.body.worktree).toEqual({
          slug: 'case-task',
          path: `${WS_BOUND}/.qwen/worktrees/case-task`,
          branch: 'worktree-case-task',
          baseCommit: 'abc123',
          baseBranch: 'main',
        });
        expect(bridge.changeSessionCwdCalls).toHaveLength(1);
      } finally {
        findSessionId.mockRestore();
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.readMarkerLenient = undefined;
        mockWt.realpath = undefined;
      }
    });

    it('refuses legacy worktree restore when its marker has another owner', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.realpath = (p) => p;
      mockWt.readSidecar = () =>
        Promise.resolve({
          slug: 'owned-task',
          worktreePath: `${WS_BOUND}/.qwen/worktrees/owned-task`,
          worktreeBranch: 'worktree-owned-task',
          originalCwd: WS_BOUND,
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
        });
      mockWt.readMarker = () =>
        Promise.resolve({ state: 'valid', sessionId: 'another-session' });

      try {
        const res = await request(app)
          .post('/session/wt-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(500);
        expect(res.body.worktree).toBeUndefined();
        expect(bridge.changeSessionCwdCalls).toHaveLength(0);
        expect(bridge.setSessionWorktreeCalls).toHaveLength(0);
      } finally {
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.readMarkerLenient = undefined;
        mockWt.realpath = undefined;
      }
    });

    it('restores a legacy tool worktree from a monorepo subdirectory workspace', async () => {
      const bridge = fakeBridge();
      const repoRoot = path.resolve(path.sep, 'work');
      const worktreePath = path.join(repoRoot, '.qwen', 'worktrees', 'my-task');
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        getRepoTopLevel: () => Promise.resolve(repoRoot),
      });
      mockWt.realpath = (p) => p;
      mockWt.readMarker = () =>
        Promise.resolve({ state: 'valid', sessionId: 'wt-session' });
      mockWt.readSidecar = () =>
        Promise.resolve({
          slug: 'my-task',
          worktreePath,
          worktreeBranch: 'worktree-my-task',
          originalCwd: repoRoot,
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
        });

      try {
        const res = await request(app)
          .post('/session/wt-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(200);
        expect(res.body.worktree).toMatchObject({
          path: worktreePath,
          baseCommit: 'abc123',
        });
        expect(res.body.worktreeState).toBeUndefined();
        expect(bridge.changeSessionCwdCalls[0]?.allowedRoots).toEqual([
          path.join(WS_BOUND, '.qwen', 'worktrees'),
          path.join(repoRoot, '.qwen', 'worktrees'),
        ]);
      } finally {
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.realpath = undefined;
        mockWt.impl = undefined;
      }
    });

    it('keeps an active legacy tool worktree load compatible', async () => {
      const worktreePath = `${WS_BOUND}/.qwen/worktrees/my-task`;
      const bridge = fakeBridge({
        loadImpl: async (req) => ({
          sessionId: req.sessionId,
          workspaceCwd: req.workspaceCwd,
          currentCwd: WS_BOUND,
          attached: true,
          clientId: 'attached-client',
          state: {},
          hasActivePrompt: true,
        }),
      });
      const readCreationMetadata = vi
        .spyOn(SessionService.prototype, 'readCreationMetadata')
        .mockResolvedValue({ sourceType: 'channel', sourceId: 'telegram' });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.realpath = (p) => p;
      mockWt.readMarker = () =>
        Promise.resolve({ state: 'valid', sessionId: 'wt-session' });
      mockWt.readSidecar = () =>
        Promise.resolve({
          slug: 'my-task',
          worktreePath,
          worktreeBranch: 'worktree-my-task',
          originalCwd: WS_BOUND,
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
        });

      try {
        const res = await request(app)
          .post('/session/wt-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(200);
        expect(res.body.worktreeState).toBeUndefined();
        expect(bridge.loadCalls[0]).not.toHaveProperty(
          'suppressWorktreeContextRestore',
        );
        expect(res.body.currentCwd).toBe(WS_BOUND);
        expect(bridge.changeSessionCwdCalls).toHaveLength(0);
        expect(bridge.detachCalls).toHaveLength(0);
        expect(bridge.setSessionWorktreeCalls).toHaveLength(1);
      } finally {
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.realpath = undefined;
        readCreationMetadata.mockRestore();
      }
    });

    it('keeps a Channel restore compatible when generic cleanup removes a stale legacy sidecar', async () => {
      const bridge = fakeBridge();
      const readCreationMetadata = vi
        .spyOn(SessionService.prototype, 'readCreationMetadata')
        .mockResolvedValue({ sourceType: 'channel', sourceId: 'telegram' });
      const sidecar = {
        slug: 'stale-task',
        worktreePath: `${WS_BOUND}/.qwen/worktrees/stale-task`,
        worktreeBranch: 'worktree-stale-task',
        originalCwd: WS_BOUND,
        originalBranch: 'main',
        originalHeadCommit: 'abc123',
      };
      let sidecarReads = 0;
      mockWt.readSidecarStrict = () =>
        Promise.resolve(
          sidecarReads++ === 0
            ? { state: 'valid', session: sidecar }
            : { state: 'missing' },
        );
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      try {
        const res = await request(app)
          .post('/session/stale-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(200);
        expect(res.body.worktree).toBeUndefined();
        expect(res.body.worktreeState).toBeUndefined();
        expect(bridge.loadCalls[0]).not.toHaveProperty(
          'suppressWorktreeContextRestore',
        );
        expect(sidecarReads).toBe(2);
      } finally {
        mockWt.readSidecarStrict = undefined;
        readCreationMetadata.mockRestore();
      }
    });

    it('fails closed for an unlocated active restored prompt instead of attesting isolation', async () => {
      const worktreePath = `${WS_BOUND}/.qwen/worktrees/my-task`;
      const bridge = fakeBridge({
        loadImpl: async (req) => ({
          sessionId: req.sessionId,
          workspaceCwd: req.workspaceCwd,
          attached: false,
          clientId: 'restored-client',
          state: {},
          hasActivePrompt: true,
        }),
      });
      const readCreationMetadata = vi
        .spyOn(SessionService.prototype, 'readCreationMetadata')
        .mockResolvedValue({ sourceType: 'channel', sourceId: 'telegram' });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.realpath = (p) => p;
      mockWt.readMarker = () =>
        Promise.resolve({ state: 'valid', sessionId: 'wt-session' });
      mockWt.readSidecar = () =>
        Promise.resolve({
          slug: 'my-task',
          worktreePath,
          worktreeBranch: 'worktree-my-task',
          originalCwd: WS_BOUND,
          workspaceCwd: WS_BOUND,
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
        });

      try {
        const res = await request(app)
          .post('/session/wt-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        // An active restored prompt whose cwd the bridge never reported is
        // unlocated: the restore must fail closed rather than assigning the
        // worktree without relocation or attestation.
        expect(res.status).toBe(500);
        expect(res.body.error).toBe('Active session is outside its worktree');
        expect(bridge.changeSessionCwdCalls).toHaveLength(0);
        expect(bridge.setSessionWorktreeCalls).toHaveLength(0);
        expect(bridge.killCalls).toEqual([
          {
            sessionId: 'wt-session',
            opts: { requireZeroAttaches: true },
          },
        ]);
      } finally {
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.realpath = undefined;
        readCreationMetadata.mockRestore();
      }
    });

    it('keeps a fired non-Channel restore prompt compatible on an older bridge', async () => {
      const worktreePath = `${WS_BOUND}/.qwen/worktrees/my-task`;
      const bridge = fakeBridge({
        loadImpl: async (req) => ({
          sessionId: req.sessionId,
          workspaceCwd: req.workspaceCwd,
          attached: false,
          clientId: 'restored-client',
          state: {},
          hasActivePrompt: true,
        }),
      });
      delete (bridge as Partial<AcpSessionBridge>)
        .fireDeferredRestoreAskUserQuestionPrompt;
      // Without deferred admission the route keeps its older behavior. With
      // `restoreAskUserQuestion` enabled the bridge then FIRES the re-hung
      // question during the cold restore, and that response reports an
      // active prompt while carrying no `currentCwd` at all.
      const readCreationMetadata = vi
        .spyOn(SessionService.prototype, 'readCreationMetadata')
        .mockResolvedValue({});
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.realpath = (p) => p;
      mockWt.readMarker = () =>
        Promise.resolve({ state: 'valid', sessionId: 'wt-session' });
      mockWt.readSidecar = () =>
        Promise.resolve({
          slug: 'my-task',
          worktreePath,
          worktreeBranch: 'worktree-my-task',
          originalCwd: WS_BOUND,
          workspaceCwd: WS_BOUND,
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
        });

      try {
        const res = await request(app)
          .post('/session/wt-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        // The session is inside its checkout — a non-suppressed restore lets
        // the child restore its own worktree context — and relocating it is
        // impossible while its prompt is live. It keeps the worktree metadata
        // without the attestation the route cannot earn, and survives.
        expect(res.status).toBe(200);
        expect(res.body.worktree).toEqual({
          slug: 'my-task',
          path: worktreePath,
          branch: 'worktree-my-task',
          baseCommit: 'abc123',
          baseBranch: 'main',
        });
        expect(res.body.worktreeState).toBeUndefined();
        expect(bridge.loadCalls[0]).not.toHaveProperty(
          'suppressWorktreeContextRestore',
        );
        expect(bridge.changeSessionCwdCalls).toHaveLength(0);
        expect(bridge.setSessionWorktreeCalls).toHaveLength(1);
        expect(bridge.killCalls).toHaveLength(0);
      } finally {
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.realpath = undefined;
        readCreationMetadata.mockRestore();
      }
    });

    it('attests an active route-owned session already inside its worktree', async () => {
      const worktreePath = path.join(WS_BOUND, '.qwen', 'worktrees', 'my-task');
      const bridge = fakeBridge({
        loadImpl: async (req) => ({
          sessionId: req.sessionId,
          workspaceCwd: req.workspaceCwd,
          currentCwd: worktreePath,
          attached: true,
          clientId: 'attached-client',
          state: {},
          hasActivePrompt: true,
        }),
      });
      const readCreationMetadata = vi
        .spyOn(SessionService.prototype, 'readCreationMetadata')
        .mockResolvedValue({ sourceType: 'channel', sourceId: 'telegram' });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.realpath = (candidate) => candidate;
      mockWt.readMarker = () =>
        Promise.resolve({ state: 'valid', sessionId: 'wt-session' });
      mockWt.readSidecar = () =>
        Promise.resolve({
          slug: 'my-task',
          worktreePath,
          worktreeBranch: 'worktree-my-task',
          originalCwd: WS_BOUND,
          workspaceCwd: WS_BOUND,
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
        });

      try {
        const res = await request(app)
          .post('/session/wt-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(200);
        expect(res.body.worktree).toEqual({
          slug: 'my-task',
          path: worktreePath,
          branch: 'worktree-my-task',
          baseCommit: 'abc123',
          baseBranch: 'main',
        });
        expect(res.body.worktreeState).toBe('persisted-v1');
        expect(bridge.changeSessionCwdCalls).toHaveLength(0);
        expect(bridge.setSessionWorktreeCalls).toHaveLength(1);
      } finally {
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.realpath = undefined;
        readCreationMetadata.mockRestore();
      }
    });

    it('fails closed when an active route-owned session is outside its worktree', async () => {
      const worktreePath = `${WS_BOUND}/.qwen/worktrees/my-task`;
      const bridge = fakeBridge({
        loadImpl: async (req) => ({
          sessionId: req.sessionId,
          workspaceCwd: req.workspaceCwd,
          currentCwd: WS_BOUND,
          attached: true,
          clientId: 'attached-client',
          state: {},
          hasActivePrompt: true,
        }),
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const readCreationMetadata = vi
        .spyOn(SessionService.prototype, 'readCreationMetadata')
        .mockResolvedValue({ sourceType: 'channel', sourceId: 'telegram' });
      mockWt.realpath = (p) => p;
      mockWt.readMarker = () =>
        Promise.resolve({ state: 'valid', sessionId: 'wt-session' });
      mockWt.readSidecar = () =>
        Promise.resolve({
          slug: 'my-task',
          worktreePath,
          worktreeBranch: 'worktree-my-task',
          originalCwd: WS_BOUND,
          workspaceCwd: WS_BOUND,
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
        });

      try {
        const res = await request(app)
          .post('/session/wt-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(500);
        expect(res.body.error).toBe('Active session is outside its worktree');
        expect(bridge.changeSessionCwdCalls).toHaveLength(0);
        expect(bridge.setSessionWorktreeCalls).toHaveLength(0);
        expect(bridge.detachCalls).toEqual([
          { sessionId: 'wt-session', clientId: 'attached-client' },
        ]);
        expect(bridge.discardDeferredRestoreAskUserQuestionPromptCalls).toEqual(
          [
            {
              sessionId: 'wt-session',
              clientId: 'attached-client',
            },
          ],
        );
      } finally {
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.realpath = undefined;
        readCreationMetadata.mockRestore();
      }
    });

    it('fails closed when a detached active route-owned session reports another cwd', async () => {
      const worktreePath = `${WS_BOUND}/.qwen/worktrees/my-task`;
      const bridge = fakeBridge({
        loadImpl: async (req) => ({
          sessionId: req.sessionId,
          workspaceCwd: req.workspaceCwd,
          currentCwd: WS_BOUND,
          attached: false,
          clientId: 'restored-client',
          state: {},
          hasActivePrompt: true,
        }),
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const readCreationMetadata = vi
        .spyOn(SessionService.prototype, 'readCreationMetadata')
        .mockResolvedValue({ sourceType: 'channel', sourceId: 'telegram' });
      mockWt.realpath = (candidate) => candidate;
      mockWt.readMarker = () =>
        Promise.resolve({ state: 'valid', sessionId: 'wt-session' });
      mockWt.readSidecar = () =>
        Promise.resolve({
          slug: 'my-task',
          worktreePath,
          worktreeBranch: 'worktree-my-task',
          originalCwd: WS_BOUND,
          workspaceCwd: WS_BOUND,
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
        });

      try {
        const res = await request(app)
          .post('/session/wt-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(500);
        expect(res.body.error).toBe('Active session is outside its worktree');
        expect(bridge.changeSessionCwdCalls).toHaveLength(0);
        expect(bridge.setSessionWorktreeCalls).toHaveLength(0);
        expect(bridge.killCalls).toEqual([
          {
            sessionId: 'wt-session',
            opts: { requireZeroAttaches: true },
          },
        ]);
      } finally {
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.realpath = undefined;
        readCreationMetadata.mockRestore();
      }
    });

    it.each([true, false])(
      'relocates a cold restore before its question (Channel=%s)',
      async (channel) => {
        const worktreePath = `${WS_BOUND}/.qwen/worktrees/my-task`;
        let relocated = false;
        const bridge = fakeBridge({
          loadImpl: async (req) => ({
            sessionId: req.sessionId,
            workspaceCwd: req.workspaceCwd,
            attached: false,
            clientId: 'client-load',
            state: {},
            hasActivePrompt: false,
          }),
          changeSessionCwdImpl: async (sessionId, req) => {
            relocated = true;
            return {
              sessionId,
              previousCwd: WS_BOUND,
              newCwd: req.path,
              warnings: [],
            };
          },
          fireDeferredRestoreAskUserQuestionPromptImpl: () => {
            expect(relocated).toBe(true);
            return true;
          },
        });
        const readCreationMetadata = vi
          .spyOn(SessionService.prototype, 'readCreationMetadata')
          .mockResolvedValue(
            channel ? { sourceType: 'channel', sourceId: 'telegram' } : {},
          );
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );
        mockWt.realpath = (p) => p;
        mockWt.readMarker = () =>
          Promise.resolve({ state: 'valid', sessionId: 'wt-session' });
        mockWt.readSidecar = () =>
          Promise.resolve({
            slug: 'my-task',
            worktreePath,
            worktreeBranch: 'worktree-my-task',
            originalCwd: WS_BOUND,
            workspaceCwd: WS_BOUND,
            originalBranch: 'main',
            originalHeadCommit: 'abc123',
          });

        try {
          const res = await request(app)
            .post('/session/wt-session/load')
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({ cwd: WS_BOUND });

          expect(res.status).toBe(200);
          expect(res.body.hasActivePrompt).toBe(true);
          expect(bridge.changeSessionCwdCalls).toHaveLength(1);
          expect(bridge.fireDeferredRestoreAskUserQuestionPromptCalls).toEqual([
            { sessionId: 'wt-session', clientId: 'client-load' },
          ]);
          expect(bridge.killCalls).toHaveLength(0);
          expect(bridge.loadCalls[0]).toMatchObject({
            deferRestoreAskUserQuestionPrompt: true,
            deferAutomaticWorkUntilCwdRestore: true,
          });
          // Non-Channel restores keep the child's worktree restore (marker
          // heal + resumed notice); only Channel restores suppress it.
          expect(bridge.loadCalls[0].suppressWorktreeContextRestore).toBe(
            channel ? true : undefined,
          );
        } finally {
          mockWt.readSidecar = undefined;
          mockWt.readMarker = undefined;
          mockWt.realpath = undefined;
          readCreationMetadata.mockRestore();
        }
      },
    );

    it('serializes concurrent Channel worktree restores through integrity admission', async () => {
      const worktreePath = `${WS_BOUND}/.qwen/worktrees/my-task`;
      const relocationStarted = deferred<void>();
      const releaseRelocation = deferred<void>();
      const queuedRestoreReachedGate = deferred<void>();
      let loadCount = 0;
      let sidecarReadCount = 0;
      let relocated = false;
      let integrityAdmitted = false;
      const bridge = fakeBridge({
        loadImpl: async (req) => {
          loadCount++;
          if (loadCount === 2) {
            expect(integrityAdmitted).toBe(true);
          }
          return {
            sessionId: req.sessionId,
            workspaceCwd: req.workspaceCwd,
            ...(loadCount === 2 ? { currentCwd: worktreePath } : {}),
            attached: loadCount === 2,
            clientId: `client-load-${loadCount}`,
            state: {},
            hasActivePrompt: loadCount === 2,
          };
        },
        changeSessionCwdImpl: async (sessionId, req) => {
          relocationStarted.resolve(undefined);
          await releaseRelocation.promise;
          relocated = true;
          return {
            sessionId,
            previousCwd: WS_BOUND,
            newCwd: req.path,
            warnings: [],
          };
        },
        fireDeferredRestoreAskUserQuestionPromptImpl: (
          _sessionId,
          clientId,
        ) => {
          if (clientId === 'client-load-1') {
            expect(relocated).toBe(true);
            integrityAdmitted = true;
            return true;
          }
          return false;
        },
      });
      const readCreationMetadata = vi
        .spyOn(SessionService.prototype, 'readCreationMetadata')
        .mockResolvedValue({ sourceType: 'channel', sourceId: 'telegram' });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.realpath = (p) => p;
      mockWt.readMarker = () =>
        Promise.resolve({ state: 'valid', sessionId: 'wt-session' });
      mockWt.readSidecar = async () => {
        sidecarReadCount++;
        if (sidecarReadCount === 3) {
          queuedRestoreReachedGate.resolve(undefined);
        }
        return {
          slug: 'my-task',
          worktreePath,
          worktreeBranch: 'worktree-my-task',
          originalCwd: WS_BOUND,
          workspaceCwd: WS_BOUND,
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
        };
      };

      try {
        const first = request(app)
          .post('/session/wt-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND })
          .then((response) => response);
        await relocationStarted.promise;
        const second = request(app)
          .post('/session/wt-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND })
          .then((response) => response);
        await queuedRestoreReachedGate.promise;
        expect(bridge.loadCalls).toHaveLength(1);

        releaseRelocation.resolve(undefined);
        const [firstResponse, secondResponse] = await Promise.all([
          first,
          second,
        ]);

        expect(firstResponse.status).toBe(200);
        expect(secondResponse.status).toBe(200);
        expect(bridge.loadCalls).toHaveLength(2);
        expect(bridge.changeSessionCwdCalls).toHaveLength(1);
        expect(bridge.fireDeferredRestoreAskUserQuestionPromptCalls).toEqual([
          { sessionId: 'wt-session', clientId: 'client-load-1' },
          { sessionId: 'wt-session', clientId: 'client-load-2' },
        ]);
      } finally {
        releaseRelocation.resolve(undefined);
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.realpath = undefined;
        readCreationMetadata.mockRestore();
      }
    });

    it('releases a queued Channel worktree restore after integrity rejection', async () => {
      const worktreePath = `${WS_BOUND}/.qwen/worktrees/my-task`;
      const markerReadStarted = deferred<void>();
      const releaseMarkerRead = deferred<void>();
      const queuedRestoreReachedGate = deferred<void>();
      let loadCount = 0;
      let markerReadCount = 0;
      let sidecarReadCount = 0;
      const bridge = fakeBridge({
        loadImpl: async (req) => {
          loadCount++;
          return {
            sessionId: req.sessionId,
            workspaceCwd: req.workspaceCwd,
            attached: false,
            clientId: `client-load-${loadCount}`,
            state: {},
            hasActivePrompt: false,
          };
        },
        changeSessionCwdImpl: async (sessionId, req) => ({
          sessionId,
          previousCwd: WS_BOUND,
          newCwd: req.path,
          warnings: [],
        }),
        fireDeferredRestoreAskUserQuestionPromptImpl: () => true,
      });
      const readCreationMetadata = vi
        .spyOn(SessionService.prototype, 'readCreationMetadata')
        .mockResolvedValue({ sourceType: 'channel', sourceId: 'telegram' });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.realpath = (p) => p;
      mockWt.readMarker = async () => {
        markerReadCount++;
        if (markerReadCount === 1) {
          markerReadStarted.resolve(undefined);
          await releaseMarkerRead.promise;
          return { state: 'missing' };
        }
        return { state: 'valid', sessionId: 'wt-session' };
      };
      mockWt.readSidecar = async () => {
        sidecarReadCount++;
        if (sidecarReadCount === 3) {
          queuedRestoreReachedGate.resolve(undefined);
        }
        return {
          slug: 'my-task',
          worktreePath,
          worktreeBranch: 'worktree-my-task',
          originalCwd: WS_BOUND,
          workspaceCwd: WS_BOUND,
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
        };
      };

      try {
        const first = request(app)
          .post('/session/wt-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND })
          .then((response) => response);
        await markerReadStarted.promise;
        const second = request(app)
          .post('/session/wt-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND })
          .then((response) => response);
        await queuedRestoreReachedGate.promise;
        expect(bridge.loadCalls).toHaveLength(1);

        releaseMarkerRead.resolve(undefined);
        const [firstResponse, secondResponse] = await Promise.all([
          first,
          second,
        ]);

        expect(firstResponse.status).toBe(409);
        expect(firstResponse.body.code).toBe('worktree_marker_missing');
        expect(secondResponse.status).toBe(200);
        expect(bridge.loadCalls).toHaveLength(2);
        expect(bridge.changeSessionCwdCalls).toHaveLength(1);
      } finally {
        releaseMarkerRead.resolve(undefined);
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.realpath = undefined;
        readCreationMetadata.mockRestore();
      }
    });

    it('keeps Channel restores without a Part 4A sidecar concurrent', async () => {
      const firstLoadStarted = deferred<void>();
      const bothLoadsStarted = deferred<void>();
      const releaseLoads = deferred<void>();
      let loadCount = 0;
      const bridge = fakeBridge({
        loadImpl: async (req) => {
          const callNumber = ++loadCount;
          if (callNumber === 1) firstLoadStarted.resolve(undefined);
          if (callNumber === 2) bothLoadsStarted.resolve(undefined);
          await releaseLoads.promise;
          return {
            sessionId: req.sessionId,
            workspaceCwd: req.workspaceCwd,
            attached: callNumber === 2,
            clientId: `client-load-${callNumber}`,
            state: {},
            hasActivePrompt: false,
          };
        },
        fireDeferredRestoreAskUserQuestionPromptImpl: () => false,
      });
      const readCreationMetadata = vi
        .spyOn(SessionService.prototype, 'readCreationMetadata')
        .mockResolvedValue({ sourceType: 'channel', sourceId: 'telegram' });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.readSidecar = () => Promise.resolve(null);

      try {
        const first = request(app)
          .post('/session/shared-channel/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND })
          .then((response) => response);
        await firstLoadStarted.promise;
        const second = request(app)
          .post('/session/shared-channel/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND })
          .then((response) => response);
        const concurrent = await Promise.race([
          bothLoadsStarted.promise.then(() => true),
          new Promise<false>((resolve) =>
            setTimeout(() => resolve(false), 500),
          ),
        ]);
        releaseLoads.resolve(undefined);

        expect(concurrent).toBe(true);
        const [firstResponse, secondResponse] = await Promise.all([
          first,
          second,
        ]);
        expect(firstResponse.status).toBe(200);
        expect(secondResponse.status).toBe(200);
        expect(bridge.loadCalls).toHaveLength(2);
      } finally {
        releaseLoads.resolve(undefined);
        mockWt.readSidecar = undefined;
        readCreationMetadata.mockRestore();
      }
    });

    it.each([true, false])(
      'reconciles a deferred restore question only after admission returns %s',
      async (promptAdmitted) => {
        const sessionId = '550e8400-e29b-41d4-a716-446655440164';
        const worktreePath = `${WS_BOUND}/.qwen/worktrees/my-task`;
        const sessionService = new SessionService(WS_BOUND);
        const transcriptPath =
          sessionService.getSessionTranscriptPath(sessionId);
        const ledgerPath = sessionService.getPromptLedgerPath(sessionId);
        const admittedAt = Date.now() - 5_000;
        await fsp.mkdir(path.dirname(transcriptPath), { recursive: true });
        await fsp.writeFile(
          transcriptPath,
          `${JSON.stringify({
            uuid: 'restored-user-record',
            parentUuid: null,
            sessionId,
            timestamp: new Date(admittedAt + 1_000).toISOString(),
            type: 'user',
            provenance: 'real_user',
            cwd: WS_BOUND,
            version: '1.0.0',
            message: { role: 'user', parts: [{ text: 'answer the question' }] },
          })}\n`,
          'utf8',
        );
        appendPromptLedgerRecord(ledgerPath, {
          v: 1,
          promptId: 'p-original',
          state: 'in_flight',
          at: admittedAt,
        });
        const bridge = fakeBridge({
          loadImpl: async (req) => ({
            sessionId: req.sessionId,
            workspaceCwd: req.workspaceCwd,
            attached: false,
            clientId: 'client-load',
            state: {},
            hasActivePrompt: false,
          }),
          fireDeferredRestoreAskUserQuestionPromptImpl: () => {
            expect(
              readFileSync(ledgerPath, 'utf8')
                .trim()
                .split('\n')
                .map((line) => JSON.parse(line)),
            ).toEqual([
              {
                v: 1,
                promptId: 'p-original',
                state: 'in_flight',
                at: admittedAt,
              },
            ]);
            return promptAdmitted;
          },
        });
        const readCreationMetadata = vi
          .spyOn(SessionService.prototype, 'readCreationMetadata')
          .mockResolvedValue({ sourceType: 'channel', sourceId: 'telegram' });
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );
        mockWt.realpath = (p) => p;
        mockWt.readMarker = () =>
          Promise.resolve({ state: 'valid', sessionId });
        mockWt.readSidecar = () =>
          Promise.resolve({
            slug: 'my-task',
            worktreePath,
            worktreeBranch: 'worktree-my-task',
            originalCwd: WS_BOUND,
            workspaceCwd: WS_BOUND,
            originalBranch: 'main',
            originalHeadCommit: 'abc123',
          });

        try {
          const res = await request(app)
            .post(`/session/${sessionId}/load`)
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({ cwd: WS_BOUND });

          expect(res.status).toBe(200);
          expect(res.body.hasActivePrompt).toBe(promptAdmitted);
          if (promptAdmitted) {
            expect(res.body.promptTerminals).toBeUndefined();
            expect(await readPromptLedgerRecordsAsync(ledgerPath)).toHaveLength(
              1,
            );
          } else {
            expect(res.body.promptTerminals).toEqual([
              expect.objectContaining({
                promptId: 'p-original',
                terminal: 'interrupted',
                code: 'daemon_lost',
              }),
            ]);
            expect(await readPromptLedgerRecordsAsync(ledgerPath)).toHaveLength(
              2,
            );
          }
        } finally {
          mockWt.readSidecar = undefined;
          mockWt.readMarker = undefined;
          mockWt.realpath = undefined;
          readCreationMetadata.mockRestore();
          await fsp.rm(transcriptPath, { force: true });
          await fsp.rm(ledgerPath, { force: true });
        }
      },
    );

    it.each(['workspaceCwd', 'originalCwd'])(
      'fails closed when a strict sidecar records a foreign %s',
      async (field) => {
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );
        const foreignPath = `/work/foreign-${field}`;
        mockWt.realpath = (p) => p;
        mockWt.readMarker = () =>
          Promise.resolve({ state: 'valid', sessionId: 'wt-session' });
        mockWt.readSidecar = () =>
          Promise.resolve({
            slug: 'my-task',
            worktreePath: `${WS_BOUND}/.qwen/worktrees/my-task`,
            worktreeBranch: 'worktree-my-task',
            originalCwd: field === 'originalCwd' ? foreignPath : WS_BOUND,
            workspaceCwd: field === 'workspaceCwd' ? foreignPath : WS_BOUND,
            originalBranch: 'main',
            originalHeadCommit: 'abc123',
          });

        try {
          const res = await request(app)
            .post('/session/wt-session/load')
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({ cwd: WS_BOUND });

          expect(res.status).toBe(409);
          expect(res.body.code).toBe('worktree_sidecar_foreign_workspace');
          expect(res.body.sessionId).toBe('wt-session');
          expect(JSON.stringify(res.body)).not.toContain(foreignPath);
          expect(bridge.changeSessionCwdCalls).toHaveLength(0);
          expect(bridge.setSessionWorktreeCalls).toHaveLength(0);
        } finally {
          mockWt.readSidecar = undefined;
          mockWt.readMarker = undefined;
          mockWt.realpath = undefined;
        }
      },
    );

    it('does not attest a legacy sidecar from another workspace', async () => {
      const bridge = fakeBridge();
      const daemonLog = fakeDaemonLog();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, daemonLog },
      );
      mockWt.realpath = (p) => p;
      mockWt.readMarker = () =>
        Promise.resolve({ state: 'valid', sessionId: 'wt-session' });
      mockWt.readSidecar = () =>
        Promise.resolve({
          slug: 'my-task',
          worktreePath: `${WS_BOUND}/.qwen/worktrees/my-task`,
          worktreeBranch: 'worktree-my-task',
          originalCwd: '/work/foreign',
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
        });

      try {
        const res = await request(app)
          .post('/session/wt-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(200);
        expect(res.body.worktreeState).toBeUndefined();
        expect(bridge.changeSessionCwdCalls).toHaveLength(0);
        expect(bridge.setSessionWorktreeCalls).toHaveLength(0);
        expect(daemonLog.warn).toHaveBeenCalledWith(
          'worktree sidecar path failed containment',
          expect.objectContaining({
            sessionId: 'wt-session',
            error: 'legacy sidecar belongs to another workspace',
          }),
        );
      } finally {
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.realpath = undefined;
      }
    });

    it.each([
      ['workspaceCwd', 'workspaceCwd'],
      ['originalCwd', 'originalCwd'],
    ] as const)(
      'does not expose a missing sidecar %s path',
      async (_label, field) => {
        const missingPath = '/private/secret/missing-workspace';
        const worktreePath = `${WS_BOUND}/.qwen/worktrees/my-task`;
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );
        mockWt.realpath = (candidate) => {
          if (candidate === missingPath) {
            throw new Error(`ENOENT: ${missingPath}`);
          }
          return candidate;
        };
        mockWt.readMarker = () =>
          Promise.resolve({ state: 'valid', sessionId: 'wt-session' });
        mockWt.readSidecar = () =>
          Promise.resolve({
            slug: 'my-task',
            worktreePath,
            worktreeBranch: 'worktree-my-task',
            originalCwd: field === 'originalCwd' ? missingPath : WS_BOUND,
            workspaceCwd: field === 'workspaceCwd' ? missingPath : WS_BOUND,
            originalBranch: 'main',
            originalHeadCommit: 'abc123',
          });

        try {
          const res = await request(app)
            .post('/session/wt-session/load')
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({ cwd: WS_BOUND });

          expect(res.status).toBe(409);
          expect(res.body.code).toBe('worktree_sidecar_missing');
          expect(res.body.sessionId).toBe('wt-session');
          expect(JSON.stringify(res.body)).not.toContain(missingPath);
          expect(bridge.changeSessionCwdCalls).toHaveLength(0);
          expect(bridge.setSessionWorktreeCalls).toHaveLength(0);
        } finally {
          mockWt.readSidecar = undefined;
          mockWt.readMarker = undefined;
          mockWt.realpath = undefined;
        }
      },
    );

    it('skips worktree restore when no sidecar exists', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.readSidecar = () => Promise.resolve(null);

      try {
        const res = await request(app)
          .post('/session/plain-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(200);
        expect(res.body.worktree).toBeUndefined();
        expect(bridge.changeSessionCwdCalls).toHaveLength(0);
        expect(bridge.setSessionWorktreeCalls).toHaveLength(0);
      } finally {
        mockWt.readSidecar = undefined;
      }
    });

    it('cleans up a cold restore when its runtime closes during sidecar read', async () => {
      const generationGuard = createWorkspaceGenerationGuard();
      const bridge = fakeBridge();
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'restore-primary',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge,
        generationGuard,
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { workspaceRegistry: createWorkspaceRegistry([runtime]) },
      );
      // The restore pre-reads the sidecar to pick its worktree-ownership lock
      // key, so the generation must close on the post-load integrity read:
      // the bridge has registered the cold session by then, which is what
      // this cleanup path is about.
      let sidecarReads = 0;
      mockWt.readSidecarStrict = async () => {
        sidecarReads++;
        if (sidecarReads === 2) {
          generationGuard.close();
        }
        return { state: 'missing' };
      };

      try {
        const res = await request(app)
          .post('/session/generation-closed/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(503);
        expect(res.body.code).toBe('workspace_runtime_unavailable');
        expect(bridge.killCalls).toEqual([
          {
            sessionId: 'generation-closed',
            opts: { requireZeroAttaches: true },
          },
        ]);
        expect(bridge.detachCalls).toEqual([]);
      } finally {
        mockWt.readSidecarStrict = undefined;
      }
    });

    it('fails closed when the strict sidecar reader reports corruption', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.readSidecarStrict = () =>
        Promise.resolve({ state: 'invalid', reason: 'invalid sidecar JSON' });

      try {
        const res = await request(app)
          .post('/session/wt-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('worktree_sidecar_invalid');
        expect(res.body.sessionId).toBe('wt-session');
        expect(bridge.killCalls).toEqual([
          {
            sessionId: 'wt-session',
            opts: { requireZeroAttaches: true },
          },
        ]);
      } finally {
        mockWt.readSidecarStrict = undefined;
      }
    });

    it('fails closed when the worktree marker does not attest the session', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.realpath = (p) => p;
      mockWt.readMarker = () =>
        Promise.resolve({ state: 'valid', sessionId: 'another-session' });
      mockWt.readSidecar = () =>
        Promise.resolve({
          slug: 'my-task',
          worktreePath: `${WS_BOUND}/.qwen/worktrees/my-task`,
          worktreeBranch: 'worktree-my-task',
          originalCwd: WS_BOUND,
          workspaceCwd: WS_BOUND,
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
        });

      try {
        const res = await request(app)
          .post('/session/wt-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('worktree_marker_invalid');
        expect(res.body.sessionId).toBe('wt-session');
        expect(res.body.path).toBe('.qwen/worktrees/my-task');
        expect(JSON.stringify(res.body)).not.toContain(WS_BOUND);
        expect(bridge.changeSessionCwdCalls).toHaveLength(0);
        expect(bridge.setSessionWorktreeCalls).toHaveLength(0);
        expect(bridge.killCalls).toEqual([
          {
            sessionId: 'wt-session',
            opts: { requireZeroAttaches: true },
          },
        ]);
      } finally {
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.realpath = undefined;
      }
    });

    it('detaches an attached restore when worktree validation fails', async () => {
      const bridge = fakeBridge({
        loadImpl: async (req) => ({
          sessionId: req.sessionId,
          workspaceCwd: req.workspaceCwd,
          attached: true,
          clientId: 'attached-client',
          state: {},
          hasActivePrompt: false,
        }),
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.realpath = (p) => p;
      mockWt.readMarker = () => Promise.resolve({ state: 'missing' });
      mockWt.readSidecar = () =>
        Promise.resolve({
          slug: 'my-task',
          worktreePath: `${WS_BOUND}/.qwen/worktrees/my-task`,
          worktreeBranch: 'worktree-my-task',
          originalCwd: WS_BOUND,
          workspaceCwd: WS_BOUND,
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
        });

      try {
        const res = await request(app)
          .post('/session/wt-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('worktree_marker_missing');
        expect(bridge.detachCalls).toEqual([
          { sessionId: 'wt-session', clientId: 'attached-client' },
        ]);
        expect(bridge.killCalls).toEqual([]);
      } finally {
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.realpath = undefined;
      }
    });

    it('fails closed when worktree relocation fails during restore', async () => {
      const bridge = fakeBridge({
        changeSessionCwdImpl: async () => {
          throw new Error('cd failed');
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.realpath = (p) => p;
      mockWt.readMarker = () =>
        Promise.resolve({ state: 'valid', sessionId: 'dead-session' });
      mockWt.readSidecar = () =>
        Promise.resolve({
          slug: 'dead-task',
          worktreePath: `${WS_BOUND}/.qwen/worktrees/dead-task`,
          worktreeBranch: 'worktree-dead-task',
          originalCwd: WS_BOUND,
          workspaceCwd: WS_BOUND,
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
        });

      try {
        const res = await request(app)
          .post('/session/dead-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(500);
        expect(res.body.worktree).toBeUndefined();
        expect(bridge.setSessionWorktreeCalls).toHaveLength(0);
        expect(bridge.killCalls).toEqual([
          {
            sessionId: 'dead-session',
            opts: { requireZeroAttaches: true },
          },
        ]);
      } finally {
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.readMarkerLenient = undefined;
        mockWt.realpath = undefined;
      }
    });

    it('fails closed when worktree relocation returns another path', async () => {
      const bridge = fakeBridge({
        changeSessionCwdImpl: async (sessionId) => ({
          sessionId,
          previousCwd: WS_BOUND,
          newCwd: '/work/other',
          warnings: [],
        }),
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.realpath = (p) => p;
      mockWt.readMarker = () =>
        Promise.resolve({ state: 'valid', sessionId: 'wt-session' });
      mockWt.readSidecar = () =>
        Promise.resolve({
          slug: 'my-task',
          worktreePath: `${WS_BOUND}/.qwen/worktrees/my-task`,
          worktreeBranch: 'worktree-my-task',
          originalCwd: WS_BOUND,
          workspaceCwd: WS_BOUND,
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
        });

      try {
        const res = await request(app)
          .post('/session/wt-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(500);
        expect(res.body.error).toBe('Worktree relocation was rejected');
        expect(bridge.setSessionWorktreeCalls).toHaveLength(0);
        expect(bridge.killCalls).toHaveLength(1);
      } finally {
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.realpath = undefined;
      }
    });

    it('does not expose the missing worktree path through the restore error', async () => {
      const worktreePath = `${WS_BOUND}/.qwen/worktrees/missing-task`;
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.realpath = (candidate) => {
        if (candidate === worktreePath) {
          throw Object.assign(new Error(`ENOENT: ${worktreePath}`), {
            code: 'ENOENT',
          });
        }
        return candidate;
      };
      mockWt.readSidecar = () =>
        Promise.resolve({
          slug: 'missing-task',
          worktreePath,
          worktreeBranch: 'worktree-missing-task',
          originalCwd: WS_BOUND,
          workspaceCwd: WS_BOUND,
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
        });

      try {
        const res = await request(app)
          .post('/session/missing-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('worktree_checkout_missing');
        expect(res.body.sessionId).toBe('missing-session');
        expect(res.body.path).toBe('.qwen/worktrees/missing-task');
        expect(res.body.error).toContain('Archive or delete the session');
        expect(JSON.stringify(res.body)).not.toContain(worktreePath);
        expect(JSON.stringify(res.body)).not.toContain(WS_BOUND);
      } finally {
        mockWt.readSidecar = undefined;
        mockWt.realpath = undefined;
      }
    });

    it('fails closed when sidecar path fails containment check', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.realpath = (p) => p;
      mockWt.readSidecar = () =>
        Promise.resolve({
          slug: 'escape',
          worktreePath: '/etc/passwd',
          worktreeBranch: 'worktree-escape',
          originalCwd: WS_BOUND,
          workspaceCwd: WS_BOUND,
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
        });

      try {
        const res = await request(app)
          .post('/session/escape-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('worktree_sidecar_path_invalid');
        expect(res.body.sessionId).toBe('escape-session');
        expect(JSON.stringify(res.body)).not.toContain('/etc/passwd');
        expect(res.body.worktree).toBeUndefined();
        expect(bridge.changeSessionCwdCalls).toHaveLength(0);
        expect(bridge.setSessionWorktreeCalls).toHaveLength(0);
        expect(bridge.killCalls).toEqual([
          {
            sessionId: 'escape-session',
            opts: { requireZeroAttaches: true },
          },
        ]);
      } finally {
        mockWt.readSidecar = undefined;
        mockWt.realpath = undefined;
      }
    });

    it.each([
      {
        label: 'Part 4A',
        workspaceCwd: WS_BOUND,
        expectedStatus: 409,
        expectedCode: 'worktree_sidecar_path_invalid',
        expectedPath: '.qwen/worktrees',
      },
      {
        label: 'legacy',
        workspaceCwd: undefined,
        expectedStatus: 200,
        expectedCode: undefined,
        expectedPath: undefined,
      },
    ])(
      'rejects the managed worktree root itself for a $label sidecar',
      async ({ workspaceCwd, expectedStatus, expectedCode, expectedPath }) => {
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );
        const managedRoot = path.join(WS_BOUND, '.qwen', 'worktrees');
        let markerReads = 0;
        mockWt.realpath = (candidate) => candidate;
        mockWt.readMarker = () => {
          markerReads += 1;
          return Promise.resolve({
            state: 'valid',
            sessionId: 'root-session',
          });
        };
        mockWt.readSidecar = () =>
          Promise.resolve({
            slug: 'root',
            worktreePath: managedRoot,
            worktreeBranch: 'worktree-root',
            originalCwd: WS_BOUND,
            ...(workspaceCwd === undefined ? {} : { workspaceCwd }),
            originalBranch: 'main',
            originalHeadCommit: 'abc123',
          });

        try {
          const res = await request(app)
            .post('/session/root-session/load')
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({ cwd: WS_BOUND });

          expect(res.status).toBe(expectedStatus);
          if (expectedCode !== undefined) {
            expect(res.body.code).toBe(expectedCode);
            expect(res.body.sessionId).toBe('root-session');
            expect(res.body.path).toBe(expectedPath);
            expect(JSON.stringify(res.body)).not.toContain(WS_BOUND);
          }
          expect(res.body.worktree).toBeUndefined();
          expect(bridge.changeSessionCwdCalls).toHaveLength(0);
          expect(bridge.setSessionWorktreeCalls).toHaveLength(0);
          expect(markerReads).toBe(0);
        } finally {
          mockWt.readSidecar = undefined;
          mockWt.readMarker = undefined;
          mockWt.realpath = undefined;
        }
      },
    );
  });
});
