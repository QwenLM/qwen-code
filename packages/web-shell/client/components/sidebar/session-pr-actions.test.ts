// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { renderHook } from '@testing-library/react';
import type {
  DaemonClient,
  DaemonSessionPrInfo,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { describe, expect, it, vi } from 'vitest';
import {
  SESSION_PR_ACTIONS_FEATURE,
  SESSION_PR_MERGE_FEATURE,
  canPerformSessionPrActions,
  createSessionPrActions,
  createSessionPrActionsFactory,
  useSessionPrActionsFactory,
} from './session-pr-actions';
import type { SessionPrWorkspaceScope } from './session-pr-refresh';

function makeWorkspace(
  cwd: string,
  overrides: Partial<DaemonWorkspaceCapability> = {},
): DaemonWorkspaceCapability {
  return {
    id: `ws-${cwd.replace(/[^a-z0-9]/gi, '-')}`,
    cwd,
    primary: false,
    trusted: true,
    ...overrides,
  };
}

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
  const getSessionPrMergeInfo = vi.fn(async () => ({
    state: 'open' as const,
    isDraft: false,
    headSha: 'a'.repeat(40),
    allowedMergeMethods: ['squash' as const],
    autoMergeAllowed: true,
    autoMergeRequest: null,
  }));
  const mergeSessionPr = vi.fn(async () => ({
    merged: true,
    method: 'squash' as const,
    message: 'Merged.',
  }));
  const enableSessionPrAutoMerge = vi.fn(async () => ({
    autoMergeEnabled: true,
    method: 'squash' as const,
  }));
  const disableSessionPrAutoMerge = vi.fn(async () => ({
    autoMergeDisabled: true,
  }));
  const workspaceByCwd = vi.fn(() => ({
    updateSessionPrBranch,
    listSessionPrBlockingReviews,
    dismissSessionPrReview,
    getSessionPrMergeInfo,
    mergeSessionPr,
    enableSessionPrAutoMerge,
    disableSessionPrAutoMerge,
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
    expect(refreshWorkspace).toHaveBeenCalledTimes(1);
    expect(refreshWorkspace).toHaveBeenLastCalledWith('/work/primary');

    await handlers!.listBlockingReviews(openPr);
    expect(listSessionPrBlockingReviews).toHaveBeenCalledWith('sess-1', 42);
    expect(refreshWorkspace).toHaveBeenCalledTimes(1);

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
    expect(refreshWorkspace).toHaveBeenCalledTimes(2);
    expect(refreshWorkspace).toHaveBeenLastCalledWith('/work/primary');

    // Rejected writes still reconcile the catalog in `finally` while rethrowing.
    updateSessionPrBranch.mockRejectedValueOnce(new Error('head_mismatch'));
    await expect(handlers!.updateBranch(openPr)).rejects.toThrow(
      'head_mismatch',
    );
    expect(refreshWorkspace).toHaveBeenCalledTimes(3);

    dismissSessionPrReview.mockRejectedValueOnce(new Error('github_timeout'));
    await expect(
      handlers!.dismissReview(openPr, '6311345541', 'Fixed'),
    ).rejects.toThrow('github_timeout');
    expect(refreshWorkspace).toHaveBeenCalledTimes(4);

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
          scope: {
            kind: 'untrusted',
            cwd: '/work/untrusted',
            workspace: makeWorkspace('/work/untrusted', { trusted: false }),
          },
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
          scope: { kind: 'unknown', cwd: '/work/unknown' },
          client,
          sessionPrActionsEnabled: true,
          standalone: false,
          refreshWorkspace,
        },
        'sess-1',
      ),
    ).toBeUndefined();

    // Non-primary trusted scopes (`locked` and `restricted`) route exclusively
    // to their selected secondary workspace cwd, never back to primary.
    for (const kind of ['locked', 'restricted'] as const) {
      workspaceByCwd.mockClear();
      const secondaryHandlers = createSessionPrActions(
        {
          scope: {
            kind,
            cwd: '/work/secondary',
            workspace: makeWorkspace('/work/secondary', { trusted: true }),
          },
          client,
          sessionPrActionsEnabled: true,
          standalone: false,
          refreshWorkspace,
        },
        'sess-2',
      );
      expect(secondaryHandlers).toBeDefined();
      await secondaryHandlers!.updateBranch!(openPr);
      await secondaryHandlers!.dismissReview!(openPr, '6311345541', 'Fixed');
      expect(workspaceByCwd).toHaveBeenCalledWith('/work/secondary');
      expect(workspaceByCwd).not.toHaveBeenCalledWith('/work/primary');
    }

    // Factory forwards `standalone` to suppress actions on standalone sessions.
    const factory = createSessionPrActionsFactory({
      resolveScope: () => primaryScope,
      features: [SESSION_PR_ACTIONS_FEATURE],
      client,
      refreshWorkspace,
    });
    expect(factory({ sessionId: 's-1' }, { standalone: false })).toBeDefined();
    expect(factory({ sessionId: 's-1' }, { standalone: true })).toBeUndefined();
  });

  it('gates merge handlers independently on session_pr_merge and reconciles catalog in finally', async () => {
    const primaryScope: SessionPrWorkspaceScope = {
      kind: 'primary',
      cwd: '/work/primary',
      workspace: makeWorkspace('/work/primary', { primary: true }),
    };
    const { client, workspaceByCwd } = makeClient();
    const refreshWorkspace = vi.fn();

    const actionsOnly = createSessionPrActions(
      {
        scope: primaryScope,
        client,
        sessionPrActionsEnabled: true,
        sessionPrMergeEnabled: false,
        standalone: false,
        refreshWorkspace,
      },
      'sess-1',
    );
    expect(actionsOnly?.updateBranch).toBeDefined();
    expect(actionsOnly?.merge).toBeUndefined();

    const mergeOnlyFactory = createSessionPrActionsFactory({
      resolveScope: () => primaryScope,
      features: [SESSION_PR_MERGE_FEATURE],
      client,
      refreshWorkspace,
    });
    const mergeOnly = mergeOnlyFactory({ sessionId: 'sess-merge' });
    expect(mergeOnly?.updateBranch).toBeUndefined();
    expect(mergeOnly?.merge).toBeDefined();

    await mergeOnly!.merge!.getMergeInfo(openPr);
    await mergeOnly!.merge!.merge(openPr, {
      method: 'squash',
      expectedHeadSha: 'a'.repeat(40),
    });
    await mergeOnly!.merge!.enableAutoMerge(openPr, {
      method: 'squash',
      expectedHeadSha: 'a'.repeat(40),
    });
    await mergeOnly!.merge!.disableAutoMerge(openPr);

    expect(workspaceByCwd).toHaveBeenCalledWith('/work/primary');
    expect(refreshWorkspace).toHaveBeenCalledTimes(3);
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
    const afterRefresh = result.current;
    expect(afterRefresh).not.toBe(afterClient);

    // Mutate only `dispatchFixPrompt` / `precompress` individually.
    const dispatchFixPrompt = vi.fn();
    const withDispatch = { ...current, dispatchFixPrompt };
    rerender(withDispatch);
    const afterDispatch = result.current;
    expect(afterDispatch).not.toBe(afterRefresh);

    const withPrecompress = {
      ...withDispatch,
      precompress: { contextUsageRatio: 0.8 },
    };
    rerender(withPrecompress);
    expect(result.current).not.toBe(afterDispatch);
  });

  it('dispatchFixAction runs precompress before dispatching and fails open on errors/timeouts', async () => {
    const primaryScope: SessionPrWorkspaceScope = {
      kind: 'primary',
      cwd: '/work/primary',
      workspace: makeWorkspace('/work/primary', { primary: true }),
    };
    const prompt = vi.fn(async () => ({ stopReason: 'end_turn' }));
    const { client } = makeClient();
    const clientWithPrompt = { ...client, prompt };
    const order: string[] = [];
    const dispatchFixPrompt = vi.fn(async (text: string) => {
      order.push(`dispatch:${text}`);
    });
    const cooldownStore = new Map<string, number>();

    const handlers = createSessionPrActions(
      {
        scope: primaryScope,
        client: clientWithPrompt,
        sessionPrActionsEnabled: false,
        standalone: false,
        refreshWorkspace: vi.fn(),
        dispatchFixPrompt,
        precompress: {
          contextUsageRatio: 0.45,
          modelSwitchedSinceLastTurn: true,
          cooldownStore,
          nowMs: 5_000_000,
          compactSession: async ({ sessionId }) => {
            order.push(`compact:${sessionId}`);
          },
        },
      },
      'sess-fix-1',
    );
    expect(handlers?.dispatchFixAction).toBeDefined();

    const first = await handlers!.dispatchFixAction!(openPr, {
      kind: 'conflict',
      prompt: 'Resolve conflicts on PR #42',
    });
    expect(first.dispatched).toBe(true);
    expect(first.precompress).toMatchObject({
      status: 'compressed',
      reason: 'model_switch_cold_cache',
    });
    expect(order).toEqual([
      'compact:sess-fix-1',
      'dispatch:Resolve conflicts on PR #42',
    ]);
    expect(dispatchFixPrompt).toHaveBeenCalledWith(
      'Resolve conflicts on PR #42',
      {
        sessionId: 'sess-fix-1',
        workspaceCwd: '/work/primary',
        pr: openPr,
        kind: 'conflict',
      },
    );

    // Second dispatch inside cooldown skips compression and dispatches directly
    order.length = 0;
    const second = await handlers!.dispatchFixAction!(openPr, {
      kind: 'ci',
      prompt: 'Fix CI on PR #42',
    });
    expect(second.precompress).toMatchObject({
      status: 'skipped',
      reason: 'cooldown',
    });
    expect(order).toEqual(['dispatch:Fix CI on PR #42']);

    // Falls back to client.prompt('/compress') when compactSession is omitted, and fails open on error
    prompt.mockRejectedValueOnce(new Error('network blip'));
    const failOpenHandlers = createSessionPrActions(
      {
        scope: primaryScope,
        client: clientWithPrompt,
        sessionPrActionsEnabled: false,
        standalone: false,
        refreshWorkspace: vi.fn(),
        dispatchFixPrompt,
        precompress: {
          contextUsageRatio: 0.82,
          cooldownStore: new Map(),
        },
      },
      'sess-fix-2',
    );
    const failOpen = await failOpenHandlers!.dispatchFixAction!(openPr, {
      kind: 'comments',
      prompt: 'Address comments on PR #42',
    });
    expect(prompt).toHaveBeenCalledWith(
      'sess-fix-2',
      { prompt: [{ type: 'text', text: '/compress' }] },
      expect.any(AbortSignal),
    );
    expect(failOpen).toMatchObject({
      dispatched: true,
      precompress: {
        status: 'failed_open',
        reason: 'error',
        error: 'network blip',
      },
    });
    expect(dispatchFixPrompt).toHaveBeenLastCalledWith(
      'Address comments on PR #42',
      {
        sessionId: 'sess-fix-2',
        workspaceCwd: '/work/primary',
        pr: openPr,
        kind: 'comments',
      },
    );

    // Fail-closed: untrusted or standalone sessions never expose dispatchFixAction
    expect(
      createSessionPrActions(
        {
          scope: { kind: 'unknown', cwd: '/work/unknown' },
          client: clientWithPrompt,
          sessionPrActionsEnabled: false,
          standalone: false,
          refreshWorkspace: vi.fn(),
          dispatchFixPrompt,
        },
        'sess-fix-3',
      ),
    ).toBeUndefined();
    expect(
      createSessionPrActions(
        {
          scope: primaryScope,
          client: clientWithPrompt,
          sessionPrActionsEnabled: false,
          standalone: true,
          refreshWorkspace: vi.fn(),
          dispatchFixPrompt,
        },
        'sess-fix-3',
      ),
    ).toBeUndefined();
  });
});
