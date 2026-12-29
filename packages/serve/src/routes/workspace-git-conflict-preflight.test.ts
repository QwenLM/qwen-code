/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WORKTREE_SESSION_FILE } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceEntry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { registerWorkspaceQualifiedGitConflictPreflightRoutes } from './workspace-git-conflict-preflight.js';

const tempDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'],
      HOME: process.env['HOME'],
      SystemRoot: process.env['SystemRoot'],
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_CONFIG_SYSTEM: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      LC_ALL: 'C',
      LANG: 'C',
    },
  }).trim();
}

function initConflictRepo(): {
  repo: string;
  worktreePath: string;
  mainHead: string;
} {
  const repo = mkTempDir('preflight-route-repo-');
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test Author');
  git(repo, 'config', 'user.email', 'test@example.com');
  fs.writeFileSync(path.join(repo, 'shared.ts'), 'export const v = 0;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');

  const worktreePath = path.join(repo, '.qwen', 'worktrees', 'wt-conflict');
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  git(repo, 'worktree', 'add', '-b', 'feat/wt', worktreePath);

  fs.writeFileSync(
    path.join(worktreePath, 'shared.ts'),
    'export const v = 1;\n',
  );
  git(worktreePath, 'add', '.');
  git(worktreePath, 'commit', '-m', 'wt edit');

  fs.writeFileSync(path.join(repo, 'shared.ts'), 'export const v = 2;\n');
  git(repo, 'add', 'shared.ts');
  git(repo, 'commit', '-m', 'main edit');
  const mainHead = git(repo, 'rev-parse', 'HEAD');

  return { repo, worktreePath, mainHead };
}

