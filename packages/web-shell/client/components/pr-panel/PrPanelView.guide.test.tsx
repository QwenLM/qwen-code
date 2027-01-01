// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonGitHubPrReviewGuideResponse } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { PrPanelView, type PrPanelViewProps } from './PrPanelView';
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
    'workspace_github_pr_review_guide',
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

const SAMPLE_GUIDE_RESPONSE: DaemonGitHubPrReviewGuideResponse = {
  v: 1,
  workspaceCwd: '/repo',
  status: 'ready',
  stale: false,
  cached: true,
  inFlight: false,
  currentHeadSha: SAMPLE_HEAD_SHA,
  guide: {
    headSha: SAMPLE_HEAD_SHA,
    generatedAt: '2026-12-22T12:00:00.000Z',
    summary: 'Walks through the PR panel changes.',
    stops: [
      {
        id: 'panel-view',
        title: 'PR panel view updates',
        summary: 'Integrates review guide tab.',
        files: [
          {
            path: 'packages/web-shell/client/components/pr-panel/PrPanelView.tsx',
            status: 'modified',
            additions: 40,
            deletions: 4,
          },
        ],
        changes: ['Add Guide tab'],
        lookClosely: {
          kind: 'risk',
          note: 'Ensure opening Guide tab never triggers POST automatically.',
        },
      },
    ],
    mechanicalFiles: [],
    totalFiles: 1,
  },
};

let container: HTMLDivElement;
let root: Root;

function mount(props: Partial<PrPanelViewProps> = {}) {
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
          {...props}
        />
      </I18nProvider>,
    );
  });
}

const byId = <T extends HTMLElement = HTMLElement>(id: string) =>
  container.querySelector<T>(`[data-testid="${id}"]`);

const flush = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  workspaceGitHubPullRequestFiles.mockReset();
  workspaceJsonRequest.mockReset();
  vi.restoreAllMocks();
});

describe('PrPanelView Guide integration', () => {
  it('lazy-loads cached guide only on Guide tab click, jumps to filtered Changes on file click, and inserts Ask about this stop text', async () => {
    const onAddToChatText = vi.fn();
    workspaceGitHubPullRequestFiles.mockResolvedValue(makeSampleFilesPayload());
    workspaceJsonRequest.mockImplementation(
      async (_ws: string, path: string, _label: string) => {
        if (path.includes('/decision')) return makeSampleDecisionResponse();
        if (path.includes('/review-guide')) return SAMPLE_GUIDE_RESPONSE;
        throw new Error(`Unexpected request: ${path}`);
      },
    );

    mount({ onAddToChatText });
    await flush();

    // Opening PR panel on Summary does NOT call review-guide at all.
    expect(
      workspaceJsonRequest.mock.calls.some((call) =>
        String(call[1]).includes('/review-guide'),
      ),
    ).toBe(false);

    // Switching to Guide issues a GET (read-only) request.
    await act(async () => byId('pr-panel-tab-guide')!.click());
    await flush();
    const guideCalls = workspaceJsonRequest.mock.calls.filter((call) =>
      String(call[1]).includes('/review-guide'),
    );
    expect(guideCalls).toHaveLength(1);
    expect(guideCalls[0]![3]?.method).toBeUndefined();
    expect(byId('pr-guide-active-stop')?.textContent).toContain(
      'PR panel view updates',
    );

    // Ask about this stop writes formatted prompt into chat callback.
    await act(async () => byId('pr-guide-ask-stop')!.click());
    expect(onAddToChatText).toHaveBeenCalledWith(
      expect.stringContaining('PR #108 — Review Guide (Stop 1/1'),
    );

    // Clicking a file switches to Changes tab and pre-populates file filter.
    await act(async () => byId('pr-guide-file-btn')!.click());
    await flush();
    expect(byId('pr-panel-tab-changes')?.getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(1);
    const filterInput = byId<HTMLInputElement>('pr-panel-file-filter');
    expect(filterInput?.value).toBe(
      'packages/web-shell/client/components/pr-panel/PrPanelView.tsx',
    );
  });
});
