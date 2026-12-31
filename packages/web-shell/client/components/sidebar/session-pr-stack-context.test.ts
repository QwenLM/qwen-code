/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  buildManualRetargetSyncPrompt,
  deriveSessionPrStackRetargetContext,
  deriveSessionPrStackRetargetContextForPr,
  isValidTargetBranchName,
} from './session-pr-stack-context';

function makeSession(
  id: string,
  prs: DaemonSessionPrInfo[],
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/repo',
    displayName: `Session ${id}`,
    prs,
    ...overrides,
  } as DaemonSessionSummary;
}

describe('session-pr-stack-context', () => {
  it('returns non-stacked context for ordinary trunk PRs with no downstream', () => {
    const pr: DaemonSessionPrInfo = {
      number: 10,
      url: 'https://github.com/QwenLM/qwen-code/pull/10',
      state: 'open',
      headRefName: 'feat/solo',
      baseRefName: 'main',
    };
    const session = makeSession('s1', [pr]);
    const ctx = deriveSessionPrStackRetargetContext([session], session, pr);
    expect(ctx.isStackedTarget).toBe(false);
    expect(ctx.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(ctx.targetsOpenUpstreamPr).toBe(false);
    expect(ctx.downstreamOpenPrs).toEqual([]);
  });

  it('detects upstream-merged-retarget on downstream PR and recommends upstream base branch', () => {
    const upstreamPr: DaemonSessionPrInfo = {
      number: 101,
      url: 'https://github.com/QwenLM/qwen-code/pull/101',
      state: 'merged',
      headRefName: 'feat/parent',
      baseRefName: 'main',
    };
    const downstreamPr: DaemonSessionPrInfo = {
      number: 102,
      url: 'https://github.com/QwenLM/qwen-code/pull/102',
      state: 'open',
      headRefName: 'feat/child',
      baseRefName: 'feat/parent',
    };
    const parent = makeSession('s-parent', [upstreamPr]);
    const child = makeSession('s-child', [downstreamPr]);

    const ctx = deriveSessionPrStackRetargetContext(
      [parent, child],
      child,
      downstreamPr,
    );
    expect(ctx.isStackedTarget).toBe(true);
    expect(ctx.needsRetargetAfterUpstreamMerge).toBe(true);
    expect(ctx.targetsOpenUpstreamPr).toBe(false);
    expect(ctx.upstreamPr?.number).toBe(101);
    expect(ctx.recommendedBaseBranch).toBe('main');
    expect(ctx.syncFollowUpPrompt).toContain('git status');
  });

  it('detects open upstream target on child PR and open downstream PRs on parent PR', () => {
    const upstreamPr: DaemonSessionPrInfo = {
      number: 101,
      url: 'https://github.com/QwenLM/qwen-code/pull/101',
      state: 'open',
      headRefName: 'feat/parent',
      baseRefName: 'main',
    };
    const downstreamPr: DaemonSessionPrInfo = {
      number: 102,
      url: 'https://github.com/QwenLM/qwen-code/pull/102',
      state: 'open',
      headRefName: 'feat/child',
      baseRefName: 'feat/parent',
    };
    const parent = makeSession('s-parent', [upstreamPr]);
    const child = makeSession('s-child', [downstreamPr]);

    const childCtx = deriveSessionPrStackRetargetContext(
      [parent, child],
      child,
      downstreamPr,
    );
    expect(childCtx.isStackedTarget).toBe(true);
    expect(childCtx.targetsOpenUpstreamPr).toBe(true);
    expect(childCtx.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(childCtx.upstreamPr?.number).toBe(101);

    const parentCtx = deriveSessionPrStackRetargetContext(
      [parent, child],
      parent,
      upstreamPr,
    );
    expect(parentCtx.isStackedTarget).toBe(false);
    expect(parentCtx.downstreamOpenPrs).toEqual([
      {
        sessionId: 's-child',
        sessionLabel: 'Session s-child',
        prNumber: 102,
        prUrl: downstreamPr.url,
      },
    ]);
  });

  it('does not flag ordinary PRs on repos with non-main default branches such as stable', () => {
    const stablePr: DaemonSessionPrInfo = {
      number: 205,
      url: 'https://github.com/QwenLM/qwen-code/pull/205',
      state: 'open',
      headRefName: 'feat/layer-2',
      baseRefName: 'stable',
    };
    const session = makeSession('s-ext', [stablePr]);
    const ctx = deriveSessionPrStackRetargetContext(
      [session],
      session,
      stablePr,
    );
    expect(ctx.isStackedTarget).toBe(false);
    expect(ctx.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(ctx.targetsOpenUpstreamPr).toBe(false);
  });

  it('clears upstream-merged-retarget once displayedPr baseRefName has moved to main', () => {
    const upstreamPr: DaemonSessionPrInfo = {
      number: 101,
      url: 'https://github.com/QwenLM/qwen-code/pull/101',
      state: 'merged',
      headRefName: 'feat/parent',
      baseRefName: 'main',
    };
    const staleChildPr: DaemonSessionPrInfo = {
      number: 102,
      url: 'https://github.com/QwenLM/qwen-code/pull/102',
      state: 'open',
      headRefName: 'feat/child',
      baseRefName: 'feat/parent',
    };
    const refreshedChildPr: DaemonSessionPrInfo = {
      ...staleChildPr,
      baseRefName: 'main',
    };
    const parent = makeSession('s-parent', [upstreamPr]);
    const child = makeSession('s-child', [staleChildPr]);

    const ctx = deriveSessionPrStackRetargetContext(
      [parent, child],
      child,
      refreshedChildPr,
    );
    expect(ctx.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(ctx.isStackedTarget).toBe(false);
  });

  it('validates branch names and builds safe manual sync prompts', () => {
    expect(isValidTargetBranchName('main')).toBe(true);
    expect(isValidTargetBranchName('release/2.0')).toBe(true);
    expect(isValidTargetBranchName('--evil')).toBe(false);
    expect(isValidTargetBranchName('feat..bar')).toBe(false);
    expect(isValidTargetBranchName('HEAD')).toBe(false);

    const prompt = buildManualRetargetSyncPrompt(
      {
        number: 102,
        url: 'https://github.com/QwenLM/qwen-code/pull/102',
        state: 'open',
        headRefName: 'feat/child',
        baseRefName: 'feat/parent',
      },
      'main',
      101,
    );
    expect(prompt).toContain('git status');
    expect(prompt).toContain('git fetch origin');
    expect(prompt).toContain('origin/main');
    const checksIndex = prompt.indexOf('4. Run the affected checks');
    const confirmIndex = prompt.indexOf(
      'Wait for explicit human confirmation before pushing or changing the PR base',
    );
    const retargetIndex = prompt.indexOf('retarget PR #102 to');
    expect(checksIndex).toBeGreaterThan(-1);
    expect(confirmIndex).toBeGreaterThan(checksIndex);
    expect(retargetIndex).toBeGreaterThan(confirmIndex);
    expect(prompt).toContain(
      'Do not force-push without explicit human approval',
    );
  });

  it('keeps prompt-safe branch names and drops unsafe shell refs', () => {
    const pr: DaemonSessionPrInfo = {
      number: 102,
      url: 'https://github.com/QwenLM/qwen-code/pull/102',
      state: 'open',
      headRefName: 'feat/child',
      baseRefName: 'feat/parent',
    };
    for (const branch of ['release@2026', 'fix/#123-typo']) {
      const prompt = buildManualRetargetSyncPrompt(pr, branch);
      expect(prompt).toContain(`\`${branch}\``);
      expect(prompt).toContain(`origin/${branch}`);
    }
    const unsafePrompt = buildManualRetargetSyncPrompt(
      pr,
      'fix/a`b$(agent-injected)',
    );
    expect(unsafePrompt).not.toContain('fix/a`b');
    expect(unsafePrompt).not.toContain('agent-injected');
    expect(unsafePrompt).toContain('repository default branch');
  });

  it('treats the resolved repository default branch as trunk when provided', () => {
    const promotionPr: DaemonSessionPrInfo = {
      number: 950,
      url: 'https://github.com/QwenLM/qwen-code/pull/950',
      state: 'merged',
      headRefName: 'stable',
      baseRefName: 'production',
    };
    const displayedPr: DaemonSessionPrInfo = {
      number: 951,
      url: 'https://github.com/QwenLM/qwen-code/pull/951',
      state: 'open',
      headRefName: 'feat/child',
      baseRefName: 'stable',
    };
    const promotion = makeSession('s-promotion', [promotionPr]);
    const displayed = makeSession('s-displayed', [displayedPr]);
    const sessions = [promotion, displayed];

    for (const trunkOptions of [
      'stable',
      { defaultBranch: 'stable' },
      { defaultBranch: 'origin/stable' },
    ] as const) {
      const ctx = deriveSessionPrStackRetargetContext(
        sessions,
        displayed,
        displayedPr,
        trunkOptions,
      );
      expect(ctx.isStackedTarget).toBe(false);
      expect(ctx.needsRetargetAfterUpstreamMerge).toBe(false);
      expect(ctx.recommendedBaseBranch).toBeUndefined();
    }
    const viaPrHelper = deriveSessionPrStackRetargetContextForPr(
      sessions,
      {
        number: displayedPr.number,
        url: displayedPr.url,
        headRefName: 'feat/child',
        baseRefName: 'stable',
        state: 'open',
      },
      { defaultBranch: 'stable' },
    );
    expect(viaPrHelper?.isStackedTarget).toBe(false);
  });

  it('does not match a trunk-base PR against a sibling merged main to production PR', () => {
    const promotionPr: DaemonSessionPrInfo = {
      number: 900,
      url: 'https://github.com/QwenLM/qwen-code/pull/900',
      state: 'merged',
      headRefName: 'main',
      baseRefName: 'production',
    };
    const displayedPr: DaemonSessionPrInfo = {
      number: 901,
      url: 'https://github.com/QwenLM/qwen-code/pull/901',
      state: 'open',
      headRefName: 'feat/x',
      baseRefName: 'main',
    };
    const promotion = makeSession('s-promotion', [promotionPr]);
    const displayed = makeSession('s-displayed', [displayedPr]);

    const ctx = deriveSessionPrStackRetargetContext(
      [promotion, displayed],
      displayed,
      displayedPr,
    );
    expect(ctx.isStackedTarget).toBe(false);
    expect(ctx.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(ctx.recommendedBaseBranch).toBeUndefined();
  });

  it('picks the lowest session id deterministically for an inferred upstream match', () => {
    const displayedPr: DaemonSessionPrInfo = {
      number: 910,
      url: 'https://github.com/QwenLM/qwen-code/pull/910',
      state: 'open',
      headRefName: 'feat/child',
      baseRefName: 'feat/x',
    };
    const makeMerged = (id: string, number: number, base: string) => {
      const pr: DaemonSessionPrInfo = {
        number,
        url: `https://github.com/QwenLM/qwen-code/pull/${number}`,
        state: 'merged',
        headRefName: 'feat/x',
        baseRefName: base,
      };
      return makeSession(id, [pr]);
    };
    const secondPr: DaemonSessionPrInfo = {
      number: 911,
      url: 'https://github.com/QwenLM/qwen-code/pull/911',
      state: 'open',
      headRefName: 'feat/secondary',
      baseRefName: 'main',
    };
    const displayed = makeSession('s-target', [displayedPr, secondPr]);
    const first = deriveSessionPrStackRetargetContext(
      [
        makeMerged('s-z', 920, 'staging'),
        makeMerged('s-a', 921, 'production'),
        displayed,
      ],
      displayed,
      displayedPr,
    );
    const reversed = deriveSessionPrStackRetargetContext(
      [
        displayed,
        makeMerged('s-a', 921, 'production'),
        makeMerged('s-z', 920, 'staging'),
      ],
      displayed,
      displayedPr,
    );
    expect(first.recommendedBaseBranch).toBe('production');
    expect(reversed.recommendedBaseBranch).toBe('production');
  });

  it('derives stack context for a PR outside session popovers preferring delivery bindings', () => {
    const parentPr: DaemonSessionPrInfo = {
      number: 101,
      url: 'https://github.com/QwenLM/qwen-code/pull/101',
      state: 'merged',
      headRefName: 'feat/parent',
      baseRefName: 'main',
    };
    const childPr: DaemonSessionPrInfo = {
      number: 102,
      url: 'https://github.com/QwenLM/qwen-code/pull/102',
      state: 'open',
      headRefName: 'feat/child',
      baseRefName: 'feat/parent',
    };
    const parent = makeSession('s-parent', [parentPr]);
    const review = makeSession('a-review', [{ ...childPr, source: 'review' }]);
    const delivery = makeSession('z-delivery', [
      { ...childPr, source: 'create' },
    ]);

    const ctx = deriveSessionPrStackRetargetContextForPr(
      [review, delivery, parent],
      {
        number: childPr.number,
        url: childPr.url,
        headRefName: 'feat/child',
        baseRefName: 'feat/parent',
        state: 'open',
      },
    );
    expect(ctx?.isStackedTarget).toBe(true);
    expect(ctx?.needsRetargetAfterUpstreamMerge).toBe(true);
  });

  it('does not infer a stack from trunk heads such as a merged main to main fork PR', () => {
    const mergedForkPr: DaemonSessionPrInfo = {
      number: 101,
      url: 'https://github.com/QwenLM/qwen-code/pull/101',
      state: 'merged',
      headRefName: 'main',
      baseRefName: 'main',
    };
    const childPr: DaemonSessionPrInfo = {
      number: 102,
      url: 'https://github.com/QwenLM/qwen-code/pull/102',
      state: 'open',
      headRefName: 'feat/child',
      baseRefName: 'main',
    };
    const fork = makeSession('s-fork', [mergedForkPr]);
    const child = makeSession('s-child', [childPr]);

    const ctx = deriveSessionPrStackRetargetContext(
      [fork, child],
      child,
      childPr,
    );
    expect(ctx.isStackedTarget).toBe(false);
    expect(ctx.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(ctx.targetsOpenUpstreamPr).toBe(false);
    expect(ctx.syncFollowUpPrompt).toBeUndefined();
  });

  it('keeps a cleared dependency declaration from reviving branch-name inference', () => {
    const upstreamPr: DaemonSessionPrInfo = {
      number: 101,
      url: 'https://github.com/QwenLM/qwen-code/pull/101',
      state: 'merged',
      headRefName: 'feat/parent',
      baseRefName: 'main',
    };
    const clearedChildPr = {
      number: 102,
      url: 'https://github.com/QwenLM/qwen-code/pull/102',
      state: 'open',
      headRefName: 'feat/child',
      baseRefName: 'feat/parent',
      dependsOnPrsUpdatedAt: '2026-12-31T00:00:00Z',
    } as DaemonSessionPrInfo;
    const parent = makeSession('s-parent', [upstreamPr]);
    const child = makeSession('s-child', [clearedChildPr]);

    const ctx = deriveSessionPrStackRetargetContext(
      [parent, child],
      child,
      clearedChildPr,
    );
    expect(ctx.isStackedTarget).toBe(false);
    expect(ctx.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(ctx.targetsOpenUpstreamPr).toBe(false);
  });
});
