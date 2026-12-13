/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readSessionPrs,
  updateSessionPrStates,
  upsertSessionPr,
  type SessionPrVerification,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { writePrWatchState, type PrWatchIdentity } from './pr-watch-store.js';
import {
  refreshBoundSessionPr,
  refreshWorkspaceSessionPrStates,
} from './session-pr-refresh.js';

const githubMocks = vi.hoisted(() => ({
  fetchGitHubPullRequestIssues: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/qwen-code-core')>()),
  fetchGitHubPullRequestIssues: githubMocks.fetchGitHubPullRequestIssues,
}));

const SESSION_ID = '00000000-0000-4000-8000-000000000463';
const PR_NUMBER = 20304;
const PR_URL = `https://github.com/QwenLM/qwen-code/pull/${PR_NUMBER}`;
const WATCH_IDENTITY: PrWatchIdentity = {
  host: 'github.com',
  repo: 'QwenLM/qwen-code',
  number: PR_NUMBER,
};
const HEAD_A = 'a'.repeat(40);
const VERIFICATION: SessionPrVerification = {
  status: 'failed',
  reason: 'flaky',
  headSha: HEAD_A,
  assertionsPassed: 4,
  assertionsFailed: 1,
  assertionsTotal: 5,
  updatedAt: '2026-12-13T02:00:00.000Z',
  commentId: 'IC_verif',
};

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) =>
        fsp.rm(dir, { recursive: true, force: true, maxRetries: 5 }),
      ),
  );
});

async function seedSession(prefix: string) {
  const workspaceCwd = await makeTempDir(`qwen-ws-${prefix}-`);
  const runtimeBaseDir = await makeTempDir(`qwen-runtime-${prefix}-`);
  const watchDir = await makeTempDir(`qwen-watch-${prefix}-`);
  const runtime = {
    workspaceId: `ws-${prefix}`,
    workspaceCwd,
    primary: true,
    trusted: true,
    sessionRuntimeBaseDir: runtimeBaseDir,
    env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
    bridge: { markSessionCatalogChanged: vi.fn() },
  } as unknown as WorkspaceRuntime;

  const service = createWorkspaceRuntimeSessionService(runtime);
  const prPath = service.getPrSessionPathForArchiveState(SESSION_ID, 'active');
  const chatsDir = path.dirname(prPath);
  await fsp.mkdir(chatsDir, { recursive: true });
  await fsp.writeFile(
    path.join(chatsDir, `${SESSION_ID}.jsonl`),
    `${JSON.stringify({
      uuid: `${SESSION_ID}-user-1`,
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-12-13T01:50:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'hello' }] },
      cwd: workspaceCwd,
    })}\n`,
    'utf8',
  );
  await upsertSessionPr(prPath, {
    number: PR_NUMBER,
    url: PR_URL,
    state: 'open',
    source: 'create',
  });
  return { runtime, watchDir, prPath };
}

