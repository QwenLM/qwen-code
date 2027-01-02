// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonWorkspaceGitDiffFile } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import type { ChangeOverviewState } from '../artifacts/useChangeOverview';

const mock = vi.hoisted(() => ({
  state: {} as Partial<ChangeOverviewState> & { refreshGeneration?: number },
  refresh: vi.fn(),
  hook: vi.fn(),
  openExternalLink: vi.fn(),
  workspaceGitDiffFile: vi.fn(),
}));

vi.mock('../artifacts/useChangeOverview', () => ({
  useChangeOverview: (...args: unknown[]) => {
    mock.hook(...args);
    return {
      gitAvailable: true,
      loadFailed: false,
      loading: false,
      units: [],
      commitsTruncated: false,
      gitCwd: typeof args[0] === 'string' && args[0] ? args[0] : undefined,
      refreshGeneration: 0,
      ...mock.state,
      refresh: mock.refresh,
    };
  },
}));
vi.mock('../../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener: () => mock.openExternalLink,
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client: {
      workspaceByCwd: () => ({
        workspaceGitDiffFile: mock.workspaceGitDiffFile,
      }),
    },
  }),
}));
vi.mock('../messages/codeHighlighter', () => ({
  SYNTAX_COLOR_REPLACEMENTS: {},
  getCodeHighlighter: vi.fn(() => Promise.reject(new Error('no shiki'))),
  isTooLargeToHighlight: () => false,
}));
vi.mock('../messages/Markdown', () => ({
  resolveFenceLanguage: () => ({ resolvedLang: 'text' }),
}));

const { UnifiedChangesPanel } = await import('./UnifiedChangesPanel');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let container: HTMLDivElement;

const units: ChangeOverviewState['units'] = [
  {
    kind: 'uncommitted',
    id: 'uncommitted',
    files: [
      { path: 'pending.ts', additions: 2, deletions: 1 },
      {
        path: 'renamed.ts',
        oldPath: 'legacy.ts',
        additions: 1,
        deletions: 1,
      },
      { path: 'removed.ts', additions: 0, deletions: 3, isDeleted: true },
      { path: 'new.ts', additions: 4, deletions: 0, isUntracked: true },
    ],
    additions: 7,
    deletions: 5,
    filesCount: 4,
    hiddenCount: 0,
  },
  {
    kind: 'pr',
    id: 'pr:7',
    number: 7,
    title: '#7',
    url: 'https://github.com/o/r/pull/7',
    state: 'ready',
    files: [
      { path: 'src/a.ts', additions: 10, deletions: 2 },
      { path: 'src/b.ts', additions: 0, deletions: 5 },
    ],
    additions: 10,
    deletions: 7,
    filesCount: 2,
    hiddenCount: 0,
  },
  {
    kind: 'commit',
    id: 'commit:abc',
    sha: 'abc1234',
    shortSha: 'abc1234',
    subject: 'feat: loose commit',
    files: [{ path: 'loose.ts', additions: 1, deletions: 0 }],
    additions: 1,
    deletions: 0,
    filesCount: 1,
    hiddenCount: 0,
  },
];

function renderPanel(
  props: Partial<Parameters<typeof UnifiedChangesPanel>[0]> & {
    language?: 'en' | 'ar';
  } = {},
) {
  const { language = 'en', ...rest } = props;
  container.dir = language === 'ar' ? 'rtl' : 'ltr';
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <UnifiedChangesPanel
          workspaceCwd="/work"
          sessionId="s1"
          gitOverviewEnabled
          turnChangesCount={0}
          renderTurnChanges={() => (
            <div data-testid="turn-changes-view">Turn diff body</div>
          )}
          {...rest}
        />
      </I18nProvider>,
    );
  });
}

