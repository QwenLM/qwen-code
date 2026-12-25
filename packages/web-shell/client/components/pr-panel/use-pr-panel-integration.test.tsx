// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY,
  WORKSPACE_GITHUB_PR_DECISION_CAPABILITY,
  WORKSPACE_GITHUB_PR_DISCUSSION_ACTIONS_CAPABILITY,
  WORKSPACE_GITHUB_PR_DISCUSSION_CAPABILITY,
  WORKSPACE_GITHUB_PR_FILE_DIFF_CAPABILITY,
  type DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { GitHubPrDetailView } from '../dialogs/GitHubPrDetailView';
import { SessionDetailsContent } from '../sidebar/SessionDetailsTooltip';
import { PrPanelTabHost, PrPanelTabIcon } from './PrPanelTabHost';
import {
  PrChatInsertContext,
  PrLinkOpenerContext,
  openPrPanel,
  type PrChatInserter,
  type PrLinkOpener,
} from './pr-link';
import type { PrPanelTabData } from './pr-tab-persistence';
import {
  PrPanelTabMetaContext,
  canRestorePrPanelTab,
  restorePrPanelTab,
  usePrPanelIntegration,
  type PrPanelTabMetaUpdater,
  type UsePrPanelIntegrationOptions,
} from './use-pr-panel-integration';
import {
  SAMPLE_HEAD_SHA,
  SAMPLE_PR_URL,
  makeSampleDecisionResponse,
  makeSampleDiscussionResponse,
  makeSampleFileDiffResponse,
  makeSampleFilesPayload,
} from '../../test/pr-panel-fixtures';

afterEach(cleanup);

const enTree = (node: ReactNode) => (
  <I18nProvider initialLanguage="en">{node}</I18nProvider>
);

const mockWorkspaceJsonRequest = vi.fn();
const mockWorkspaceGitHubPullRequestFiles = vi.fn();
const mockClient = {
  workspaceJsonRequest: mockWorkspaceJsonRequest,
  workspaceByCwd: () => ({
    workspaceGitHubPullRequestFiles: mockWorkspaceGitHubPullRequestFiles,
  }),
};
const mockCapabilitiesRef = {
  current: {
    features: [
      WORKSPACE_GITHUB_PR_DECISION_CAPABILITY,
      WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY,
      WORKSPACE_GITHUB_PR_DISCUSSION_CAPABILITY,
    ],
    workspaces: [{ id: 'ws-1', cwd: '/repo/main' }],
  } as
    | { features?: string[]; workspaces?: Array<{ id: string; cwd: string }> }
    | undefined,
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client: mockClient,
    capabilities: mockCapabilitiesRef.current,
  }),
}));

type TestTab = PrPanelTabData | { id: string; kind: 'files'; title: string };

function makeOpts(
  overrides: Partial<UsePrPanelIntegrationOptions<TestTab>> = {},
) {
  let tabs: TestTab[] = [{ id: 'files', kind: 'files', title: 'Files' }];
  const setArtifactPanelTabs = vi.fn(
    (u: TestTab[] | ((prev: TestTab[]) => TestTab[])) => {
      tabs = typeof u === 'function' ? u(tabs) : u;
    },
  );
  const opts: UsePrPanelIntegrationOptions<TestTab> = {
    managedMode: false,
    activeWorkspaceCwd: '/repo/main',
    artifactPanelOpenRef: { current: false },
    useFloatingArtifactPanel: false,
    getDefaultPanelWidth: () => 560,
    setArtifactPanelTabs,
    setActiveArtifactPanelTabId: vi.fn(),
    setArtifactPanelWidth: vi.fn(),
    setArtifactPanelOpen: vi.fn(),
    setArtifactPanelFullscreen: vi.fn(),
    closeArtifactPanel: vi.fn(),
    onReturnToEditor: vi.fn(),
    ...overrides,
  };
  return { opts, getTabs: () => tabs };
}

