// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { PrPanelView } from './PrPanelView';
import {
  SAMPLE_HEAD_SHA,
  SAMPLE_NOW_SECONDS,
  SAMPLE_PR_URL,
  makeSampleDecisionResponse,
  makeSampleFilesPayload,
} from '../../test/pr-panel-fixtures';

const HEAD_B = 'b'.repeat(40);

const workspaceGitHubPullRequestFiles = vi.fn();
const workspaceJsonRequest = vi.fn();
let mockFeatures: string[] = [
  'workspace_github_pr_decision',
  'workspace_github_pr_actions',
  'workspace_github_pr_viewed_files',
];

const mockClient = {
  workspaceByCwd: () => ({ workspaceGitHubPullRequestFiles }),
  workspaceJsonRequest,
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client: mockClient,
    capabilities: { features: mockFeatures },
  }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function renderPanel(props?: Partial<Parameters<typeof PrPanelView>[0]>) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nProvider initialLanguage="en">
        <PrPanelView
          workspaceCwd="/repo"
          prNumber={108}
          prUrl={SAMPLE_PR_URL}
          initialSection="changes"
          now={SAMPLE_NOW_SECONDS}
          {...props}
        />
      </I18nProvider>,
    );
  });
  await flush();
}

describe('PrPanelView viewed files bidirectional sync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    workspaceGitHubPullRequestFiles.mockReset();
    workspaceJsonRequest.mockReset();
    mockFeatures = [
      'workspace_github_pr_decision',
      'workspace_github_pr_actions',
      'workspace_github_pr_viewed_files',
    ];
    workspaceJsonRequest.mockImplementation(
      (_selector: string, path: string) => {
        if (path.includes('/decision')) {
          return Promise.resolve(makeSampleDecisionResponse());
        }
        return Promise.resolve({});
      },
    );
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    container?.remove();
  });

  it('renders VIEWED progress, dimmed viewed rows, and DISMISSED badges without extra toolbars', async () => {
    workspaceGitHubPullRequestFiles.mockResolvedValue({
      ...makeSampleFilesPayload(),
      prNodeId: 'PR_kwDO108',
      viewedStateStatus: 'available',
      files: [
        {
          path: 'src/viewed.ts',
          additions: 12,
          deletions: 1,
          viewedState: 'VIEWED',
        },
        {
          path: 'src/dismissed.ts',
          additions: 8,
          deletions: 2,
          viewedState: 'DISMISSED',
        },
        {
          path: 'src/unviewed.ts',
          additions: 4,
          deletions: 0,
          viewedState: 'UNVIEWED',
        },
      ],
    });

    await renderPanel();

    expect(
      container.querySelector('[data-testid="pr-panel-files-viewed-count"]')
        ?.textContent,
    ).toBe('1/3 viewed');

    const rows = Array.from(
      container.querySelectorAll('[data-testid="pr-panel-file-row"]'),
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]?.getAttribute('data-viewed-state')).toBe('VIEWED');
    expect(rows[1]?.getAttribute('data-viewed-state')).toBe('DISMISSED');
    expect(rows[2]?.getAttribute('data-viewed-state')).toBe('UNVIEWED');

    const toggles = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="pr-panel-file-viewed-toggle"]',
      ),
    );
    expect(toggles).toHaveLength(3);
    expect(toggles[0]?.getAttribute('aria-checked')).toBe('true');
    expect(toggles[1]?.getAttribute('aria-checked')).toBe('false');
    expect(toggles[2]?.getAttribute('aria-checked')).toBe('false');

    const dismissedBadges = container.querySelectorAll(
      '[data-testid="pr-panel-file-dismissed-badge"]',
    );
    expect(dismissedBadges).toHaveLength(1);
    expect(dismissedBadges[0]?.textContent).toBe('Changed');
  });

  it('hides viewed checkboxes when workspace_github_pr_viewed_files capability is absent', async () => {
    mockFeatures = [
      'workspace_github_pr_decision',
      'workspace_github_pr_actions',
    ];
    workspaceGitHubPullRequestFiles.mockResolvedValue({
      ...makeSampleFilesPayload(),
      files: [
        {
          path: 'src/dismissed.ts',
          additions: 5,
          deletions: 1,
          viewedState: 'DISMISSED',
        },
      ],
    });

    await renderPanel();

    expect(
      container.querySelectorAll('[data-testid="pr-panel-file-viewed-toggle"]'),
    ).toHaveLength(0);
    expect(
      container.querySelectorAll(
        '[data-testid="pr-panel-file-dismissed-badge"]',
      ),
    ).toHaveLength(1);
  });

  it('optimistically marks and unmarks files in workspaceCwd scope without leaking worktree gitCwd', async () => {
    workspaceGitHubPullRequestFiles.mockResolvedValue({
      ...makeSampleFilesPayload(),
      prNodeId: 'PR_kwDO108',
      viewedStateStatus: 'available',
      files: [
        {
          path: 'src/a.ts',
          additions: 10,
          deletions: 2,
          viewedState: 'UNVIEWED',
        },
        {
          path: 'src/b.ts',
          additions: 5,
          deletions: 1,
          viewedState: 'VIEWED',
        },
      ],
    });

    let resolveMutation!: (value: unknown) => void;
    workspaceJsonRequest.mockImplementation(
      (_selector: string, path: string, _route: string, init?: unknown) => {
        if (path.includes('/decision')) {
          return Promise.resolve(makeSampleDecisionResponse());
        }
        if (path === '/github/prs/108/files/viewed') {
          const body = (init as { body?: Record<string, unknown> })?.body;
          if (body?.['path'] === 'src/a.ts') {
            return new Promise((resolve) => {
              resolveMutation = resolve;
            });
          }
          return Promise.resolve({
            v: 1,
            workspaceCwd: '/repo',
            prNumber: 108,
            prNodeId: 'PR_kwDO108',
            path: body?.['path'],
            viewed: body?.['viewed'],
            viewedState: body?.['viewed'] ? 'VIEWED' : 'UNVIEWED',
          });
        }
        return Promise.resolve({});
      },
    );

    await renderPanel({
      repo: 'ghe.corp.example/org/repo',
      gitCwd: '/repo/.qwen/worktrees/offline-wt',
      gitSessionId: 'sess-offline',
    });

    const getToggles = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="pr-panel-file-viewed-toggle"]',
        ),
      );

    // Click src/a.ts (UNVIEWED -> VIEWED)
    await act(async () => {
      getToggles()[0]?.click();
    });

    // Optimistically checked & disabled while in-flight; sibling stays enabled.
    expect(getToggles()[0]?.getAttribute('aria-checked')).toBe('true');
    expect(getToggles()[0]?.disabled).toBe(true);
    expect(getToggles()[1]?.disabled).toBe(false);
    expect(
      container.querySelector('[data-testid="pr-panel-files-viewed-count"]')
        ?.textContent,
    ).toBe('2/2 viewed');

    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      '%2Frepo',
      '/github/prs/108/files/viewed',
      'POST /workspaces/:workspace/github/prs/:number/files/viewed',
      expect.objectContaining({
        method: 'POST',
        body: {
          path: 'src/a.ts',
          viewed: true,
          repo: 'ghe.corp.example/org/repo',
        },
      }),
    );

    // Resolve mutation for src/a.ts
    await act(async () => {
      resolveMutation({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 108,
        prNodeId: 'PR_kwDO108',
        path: 'src/a.ts',
        viewed: true,
        viewedState: 'VIEWED',
      });
    });
    await flush();

    expect(getToggles()[0]?.disabled).toBe(false);
    expect(getToggles()[0]?.getAttribute('aria-checked')).toBe('true');

    // Unmark src/b.ts (VIEWED -> UNVIEWED)
    await act(async () => {
      getToggles()[1]?.click();
    });
    await flush();

    expect(getToggles()[1]?.getAttribute('aria-checked')).toBe('false');
    expect(
      container.querySelector('[data-testid="pr-panel-files-viewed-count"]')
        ?.textContent,
    ).toBe('1/2 viewed');
  });

  it('rolls back DISMISSED and unknown states accurately on mutation failure and surfaces permission feedback', async () => {
    workspaceGitHubPullRequestFiles.mockResolvedValue({
      ...makeSampleFilesPayload(),
      viewedStateStatus: 'partial',
      files: [
        {
          path: 'src/dismissed.ts',
          additions: 10,
          deletions: 2,
          viewedState: 'DISMISSED',
        },
        {
          path: 'src/unknown.ts',
          additions: 3,
          deletions: 0,
        },
      ],
    });

    workspaceJsonRequest.mockImplementation(
      (_selector: string, path: string) => {
        if (path.includes('/decision')) {
          return Promise.resolve(makeSampleDecisionResponse());
        }
        if (path === '/github/prs/108/files/viewed') {
          return Promise.reject(
            Object.assign(new Error('Forbidden'), {
              status: 403,
              body: { code: 'pr_action_forbidden', error: 'Forbidden' },
            }),
          );
        }
        return Promise.resolve({});
      },
    );

    await renderPanel();

    const getRows = () =>
      Array.from(
        container.querySelectorAll('[data-testid="pr-panel-file-row"]'),
      );
    const getToggles = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="pr-panel-file-viewed-toggle"]',
        ),
      );

    await act(async () => {
      getToggles()[0]?.click();
    });
    await flush();

    // Must roll back to DISMISSED (preserving badge), never coerced to UNVIEWED.
    expect(getRows()[0]?.getAttribute('data-viewed-state')).toBe('DISMISSED');
    expect(
      container.querySelectorAll(
        '[data-testid="pr-panel-file-dismissed-badge"]',
      ),
    ).toHaveLength(1);
    expect(
      container.querySelector('[data-testid="pr-panel-feedback"]')?.textContent,
    ).toContain('Permission denied');

    await act(async () => {
      getToggles()[1]?.click();
    });
    await flush();

    // Unknown viewed state stays unknown on rollback.
    expect(getRows()[1]?.getAttribute('data-viewed-state')).toBe('unknown');
  });

  it('preserves known viewed states on unavailable refresh with same headSha, and avoids fabricating DISMISSED on new headSha', async () => {
    let decisionHead = SAMPLE_HEAD_SHA;
    let currentFiles: Record<string, unknown> = {
      ...makeSampleFilesPayload(),
      headSha: SAMPLE_HEAD_SHA,
      prNodeId: 'PR_kwDO108',
      viewedStateStatus: 'available',
      files: [
        {
          path: 'src/a.ts',
          additions: 10,
          deletions: 2,
          viewedState: 'VIEWED',
        },
      ],
    };
    workspaceJsonRequest.mockImplementation(
      (_selector: string, path: string) => {
        if (path.includes('/decision')) {
          return Promise.resolve(
            makeSampleDecisionResponse({}, { headSha: decisionHead }),
          );
        }
        return Promise.resolve({});
      },
    );

    workspaceGitHubPullRequestFiles.mockImplementation(() =>
      Promise.resolve(currentFiles),
    );

    await renderPanel();

    expect(
      container
        .querySelector('[data-testid="pr-panel-file-row"]')
        ?.getAttribute('data-viewed-state'),
    ).toBe('VIEWED');

    // Refresh with same headSha + viewedStateStatus=unavailable -> preserves VIEWED!
    currentFiles = {
      ...makeSampleFilesPayload(),
      headSha: SAMPLE_HEAD_SHA,
      viewedStateStatus: 'unavailable',
      files: [{ path: 'src/a.ts', additions: 10, deletions: 2 }],
    };
    const refreshBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-panel-refresh"]',
    );
    await act(async () => {
      refreshBtn?.click();
    });
    await flush();

    expect(
      container
        .querySelector('[data-testid="pr-panel-file-row"]')
        ?.getAttribute('data-viewed-state'),
    ).toBe('VIEWED');
    expect(
      container.querySelectorAll(
        '[data-testid="pr-panel-file-dismissed-badge"]',
      ),
    ).toHaveLength(0);

    // Refresh with NEW headSha + viewedStateStatus=unavailable -> unknown (NOT stale VIEWED, NOT false DISMISSED).
    decisionHead = HEAD_B;
    currentFiles = {
      ...makeSampleFilesPayload(),
      headSha: HEAD_B,
      viewedStateStatus: 'unavailable',
      files: [{ path: 'src/a.ts', additions: 12, deletions: 2 }],
    };
    await act(async () => {
      refreshBtn?.click();
    });
    await flush();
    // If files raced ahead of decision's new headSha and entered head-mismatch
    // retry state, trigger one retry now that decisionHeadShaRef holds HEAD_B.
    const retryBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-panel-files-retry"]',
    );
    if (retryBtn) {
      await act(async () => {
        retryBtn.click();
      });
      await flush();
    }

    expect(
      container
        .querySelector('[data-testid="pr-panel-file-row"]')
        ?.getAttribute('data-viewed-state'),
    ).toBe('unknown');
    expect(
      container.querySelectorAll(
        '[data-testid="pr-panel-file-dismissed-badge"]',
      ),
    ).toHaveLength(0);
  });

  it('does not let a stale pre-refresh viewed mutation unlock or clobber a post-refresh toggle for the same path', async () => {
    workspaceGitHubPullRequestFiles.mockResolvedValue({
      ...makeSampleFilesPayload(),
      hiddenCount: 2,
      viewedStateStatus: 'available',
      files: [
        {
          path: 'src/a.ts',
          additions: 10,
          deletions: 2,
          viewedState: 'UNVIEWED',
        },
      ],
    });

    const resolvers: Array<(v: unknown) => void> = [];
    workspaceJsonRequest.mockImplementation(
      (_selector: string, path: string) => {
        if (path.includes('/decision')) {
          return Promise.resolve(makeSampleDecisionResponse());
        }
        if (path === '/github/prs/108/files/viewed') {
          return new Promise((resolve) => {
            resolvers.push(resolve);
          });
        }
        return Promise.resolve({});
      },
    );

    await renderPanel();

    const getToggle = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="pr-panel-file-viewed-toggle"]',
      );

    // Start mutation #1, then trigger manual refresh while mutation #1 is still in-flight.
    await act(async () => {
      getToggle()?.click();
    });
    expect(getToggle()?.disabled).toBe(true);
    // Denominator includes hiddenCount (1 loaded + 2 hidden = 3).
    expect(
      container.querySelector('[data-testid="pr-panel-files-viewed-count"]')
        ?.textContent,
    ).toBe('1/3 viewed');

    const refreshBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-panel-refresh"]',
    );
    await act(async () => {
      refreshBtn?.click();
    });
    await flush();

    // After refresh, lock is cleared and user starts mutation #2 on the same path.
    expect(getToggle()?.disabled).toBe(false);
    await act(async () => {
      getToggle()?.click();
    });
    expect(getToggle()?.disabled).toBe(true);
    expect(resolvers).toHaveLength(2);

    // Stale mutation #1 settles now — MUST NOT unlock mutation #2!
    await act(async () => {
      resolvers[0]?.({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 108,
        prNodeId: 'PR_kwDO108',
        path: 'src/a.ts',
        viewed: true,
        viewedState: 'VIEWED',
      });
    });
    await flush();
    expect(getToggle()?.disabled).toBe(true);

    // Live mutation #2 settles -> now unlocks cleanly.
    await act(async () => {
      resolvers[1]?.({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 108,
        prNodeId: 'PR_kwDO108',
        path: 'src/a.ts',
        viewed: true,
        viewedState: 'VIEWED',
      });
    });
    await flush();
    expect(getToggle()?.disabled).toBe(false);
    expect(getToggle()?.getAttribute('aria-checked')).toBe('true');
  });
});
