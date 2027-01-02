// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonGitHubPullRequestFiles,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { StackCatalogSessionsContext } from '../sidebar/session-pr-stack-context';
import { PrPanelView } from './PrPanelView';
import {
  SAMPLE_HEAD_SHA,
  SAMPLE_NOW_SECONDS,
  SAMPLE_PR_URL,
  makeSampleDecisionResponse,
  makeSampleFilesPayload,
  makePromotionPrSessions,
  makeStackedPrSessions,
} from '../../test/pr-panel-fixtures';
const workspaceGitHubPullRequestFiles = vi.fn();
const workspaceJsonRequest = vi.fn();
const workspaceMockState = {
  features: [
    'workspace_github_pr_decision',
    'workspace_github_pr_actions',
    'workspace_github_pr_retarget',
  ],
};
const mockClient = {
  workspaceByCwd: () => ({ workspaceGitHubPullRequestFiles }),
  workspaceJsonRequest,
};
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client: mockClient,
    capabilities: { features: workspaceMockState.features },
  }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let container: HTMLDivElement;
let root: Root;
const flush = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
const byId = <T extends HTMLElement = HTMLElement>(id: string) =>
  container.querySelector<T>(`[data-testid="${id}"]`);
const qd = (sel: string) => document.body.querySelector(sel);
const qdBtn = (sel: string) =>
  document.body.querySelector<HTMLButtonElement>(sel);
const filesPayloadWith = (filePath: string) =>
  makeSampleFilesPayload({
    files: [{ path: filePath, additions: 1, deletions: 0 }],
  });
