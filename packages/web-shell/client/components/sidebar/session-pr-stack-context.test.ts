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
function pr(
  number: number,
  overrides: Partial<DaemonSessionPrInfo> = {},
): DaemonSessionPrInfo {
  return {
    number,
    url: `https://github.com/QwenLM/qwen-code/pull/${number}`,
    state: 'open',
    ...overrides,
  };
}
function makeSession(
  id: string,
  prs: DaemonSessionPrInfo[],
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/repo',
    displayName: `Session ${id}`,
    prs,
  } as DaemonSessionSummary;
}
function stackPair(upstreamState: 'open' | 'merged' = 'open') {
  const upstreamPr = pr(101, {
    state: upstreamState,
    headRefName: 'feat/parent',
    baseRefName: 'main',
  });
  const downstreamPr = pr(102, {
    headRefName: 'feat/child',
    baseRefName: 'feat/parent',
  });
  const parent = makeSession('s-parent', [upstreamPr]);
  const child = makeSession('s-child', [downstreamPr]);
  return { upstreamPr, downstreamPr, parent, child };
}
describe('session-pr-stack-context', () => {
  it('returns non-stacked context for ordinary trunk PRs with no downstream', () => {
    const solo = pr(10, { headRefName: 'feat/solo', baseRefName: 'main' });
    const session = makeSession('s1', [solo]);
    const ctx = deriveSessionPrStackRetargetContext([session], session, solo);
    expect(ctx.isStackedTarget).toBe(false);
    expect(ctx.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(ctx.targetsOpenUpstreamPr).toBe(false);
    expect(ctx.downstreamOpenPrs).toEqual([]);
  });
  it('detects upstream-merged-retarget on downstream PR and recommends upstream base branch', () => {
    const { downstreamPr, parent, child } = stackPair('merged');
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
  it('does not recommend or echo refs containing format characters', () => {
    const { upstreamPr, downstreamPr, parent, child } = stackPair('merged');
    upstreamPr.baseRefName = '\ufeffmain';
    const ctx = deriveSessionPrStackRetargetContext(
      [parent, child],
      child,
      downstreamPr,
    );
    expect(ctx.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(ctx.recommendedBaseBranch).toBeUndefined();
    expect(ctx.syncFollowUpPrompt).toBeUndefined();
    const unsafe = { ...downstreamPr, baseRefName: 'feat/\u200fparent' };
    const hint = deriveSessionPrStackRetargetContext(
      [parent, child],
      child,
      unsafe,
      'main',
    );
    expect(hint.baseRefName).toBeUndefined();
    expect(hint.isStackedTarget).toBe(false);
    expect(buildManualRetargetSyncPrompt(unsafe, '\ufeffmain')).not.toContain(
      'origin/main',
    );
  });
  it('does not match an upstream head containing a format character to the ordinary downstream base', () => {
    const { upstreamPr, downstreamPr, parent, child } = stackPair('merged');
    upstreamPr.headRefName = '\ufefffeat/parent';
    const childCtx = deriveSessionPrStackRetargetContext(
      [parent, child],
      child,
      downstreamPr,
      'main',
    );
    expect(childCtx.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(childCtx.recommendedBaseBranch).toBeUndefined();
    expect(childCtx.upstreamPr).toBeUndefined();
    const parentCtx = deriveSessionPrStackRetargetContext(
      [parent, child],
      parent,
      upstreamPr,
      'main',
    );
    expect(parentCtx.downstreamOpenPrs).toEqual([]);
  });
  it('does not infer a stack for an open child with an unsafe head even on a known upstream base', () => {
    const { parent, child, downstreamPr } = stackPair('open');
    const ctx = deriveSessionPrStackRetargetContext(
      [parent, child],
      child,
      { ...downstreamPr, headRefName: '\ufefffeat/child' },
      'main',
    );
    expect(ctx.targetsOpenUpstreamPr).toBe(false);
    expect(ctx.isStackedTarget).toBe(false);
    expect(ctx.upstreamPr).toBeUndefined();
  });
  it('does not infer a stack from an empty head sentinel', () => {
    const { parent, child, downstreamPr } = stackPair('open');
    const ctx = deriveSessionPrStackRetargetContext(
      [parent, child],
      child,
      { ...downstreamPr, headRefName: '' },
      'main',
    );
    expect(ctx.targetsOpenUpstreamPr).toBe(false);
    expect(ctx.isStackedTarget).toBe(false);
    expect(ctx.upstreamPr).toBeUndefined();
  });
  it('keeps an explicit empty head sentinel when the catalog holds the PR', () => {
    const parent = makeSession('parent', [
      pr(101, {
        state: 'merged',
        headRefName: 'feat/parent',
        baseRefName: 'main',
      }),
    ]);
    const child = makeSession('child', [
      pr(102, { headRefName: 'feat/child', baseRefName: 'feat/parent' }),
    ]);
    const ctx = deriveSessionPrStackRetargetContextForPr(
      [parent, child],
      {
        number: 102,
        url: child.prs![0]!.url,
        headRefName: '',
        baseRefName: 'feat/parent',
        state: 'open',
      },
      'main',
    );
    expect(ctx?.targetsOpenUpstreamPr).toBe(false);
    expect(ctx?.isStackedTarget).toBe(false);
    expect(ctx?.upstreamPr).toBeUndefined();
  });
  it('detects open upstream target and lists open downstream PRs', () => {
    const { upstreamPr, downstreamPr, parent, child } = stackPair('open');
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
  it('does not flag ordinary PRs on non-main default branches or refreshed bases', () => {
    const stablePr = pr(205, {
      headRefName: 'feat/layer-2',
      baseRefName: 'stable',
    });
    const stable = makeSession('s-ext', [stablePr]);
    const stableCtx = deriveSessionPrStackRetargetContext(
      [stable],
      stable,
      stablePr,
    );
    expect(stableCtx.isStackedTarget).toBe(false);
    expect(stableCtx.targetsOpenUpstreamPr).toBe(false);
    const { downstreamPr, parent, child } = stackPair('merged');
    const refreshed = { ...downstreamPr, baseRefName: 'main' };
    const ctx = deriveSessionPrStackRetargetContext(
      [parent, child],
      child,
      refreshed,
    );
    expect(ctx.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(ctx.isStackedTarget).toBe(false);
  });
  it('validates branches and builds an ordered manual sync prompt', () => {
    for (const valid of [
      'main',
      'release/2.0',
      '功能/中文',
      'fix/\u2764\ufe0f',
      'fix/1\ufe0f\u20e3',
      'fix/\u{1F44D}\u{1F3FD}\ufe0f',
    ]) {
      expect({ valid, ok: isValidTargetBranchName(valid) }).toEqual({
        valid,
        ok: true,
      });
    }
    for (const invalid of [
      '--evil',
      'feat..bar',
      'HEAD',
      '\ufeffmain',
      'feat/\u00adsoft',
      'feat/\u200eltr',
      'feat/\u200frtl',
      'feat/\u206fcontrol',
      'feat/\u{e0001}tag',
      'feat/\u3164hangul',
      'feat/\u034fcgj',
      'feat/\ufe0fvs',
      'feat/\ud800child',
      'feat bar',
      'feat\nbar',
      'feat\u0000bar',
      '\u00a0main',
      'main\u00a0',
      ' \u00a0main',
      'main\u3000 ',
    ]) {
      expect({ invalid, ok: isValidTargetBranchName(invalid) }).toEqual({
        invalid,
        ok: false,
      });
    }
    const prompt = buildManualRetargetSyncPrompt(
      pr(102, { headRefName: 'feat/child', baseRefName: 'feat/parent' }),
      'main',
      101,
    );
    expect(prompt).toContain('git status');
    expect(prompt).toContain('git fetch origin');
    expect(prompt).toContain('origin/main');
    const checks = prompt.indexOf('4. Run the affected checks');
    const confirm = prompt.indexOf(
      'Wait for explicit human confirmation before pushing or changing the PR base',
    );
    const retarget = prompt.indexOf('retarget PR #102 to');
    expect(checks).toBeGreaterThan(-1);
    expect(confirm).toBeGreaterThan(checks);
    expect(retarget).toBeGreaterThan(confirm);
    expect(prompt).toContain(
      'Do not force-push without explicit human approval',
    );
  });
  it('keeps prompt-safe branch names and drops unsafe shell refs', () => {
    const target = pr(102, {
      headRefName: 'feat/child',
      baseRefName: 'feat/parent',
    });
    for (const branch of ['release@2026', 'fix/#123-typo']) {
      const prompt = buildManualRetargetSyncPrompt(target, branch);
      expect(prompt).toContain(`\`${branch}\``);
      expect(prompt).toContain(`origin/${branch}`);
    }
    const unsafe = buildManualRetargetSyncPrompt(
      target,
      'fix/a`b$(agent-injected)',
    );
    expect(unsafe).not.toContain('fix/a`b');
    expect(unsafe).not.toContain('agent-injected');
    expect(unsafe).toContain('repository default branch');
    for (const invalid of ['feat/a..b', 'feat/a.lock', '#42']) {
      const prompt = buildManualRetargetSyncPrompt(target, invalid);
      expect(prompt).not.toContain(invalid);
      expect(prompt).toContain('repository default branch');
    }
    const originPrompt = buildManualRetargetSyncPrompt(
      pr(5, {
        headRefName: 'feat/x',
        baseRefName: 'origin/feat/parent',
        state: 'open',
      }),
      'origin/main',
    );
    expect(originPrompt).not.toContain('origin/origin/');
  });
  it('treats the resolved repository default branch as trunk when provided', () => {
    const promotionPr = pr(950, {
      state: 'merged',
      headRefName: 'stable',
      baseRefName: 'production',
    });
    const displayedPr = pr(951, {
      headRefName: 'feat/child',
      baseRefName: 'stable',
    });
    const sessions = [
      makeSession('s-promotion', [promotionPr]),
      makeSession('s-displayed', [displayedPr]),
    ];
    const displayed = sessions[1]!;
    for (const opts of [
      'stable',
      { defaultBranch: 'stable' },
      { defaultBranch: 'origin/stable' },
    ] as const) {
      const ctx = deriveSessionPrStackRetargetContext(
        sessions,
        displayed,
        displayedPr,
        opts,
      );
      expect(ctx.isStackedTarget).toBe(false);
      expect(ctx.needsRetargetAfterUpstreamMerge).toBe(false);
      expect(ctx.recommendedBaseBranch).toBeUndefined();
    }
    const viaPr = deriveSessionPrStackRetargetContextForPr(
      sessions,
      {
        number: 951,
        url: displayedPr.url,
        headRefName: 'feat/child',
        baseRefName: 'stable',
        state: 'open',
      },
      { defaultBranch: 'stable' },
    );
    expect(viaPr?.isStackedTarget).toBe(false);
    expect(
      deriveSessionPrStackRetargetContext(sessions, displayed, displayedPr)
        .isStackedTarget,
    ).toBe(false);
    const stagingPr = pr(954, {
      state: 'merged',
      headRefName: 'staging',
      baseRefName: 'main',
    });
    const stagingDisplayedPr = pr(955, {
      headRefName: 'feat/child',
      baseRefName: 'staging',
    });
    const stagingDisplayed = makeSession('s-stage', [stagingDisplayedPr]);
    const stagingCtx = deriveSessionPrStackRetargetContext(
      [makeSession('s-staging', [stagingPr]), stagingDisplayed],
      stagingDisplayed,
      stagingDisplayedPr,
      { defaultBranch: 'main' },
    );
    expect(stagingCtx.needsRetargetAfterUpstreamMerge).toBe(true);
  });
  it('does not match a trunk-base PR against merged promotion or fork PRs', () => {
    for (const promotion of [
      pr(900, {
        state: 'merged',
        headRefName: 'main',
        baseRefName: 'production',
      }),
      pr(901, {
        state: 'merged',
        headRefName: 'main',
        baseRefName: 'main',
      }),
      pr(903, {
        state: 'merged',
        headRefName: 'develop',
        baseRefName: 'production',
      }),
    ]) {
      const displayedPr = pr(902, {
        headRefName: 'feat/x',
        baseRefName: promotion.headRefName,
      });
      const displayed = makeSession('s-displayed', [displayedPr]);
      const ctx = deriveSessionPrStackRetargetContext(
        [makeSession('s-promotion', [promotion]), displayed],
        displayed,
        displayedPr,
      );
      expect(ctx.isStackedTarget).toBe(false);
      expect(ctx.recommendedBaseBranch).toBeUndefined();
    }
  });
  it('never chooses a retarget destination by session id for a secondary PR', () => {
    const displayedPr = pr(910, {
      headRefName: 'feat/child',
      baseRefName: 'feat/x',
    });
    const merged = (id: string, number: number, base: string) =>
      makeSession(id, [
        pr(number, {
          state: 'merged',
          headRefName: 'feat/x',
          baseRefName: base,
        }),
      ]);
    const displayed = makeSession('s-target', [
      displayedPr,
      pr(911, { headRefName: 'feat/secondary', baseRefName: 'main' }),
    ]);
    const run = (sessions: DaemonSessionSummary[]) =>
      deriveSessionPrStackRetargetContext(sessions, displayed, displayedPr);
    const z = merged('s-z', 920, 'staging');
    const a = merged('s-a', 921, 'production');
    for (const page of [
      [z, a, displayed],
      [displayed, a, z],
    ]) {
      const context = run(page);
      expect(context.needsRetargetAfterUpstreamMerge).toBe(false);
      expect(context.recommendedBaseBranch).toBeUndefined();
      expect(context.syncFollowUpPrompt).toBeUndefined();
    }
    expect(run([z, displayed]).recommendedBaseBranch).toBe('staging');
    expect(run([a, displayed]).recommendedBaseBranch).toBe('production');
  });
  it('keeps the first upstream in a catalog larger than the history limit', () => {
    const { parent, child, downstreamPr } = stackPair();
    const others = Array.from({ length: 99 }, (_, i) =>
      makeSession(`other-${i}`, [pr(200 + i)]),
    );
    const ctx = deriveSessionPrStackRetargetContextForPr(
      [parent, child, ...others],
      downstreamPr,
      'main',
    );
    expect(ctx?.targetsOpenUpstreamPr).toBe(true);
    expect(ctx?.upstreamPr?.number).toBe(101);
    const lruParent = {
      ...makeSession('s-lru-parent', [
        pr(101, {
          state: 'merged',
          headRefName: 'feat/parent',
          baseRefName: 'main',
        }),
      ]),
      workspaceCwd: '/lru',
    };
    const lruChild = {
      ...makeSession('s-lru-child', [pr(102, { baseRefName: 'feat/parent' })]),
      workspaceCwd: '/lru',
    };
    deriveSessionPrStackRetargetContextForPr(
      [lruParent, lruChild],
      {
        number: 102,
        url: 'https://github.com/QwenLM/qwen-code/pull/102',
        headRefName: 'feat/child',
        baseRefName: 'feat/parent',
        state: 'open',
      },
      { defaultBranch: 'main' },
    );
    for (let i = 0; i < 105; i += 1) {
      deriveSessionPrStackRetargetContextForPr(
        [
          {
            ...makeSession(`prless-${i}`, []),
            workspaceCwd: '/lru',
          },
        ],
        {
          number: 300 + i,
          url: `https://github.com/QwenLM/qwen-code/pull/${300 + i}`,
          headRefName: 'feat/x',
          baseRefName: 'main',
          state: 'open',
        },
        { defaultBranch: 'main' },
      );
    }
    expect(
      deriveSessionPrStackRetargetContextForPr([lruChild], {
        number: 102,
        url: 'https://github.com/QwenLM/qwen-code/pull/102',
        headRefName: 'feat/child',
        baseRefName: 'feat/parent',
        state: 'open',
      })?.upstreamPr?.number,
    ).toBe(101);
  });
  it('derives stack context for a PR outside popovers preferring delivery bindings', () => {
    const { downstreamPr, parent } = stackPair('merged');
    const review = makeSession('a-review', [
      { ...downstreamPr, source: 'review' },
    ]);
    const delivery = makeSession('z-delivery', [
      { ...downstreamPr, source: 'create' },
    ]);
    const ctx = deriveSessionPrStackRetargetContextForPr(
      [review, delivery, parent],
      {
        number: 102,
        url: downstreamPr.url,
        headRefName: 'feat/child',
        baseRefName: 'feat/parent',
        state: 'open',
      },
    );
    expect(ctx?.isStackedTarget).toBe(true);
    expect(ctx?.needsRetargetAfterUpstreamMerge).toBe(true);
    const unbound = deriveSessionPrStackRetargetContextForPr([parent], {
      number: 109,
      url: 'https://github.com/QwenLM/qwen-code/pull/109',
      headRefName: 'feat/other',
      baseRefName: 'feat/parent',
      state: 'open',
    });
    expect(unbound?.needsRetargetAfterUpstreamMerge).toBe(true);
    const absentCtx = deriveSessionPrStackRetargetContextForPr(
      [makeSession('s-only-child', [pr(110, { baseRefName: 'feat/parent' })])],
      {
        number: 110,
        url: 'https://github.com/QwenLM/qwen-code/pull/110',
        headRefName: 'feat/child',
        baseRefName: 'feat/parent',
        state: 'open',
      },
      { defaultBranch: 'main' },
    );
    expect(absentCtx?.needsRetargetAfterUpstreamMerge).toBe(true);
    expect(absentCtx?.upstreamPr?.number).toBe(101);
  });
  it('falls back to non-default base without upstream and normalizes recommended base', () => {
    const child = pr(110, {
      headRefName: 'feat/child',
      baseRefName: 'feat/parent',
    });
    const childSession = makeSession('s-child-only', [child]);
    expect(
      deriveSessionPrStackRetargetContext([], childSession, child, {
        defaultBranch: 'main',
      }),
    ).toMatchObject({ isStackedTarget: true, targetsNonDefaultBranch: true });
    for (const branch of ['production', 'release/1.0']) {
      const parent = makeSession('s-parent', [
        pr(101, { headRefName: branch, baseRefName: 'main' }),
      ]);
      const downstream = pr(102, { baseRefName: branch });
      const target = makeSession('s-child', [downstream]);
      expect(
        deriveSessionPrStackRetargetContext(
          [parent, target],
          target,
          downstream,
        ),
      ).toMatchObject({ isStackedTarget: false, targetsOpenUpstreamPr: false });
    }
    const parent = makeSession('s-parent', [
      pr(101, {
        state: 'merged',
        headRefName: 'feat/parent',
        baseRefName: 'origin/main',
      }),
    ]);
    const downstream = pr(102, { baseRefName: 'feat/parent' });
    const target = makeSession('s-child', [downstream]);
    expect(
      deriveSessionPrStackRetargetContext([parent, target], target, downstream)
        .recommendedBaseBranch,
    ).toBe('main');
  });
  it('keeps a cleared dependency declaration from reviving branch-name inference', () => {
    const { parent } = stackPair('merged');
    const cleared = {
      ...pr(102, { headRefName: 'feat/child', baseRefName: 'feat/parent' }),
      dependsOnPrsUpdatedAt: '2026-12-31T00:00:00Z',
    } as DaemonSessionPrInfo;
    const child = makeSession('s-child', [cleared]);
    const ctx = deriveSessionPrStackRetargetContext(
      [parent, child],
      child,
      cleared,
    );
    expect(ctx.isStackedTarget).toBe(false);
    expect(ctx.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(ctx.targetsOpenUpstreamPr).toBe(false);
  });

  it('does not recommend retargeting a PR onto its own head branch', () => {
    const { parent } = stackPair('merged');
    const selfHead = pr(102, {
      headRefName: 'main',
      baseRefName: 'feat/parent',
    });
    const child = makeSession('s-child', [selfHead]);
    const ctx = deriveSessionPrStackRetargetContext(
      [parent, child],
      child,
      selfHead,
      { defaultBranch: 'main' },
    );
    expect(ctx.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(ctx.recommendedBaseBranch).toBeUndefined();
    expect(ctx.syncFollowUpPrompt).toBeUndefined();
  });

  it('does not infer an upstream from a session whose matching PR has conflicting snapshots', () => {
    const parentPr = pr(101, {
      state: 'merged',
      headRefName: 'feat/parent',
      baseRefName: 'main',
    });
    const parent = makeSession('s-parent', [
      parentPr,
      { ...parentPr, state: 'open', headRefName: 'feat/other' },
    ]);
    const displayedPr = pr(102, {
      headRefName: 'feat/child',
      baseRefName: 'feat/parent',
    });
    const child = makeSession('s-child', [
      displayedPr,
      pr(103, { headRefName: 'feat/sibling', baseRefName: 'main' }),
    ]);
    const ctx = deriveSessionPrStackRetargetContext(
      [parent, child],
      child,
      displayedPr,
      { defaultBranch: 'main' },
    );
    expect(ctx.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(ctx.recommendedBaseBranch).toBeUndefined();
    expect(ctx.syncFollowUpPrompt).toBeUndefined();
  });

  it('does not select a second candidate when another matching candidate has conflicting snapshots', () => {
    const mergedParent = pr(201, {
      state: 'merged',
      headRefName: 'feat/parent',
      baseRefName: 'main',
    });
    const conflicting = makeSession('s-conflict', [
      mergedParent,
      { ...mergedParent, state: 'open', headRefName: 'feat/other' },
    ]);
    const clean = makeSession('s-clean', [
      pr(202, {
        state: 'merged',
        headRefName: 'feat/parent',
        baseRefName: 'other',
      }),
    ]);
    const displayedPr = pr(203, {
      headRefName: 'feat/child',
      baseRefName: 'feat/parent',
    });
    const child = makeSession('s-child', [
      displayedPr,
      pr(204, { headRefName: 'feat/sibling', baseRefName: 'main' }),
    ]);
    const ctx = deriveSessionPrStackRetargetContext(
      [conflicting, clean, child],
      child,
      displayedPr,
      { defaultBranch: 'main' },
    );
    expect(ctx.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(ctx.recommendedBaseBranch).toBeUndefined();
    expect(ctx.syncFollowUpPrompt).toBeUndefined();
  });

  it('does not infer an upstream from conflicting snapshots split across sessions', () => {
    const parentPr = pr(301, {
      state: 'merged',
      headRefName: 'feat/parent',
      baseRefName: 'main',
    });
    const displayedPr = pr(302, {
      headRefName: 'feat/child',
      baseRefName: 'feat/parent',
    });
    const child = makeSession('s-child', [
      displayedPr,
      pr(303, { headRefName: 'feat/sibling', baseRefName: 'main' }),
    ]);
    const ctx = deriveSessionPrStackRetargetContext(
      [
        makeSession('s-a', [parentPr]),
        makeSession('s-b', [
          { ...parentPr, state: 'open', headRefName: 'feat/other' },
        ]),
        child,
      ],
      child,
      displayedPr,
      { defaultBranch: 'main' },
    );
    expect(ctx.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(ctx.recommendedBaseBranch).toBeUndefined();
    expect(ctx.syncFollowUpPrompt).toBeUndefined();
  });

  it('does not recommend a retarget when the upstream chain cycles back to the target', () => {
    const parent = {
      ...makeSession('s-parent', [
        pr(401, {
          state: 'merged',
          headRefName: 'feat/parent',
          baseRefName: 'main',
        }),
      ]),
      dependsOnSessionIds: ['s-child'],
    } as DaemonSessionSummary;
    const displayedPr = pr(402, {
      headRefName: 'feat/child',
      baseRefName: 'feat/parent',
    });
    const child = makeSession('s-child', [displayedPr]);
    const ctx = deriveSessionPrStackRetargetContext(
      [parent, child],
      child,
      displayedPr,
      { defaultBranch: 'main' },
    );
    expect(ctx.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(ctx.recommendedBaseBranch).toBeUndefined();
    expect(ctx.syncFollowUpPrompt).toBeUndefined();
  });

  it('does not recommend retargeting to a parent PR from another repository on a Git branch match', () => {
    const parent = {
      ...makeSession('s-parent', [
        pr(501, {
          state: 'merged',
          headRefName: 'feat/parent',
          baseRefName: 'main',
          url: 'https://github.com/other/widgets/pull/501',
        }),
      ]),
      branch: { name: 'feat/parent', baseBranch: 'main' },
    } as DaemonSessionSummary;
    const displayedPr = pr(502, {
      headRefName: 'feat/child',
      baseRefName: 'feat/parent',
    });
    const child = {
      ...makeSession('s-child', [displayedPr]),
      branch: { name: 'feat/child', baseBranch: 'feat/parent' },
    } as DaemonSessionSummary;
    const ctx = deriveSessionPrStackRetargetContext(
      [parent, child],
      child,
      displayedPr,
      { defaultBranch: 'main' },
    );
    expect(ctx.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(ctx.recommendedBaseBranch).toBeUndefined();
    expect(ctx.syncFollowUpPrompt).toBeUndefined();
  });

  it.each(['a', 'z'])(
    'does not fall back to retargeting when any matching upstream session cycles back (%s)',
    (id) => {
      const parentPr = pr(601, {
        state: 'merged',
        headRefName: 'feat/parent',
        baseRefName: 'release',
      });
      const cleanHolder = makeSession('m', [parentPr]);
      const cycleHolder = {
        ...makeSession(id, [parentPr]),
        dependsOnSessionIds: ['s-child'],
      } as DaemonSessionSummary;
      const displayedPr = pr(602, {
        headRefName: 'feat/child',
        baseRefName: 'feat/parent',
      });
      const child = makeSession('s-child', [
        displayedPr,
        pr(603, { headRefName: 'feat/sibling', baseRefName: 'main' }),
      ]);
      const ctx = deriveSessionPrStackRetargetContext(
        [cleanHolder, cycleHolder, child],
        child,
        displayedPr,
        { defaultBranch: 'main' },
      );
      expect(ctx.needsRetargetAfterUpstreamMerge).toBe(false);
      expect(ctx.recommendedBaseBranch).toBeUndefined();
      expect(ctx.syncFollowUpPrompt).toBeUndefined();
    },
  );

  it('does not fall back to retargeting when the upstream has no destination base', () => {
    const parent = makeSession('s-parent', [
      pr(701, { state: 'merged', headRefName: 'feat/parent' }),
    ]);
    const displayedPr = pr(702, {
      headRefName: 'feat/child',
      baseRefName: 'feat/parent',
    });
    const child = makeSession('s-child', [
      displayedPr,
      pr(703, { headRefName: 'feat/sibling', baseRefName: 'main' }),
    ]);
    const ctx = deriveSessionPrStackRetargetContext(
      [parent, child],
      child,
      displayedPr,
      { defaultBranch: 'main' },
    );
    expect(ctx.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(ctx.recommendedBaseBranch).toBeUndefined();
    expect(ctx.syncFollowUpPrompt).toBeUndefined();
  });

  it('keeps an open upstream cue when the fallback candidate cycles back to the target', () => {
    const parent = {
      ...makeSession('s-parent', [
        pr(801, { headRefName: 'feat/parent', baseRefName: 'main' }),
      ]),
      dependsOnSessionIds: ['s-child'],
    } as DaemonSessionSummary;
    const displayedPr = pr(802, {
      headRefName: 'feat/child',
      baseRefName: 'feat/parent',
    });
    const child = makeSession('s-child', [
      displayedPr,
      pr(803, { headRefName: 'feat/sibling', baseRefName: 'main' }),
    ]);
    const ctx = deriveSessionPrStackRetargetContext(
      [parent, child],
      child,
      displayedPr,
      { defaultBranch: 'main' },
    );
    expect(ctx.targetsOpenUpstreamPr).toBe(true);
  });

  it('lets live delivery snapshots supersede stale remembered snapshots for the same PR', () => {
    const workspaceCwd = '/remembered-supersede';
    const staleParentPr = pr(101, {
      state: 'merged',
      headRefName: 'stable',
      baseRefName: 'production',
    });
    const unrelatedPr = pr(205, {
      state: 'merged',
      headRefName: 'feat/other-parent',
      baseRefName: 'main',
    });
    const staleParent = {
      ...makeSession('s-stale-parent', [staleParentPr, unrelatedPr]),
      workspaceCwd,
    };
    deriveSessionPrStackRetargetContextForPr([staleParent], {
      number: staleParentPr.number,
      url: staleParentPr.url,
      headRefName: staleParentPr.headRefName,
      baseRefName: staleParentPr.baseRefName,
      state: staleParentPr.state,
    });
    const { parent, child, downstreamPr } = stackPair();
    const ctx = deriveSessionPrStackRetargetContextForPr(
      [
        { ...parent, workspaceCwd },
        { ...child, workspaceCwd },
      ],
      {
        number: downstreamPr.number,
        url: downstreamPr.url,
        headRefName: downstreamPr.headRefName,
        baseRefName: downstreamPr.baseRefName,
        state: downstreamPr.state,
      },
      { defaultBranch: 'main' },
    );
    expect(ctx?.targetsOpenUpstreamPr).toBe(true);
    expect(ctx?.upstreamPr?.number).toBe(101);
    const otherChild = {
      ...makeSession('s-other-child', [
        pr(206, {
          headRefName: 'feat/other-child',
          baseRefName: 'feat/other-parent',
        }),
      ]),
      workspaceCwd,
    };
    const otherCtx = deriveSessionPrStackRetargetContextForPr(
      [otherChild],
      {
        number: 206,
        url: 'https://github.com/QwenLM/qwen-code/pull/206',
        headRefName: 'feat/other-child',
        baseRefName: 'feat/other-parent',
        state: 'open',
      },
      { defaultBranch: 'main' },
    );
    expect(otherCtx?.needsRetargetAfterUpstreamMerge).toBe(true);
    expect(otherCtx?.upstreamPr?.number).toBe(205);
  });

  it('does not let a live review binding evict a remembered delivery snapshot for the same PR', () => {
    const workspaceCwd = '/remembered-review-preserves-delivery';
    const { parent, child, upstreamPr, downstreamPr } = stackPair('merged');
    deriveSessionPrStackRetargetContextForPr(
      [
        { ...parent, workspaceCwd },
        { ...child, workspaceCwd },
      ],
      {
        number: downstreamPr.number,
        url: downstreamPr.url,
        headRefName: downstreamPr.headRefName,
        baseRefName: downstreamPr.baseRefName,
        state: downstreamPr.state,
      },
      { defaultBranch: 'main' },
    );
    const reviewSession = {
      ...makeSession('s-review-only', [
        { ...upstreamPr, source: 'review', role: 'review' },
      ]),
      workspaceCwd,
    };
    const ctx = deriveSessionPrStackRetargetContextForPr(
      [reviewSession, { ...child, workspaceCwd }],
      {
        number: downstreamPr.number,
        url: downstreamPr.url,
        headRefName: downstreamPr.headRefName,
        baseRefName: downstreamPr.baseRefName,
        state: downstreamPr.state,
      },
      { defaultBranch: 'main' },
    );
    expect(ctx?.needsRetargetAfterUpstreamMerge).toBe(true);
    expect(ctx?.upstreamPr?.number).toBe(101);
  });

  it('still blocks upstream inference when two live sessions hold conflicting snapshots for the same PR', () => {
    const workspaceCwd = '/live-conflict-preserved';
    const { parent, child, downstreamPr } = stackPair();
    const conflictingLiveParent = {
      ...makeSession('s-conflicting-live-parent', [
        pr(101, {
          state: 'merged',
          headRefName: 'stable',
          baseRefName: 'production',
        }),
      ]),
      workspaceCwd,
    };
    const ctx = deriveSessionPrStackRetargetContextForPr(
      [
        { ...parent, workspaceCwd },
        conflictingLiveParent,
        { ...child, workspaceCwd },
      ],
      {
        number: downstreamPr.number,
        url: downstreamPr.url,
        headRefName: downstreamPr.headRefName,
        baseRefName: downstreamPr.baseRefName,
        state: downstreamPr.state,
      },
      { defaultBranch: 'main' },
    );
    expect(ctx?.targetsOpenUpstreamPr).toBe(false);
    expect(ctx?.needsRetargetAfterUpstreamMerge).toBe(false);
    expect(ctx?.upstreamPr).toBeUndefined();
  });
});