describe('session-pr-refresh verification and excerpt projection', () => {
  it('projects verification and excerpt, preserves them on comment failure, and clears verification on authoritative empty observation', async () => {
    const { runtime, watchDir, prPath } = await seedSession('verif-manual');
    const locks = new PathMutexRegistry();
    let commentMode: 'present' | 'failed' | 'empty' = 'present';
    let currentTime = Date.parse('2026-12-13T02:00:00.000Z');

    const runRefresh = () =>
      refreshBoundSessionPr(runtime, SESSION_ID, PR_NUMBER, {
        onClaimed: () => {},
        now: () => currentTime,
        prWatch: {
          watchDir,
          locks,
          allowedHosts: new Set(['github.com']),
          eventsForHost: () => new Set(),
          viewPullRequest: async () => ({
            kind: 'ok',
            view: {
              url: PR_URL,
              title: 'PR with verification',
              state: 'open',
              headSha: HEAD_A,
              checks: 'passing',
              failingChecks: [],
            },
          }),
          viewCommentActivity: async () => {
            if (commentMode === 'failed') {
              return { kind: 'failed', message: 'rate limited' };
            }
            if (commentMode === 'empty') {
              return {
                kind: 'ok',
                unresolvedReviewThreads: 0,
                approvedBy: [],
              };
            }
            return {
              kind: 'ok',
              latestComment: {
                id: 'IC_verif',
                createdAt: '2026-12-13T02:00:00.000Z',
                author: 'qwen-code-review-bot',
                excerpt: 'Sandboxed verification: not passed — flaky tests',
              },
              verification: VERIFICATION,
              unresolvedReviewThreads: 0,
              approvedBy: [],
            };
          },
        },
      });

    const first = await runRefresh();
    expect(first.kind).toBe('ok');
    if (first.kind === 'ok') {
      expect(first.pr.activity?.verification).toEqual(VERIFICATION);
      expect(first.pr.activity?.latestComment?.excerpt).toBe(
        'Sandboxed verification: not passed — flaky tests',
      );
    }

    // Comment query fails -> keeps verification and excerpt.
    commentMode = 'failed';
    currentTime = Date.parse('2026-12-13T02:05:00.000Z');
    const second = await runRefresh();
    expect(second.kind).toBe('ok');
    if (second.kind === 'ok') {
      expect(second.pr.activity?.verification).toEqual(VERIFICATION);
      expect(second.pr.activity?.latestComment?.excerpt).toBe(
        'Sandboxed verification: not passed — flaky tests',
      );
    }

    // Comment query succeeds with no verification -> clears persisted verification.
    commentMode = 'empty';
    currentTime = Date.parse('2026-12-13T02:10:00.000Z');
    const third = await runRefresh();
    expect(third.kind).toBe('ok');
    if (third.kind === 'ok') {
      expect(third.pr.activity?.verification).toBeUndefined();
      expect(third.pr.activity?.latestComment).toBeUndefined();
    }
    expect(
      (await readSessionPrs(prPath))?.[0]?.activity?.verification,
    ).toBeUndefined();
  });

  it('preserves sidecar verification across a periodic sweep whose fresh watch snapshot never observed comments, and clears it on an observed-empty snapshot', async () => {
    const { runtime, watchDir, prPath } = await seedSession('verif-sweep');
    await updateSessionPrStates(
      prPath,
      new Map([
        [
          PR_NUMBER,
          {
            url: PR_URL,
            state: 'open',
            activity: {
              observedAt: '2026-12-13T02:00:00.000Z',
              commentsObservedAt: '2026-12-13T02:00:00.000Z',
              headSha: HEAD_A,
              checks: 'passing',
              verification: VERIFICATION,
            },
          },
        ],
      ]),
    );
    githubMocks.fetchGitHubPullRequestIssues.mockResolvedValue({
      kind: 'ok',
      pullRequests: new Map(),
    });

    const sweep = (nowIso: string) =>
      refreshWorkspaceSessionPrStates(
        runtime,
        async () => ({ kind: 'ok', pullRequests: [] }),
        {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts: new Set(['github.com']),
          },
          now: () => Date.parse(nowIso),
        },
      );

    // Watch snapshot without commentsObservedAt (fresh dir, failed comment read)
    // must NOT erase the sidecar's verification.
    await writePrWatchState(watchDir, WATCH_IDENTITY, {
      pr: WATCH_IDENTITY,
      state: 'open',
      observedAt: '2026-12-13T02:05:00.000Z',
      detailObservedAt: '2026-12-13T02:05:00.000Z',
      headSha: 'b'.repeat(40),
      checks: 'passing',
    });
    expect((await sweep('2026-12-13T02:06:00.000Z')).updated).toBe(1);
    expect((await readSessionPrs(prPath))?.[0]?.activity?.verification).toEqual(
      VERIFICATION,
    );

    // Watch snapshot with commentsObservedAt >= sidecar and no verification
    // authoritatively clears the sidecar's verification.
    await writePrWatchState(watchDir, WATCH_IDENTITY, {
      pr: WATCH_IDENTITY,
      state: 'open',
      observedAt: '2026-12-13T02:10:00.000Z',
      detailObservedAt: '2026-12-13T02:10:00.000Z',
      commentsObservedAt: '2026-12-13T02:10:00.000Z',
      headSha: 'c'.repeat(40),
      checks: 'passing',
    });
    expect((await sweep('2026-12-13T02:11:00.000Z')).updated).toBe(1);
    expect(
      (await readSessionPrs(prPath))?.[0]?.activity?.verification,
    ).toBeUndefined();
  });
});