const retargetInfoResponse = (
  defaultBranch = 'main',
  baseRefName = 'feat/parent',
) => ({
  state: 'open',
  isCrossRepository: false,
  title: 'feat(web-shell): retarget files',
  headRefName: 'feat/child',
  baseRefName,
  defaultBranch,
  branches: [defaultBranch, baseRefName],
  viewerLogin: 'wenshao',
  viewerCanUpdate: true,
});
function mount(stackSessions?: readonly DaemonSessionSummary[]) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  showPr(108, stackSessions);
}
function showPr(
  number: number,
  stackSessions?: readonly DaemonSessionSummary[],
) {
  const view = (
    <PrPanelView
      workspaceCwd="/repo"
      prNumber={number}
      prUrl={SAMPLE_PR_URL.replace('/108', `/${number}`)}
      repo="org/repo"
      now={SAMPLE_NOW_SECONDS}
    />
  );
  act(() => {
    root.render(
      <I18nProvider language="en">
        {stackSessions ? (
          <StackCatalogSessionsContext.Provider
            value={{
              subscribe: () => () => undefined,
              getRevision: () => 1,
              peek: () => stackSessions,
            }}
          >
            {view}
          </StackCatalogSessionsContext.Provider>
        ) : (
          view
        )}
      </I18nProvider>,
    );
  });
}
async function openOverflowMenu() {
  const trigger = byId<HTMLButtonElement>('pr-panel-overflow-trigger')!;
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
  await flush();
}
function stubRetargetRoutes(
  options: {
    baseRefName?: string;
    defaultBranch?: string;
    number?: number;
    retargetInfo?: () => Promise<unknown>;
  } = {},
) {
  const baseRefName = options.baseRefName ?? 'feat/parent';
  const defaultBranch = options.defaultBranch ?? 'main';
  workspaceJsonRequest.mockImplementation(
    (
      _selector: string,
      path: string,
      _route: string,
      init?: { method?: string },
    ) => {
      if (path.includes('/retarget-info')) {
        if (options.retargetInfo) return options.retargetInfo();
        return Promise.resolve(
          retargetInfoResponse(defaultBranch, baseRefName),
        );
      }
      if (path.includes('/merge-info')) {
        return Promise.resolve({
          state: 'open',
          isDraft: false,
          title: 'feat(web-shell): retarget files',
          headSha: SAMPLE_HEAD_SHA,
          headRefName: 'feat/child',
          baseRefName,
          mergeable: 'mergeable',
          mergeStateStatus: 'clean',
          allowedMergeMethods: ['squash'],
          autoMergeAllowed: false,
          autoMergeRequest: null,
          viewerLogin: 'wenshao',
        });
      }
      if (path.includes('/merge') && init?.method === 'POST') {
        return Promise.resolve({
          merged: true,
          method: 'squash',
          message: 'Merged.',
        });
      }
      if (path.includes('/retarget') && init?.method === 'POST') {
        return Promise.resolve({
          retargeted: true,
          previousBaseRefName: baseRefName,
          baseRefName: defaultBranch,
          headRefName: 'feat/child',
        });
      }
      const number = options.number ?? 108;
      return Promise.resolve(
        makeSampleDecisionResponse(
          {},
          {
            number,
            url: SAMPLE_PR_URL.replace('/108', `/${number}`),
            headRefName: number === 109 ? 'feat/next' : 'feat/child',
            baseRefName,
          },
        ),
      );
    },
  );
}
afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  container?.remove();
  document.body.innerHTML = '';
  workspaceGitHubPullRequestFiles.mockReset();
  workspaceJsonRequest.mockReset();
  workspaceMockState.features = [
    'workspace_github_pr_decision',
    'workspace_github_pr_actions',
    'workspace_github_pr_retarget',
  ];
  vi.restoreAllMocks();
});
describe('PrPanelView retarget support', () => {
  async function openStackedMerge() {
    stubRetargetRoutes();
    mount(makeStackedPrSessions());
    await flush();
    await act(async () => byId('pr-panel-merge-btn')!.click());
    await flush();
    const warning = qd(
      '[data-web-shell-merge-pr-stack-warning="open-upstream"]',
    );
    expect(warning?.textContent).toContain('#101');
    expect(warning?.textContent).toContain('feat/parent');
  }
  it('derives the merge guardrail from the catalog when retarget capability is absent', async () => {
    workspaceMockState.features = [
      'workspace_github_pr_decision',
      'workspace_github_pr_actions',
    ];
    await openStackedMerge();
  });
  it.each(['feat/parent', 'main'])(
    'reports the open downstream PR after merging into %s',
    async (base) => {
      stubRetargetRoutes({ baseRefName: base });
      mount(makeStackedPrSessions());
      await flush();
      await act(async () => byId('pr-panel-merge-btn')!.click());
      await flush();
      const submit = qdBtn('[data-web-shell-merge-pr-submit]');
      expect(submit!.disabled).toBe(false);
      await act(async () => submit!.click());
      expect(container.textContent).toContain('PR merged.');
      expect(container.textContent).toContain('#109');
    },
  );
  it('opens retarget from the upstream warning', async () => {
    await openStackedMerge();
    const shortcut = qdBtn('[data-web-shell-merge-pr-open-retarget]');
    expect(shortcut).not.toBeNull();
    await act(async () => shortcut?.click());
    await flush();
    expect(qd('[data-web-shell-retarget-pr-dialog="108"]')).not.toBeNull();
  });
  it('hides all overflow actions including Change base for read-only viewers', async () => {
    workspaceJsonRequest.mockResolvedValue(
      makeSampleDecisionResponse({}, { viewerPermission: 'read' }),
    );
    mount();
    await flush();
    expect(byId('pr-panel-overflow-trigger')).toBeNull();
  });
  it('hides the retarget menu item when workspace_github_pr_retarget is not advertised', async () => {
    workspaceMockState.features = [
      'workspace_github_pr_decision',
      'workspace_github_pr_actions',
    ];
    stubRetargetRoutes();
    mount();
    await flush();
    await openOverflowMenu();
    expect(qd('[data-testid="pr-panel-menu-retarget"]')).toBeNull();
  });
  it('reloads loaded files after a successful retarget', async () => {
    stubRetargetRoutes();
    workspaceGitHubPullRequestFiles
      .mockResolvedValueOnce(
        filesPayloadWith('packages/web-shell/old-base-file.ts'),
      )
      .mockResolvedValueOnce(
        filesPayloadWith('packages/web-shell/new-base-file.ts'),
      );
    mount();
    await flush();
    await act(async () => byId('pr-panel-tab-changes')!.click());
    await flush();
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('old-base-file.ts');
    await openOverflowMenu();
    await act(async () =>
      document.body
        .querySelector<HTMLElement>('[data-testid="pr-panel-menu-retarget"]')!
        .click(),
    );
    await flush();
    const submit = qdBtn('[data-web-shell-retarget-submit-direct]');
    expect(submit?.disabled).toBe(false);
    await act(async () => submit?.click());
    await flush();
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('new-base-file.ts');
    expect(container.textContent).not.toContain('old-base-file.ts');
  });
  it('discards an in-flight files request and reloads after retarget', async () => {
    stubRetargetRoutes();
    let resolveOld!: (value: DaemonGitHubPullRequestFiles) => void;
    let resolveNew!: (value: DaemonGitHubPullRequestFiles) => void;
    workspaceGitHubPullRequestFiles
      .mockImplementationOnce(
        () =>
          new Promise<DaemonGitHubPullRequestFiles>((resolve) => {
            resolveOld = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<DaemonGitHubPullRequestFiles>((resolve) => {
            resolveNew = resolve;
          }),
      );
    mount();
    await flush();
    await act(async () => byId('pr-panel-tab-changes')!.click());
    await flush();
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(1);
    await openOverflowMenu();
    await act(async () =>
      document.body
        .querySelector<HTMLElement>('[data-testid="pr-panel-menu-retarget"]')!
        .click(),
    );
    await flush();
    const submit = qdBtn('[data-web-shell-retarget-submit-direct]');
    await act(async () => submit?.click());
    await flush();
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolveNew(filesPayloadWith('packages/web-shell/new-base-file.ts'));
    });
    await flush();
    await act(async () => {
      resolveOld(filesPayloadWith('packages/web-shell/old-base-file.ts'));
    });
    await flush();
    expect(container.textContent).toContain('new-base-file.ts');
    expect(container.textContent).not.toContain('old-base-file.ts');
  });
  it('clears the stack warning when retarget-info reports the base is the default branch', async () => {
    stubRetargetRoutes({ baseRefName: 'stable', defaultBranch: 'stable' });
    mount(makePromotionPrSessions());
    await flush();
    await flush();
    await act(async () => byId('pr-panel-merge-btn')!.click());
    await flush();
    expect(qd('[data-web-shell-merge-pr-stack-warning]')).toBeNull();
  });
  it('strips only one remote prefix from the prefetched default branch', async () => {
    stubRetargetRoutes({ defaultBranch: 'origin/origin/feat/parent' });
    mount(makeStackedPrSessions());
    await flush();
    await act(async () => byId('pr-panel-merge-btn')!.click());
    await flush();
    expect(
      qd('[data-web-shell-merge-pr-stack-warning="open-upstream"]')
        ?.textContent,
    ).toContain('#101');
  });
  it('recovers the recommended merged destination with the live Change base read', async () => {
    const sessions = makeStackedPrSessions();
    Object.assign(sessions[0]!.prs![0]!, {
      state: 'merged',
      baseRefName: 'release/2',
    });
    const retargetInfo = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({
        ...retargetInfoResponse(),
        branches: ['main', 'release/2'],
      });
    stubRetargetRoutes({ retargetInfo });
    mount(sessions);
    await flush();
    expect(retargetInfo).toHaveBeenCalledTimes(1);
    await openOverflowMenu();
    await act(async () =>
      qdBtn('[data-testid="pr-panel-menu-retarget"]')!.click(),
    );
    await flush();
    expect(retargetInfo).toHaveBeenCalledTimes(2);
    expect(
      qd('[data-web-shell-retarget-upstream-merged-banner]')?.textContent,
    ).toContain('#101');
    const select = document.querySelector<HTMLSelectElement>(
      '[data-web-shell-retarget-branch-select]',
    )!;
    expect(select.value).toBe('release/2');
    expect(select.selectedOptions[0]?.textContent).toContain('Recommended');
  });
  it('keeps the second PR lookup when the first one resolves last', async () => {
    const sessions = makeStackedPrSessions();
    const old =
      Promise.withResolvers<ReturnType<typeof retargetInfoResponse>>();
    const retargetInfo = vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockResolvedValue(retargetInfoResponse('main', 'feat/child'));
    stubRetargetRoutes({ retargetInfo });
    mount(sessions);
    await flush();
    expect(retargetInfo).toHaveBeenCalledOnce();
    stubRetargetRoutes({
      retargetInfo,
      baseRefName: 'feat/child',
      number: 109,
    });
    showPr(109, sessions);
    await flush();
    expect(retargetInfo).toHaveBeenCalledTimes(2);
    await act(async () => old.resolve(retargetInfoResponse('feat/child')));
    await act(async () => byId('pr-panel-merge-btn')!.click());
    await flush();
    expect(
      qd('[data-web-shell-merge-pr-stack-warning="open-upstream"]')
        ?.textContent,
    ).toContain('#108');
    expect(retargetInfo).toHaveBeenCalledTimes(2);
  });
  it('hides the open-upstream warning until fallback retarget-info resolves', async () => {
    let resolveInfo!: (value: unknown) => void;
    stubRetargetRoutes({
      retargetInfo: () =>
        new Promise((resolve) => {
          resolveInfo = resolve;
        }),
    });
    mount(makeStackedPrSessions());
    await flush();
    await act(async () => byId('pr-panel-merge-btn')!.click());
    await flush();
    expect(qd('[data-web-shell-merge-pr-stack-warning]')).toBeNull();
    expect(
      workspaceJsonRequest.mock.calls.filter(([, path]) =>
        path.includes('/retarget-info'),
      ),
    ).toHaveLength(1);
    await act(async () => resolveInfo(retargetInfoResponse()));
    await flush();
    expect(
      qd('[data-web-shell-merge-pr-stack-warning="open-upstream"]')
        ?.textContent,
    ).toContain('#101');
  });
  it('keeps the open upstream until the retry confirms the base is the default', async () => {
    const retry =
      Promise.withResolvers<ReturnType<typeof retargetInfoResponse>>();
    const retargetInfo = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockReturnValueOnce(retry.promise);
    stubRetargetRoutes({ retargetInfo });
    mount(makeStackedPrSessions());
    await flush();
    expect(retargetInfo).toHaveBeenCalledTimes(1);
    await act(async () => byId('pr-panel-merge-btn')!.click());
    await flush();
    expect(
      qd('[data-web-shell-merge-pr-stack-warning="open-upstream"]')
        ?.textContent,
    ).toContain('#101');
    expect(retargetInfo).toHaveBeenCalledTimes(2);
    await act(async () => retry.resolve(retargetInfoResponse('feat/parent')));
    await flush();
    expect(qd('[data-web-shell-merge-pr-stack-warning]')).toBeNull();
  });
  it('does not infer a merged upstream when both lookups fail', async () => {
    const retargetInfo = vi.fn().mockRejectedValue(new Error('offline'));
    stubRetargetRoutes({ retargetInfo });
    const sessions = makeStackedPrSessions();
    sessions[0]!.prs![0]!.state = 'merged';
    mount(sessions);
    await flush();
    await act(async () => byId('pr-panel-merge-btn')!.click());
    await flush();
    expect(retargetInfo).toHaveBeenCalledTimes(2);
    expect(qd('[data-web-shell-merge-pr-summary]')).not.toBeNull();
    expect(qd('[data-web-shell-merge-pr-stack-warning]')).toBeNull();
  });
  it('masks unknown-default merged stack warnings on old daemons', async () => {
    workspaceMockState.features = [
      'workspace_github_pr_decision',
      'workspace_github_pr_actions',
    ];
    stubRetargetRoutes({ baseRefName: 'release/2.0' });
    mount(makePromotionPrSessions('release/2.0'));
    await flush();
    await act(async () => byId('pr-panel-merge-btn')!.click());
    await flush();
    expect(qd('[data-web-shell-merge-pr-stack-warning]')).toBeNull();
  });
});
