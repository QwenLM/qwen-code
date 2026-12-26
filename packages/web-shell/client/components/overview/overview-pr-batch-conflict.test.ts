/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import type { SessionCard } from './overview-model';
import {
  buildOverviewBatchConflictPrompt,
  resolveOverviewBatchConflictPrompt,
  selectOverviewBatchPr,
} from './overview-pr-batch-conflict';
import { prepareOverviewPrBatchCandidates } from './overview-pr-batch-dispatch';

const observedAt = '2026-12-26T00:00:00.000Z';
const headSha = 'a'.repeat(40);

function makePr(
  overrides: Partial<DaemonSessionPrInfo> = {},
): DaemonSessionPrInfo {
  return {
    number: 42,
    url: 'https://github.com/acme/tools/pull/42',
    state: 'open',
    headRefName: 'feat/conflict',
    baseRefName: 'main',
    activity: { observedAt, headSha, mergeable: 'conflicting' },
    ...overrides,
  };
}

function makeCard(overrides: Partial<SessionCard> = {}): SessionCard {
  return {
    sessionId: 'worker',
    label: 'Worker',
    status: 'idle',
    isCurrent: false,
    workspaceCwd: '/repo',
    hasActivePrompt: false,
    hasRunningBackgroundTasks: false,
    pendingPromptCount: 0,
    isLive: true,
    hasPrNeedsAction: true,
    hasPrMergedPendingCleanup: false,
    prs: [makePr()],
    ...overrides,
  };
}

