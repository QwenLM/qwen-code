// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ChangeOverviewState } from './useChangeOverview';

const mock = vi.hoisted(() => ({
  hookArgs: [] as unknown[][],
  state: {} as Partial<ChangeOverviewState>,
  workspaceStat: vi.fn(),
}));

vi.mock('./useChangeOverview', () => ({
  useChangeOverview: (...args: unknown[]) => {
    mock.hookArgs.push(args);
    return {
      gitAvailable: true,
      loadFailed: false,
      loading: false,
      units: [],
      commitsTruncated: false,
      gitCwd: typeof args[0] === 'string' && args[0] ? args[0] : undefined,
      refresh: vi.fn(),
      refreshGeneration: 0,
      ...mock.state,
    };
  },
}));

vi.mock('./useArtifactWorkspaceTarget', () => ({
  resolveArtifactWorkspaceOwner: () => undefined,
  useArtifactWorkspaceTarget: (cwd?: string) =>
    cwd === '/primary'
      ? {
          workspaceCwd: '/primary',
          workspaceId: 'primary-id',
          primary: true,
          actions: {
            readWorkspaceFile: vi.fn(),
            readFileBytes: vi.fn(),
            stat: mock.workspaceStat,
            listDirectory: vi.fn(),
            listScheduledTasks: vi.fn(),
            updateScheduledTask: vi.fn(),
            deleteScheduledTask: vi.fn(),
          },
        }
      : undefined,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => ({ status: 'connected' }),
  useWorkspace: () => ({
    capabilities: {
      workspaceCwd: '/primary',
      workspaces: [
        { id: 'primary-id', cwd: '/primary', primary: true, trusted: true },
      ],
    },
    client: {
      workspaceByCwd: () => ({
        workspaceGitDiffFile: vi.fn().mockResolvedValue({
          v: 1,
          workspaceCwd: '/primary',
          path: 'pending.ts',
          available: true,
          hunks: [],
        }),
      }),
    },
  }),
  useWorkspaceActions: () => ({}),
}));

const { ArtifactPanel } = await import('./ArtifactPanel');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let container: HTMLDivElement;

const turnChange = {
  toolCallId: 'tc-1',
  path: 'src/edited.ts',
  additions: 1,
  deletions: 0,
  diffs: [
    {
      path: 'src/edited.ts',
      oldText: 'const a = 1;\n',
      newText: 'const a = 2;\n',
    },
  ],
};

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  mock.hookArgs = [];
  mock.workspaceStat.mockReset();
  mock.state = {
    gitAvailable: true,
    loading: false,
    gitCwd: '/primary',
    units: [
      {
        kind: 'uncommitted',
        id: 'uncommitted',
        files: [{ path: 'pending.ts', additions: 2, deletions: 0 }],
        additions: 2,
        deletions: 0,
        filesCount: 1,
        hiddenCount: 0,
      },
      {
        kind: 'pr',
        id: 'pr:42',
        number: 42,
        title: '#42',
        url: 'https://github.com/o/r/pull/42',
        state: 'ready',
        files: [{ path: 'pr-file.ts', additions: 5, deletions: 1 }],
        additions: 5,
        deletions: 1,
        filesCount: 1,
        hiddenCount: 0,
      },
    ],
  };
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

