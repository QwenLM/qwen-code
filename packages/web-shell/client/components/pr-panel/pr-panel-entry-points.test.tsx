// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type {
  DaemonGitHubPullRequest,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { GitHubPrDetailView } from '../dialogs/GitHubPrDetailView';
import { SessionDetailsContent } from '../sidebar/SessionDetailsTooltip';
import { PrLinkOpenerContext, type PrLinkOpener } from './pr-link';

afterEach(cleanup);

const mockClient = {
  workspaceJsonRequest: vi.fn(),
  workspaceByCwd: () => ({
    workspaceGitHubPullRequestFiles: vi
      .fn()
      .mockResolvedValue({ available: false }),
  }),
};
const mockWorkspaceValue = {
  client: mockClient,
  capabilities: { features: [] as string[] },
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => mockWorkspaceValue,
}));

const SESSION: DaemonSessionSummary = {
  sessionId: 'sess-1',
  workspaceCwd: '/repo/main',
  updatedAt: '2026-12-19T00:00:00Z',
  promptCount: 2,
  prs: [
    {
      number: 21419,
      url: 'https://github.com/QwenLM/qwen-code/pull/21419',
      state: 'open',
      isDraft: false,
      checks: 'passing',
      reviewDecision: 'approved',
      observedAt: '2026-12-19T00:00:00Z',
    },
  ],
};

const PR_ITEM: DaemonGitHubPullRequest = {
  number: 21419,
  title: 'test(core): tolerate fallback binary',
  url: 'https://github.com/QwenLM/qwen-code/pull/21419',
  state: 'open',
  isDraft: false,
  author: 'wenshao',
  headRefName: 'fix/fallback',
  baseRefName: 'main',
  updatedAt: 1_760_000_000,
  checks: 'passing',
  reviewDecision: 'approved',
  labels: [],
};

describe('PR right-panel entry points', () => {
  it('opens PR in right panel from SessionDetailsContent when opener context is present', () => {
    const openPrLink = vi.fn<PrLinkOpener>(() => true);
    const onActionTriggered = vi.fn();

    render(
      <I18nProvider initialLanguage="en">
        <PrLinkOpenerContext.Provider value={openPrLink}>
          <SessionDetailsContent
            session={SESSION}
            label="Session 1"
            time="just now"
            onActionTriggered={onActionTriggered}
          />
        </PrLinkOpenerContext.Provider>
      </I18nProvider>,
    );

    const btn = screen.getByRole('button', {
      name: 'Open PR #21419 in right panel',
    });
    fireEvent.click(btn);

    expect(openPrLink).toHaveBeenCalledWith({
      prNumber: 21419,
      prUrl: 'https://github.com/QwenLM/qwen-code/pull/21419',
      repo: 'QwenLM/qwen-code',
      prState: 'open',
      workspaceCwd: '/repo/main',
      gitSessionId: 'sess-1',
    });
    expect(onActionTriggered).toHaveBeenCalledTimes(1);
  });

  it('hides Open in panel button in SessionDetailsContent when readOnly or context is absent', () => {
    const { rerender } = render(
      <I18nProvider initialLanguage="en">
        <SessionDetailsContent
          session={SESSION}
          label="Session 1"
          time="just now"
        />
      </I18nProvider>,
    );
    expect(
      screen.queryByRole('button', { name: 'Open PR #21419 in right panel' }),
    ).toBeNull();

    rerender(
      <I18nProvider initialLanguage="en">
        <PrLinkOpenerContext.Provider value={() => true}>
          <SessionDetailsContent
            session={SESSION}
            label="Session 1"
            time="just now"
            readOnly
          />
        </PrLinkOpenerContext.Provider>
      </I18nProvider>,
    );
    expect(
      screen.queryByRole('button', { name: 'Open PR #21419 in right panel' }),
    ).toBeNull();
  });

  it('opens PR in right panel from GitHubPrDetailView when opener context is present', async () => {
    const openPrLink = vi.fn<PrLinkOpener>(() => true);
    const onActionTriggered = vi.fn();

    render(
      <I18nProvider initialLanguage="en">
        <PrLinkOpenerContext.Provider value={openPrLink}>
          <GitHubPrDetailView
            pr={PR_ITEM}
            workspaceCwd="/repo/main"
            gitCwd="/repo/wt"
            gitSessionId="sess-1"
            now={1_760_000_100}
            onBack={vi.fn()}
            onActionTriggered={onActionTriggered}
          />
        </PrLinkOpenerContext.Provider>
      </I18nProvider>,
    );

    const button = await screen.findByTestId('pr-detail-open-in-panel');
    fireEvent.click(button);
    expect(openPrLink).toHaveBeenCalledWith({
      prNumber: 21419,
      prUrl: 'https://github.com/QwenLM/qwen-code/pull/21419',
      repo: 'QwenLM/qwen-code',
      title: 'test(core): tolerate fallback binary',
      prState: 'open',
      workspaceCwd: '/repo/main',
      gitCwd: '/repo/wt',
      gitSessionId: 'sess-1',
    });
    expect(onActionTriggered).toHaveBeenCalledTimes(1);
  });
});
