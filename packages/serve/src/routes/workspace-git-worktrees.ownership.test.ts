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
import type { BridgeSessionSummary } from '@qwen-code/acp-bridge';
import type { DaemonGitWorktree } from '@qwen-code/sdk/daemon';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { workspaceChatsDirs } from '../workspace-runtime-storage.js';
import { registerWorkspaceQualifiedGitWorktreeRoutes } from './workspace-git-worktrees.js';

const tmpRoots: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
  });
}

function makeRepo(slugs: string[] = []): {
  root: string;
  repo: string;
  worktrees: string[];
  sessionRuntimeBaseDir: string;
} {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-ownership-')),
  );
  tmpRoots.push(root);
  const repo = path.join(root, 'repo');
  const sessionRuntimeBaseDir = path.join(root, '.session-runtime');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.hooksPath', path.join(repo, '.git', 'hooks'));
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');

  const worktrees = slugs.map((slug) => {
    const target = path.join(repo, '.qwen', 'worktrees', slug);
    git(repo, 'worktree', 'add', '-q', target, '-b', `qwen/${slug}`);
    return target;
  });

  return { root, repo, worktrees, sessionRuntimeBaseDir };
}

function makeRuntime(options: {
  workspaceId: string;
  workspaceCwd: string;
  sessionRuntimeBaseDir: string;
  primary?: boolean;
  liveSessions?: Array<Partial<BridgeSessionSummary> & { sessionId: string }>;
}): WorkspaceRuntime {
  const liveSessions = (options.liveSessions ?? []).map(
    (s): BridgeSessionSummary => ({
      workspaceCwd: options.workspaceCwd,
      createdAt: '2026-12-10T00:00:00.000Z',
      clientCount: 0,
      hasActivePrompt: false,
      ...s,
    }),
  );
  return {
    workspaceId: options.workspaceId,
    workspaceCwd: options.workspaceCwd,
    primary: options.primary ?? options.workspaceId === 'primary',
    trusted: true,
    sessionRuntimeBaseDir: options.sessionRuntimeBaseDir,
    env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: process.env },
    bridge: {
      publishWorkspaceEvent: vi.fn(),
      listWorkspaceSessions: (cwd: string) =>
        cwd === options.workspaceCwd ? liveSessions : [],
    } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}

function mount(runtimes: WorkspaceRuntime[]) {
  const app = express();
  app.use(express.json());
  registerWorkspaceQualifiedGitWorktreeRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry(runtimes),
    sendBridgeError,
    mutate:
      () =>
      (_req: unknown, _res: unknown, next: () => void): void =>
        next(),
  });
  return app;
}

function writePersistedSession(options: {
  runtime: WorkspaceRuntime;
  sessionId: string;
  state: 'active' | 'archived';
  worktreePath: string;
  slug: string;
  branch?: string;
  title?: string;
  prs?: Array<{
    number: number;
    url: string;
    createdAt: string;
    state?: 'open' | 'merged' | 'closed';
    source?: 'create' | 'worktree' | 'review';
  }>;
  mtimeIso?: string;
  writeTranscript?: boolean;
}) {
  const [activeDir, archivedDir] = workspaceChatsDirs(options.runtime);
  const dir = options.state === 'archived' ? archivedDir : activeDir;
  fs.mkdirSync(dir, { recursive: true });

  if (options.writeTranscript !== false) {
    const transcriptPath = path.join(dir, `${options.sessionId}.jsonl`);
    fs.writeFileSync(transcriptPath, '{"type":"user"}\n');
    if (options.mtimeIso) {
      const time = new Date(options.mtimeIso);
      fs.utimesSync(transcriptPath, time, time);
    }
  }

  fs.writeFileSync(
    path.join(dir, `${options.sessionId}.worktree.json`),
    JSON.stringify({
      slug: options.slug,
      worktreePath: options.worktreePath,
      worktreeBranch: options.branch ?? `qwen/${options.slug}`,
      originalCwd: options.runtime.workspaceCwd,
      originalBranch: 'main',
      originalHeadCommit: 'a'.repeat(40),
    }),
  );

  if (options.title) {
    fs.writeFileSync(
      path.join(dir, `${options.sessionId}.title.json`),
      JSON.stringify({
        version: 1,
        displayName: options.title,
        source: 'manual',
        updatedAt: options.mtimeIso ?? '2026-12-15T00:00:00.000Z',
      }),
    );
  }

  if (options.prs) {
    fs.writeFileSync(
      path.join(dir, `${options.sessionId}.pr.json`),
      JSON.stringify({ prs: options.prs }),
    );
  }
}