function makeRuntime(
  workspaceId: string,
  workspaceCwd: string,
  options: {
    trusted?: boolean;
    primary?: boolean;
    generationGuard?: ReturnType<typeof createWorkspaceGenerationGuard>;
    getSessionExecutionSnapshot?: AcpSessionBridge['getSessionExecutionSnapshot'];
  } = {},
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    primary: options.primary ?? workspaceId === 'primary',
    trusted: options.trusted ?? true,
    ...(options.generationGuard
      ? { generationGuard: options.generationGuard }
      : {}),
    bridge: {
      getSessionExecutionSnapshot:
        options.getSessionExecutionSnapshot ??
        (() => {
          throw new Error('session not live');
        }),
    } as unknown as AcpSessionBridge,
  } as WorkspaceRuntime;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('GET /workspaces/:workspace/git/conflict-preflight', () => {
  it('enforces workspace isolation, trust, active state, and generation guard without falling back to primary', async () => {
    const primaryDir = mkTempDir('preflight-primary-');
    const untrustedDir = mkTempDir('preflight-untrusted-');
    const closedGuard = createWorkspaceGenerationGuard();
    closedGuard.close();
    const closedDir = mkTempDir('preflight-closed-');
    const drainingDir = mkTempDir('preflight-draining-');

    const primaryRt = makeRuntime('primary', primaryDir, {
      trusted: true,
      primary: true,
    });
    const untrustedRt = makeRuntime('untrusted', untrustedDir, {
      trusted: false,
      primary: false,
    });
    const closedRt = makeRuntime('closed', closedDir, {
      trusted: true,
      primary: false,
      generationGuard: closedGuard,
    });

    const baseRegistry = createWorkspaceRegistry([
      primaryRt,
      untrustedRt,
      closedRt,
    ]);
    const drainingEntry = {
      workspaceId: 'draining',
      workspaceCwd: drainingDir,
      state: 'draining',
      current: undefined,
    } as unknown as WorkspaceEntry;
    const registry: WorkspaceRegistry = {
      ...baseRegistry,
      getEntryByWorkspaceId: (id) =>
        id === 'draining'
          ? drainingEntry
          : baseRegistry.getEntryByWorkspaceId(id),
      listEntries: () => [...baseRegistry.listEntries(), drainingEntry],
    };

    const preflight = vi.fn();
    const app = express();
    registerWorkspaceQualifiedGitConflictPreflightRoutes(app, {
      workspaceRegistry: registry,
      sendBridgeError,
      preflight,
    });

    const unknownRes = await request(app).get(
      '/workspaces/missing-ws/git/conflict-preflight',
    );
    expect(unknownRes.status).toBe(400);
    expect(unknownRes.body.code).toBe('workspace_mismatch');

    const untrustedRes = await request(app).get(
      '/workspaces/untrusted/git/conflict-preflight',
    );
    expect(untrustedRes.status).toBe(403);
    expect(untrustedRes.body.code).toBe('untrusted_workspace');

    const drainingRes = await request(app).get(
      '/workspaces/draining/git/conflict-preflight',
    );
    expect(drainingRes.status).toBe(503);
    expect(drainingRes.body.code).toBe('workspace_runtime_unavailable');

    const closedRes = await request(app).get(
      '/workspaces/closed/git/conflict-preflight',
    );
    expect(closedRes.status).toBe(503);
    expect(closedRes.body.code).toBe('workspace_runtime_unavailable');

    expect(preflight).not.toHaveBeenCalled();
  });

  it('rejects unsafe baseRef and malformed sessionId parameters with 400', async () => {
    const repo = mkTempDir('preflight-validation-');
    const rt = makeRuntime('ws-1', repo, { trusted: true, primary: true });
    const preflight = vi.fn();
    const app = express();
    registerWorkspaceQualifiedGitConflictPreflightRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([rt]),
      sendBridgeError,
      preflight,
    });

    const badRef = await request(app).get(
      '/workspaces/ws-1/git/conflict-preflight?baseRef=--upload-pack=evil',
    );
    expect(badRef.status).toBe(400);
    expect(badRef.body.code).toBe('invalid_base_ref');

    const badSession = await request(app).get(
      '/workspaces/ws-1/git/conflict-preflight?sessionId=../escape',
    );
    expect(badSession.status).toBe(400);
    expect(badSession.body.code).toBe('invalid_session_id');
    expect(preflight).not.toHaveBeenCalled();
  });

  it('honors each runtime’s Git discovery ceiling inside a parent repository', async () => {
    const { repo, mainHead } = initConflictRepo();
    const sub = path.join(repo, 'subdir');
    fs.mkdirSync(sub);
    const app = express();
    const scoped = {
      ...makeRuntime('nested', sub),
      env: {
        mode: 'parent-process' as const,
        overlayKeys: [],
        effectiveEnv: {
          ...process.env,
          GIT_CEILING_DIRECTORIES: fs.realpathSync(repo),
        },
      },
    };
    registerWorkspaceQualifiedGitConflictPreflightRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime('primary', repo),
        scoped,
      ]),
      sendBridgeError,
    });
    const primary = await request(app).get(
      '/workspaces/primary/git/conflict-preflight',
    );
    expect(primary.body.headSha).toBe(mainHead);
    const nested = await request(app).get(
      '/workspaces/nested/git/conflict-preflight',
    );
    expect(nested.body.reason).toBe('not_a_git_repo');
    expect(nested.body.headSha).toBeUndefined();
  });

  it('resolves an owned session worktree safely and runs real conflict preflight in it', async () => {
    const { repo, worktreePath } = initConflictRepo();
    const canonicalRepo = fs.realpathSync(repo);
    const canonicalWt = fs.realpathSync(worktreePath);
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const qwenHome = mkTempDir('preflight-qwen-home-');
    const origHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;

    try {
      const rt = makeRuntime('ws-wt', canonicalRepo, {
        trusted: true,
        primary: false,
        getSessionExecutionSnapshot: (id) => {
          if (id !== sessionId) throw new Error('not found');
          return {
            sessionId,
            workspaceCwd: canonicalRepo,
            effectiveCwd: canonicalWt,
            worktree: {
              slug: 'wt-conflict',
              path: canonicalWt,
              branch: 'feat/wt',
            },
          } as ReturnType<AcpSessionBridge['getSessionExecutionSnapshot']>;
        },
      });
      const primaryDir = mkTempDir('preflight-other-primary-');
      const primaryRt = makeRuntime('primary', primaryDir, {
        trusted: true,
        primary: true,
      });

      fs.writeFileSync(
        path.join(canonicalWt, WORKTREE_SESSION_FILE),
        `${sessionId}\n`,
      );
      const sidecarPath =
        createWorkspaceRuntimeSessionService(rt).getWorktreeSessionPath(
          sessionId,
        );
      fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
      fs.writeFileSync(
        sidecarPath,
        JSON.stringify({
          slug: 'wt-conflict',
          worktreePath: canonicalWt,
          worktreeBranch: 'feat/wt',
          originalCwd: canonicalRepo,
          workspaceCwd: canonicalRepo,
          originalBranch: 'main',
          originalHeadCommit: 'a'.repeat(40),
        }),
      );

      const app = express();
      registerWorkspaceQualifiedGitConflictPreflightRoutes(app, {
        workspaceRegistry: createWorkspaceRegistry([primaryRt, rt]),
        sendBridgeError,
      });

      const res = await request(app).get(
        `/workspaces/ws-wt/git/conflict-preflight?sessionId=${sessionId}&baseRef=main`,
      );
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toContain('no-store');
      expect(res.body).toMatchObject({
        v: 1,
        status: 'conflicting',
        baseRef: 'main',
        headRef: 'feat/wt',
        behindCount: 1,
        aheadCount: 1,
        isShallow: false,
        conflictedFiles: ['shared.ts'],
        totalConflictedFiles: 1,
        truncated: false,
      });

      const validSidecar = JSON.stringify({
        slug: 'wt-conflict',
        worktreePath: canonicalWt,
        worktreeBranch: 'feat/wt',
        originalCwd: canonicalRepo,
        workspaceCwd: canonicalRepo,
        originalBranch: 'main',
        originalHeadCommit: 'a'.repeat(40),
      });
      const writeSidecar = (content: string) =>
        fs.writeFileSync(sidecarPath, content);

      writeSidecar(
        JSON.stringify({
          ...JSON.parse(validSidecar),
          workspaceCwd: primaryDir,
        }),
      );
      expect(
        (
          await request(app).get(
            `/workspaces/ws-wt/git/conflict-preflight?sessionId=${sessionId}&baseRef=main`,
          )
        ).status,
      ).toBe(400);

      writeSidecar(
        JSON.stringify({
          ...JSON.parse(validSidecar),
          worktreePath: canonicalRepo,
        }),
      );
      expect(
        (
          await request(app).get(
            `/workspaces/ws-wt/git/conflict-preflight?sessionId=${sessionId}&baseRef=main`,
          )
        ).status,
      ).toBe(400);

      fs.rmSync(sidecarPath);
      expect(
        (
          await request(app).get(
            `/workspaces/ws-wt/git/conflict-preflight?sessionId=${sessionId}&baseRef=main`,
          )
        ).status,
      ).toBe(400);

      writeSidecar(validSidecar);
      const sidecarHardlink = `${sidecarPath}.published`;
      fs.linkSync(sidecarPath, sidecarHardlink);
      const markerPath = path.join(canonicalWt, WORKTREE_SESSION_FILE);
      const markerHardlink = path.join(
        canonicalWt,
        `${WORKTREE_SESSION_FILE}.tmp`,
      );
      fs.linkSync(markerPath, markerHardlink);
      const linkedRes = await request(app).get(
        `/workspaces/ws-wt/git/conflict-preflight?sessionId=${sessionId}&baseRef=main`,
      );
      expect(linkedRes.status).toBe(200);
      fs.rmSync(sidecarHardlink);
      fs.rmSync(markerHardlink);

      // Tampering with marker owner must fail closed instead of falling back to workspace root.
      fs.writeFileSync(
        path.join(canonicalWt, WORKTREE_SESSION_FILE),
        '33333333-3333-4333-8333-333333333333\n',
      );
      const wrongOwner = await request(app).get(
        `/workspaces/ws-wt/git/conflict-preflight?sessionId=${sessionId}&baseRef=main`,
      );
      expect(wrongOwner.status).toBe(400);
      expect(wrongOwner.body.code).toBe('invalid_session_worktree');

      // A cold worktree session (not in live bridge) with matching sidecar + marker resolves safely.
      const coldSessionId = '44444444-4444-4444-8444-444444444444';
      fs.writeFileSync(
        path.join(canonicalWt, WORKTREE_SESSION_FILE),
        `${coldSessionId}\n`,
      );
      const coldSidecarPath =
        createWorkspaceRuntimeSessionService(rt).getWorktreeSessionPath(
          coldSessionId,
        );
      fs.writeFileSync(
        coldSidecarPath,
        JSON.stringify({
          slug: 'wt-conflict',
          worktreePath: canonicalWt,
          worktreeBranch: 'feat/wt',
          originalCwd: canonicalRepo,
          workspaceCwd: canonicalRepo,
          originalBranch: 'main',
          originalHeadCommit: 'a'.repeat(40),
        }),
      );
      const coldRes = await request(app).get(
        `/workspaces/ws-wt/git/conflict-preflight?sessionId=${coldSessionId}&baseRef=main`,
      );
      expect(coldRes.status).toBe(200);
      expect(coldRes.body).toMatchObject({
        v: 1,
        status: 'conflicting',
        headRef: 'feat/wt',
        conflictedFiles: ['shared.ts'],
      });

      // A removed worktree sidecar must fail closed instead of falling back to workspace root.
      fs.writeFileSync(
        coldSidecarPath,
        JSON.stringify({
          slug: 'wt-conflict',
          worktreePath: canonicalWt,
          worktreeBranch: 'feat/wt',
          originalCwd: canonicalRepo,
          workspaceCwd: canonicalRepo,
          originalBranch: 'main',
          originalHeadCommit: 'a'.repeat(40),
          worktreeRemoved: { archiveKey: 'snap-1.worktree-snapshot.tar.gz' },
        }),
      );
      const removedRes = await request(app).get(
        `/workspaces/ws-wt/git/conflict-preflight?sessionId=${coldSessionId}&baseRef=main`,
      );
      expect(removedRes.status).toBe(400);
      expect(removedRes.body.code).toBe('invalid_session_worktree');

      // A non-worktree sessionId in the workspace safely runs against the workspace root.
      const plainSessionId = '55555555-5555-4555-8555-555555555555';
      const plainUrl = `/workspaces/ws-wt/git/conflict-preflight?sessionId=${plainSessionId}&baseRef=main`;
      const unknown = await request(app).get(plainUrl);
      expect(unknown.status).toBe(400);
      expect(unknown.body.code).toBe('invalid_session_worktree');
      const service = createWorkspaceRuntimeSessionService(rt);
      const transcript = path.join(
        service.getChatsDirForArchiveState('active'),
        `${plainSessionId}.jsonl`,
      );
      fs.writeFileSync(
        transcript,
        `${JSON.stringify({ uuid: plainSessionId, sessionId: plainSessionId, cwd: canonicalRepo, type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', parts: [{ text: 'hello' }] } })}\n`,
      );
      const plainRes = await request(app).get(plainUrl);
      expect(plainRes.status).toBe(200);
      expect(plainRes.body).toMatchObject({
        v: 1,
        status: 'clean',
        baseRef: 'main',
        headRef: 'main',
      });
      const archived = service.getChatsDirForArchiveState('archived');
      fs.mkdirSync(archived, { recursive: true });
      fs.renameSync(transcript, path.join(archived, path.basename(transcript)));
      expect((await request(app).get(plainUrl)).status).toBe(400);
      fs.copyFileSync(
        path.join(archived, path.basename(transcript)),
        transcript,
      );
      const conflictRes = await request(app).get(plainUrl);
      expect(conflictRes.status).toBe(400);
      expect(conflictRes.body.code).toBe('invalid_session_worktree');
    } finally {
      if (origHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = origHome;
    }
  });

  it('rejects a sidecar pointing outside the managed worktree root instead of falling back', async () => {
    const { repo } = initConflictRepo();
    const outsideParent = mkTempDir('preflight-outside-');
    const canonicalRepo = fs.realpathSync(repo);
    const outsideDir = path.join(outsideParent, 'wt-escape');
    git(canonicalRepo, 'worktree', 'add', '-b', 'feat/escape', outsideDir);
    const sessionId = '22222222-2222-4222-8222-222222222222';
    const qwenHome = mkTempDir('preflight-qwen-home-esc-');
    const origHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;

    try {
      fs.writeFileSync(
        path.join(outsideDir, WORKTREE_SESSION_FILE),
        `${sessionId}\n`,
      );
      const rt = makeRuntime('ws-esc', canonicalRepo, {
        trusted: true,
        primary: true,
      });
      const sidecarPath =
        createWorkspaceRuntimeSessionService(rt).getWorktreeSessionPath(
          sessionId,
        );
      fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
      fs.writeFileSync(
        sidecarPath,
        JSON.stringify({
          slug: 'escape',
          worktreePath: fs.realpathSync(outsideDir),
          worktreeBranch: 'feat/escape',
          originalCwd: canonicalRepo,
          workspaceCwd: canonicalRepo,
          originalBranch: 'main',
          originalHeadCommit: 'a'.repeat(40),
        }),
      );

      const preflight = vi.fn();
      const app = express();
      registerWorkspaceQualifiedGitConflictPreflightRoutes(app, {
        workspaceRegistry: createWorkspaceRegistry([rt]),
        sendBridgeError,
        preflight,
      });

      const res = await request(app).get(
        `/workspaces/ws-esc/git/conflict-preflight?sessionId=${sessionId}`,
      );
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_session_worktree');
      expect(preflight).not.toHaveBeenCalled();
    } finally {
      if (origHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = origHome;
    }
  });

  it('aborts and returns 503 if workspace generation closes while preflight is in flight', async () => {
    const repo = mkTempDir('preflight-gen-close-');
    const guard = createWorkspaceGenerationGuard();
    const rt = makeRuntime('ws-gen', repo, {
      trusted: true,
      primary: true,
      generationGuard: guard,
    });
    const app = express();
    registerWorkspaceQualifiedGitConflictPreflightRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([rt]),
      sendBridgeError,
      preflight: async () => {
        guard.close();
        return {
          status: 'clean',
          baseRef: 'main',
          baseSha: 'a'.repeat(40),
          headSha: 'b'.repeat(40),
          behindCount: 0,
          aheadCount: 1,
          isShallow: false,
          conflictedFiles: [],
          truncated: false,
        };
      },
    });

    const res = await request(app).get(
      '/workspaces/ws-gen/git/conflict-preflight',
    );
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
  });
});