describe('overview-pr-batch-conflict', () => {
  it('selects the summary PR first and otherwise the first open PR', () => {
    const first = makePr({
      number: 1,
      url: 'https://github.com/acme/tools/pull/1',
    });
    const second = makePr({
      number: 2,
      url: 'https://github.com/acme/tools/pull/2',
    });
    const closed = makePr({
      number: 3,
      url: 'https://github.com/acme/tools/pull/3',
      state: 'closed',
    });
    const card = makeCard({
      prs: [closed, first, second],
      prSummary: {
        kind: 'conflict',
        prNumber: 2,
        prUrl: second.url,
        needsAction: true,
        mergedPendingCleanup: false,
      },
    });
    expect(selectOverviewBatchPr(card)).toBe(second);
    expect(
      selectOverviewBatchPr(makeCard({ prs: [closed, first, second] })),
    ).toBe(first);
    expect(selectOverviewBatchPr(makeCard({ prs: [closed] }))).toBeUndefined();
    expect(selectOverviewBatchPr(makeCard({ prs: [] }))).toBeUndefined();
  });

  it('excludes review-only and verify-only PRs from batch conflict targeting', async () => {
    const reviewOnly = makePr({
      number: 987,
      url: 'https://github.com/acme/tools/pull/987',
      source: 'review',
    });
    const verifyOnly = makePr({
      number: 988,
      url: 'https://github.com/acme/tools/pull/988',
      role: 'verify',
    });
    const owned = makePr({
      number: 42,
      url: 'https://github.com/acme/tools/pull/42',
    });
    const reviewCard = makeCard({ prs: [reviewOnly] });
    expect(selectOverviewBatchPr(reviewCard)).toBeUndefined();
    expect(
      selectOverviewBatchPr(makeCard({ prs: [verifyOnly] })),
    ).toBeUndefined();
    expect(selectOverviewBatchPr(makeCard({ prs: [reviewOnly, owned] }))).toBe(
      owned,
    );
    const candidate = prepareOverviewPrBatchCandidates([reviewCard], {
      requireOwnedPr: true,
    })[0]!;
    expect(candidate.eligible).toBe(false);
    expect(candidate.skipReason).toBe('no_owned_pr');
    const closedOwnedCard = makeCard({
      prs: [
        makePr({
          number: 43,
          url: 'https://github.com/acme/tools/pull/43',
          state: 'closed',
        }),
        reviewOnly,
      ],
    });
    expect(selectOverviewBatchPr(closedOwnedCard)).toBeUndefined();
    expect(
      prepareOverviewPrBatchCandidates([closedOwnedCard], {
        requireOwnedPr: true,
      })[0]!.skipReason,
    ).toBe('no_owned_pr');
    expect(
      await resolveOverviewBatchConflictPrompt({
        candidate,
        uiLanguage: 'en',
        client: {},
      }),
    ).toBeUndefined();
  });

  it('leaves review- and verify-bound cards dispatchable outside the conflict preset', () => {
    const verifyOnly = makePr({
      number: 988,
      url: 'https://github.com/acme/tools/pull/988',
      role: 'verify',
    });
    const verifyCard = makeCard({ prs: [verifyOnly] });
    const candidate = prepareOverviewPrBatchCandidates([verifyCard])[0]!;
    expect(candidate.eligible).toBe(true);
    expect(candidate.skipReason).toBeUndefined();
    expect(
      prepareOverviewPrBatchCandidates([verifyCard], {
        requireOwnedPr: true,
      })[0]!.skipReason,
    ).toBe('no_owned_pr');
    const noPrCard = makeCard({ prs: [] });
    expect(prepareOverviewPrBatchCandidates([noPrCard])[0]!.eligible).toBe(
      true,
    );
    expect(
      prepareOverviewPrBatchCandidates([noPrCard], { requireOwnedPr: true })[0]!
        .skipReason,
    ).toBe('no_owned_pr');
  });

  it('skips preflight when the PR head SHA is unknown', async () => {
    const pr = makePr({
      activity: { observedAt, mergeable: 'conflicting' },
    });
    const candidate = prepareOverviewPrBatchCandidates([
      makeCard({ prs: [pr] }),
    ])[0]!;
    const preflightFetcher = vi.fn();

    const prompt = await resolveOverviewBatchConflictPrompt({
      candidate,
      uiLanguage: 'en',
      client: {},
      preflightFetcher,
    });

    expect(preflightFetcher).not.toHaveBeenCalled();
    expect(prompt).toContain('#42');
    expect(prompt).toContain('feat/conflict');
    expect(prompt).toContain("Verify the PR's base repository");
  });

  it('builds a localized structured conflict prompt with preflight details', () => {
    const prompt = buildOverviewBatchConflictPrompt({
      pr: makePr(),
      preflight: {
        status: 'conflicting',
        headSha,
        headRef: 'feat/conflict',
        baseRef: 'refs/remotes/origin/main',
        baseRefRemoteName: 'origin',
        behindCount: 404,
        conflictedFiles: ['src/app.ts', 'src/web.ts'],
        totalConflictedFiles: 2,
      },
      language: 'zh-CN',
    });
    expect(prompt).toContain('#42');
    expect(prompt).toContain('源分支：feat/conflict');
    expect(prompt).toContain('基线分支：origin/main');
    expect(prompt).toContain('落后基线 404 个提交');
    expect(prompt).toContain('src/app.ts, src/web.ts');
    expect(prompt).toContain('git diff --name-only --diff-filter=U');
    expect(prompt).toContain('不要自动合并 PR');
  });

  it('resolves output language and preflight per candidate and fails open', async () => {
    const candidate = prepareOverviewPrBatchCandidates([makeCard()])[0]!;
    const workspaceByCwd = vi.fn(() => ({
      workspaceSettings: async () => ({
        settings: [
          { key: 'general.outputLanguage', values: { effective: '中文' } },
        ],
      }),
    }));
    const preflightFetcher = vi.fn(async () => ({
      status: 'unavailable' as const,
      reason: 'shallow_unrelated_histories',
      baseRef: 'refs/remotes/origin/main',
      baseRefRemoteName: 'origin',
      headRef: 'feat/conflict',
      headSha,
      partialCloneFilter: 'blob:none',
    }));

    const prompt = await resolveOverviewBatchConflictPrompt({
      candidate,
      uiLanguage: 'en',
      client: { workspaceByCwd },
      preflightFetcher,
    });
    expect(workspaceByCwd).toHaveBeenCalledWith('/repo');
    expect(preflightFetcher).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: '/repo',
        sessionId: 'worker',
        prNumber: 42,
        prUrl: 'https://github.com/acme/tools/pull/42',
        baseRef: 'main',
        headRefName: 'feat/conflict',
        headSha,
      }),
    );
    expect(prompt).toContain('检测到浅克隆缺少共同祖先');
    expect(prompt).toContain('--no-filter --deepen=1000');
    expect(prompt).toContain('git fetch --no-filter --deepen=1000 origin main');

    const fallback = await resolveOverviewBatchConflictPrompt({
      candidate: prepareOverviewPrBatchCandidates([
        makeCard({ workspaceCwd: '/broken' }),
      ])[0]!,
      uiLanguage: 'en',
      client: {
        workspaceByCwd: () => ({
          workspaceSettings: async () => {
            throw new Error('settings unavailable');
          },
        }),
      },
    });
    expect(fallback).toContain('Resolve merge conflicts');
    expect(fallback).toContain('feat/conflict');

    const closedOnly = await resolveOverviewBatchConflictPrompt({
      candidate: prepareOverviewPrBatchCandidates([
        makeCard({
          prs: [
            makePr({
              state: 'merged',
              activity: { observedAt, headSha, mergeable: 'conflicting' },
            }),
          ],
        }),
      ])[0]!,
      uiLanguage: 'en',
      client: {},
    });
    expect(closedOnly).toBeUndefined();
  });

  it('returns promptly when aborted while workspace settings are loading', async () => {
    const candidate = prepareOverviewPrBatchCandidates([makeCard()])[0]!;
    const controller = new AbortController();
    const pending = resolveOverviewBatchConflictPrompt({
      candidate,
      uiLanguage: 'en',
      client: {
        workspaceByCwd: () => ({
          workspaceSettings: () => new Promise(() => {}),
        }),
      },
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).resolves.toBeUndefined();
  });
});
