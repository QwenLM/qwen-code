// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { PrPanelView, type PrPanelViewProps } from './PrPanelView';
import type { PrFileDiffFetcher } from './pr-file-diff-types';
import {
  SAMPLE_HEAD_SHA,
  SAMPLE_NOW_SECONDS,
  SAMPLE_PR_URL,
  makeSampleDecisionResponse,
  makeSampleFileDiffResponse,
  makeSampleFilesPayload,
} from '../../test/pr-panel-fixtures';

const HEAD_B = 'b'.repeat(40);

const workspaceGitHubPullRequestFiles = vi.fn();
const workspaceJsonRequest = vi.fn();
const workspaceMockState = {
  features: [
    'workspace_github_pr_decision',
    'workspace_github_pr_actions',
    'workspace_github_pr_file_diff',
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

const allById = <T extends HTMLElement = HTMLElement>(id: string) =>
  Array.from(container.querySelectorAll<T>(`[data-testid="${id}"]`));

const flush = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });

const click = async (el: HTMLElement) => {
  await act(async () => el.click());
  await flush();
};

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  workspaceGitHubPullRequestFiles.mockReset();
  workspaceJsonRequest.mockReset();
  workspaceMockState.features = [
    'workspace_github_pr_decision',
    'workspace_github_pr_actions',
    'workspace_github_pr_file_diff',
  ];
  vi.restoreAllMocks();
});

