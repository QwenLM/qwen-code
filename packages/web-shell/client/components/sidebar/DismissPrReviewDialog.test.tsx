// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonClient,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonAutofixPrWatchList,
  DaemonWorkspaceContextValue,
} from '../../daemon/workspace/types';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { WorkspaceRuntimeContext } from '../../utils/workspace-context';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';
import { SessionPrHeaderStatus } from '../SessionPrHeaderStatus';
import { DismissPrReviewDialog } from './DismissPrReviewDialog';
import {
  SESSION_PR_ACTIONS_FEATURE,
  type SessionPrActionHandlers,
} from './session-pr-actions';
import { SESSION_PR_REFRESH_FEATURE } from './session-pr-refresh';

vi.mock('../../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener: () => () => false,
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const nowIso = '2026-12-13T11:30:00Z';

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()!;
    act(() => root.unmount());
  }
  document.body.innerHTML = '';
});

function makePr(
  overrides: Partial<DaemonSessionPrInfo> = {},
): DaemonSessionPrInfo {
  return {
    number: 42,
    url: 'https://github.com/QwenLM/qwen-code/pull/42',
    state: 'open',
    activity: {
      observedAt: nowIso,
      headSha: 'a'.repeat(40),
      mergeable: 'mergeable',
      mergeStateStatus: 'behind',
      reviewDecision: 'changes_requested',
    },
    ...overrides,
  };
}

function makeAutofixContext(): AutofixPrContextValue {
  const readyList = {
    available: true,
    watches: [],
  } as unknown as DaemonAutofixPrWatchList;
  return {
    watchIndex: new Map(),
    lists: new Map([['', readyList]]),
    error: null,
    loaded: true,
    reload: vi.fn(async () => {}),
    isWatchStateReady: () => true,
    getWatchListForWorkspace: () => readyList,
    canStartInWorkspace: () => true,
    startInNewSession: vi.fn(async () => {}),
    startInSession: vi.fn(async () => {}),
    openWatch: vi.fn(async () => {}),
  };
}

