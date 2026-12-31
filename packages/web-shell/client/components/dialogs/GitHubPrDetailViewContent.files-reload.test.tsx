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
  DaemonGitHubPullRequest,
  DaemonGitHubPullRequestFiles,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { GitHubPrDetailViewContent } from './GitHubPrDetailViewContent';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HEAD_SHA = 'abcdef1234567890abcdef1234567890abcdef12';

function samplePr(): DaemonGitHubPullRequest {
  return {
    number: 108,
    title: 'feat(web-shell): retarget file refresh',
    url: 'https://github.com/org/repo/pull/108',
    author: 'octocat',
    headRefName: 'feat/child',
    baseRefName: 'feat/parent',
    state: 'open',
    reviewDecision: 'approved',
    checks: 'passing',
    updatedAt: 1_800_000_000,
  };
}

function filesPayload(path: string): DaemonGitHubPullRequestFiles {
  return {
    v: 1,
    workspaceCwd: '/repo',
    available: true,
    files: [{ path, additions: 1, deletions: 0 }],
    hiddenCount: 0,
    additions: 1,
    deletions: 0,
    headSha: HEAD_SHA,
  };
}

describe('GitHubPrDetailViewContent file reload on decision mutation', () => {
  let container: HTMLDivElement;
  let root: Root;

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    container?.remove();
  });

  async function flush() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it('refetches files and discards an in-flight response after a decision mutation', async () => {
    let resolveFirst!: (value: DaemonGitHubPullRequestFiles) => void;
    let resolveSecond!: (value: DaemonGitHubPullRequestFiles) => void;
    const listFiles = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<DaemonGitHubPullRequestFiles>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<DaemonGitHubPullRequestFiles>((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const onDecisionMutated = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <GitHubPrDetailViewContent
            pr={samplePr()}
            workspaceCwd="/repo"
            repo="org/repo"
            now={1_800_000_000}
            onBack={vi.fn()}
            onDecisionMutated={onDecisionMutated}
            listFiles={listFiles}
            decisionSupported
            readOnly={false}
            renderDecisionConsole={({ onDecisionMutated: mutated }) => (
              <button
                type="button"
                data-testid="mutate-decision"
                onClick={() => mutated?.(true)}
              >
                Change base
              </button>
            )}
          />
        </I18nProvider>,
      );
    });
    await flush();
    expect(listFiles).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-testid="mutate-decision"]'),
    ).not.toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="mutate-decision"]')!
        .click();
    });
    expect(onDecisionMutated).toHaveBeenCalledTimes(1);
    expect(listFiles).toHaveBeenCalledTimes(2);
    expect(onDecisionMutated.mock.calls[0]?.[0]).toBe(true);

    await act(async () => {
      resolveFirst(filesPayload('packages/web-shell/old-base-file.ts'));
    });
    await flush();
    expect(container.textContent).not.toContain('old-base-file.ts');

    await act(async () => {
      resolveSecond(filesPayload('packages/web-shell/new-base-file.ts'));
    });
    await flush();
    expect(container.textContent).toContain('new-base-file.ts');
    expect(container.textContent).not.toContain('old-base-file.ts');
  });

  it('does not refetch files for a non-diff decision mutation', async () => {
    const listFiles = vi
      .fn()
      .mockResolvedValue(filesPayload('packages/web-shell/kept-file.ts'));
    const onDecisionMutated = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <GitHubPrDetailViewContent
            pr={samplePr()}
            workspaceCwd="/repo"
            repo="org/repo"
            now={1_800_000_000}
            onBack={vi.fn()}
            onDecisionMutated={onDecisionMutated}
            listFiles={listFiles}
            decisionSupported
            readOnly={false}
            renderDecisionConsole={({ onDecisionMutated: mutated }) => (
              <button
                type="button"
                data-testid="mutate-labels"
                onClick={() => mutated?.()}
              >
                Add label
              </button>
            )}
          />
        </I18nProvider>,
      );
    });
    await flush();
    expect(listFiles).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('kept-file.ts');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="mutate-labels"]')!
        .click();
    });
    await flush();
    expect(onDecisionMutated).toHaveBeenCalledTimes(1);
    expect(listFiles).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('kept-file.ts');
  });
});