describe('PR right-panel quote insertion', () => {
  it('starts the quote on a fresh line only when text before the caret ends mid-line', () => {
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb) => {
        cb(0);
        return 1;
      });
    try {
      const quote = 'PR #42 quote\n\n';
      const midLine = makeOpts({
        getComposerTextBeforeCaret: () => 'Please help me post comments.',
      });
      const { result: r1 } = renderHook(() =>
        usePrPanelIntegration<TestTab>(midLine.opts),
      );
      act(() => r1.current.insertChatText?.(quote));
      expect(midLine.opts.onReturnToEditor).toHaveBeenNthCalledWith(
        1,
        `\n${quote}`,
      );

      // Caret at offset 0 (or empty draft) never prepends a stray newline.
      const atStart = makeOpts({ getComposerTextBeforeCaret: () => '' });
      const { result: r2 } = renderHook(() =>
        usePrPanelIntegration<TestTab>(atStart.opts),
      );
      act(() => r2.current.insertChatText?.(quote));
      expect(atStart.opts.onReturnToEditor).toHaveBeenNthCalledWith(1, quote);

      // Caret right after a line break (even with more lines below) needs no extra break.
      const alreadyBroken = makeOpts({
        getComposerTextBeforeCaret: () => 'draft\n',
      });
      const { result: r3 } = renderHook(() =>
        usePrPanelIntegration<TestTab>(alreadyBroken.opts),
      );
      act(() => r3.current.insertChatText?.(quote));
      expect(alreadyBroken.opts.onReturnToEditor).toHaveBeenNthCalledWith(
        1,
        quote,
      );

      // Hosts that do not supply the accessor keep the previous behavior.
      const noAccessor = makeOpts();
      const { result: r4 } = renderHook(() =>
        usePrPanelIntegration<TestTab>(noAccessor.opts),
      );
      act(() => r4.current.insertChatText?.(quote));
      expect(noAccessor.opts.onReturnToEditor).toHaveBeenNthCalledWith(
        1,
        quote,
      );
    } finally {
      rafSpy.mockRestore();
    }
  });
});