function openAddMenu(container: HTMLElement) {
  const add = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Add panel"]',
  );
  act(() => {
    add?.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
}

describe('ArtifactPanel unified Changes boundaries', () => {
  it('resets selected scope when switching sessions that both keep a singleton review tab', () => {
    const renderForSession = (
      sessionId: string,
      initialScope: 'turn' | 'uncommitted',
    ) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <ArtifactPanel
              artifacts={[]}
              currentSessionId={sessionId}
              tabs={[
                {
                  id: 'review',
                  kind: 'review',
                  title: 'Changes',
                  workspaceCwd: '/primary',
                  workspaceId: 'primary-id',
                  sourceSessionId: sessionId,
                  changes: [turnChange],
                  initialScope,
                },
              ]}
              activeTabId="review"
              reviewChanges={[turnChange]}
              selectedReviewPath={null}
              changeOverviewAvailable
              onOpenChangeOverview={vi.fn()}
              onSelectTab={() => {}}
              onCloseTab={() => {}}
              onOpenFilePreview={() => {}}
              onClose={() => {}}
            />
          </I18nProvider>,
        );
      });
    };

    // Session 1 opens on Uncommitted, then user clicks PR #42.
    renderForSession('s1', 'uncommitted');
    const chips = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    const prChip = Array.from(chips).find((c) =>
      c.textContent?.includes('#42'),
    );
    expect(prChip).toBeDefined();
    act(() => prChip!.click());
    expect(container.textContent).toContain('pr-file.ts');

    // Switching to Session 2 (with initialScope: 'turn') must remount and land
    // on Turn instead of carrying Session 1's #42 scope selection.
    renderForSession('s2', 'turn');
    expect(container.textContent).toContain('src/edited.ts');
    expect(container.textContent).not.toContain('pr-file.ts');
  });

  it('keeps Turn scope and turn edits hidden when the host only lists changeOverview', () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            items={['changeOverview']}
            currentSessionId="s1"
            tabs={[
              {
                id: 'review',
                kind: 'review',
                title: 'Changes',
                workspaceCwd: '/primary',
                workspaceId: 'primary-id',
                sourceSessionId: 's1',
                changes: [turnChange],
                initialScope: 'turn',
              },
            ]}
            activeTabId="review"
            reviewChanges={[turnChange]}
            selectedReviewPath={null}
            changeOverviewAvailable
            onOpenChangeOverview={vi.fn()}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('pending.ts');
    expect(container.textContent).not.toContain('src/edited.ts');
    const tabTexts = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).map((tab) => tab.textContent ?? '');
    expect(tabTexts.some((text) => text.includes('Turn'))).toBe(false);
  });

  it('does not render turn edits for a removed workspace when the host only lists changeOverview', () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            items={['changeOverview']}
            currentSessionId="s1"
            tabs={[
              {
                id: 'review',
                kind: 'review',
                title: 'Changes',
                workspaceCwd: '/removed',
                workspaceId: 'removed-id',
                sourceSessionId: 's1',
                changes: [turnChange],
                initialScope: 'turn',
              },
            ]}
            activeTabId="review"
            reviewChanges={[turnChange]}
            selectedReviewPath={null}
            changeOverviewAvailable
            onOpenChangeOverview={vi.fn()}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'This workspace may have been removed',
    );
    expect(container.textContent).not.toContain('src/edited.ts');
    expect(mock.hookArgs).toHaveLength(0);
  });

  it('shows Uncommitted Preview only after confirming the workspace is the git root', async () => {
    mock.workspaceStat.mockResolvedValue({
      kind: 'stat',
      path: '.git',
      type: 'directory',
      sizeBytes: 0,
      modifiedMs: 0,
    });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            items={['review', 'changeOverview']}
            currentSessionId="s1"
            tabs={[
              {
                id: 'review',
                kind: 'review',
                title: 'Changes',
                workspaceCwd: '/primary',
                workspaceId: 'primary-id',
                sourceSessionId: 's1',
                initialScope: 'uncommitted',
              },
            ]}
            activeTabId="review"
            reviewChanges={[]}
            selectedReviewPath={null}
            changeOverviewAvailable
            onOpenChangeOverview={vi.fn()}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    await vi.waitFor(async () => {
      await act(async () => {
        await Promise.resolve();
      });
      expect(mock.workspaceStat).toHaveBeenCalledWith('.git');
      expect(
        container.querySelector<HTMLButtonElement>(
          'button[title="Preview pending.ts"]',
        ),
      ).not.toBeNull();
    });
  });

  it('keeps the main Changes menu entry available when a nested review tab is open', () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            items={['review', 'changeOverview']}
            currentSessionId="s1"
            tabs={[
              {
                id: 'review:side-1:turn-1',
                kind: 'review',
                title: 'Nested review',
                sourceSessionId: 'side-1',
                sourceTurnId: 'turn-1',
                workspaceCwd: '/primary',
                workspaceId: 'primary-id',
              },
            ]}
            activeTabId="review:side-1:turn-1"
            reviewChanges={[]}
            selectedReviewPath={null}
            latestReviewAvailable
            changeOverviewAvailable
            onOpenLatestReview={vi.fn()}
            onOpenChangeOverview={vi.fn()}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });
    openAddMenu(container);
    expect(document.body.querySelector('[role="menu"]')?.textContent).toContain(
      'Changes',
    );
  });

  it('renders Turn changes for a host-fallback review tab even when items omits review', () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            items={['files']}
            currentSessionId="s1"
            tabs={[
              {
                id: 'review',
                kind: 'review',
                title: 'Changes',
                workspaceCwd: '/primary',
                workspaceId: 'primary-id',
                sourceSessionId: 's1',
                changes: [turnChange],
                initialScope: 'turn',
                allowTurnFallback: true,
              },
            ]}
            activeTabId="review"
            reviewChanges={[turnChange]}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('src/edited.ts');
  });

  it('disables git overview fetches when showing recorded diffs for a removed workspace', () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            currentSessionId="s1"
            tabs={[
              {
                id: 'review',
                kind: 'review',
                title: 'Changes',
                workspaceCwd: '/removed',
                workspaceId: 'removed-id',
                sourceSessionId: 's1',
                changes: [turnChange],
                initialScope: 'turn',
              },
            ]}
            activeTabId="review"
            reviewChanges={[turnChange]}
            selectedReviewPath={null}
            changeOverviewAvailable
            onOpenChangeOverview={vi.fn()}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('src/edited.ts');
    expect(mock.hookArgs.at(-1)).toEqual(['/removed', 's1', false]);
  });
});