describe('PrPanelView S3 per-file unified diff', () => {
  it('gracefully degrades to plain file list without diff requests on older daemons', async () => {
    workspaceMockState.features = ['workspace_github_pr_decision'];
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    workspaceGitHubPullRequestFiles.mockResolvedValue(makeSampleFilesPayload());

    mount();
    await flush();
    await click(byId('pr-panel-tab-changes')!);

    expect(allById('pr-panel-file-row')).toHaveLength(3);
    expect(allById('pr-panel-file-toggle')).toHaveLength(0);
    expect(
      workspaceJsonRequest.mock.calls.some((call) =>
        String(call[1]).includes('/files/diff'),
      ),
    ).toBe(false);
  });

  it('lazy-loads unified diff on expand, caches on re-expand, keeps Add to chat isolated, and clears cache on refresh', async () => {
    const onAddToChatText = vi.fn();
    const fetchFileDiff = vi.fn<PrFileDiffFetcher>().mockResolvedValue(
      makeSampleFileDiffResponse({
        path: 'packages/web-shell/modified.ts',
        previousPath: 'packages/web-shell/old-modified.ts',
      }),
    );
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    workspaceGitHubPullRequestFiles.mockResolvedValue(makeSampleFilesPayload());

    mount({ onAddToChatText, fetchFileDiff });
    await flush();
    await click(byId('pr-panel-tab-changes')!);

    // Switching to Changes loads the file list only, never diffs upfront.
    expect(fetchFileDiff).not.toHaveBeenCalled();

    // Clicking Add to chat inserts the file reference without expanding diff.
    const addButtons = allById('pr-panel-file-add-to-chat');
    await click(addButtons[1]!);
    expect(onAddToChatText).toHaveBeenCalledWith(
      'PR #108 changed file: `packages/web-shell/modified.ts` (+42 / -6)',
    );
    expect(fetchFileDiff).not.toHaveBeenCalled();
    expect(byId('pr-panel-file-diff')).toBeNull();

    // Clicking the file row expands and fetches diff on demand.
    const toggles = allById<HTMLButtonElement>('pr-panel-file-toggle');
    await click(toggles[1]!);
    expect(fetchFileDiff).toHaveBeenCalledTimes(1);
    expect(fetchFileDiff).toHaveBeenCalledWith(
      'packages/web-shell/modified.ts',
      expect.objectContaining({ headSha: SAMPLE_HEAD_SHA }),
    );
    expect(toggles[1]!.getAttribute('aria-expanded')).toBe('true');
    expect(byId('pr-panel-file-diff-rename')?.textContent).toContain(
      'packages/web-shell/old-modified.ts',
    );
    const diffText = byId('pr-panel-file-diff')?.textContent ?? '';
    expect(diffText).toContain('@@ -10,4 +10,5 @@');
    expect(diffText).toContain('const oldValue = 1;');
    expect(diffText).toContain('const newValue = 2;');

    // Collapse then re-expand reuses cached diff with zero extra fetches.
    await click(toggles[1]!);
    expect(byId('pr-panel-file-diff')).toBeNull();
    await click(toggles[1]!);
    expect(fetchFileDiff).toHaveBeenCalledTimes(1);
    expect(byId('pr-panel-file-diff')).not.toBeNull();

    // Refreshing the PR collapses rows and forces refresh=1 on the first subsequent expand,
    // while later files reuse the freshly populated server cache.
    await click(byId('pr-panel-refresh')!);
    expect(byId('pr-panel-file-diff')).toBeNull();

    const togglesAfterRefresh = allById<HTMLButtonElement>(
      'pr-panel-file-toggle',
    );
    await click(togglesAfterRefresh[1]!);
    expect(fetchFileDiff).toHaveBeenCalledTimes(2);
    expect(fetchFileDiff).toHaveBeenLastCalledWith(
      'packages/web-shell/modified.ts',
      expect.objectContaining({ headSha: SAMPLE_HEAD_SHA, refresh: true }),
    );

    fetchFileDiff.mockResolvedValueOnce(
      makeSampleFileDiffResponse({ path: 'packages/web-shell/new-file.ts' }),
    );
    await click(togglesAfterRefresh[0]!);
    expect(fetchFileDiff).toHaveBeenCalledTimes(3);
    expect(fetchFileDiff.mock.calls[2]?.[1]?.refresh).toBeUndefined();

    // Switching away to Summary and back to Changes must not re-send refresh=true once consumed.
    await click(byId('pr-panel-tab-summary')!);
    await click(byId('pr-panel-tab-changes')!);
    fetchFileDiff.mockResolvedValueOnce(
      makeSampleFileDiffResponse({ path: 'packages/web-shell/modified.ts' }),
    );
    await click(allById<HTMLButtonElement>('pr-panel-file-toggle')[1]!);
    expect(fetchFileDiff).toHaveBeenCalledTimes(4);
    expect(fetchFileDiff.mock.calls[3]?.[1]?.refresh).toBeUndefined();
  });

  it('safely expands root-level files named after Object.prototype keys such as constructor', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    workspaceGitHubPullRequestFiles.mockResolvedValue(
      makeSampleFilesPayload({
        files: [
          { path: 'constructor', additions: 1, deletions: 0 },
          { path: 'toString', additions: 1, deletions: 0 },
          { path: '__proto__', additions: 1, deletions: 0 },
        ],
      }),
    );
    const fetchFileDiff = vi.fn<PrFileDiffFetcher>(async (filePath) =>
      makeSampleFileDiffResponse({
        path: filePath,
        patch: `@@ -0,0 +1 @@\n+content for ${filePath}`,
      }),
    );

    mount({ fetchFileDiff });
    await flush();
    await click(byId('pr-panel-tab-changes')!);

    const toggles = allById<HTMLButtonElement>('pr-panel-file-toggle');
    expect(toggles).toHaveLength(3);
    for (const toggle of toggles) {
      await click(toggle);
    }

    expect(fetchFileDiff).toHaveBeenCalledTimes(3);
    const diffs = allById('pr-panel-file-diff');
    expect(diffs).toHaveLength(3);
    expect(diffs[0]?.textContent).toContain('+content for constructor');
    expect(diffs[1]?.textContent).toContain('+content for toString');
    expect(diffs[2]?.textContent).toContain('+content for __proto__');
  });

  it('aborts an in-flight diff load when the file row is collapsed early', async () => {
    let observedSignal: AbortSignal | undefined;
    const fetchFileDiff = vi.fn<PrFileDiffFetcher>((_path, opts) => {
      observedSignal = opts?.signal;
      return new Promise(() => {});
    });
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    workspaceGitHubPullRequestFiles.mockResolvedValue(makeSampleFilesPayload());

    mount({ fetchFileDiff });
    await flush();
    await click(byId('pr-panel-tab-changes')!);

    const toggle = allById<HTMLButtonElement>('pr-panel-file-toggle')[0]!;
    await click(toggle);
    expect(byId('pr-panel-file-diff-loading')).not.toBeNull();
    expect(observedSignal?.aborted).toBe(false);

    await click(toggle);
    expect(observedSignal?.aborted).toBe(true);
    expect(byId('pr-panel-file-diff-loading')).toBeNull();
  });

  it('renders binary, renamed-without-changes, too-large, and truncated states with safe GitHub links', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    workspaceGitHubPullRequestFiles.mockResolvedValue(
      makeSampleFilesPayload({
        files: [
          { path: 'assets/logo.png', additions: 0, deletions: 0 },
          { path: 'src/moved.ts', additions: 0, deletions: 0 },
          { path: 'dist/huge.json', additions: 5000, deletions: 0 },
          { path: 'src/long.ts', additions: 300, deletions: 10 },
        ],
      }),
    );

    const fetchFileDiff = vi.fn<PrFileDiffFetcher>(async (filePath) => {
      if (filePath === 'assets/logo.png') {
        return makeSampleFileDiffResponse({
          path: filePath,
          status: 'added',
          additions: 0,
          deletions: 0,
          changes: 0,
          patch: undefined,
          noPatchReason: 'binary_or_empty',
          blobUrl: 'javascript:alert(1)',
        });
      }
      if (filePath === 'src/moved.ts') {
        return makeSampleFileDiffResponse({
          path: filePath,
          previousPath: 'src/legacy.ts',
          status: 'renamed',
          additions: 0,
          deletions: 0,
          changes: 0,
          patch: undefined,
          noPatchReason: 'renamed_without_changes',
          blobUrl: `https://github.com/org/repo/blob/${SAMPLE_HEAD_SHA}/src/moved.ts`,
        });
      }
      if (filePath === 'dist/huge.json') {
        return makeSampleFileDiffResponse({
          path: filePath,
          status: 'modified',
          additions: 5000,
          deletions: 0,
          changes: 5000,
          patch: undefined,
          truncated: true,
          noPatchReason: 'too_large',
          blobUrl: `https://github.com/org/repo/blob/${SAMPLE_HEAD_SHA}/dist/huge.json`,
        });
      }
      return makeSampleFileDiffResponse({
        path: filePath,
        truncated: true,
        patch: '@@ -1 +1,2 @@\n+first line\n+second line\n',
        blobUrl: `https://github.com/org/repo/blob/${SAMPLE_HEAD_SHA}/src/long.ts`,
      });
    });

    mount({ fetchFileDiff });
    await flush();
    await click(byId('pr-panel-tab-changes')!);

    const toggles = allById<HTMLButtonElement>('pr-panel-file-toggle');
    for (const toggle of toggles) {
      await click(toggle);
    }

    const emptyBoxes = allById('pr-panel-file-diff-empty');
    expect(emptyBoxes).toHaveLength(3);
    expect(emptyBoxes[0]?.textContent).toContain('Binary file');
    // Unsafe javascript: blobUrl falls back to canonical PR /files URL.
    expect(
      emptyBoxes[0]
        ?.querySelector('[data-testid="pr-panel-file-diff-github-link"]')
        ?.getAttribute('href'),
    ).toBe(`${SAMPLE_PR_URL}/files`);

    expect(emptyBoxes[1]?.textContent).toContain('Renamed from src/legacy.ts');
    expect(emptyBoxes[1]?.textContent).toContain('renamed without content');

    expect(emptyBoxes[2]?.textContent).toContain('too large');
    expect(
      emptyBoxes[2]
        ?.querySelector('[data-testid="pr-panel-file-diff-github-link"]')
        ?.getAttribute('href'),
    ).toBe(
      `https://github.com/org/repo/blob/${SAMPLE_HEAD_SHA}/dist/huge.json`,
    );

    expect(byId('pr-panel-file-diff-truncated')?.textContent).toContain(
      'Diff truncated',
    );
  });

  it('consumes the pending server refresh on a successful inline retry so the next file reuses cache', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    workspaceGitHubPullRequestFiles.mockResolvedValue(makeSampleFilesPayload());

    const fetchFileDiff = vi
      .fn<PrFileDiffFetcher>()
      .mockRejectedValueOnce(new Error('Temporary upstream timeout'))
      .mockResolvedValueOnce(
        makeSampleFileDiffResponse({ path: 'packages/web-shell/new-file.ts' }),
      )
      .mockResolvedValue(
        makeSampleFileDiffResponse({ path: 'packages/web-shell/modified.ts' }),
      );

    mount({ fetchFileDiff });
    await flush();
    await click(byId('pr-panel-tab-changes')!);

    // Manual refresh arms refresh=1 for the first subsequent diff load.
    await click(byId('pr-panel-refresh')!);
    const toggles = allById<HTMLButtonElement>('pr-panel-file-toggle');
    await click(toggles[0]!);
    expect(fetchFileDiff).toHaveBeenCalledTimes(1);
    expect(fetchFileDiff.mock.calls[0]?.[1]?.refresh).toBe(true);
    expect(byId('pr-panel-file-diff-error')).not.toBeNull();

    // Inline retry succeeds; its refresh fulfils the manual refresh.
    await click(byId('pr-panel-file-diff-retry')!);
    expect(fetchFileDiff).toHaveBeenCalledTimes(2);
    expect(fetchFileDiff.mock.calls[1]?.[1]?.refresh).toBe(true);
    expect(byId('pr-panel-file-diff')).not.toBeNull();

    // Expanding another file must reuse the freshly populated server cache.
    await click(allById<HTMLButtonElement>('pr-panel-file-toggle')[1]!);
    expect(fetchFileDiff).toHaveBeenCalledTimes(3);
    expect(fetchFileDiff.mock.calls[2]?.[1]?.refresh).toBeUndefined();
  });

  it('handles retry on failure and blocks stale head mismatches until refreshed', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    workspaceGitHubPullRequestFiles.mockResolvedValue(makeSampleFilesPayload());

    const fetchFileDiff = vi
      .fn<PrFileDiffFetcher>()
      .mockRejectedValueOnce(new Error('Temporary upstream timeout'))
      .mockResolvedValueOnce(
        makeSampleFileDiffResponse(
          { path: 'packages/web-shell/new-file.ts' },
          { headSha: HEAD_B },
        ),
      )
      .mockResolvedValueOnce(
        makeSampleFileDiffResponse({ path: 'packages/web-shell/new-file.ts' }),
      );

    mount({ fetchFileDiff });
    await flush();
    await click(byId('pr-panel-tab-changes')!);

    const toggle = allById<HTMLButtonElement>('pr-panel-file-toggle')[0]!;
    await click(toggle);
    expect(byId('pr-panel-file-diff-error')?.textContent).toContain(
      'Temporary upstream timeout',
    );

    // Retry triggers a refresh load; server returns a mismatched newer headSha.
    await click(byId('pr-panel-file-diff-retry')!);
    expect(fetchFileDiff).toHaveBeenLastCalledWith(
      'packages/web-shell/new-file.ts',
      expect.objectContaining({ refresh: true }),
    );
    expect(byId('pr-panel-file-diff')).toBeNull();
    expect(byId('pr-panel-file-diff-error')?.textContent).toContain(
      'newer commits',
    );
    expect(byId('pr-panel-file-diff-refresh')).not.toBeNull();

    // Clicking Refresh reloads decision + files and clears stale error state.
    await click(byId('pr-panel-file-diff-refresh')!);
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(2);
    expect(byId('pr-panel-file-diff-error')).toBeNull();

    const toggleAfter = allById<HTMLButtonElement>('pr-panel-file-toggle')[0]!;
    await click(toggleAfter);
    expect(byId('pr-panel-file-diff')).not.toBeNull();
  });

  it('maps daemon error codes for CLI unavailable, missing files, and head mismatch, and retries permanent errors without refresh', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    workspaceGitHubPullRequestFiles.mockResolvedValue(makeSampleFilesPayload());
    const fetchFileDiff = vi
      .fn<PrFileDiffFetcher>()
      .mockRejectedValueOnce(
        Object.assign(new Error('gh missing'), {
          body: {
            code: 'github_cli_unavailable',
            error: 'raw gh missing detail',
          },
        }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error('missing'), {
          body: { code: 'pr_file_not_found', error: 'missing file' },
        }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error('moved'), {
          body: { code: 'pr_head_mismatch', error: 'head moved' },
        }),
      );

    mount({ fetchFileDiff });
    await flush();
    await click(byId('pr-panel-tab-changes')!);

    await click(allById<HTMLButtonElement>('pr-panel-file-toggle')[0]!);
    const cliErrorText = byId('pr-panel-file-diff-error')?.textContent ?? '';
    expect(cliErrorText).toContain('GitHub CLI (gh) is not installed');
    expect(cliErrorText).not.toContain('raw gh missing detail');

    // Retrying a permanent CLI error must not evict the server cache with refresh=1.
    await click(byId('pr-panel-file-diff-retry')!);
    expect(fetchFileDiff).toHaveBeenCalledTimes(2);
    expect(fetchFileDiff.mock.calls[1]?.[1]?.refresh).toBeUndefined();
    expect(byId('pr-panel-file-diff-error')?.textContent).toContain(
      'no longer available',
    );

    // Retrying a missing-file error likewise skips refresh; a daemon
    // pr_head_mismatch maps to the Refresh action instead of Retry.
    await click(byId('pr-panel-file-diff-retry')!);
    expect(fetchFileDiff).toHaveBeenCalledTimes(3);
    expect(fetchFileDiff.mock.calls[2]?.[1]?.refresh).toBeUndefined();
    expect(byId('pr-panel-file-diff-error')?.textContent).toContain(
      'newer commits',
    );
    expect(byId('pr-panel-file-diff-refresh')).not.toBeNull();
    expect(byId('pr-panel-file-diff-retry')).toBeNull();
  });

  it('restores pending server refresh when the initial refreshed load fails, then consumes it on retry', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    workspaceGitHubPullRequestFiles.mockResolvedValue(makeSampleFilesPayload());
    const fetchFileDiff = vi
      .fn<PrFileDiffFetcher>()
      .mockRejectedValueOnce(
        Object.assign(new Error('gh missing'), {
          body: { code: 'github_cli_unavailable', error: 'gh missing' },
        }),
      )
      .mockResolvedValueOnce(
        makeSampleFileDiffResponse({ path: 'packages/web-shell/new-file.ts' }),
      )
      .mockResolvedValueOnce(
        makeSampleFileDiffResponse({ path: 'packages/web-shell/modified.ts' }),
      );

    mount({ fetchFileDiff });
    await flush();
    await click(byId('pr-panel-tab-changes')!);

    // Manual refresh arms refresh=1; the initial expanded load consumes and
    // then fails with a permanent CLI error, restoring the pending refresh.
    await click(byId('pr-panel-refresh')!);
    const toggles = allById<HTMLButtonElement>('pr-panel-file-toggle');
    await click(toggles[0]!);
    expect(fetchFileDiff).toHaveBeenCalledTimes(1);
    expect(fetchFileDiff.mock.calls[0]?.[1]?.refresh).toBe(true);
    expect(byId('pr-panel-file-diff-error')?.textContent).toContain(
      'GitHub CLI (gh) is not installed',
    );

    // Retrying after the restored pending flag still sends refresh=1.
    await click(byId('pr-panel-file-diff-retry')!);
    expect(fetchFileDiff).toHaveBeenCalledTimes(2);
    expect(fetchFileDiff.mock.calls[1]?.[1]?.refresh).toBe(true);

    // Success consumes the refresh flag; the next file reuses the cache.
    await click(allById<HTMLButtonElement>('pr-panel-file-toggle')[1]!);
    expect(fetchFileDiff).toHaveBeenCalledTimes(3);
    expect(fetchFileDiff.mock.calls[2]?.[1]?.refresh).toBeUndefined();
  });
});