describe('DismissPrReviewDialog non-happy states', () => {
  function mountDialog(prActions: SessionPrActionHandlers) {
    const container = document.createElement('div');
    const portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    const root = createRoot(container);
    roots.push(root);
    const pr = makePr();
    const onOpenChange = vi.fn();
    const onDismissed = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <DismissPrReviewDialog
              open
              onOpenChange={onOpenChange}
              pr={pr}
              prActions={prActions}
              onDismissed={onDismissed}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    return { portalRoot, onOpenChange, onDismissed };
  }

  it('clears loading on load failure, shows error + retry, and recovers on retry', async () => {
    const listBlockingReviews = vi
      .fn<SessionPrActionHandlers['listBlockingReviews']>()
      .mockRejectedValueOnce(new Error('GitHub 502'))
      .mockResolvedValueOnce({
        state: 'open',
        headSha: 'a'.repeat(40),
        reviews: [
          {
            id: '501',
            author: 'reviewer-x',
            submittedAt: '2026-12-13T10:00:00Z',
          },
        ],
      });
    const prActions: SessionPrActionHandlers = {
      updateBranch: vi.fn(),
      listBlockingReviews,
      dismissReview: vi.fn(),
    };
    const { portalRoot } = mountDialog(prActions);
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      portalRoot.querySelector('[data-web-shell-dismiss-review-loading]'),
    ).toBeNull();
    const errEl = portalRoot.querySelector(
      '[data-web-shell-dismiss-review-load-error]',
    );
    expect(errEl?.textContent).toContain('GitHub 502');
    expect(
      portalRoot.querySelector('[data-web-shell-dismiss-review-submit]'),
    ).toBeNull();

    const retryBtn = errEl!.querySelector<HTMLButtonElement>('button')!;
    await act(async () => {
      retryBtn.click();
    });

    expect(listBlockingReviews).toHaveBeenCalledTimes(2);
    expect(
      portalRoot.querySelector('[data-web-shell-blocking-review="501"]')
        ?.textContent,
    ).toContain('@reviewer-x');
  });

  it('renders terminal notice without submit when PR is no longer open', async () => {
    const prActions: SessionPrActionHandlers = {
      updateBranch: vi.fn(),
      listBlockingReviews: vi.fn(async () => ({
        state: 'merged',
        reviews: [],
      })),
      dismissReview: vi.fn(),
    };
    const { portalRoot } = mountDialog(prActions);
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      portalRoot.querySelector('[data-web-shell-dismiss-review-terminal]')
        ?.textContent,
    ).toContain('no longer open');
    expect(
      portalRoot.querySelector('[data-web-shell-dismiss-review-submit]'),
    ).toBeNull();
  });

  it('renders empty state when no active blocking reviews remain and preserves truncation caveat when truncated', async () => {
    const prActions: SessionPrActionHandlers = {
      updateBranch: vi.fn(),
      listBlockingReviews: vi.fn(async () => ({
        state: 'open',
        reviews: [],
        truncated: true,
      })),
      dismissReview: vi.fn(),
    };
    const { portalRoot } = mountDialog(prActions);
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      portalRoot.querySelector('[data-web-shell-dismiss-review-empty]')
        ?.textContent,
    ).toContain('No active');
    expect(
      portalRoot.querySelector('[data-web-shell-dismiss-review-truncated]')
        ?.textContent,
    ).toContain('50 most recent');
    expect(
      portalRoot.querySelector('[data-web-shell-dismiss-review-submit]'),
    ).toBeNull();
  });

  it('renders truncation notice and omits actor line when viewerLogin is absent', async () => {
    const prActions: SessionPrActionHandlers = {
      updateBranch: vi.fn(),
      listBlockingReviews: vi.fn(async () => ({
        state: 'open',
        headSha: 'b'.repeat(40),
        truncated: true,
        reviews: [
          {
            id: '701',
            author: 'reviewer-y',
            submittedAt: '2026-12-13T10:00:00Z',
          },
        ],
      })),
      dismissReview: vi.fn(),
    };
    const { portalRoot } = mountDialog(prActions);
    await act(async () => {
      await Promise.resolve();
    });

    expect(portalRoot.textContent).toContain('50 most recent');
    expect(
      portalRoot.querySelector('[data-web-shell-dismiss-review-actor]'),
    ).toBeNull();
  });
});

