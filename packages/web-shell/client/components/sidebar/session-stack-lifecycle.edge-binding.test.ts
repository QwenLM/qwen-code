/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildStackSyncFollowUpPrompt,
  collectStackDownstream,
  deriveStackLifecycle,
  type StackPrInfo,
  type StackSession,
} from './session-stack-lifecycle';

const EDGE_SHA = '1234567890abcdef1234567890abcdef12345678';
const OTHER_SHA = 'fedcba0987654321fedcba0987654321fedcba09';
const OBSERVED_AT = '2026-12-13T00:00:00Z';

function pr(number: number, overrides: Partial<StackPrInfo> = {}): StackPrInfo {
  return {
    number,
    url: `https://github.com/acme/widgets/pull/${number}`,
    state: 'open',
    ...overrides,
  };
}

function session(
  sessionId: string,
  overrides: Partial<StackSession> = {},
): StackSession {
  return { sessionId, workspaceCwd: '/repo', ...overrides };
}

/**
 * Upstream holds the edge binding #11 (`feat/up`) plus a newer open PR #12 on an
 * unrelated branch. The downstream is cut from `feat/up` at #11's head.
 */
function twoOpenBindings() {
  const upstream = session('up', {
    displayName: 'Upstream slice',
    worktree: { slug: 'up', path: '/wt/up', branch: 'feat/other' },
    prs: [
      pr(11, {
        headRefName: 'feat/up',
        baseRefName: 'main',
        activity: { observedAt: OBSERVED_AT, headSha: EDGE_SHA },
      }),
      pr(12, {
        headRefName: 'feat/other',
        baseRefName: 'main',
        activity: {
          observedAt: OBSERVED_AT,
          headSha: OTHER_SHA,
          checks: 'failing',
        },
      }),
    ],
  });
  const target = session('down', {
    displayName: 'Downstream slice',
    worktree: {
      slug: 'down',
      path: '/wt/down',
      branch: 'feat/down',
      baseBranch: 'feat/up',
      baseCommit: EDGE_SHA,
    },
    prs: [pr(21, { headRefName: 'feat/down', baseRefName: 'feat/up' })],
  });
  return { upstream, target, sessions: [upstream, target] };
}

describe('the edge binding drives the verdict', () => {
  it('reports up-to-date when the matched binding head equals the base', () => {
    const { target, sessions } = twoOpenBindings();

    const lifecycle = deriveStackLifecycle(sessions, target);

    expect(lifecycle?.state).toBe('up-to-date');
    expect(lifecycle?.upstreamPr?.number).toBe(11);
    expect(lifecycle?.upstreamHeadSha).toBe(EDGE_SHA);
  });

  it('never names the unrelated branch in the follow-up', () => {
    const { target, sessions } = twoOpenBindings();
    const lifecycle = deriveStackLifecycle(sessions, target)!;

    const prompt = buildStackSyncFollowUpPrompt(lifecycle, target);

    // Up to date has no sync action at all; had the newer open PR driven the
    // verdict this would be a stale prompt naming `feat/other`.
    expect(prompt).toBeUndefined();
    expect(lifecycle.upstreamPr?.headRefName).toBe('feat/up');
    expect(lifecycle.targetPr?.baseRefName).toBe('feat/up');
  });

  it('takes blockers from the matched binding, not the unrelated PR', () => {
    const { upstream, target, sessions } = twoOpenBindings();

    expect(deriveStackLifecycle(sessions, target)?.blockedReasons).toEqual([]);
    expect(collectStackDownstream(sessions, upstream)).toEqual([]);
  });
});

describe('the merged prompt matches the downstream it addresses', () => {
  function mergedUpstream(target: StackSession) {
    const upstream = session('up', {
      worktree: { slug: 'up', path: '/wt/up', branch: 'feat/up' },
      prs: [
        pr(11, {
          headRefName: 'feat/up',
          baseRefName: 'main',
          state: 'merged',
          activity: { observedAt: OBSERVED_AT, headSha: EDGE_SHA },
        }),
      ],
    });
    return { upstream, sessions: [upstream, target] };
  }

  it('asks a PR-less downstream to rebase only', () => {
    const target = session('down', {
      worktree: {
        slug: 'down',
        path: '/wt/down',
        branch: 'feat/down',
        baseBranch: 'feat/up',
        baseCommit: OTHER_SHA,
      },
    });
    const { sessions } = mergedUpstream(target);

    const lifecycle = deriveStackLifecycle(sessions, target)!;
    expect(lifecycle.state).toBe('upstream-merged-retarget');
    expect(lifecycle.targetPr).toBeUndefined();
    const prompt = buildStackSyncFollowUpPrompt(lifecycle, target)!;

    expect(prompt).toContain('Rebase this branch onto origin/main');
    expect(prompt).not.toContain('retarget');
  });

  it('still asks a downstream with a PR to retarget it', () => {
    const target = session('down', {
      worktree: {
        slug: 'down',
        path: '/wt/down',
        branch: 'feat/down',
        baseBranch: 'feat/up',
        baseCommit: OTHER_SHA,
      },
      prs: [pr(21, { headRefName: 'feat/down', baseRefName: 'feat/up' })],
    });
    const { sessions } = mergedUpstream(target);

    const lifecycle = deriveStackLifecycle(sessions, target)!;
    const prompt = buildStackSyncFollowUpPrompt(lifecycle, target)!;

    expect(prompt).toContain(
      "Rebase this branch onto origin/main, then retarget this PR's base to main.",
    );
  });
});
