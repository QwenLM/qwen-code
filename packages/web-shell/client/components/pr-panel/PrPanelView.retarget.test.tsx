// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonGitHubPullRequestFiles } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { PrPanelView } from './PrPanelView';
import {
  SAMPLE_HEAD_SHA,
  SAMPLE_NOW_SECONDS,
  SAMPLE_PR_URL,
  makeSampleDecisionResponse,
  makeSampleFilesPayload,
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

function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <PrPanelView
          workspaceCwd="/repo"
          prNumber={108}
          prUrl={SAMPLE_PR_URL}
          repo="org/repo"
          now={SAMPLE_NOW_SECONDS}
        />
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
          isDraft: false,
          isCrossRepository: false,
          title: 'feat(web-shell): retarget files',
          headSha: SAMPLE_HEAD_SHA,
          headRefName: 'feat/child',
          baseRefName: 'feat/parent',
          defaultBranch: 'main',
          branches: ['main', 'feat/parent'],
          viewerLogin: 'wenshao',
          viewerCanUpdate: true,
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
  it('hides all overflow actions including Change base for read-only viewers', async () => {
    workspaceJsonRequest.mockResolvedValue(
      makeSampleDecisionResponse({}, { viewerPermission: 'read' }),
    );
    mount();
    await flush();

    expect(byId('pr-panel-overflow-trigger')).toBeNull();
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
