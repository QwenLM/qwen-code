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

function mount(stackSessions?: readonly DaemonSessionSummary[]) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const view = (
    <PrPanelView
      workspaceCwd="/repo"
      prNumber={108}
      prUrl={SAMPLE_PR_URL}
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

function stubRetargetRoutes() {
  workspaceJsonRequest.mockImplementation(
    (
      _selector: string,
      path: string,
      _route: string,
      init?: { method?: string },
    ) => {
      if (path.includes('/retarget-info')) {
        return Promise.resolve({
          state: 'open',
          isCrossRepository: false,
          title: 'feat(web-shell): retarget files',
          headRefName: 'feat/child',
          baseRefName: 'feat/parent',
          defaultBranch: 'main',
          branches: ['main', 'feat/parent'],
          viewerLogin: 'wenshao',
          viewerCanUpdate: true,
        });
      }
      if (path.includes('/merge-info')) {
        return Promise.resolve({
          state: 'open',
          isDraft: false,
          title: 'feat(web-shell): retarget files',
          headSha: SAMPLE_HEAD_SHA,
          headRefName: 'feat/child',
          baseRefName: 'feat/parent',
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
          previousBaseRefName: 'feat/parent',
          baseRefName: 'main',
          headRefName: 'feat/child',
        });
      }
      return Promise.resolve(
        makeSampleDecisionResponse(
          {},
          { headRefName: 'feat/child', baseRefName: 'feat/parent' },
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
    const warning = document.body.querySelector(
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
    stubRetargetRoutes();
    mount(makeStackedPrSessions());
    await flush();

    await act(async () => byId('pr-panel-merge-btn')!.click());
    await flush();
    const warning = document.body.querySelector(
      '[data-web-shell-merge-pr-stack-warning="open-upstream"]',
    );
    expect(warning?.textContent).toContain('#101');
    expect(warning?.textContent).toContain('feat/parent');
  });

  it('reports the open downstream PR after merging', async () => {
    await openStackedMerge();
    const submit = document.body.querySelector<HTMLButtonElement>(
      '[data-web-shell-merge-pr-submit]',
    );
    expect(submit!.disabled).toBe(false);
    await act(async () => submit!.click());
    expect(container.textContent).toContain('PR merged.');
    expect(container.textContent).toContain('#109');
  });

  it('opens retarget from the upstream warning', async () => {
    await openStackedMerge();
    const shortcut = document.body.querySelector<HTMLButtonElement>(
      '[data-web-shell-merge-pr-open-retarget]',
    );
    expect(shortcut).not.toBeNull();
    await act(async () => {
      shortcut?.click();
    });
    await flush();
    expect(
      document.body.querySelector('[data-web-shell-retarget-pr-dialog="108"]'),
    ).not.toBeNull();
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
    expect(
      document.body.querySelector('[data-testid="pr-panel-menu-retarget"]'),
    ).toBeNull();
  });

  it('reloads loaded files after a successful retarget', async () => {
    stubRetargetRoutes();
    workspaceGitHubPullRequestFiles
      .mockResolvedValueOnce(
        makeSampleFilesPayload({
          files: [
            {
              path: 'packages/web-shell/old-base-file.ts',
              additions: 1,
              deletions: 0,
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        makeSampleFilesPayload({
          files: [
            {
              path: 'packages/web-shell/new-base-file.ts',
              additions: 1,
              deletions: 0,
            },
          ],
        }),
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
    const submit = document.body.querySelector<HTMLButtonElement>(
      '[data-web-shell-retarget-submit-direct]',
    );
    expect(submit?.disabled).toBe(false);
    await act(async () => {
      submit?.click();
    });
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
    const submit = document.body.querySelector<HTMLButtonElement>(
      '[data-web-shell-retarget-submit-direct]',
    );
    await act(async () => {
      submit?.click();
    });
    await flush();
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveNew(
        makeSampleFilesPayload({
          files: [
            {
              path: 'packages/web-shell/new-base-file.ts',
              additions: 1,
              deletions: 0,
            },
          ],
        }),
      );
    });
    await flush();
    await act(async () => {
      resolveOld(
        makeSampleFilesPayload({
          files: [
            {
              path: 'packages/web-shell/old-base-file.ts',
              additions: 1,
              deletions: 0,
            },
          ],
        }),
      );
    });
    await flush();

    expect(container.textContent).toContain('new-base-file.ts');
    expect(container.textContent).not.toContain('old-base-file.ts');
  });
});
