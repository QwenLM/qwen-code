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
import { StackSyncDeliveryUncertainError } from './session-pr-stack-context';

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

  const hint = () =>
    host.querySelector('[data-web-shell-session-pr-stack-hint]');

  const retargetFor = (url: string) =>
    host.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-retarget="${url}"]`,
    );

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
      host.querySelector(
        `[data-web-shell-session-pr-retarget="${childPr.url}"]`,
      ),
    ).toBeNull();
  });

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

  it('hides stack cues when retarget-info is pending or rejects', async () => {
    const { childPr, parent, child } = stackPair();
    let rejectInfo!: (error: Error) => void;
    const getRetargetInfo = vi.fn(
      () =>
        new Promise<DaemonSessionPrRetargetInfo>((_, reject) => {
          rejectInfo = reject;
        }),
    );
    const cueOrCta = () =>
      host.querySelector(
        '[data-web-shell-session-pr-stack-hint], [data-web-shell-session-pr-retarget]',
      );
    await renderDetails({
      session: child,
      label: 'Child session',
      stackSessions: [parent, child],
      prActions: { retarget: { getRetargetInfo, retarget: vi.fn() } },
      onSendSyncFollowUp: vi.fn(),
    });
    expect(cueOrCta()).toBeNull();
    await act(async () => rejectInfo(new Error('denied')));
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
    expect(
      host.querySelector('[data-web-shell-session-pr-retarget]'),
    ).toBeNull();
  });

  it('surfaces upstream-merged cue, defaults to safe session sync, and supports direct base change with 409 recovery', async () => {
    const { childPr, parent, child } = stackPair();
    const sendSync = vi.fn(async () => {});
    const getRetargetInfo = vi
      .fn()
      .mockResolvedValueOnce(makeRetargetInfo())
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

    await renderDetails({
      session: child,
      label: 'Child session',
      stackSessions: [parent, child],
      prActions: { retarget: { getRetargetInfo, retarget } },
      onSendSyncFollowUp: sendSync,
    });

    const hint = host.querySelector(
      '[data-web-shell-session-pr-stack-hint="upstream-merged"]',
    );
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
    expect(
      portal.querySelector('[data-web-shell-retarget-sync-panel]'),
    ).not.toBeNull();

    // Switch to direct mode to verify explicit warning, 409 pr_base_mismatch, reload, and submit.
    const directRadio = portal.querySelector<HTMLInputElement>(
      '[data-web-shell-retarget-mode="direct"]',
    );
    await click(directRadio);
    expect(
      portal.querySelector('[data-web-shell-retarget-direct-warning]'),
    ).not.toBeNull();

    const submitDirect = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-retarget-submit-direct]',
    );
    expect(submitDirect?.disabled).toBe(false);

    await click(submitDirect);
    expect(retarget).toHaveBeenCalledWith(childPr, {
      baseBranch: 'main',
      expectedBaseRefName: 'feat/parent',
    });

    const reloadBtn = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-retarget-reload-after-mismatch]',
    );
    expect(reloadBtn).not.toBeNull();
    await click(reloadBtn);

    const submitAfterReload = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-retarget-submit-direct]',
    );
    await click(submitAfterReload);
    expect(retarget).toHaveBeenLastCalledWith(childPr, {
      baseBranch: 'main',
      expectedBaseRefName: 'release/1.0',
    });
    expect(
      portal.querySelector('[data-web-shell-retarget-pr-dialog="102"]'),
    ).toBeNull();

    // After retargeting to main, the upstream-merged hint clears immediately.
    expect(
      host.querySelector(
        '[data-web-shell-session-pr-stack-hint="upstream-merged"]',
      ),
    ).toBeNull();
    expect(
      host.querySelector(
        '[data-web-shell-session-pr-action-feedback="success"]',
      )?.textContent,
    ).toContain('main');
  });

  it('allows degraded session-sync retarget when daemon lacks session_pr_retarget', async () => {
    const { childPr, parent, child } = stackPair();
    const sendSync = vi.fn(async () => {});

    await renderDetails({
      session: child,
      label: 'Child session',
      stackSessions: [parent, child],
      onSendSyncFollowUp: sendSync,
    });

    const retargetBtn = retargetFor(childPr.url);
    expect(retargetBtn).not.toBeNull();
    await click(retargetBtn);

    expect(
      portal.querySelector('[data-web-shell-retarget-direct-unavailable]'),
    ).not.toBeNull();
    const sendBtn = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-retarget-submit-sync]',
    );
    await click(sendBtn);
    expect(sendSync).toHaveBeenCalledTimes(1);
    expect(sendSync.mock.calls[0]?.[0]).toBe('s-child');
    expect(sendSync.mock.calls[0]?.[1]).toContain('git status');
    expect(sendSync.mock.calls[0]?.[2]).toBe('/repo');
  });

  it('omits session-sync retarget for archived sessions and blocks sync when live info reports merged', async () => {
    const { childPr, parent } = stackPair();
    const archivedChild = {
      ...makeSession('s-archived', [childPr]),
      isArchived: true,
    } as DaemonSessionSummary;
    await renderDetails({
      session: archivedChild,
      label: 'Archived child',
      stackSessions: [parent, archivedChild],
      onSendSyncFollowUp: vi.fn(),
    });
    expect(
      host.querySelector('[data-web-shell-session-pr-retarget]'),
    ).toBeNull();

    const activeChild = makeSession('s-active', [childPr]);
    await renderDetails({
      session: activeChild,
      label: 'Active child',
      stackSessions: [parent, activeChild],
      prActions: {
        retarget: {
          getRetargetInfo: vi.fn(async () =>
            makeRetargetInfo({ state: 'merged' }),
          ),
          retarget: vi.fn(),
        },
      },
      onSendSyncFollowUp: vi.fn(),
    });
    const btn = retargetFor(childPr.url);
    await click(btn);
    expect(
      portal.querySelector('[data-web-shell-retarget-terminal]'),
    ).not.toBeNull();
    expect(
      portal.querySelector<HTMLButtonElement>(
        '[data-web-shell-retarget-submit-sync]',
      )?.disabled,
    ).toBe(true);
  });

  it('warns in MergePrDialog when targeting an open upstream PR and alerts about downstream PRs after merging upstream', async () => {
    const { parent, child, childPr } = stackPair({ state: 'open' });
    const parentPr = parent.prs![0]!;

    // 1) Child PR merge dialog warns about targeting open upstream PR #101.
    await renderDetails({
      session: child,
      label: 'Child session',
      stackSessions: [parent, child],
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
    const childMergeBtn = host.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-merge="${childPr.url}"]`,
    );
    await click(childMergeBtn);
    const stackWarn = portal.querySelector(
      '[data-web-shell-merge-pr-stack-warning="open-upstream"]',
    );
    expect(stackWarn?.textContent).toContain('#101');
    expect(stackWarn?.textContent).toContain('feat/parent');

    // Clicking the shortcut inside MergePrDialog switches to RetargetPrDialog.
    const openRetargetShortcut = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-merge-pr-open-retarget]',
    );
    await click(openRetargetShortcut);
    expect(
      portal.querySelector('[data-web-shell-retarget-pr-dialog="102"]'),
    ).not.toBeNull();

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
    const parentMergeBtn = host.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-merge="${parentPr.url}"]`,
    );
    await click(parentMergeBtn);
    const confirmMerge = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-merge-pr-submit]',
    );
    await click(confirmMerge);
    expect(
      host.querySelector(
        '[data-web-shell-session-pr-action-feedback="success"]',
      )?.textContent,
    ).toContain('#102');
  });

  it('completes an in-flight direct retarget when parent rerenders with changed stack context', async () => {
    const { childPr, parent, child } = stackPair();
    let resolveRetarget!: (value: DaemonSessionPrRetargetResult) => void;
    const getRetargetInfo = vi.fn(async () => makeRetargetInfo());
    const retarget = vi.fn(
      () =>
        new Promise<DaemonSessionPrRetargetResult>((resolve) => {
          resolveRetarget = resolve;
        }),
    );
    const prActions: SessionPrActionHandlers = {
      retarget: { getRetargetInfo, retarget },
    };

    await renderDetails({
      session: child,
      label: 'Child session',
      stackSessions: [parent, child],
      prActions,
    });
    const retargetBtn = retargetFor(childPr.url);
    await click(retargetBtn);
    const directRadio = portal.querySelector<HTMLInputElement>(
      '[data-web-shell-retarget-mode="direct"]',
    );
    await click(directRadio);
    const submitDirect = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-retarget-submit-direct]',
    );
    await click(submitDirect);
    expect(retarget).toHaveBeenCalledTimes(1);

    // Parent updates stack context while the retarget POST is still in flight.
    await renderDetails({
      session: child,
      label: 'Child session',
      stackSessions: [child],
      prActions,
    });
    expect(getRetargetInfo).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveRetarget({
        retargeted: true,
        previousBaseRefName: 'feat/parent',
        baseRefName: 'main',
        headRefName: 'feat/child',
      });
    });
    expect(
      portal.querySelector('[data-web-shell-retarget-pr-dialog="102"]'),
    ).toBeNull();
    expect(
      host.querySelector(
        '[data-web-shell-session-pr-action-feedback="success"]',
      )?.textContent,
    ).toContain('main');
  });

  it('disables direct submission when GitHub reports viewerCanUpdate false', async () => {
    const { childPr, parent, child } = stackPair({ state: 'open' });
    const retarget = vi.fn();

    await renderDetails({
      session: child,
      label: 'Child session',
      stackSessions: [parent, child],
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
    expect(
      portal.querySelector('[data-web-shell-retarget-no-permission]'),
    ).not.toBeNull();
    const submitDirect = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-retarget-submit-direct]',
    );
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

    await renderDetails({
      session: child,
      label: 'Child session',
      stackSessions: [parent, child],
      prActions: {
        retarget: { getRetargetInfo, retarget: vi.fn() },
      },
      onSendSyncFollowUp: sendSync,
    });
    const retargetBtn = retargetFor(childPr.url);
    await click(retargetBtn);
    await flushMicrotasks();

    expect(
      portal.querySelector('[data-web-shell-retarget-sync-not-needed]'),
    ).not.toBeNull();
    expect(portal.textContent).not.toContain('aaa-unrelated');
    expect(
      portal.querySelector('[data-web-shell-retarget-upstream-merged-banner]'),
    ).toBeNull();
    const sendBtn = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-retarget-submit-sync]',
    );
    expect(sendBtn?.disabled).toBe(true);
    await click(sendBtn);
    expect(sendSync).not.toHaveBeenCalled();
  });

  it.each(['catalog eviction', 'cleared dependency'])(
    'blocks sync after %s removes the upstream while open',
    async (event) => {
      const parent = makeSession('parent', [
        makePr({
          number: 101,
          url: 'https://github.com/QwenLM/qwen-code/pull/101',
          state: 'merged',
          headRefName: 'feat/parent',
          baseRefName: 'release/2.0',
        }),
      ]);
      const child = makeSession('child', [makePr()]);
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
      await act(async () => {
        host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-session-pr-retarget]',
          )!
          .click();
      });
      expect(portal.querySelector('pre')?.textContent).toContain(
        'origin/release/2.0',
      );
      const cleared = makeSession('child', [
        makePr({ dependsOnPrsUpdatedAt: '2026-12-31T00:00:00Z' }),
      ]);
      await renderDetails(
        event === 'catalog eviction'
          ? { ...props, stackSessions: [child] }
          : { ...props, session: cleared, stackSessions: [parent, cleared] },
      );
      expect(
        portal.querySelector('[data-web-shell-retarget-sync-target-missing]'),
      ).not.toBeNull();
      expect(portal.querySelector('pre')).toBeNull();
      const submit = portal.querySelector<HTMLButtonElement>(
        '[data-web-shell-retarget-submit-sync]',
      )!;
      expect(submit.disabled).toBe(true);
      await click(submit);
      expect(send).not.toHaveBeenCalled();
    },
  );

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

    await renderDetails({
      session: child,
      label: 'Child session',
      stackSessions: [parent, child],
      prActions: {
        retarget: { getRetargetInfo, retarget: vi.fn() },
      },
      onSendSyncFollowUp: sendSync,
    });
    const retargetBtn = retargetFor(childPr.url);
    await click(retargetBtn);
    await flushMicrotasks();

    const preview = portal.querySelector(
      '[data-web-shell-retarget-sync-panel] pre',
    );
    expect(preview?.textContent).toContain('origin/release/2.0');
    expect(preview?.textContent).toContain(
      "retarget this PR's base to release/2.0",
    );
    expect(preview?.textContent).not.toContain('origin/main');

    const sendBtn = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-retarget-submit-sync]',
    );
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
    const { childPr } = stackPair();
    const sendSync = vi.fn(async () => {});
    let resolveInfo!: (value: DaemonSessionPrRetargetInfo) => void;
    const getRetargetInfo = vi.fn(
      () =>
        new Promise<DaemonSessionPrRetargetInfo>((resolve) => {
          resolveInfo = resolve;
        }),
    );

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <RetargetPrDialog
              open
              onOpenChange={() => {}}
              pr={childPr}
              retargetActions={{ getRetargetInfo, retarget: vi.fn() }}
              stackContext={{
                isStackedTarget: true,
                needsRetargetAfterUpstreamMerge: true,
                targetsOpenUpstreamPr: false,
                downstreamOpenPrs: [],
              }}
              sessionId="s-child"
              sessionWorkspaceCwd="/repo"
              onSendSyncFollowUp={sendSync}
              onRetargeted={() => {}}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    const sendBtn = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-retarget-submit-sync]',
    );
    expect(sendBtn?.disabled).toBe(true);
    expect(
      portal.querySelector('[data-web-shell-retarget-loading]'),
    ).not.toBeNull();
    await click(sendBtn);
    expect(sendSync).not.toHaveBeenCalled();

    await act(async () => {
      resolveInfo(makeRetargetInfo({ state: 'merged' }));
    });
    expect(
      portal.querySelector('[data-web-shell-retarget-terminal]'),
    ).not.toBeNull();
    const blockedSend = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-retarget-submit-sync]',
    );
    expect(blockedSend?.disabled).toBe(true);
    await click(blockedSend);
    expect(sendSync).not.toHaveBeenCalled();
  });

  it('keeps the typed custom branch across a pr_base_mismatch reload', async () => {
    const { childPr, parent, child } = stackPair({ state: 'open' });
    const getRetargetInfo = vi
      .fn()
      .mockResolvedValueOnce(
        makeRetargetInfo({
          baseRefName: 'feat/parent',
          branches: ['main', 'feat/parent'],
        }),
      )
      .mockResolvedValueOnce(
        makeRetargetInfo({
          baseRefName: 'main',
          branches: ['main', 'feat/parent'],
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
        previousBaseRefName: 'main',
        baseRefName: 'release/9.9',
        headRefName: 'feat/child',
      });

    await renderDetails({
      session: child,
      label: 'Child session',
      stackSessions: [parent, child],
      prActions: { retarget: { getRetargetInfo, retarget } },
      onSendSyncFollowUp: vi.fn(async () => {}),
    });
    const retargetBtn = retargetFor(childPr.url);
    await click(retargetBtn);
    await flushMicrotasks();

    const customToggle = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-retarget-custom-toggle]',
    );
    expect(customToggle).not.toBeNull();
    expect(customToggle?.className).toContain('max-md:min-h-11');
    expect(customToggle?.getAttribute('aria-expanded')).toBe('false');
    await click(customToggle);
    expect(customToggle?.getAttribute('aria-expanded')).toBe('true');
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
    const submitDirect = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-retarget-submit-direct]',
    );
    expect(submitDirect?.disabled).toBe(false);
    await click(submitDirect);
    expect(retarget).toHaveBeenCalledWith(childPr, {
      baseBranch: 'release/9.9',
      expectedBaseRefName: 'feat/parent',
    });

    const reloadBtn = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-retarget-reload-after-mismatch]',
    );
    expect(reloadBtn).not.toBeNull();
    await click(reloadBtn);
    await flushMicrotasks();
    const retainedInput = portal.querySelector<HTMLInputElement>(
      '[data-web-shell-retarget-branch-input]',
    );
    expect(retainedInput?.value).toBe('release/9.9');
    const resubmit = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-retarget-submit-direct]',
    );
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

    await renderDetails({
      session: child,
      label: 'Child session',
      stackSessions: [parent, child],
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
    const syncPanel = portal.querySelector(
      '[data-web-shell-retarget-sync-panel]',
    );
    expect(syncPanel?.textContent).not.toContain('origin/main');
    expect(
      portal.querySelector('[data-web-shell-retarget-sync-target-missing]'),
    ).not.toBeNull();
    const sendBtn = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-retarget-submit-sync]',
    );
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

    await renderDetails({
      session: child,
      label: 'Child session',
      stackSessions: [parent, child],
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
    const sendBtn = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-retarget-submit-sync]',
    );
    await click(sendBtn);
    expect(sendSync).toHaveBeenCalledTimes(1);
    const dialog = portal.querySelector(
      '[data-web-shell-retarget-pr-dialog="102"]',
    );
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
    const updateBtn = host.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-update-branch="${pr.url}"]`,
    );
    expect(updateBtn).not.toBeNull();
    await click(updateBtn);
    expect(
      host.querySelector(
        '[data-web-shell-session-pr-action-feedback="success"]',
      )?.textContent,
    ).toContain('Branch updated.');
    expect(
      host.querySelector('[data-web-shell-session-pr-quick-actions]'),
    ).toBeNull();
  });
});
