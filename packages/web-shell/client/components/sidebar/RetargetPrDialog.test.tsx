// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionPrInfo,
  DaemonSessionPrMergeInfo,
  DaemonSessionPrRetargetInfo,
  DaemonSessionPrRetargetResult,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import type { DaemonWorkspaceContextValue } from '../../daemon/workspace/types';
import { WorkspaceRuntimeContext } from '../../utils/workspace-context';
import { SessionDetailsContent } from './SessionDetailsTooltip';
import { RetargetPrDialog } from './RetargetPrDialog';
import type { SessionPrActionHandlers } from './session-pr-actions';
import {
  StackSyncDeliveryUncertainError,
  type SessionPrStackRetargetContext,
} from './session-pr-stack-context';
const HEAD_SHA = 'a'.repeat(40);
function makePr(
  overrides: Partial<DaemonSessionPrInfo> = {},
): DaemonSessionPrInfo {
  const now = new Date().toISOString();
  return {
    number: 102,
    url: 'https://github.com/QwenLM/qwen-code/pull/102',
    state: 'open',
    headRefName: 'feat/child',
    baseRefName: 'feat/parent',
    activity: {
      observedAt: now,
      commentsObservedAt: now,
      headSha: HEAD_SHA,
      mergeable: 'mergeable',
      mergeStateStatus: 'clean',
      checks: 'passing',
      reviewDecision: 'approved',
    },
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
function makeRetargetInfo(
  overrides: Partial<DaemonSessionPrRetargetInfo> = {},
): DaemonSessionPrRetargetInfo {
  return {
    state: 'open',
    isCrossRepository: false,
    title: 'feat: stacked child PR',
    headRefName: 'feat/child',
    baseRefName: 'feat/parent',
    defaultBranch: 'main',
    branches: ['main', 'feat/parent', 'release/2.0'],
    viewerLogin: 'wenshao',
    viewerCanUpdate: true,
    ...overrides,
  };
}
function makeMergeInfo(
  overrides: Partial<DaemonSessionPrMergeInfo> = {},
): DaemonSessionPrMergeInfo {
  return {
    state: 'open',
    isDraft: false,
    title: 'feat: stacked PR',
    headSha: HEAD_SHA,
    headRefName: 'feat/child',
    baseRefName: 'feat/parent',
    mergeable: 'mergeable',
    mergeStateStatus: 'clean',
    allowedMergeMethods: ['squash', 'merge'],
    autoMergeAllowed: false,
    autoMergeRequest: null,
    viewerLogin: 'wenshao',
    ...overrides,
  };
}
function stackPair(
  parentOverrides: Partial<DaemonSessionPrInfo> = {},
  childOverrides: Partial<DaemonSessionPrInfo> = {},
): {
  parentPr: DaemonSessionPrInfo;
  childPr: DaemonSessionPrInfo;
  parent: DaemonSessionSummary;
  child: DaemonSessionSummary;
} {
  const parentPr = makePr({
    number: 101,
    url: 'https://github.com/QwenLM/qwen-code/pull/101',
    state: 'merged',
    headRefName: 'feat/parent',
    baseRefName: 'main',
    ...parentOverrides,
  });
  const childPr = makePr(childOverrides);
  return {
    parentPr,
    childPr,
    parent: makeSession('s-parent', [parentPr]),
    child: makeSession('s-child', [childPr]),
  };
}
describe('SessionDetailsContent & RetargetPrDialog stacked PR support', () => {
  let host: HTMLDivElement;
  let portal: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement('div');
    portal = document.createElement('div');
    document.body.appendChild(host);
    document.body.appendChild(portal);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    portal.remove();
    vi.restoreAllMocks();
  });
  const click = (target: HTMLElement | null) =>
    act(async () => target?.click());
  const q = (sel: string) => portal.querySelector(sel);
  const qBtn = (sel: string) => portal.querySelector<HTMLButtonElement>(sel);
  const qh = (sel: string) => host.querySelector(sel);
  const qhBtn = (sel: string) => host.querySelector<HTMLButtonElement>(sel);
  const hint = () => qh('[data-web-shell-session-pr-stack-hint]');
  const retargetFor = (url: string) =>
    qhBtn(`[data-web-shell-session-pr-retarget="${url}"]`);
  async function flushMicrotasks() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }
  function renderDetails(
    props: React.ComponentProps<typeof SessionDetailsContent>,
    workspaceRuntime?: DaemonWorkspaceContextValue,
  ) {
    return act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <WorkspaceRuntimeContext.Provider value={workspaceRuntime}>
              <SessionDetailsContent {...props} />
            </WorkspaceRuntimeContext.Provider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
  }
  const renderStacked = (
    parent: DaemonSessionSummary,
    child: DaemonSessionSummary,
    props: Partial<React.ComponentProps<typeof SessionDetailsContent>> = {},
  ) =>
    renderDetails({
      session: child,
      label: 'Child session',
      stackSessions: [parent, child],
      ...props,
    });
  it('skips catalog scans for time-only renders but updates on a changed upstream', async () => {
    const { parent, child } = stackPair({ state: 'open' });
    const stackSessions = [parent, child];
    const readPrs = vi.fn(() => parent.prs);
    stackSessions[0] = {
      ...parent,
      get prs() {
        return readPrs();
      },
    };
    const props = {
      session: child,
      label: 'Child',
      stackSessions,
      time: '',
      completedUnread: false,
    };
    await renderDetails(props);
    expect(hint()?.getAttribute('data-web-shell-session-pr-stack-hint')).toBe(
      'open-upstream',
    );
    expect(readPrs).toHaveBeenCalled();
    readPrs.mockClear();
    await renderDetails({ ...props, time: 'just now' });
    expect(host.textContent).toContain('just now');
    expect(readPrs).not.toHaveBeenCalled();
    await renderStacked(stackPair().parent, child);
    expect(hint()?.getAttribute('data-web-shell-session-pr-stack-hint')).toBe(
      'upstream-merged',
    );
  });
  it('hides stack cues when live retarget-info reports the base is the repository default branch', async () => {
    const { parent, child, childPr } = stackPair(
      { headRefName: 'stable', baseRefName: 'production' },
      { baseRefName: 'stable' },
    );
    const getRetargetInfo = vi.fn(async () =>
      makeRetargetInfo({
        baseRefName: 'stable',
        defaultBranch: 'stable',
        branches: ['stable', 'production'],
      }),
    );
    await renderDetails({
      session: child,
      label: 'Default-branch child',
      stackSessions: [parent, child],
      prActions: { retarget: { getRetargetInfo, retarget: vi.fn() } },
    });
    await flushMicrotasks();
    expect(getRetargetInfo).toHaveBeenCalledTimes(1);
    expect(hint()).toBeNull();
    expect(
      qh(`[data-web-shell-session-pr-retarget="${childPr.url}"]`),
    ).toBeNull();
  });
  it('renders generic non-default-base hint without upstream and hides production fallback', async () => {
    const { parent, child } = stackPair(
      { headRefName: 'production', baseRefName: 'main' },
      { baseRefName: 'production' },
    );
    await renderStacked(parent, child, { onSendSyncFollowUp: vi.fn() });
    await flushMicrotasks();
    expect(hint()).toBeNull();
    const cold = stackPair();
    const getRetargetInfo = vi.fn(async () => makeRetargetInfo());
    await renderDetails({
      session: cold.child,
      label: 'Cold child',
      stackSessions: [cold.child],
      prActions: { retarget: { getRetargetInfo, retarget: vi.fn() } },
    });
    await flushMicrotasks();
    expect(
      qh('[data-web-shell-session-pr-stack-hint="non-default-base"]'),
    ).not.toBeNull();
  });
  it('keeps the popover unresolved when the default branch contains a BOM', async () => {
    const { child, childPr } = stackPair();
    const getRetargetInfo = vi.fn(async () =>
      makeRetargetInfo({ defaultBranch: '\ufeffmain' }),
    );
    await renderDetails({
      session: child,
      label: 'Child',
      stackSessions: [child],
      prActions: { retarget: { getRetargetInfo, retarget: vi.fn() } },
    });
    await flushMicrotasks();
    expect(getRetargetInfo).toHaveBeenCalledOnce();
    expect(hint()).toBeNull();
    expect(retargetFor(childPr.url)).toBeNull();
  });
  it.each([
    'feat/\u200fparent',
    '\u00a0feat/parent',
    'feat/\u3164parent',
    'feat/修复\u3000问题',
    'fix/\u2764\ufe0f',
  ])(
    'checks the raw live ref and filters candidates: %j',
    async (baseRefName) => {
      const { parent, child, childPr } = stackPair({ state: 'open' });
      const getRetargetInfo = vi.fn(async () =>
        makeRetargetInfo({
          baseRefName,
          branches: [
            'main',
            'feat/\u200fevil',
            'feat/\u3164evil',
            '\u3000spoof',
            '功能/修复\u3000问题',
          ],
        }),
      );
      await renderStacked(parent, child, {
        prActions: { retarget: { getRetargetInfo, retarget: vi.fn() } },
      });
      await click(retargetFor(childPr.url));
      const select = q(
        '[data-web-shell-retarget-branch-select]',
      ) as HTMLSelectElement | null;
      const submit = qBtn('[data-web-shell-retarget-submit-direct]');
      if (
        baseRefName === 'feat/修复\u3000问题' ||
        baseRefName === 'fix/\u2764\ufe0f'
      ) {
        expect(q('[data-web-shell-retarget-load-error]')).toBeNull();
        expect(Array.from(select!.options, (item) => item.value)).toEqual([
          'main',
          '功能/修复\u3000问题',
        ]);
        expect(submit?.disabled).toBe(false);
      } else {
        expect(q('[data-web-shell-retarget-load-error]')).not.toBeNull();
        expect(select).toBeNull();
        expect(submit?.disabled ?? true).toBe(true);
      }
    },
  );
  it('resolves default branch via workspace retarget-info only with capability', async () => {
    const { parent, child } = stackPair(
      { headRefName: 'stable', baseRefName: 'production' },
      { baseRefName: 'stable' },
    );
    const getInfo = vi.fn(async () =>
      makeRetargetInfo({
        baseRefName: 'stable',
        defaultBranch: 'stable',
        branches: ['stable', 'production'],
      }),
    );
    const runtime = (features: string[]) =>
      ({
        client: {
          workspaceByCwd: () => ({
            getSessionPrRetargetInfo: getInfo,
          }),
        },
        capabilities: { features },
      }) as unknown as DaemonWorkspaceContextValue;
    const props = {
      session: child,
      label: 'Workspace fallback',
      stackSessions: [parent, child],
    };
    await renderDetails(props, runtime([]));
    await flushMicrotasks();
    expect(getInfo).not.toHaveBeenCalled();
    expect(hint()).toBeNull();
    await renderDetails(props, runtime(['session_pr_retarget']));
    await flushMicrotasks();
    expect(getInfo).toHaveBeenCalledTimes(1);
    expect(hint()).toBeNull();
  });
  it('prefetches retarget-info for read-only popovers', async () => {
    const { childPr, parent, child } = stackPair();
    const getRetargetInfo = vi.fn(async () => makeRetargetInfo());
    await renderDetails({
      session: child,
      readOnly: true,
      label: 'Read-only child',
      stackSessions: [parent, child],
      prActions: { retarget: { getRetargetInfo, retarget: vi.fn() } },
    });
    await flushMicrotasks();
    expect(getRetargetInfo).toHaveBeenCalledWith(childPr);
  });
  it('hides stack cues when retarget-info is pending or rejects', async () => {
    const { childPr, parent, child } = stackPair();
    const pending = Promise.withResolvers<DaemonSessionPrRetargetInfo>();
    const getRetargetInfo = vi.fn(() => pending.promise);
    const cueOrCta = () =>
      qh(
        '[data-web-shell-session-pr-stack-hint], [data-web-shell-session-pr-retarget]',
      );
    await renderStacked(parent, child, {
      prActions: { retarget: { getRetargetInfo, retarget: vi.fn() } },
      onSendSyncFollowUp: vi.fn(),
    });
    expect(cueOrCta()).toBeNull();
    await act(async () => pending.reject(new Error('denied')));
    await flushMicrotasks();
    expect(cueOrCta()).toBeNull();
    expect(getRetargetInfo).toHaveBeenCalledWith(childPr);
  });
  it('adds zero stack hint or Retarget button for an ordinary PR targeting main', async () => {
    const pr = makePr({
      number: 50,
      url: 'https://github.com/QwenLM/qwen-code/pull/50',
      headRefName: 'feat/solo',
      baseRefName: 'main',
    });
    const session = makeSession('s-solo', [pr]);
    const prActions: SessionPrActionHandlers = {
      retarget: {
        getRetargetInfo: vi.fn(),
        retarget: vi.fn(),
      },
    };
    await renderDetails({
      session,
      label: 'Solo session',
      stackSessions: [session],
      prActions,
      onSendSyncFollowUp: vi.fn(),
    });
    expect(hint()).toBeNull();
    expect(qh('[data-web-shell-session-pr-retarget]')).toBeNull();
  });
  it('surfaces upstream-merged cue, defaults to safe session sync, and supports direct base change with 409 recovery', async () => {
    const { childPr, parent, child } = stackPair();
    const sendSync = vi.fn(async () => {});
    const getRetargetInfo = vi
      .fn()
      .mockResolvedValueOnce(makeRetargetInfo())
      .mockResolvedValueOnce(makeRetargetInfo())
      .mockResolvedValueOnce(makeRetargetInfo({ baseRefName: undefined }))
      .mockResolvedValueOnce(
        makeRetargetInfo({
          baseRefName: 'release/1.0',
          branches: ['main', 'release/1.0', 'release/2.0'],
        }),
      );
    const retarget = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('Conflict'), {
          status: 409,
          body: { code: 'pr_base_mismatch', error: 'Base changed' },
        }),
      )
      .mockResolvedValueOnce({
        retargeted: true,
        previousBaseRefName: 'release/1.0',
        baseRefName: 'main',
        headRefName: 'feat/child',
        pr: { ...childPr, baseRefName: 'main' },
      });
    await renderStacked(parent, child, {
      prActions: { retarget: { getRetargetInfo, retarget } },
      onSendSyncFollowUp: sendSync,
    });
    const hint = qh('[data-web-shell-session-pr-stack-hint="upstream-merged"]');
    expect(hint?.textContent).toContain('#101');
    expect(hint?.textContent).toContain('feat/parent');
    const retargetBtn = retargetFor(childPr.url);
    expect(retargetBtn).not.toBeNull();
    await click(retargetBtn);
    // Upstream merged => session sync mode is recommended and selected by default.
    const syncRadio = portal.querySelector<HTMLInputElement>(
      '[data-web-shell-retarget-mode="sync"]',
    );
    expect(syncRadio?.checked).toBe(true);
    expect(q('[data-web-shell-retarget-sync-panel]')).not.toBeNull();
    // Switch to direct mode to verify explicit warning, 409 pr_base_mismatch, reload, and submit.
    const directRadio = portal.querySelector<HTMLInputElement>(
      '[data-web-shell-retarget-mode="direct"]',
    );
    await click(directRadio);
    expect(q('[data-web-shell-retarget-direct-warning]')).not.toBeNull();
    const submitDirect = qBtn('[data-web-shell-retarget-submit-direct]');
    expect(submitDirect?.disabled).toBe(false);
    await click(submitDirect);
    expect(retarget).toHaveBeenCalledWith(childPr, {
      baseBranch: 'main',
      expectedBaseRefName: 'feat/parent',
    });
    expect(submitDirect?.disabled).toBe(true);
    await click(syncRadio);
    const send = qBtn('[data-web-shell-retarget-submit-sync]');
    expect(send?.disabled).toBe(true);
    await click(send);
    expect(sendSync).not.toHaveBeenCalled();
    const reloadBtn = qBtn('[data-web-shell-retarget-reload-after-mismatch]');
    expect(reloadBtn).not.toBeNull();
    await click(reloadBtn);
    expect(send?.disabled).toBe(true);
    const retry = qBtn('[data-web-shell-retarget-load-error] button');
    expect(retry).not.toBeNull();
    await click(retry);
    expect(q('[data-web-shell-retarget-sync-not-needed]')).not.toBeNull();
    await click(directRadio);
    const submitAfterReload = qBtn('[data-web-shell-retarget-submit-direct]');
    await click(submitAfterReload);
    expect(retarget).toHaveBeenLastCalledWith(childPr, {
      baseBranch: 'main',
      expectedBaseRefName: 'release/1.0',
    });
    expect(q('[data-web-shell-retarget-pr-dialog="102"]')).toBeNull();
    // After retargeting to main, the upstream-merged hint clears immediately.
    expect(
      qh('[data-web-shell-session-pr-stack-hint="upstream-merged"]'),
    ).toBeNull();
    expect(
      qh('[data-web-shell-session-pr-action-feedback="success"]')?.textContent,
    ).toContain('main');
  });
  it('allows degraded session-sync retarget when daemon lacks session_pr_retarget', async () => {
    const { childPr, parent, child } = stackPair();
    const sendSync = vi.fn(async () => {});
    const getInfo = vi.fn(() => Promise.reject(new Error('404')));
    const runtime = {
      client: {
        workspaceByCwd: () => ({ getSessionPrRetargetInfo: getInfo }),
      },
      capabilities: {
        features: ['session_pr_actions', 'session_pr_merge'],
      },
    } as unknown as DaemonWorkspaceContextValue;
    await renderDetails(
      {
        session: child,
        label: 'Child session',
        stackSessions: [parent, child],
        onSendSyncFollowUp: sendSync,
      },
      runtime,
    );
    await flushMicrotasks();
    expect(getInfo).not.toHaveBeenCalled();
    expect(hint()).not.toBeNull();
    const retargetBtn = retargetFor(childPr.url);
    expect(retargetBtn).not.toBeNull();
    await click(retargetBtn);
    expect(q('[data-web-shell-retarget-direct-unavailable]')).not.toBeNull();
    const sendBtn = qBtn('[data-web-shell-retarget-submit-sync]');
    await click(sendBtn);
    expect(sendSync).toHaveBeenCalledTimes(1);
    expect(sendSync.mock.calls[0]?.[0]).toBe('s-child');
    expect(sendSync.mock.calls[0]?.[1]).toContain('git status');
    expect(sendSync.mock.calls[0]?.[2]).toBe('/repo');
  });
  it('omits session-sync retarget for archived sessions', async () => {
    const { parent, child } = stackPair();
    const archived = { ...child, isArchived: true };
    await renderStacked(parent, archived, {
      onSendSyncFollowUp: vi.fn(),
    });
    expect(qh('[data-web-shell-session-pr-retarget]')).toBeNull();
  });
  it('warns in MergePrDialog when targeting an open upstream PR and alerts about downstream PRs after merging upstream', async () => {
    const { parent, child, childPr } = stackPair({ state: 'open' });
    const parentPr = parent.prs![0]!;
    // 1) Child PR merge dialog warns about targeting open upstream PR #101.
    await renderStacked(parent, child, {
      prActions: {
        merge: {
          getMergeInfo: vi.fn(async () =>
            makeMergeInfo({ baseRefName: 'origin/feat/parent' }),
          ),
          merge: vi.fn(),
          enableAutoMerge: vi.fn(),
          disableAutoMerge: vi.fn(),
        },
        retarget: {
          getRetargetInfo: vi.fn(async () => makeRetargetInfo()),
          retarget: vi.fn(),
        },
      },
    });
    const childMergeBtn = qhBtn(
      `[data-web-shell-session-pr-merge="${childPr.url}"]`,
    );
    await click(childMergeBtn);
    const stackWarn = q(
      '[data-web-shell-merge-pr-stack-warning="open-upstream"]',
    );
    expect(stackWarn?.textContent).toContain('#101');
    expect(stackWarn?.textContent).toContain('feat/parent');
    // Clicking the shortcut inside MergePrDialog switches to RetargetPrDialog.
    const openRetargetShortcut = qBtn(
      '[data-web-shell-merge-pr-open-retarget]',
    );
    await click(openRetargetShortcut);
    expect(q('[data-web-shell-retarget-pr-dialog="102"]')).not.toBeNull();
    // 2) Merging parent PR #101 surfaces a non-blocking downstream reminder for #102.
    const mergeParent = vi.fn(async () => ({
      merged: true,
      method: 'squash' as const,
      message: 'Merged',
      pr: { ...parentPr, state: 'merged' as const },
    }));
    await renderDetails({
      session: parent,
      label: 'Parent session',
      stackSessions: [parent, child],
      prActions: {
        retarget: {
          getRetargetInfo: async () => makeRetargetInfo(parentPr),
          retarget: vi.fn(),
        },
        merge: {
          getMergeInfo: vi.fn(async () =>
            makeMergeInfo({
              headRefName: 'feat/parent',
              baseRefName: 'main',
            }),
          ),
          merge: mergeParent,
          enableAutoMerge: vi.fn(),
          disableAutoMerge: vi.fn(),
        },
      },
    });
    const parentMergeBtn = qhBtn(
      `[data-web-shell-session-pr-merge="${parentPr.url}"]`,
    );
    await click(parentMergeBtn);
    const confirmMerge = qBtn('[data-web-shell-merge-pr-submit]');
    await click(confirmMerge);
    expect(
      qh('[data-web-shell-session-pr-action-feedback="success"]')?.textContent,
    ).toContain('#102');
  });
  it('completes an in-flight direct retarget when parent rerenders with changed stack context', async () => {
    const { childPr, parent, child } = stackPair();
    const pending = Promise.withResolvers<DaemonSessionPrRetargetResult>();
    const getRetargetInfo = vi.fn(async () => makeRetargetInfo());
    const retarget = vi.fn(() => pending.promise);
    const prActions: SessionPrActionHandlers = {
      retarget: { getRetargetInfo, retarget },
    };
    await renderStacked(parent, child, { prActions });
    await click(retargetFor(childPr.url));
    await click(qBtn('[data-web-shell-retarget-submit-direct]'));
    expect(retarget).toHaveBeenCalledTimes(1);
    // Parent updates stack context while the retarget POST is still in flight.
    await renderStacked(parent, child, { prActions, stackSessions: [child] });
    expect(getRetargetInfo).toHaveBeenCalledTimes(2);
    await act(async () => {
      pending.resolve({
        retargeted: true,
        previousBaseRefName: 'feat/parent',
        baseRefName: 'main',
        headRefName: 'feat/child',
      });
    });
    expect(q('[data-web-shell-retarget-pr-dialog="102"]')).toBeNull();
    expect(
      qh('[data-web-shell-session-pr-action-feedback="success"]')?.textContent,
    ).toContain('main');
  });
  it('disables direct submission when GitHub reports viewerCanUpdate false', async () => {
    const { childPr, parent, child } = stackPair({ state: 'open' });
    const retarget = vi.fn();
    await renderStacked(parent, child, {
      prActions: {
        retarget: {
          getRetargetInfo: vi.fn(async () =>
            makeRetargetInfo({ viewerCanUpdate: false }),
          ),
          retarget,
        },
      },
    });
    const retargetBtn = retargetFor(childPr.url);
    await expect(retargetBtn).not.toBeNull();
    await click(retargetBtn);
    expect(q('[data-web-shell-retarget-no-permission]')).not.toBeNull();
    const submitDirect = qBtn('[data-web-shell-retarget-submit-direct]');
    expect(submitDirect?.disabled).toBe(true);
    expect(retarget).not.toHaveBeenCalled();
  });
  it('does not ask to sync onto an unrelated branch when live base already moved off upstream', async () => {
    const { childPr, parent, child } = stackPair();
    const sendSync = vi.fn(async () => {});
    const getRetargetInfo = vi.fn(async () =>
      makeRetargetInfo({
        baseRefName: 'main',
        defaultBranch: 'main',
        branches: ['main', 'aaa-unrelated', 'release/2.0'],
      }),
    );
    await renderStacked(parent, child, {
      prActions: {
        retarget: { getRetargetInfo, retarget: vi.fn() },
      },
      onSendSyncFollowUp: sendSync,
    });
    const retargetBtn = retargetFor(childPr.url);
    await click(retargetBtn);
    await flushMicrotasks();
    expect(q('[data-web-shell-retarget-sync-not-needed]')).not.toBeNull();
    expect(q('[data-web-shell-retarget-sync-target-missing]')).toBeNull();
    expect(portal.textContent).not.toContain('aaa-unrelated');
    expect(q('[data-web-shell-retarget-upstream-merged-banner]')).toBeNull();
    const sendBtn = qBtn('[data-web-shell-retarget-submit-sync]');
    expect(sendBtn?.disabled).toBe(true);
    await click(sendBtn);
    expect(sendSync).not.toHaveBeenCalled();
  });
  it.each(['catalog eviction', 'cleared dependency'])(
    'blocks sync after %s removes the upstream while open',
    async (event) => {
      const { parent, child, childPr } = stackPair({
        baseRefName: 'release/2.0',
      });
      const send = vi.fn();
      const props = {
        session: child,
        label: 'Child',
        onSendSyncFollowUp: send,
        prActions:
          event === 'catalog eviction'
            ? {
                retarget: {
                  getRetargetInfo: async () => makeRetargetInfo(),
                  retarget: vi.fn(),
                },
              }
            : undefined,
      };
      await renderDetails({ ...props, stackSessions: [parent, child] });
      await click(retargetFor(childPr.url));
      expect(q('pre')?.textContent).toContain('origin/release/2.0');
      const cleared = makeSession(child.sessionId, [
        makePr({ dependsOnPrsUpdatedAt: '2026-12-31T00:00:00Z' }),
      ]);
      await renderDetails(
        event === 'catalog eviction'
          ? { ...props, stackSessions: [child] }
          : { ...props, session: cleared, stackSessions: [parent, cleared] },
      );
      expect(q('[data-web-shell-retarget-sync-target-missing]')).not.toBeNull();
      expect(q('pre')).toBeNull();
      const submit = qBtn('[data-web-shell-retarget-submit-sync]')!;
      expect(submit.disabled).toBe(true);
      await click(submit);
      expect(send).not.toHaveBeenCalled();
    },
  );
  it('requires a new choice when a recommended branch leaves the list', async () => {
    const { parent, child, childPr } = stackPair({
      baseRefName: 'release/2.0',
    });
    const retarget = vi.fn(async () => ({
      retargeted: true as const,
      previousBaseRefName: 'feat/parent',
      baseRefName: 'main',
    }));
    const prActions = {
      retarget: {
        getRetargetInfo: async () =>
          makeRetargetInfo({ branches: ['main'], branchesTruncated: true }),
        retarget,
      },
    };
    await renderStacked(parent, child, { prActions });
    await click(retargetFor(childPr.url));
    const select = portal.querySelector<HTMLSelectElement>(
      '[data-web-shell-retarget-branch-select]',
    )!;
    expect(select.value).toBe('release/2.0');
    await renderStacked(parent, child, { prActions, stackSessions: [child] });
    const submit = qBtn('[data-web-shell-retarget-submit-direct]');
    expect(select.value).toBe('');
    expect(submit?.disabled).toBe(true);
    await click(submit);
    expect(retarget).not.toHaveBeenCalled();
    await act(async () => {
      select.value = 'main';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click(submit);
    expect(retarget).toHaveBeenCalledWith(childPr, {
      baseBranch: 'main',
      expectedBaseRefName: 'feat/parent',
    });
  });
  it('keeps the merged upstream base for session sync when the branch list is truncated', async () => {
    const { childPr, parent, child } = stackPair({
      baseRefName: 'release/2.0',
    });
    const sendSync = vi.fn(async () => {});
    const getRetargetInfo = vi.fn(async () =>
      makeRetargetInfo({
        baseRefName: 'feat/parent',
        defaultBranch: 'main',
        branches: ['main', 'feat/parent'],
        branchesTruncated: true,
      }),
    );
    await renderStacked(parent, child, {
      prActions: {
        retarget: { getRetargetInfo, retarget: vi.fn() },
      },
      onSendSyncFollowUp: sendSync,
    });
    const retargetBtn = retargetFor(childPr.url);
    await click(retargetBtn);
    await flushMicrotasks();
    const preview = q('[data-web-shell-retarget-sync-panel] pre');
    expect(preview?.textContent).toContain('origin/release/2.0');
    expect(preview?.textContent).toContain(
      "retarget this PR's base to release/2.0",
    );
    expect(preview?.textContent).not.toContain('origin/main');
    await click(q('[data-web-shell-retarget-mode="direct"]'));
    expect(
      portal.querySelector<HTMLSelectElement>(
        '[data-web-shell-retarget-branch-select]',
      )?.value,
    ).toBe('release/2.0');
    await click(q('[data-web-shell-retarget-mode="sync"]'));
    const sendBtn = qBtn('[data-web-shell-retarget-submit-sync]');
    expect(sendBtn?.disabled).toBe(false);
    expect(sendBtn?.className).toContain('max-md:min-h-11');
    const cancelBtn = Array.from(
      portal.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-retarget-pr-dialog="102"] button',
      ),
    ).find((item) => item.textContent?.includes('Cancel'));
    expect(cancelBtn?.className).toContain('max-md:min-h-11');
    await click(sendBtn);
    expect(sendSync).toHaveBeenCalledTimes(1);
    expect(sendSync.mock.calls[0]?.[0]).toBe('s-child');
    expect(sendSync.mock.calls[0]?.[1]).toContain('origin/release/2.0');
    expect(sendSync.mock.calls[0]?.[2]).toBe('/repo');
  });
  it('waits for the live check before sending and blocks after it reports a merged PR', async () => {
    const { parent, child, childPr } = stackPair();
    const sendSync = vi.fn();
    const pending = Promise.withResolvers<DaemonSessionPrRetargetInfo>();
    const getRetargetInfo = vi
      .fn()
      .mockResolvedValueOnce(makeRetargetInfo())
      .mockReturnValueOnce(pending.promise);
    await renderStacked(parent, child, {
      prActions: { retarget: { getRetargetInfo, retarget: vi.fn() } },
      onSendSyncFollowUp: sendSync,
    });
    await click(retargetFor(childPr.url));
    const sendBtn = qBtn('[data-web-shell-retarget-submit-sync]');
    expect(sendBtn?.disabled).toBe(true);
    expect(q('[data-web-shell-retarget-loading]')).not.toBeNull();
    await click(sendBtn);
    expect(sendSync).not.toHaveBeenCalled();
    await act(async () => {
      pending.resolve(makeRetargetInfo({ state: 'merged' }));
    });
    expect(q('[data-web-shell-retarget-terminal]')).not.toBeNull();
    const blockedSend = qBtn('[data-web-shell-retarget-submit-sync]');
    expect(blockedSend?.disabled).toBe(true);
    await click(blockedSend);
    expect(sendSync).not.toHaveBeenCalled();
  });
  it('keeps the typed custom branch across a pr_base_mismatch reload', async () => {
    const { childPr, parent, child } = stackPair({ state: 'open' });
    const info = makeRetargetInfo({ branches: ['main', 'feat/parent'] });
    const getRetargetInfo = vi
      .fn()
      .mockResolvedValueOnce(info)
      .mockResolvedValueOnce(info)
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce({ ...info, baseRefName: 'main' });
    const retarget = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('Conflict'), {
          status: 409,
          body: { code: 'pr_base_mismatch', error: 'Base changed' },
        }),
      )
      .mockResolvedValueOnce({
        retargeted: true,
        previousBaseRefName: 'main',
        baseRefName: 'release/9.9',
        headRefName: 'feat/child',
      });
    await renderStacked(parent, child, {
      prActions: { retarget: { getRetargetInfo, retarget } },
      onSendSyncFollowUp: vi.fn(async () => {}),
    });
    const retargetBtn = retargetFor(childPr.url);
    await click(retargetBtn);
    await flushMicrotasks();
    const customToggle = qBtn('[data-web-shell-retarget-custom-toggle]');
    expect(customToggle).not.toBeNull();
    expect(customToggle?.className).toContain('max-md:min-h-11');
    expect(customToggle?.getAttribute('aria-expanded')).toBe('false');
    await click(customToggle);
    expect(customToggle?.getAttribute('aria-expanded')).toBe('true');
    const input = portal.querySelector<HTMLInputElement>(
      '[data-web-shell-retarget-branch-input]',
    );
    expect(input).not.toBeNull();
    const typeBranch = (value: string) =>
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )?.set;
        setter?.call(input, value);
        input!.dispatchEvent(new Event('input', { bubbles: true }));
      });
    typeBranch('\ufeffrelease/9.9');
    expect(qBtn('[data-web-shell-retarget-submit-direct]')?.disabled).toBe(
      true,
    );
    expect(q('[data-web-shell-retarget-invalid-branch]')).not.toBeNull();
    typeBranch('release/9.9');
    const submitDirect = qBtn('[data-web-shell-retarget-submit-direct]');
    expect(submitDirect?.disabled).toBe(false);
    await click(submitDirect);
    expect(retarget).toHaveBeenCalledWith(childPr, {
      baseBranch: 'release/9.9',
      expectedBaseRefName: 'feat/parent',
    });
    const reloadBtn = qBtn('[data-web-shell-retarget-reload-after-mismatch]');
    expect(reloadBtn).not.toBeNull();
    await click(reloadBtn);
    expect(submitDirect?.disabled).toBe(true);
    await click(qBtn('[data-web-shell-retarget-load-error] button'));
    const retainedInput = portal.querySelector<HTMLInputElement>(
      '[data-web-shell-retarget-branch-input]',
    );
    expect(retainedInput?.value).toBe('release/9.9');
    const resubmit = qBtn('[data-web-shell-retarget-submit-direct]');
    expect(resubmit?.disabled).toBe(false);
    await click(resubmit);
    expect(retarget).toHaveBeenLastCalledWith(childPr, {
      baseBranch: 'release/9.9',
      expectedBaseRefName: 'main',
    });
  });
  it('disables session sync for an open upstream PR without a merged retarget target', async () => {
    const { childPr, parent, child } = stackPair({ state: 'open' });
    const sendSync = vi.fn(async () => {});
    await renderStacked(parent, child, {
      prActions: {
        retarget: {
          getRetargetInfo: vi.fn(async () =>
            makeRetargetInfo({
              baseRefName: 'feat/parent',
              branches: ['main', 'feat/parent'],
            }),
          ),
          retarget: vi.fn(),
        },
      },
      onSendSyncFollowUp: sendSync,
    });
    const retargetBtn = retargetFor(childPr.url);
    await click(retargetBtn);
    await flushMicrotasks();
    const syncRadio = portal.querySelector<HTMLInputElement>(
      '[data-web-shell-retarget-mode="sync"]',
    );
    expect(syncRadio).not.toBeNull();
    await click(syncRadio);
    const syncPanel = q('[data-web-shell-retarget-sync-panel]');
    expect(syncPanel?.textContent).not.toContain('origin/main');
    expect(q('[data-web-shell-retarget-sync-target-missing]')).toBeNull();
    const sendBtn = qBtn('[data-web-shell-retarget-submit-sync]');
    expect(sendBtn?.disabled).toBe(true);
    await click(sendBtn);
    expect(sendSync).not.toHaveBeenCalled();
  });
  it('reports delivery-unknown and blocks retry when sync admission is uncertain', async () => {
    const { childPr, parent, child } = stackPair();
    const sendSync = vi.fn(async () => {
      throw new StackSyncDeliveryUncertainError(
        'Delivery could not be confirmed; check the session before retrying.',
      );
    });
    await renderStacked(parent, child, {
      prActions: {
        retarget: {
          getRetargetInfo: vi.fn(async () => makeRetargetInfo()),
          retarget: vi.fn(),
        },
      },
      onSendSyncFollowUp: sendSync,
    });
    const retargetBtn = retargetFor(childPr.url);
    await click(retargetBtn);
    await flushMicrotasks();
    const sendBtn = qBtn('[data-web-shell-retarget-submit-sync]');
    await click(sendBtn);
    expect(sendSync).toHaveBeenCalledTimes(1);
    const dialog = q('[data-web-shell-retarget-pr-dialog="102"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Delivery could not be confirmed');
    const blocked = dialog?.querySelector<HTMLButtonElement>(
      '[data-web-shell-retarget-submit-sync]',
    );
    expect(blocked?.disabled).toBe(true);
    await click(blocked);
    expect(sendSync).toHaveBeenCalledTimes(1);
  });
  it('keeps action feedback visible after the PR becomes terminal', async () => {
    const basePr = makePr();
    const pr = makePr({
      activity: {
        ...basePr.activity!,
        reviewDecision: 'changes_requested',
      },
    });
    const session = makeSession('s-terminal', [pr]);
    const updateBranch = vi.fn(async () => ({
      updated: true,
      message: 'Updating pull request branch.',
      pr: { ...pr, state: 'merged' as const },
    }));
    await renderDetails({
      session,
      label: 'Terminal feedback session',
      stackSessions: [session],
      prActions: { updateBranch },
    });
    const updateBtn = qhBtn(
      `[data-web-shell-session-pr-update-branch="${pr.url}"]`,
    );
    expect(updateBtn).not.toBeNull();
    await click(updateBtn);
    expect(
      qh('[data-web-shell-session-pr-action-feedback="success"]')?.textContent,
    ).toContain('Branch updated.');
    expect(qh('[data-web-shell-session-pr-quick-actions]')).toBeNull();
  });
  it('switches to sync mode when live recovery surfaces a merged upstream', async () => {
    const pr = makePr();
    const retargetActions = {
      getRetargetInfo: vi.fn(async () => makeRetargetInfo()),
      retarget: vi.fn(),
    };
    const renderDialog = (
      stackContext?: SessionPrStackRetargetContext,
      open = true,
    ) =>
      act(async () => {
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portal}>
              <RetargetPrDialog
                open={open}
                onOpenChange={() => {}}
                pr={pr}
                retargetActions={retargetActions}
                stackContext={stackContext}
                sessionId="s-child"
                sessionWorkspaceCwd="/repo"
                onSendSyncFollowUp={vi.fn(async () => {})}
                onRetargeted={() => {}}
              />
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        );
      });
    const syncRadio = () =>
      portal.querySelector<HTMLInputElement>(
        '[data-web-shell-retarget-mode="sync"]',
      );
    const directRadio = () =>
      portal.querySelector<HTMLInputElement>(
        '[data-web-shell-retarget-mode="direct"]',
      );
    const recovered: SessionPrStackRetargetContext = {
      isStackedTarget: true,
      needsRetargetAfterUpstreamMerge: true,
      targetsOpenUpstreamPr: false,
      downstreamOpenPrs: [],
    };
    await renderDialog();
    await flushMicrotasks();
    expect(directRadio()?.checked).toBe(true);
    await renderDialog(recovered);
    await flushMicrotasks();
    expect(syncRadio()?.checked).toBe(true);
    await click(directRadio());
    await renderDialog(recovered);
    await flushMicrotasks();
    expect(directRadio()?.checked).toBe(true);

    await renderDialog(undefined, false);
    await renderDialog(undefined, true);
    await flushMicrotasks();
    expect(directRadio()?.checked).toBe(true);
    await click(directRadio());
    await renderDialog(recovered, true);
    await flushMicrotasks();
    expect(directRadio()?.checked).toBe(true);

    await renderDialog(undefined, false);
    await renderDialog(undefined, true);
    await flushMicrotasks();
    await click(q('[data-web-shell-retarget-custom-toggle]'));
    const input = portal.querySelector<HTMLInputElement>(
      '[data-web-shell-retarget-branch-input]',
    );
    expect(input).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(input, 'release/9.9');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await renderDialog(recovered, true);
    await flushMicrotasks();
    expect(directRadio()?.checked).toBe(true);
    expect(
      portal.querySelector<HTMLInputElement>(
        '[data-web-shell-retarget-branch-input]',
      )?.value,
    ).toBe('release/9.9');
  });
  it('adopts a late recommended branch until the user picks one', async () => {
    const pr = makePr();
    const retargetActions = {
      getRetargetInfo: vi.fn(async () =>
        makeRetargetInfo({
          defaultBranch: 'main',
          branches: ['main', 'feat/parent', 'release/2.0'],
        }),
      ),
      retarget: vi.fn(),
    };
    const renderDialog = (stackContext?: SessionPrStackRetargetContext) =>
      act(async () => {
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portal}>
              <RetargetPrDialog
                open
                onOpenChange={() => {}}
                pr={pr}
                retargetActions={retargetActions}
                stackContext={stackContext}
                onRetargeted={() => {}}
              />
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        );
      });
    await renderDialog();
    await flushMicrotasks();
    const select = () =>
      portal.querySelector<HTMLSelectElement>(
        '[data-web-shell-retarget-branch-select]',
      );
    expect(select()?.value).toBe('main');
    await renderDialog({
      isStackedTarget: true,
      needsRetargetAfterUpstreamMerge: false,
      targetsOpenUpstreamPr: false,
      downstreamOpenPrs: [],
      recommendedBaseBranch: 'release/2.0',
    });
    await flushMicrotasks();
    expect(select()?.value).toBe('release/2.0');
    const selectEl = select()!;
    await act(async () => {
      selectEl.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    await renderDialog({
      isStackedTarget: true,
      needsRetargetAfterUpstreamMerge: false,
      targetsOpenUpstreamPr: false,
      downstreamOpenPrs: [],
      recommendedBaseBranch: 'main',
    });
    await flushMicrotasks();
    expect(select()?.value).toBe('release/2.0');
  });
  it('adopts a late recommendation after an empty candidate read', async () => {
    const pr = makePr();
    const retargetActions = {
      getRetargetInfo: vi.fn(async () =>
        makeRetargetInfo({ defaultBranch: undefined, branches: [] }),
      ),
      retarget: vi.fn(),
    };
    const renderDialog = (stackContext?: SessionPrStackRetargetContext) =>
      act(async () => {
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portal}>
              <RetargetPrDialog
                open
                onOpenChange={() => {}}
                pr={pr}
                retargetActions={retargetActions}
                stackContext={stackContext}
                onRetargeted={() => {}}
              />
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        );
      });
    await renderDialog();
    await flushMicrotasks();
    expect(
      portal.querySelector('[data-web-shell-retarget-branch-input]'),
    ).not.toBeNull();
    await renderDialog({
      isStackedTarget: true,
      needsRetargetAfterUpstreamMerge: false,
      targetsOpenUpstreamPr: false,
      downstreamOpenPrs: [],
      recommendedBaseBranch: 'release/2.0',
    });
    await flushMicrotasks();
    expect(
      portal.querySelector<HTMLSelectElement>(
        '[data-web-shell-retarget-branch-select]',
      )?.value,
    ).toBe('release/2.0');
  });
});