afterEach(() => {
  for (const root of tmpRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('workspace git worktrees multi-workspace ownership & sessionSummary', () => {
  it('marks ALL registered workspaces (including sibling checkouts and symlinks) as isWorkspace:true with ownerWorkspaceCwd', async () => {
    const { root, repo, worktrees, sessionRuntimeBaseDir } = makeRepo([
      'ws-b',
      'wt-free',
    ]);
    const [wsBPath, freeWtPath] = worktrees;
    const wsBAlias = path.join(root, 'ws-b-symlink');
    fs.symlinkSync(wsBPath!, wsBAlias);

    const rtMain = makeRuntime({
      workspaceId: 'primary',
      workspaceCwd: repo,
      sessionRuntimeBaseDir,
      primary: true,
    });
    const rtSibling = makeRuntime({
      workspaceId: 'sibling',
      workspaceCwd: wsBAlias,
      sessionRuntimeBaseDir,
      primary: false,
    });

    const app = mount([rtMain, rtSibling]);

    // Querying from primary must still protect sibling checkout as isWorkspace:true.
    const fromPrimary = await request(app).get(
      '/workspaces/primary/git/worktrees',
    );
    expect(fromPrimary.status).toBe(200);
    const itemsPrimary = fromPrimary.body.worktrees as DaemonGitWorktree[];
    const byReal = new Map(
      itemsPrimary.map((w) => [fs.realpathSync(w.path), w]),
    );

    expect(byReal.get(fs.realpathSync(repo))).toMatchObject({
      isMain: true,
      isWorkspace: true,
      ownerWorkspaceCwd: repo,
    });
    expect(byReal.get(fs.realpathSync(wsBPath!))).toMatchObject({
      isMain: false,
      isWorkspace: true,
      ownerWorkspaceCwd: wsBAlias,
      slug: 'ws-b',
    });
    expect(byReal.get(fs.realpathSync(freeWtPath!))).toMatchObject({
      isMain: false,
      isWorkspace: false,
      ownerWorkspaceCwd: repo,
      slug: 'wt-free',
    });

    // Querying from sibling must also mark main as isWorkspace:true with main's cwd.
    const fromSibling = await request(app).get(
      '/workspaces/sibling/git/worktrees',
    );
    expect(fromSibling.status).toBe(200);
    const itemsSibling = fromSibling.body.worktrees as DaemonGitWorktree[];
    const mainFromSibling = itemsSibling.find((w) => w.isMain);
    expect(mainFromSibling).toMatchObject({
      isMain: true,
      isWorkspace: true,
      ownerWorkspaceCwd: repo,
    });

    // POST /remove still refuses the sibling workspace even with force:true.
    const removeSibling = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: wsBPath, force: true });
    expect(removeSibling.status).toBe(409);
    expect(removeSibling.body.code).toBe('worktree_is_workspace');
  }, 20_000);

  it('does not mark an unregistered main worktree as isWorkspace when only a linked worktree is registered', async () => {
    const { worktrees, sessionRuntimeBaseDir } = makeRepo(['ws-only']);
    const [wsOnlyPath] = worktrees;
    const rtLinked = makeRuntime({
      workspaceId: 'primary',
      workspaceCwd: wsOnlyPath!,
      sessionRuntimeBaseDir,
      primary: true,
    });
    const app = mount([rtLinked]);

    const res = await request(app).get('/workspaces/primary/git/worktrees');
    expect(res.status).toBe(200);
    const items = res.body.worktrees as DaemonGitWorktree[];
    const main = items.find((w) => w.isMain)!;
    const linked = items.find((w) => !w.isMain)!;
    expect(main.isWorkspace).toBe(false);
    expect(main.ownerWorkspaceCwd).toBeUndefined();
    expect(linked.isWorkspace).toBe(true);
    expect(linked.ownerWorkspaceCwd).toBe(wsOnlyPath);
  }, 20_000);

  it('aggregates active, archived, and sibling-workspace live sessions (including >100 sessions, PRs, and runningCount)', async () => {
    const { repo, worktrees, sessionRuntimeBaseDir } = makeRepo([
      'ws-b',
      'wt-archived-pr',
      'wt-sibling-running',
      'wt-many',
    ]);
    const [wsBPath, archivedWt, siblingRunningWt, manyWt] = worktrees;

    // Create a worktree owned under ws-b's managed root too.
    const wsBChildWt = path.join(wsBPath!, '.qwen', 'worktrees', 'b-child');
    git(repo, 'worktree', 'add', '-q', wsBChildWt, '-b', 'qwen/b-child');

    const runningSessionId = '11111111-1111-4111-8111-111111111111';
    const archivedSessionId = '22222222-2222-4222-8222-222222222222';
    const orphanSessionId = '33333333-3333-4333-8333-333333333333';
    const enterWorktreeRunningId = '44444444-4444-4444-8444-444444444444';

    const rtMain = makeRuntime({
      workspaceId: 'primary',
      workspaceCwd: repo,
      sessionRuntimeBaseDir,
      primary: true,
    });
    const rtSibling = makeRuntime({
      workspaceId: 'sibling',
      workspaceCwd: wsBPath!,
      sessionRuntimeBaseDir,
      primary: false,
      liveSessions: [
        {
          sessionId: runningSessionId,
          displayName: 'Sibling active turn',
          hasActivePrompt: true,
          recencyAt: '2026-12-17T05:00:00.000Z',
          worktree: {
            slug: 'wt-sibling-running',
            path: siblingRunningWt!,
            branch: 'qwen/wt-sibling-running',
          },
        },
        {
          // Live session that moved into b-child via enter_worktree (sidecar only)
          sessionId: enterWorktreeRunningId,
          displayName: 'Moved into b-child',
          pendingInteractionCount: 1,
          recencyAt: '2026-12-17T06:00:00.000Z',
        },
      ],
    });

    // 1. Archived session in primary workspace with a merged PR + an open review-only PR
    writePersistedSession({
      runtime: rtMain,
      sessionId: archivedSessionId,
      state: 'archived',
      worktreePath: archivedWt!,
      slug: 'wt-archived-pr',
      title: 'Archived merged feature',
      mtimeIso: '2026-12-01T10:00:00.000Z',
      prs: [
        {
          number: 501,
          url: 'https://github.com/org/repo/pull/501',
          createdAt: '2026-12-01T08:00:00.000Z',
          state: 'merged',
          source: 'create',
        },
        {
          number: 502,
          url: 'https://github.com/org/repo/pull/502',
          createdAt: '2026-12-01T09:00:00.000Z',
          state: 'open',
          source: 'review',
        },
      ],
    });

    // Orphan sidecar (no transcript, not live) should be ignored.
    writePersistedSession({
      runtime: rtMain,
      sessionId: orphanSessionId,
      state: 'active',
      worktreePath: archivedWt!,
      slug: 'wt-archived-pr',
      writeTranscript: false,
    });

    // 2. Sibling enter_worktree sidecar for b-child (no transcript yet, but live!)
    writePersistedSession({
      runtime: rtSibling,
      sessionId: enterWorktreeRunningId,
      state: 'active',
      worktreePath: wsBChildWt,
      slug: 'b-child',
      writeTranscript: false,
    });

    // 3. 105 sessions (60 active + 45 archived) on wt-many to prove no 100-item truncation.
    for (let i = 0; i < 105; i++) {
      const hex = i.toString(16).padStart(12, '0');
      const id = `aaaaaaaa-aaaa-4aaa-8aaa-${hex}`;
      writePersistedSession({
        runtime: i % 2 === 0 ? rtMain : rtSibling,
        sessionId: id,
        state: i < 60 ? 'active' : 'archived',
        worktreePath: manyWt!,
        slug: 'wt-many',
        title: `Session #${i}`,
        mtimeIso: new Date(
          Date.parse('2026-12-10T00:00:00.000Z') + i * 60_000,
        ).toISOString(),
      });
    }

    const app = mount([rtMain, rtSibling]);
    const res = await request(app).get('/workspaces/primary/git/worktrees');
    expect(res.status).toBe(200);
    const items = res.body.worktrees as DaemonGitWorktree[];
    const byReal = new Map(items.map((w) => [fs.realpathSync(w.path), w]));

    // Archived PR worktree
    const archivedItem = byReal.get(fs.realpathSync(archivedWt!))!;
    expect(archivedItem.sessionSummary).toEqual({
      totalCount: 1,
      activeCount: 0,
      archivedCount: 1,
      runningCount: 0,
      primarySessionId: archivedSessionId,
      primarySessionWorkspaceCwd: repo,
      primarySessionTitle: 'Archived merged feature',
      latestActivityAt: '2026-12-01T10:00:00.000Z',
      terminalPrState: 'merged',
    });

    // Sibling running worktree
    const runningItem = byReal.get(fs.realpathSync(siblingRunningWt!))!;
    expect(runningItem.sessionSummary).toEqual({
      totalCount: 1,
      activeCount: 1,
      archivedCount: 0,
      runningCount: 1,
      activeWorkspaceCwds: [wsBPath],
      primarySessionId: runningSessionId,
      primarySessionWorkspaceCwd: wsBPath,
      primarySessionTitle: 'Sibling active turn',
      latestActivityAt: '2026-12-17T05:00:00.000Z',
    });

    // Sibling's own managed child worktree with enter_worktree live session
    const childItem = byReal.get(fs.realpathSync(wsBChildWt))!;
    expect(childItem.ownerWorkspaceCwd).toBe(wsBPath);
    expect(childItem.slug).toBe('b-child');
    expect(childItem.sessionSummary).toMatchObject({
      totalCount: 1,
      activeCount: 1,
      archivedCount: 0,
      runningCount: 1,
      activeWorkspaceCwds: [wsBPath],
      primarySessionId: enterWorktreeRunningId,
      primarySessionWorkspaceCwd: wsBPath,
      primarySessionTitle: 'Moved into b-child',
    });

    // >100 sessions worktree
    const manyItem = byReal.get(fs.realpathSync(manyWt!))!;
    expect(manyItem.sessionSummary).toMatchObject({
      totalCount: 105,
      activeCount: 60,
      archivedCount: 45,
      runningCount: 0,
      activeWorkspaceCwds: [repo, wsBPath!].sort(),
      primarySessionTitle: 'Session #59',
    });

    // Cross-workspace live session blocks non-forced POST /remove.
    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: siblingRunningWt, force: false });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'worktree_in_use',
      sessions: 1,
    });
  }, 20_000);

  it('hides daemon standby worktrees from the list while keeping user worktree ownership', async () => {
    const { repo, worktrees, sessionRuntimeBaseDir } = makeRepo(['wt-user']);
    const [userWt] = worktrees;
    const standbyPath = path.join(
      repo,
      '.qwen',
      'worktrees',
      '.standby-abc123',
    );
    git(repo, 'worktree', 'add', '-q', '--detach', standbyPath);

    const rtMain = makeRuntime({
      workspaceId: 'primary',
      workspaceCwd: repo,
      sessionRuntimeBaseDir,
      primary: true,
    });
    const app = mount([rtMain]);

    const res = await request(app).get('/workspaces/primary/git/worktrees');
    expect(res.status).toBe(200);
    const items = res.body.worktrees as DaemonGitWorktree[];
    expect(items.some((w) => w.path.includes('.standby-'))).toBe(false);
    const user = items.find(
      (w) => fs.realpathSync(w.path) === fs.realpathSync(userWt!),
    );
    expect(user).toMatchObject({
      slug: 'wt-user',
      isWorkspace: false,
      ownerWorkspaceCwd: repo,
    });
  }, 20_000);
});