describe('PR right-panel integration, host wiring, and entry points', () => {
  beforeEach(() => {
    mockWorkspaceJsonRequest.mockReset();
    mockWorkspaceGitHubPullRequestFiles.mockReset();
    mockCapabilitiesRef.current = {
      features: [
        WORKSPACE_GITHUB_PR_DECISION_CAPABILITY,
        WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY,
        WORKSPACE_GITHUB_PR_DISCUSSION_CAPABILITY,
        WORKSPACE_GITHUB_PR_DISCUSSION_ACTIONS_CAPABILITY,
        WORKSPACE_GITHUB_PR_FILE_DIFF_CAPABILITY,
      ],
      workspaces: [{ id: 'ws-1', cwd: '/repo/main' }],
    };
  });

  it('opens/deduplicates PR tabs, syncs metadata, handles events, explicit cwd, capability gates, and drawer/docked insert', () => {
    const { opts, getTabs } = makeOpts();
    const { result } = renderHook(() => usePrPanelIntegration<TestTab>(opts));
    let handled = false;
    act(() => {
      handled =
        result.current.openPrLink?.({
          prNumber: 21419,
          prUrl: 'https://github.com/QwenLM/qwen-code/pull/21419',
          repo: 'github.com/QwenLM/qwen-code',
          section: 'summary',
        }) ?? false;
    });
    expect(handled).toBe(true);
    expect(opts.setArtifactPanelOpen).toHaveBeenCalledWith(true);
    const createdTab = getTabs().find((t) => t.kind === 'pr');
    expect(createdTab).toMatchObject({
      id: 'pr:github.com/qwenlm/qwen-code#21419',
      workspaceId: 'ws-1',
    });
    expect(createdTab).not.toHaveProperty('gitCwd');
    expect(createdTab).not.toHaveProperty('gitSessionId');

    act(() =>
      result.current.updateTabMeta('pr:github.com/qwenlm/qwen-code#21419', {
        title: 'test(core): tolerate fallback binary',
        state: 'open',
        isDraft: true,
        checks: 'passing',
      }),
    );
    act(() =>
      openPrPanel({
        prNumber: 21419,
        prUrl: 'https://github.com/QwenLM/qwen-code/pull/21419',
        repo: 'github.com/QwenLM/qwen-code',
        section: 'changes',
        fragment: 'issuecomment-9',
        ...({
          gitCwd: '/repo/wt',
          gitSessionId: 'sess-legacy',
        } as Record<string, unknown>),
      }),
    );
    const prTabs = getTabs().filter((t) => t.kind === 'pr');
    expect(prTabs).toHaveLength(1);
    expect(prTabs[0]).toMatchObject({
      title: '#21419 test(core): tolerate fallback binary',
      prState: 'draft',
      initialSection: 'changes',
      initialFragment: 'issuecomment-9',
      navigationSeq: 2,
    });
    expect(prTabs[0]).not.toHaveProperty('gitCwd');
    expect(prTabs[0]).not.toHaveProperty('gitSessionId');

    const noWs = makeOpts({
      activeWorkspaceCwd: undefined,
    });
    const { result: r2 } = renderHook(() =>
      usePrPanelIntegration<TestTab>(noWs.opts),
    );
    expect(
      r2.current.openPrLink?.({ prNumber: 77, prUrl: SAMPLE_PR_URL }),
    ).toBe(false);
    let opened = false;
    act(() => {
      opened =
        r2.current.openPrLink?.({
          prNumber: 77,
          prUrl: SAMPLE_PR_URL,
          workspaceCwd: '/repo/main',
        }) ?? false;
    });
    expect(opened).toBe(true);

    const { result: managed } = renderHook(() =>
      usePrPanelIntegration<TestTab>(makeOpts({ managedMode: true }).opts),
    );
    expect(managed.current.openPrLink).toBeNull();
    expect(managed.current.insertChatText).toBeNull();

    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb) => {
        cb(0);
        return 1;
      });
    try {
      const docked = makeOpts({
        artifactPanelOpenRef: { current: true },
        useFloatingArtifactPanel: false,
      });
      const { result: rD } = renderHook(() =>
        usePrPanelIntegration<TestTab>(docked.opts),
      );
      act(() => rD.current.insertChatText?.('PR #42 quote\n\n'));
      expect(docked.opts.closeArtifactPanel).not.toHaveBeenCalled();
      expect(docked.opts.setArtifactPanelFullscreen).toHaveBeenCalledWith(
        false,
      );
      expect(docked.opts.onReturnToEditor).toHaveBeenNthCalledWith(
        1,
        'PR #42 quote\n\n',
      );
      expect(docked.opts.onReturnToEditor).toHaveBeenNthCalledWith(2);

      const floating = makeOpts({
        artifactPanelOpenRef: { current: true },
        useFloatingArtifactPanel: true,
      });
      const { result: rF } = renderHook(() =>
        usePrPanelIntegration<TestTab>(floating.opts),
      );
      act(() => rF.current.insertChatText?.('PR #42 mobile\n\n'));
      expect(floating.opts.closeArtifactPanel).toHaveBeenCalledTimes(1);
    } finally {
      rafSpy.mockRestore();
    }

    const tab: PrPanelTabData = {
      id: 'pr:#42',
      kind: 'pr',
      title: '#42',
      workspaceCwd: '/repo/main',
      prNumber: 42,
      prUrl: SAMPLE_PR_URL,
    };
    expect(canRestorePrPanelTab(undefined, false)).toBe(true);
    expect(
      restorePrPanelTab(tab, [WORKSPACE_GITHUB_PR_DECISION_CAPABILITY], false),
    ).toEqual(tab);
    expect(restorePrPanelTab(tab, [], false)).toBeUndefined();
    expect(
      canRestorePrPanelTab([WORKSPACE_GITHUB_PR_DECISION_CAPABILITY], true),
    ).toBe(false);
  });

  it('wires PrPanelTabHost SDK discussion, comments, metadata sync, Add to chat, legacy fallback, and icons', async () => {
    const insertChatText = vi.fn<PrChatInserter>();
    const updateTabMeta = vi.fn<PrPanelTabMetaUpdater>();
    const tab: PrPanelTabData = {
      id: 'pr:org/repo#108',
      kind: 'pr',
      title: '#108',
      workspaceCwd: '/repo',
      prNumber: 108,
      prUrl: SAMPLE_PR_URL,
      repo: 'org/repo',
    };
    mockWorkspaceJsonRequest.mockImplementation(
      async (_ws: string, _p: string, route: string) => {
        if (route.includes('/decision')) return makeSampleDecisionResponse();
        if (route.includes('/discussion'))
          return makeSampleDiscussionResponse();
        if (route.includes('/files/diff')) {
          return makeSampleFileDiffResponse({
            path: 'packages/web-shell/new-file.ts',
          });
        }
        if (route.includes('/comments')) {
          return {
            v: 1,
            workspaceCwd: '/repo',
            prNumber: 108,
            comment: {
              id: 'ic-200',
              author: 'wenshao',
              createdAt: '2026-12-19T02:00:00Z',
              body: 'Thanks!',
              url: `${SAMPLE_PR_URL}#issuecomment-200`,
            },
          };
        }
        throw new Error(route);
      },
    );
    mockWorkspaceGitHubPullRequestFiles.mockResolvedValue(
      makeSampleFilesPayload(),
    );

    const { unmount } = render(
      enTree(
        <PrChatInsertContext.Provider value={insertChatText}>
          <PrPanelTabMetaContext.Provider value={updateTabMeta}>
            <PrPanelTabHost tab={tab} />
          </PrPanelTabMetaContext.Provider>
        </PrChatInsertContext.Provider>,
      ),
    );
    await waitFor(() =>
      expect(screen.getByText('Newest S2 comment.')).toBeTruthy(),
    );
    expect(updateTabMeta).toHaveBeenCalledWith('pr:org/repo#108', {
      title: 'feat(web-shell): right-panel PR view',
      state: 'open',
      isDraft: false,
      checks: 'failing',
    });
    const discCall = mockWorkspaceJsonRequest.mock.calls.find(
      (c) =>
        c[2] === 'GET /workspaces/:workspace/github/prs/:number/discussion',
    );
    expect(discCall?.[1]).toBe('/github/prs/108/discussion?repo=org%2Frepo');

    fireEvent.click(
      screen.getByTestId('pr-panel-report-add-to-chat-rule:verifier'),
    );
    expect(insertChatText).toHaveBeenCalledWith(
      expect.stringContaining('PR #108 — Sandbox Verifier'),
    );
    fireEvent.change(screen.getByTestId('pr-discussion-composer-input'), {
      target: { value: 'Thanks!' },
    });
    await act(async () =>
      fireEvent.click(screen.getByTestId('pr-discussion-composer-submit')),
    );
    await waitFor(() => expect(screen.getByText('Thanks!')).toBeTruthy());
    const commentCall = mockWorkspaceJsonRequest.mock.calls.find(
      (c) => c[2] === 'POST /workspaces/:workspace/github/prs/:number/comments',
    );
    expect(commentCall?.[1]).toBe('/github/prs/108/comments?repo=org%2Frepo');

    fireEvent.click(screen.getByTestId('pr-panel-tab-changes'));
    await waitFor(() =>
      expect(mockWorkspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
        108,
        undefined,
        undefined,
        'org/repo',
      ),
    );
    fireEvent.click(screen.getAllByTestId('pr-panel-file-add-to-chat')[0]!);
    expect(insertChatText).toHaveBeenLastCalledWith(
      `PR #108 — \`packages/web-shell/new-file.ts\` (+120 -0) — ${SAMPLE_PR_URL}\n\n`,
    );
    fireEvent.click(screen.getAllByTestId('pr-panel-file-toggle')[0]!);
    await waitFor(() =>
      expect(screen.getByTestId('pr-panel-file-diff')).toBeTruthy(),
    );
    const diffCall = mockWorkspaceJsonRequest.mock.calls.find(
      (c) =>
        c[2] === 'GET /workspaces/:workspace/github/prs/:number/files/diff',
    );
    expect(diffCall?.[1]).toContain('path=packages%2Fweb-shell%2Fnew-file.ts');
    expect(diffCall?.[1]).toContain('repo=org%2Frepo');
    expect(diffCall?.[1]).not.toContain('cwd=');
    expect(diffCall?.[1]).not.toContain('sessionId=');
    expect(diffCall?.[1]).toContain(`headSha=${SAMPLE_HEAD_SHA}`);

    // Manual refresh collapses rows and arms refresh=1 on the next expand,
    // while the diff request still carries the files-list headSha.
    fireEvent.click(screen.getByTestId('pr-panel-refresh'));
    await waitFor(() =>
      expect(mockWorkspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(2),
    );
    await waitFor(() =>
      expect(screen.getAllByTestId('pr-panel-file-toggle')).toHaveLength(3),
    );
    fireEvent.click(screen.getAllByTestId('pr-panel-file-toggle')[0]!);
    await waitFor(() =>
      expect(
        mockWorkspaceJsonRequest.mock.calls.filter(
          (c) =>
            c[2] === 'GET /workspaces/:workspace/github/prs/:number/files/diff',
        ),
      ).toHaveLength(2),
    );
    const refreshDiffCall = mockWorkspaceJsonRequest.mock.calls
      .filter(
        (c) =>
          c[2] === 'GET /workspaces/:workspace/github/prs/:number/files/diff',
      )
      .at(-1);
    expect(refreshDiffCall?.[1]).toContain(`headSha=${SAMPLE_HEAD_SHA}`);
    expect(refreshDiffCall?.[1]).toContain('refresh=1');
    unmount();

    // Legacy fallback without discussion or file-diff capability + tab icon states.
    mockWorkspaceJsonRequest.mockReset();
    mockCapabilitiesRef.current = {
      features: [WORKSPACE_GITHUB_PR_DECISION_CAPABILITY],
    };
    mockWorkspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    render(enTree(<PrPanelTabHost tab={tab} />));
    await waitFor(() =>
      expect(screen.getByText('Fallback recent comment.')).toBeTruthy(),
    );
    expect(
      mockWorkspaceJsonRequest.mock.calls.filter(
        (c) =>
          c[2] === 'GET /workspaces/:workspace/github/prs/:number/discussion',
      ),
    ).toHaveLength(0);
    fireEvent.click(screen.getByTestId('pr-panel-tab-changes'));
    await waitFor(() =>
      expect(screen.getAllByTestId('pr-panel-file-row')).toHaveLength(3),
    );
    expect(screen.queryAllByTestId('pr-panel-file-toggle')).toHaveLength(0);
    expect(
      mockWorkspaceJsonRequest.mock.calls.filter(
        (c) =>
          c[2] === 'GET /workspaces/:workspace/github/prs/:number/files/diff',
      ),
    ).toHaveLength(0);
    for (const s of ['open', 'draft', 'merged', 'closed', undefined] as const) {
      const r = render(<PrPanelTabIcon state={s} className="tab-icon" />);
      expect(r.container.querySelector('svg.tab-icon')).toBeTruthy();
      r.unmount();
    }
  });

  it('wires Open in panel buttons in SessionDetailsContent and GitHubPrDetailView', async () => {
    mockWorkspaceGitHubPullRequestFiles.mockResolvedValue({ available: false });
    mockCapabilitiesRef.current = { features: [] };
    const openPrLink = vi.fn<PrLinkOpener>(() => true);
    const onAction = vi.fn();
    const prUrl = 'https://github.com/QwenLM/qwen-code/pull/21419';
    const session: DaemonSessionSummary = {
      sessionId: 'sess-1',
      workspaceCwd: '/repo/main',
      updatedAt: '2026-12-19T00:00:00Z',
      promptCount: 2,
      prs: [
        {
          number: 21419,
          url: prUrl,
          state: 'open',
          isDraft: false,
          checks: 'passing',
          reviewDecision: 'approved',
          observedAt: '2026-12-19T00:00:00Z',
        },
      ],
    };
    const renderSession = (
      opener?: PrLinkOpener,
      readOnly?: boolean,
      onActionTriggered?: () => void,
    ) =>
      enTree(
        <PrLinkOpenerContext.Provider value={opener ?? null}>
          <SessionDetailsContent
            session={session}
            label="S1"
            time="now"
            readOnly={readOnly}
            onActionTriggered={onActionTriggered}
          />
        </PrLinkOpenerContext.Provider>,
      );
    const { rerender, unmount } = render(
      renderSession(openPrLink, false, onAction),
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Open PR #21419 in right panel' }),
    );
    expect(openPrLink).toHaveBeenCalledWith({
      prNumber: 21419,
      prUrl,
      repo: 'github.com/QwenLM/qwen-code',
      prState: 'open',
      workspaceCwd: '/repo/main',
    });
    expect(onAction).toHaveBeenCalledTimes(1);

    rerender(renderSession(openPrLink, true));
    expect(
      screen.queryByRole('button', { name: 'Open PR #21419 in right panel' }),
    ).toBeNull();
    unmount();

    render(
      enTree(
        <PrLinkOpenerContext.Provider value={openPrLink}>
          <GitHubPrDetailView
            pr={{
              number: 21419,
              title: 'test(core): tolerate fallback binary',
              url: prUrl,
              state: 'open',
              isDraft: false,
              author: 'wenshao',
              headRefName: 'fix/fallback',
              baseRefName: 'main',
              updatedAt: 1_760_000_000,
              checks: 'passing',
              reviewDecision: 'approved',
              labels: [],
            }}
            workspaceCwd="/repo/main"
            now={1_760_000_100}
            onBack={vi.fn()}
            onActionTriggered={onAction}
          />
        </PrLinkOpenerContext.Provider>,
      ),
    );
    fireEvent.click(await screen.findByTestId('pr-detail-open-in-panel'));
    expect(openPrLink).toHaveBeenLastCalledWith({
      prNumber: 21419,
      prUrl,
      repo: 'github.com/QwenLM/qwen-code',
      title: 'test(core): tolerate fallback binary',
      prState: 'open',
      workspaceCwd: '/repo/main',
    });
  });

  it('reveals and scrolls to PR comment links through PrPanelTabHost when Unresolved threads is selected, including repeated clicks', async () => {
    const scrolledTestIds: Array<string | null> = [];
    const scrollSpy = vi
      .spyOn(Element.prototype, 'scrollIntoView')
      .mockImplementation(function (this: Element) {
        scrolledTestIds.push(this.getAttribute('data-testid'));
      });

    try {
      mockWorkspaceJsonRequest.mockImplementation(
        async (_ws: string, _p: string, route: string) => {
          if (route.includes('/decision')) return makeSampleDecisionResponse();
          if (route.includes('/discussion')) {
            return makeSampleDiscussionResponse({
              comments: [
                {
                  id: 'IC_TARGET',
                  kind: 'issue_comment',
                  author: 'alice',
                  createdAt: '2026-12-19T01:00:00Z',
                  body: 'Target regular comment below the fold.',
                  url: `${SAMPLE_PR_URL}#issuecomment-777`,
                },
              ],
              reviewThreads: [
                {
                  id: 'RT_1',
                  isResolved: false,
                  isOutdated: false,
                  path: 'src/panel.ts',
                  line: 42,
                  comments: [
                    {
                      id: 'RTC_1',
                      author: 'bob',
                      createdAt: '2026-12-19T01:05:00Z',
                      body: 'Unresolved review thread comment.',
                      url: `${SAMPLE_PR_URL}#discussion_r101`,
                    },
                  ],
                },
              ],
            });
          }
          throw new Error(route);
        },
      );

      const { opts, getTabs } = makeOpts({ activeWorkspaceCwd: '/repo' });
      const { result } = renderHook(() => usePrPanelIntegration<TestTab>(opts));
      const currentPrTab = () => {
        const tab = getTabs().find((t): t is PrPanelTabData => t.kind === 'pr');
        if (!tab) throw new Error('PR tab not found');
        return tab;
      };

      act(() => {
        result.current.openPrLink?.({
          prNumber: 108,
          prUrl: SAMPLE_PR_URL,
          repo: 'org/repo',
          section: 'summary',
        });
      });

      const { rerender } = render(
        enTree(<PrPanelTabHost tab={currentPrTab()} />),
      );
      await waitFor(() =>
        expect(
          screen.getByTestId('pr-discussion-comment-IC_TARGET'),
        ).toBeTruthy(),
      );

      // Select Unresolved threads, hiding the regular comment.
      fireEvent.click(screen.getByTestId('pr-discussion-filter-unresolved'));
      expect(
        screen.queryByTestId('pr-discussion-comment-IC_TARGET'),
      ).toBeNull();

      // First click on the regular comment link clears filter, highlights, and scrolls.
      act(() => {
        result.current.openPrLink?.({
          prNumber: 108,
          prUrl: SAMPLE_PR_URL,
          repo: 'org/repo',
          fragment: 'issuecomment-777',
        });
      });
      rerender(enTree(<PrPanelTabHost tab={currentPrTab()} />));

      expect(
        screen
          .getByTestId('pr-discussion-filter-all')
          .getAttribute('aria-pressed'),
      ).toBe('true');
      expect(
        screen
          .getByTestId('pr-discussion-comment-IC_TARGET')
          .getAttribute('data-highlighted'),
      ).toBe('true');
      expect(scrolledTestIds).toEqual(['pr-discussion-comment-IC_TARGET']);

      // Re-select Unresolved threads and click the exact same comment link again.
      fireEvent.click(screen.getByTestId('pr-discussion-filter-unresolved'));
      expect(
        screen.queryByTestId('pr-discussion-comment-IC_TARGET'),
      ).toBeNull();

      act(() => {
        result.current.openPrLink?.({
          prNumber: 108,
          prUrl: SAMPLE_PR_URL,
          repo: 'org/repo',
          fragment: 'issuecomment-777',
        });
      });
      rerender(enTree(<PrPanelTabHost tab={currentPrTab()} />));

      expect(
        screen
          .getByTestId('pr-discussion-filter-all')
          .getAttribute('aria-pressed'),
      ).toBe('true');
      expect(
        screen
          .getByTestId('pr-discussion-comment-IC_TARGET')
          .getAttribute('data-highlighted'),
      ).toBe('true');
      expect(scrolledTestIds).toEqual([
        'pr-discussion-comment-IC_TARGET',
        'pr-discussion-comment-IC_TARGET',
      ]);
    } finally {
      scrollSpy.mockRestore();
    }
  });
});
