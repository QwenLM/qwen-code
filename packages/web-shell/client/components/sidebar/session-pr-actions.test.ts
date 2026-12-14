// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { renderHook } from '@testing-library/react';
import type { DaemonClient, DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { describe, expect, it, vi } from 'vitest';
import {
  SESSION_PR_ACTIONS_FEATURE,
  canPerformSessionPrActions,
  createSessionPrActions,
  useSessionPrActionsFactory,
} from './session-pr-actions';
import type { SessionPrWorkspaceScope } from './session-pr-refresh';

function makeClient() {
  const updateSessionPrBranch = vi.fn(async () => ({
    updated: true,
    message: 'Updating pull request branch.',
    pr: {
      number: 42,
      url: 'https://github.com/QwenLM/qwen-code/pull/42',
      state: 'open' as const,
      activity: {
        observedAt: '2026-12-13T12:00:00Z',
        headSha: 'c'.repeat(40),
        mergeStateStatus: 'clean' as const,
      },
    },
  }));
  const listSessionPrBlockingReviews = vi.fn(async () => ({
    state: 'open' as const,
    headSha: 'b'.repeat(40),
    viewerLogin: 'wenshao',
    reviews: [],
  }));
  const dismissSessionPrReview = vi.fn(async () => ({
    dismissed: true,
    reviewId: '6311345541',
  }));
  const workspaceByCwd = vi.fn(() => ({
    updateSessionPrBranch,
    listSessionPrBlockingReviews,
    dismissSessionPrReview,
  }));
  return {
    client: { workspaceByCwd } as unknown as Pick<
      DaemonClient,
      'workspaceByCwd'
    >,
    workspaceByCwd,
    updateSessionPrBranch,
    listSessionPrBlockingReviews,
    dismissSessionPrReview,
  };
}

const openPr: DaemonSessionPrInfo = {
  number: 42,
  url: 'https://github.com/QwenLM/qwen-code/pull/42',
  state: 'open',
  activity: {
    observedAt: '2026-12-13T11:00:00Z',
    headSha: 'a'.repeat(40),
    mergeStateStatus: 'behind',
    reviewDecision: 'changes_requested',
  },
};

describe('session-pr-actions', () => {
  it('canPerformSessionPrActions accepts open GitHub/GHE PR URLs and rejects terminal or non-GitHub URLs', () => {
    expect(canPerformSessionPrActions(openPr)).toBe(true);
    expect(
      canPerformSessionPrActions({
        number: 7,
        url: 'https://ghe.example.com:8443/org/repo/pull/7/files',
      }),
    ).toBe(true);
    expect(canPerformSessionPrActions({ ...openPr, state: 'merged' })).toBe(
      false,
    );
    expect(canPerformSessionPrActions({ ...openPr, state: 'closed' })).toBe(
      false,
    );
    expect(
      canPerformSessionPrActions({
        number: 42,
        url: 'https://gitlab.com/org/repo/-/merge_requests/42',
        state: 'open',
      }),
    ).toBe(false);
  });

  it('gates actions by trusted scope, standalone flag, and session_pr_actions capability', async () => {
    const {
      client,
      workspaceByCwd,
      updateSessionPrBranch,
      listSessionPrBlockingReviews,
      dismissSessionPrReview,
    } = makeClient();
    const refreshWorkspace = vi.fn(async () => {
      throw new Error('catalog hiccup');
    });

    const primaryScope: SessionPrWorkspaceScope = {
      kind: 'primary',
      cwd: '/work/primary',
    };
    const handlers = createSessionPrActions(
      {
        scope: primaryScope,
        client,
        sessionPrActionsEnabled: true,
        standalone: false,
        refreshWorkspace,
      },
      'sess-1',
    );
    expect(handlers).toBeDefined();

    const updateResult = await handlers!.updateBranch(openPr);
    expect(workspaceByCwd).toHaveBeenCalledWith('/work/primary');
    expect(updateSessionPrBranch).toHaveBeenCalledWith('sess-1', 42, {
      expectedHeadSha: 'a'.repeat(40),
    });
    expect(updateResult.updated).toBe(true);
    expect(refreshWorkspace).toHaveBeenCalledWith('/work/primary');

    await handlers!.listBlockingReviews(openPr);
    expect(listSessionPrBlockingReviews).toHaveBeenCalledWith('sess-1', 42);

    const dismissResult = await handlers!.dismissReview(
      openPr,
      '6311345541',
      'Fixed',
    );
    expect(dismissSessionPrReview).toHaveBeenCalledWith(
      'sess-1',
      42,
      '6311345541',
      { message: 'Fixed' },
    );
    expect(dismissResult.dismissed).toBe(true);

    // Fail-closed gates
    expect(
      createSessionPrActions(
        {
          scope: primaryScope,
          client,
          sessionPrActionsEnabled: false,
          standalone: false,
          refreshWorkspace,
        },
        'sess-1',
      ),
    ).toBeUndefined();
    expect(
      createSessionPrActions(
        {
          scope: primaryScope,
          client,
          sessionPrActionsEnabled: true,
          standalone: true,
          refreshWorkspace,
        },
        'sess-1',
      ),
    ).toBeUndefined();
    expect(
      createSessionPrActions(
        {
          scope: { kind: 'untrusted', cwd: '/work/untrusted' },
          client,
          sessionPrActionsEnabled: true,
          standalone: false,
          refreshWorkspace,
        },
        'sess-1',
      ),
    ).toBeUndefined();
    expect(
      createSessionPrActions(
        {
          scope: { kind: 'locked', cwd: '/work/secondary' },
          client,
          sessionPrActionsEnabled: true,
          standalone: false,
          refreshWorkspace,
        },
        'sess-1',
      ),
    ).toBeDefined();
  });

  it('useSessionPrActionsFactory rebuilds when each dependency changes individually', () => {
    const clientA = makeClient().client;
    const clientB = makeClient().client;
    const resolveA = () =>
      ({ kind: 'primary', cwd: '/work/a' }) as SessionPrWorkspaceScope;
    const resolveB = () =>
      ({ kind: 'primary', cwd: '/work/b' }) as SessionPrWorkspaceScope;
    const refreshA = vi.fn();
    const refreshB = vi.fn();
    const featuresA: readonly string[] = [SESSION_PR_ACTIONS_FEATURE];
    const featuresB: readonly string[] = [];

    let current = {
      resolveScope: resolveA,
      features: featuresA,
      client: clientA,
      refreshWorkspace: refreshA,
    };
    const { result, rerender } = renderHook(
      (props: typeof current) => useSessionPrActionsFactory(props),
      { initialProps: current },
    );
    const baseline = result.current;
    // Identical dependency references must preserve memoized factory identity.
    rerender({ ...current });
    expect(result.current).toBe(baseline);

    // Mutate only `features` while holding all other references fixed.
    current = { ...current, features: featuresB };
    rerender(current);
    const afterFeatures = result.current;
    expect(afterFeatures).not.toBe(baseline);
    expect(afterFeatures({ sessionId: 's-1' })).toBeUndefined();

    // Mutate only `resolveScope` relative to `afterFeatures`.
    current = { ...current, resolveScope: resolveB };
    rerender(current);
    const afterResolveScope = result.current;
    expect(afterResolveScope).not.toBe(afterFeatures);

    // Mutate only `client` relative to `afterResolveScope`.
    current = { ...current, client: clientB };
    rerender(current);
    const afterClient = result.current;
    expect(afterClient).not.toBe(afterResolveScope);

    // Mutate only `refreshWorkspace` relative to `afterClient`.
    current = { ...current, refreshWorkspace: refreshB };
    rerender(current);
    expect(result.current).not.toBe(afterClient);
  });
});