function pressKey(el: Element, key: string) {
  act(() => {
    el.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    );
  });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  mock.state = {
    gitAvailable: true,
    loading: false,
    units,
    gitCwd: '/work',
    refreshGeneration: 0,
  };
  mock.refresh.mockClear();
  mock.hook.mockClear();
  mock.openExternalLink.mockClear();
  mock.workspaceGitDiffFile.mockReset();
  mock.workspaceGitDiffFile.mockResolvedValue({
    v: 1,
    workspaceCwd: '/work',
    path: 'pending.ts',
    available: true,
    hunks: [
      {
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 3,
        lines: [
          ' const a = 1;',
          '-const b = 2;',
          '+const b = 3;',
          '+const c = 4;',
        ],
      },
    ],
  } satisfies DaemonWorkspaceGitDiffFile);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

describe('UnifiedChangesPanel', () => {
  it('renders scope chips for uncommitted, turn, PRs, and commits in order', () => {
    renderPanel({ turnChangesCount: 2, initialScope: 'uncommitted' });
    const chips = Array.from(container.querySelectorAll('[role="tab"]'));
    expect(chips.map((c) => c.textContent)).toEqual([
      'Uncommitted4',
      'Turn2',
      '#72',
      'abc1234',
    ]);
    expect(chips[0]?.getAttribute('aria-selected')).toBe('true');
    expect(container.textContent).toContain('pending.ts');
  });

  it('starts on Turn scope when opened from a turn card and switches on scopeRequestId bumps', () => {
    renderPanel({
      turnChangesCount: 2,
      initialScope: 'turn',
      scopeRequestId: 1,
    });
    expect(
      container.querySelector('[data-testid="turn-changes-view"]'),
    ).not.toBeNull();

    // Manually switch to Uncommitted.
    const chips = container.querySelectorAll('[role="tab"]');
    act(() => {
      (chips[0] as HTMLButtonElement).click();
    });
    expect(
      container.querySelector('[data-testid="turn-changes-view"]'),
    ).toBeNull();
    expect(container.textContent).toContain('pending.ts');

    // A new turn-card click bumps scopeRequestId and switches back to Turn.
    renderPanel({
      turnChangesCount: 2,
      initialScope: 'turn',
      scopeRequestId: 2,
    });
    expect(
      container.querySelector('[data-testid="turn-changes-view"]'),
    ).not.toBeNull();
  });

  it('expands an Uncommitted file row to load and render line-by-line diff hunks', async () => {
    renderPanel();
    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="pending.ts"]',
    );
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');

    await act(async () => {
      toggle!.click();
    });
    await flush();

    expect(mock.workspaceGitDiffFile).toHaveBeenCalledWith(
      'pending.ts',
      undefined,
      '/work',
      's1',
    );
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('const b = 3;');
    expect(container.textContent).toContain('const c = 4;');
  });

  it('forwards oldPath for renamed files and renders untracked/deleted badges', async () => {
    renderPanel();
    expect(container.textContent).toContain('legacy.ts → renamed.ts');
    expect(container.textContent).toContain('Untracked');
    expect(container.textContent).toContain('Deleted');

    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="renamed.ts"]',
    );
    await act(async () => {
      toggle!.click();
    });
    await flush();

    expect(mock.workspaceGitDiffFile).toHaveBeenCalledWith(
      'renamed.ts',
      'legacy.ts',
      '/work',
      's1',
    );
  });

  it('invalidates and reloads an expanded Uncommitted diff when refreshGeneration advances', async () => {
    renderPanel();
    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="pending.ts"]',
    );
    await act(async () => {
      toggle!.click();
    });
    await flush();
    expect(mock.workspaceGitDiffFile).toHaveBeenCalledTimes(1);

    mock.workspaceGitDiffFile.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/work',
      path: 'pending.ts',
      available: true,
      truncated: true,
      hunks: [
        {
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 1,
          lines: ['+const refreshed = true;'],
        },
      ],
    } satisfies DaemonWorkspaceGitDiffFile);
    mock.state = { ...mock.state, refreshGeneration: 1 };
    renderPanel();
    await flush();

    expect(mock.workspaceGitDiffFile).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('const refreshed = true;');
    expect(container.querySelector('[role="note"]')?.textContent).toContain(
      'truncated',
    );
  });

  it('ignores an older per-file diff response after refresh starts a newer request', async () => {
    let resolveFirst!: (value: DaemonWorkspaceGitDiffFile) => void;
    let resolveSecond!: (value: DaemonWorkspaceGitDiffFile) => void;
    const first = new Promise<DaemonWorkspaceGitDiffFile>((resolve) => {
      resolveFirst = resolve;
    });
    const second = new Promise<DaemonWorkspaceGitDiffFile>((resolve) => {
      resolveSecond = resolve;
    });
    mock.workspaceGitDiffFile
      .mockImplementationOnce(() => first)
      .mockImplementationOnce(() => second);

    renderPanel();
    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="pending.ts"]',
    );
    await act(async () => {
      toggle!.click();
    });
    expect(mock.workspaceGitDiffFile).toHaveBeenCalledTimes(1);

    mock.state = { ...mock.state, refreshGeneration: 1 };
    renderPanel();
    await flush();
    expect(mock.workspaceGitDiffFile).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveSecond({
        v: 1,
        workspaceCwd: '/work',
        path: 'pending.ts',
        available: true,
        hunks: [
          {
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 1,
            lines: ['+const fresh = true;'],
          },
        ],
      } satisfies DaemonWorkspaceGitDiffFile);
    });
    await flush();
    expect(container.textContent).toContain('const fresh = true;');

    await act(async () => {
      resolveFirst({
        v: 1,
        workspaceCwd: '/work',
        path: 'pending.ts',
        available: true,
        hunks: [
          {
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 1,
            lines: ['+const stale = true;'],
          },
        ],
      } satisfies DaemonWorkspaceGitDiffFile);
    });
    await flush();
    expect(container.textContent).toContain('const fresh = true;');
    expect(container.textContent).not.toContain('const stale = true;');
  });

  it('drops cached expanded diff rows when gitCwd switches to a worktree', async () => {
    renderPanel();
    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="pending.ts"]',
    );
    await act(async () => {
      toggle!.click();
    });
    await flush();
    expect(container.textContent).toContain('const b = 3;');

    mock.state = {
      ...mock.state,
      gitCwd: '/work/.qwen/worktrees/wt-1',
    };
    renderPanel();
    await flush();

    // The row remounted for the new worktree gitCwd, collapsing stale primary hunks.
    expect(container.textContent).not.toContain('const b = 3;');
    const wtToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="pending.ts"]',
    );
    expect(wtToggle?.getAttribute('aria-expanded')).toBe('false');
  });

  it('shows binary placeholder without fetching hunks for binary Uncommitted rows', async () => {
    mock.state = {
      gitAvailable: true,
      loading: false,
      gitCwd: '/work',
      units: [
        {
          kind: 'uncommitted',
          id: 'uncommitted',
          files: [
            { path: 'logo.png', additions: 0, deletions: 0, isBinary: true },
          ],
          additions: 0,
          deletions: 0,
          filesCount: 1,
          hiddenCount: 0,
        },
      ],
    };
    renderPanel();
    expect(container.textContent).toContain('~');
    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="logo.png"]',
    );
    await act(async () => {
      toggle!.click();
    });
    await flush();
    expect(mock.workspaceGitDiffFile).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Binary');
  });

  it('shows a file error note when fetching per-file diff hunks fails', async () => {
    mock.workspaceGitDiffFile.mockRejectedValueOnce(new Error('network error'));
    renderPanel();
    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="pending.ts"]',
    );
    await act(async () => {
      toggle!.click();
    });
    await flush();
    expect(container.textContent).toContain('Failed to load this diff');
  });

  it('offers Preview only when gitCwd matches workspaceCwd and the workspace is the git root', async () => {
    const onOpenFilePreviewPath = vi.fn();
    const probeWorkspaceGitRoot = vi.fn().mockResolvedValue(true);
    renderPanel({ onOpenFilePreviewPath, probeWorkspaceGitRoot });
    await flush();

    const previewButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).filter((btn) => btn.textContent === 'Preview');
    // 4 files in Uncommitted, 1 is deleted -> 3 Preview buttons.
    expect(previewButtons).toHaveLength(3);
    act(() => {
      previewButtons[0]!.click();
    });
    expect(onOpenFilePreviewPath).toHaveBeenCalledWith('pending.ts');

    // Commit scope also offers Preview.
    const chips = container.querySelectorAll('[role="tab"]');
    act(() => {
      (chips[2] as HTMLButtonElement).click();
    });
    const commitPreview = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent === 'Preview');
    expect(commitPreview).toBeDefined();
    act(() => {
      commitPreview!.click();
    });
    expect(onOpenFilePreviewPath).toHaveBeenCalledWith('loose.ts');

    // Worktree session: gitCwd differs from workspaceCwd -> Preview hidden.
    mock.state = { ...mock.state, gitCwd: '/work/.qwen/worktrees/wt-1' };
    renderPanel({ onOpenFilePreviewPath, probeWorkspaceGitRoot });
    await flush();
    const wtPreviewButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).filter((btn) => btn.textContent === 'Preview');
    expect(wtPreviewButtons).toHaveLength(0);
  });

  it('hides Preview when the workspace git root cannot be confirmed', async () => {
    const onOpenFilePreviewPath = vi.fn();
    const probeWorkspaceGitRoot = vi.fn().mockResolvedValue(false);
    renderPanel({ onOpenFilePreviewPath, probeWorkspaceGitRoot });
    await flush();
    expect(
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('button'),
      ).filter((btn) => btn.textContent === 'Preview'),
    ).toHaveLength(0);

    // Missing probe also hides Preview (e.g. workspace actions unavailable).
    renderPanel({ onOpenFilePreviewPath });
    await flush();
    expect(
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('button'),
      ).filter((btn) => btn.textContent === 'Preview'),
    ).toHaveLength(0);
  });

  it('returns to Uncommitted when git overview becomes available after a transient review-only mount', () => {
    renderPanel({
      gitOverviewEnabled: false,
      turnChangesCount: 2,
      initialScope: 'uncommitted',
    });
    expect(
      container.querySelector('[data-testid="turn-changes-view"]'),
    ).not.toBeNull();

    // Git overview arrives (e.g., workspace actions finish resolving).
    renderPanel({
      gitOverviewEnabled: true,
      turnChangesCount: 2,
      initialScope: 'uncommitted',
    });
    expect(
      container.querySelector('[data-testid="turn-changes-view"]'),
    ).toBeNull();
    expect(container.textContent).toContain('pending.ts');
    const chips = Array.from(container.querySelectorAll('[role="tab"]'));
    expect(chips[0]?.getAttribute('aria-selected')).toBe('true');
  });

  it('falls back seamlessly to Turn without git chrome on a non-git workspace with turn edits', () => {
    mock.state = { gitAvailable: false, loading: false, units: [] };
    renderPanel({ turnChangesCount: 2, initialScope: 'uncommitted' });
    expect(
      container.querySelector('[data-testid="turn-changes-view"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain('not a git repository');
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Refresh"]')).toBeNull();
  });

  it('omits the scope bar and disables useChangeOverview when gitOverviewEnabled is false', () => {
    renderPanel({ gitOverviewEnabled: false, turnChangesCount: 1 });
    expect(mock.hook).toHaveBeenCalledWith('/work', 's1', false);
    expect(
      container.querySelector('[data-testid="turn-changes-view"]'),
    ).not.toBeNull();
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Refresh"]')).toBeNull();
  });

  it('falls back to Turn and keeps Refresh available when git loading fails transiently', () => {
    mock.state = {
      gitAvailable: true,
      loadFailed: true,
      loading: false,
      units: [],
    };
    renderPanel({
      turnChangesCount: 2,
      initialScope: 'uncommitted',
    });
    expect(
      container.querySelector('[data-testid="turn-changes-view"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain('Couldn’t load');
    expect(
      container.querySelector('button[aria-label="Refresh"]'),
    ).not.toBeNull();
  });

  it('shows not-git, load-failed, and loading states when no turn edits exist', () => {
    mock.state = { gitAvailable: false, loading: false, units: [] };
    renderPanel();
    expect(container.textContent).toContain('not a git repository');
    expect(
      container.querySelector('button[aria-label="Refresh"]'),
    ).not.toBeNull();
    expect(container.querySelector('[role="tabpanel"]')).toBeNull();

    mock.state = {
      gitAvailable: true,
      loadFailed: true,
      loading: false,
      units: [],
    };
    renderPanel();
    expect(container.textContent).toContain(
      'Couldn’t load the change overview',
    );

    mock.state = {
      gitAvailable: true,
      loadFailed: false,
      loading: true,
      units: [],
    };
    renderPanel();
    expect(container.textContent).toContain('Loading changes');
  });

  it('handles unavailable PR causes and routes Open PR through the external link opener', () => {
    renderPanel();
    const chips = container.querySelectorAll('[role="tab"]');
    act(() => {
      (chips[1] as HTMLButtonElement).click();
    });
    const link = container.querySelector<HTMLAnchorElement>(
      'a[href="https://github.com/o/r/pull/7"]',
    );
    expect(link).not.toBeNull();
    act(() => {
      link!.click();
    });
    expect(mock.openExternalLink).toHaveBeenCalledWith(
      expect.anything(),
      'https://github.com/o/r/pull/7',
    );

    const unavailablePr = {
      kind: 'pr' as const,
      id: 'pr:9',
      number: 9,
      title: '#9',
      url: 'https://github.com/o/r/pull/9',
      state: 'unavailable' as const,
      files: [],
      additions: 0,
      deletions: 0,
      filesCount: 0,
      hiddenCount: 0,
    };
    mock.state = {
      gitAvailable: true,
      loading: false,
      units: [{ ...unavailablePr, unavailableCause: 'cli' }],
    };
    renderPanel();
    expect(container.textContent).toContain('GitHub CLI (gh) is not installed');

    mock.state = {
      gitAvailable: true,
      loading: false,
      units: [{ ...unavailablePr, unavailableCause: 'route' }],
    };
    renderPanel();
    expect(container.textContent).toContain('predates the PR file-list route');
  });

  it('supports roving tabindex keyboard navigation in LTR and RTL', () => {
    renderPanel();
    const chips = container.querySelectorAll('[role="tab"]');
    expect(chips[0]?.getAttribute('tabindex')).toBe('0');
    expect(chips[0]?.getAttribute('aria-controls')).toBe(
      'changes-scope-tabpanel',
    );
    expect(
      container.querySelector('[role="tabpanel"]')?.getAttribute('tabindex'),
    ).toBe('0');

    pressKey(chips[0]!, 'ArrowRight');
    expect(chips[1]?.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(chips[1]);

    pressKey(chips[1]!, 'End');
    expect(chips[2]?.getAttribute('aria-selected')).toBe('true');
    pressKey(chips[2]!, 'Home');
    expect(chips[0]?.getAttribute('aria-selected')).toBe('true');

    // RTL reverses arrow direction.
    renderPanel({ language: 'ar' });
    const rtlChips = container.querySelectorAll('[role="tab"]');
    pressKey(rtlChips[0]!, 'ArrowLeft');
    expect(rtlChips[1]?.getAttribute('aria-selected')).toBe('true');
    pressKey(rtlChips[1]!, 'ArrowRight');
    expect(rtlChips[0]?.getAttribute('aria-selected')).toBe('true');
  });
});
