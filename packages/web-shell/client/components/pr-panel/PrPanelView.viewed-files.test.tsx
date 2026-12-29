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
const viewedResponse = (path: string, prNodeId = 'PR_kwDO108') => ({
  v: 1,
  workspaceCwd: '/repo',
  prNumber: 108,
  prNodeId,
  path,
  viewed: true,
  viewedState: 'VIEWED' as const,
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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
  it('optimistically marks and unmarks files strictly in workspaceCwd scope', async () => {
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
    });
    const getToggles = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="pr-panel-file-viewed-toggle"]',
        ),
      );
    await act(async () => {
      getToggles()[0]?.click();
    });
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
          expectedPrNodeId: 'PR_kwDO108',
        },
      }),
    );
    await act(async () => {
      resolveMutation(viewedResponse('src/a.ts'));
    });
    await flush();
    expect(getToggles()[0]?.disabled).toBe(false);
    expect(getToggles()[0]?.getAttribute('aria-checked')).toBe('true');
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
    let postedBody: Record<string, unknown> | undefined;
    workspaceJsonRequest.mockImplementation(
      (
        _selector: string,
        path: string,
        _route?: string,
        options?: { body?: Record<string, unknown> },
      ) => {
        if (path.includes('/decision')) {
          return Promise.resolve(
            makeSampleDecisionResponse({}, { headSha: decisionHead }),
          );
        }
        if (path.includes('/files/viewed')) {
          postedBody = options?.body;
          return Promise.resolve(viewedResponse('src/a.ts', 'PR_B'));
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
    currentFiles = {
      ...makeSampleFilesPayload(),
      headSha: SAMPLE_HEAD_SHA,
      prNodeId: 'PR_B',
      viewedStateStatus: 'unavailable',
      files: [{ path: 'src/a.ts', additions: 10, deletions: 2 }],
    };
    await act(async () => {
      refreshBtn?.click();
    });
    await flush();
    expect(
      container
        .querySelector('[data-testid="pr-panel-file-row"]')
        ?.getAttribute('data-viewed-state'),
    ).toBe('unknown');
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-panel-file-viewed-toggle"]',
        )
        ?.click();
    });
    await flush();
    expect(postedBody).toMatchObject({
      path: 'src/a.ts',
      viewed: true,
      expectedPrNodeId: 'PR_B',
    });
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
  it('keeps a same-head refresh pending lock and rolls back to DISMISSED with feedback on failure', async () => {
    const initialPayload = {
      ...makeSampleFilesPayload(),
      headSha: SAMPLE_HEAD_SHA,
      viewedStateStatus: 'available' as const,
      files: [
        {
          path: 'src/dismissed.ts',
          additions: 10,
          deletions: 2,
          viewedState: 'DISMISSED' as const,
        },
      ],
    };
    const refreshDeferred = deferred<unknown>();
    const postDeferred = deferred<unknown>();
    let filesCalls = 0;
    workspaceGitHubPullRequestFiles.mockImplementation(() => {
      filesCalls += 1;
      return filesCalls === 1
        ? Promise.resolve(initialPayload)
        : refreshDeferred.promise;
    });
    workspaceJsonRequest.mockImplementation(
      (_selector: string, path: string) => {
        if (path.includes('/decision')) {
          return Promise.resolve(makeSampleDecisionResponse());
        }
        if (path === '/github/prs/108/files/viewed') {
          return postDeferred.promise;
        }
        return Promise.resolve({});
      },
    );
    await renderPanel();
    const getRow = () =>
      container.querySelector('[data-testid="pr-panel-file-row"]');
    const getToggle = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="pr-panel-file-viewed-toggle"]',
      );
    expect(getRow()?.getAttribute('data-viewed-state')).toBe('DISMISSED');
    expect(
      container.querySelectorAll(
        '[data-testid="pr-panel-file-dismissed-badge"]',
      ),
    ).toHaveLength(1);
    await act(async () => {
      getToggle()?.click();
    });
    expect(getToggle()?.getAttribute('aria-checked')).toBe('true');
    expect(getToggle()?.disabled).toBe(true);
    expect(
      container.querySelector('[data-testid="pr-panel-files-viewed-count"]')
        ?.textContent,
    ).toBe('1/1 viewed');
    const refreshBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-panel-refresh"]',
    );
    await act(async () => {
      refreshBtn?.click();
    });
    await flush();
    await act(async () => {
      refreshDeferred.resolve({
        ...makeSampleFilesPayload(),
        headSha: SAMPLE_HEAD_SHA,
        viewedStateStatus: 'unavailable',
        files: [{ path: 'src/dismissed.ts', additions: 10, deletions: 2 }],
      });
      await Promise.resolve();
    });
    await flush();
    expect(getRow()?.getAttribute('data-viewed-state')).toBe('DISMISSED');
    expect(
      container.querySelectorAll(
        '[data-testid="pr-panel-file-dismissed-badge"]',
      ),
    ).toHaveLength(1);
    expect(getToggle()?.disabled).toBe(true);
    expect(
      container.querySelector('[data-testid="pr-panel-files-viewed-count"]'),
    ).toBeNull();
    await act(async () => {
      postDeferred.reject(
        Object.assign(new Error('Forbidden'), {
          status: 403,
          body: { code: 'pr_action_forbidden', error: 'Forbidden' },
        }),
      );
      await Promise.resolve();
    });
    await flush();
    expect(getRow()?.getAttribute('data-viewed-state')).toBe('DISMISSED');
    expect(getToggle()?.getAttribute('aria-checked')).toBe('false');
    expect(getToggle()?.disabled).toBe(false);
    expect(
      container.querySelectorAll(
        '[data-testid="pr-panel-file-dismissed-badge"]',
      ),
    ).toHaveLength(1);
    expect(
      container.querySelector('[data-testid="pr-panel-feedback"]')?.textContent,
    ).toContain('Permission denied');
    expect(
      container.querySelector('[data-testid="pr-panel-files-viewed-count"]'),
    ).toBeNull();
  });
  it('applies a late confirmed VIEWED result after a same-head refresh returned the stale DISMISSED state', async () => {
    const initialPayload = {
      ...makeSampleFilesPayload(),
      headSha: SAMPLE_HEAD_SHA,
      viewedStateStatus: 'available' as const,
      files: [
        {
          path: 'src/dismissed.ts',
          additions: 10,
          deletions: 2,
          viewedState: 'DISMISSED' as const,
        },
      ],
    };
    const refreshDeferred = deferred<unknown>();
    const postDeferred = deferred<unknown>();
    let filesCalls = 0;
    workspaceGitHubPullRequestFiles.mockImplementation(() => {
      filesCalls += 1;
      return filesCalls === 1
        ? Promise.resolve(initialPayload)
        : refreshDeferred.promise;
    });
    workspaceJsonRequest.mockImplementation(
      (_selector: string, path: string) => {
        if (path.includes('/decision')) {
          return Promise.resolve(makeSampleDecisionResponse());
        }
        if (path === '/github/prs/108/files/viewed') {
          return postDeferred.promise;
        }
        return Promise.resolve({});
      },
    );
    await renderPanel();
    const getRow = () =>
      container.querySelector('[data-testid="pr-panel-file-row"]');
    const getToggle = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="pr-panel-file-viewed-toggle"]',
      );
    await act(async () => {
      getToggle()?.click();
    });
    const refreshBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-panel-refresh"]',
    );
    await act(async () => {
      refreshBtn?.click();
    });
    await flush();
    await act(async () => {
      refreshDeferred.resolve({
        ...makeSampleFilesPayload(),
        headSha: SAMPLE_HEAD_SHA,
        viewedStateStatus: 'available',
        files: [
          {
            path: 'src/dismissed.ts',
            additions: 10,
            deletions: 2,
            viewedState: 'DISMISSED',
          },
        ],
      });
      await Promise.resolve();
    });
    await flush();
    expect(getRow()?.getAttribute('data-viewed-state')).toBe('DISMISSED');
    expect(getToggle()?.disabled).toBe(true);
    expect(
      container.querySelectorAll(
        '[data-testid="pr-panel-file-dismissed-badge"]',
      ),
    ).toHaveLength(1);
    await act(async () => {
      postDeferred.resolve(viewedResponse('src/dismissed.ts'));
      await Promise.resolve();
    });
    await flush();
    expect(getRow()?.getAttribute('data-viewed-state')).toBe('VIEWED');
    expect(getToggle()?.getAttribute('aria-checked')).toBe('true');
    expect(getToggle()?.disabled).toBe(false);
    expect(
      container.querySelectorAll(
        '[data-testid="pr-panel-file-dismissed-badge"]',
      ),
    ).toHaveLength(0);
    expect(
      container.querySelector('[data-testid="pr-panel-files-viewed-count"]')
        ?.textContent,
    ).toBe('1/1 viewed');
  });
  it('discards stale mutation responses and unlocks only the active attempt after a head change', async () => {
    let decisionHead = SAMPLE_HEAD_SHA;
    let currentFiles: Record<string, unknown> = {
      ...makeSampleFilesPayload(),
      headSha: SAMPLE_HEAD_SHA,
      viewedStateStatus: 'available',
      files: [
        {
          path: 'src/a.ts',
          additions: 10,
          deletions: 2,
          viewedState: 'UNVIEWED',
        },
      ],
    };
    workspaceGitHubPullRequestFiles.mockImplementation(() =>
      Promise.resolve(currentFiles),
    );
    const postDeferreds = [deferred<unknown>(), deferred<unknown>()];
    let postCalls = 0;
    workspaceJsonRequest.mockImplementation(
      (_selector: string, path: string) => {
        if (path.includes('/decision')) {
          return Promise.resolve(
            makeSampleDecisionResponse({}, { headSha: decisionHead }),
          );
        }
        if (path === '/github/prs/108/files/viewed') {
          const next = postDeferreds[postCalls];
          postCalls += 1;
          return next?.promise ?? Promise.resolve({});
        }
        return Promise.resolve({});
      },
    );
    await renderPanel();
    const getRow = () =>
      container.querySelector('[data-testid="pr-panel-file-row"]');
    const getToggle = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="pr-panel-file-viewed-toggle"]',
      );
    await act(async () => {
      getToggle()?.click();
    });
    expect(getToggle()?.disabled).toBe(true);
    expect(postCalls).toBe(1);
    decisionHead = HEAD_B;
    currentFiles = {
      ...makeSampleFilesPayload(),
      headSha: HEAD_B,
      viewedStateStatus: 'available',
      files: [
        {
          path: 'src/a.ts',
          additions: 10,
          deletions: 2,
          viewedState: 'UNVIEWED',
        },
      ],
    };
    const refreshBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-panel-refresh"]',
    );
    await act(async () => {
      refreshBtn?.click();
    });
    await flush();
    const retryBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-panel-files-retry"]',
    );
    if (retryBtn) {
      await act(async () => {
        retryBtn.click();
      });
      await flush();
    }
    expect(getToggle()?.disabled).toBe(false);
    expect(getRow()?.getAttribute('data-viewed-state')).toBe('UNVIEWED');
    await act(async () => {
      getToggle()?.click();
    });
    expect(getToggle()?.disabled).toBe(true);
    expect(postCalls).toBe(2);
    await act(async () => {
      postDeferreds[0]?.resolve(viewedResponse('src/a.ts'));
      await Promise.resolve();
    });
    await flush();
    expect(getToggle()?.disabled).toBe(true);
    expect(getToggle()?.getAttribute('aria-checked')).toBe('true');
    await act(async () => {
      postDeferreds[1]?.resolve(viewedResponse('src/a.ts'));
      await Promise.resolve();
    });
    await flush();
    expect(getToggle()?.disabled).toBe(false);
    expect(getToggle()?.getAttribute('aria-checked')).toBe('true');
  });
  it('preserves another PR node ID and its viewed state across late same-head mutations', async () => {
    const files = ['src/a.ts', 'src/b.ts'].map((path) => ({
      path,
      additions: 1,
      deletions: 0,
      viewedState: 'UNVIEWED' as const,
    }));
    const aPayload = {
      ...makeSampleFilesPayload(),
      headSha: SAMPLE_HEAD_SHA,
      viewedStateStatus: 'available' as const,
      prNodeId: 'PR_A',
      files,
    };
    const refreshDeferred = deferred<unknown>();
    const postA = deferred<unknown>();
    const postB = deferred<unknown>();
    let filesCalls = 0;
    workspaceGitHubPullRequestFiles.mockImplementation(() =>
      filesCalls++ === 0 ? Promise.resolve(aPayload) : refreshDeferred.promise,
    );
    workspaceJsonRequest.mockImplementation(
      (
        _selector: string,
        path: string,
        _route: string,
        options?: { body?: { path?: string } },
      ) => {
        if (path.includes('/decision')) {
          return Promise.resolve(makeSampleDecisionResponse());
        }
        if (path !== '/github/prs/108/files/viewed') {
          return Promise.resolve({});
        }
        return options?.body?.path === 'src/a.ts'
          ? postA.promise
          : postB.promise;
      },
    );
    await renderPanel();
    const toggles = () =>
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="pr-panel-file-viewed-toggle"]',
      );
    await act(async () => {
      toggles()[0]?.click();
      toggles()[1]?.click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="pr-panel-refresh"]')
        ?.click();
    });
    await flush();
    const result = (path: string) => viewedResponse(path, 'PR_A');
    await act(async () => {
      postA.resolve(result('src/a.ts'));
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      refreshDeferred.resolve({ ...aPayload, prNodeId: 'PR_B' });
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      postB.resolve(result('src/b.ts'));
      await Promise.resolve();
    });
    await flush();
    for (const toggle of Array.from(toggles())) {
      expect(toggle.getAttribute('aria-checked')).toBe('false');
    }
    await act(async () => {
      toggles()[0]?.click();
    });
    await flush();
    expect(workspaceJsonRequest).toHaveBeenLastCalledWith(
      '%2Frepo',
      '/github/prs/108/files/viewed',
      'POST /workspaces/:workspace/github/prs/:number/files/viewed',
      expect.objectContaining({
        method: 'POST',
        body: expect.objectContaining({
          path: 'src/a.ts',
          expectedPrNodeId: 'PR_B',
        }),
      }),
    );
  });
});