describe('SessionPrHeaderStatus workspace-derived readOnly and capability negative gates', () => {
  function mountHeader(options: {
    trusted: boolean;
    standalone?: boolean;
    features?: readonly string[];
    capabilityFeatures?: readonly string[];
  }) {
    const pr = makePr();
    const session: DaemonSessionSummary = {
      sessionId: 'sess-header-gate',
      workspaceCwd: '/repo/secondary',
      displayName: 'Header gate check',
      updatedAt: nowIso,
      clientCount: 1,
      prs: [pr],
    };
    const workspaceValue = {
      baseUrl: 'http://127.0.0.1:4170',
      workspaceCwd: '/repo/primary',
      capabilities: {
        workspaceCwd: '/repo/primary',
        features: options.features ?? [
          SESSION_PR_REFRESH_FEATURE,
          SESSION_PR_ACTIONS_FEATURE,
        ],
        workspaces: [
          { cwd: '/repo/primary', primary: true, trusted: true },
          { cwd: '/repo/secondary', primary: false, trusted: options.trusted },
        ],
      },
      client: {
        workspaceByCwd: () => ({
          refreshSessionPr: vi.fn(),
          updateSessionPrBranch: vi.fn(),
          listSessionPrBlockingReviews: vi.fn(),
          dismissSessionPrReview: vi.fn(),
        }),
      } as unknown as DaemonClient,
    } as unknown as DaemonWorkspaceContextValue;

    const container = document.createElement('div');
    const portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    const root = createRoot(container);
    roots.push(root);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <WorkspaceRuntimeContext.Provider value={workspaceValue}>
              <AutofixPrContext.Provider value={makeAutofixContext()}>
                <SessionPrHeaderStatus
                  session={session}
                  label={session.displayName!}
                  compact={false}
                  standalone={options.standalone}
                  capabilityFeatures={options.capabilityFeatures}
                  onOpen={vi.fn()}
                />
              </AutofixPrContext.Provider>
            </WorkspaceRuntimeContext.Provider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-session-pr-summary]',
        )!
        .click();
    });
    return { portalRoot, pr };
  }

  it('renders refresh, PR actions, and autofix for a trusted workspace with capabilities enabled', () => {
    const { portalRoot, pr } = mountHeader({ trusted: true });
    expect(
      portalRoot.querySelector(
        `[data-web-shell-session-pr-refresh="${pr.url}"]`,
      ),
    ).not.toBeNull();
    expect(
      portalRoot.querySelector(
        `[data-web-shell-session-pr-actions-trigger="${pr.url}"]`,
      ),
    ).not.toBeNull();
    expect(portalRoot.querySelector('[data-autofix-pr-state]')).not.toBeNull();
  });

  it('withholds refresh, PR actions, and autofix when workspace is untrusted', () => {
    const { portalRoot, pr } = mountHeader({ trusted: false });
    expect(
      portalRoot.querySelector(
        `[data-web-shell-session-pr-refresh="${pr.url}"]`,
      ),
    ).toBeNull();
    expect(
      portalRoot.querySelector(
        `[data-web-shell-session-pr-actions-trigger="${pr.url}"]`,
      ),
    ).toBeNull();
    expect(portalRoot.querySelector('[data-autofix-pr-state]')).toBeNull();
  });

  it('withholds refresh, PR actions, and autofix when session is standalone', () => {
    const { portalRoot, pr } = mountHeader({ trusted: true, standalone: true });
    expect(
      portalRoot.querySelector(
        `[data-web-shell-session-pr-refresh="${pr.url}"]`,
      ),
    ).toBeNull();
    expect(
      portalRoot.querySelector(
        `[data-web-shell-session-pr-actions-trigger="${pr.url}"]`,
      ),
    ).toBeNull();
    expect(portalRoot.querySelector('[data-autofix-pr-state]')).toBeNull();
  });

  it('withholds refresh and PR actions when capabilities are absent while keeping autofix', () => {
    const { portalRoot, pr } = mountHeader({ trusted: true, features: [] });
    expect(
      portalRoot.querySelector(
        `[data-web-shell-session-pr-refresh="${pr.url}"]`,
      ),
    ).toBeNull();
    expect(
      portalRoot.querySelector(
        `[data-web-shell-session-pr-actions-trigger="${pr.url}"]`,
      ),
    ).toBeNull();
    expect(portalRoot.querySelector('[data-autofix-pr-state]')).not.toBeNull();
  });

  it('gates refresh and PR actions independently when only one capability is advertised', () => {
    const refreshOnly = mountHeader({
      trusted: true,
      features: [SESSION_PR_REFRESH_FEATURE],
    });
    expect(
      refreshOnly.portalRoot.querySelector(
        `[data-web-shell-session-pr-refresh="${refreshOnly.pr.url}"]`,
      ),
    ).not.toBeNull();
    expect(
      refreshOnly.portalRoot.querySelector(
        `[data-web-shell-session-pr-actions-trigger="${refreshOnly.pr.url}"]`,
      ),
    ).toBeNull();

    const actionsOnly = mountHeader({
      trusted: true,
      features: [SESSION_PR_ACTIONS_FEATURE],
    });
    expect(
      actionsOnly.portalRoot.querySelector(
        `[data-web-shell-session-pr-refresh="${actionsOnly.pr.url}"]`,
      ),
    ).toBeNull();
    expect(
      actionsOnly.portalRoot.querySelector(
        `[data-web-shell-session-pr-actions-trigger="${actionsOnly.pr.url}"]`,
      ),
    ).not.toBeNull();

    // Explicit capabilityFeatures prop takes precedence over workspace features.
    const overridden = mountHeader({
      trusted: true,
      features: [],
      capabilityFeatures: [SESSION_PR_ACTIONS_FEATURE],
    });
    expect(
      overridden.portalRoot.querySelector(
        `[data-web-shell-session-pr-actions-trigger="${overridden.pr.url}"]`,
      ),
    ).not.toBeNull();
  });
});
