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

    // Watch snapshot with commentsObservedAt > sidecar and no verification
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

  it('prevents an older watch verdict from overwriting a fresher sidecar failure and keeps the failure across repeated failing-comment sweeps (R1-5)', async () => {
    const { runtime, watchDir, prPath } = await seedSession(
      'verif-twosided-freshness',
    );
    const newerFailed: SessionPrVerification = {
      status: 'failed',
      reason: 'blocked',
      headSha: HEAD_A,
      updatedAt: '2026-12-13T01:35:00.000Z',
      commentId: 'IC_new_fail',
    };
    const olderPassed: SessionPrVerification = {
      status: 'passed',
      reason: 'merge_ready',
      headSha: HEAD_A,
      updatedAt: '2026-12-13T01:05:00.000Z',
      commentId: 'IC_old_pass',
    };
    await updateSessionPrStates(
      prPath,
      new Map([
        [
          PR_NUMBER,
          {
            url: PR_URL,
            state: 'open',
            activity: {
              observedAt: '2026-12-13T01:35:00.000Z',
              commentsObservedAt: '2026-12-13T01:35:00.000Z',
              headSha: HEAD_A,
              checks: 'passing',
              verification: newerFailed,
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

    // 1. Newer watch detail with an OLDER commentsObservedAt carrying an older
    // `passed` verdict must NOT overwrite the sidecar's fresher `failed` verdict.
    await writePrWatchState(watchDir, WATCH_IDENTITY, {
      pr: WATCH_IDENTITY,
      state: 'open',
      observedAt: '2026-12-13T01:40:00.000Z',
      detailObservedAt: '2026-12-13T01:40:00.000Z',
      commentsObservedAt: '2026-12-13T01:05:00.000Z',
      headSha: HEAD_A,
      checks: 'passing',
      verification: olderPassed,
    });
    await sweep('2026-12-13T01:41:00.000Z');
    const afterStaleVerdict = (await readSessionPrs(prPath))?.[0]?.activity;
    expect(afterStaleVerdict?.verification).toEqual(newerFailed);
    expect(afterStaleVerdict?.commentsObservedAt).toBe(
      '2026-12-13T01:35:00.000Z',
    );

    // 2. Two consecutive sweeps where comments keep failing (watch stays at older
    // commentsObservedAt=01:05 with verification absent) must preserve `failed`
    // on BOTH ticks without self-certifying the older stamp.
    await writePrWatchState(watchDir, WATCH_IDENTITY, {
      pr: WATCH_IDENTITY,
      state: 'open',
      observedAt: '2026-12-13T01:45:00.000Z',
      detailObservedAt: '2026-12-13T01:45:00.000Z',
      commentsObservedAt: '2026-12-13T01:05:00.000Z',
      headSha: HEAD_A,
      checks: 'passing',
    });
    await sweep('2026-12-13T01:46:00.000Z');
    expect((await readSessionPrs(prPath))?.[0]?.activity?.verification).toEqual(
      newerFailed,
    );

    await writePrWatchState(watchDir, WATCH_IDENTITY, {
      pr: WATCH_IDENTITY,
      state: 'open',
      observedAt: '2026-12-13T01:50:00.000Z',
      detailObservedAt: '2026-12-13T01:50:00.000Z',
      commentsObservedAt: '2026-12-13T01:05:00.000Z',
      headSha: HEAD_A,
      checks: 'passing',
    });
    await sweep('2026-12-13T01:51:00.000Z');
    const afterSecondSweep = (await readSessionPrs(prPath))?.[0]?.activity;
    expect(afterSecondSweep?.verification).toEqual(newerFailed);
    expect(afterSecondSweep?.commentsObservedAt).toBe(
      '2026-12-13T01:35:00.000Z',
    );

    // 3. Only a strictly newer commentsObservedAt (> 01:35) with no verification
    // authoritatively clears it.
    await writePrWatchState(watchDir, WATCH_IDENTITY, {
      pr: WATCH_IDENTITY,
      state: 'open',
      observedAt: '2026-12-13T01:55:00.000Z',
      detailObservedAt: '2026-12-13T01:55:00.000Z',
      commentsObservedAt: '2026-12-13T01:55:00.000Z',
      headSha: HEAD_A,
      checks: 'passing',
    });
    await sweep('2026-12-13T01:56:00.000Z');
    expect(
      (await readSessionPrs(prPath))?.[0]?.activity?.verification,
    ).toBeUndefined();
  });

  it('restores a lost verdict and keeps the fresher verification.updatedAt at equal comment stamps (R2-3)', async () => {
    const { runtime, watchDir, prPath } =
      await seedSession('verif-equal-stamp');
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
    // A newer detail observation at the SAME comment stamp: the steady state
    // under a comment-read failure that never advanced commentsObservedAt.
    const writeEqualStamp = (verification?: SessionPrVerification) =>
      writePrWatchState(watchDir, WATCH_IDENTITY, {
        pr: WATCH_IDENTITY,
        state: 'open',
        observedAt: '2026-12-13T02:05:00.000Z',
        detailObservedAt: '2026-12-13T02:05:00.000Z',
        commentsObservedAt: '2026-12-13T02:00:00.000Z',
        headSha: HEAD_A,
        checks: 'passing',
        ...(verification ? { verification } : {}),
      });

    // Arm 1: the snapshot lost `verification` entirely — the sidecar's fresh
    // failure must survive instead of being deleted and written back.
    await writeEqualStamp();
    await sweep('2026-12-13T02:06:00.000Z');
    expect((await readSessionPrs(prPath))?.[0]?.activity?.verification).toEqual(
      VERIFICATION,
    );

    // Arm 2: the snapshot carries an OLDER verdict — the fresher one wins.
    const olderVerdict: SessionPrVerification = {
      status: 'passed',
      reason: 'merge_ready',
      headSha: HEAD_A,
      updatedAt: '2026-12-13T01:30:00.000Z',
      commentId: 'IC_older_pass',
    };
    await writeEqualStamp(olderVerdict);
    await sweep('2026-12-13T02:07:00.000Z');
    expect((await readSessionPrs(prPath))?.[0]?.activity?.verification).toEqual(
      VERIFICATION,
    );

    // Arm 3 (direction control): a strictly fresher verdict at the same comment
    // stamp does win, so the guard is not an unconditional keep.
    const fresherVerdict: SessionPrVerification = {
      status: 'passed',
      reason: 'merge_ready',
      headSha: HEAD_A,
      updatedAt: '2026-12-13T02:30:00.000Z',
      commentId: 'IC_fresher_pass',
    };
    await writeEqualStamp(fresherVerdict);
    await sweep('2026-12-13T02:31:00.000Z');
    expect((await readSessionPrs(prPath))?.[0]?.activity?.verification).toEqual(
      fresherVerdict,
    );
  });

  it('restores the sidecar approver list under an older watch comment stamp (R2-6)', async () => {
    const { runtime, watchDir, prPath } = await seedSession('verif-approvers');
    await updateSessionPrStates(
      prPath,
      new Map([
        [
          PR_NUMBER,
          {
            url: PR_URL,
            state: 'open',
            activity: {
              observedAt: '2026-12-13T02:10:00.000Z',
              commentsObservedAt: '2026-12-13T02:10:00.000Z',
              headSha: HEAD_A,
              checks: 'passing',
              approvedBy: ['alice', 'bob'],
              approvedByTotal: 2,
              verification: VERIFICATION,
              latestComment: {
                id: 'IC_sidecar',
                createdAt: '2026-12-13T02:09:00.000Z',
                author: 'alice',
                excerpt: 'Sidecar fresher excerpt',
              },
              unresolvedReviewThreads: 3,
              unresolvedReviewThreadsTruncated: true,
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

    // A runtime watch-dir switch leaves an older comment snapshot that carried
    // a partial approver list forward; it must not republish under the
    // sidecar's fresher stamp.
    await writePrWatchState(watchDir, WATCH_IDENTITY, {
      pr: WATCH_IDENTITY,
      state: 'open',
      observedAt: '2026-12-13T02:15:00.000Z',
      detailObservedAt: '2026-12-13T02:15:00.000Z',
      commentsObservedAt: '2026-12-13T01:05:00.000Z',
      headSha: HEAD_A,
      checks: 'passing',
      approvedBy: ['alice'],
      approvedByTotal: 1,
      latestComment: {
        id: 'IC_stale',
        createdAt: '2026-12-13T01:04:00.000Z',
        author: 'bob',
        excerpt: 'Stale watch excerpt',
      },
      unresolvedReviewThreads: 1,
      unresolvedReviewThreadsTruncated: true,
    });
    await sweep('2026-12-13T02:16:00.000Z');
    const restored = (await readSessionPrs(prPath))?.[0]?.activity;
    expect(restored?.approvedBy).toEqual(['alice', 'bob']);
    expect(restored?.approvedByTotal).toBe(2);
    expect(restored?.commentsObservedAt).toBe('2026-12-13T02:10:00.000Z');
    expect(restored?.verification).toEqual(VERIFICATION);
    expect(restored?.latestComment?.excerpt).toBe('Sidecar fresher excerpt');
    expect(restored?.unresolvedReviewThreads).toBe(3);
    expect(restored?.unresolvedReviewThreadsTruncated).toBe(true);

    // Direction control: a strictly newer comment observation does publish its
    // own approver list, so the restore is keyed on the stamp.
    await writePrWatchState(watchDir, WATCH_IDENTITY, {
      pr: WATCH_IDENTITY,
      state: 'open',
      observedAt: '2026-12-13T02:20:00.000Z',
      detailObservedAt: '2026-12-13T02:20:00.000Z',
      commentsObservedAt: '2026-12-13T02:20:00.000Z',
      headSha: HEAD_A,
      checks: 'passing',
      approvedBy: ['alice'],
      approvedByTotal: 1,
    });
    await sweep('2026-12-13T02:21:00.000Z');
    const newer = (await readSessionPrs(prPath))?.[0]?.activity;
    expect(newer?.approvedBy).toEqual(['alice']);
    expect(newer?.approvedByTotal).toBe(1);
    expect(newer?.commentsObservedAt).toBe('2026-12-13T02:20:00.000Z');
  });

  it('restores same-head inbox attention under an older watch comment stamp and drops it on head mismatch', async () => {
    const { runtime, watchDir, prPath } = await seedSession('verif-attention');
    const sidecarAttention = {
      headSha: HEAD_A,
      observedAt: '2026-12-13T02:10:00.000Z',
      validUntil: '2026-12-13T02:20:00.000Z',
      complete: true,
      reasons: [
        {
          kind: 'review' as const,
          key: 'r1',
          state: 'waiting' as const,
          evidence: 'rerequested',
        },
      ],
    };
    await updateSessionPrStates(
      prPath,
      new Map([
        [
          PR_NUMBER,
          {
            url: PR_URL,
            state: 'open',
            activity: {
              observedAt: '2026-12-13T02:15:00.000Z',
              commentsObservedAt: '2026-12-13T02:10:00.000Z',
              headSha: HEAD_A,
              checks: 'passing',
              inboxAttention: sidecarAttention,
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
    await writePrWatchState(watchDir, WATCH_IDENTITY, {
      pr: WATCH_IDENTITY,
      state: 'open',
      observedAt: '2026-12-13T02:15:00.000Z',
      detailObservedAt: '2026-12-13T02:15:00.000Z',
      commentsObservedAt: '2026-12-13T01:05:00.000Z',
      headSha: HEAD_A,
      checks: 'passing',
      inboxAttention: {
        ...sidecarAttention,
        observedAt: '2026-12-13T01:05:00.000Z',
        reasons: [
          {
            kind: 'thread',
            key: 't1',
            state: 'action',
            evidence: 'unresolved',
          },
        ],
      },
    });
    await sweep('2026-12-13T02:16:00.000Z');
    const restored = (await readSessionPrs(prPath))?.[0]?.activity;
    expect(restored?.commentsObservedAt).toBe('2026-12-13T02:10:00.000Z');
    expect(restored?.inboxAttention).toEqual(sidecarAttention);

    const headB = 'b'.repeat(40);
    await writePrWatchState(watchDir, WATCH_IDENTITY, {
      pr: WATCH_IDENTITY,
      state: 'open',
      observedAt: '2026-12-13T02:20:00.000Z',
      detailObservedAt: '2026-12-13T02:20:00.000Z',
      commentsObservedAt: '2026-12-13T01:05:00.000Z',
      headSha: headB,
      checks: 'passing',
    });
    await sweep('2026-12-13T02:21:00.000Z');
    const changed = (await readSessionPrs(prPath))?.[0]?.activity;
    expect(changed?.headSha).toBe(headB);
    expect(changed?.inboxAttention).toBeUndefined();
  });

  it('drops stale comment fields the fresher sidecar never learned (older-stamp delete direction)', async () => {
    const { runtime, watchDir, prPath } = await seedSession('verif-delete');
    // Bare sidecar at a fresher comment stamp: it never learned approvedBy,
    // latestComment, verification or the thread counts.
    await updateSessionPrStates(
      prPath,
      new Map([
        [
          PR_NUMBER,
          {
            url: PR_URL,
            state: 'open',
            activity: {
              observedAt: '2026-12-13T02:10:00.000Z',
              commentsObservedAt: '2026-12-13T02:10:00.000Z',
              headSha: HEAD_A,
              checks: 'passing',
            },
          },
        ],
      ]),
    );
    githubMocks.fetchGitHubPullRequestIssues.mockResolvedValue({
      kind: 'ok',
      pullRequests: new Map(),
    });
    // An older watch snapshot still carries those fields; they must be dropped
    // (the six `else { delete activity.<field> }` arms), not republished under
    // the sidecar's fresher stamp and restored forward on every later sweep.
    await writePrWatchState(watchDir, WATCH_IDENTITY, {
      pr: WATCH_IDENTITY,
      state: 'open',
      observedAt: '2026-12-13T02:15:00.000Z',
      detailObservedAt: '2026-12-13T02:15:00.000Z',
      commentsObservedAt: '2026-12-13T01:05:00.000Z',
      headSha: HEAD_A,
      checks: 'passing',
      approvedBy: ['stale-user'],
      approvedByTotal: 1,
      verification: VERIFICATION,
      latestComment: {
        id: 'IC_stale',
        createdAt: '2026-12-13T01:04:00.000Z',
        author: 'bob',
        excerpt: 'Stale watch excerpt',
      },
      unresolvedReviewThreads: 1,
      unresolvedReviewThreadsTruncated: true,
    });
    await refreshWorkspaceSessionPrStates(
      runtime,
      async () => ({ kind: 'ok', pullRequests: [] }),
      {
        prWatch: {
          watchDir,
          locks: new PathMutexRegistry(),
          allowedHosts: new Set(['github.com']),
        },
        now: () => Date.parse('2026-12-13T02:16:00.000Z'),
      },
    );
    const dropped = (await readSessionPrs(prPath))?.[0]?.activity;
    expect(dropped?.commentsObservedAt).toBe('2026-12-13T02:10:00.000Z');
    expect(dropped?.approvedBy).toBeUndefined();
    expect(dropped?.approvedByTotal).toBeUndefined();
    expect(dropped?.verification).toBeUndefined();
    expect(dropped?.latestComment).toBeUndefined();
    expect(dropped?.unresolvedReviewThreads).toBeUndefined();
    expect(dropped?.unresolvedReviewThreadsTruncated).toBeUndefined();
  });
});
