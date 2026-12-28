// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import type { SessionTreeRenderOptions } from './sessionTree';

const { pickerWorkspaceClient } = vi.hoisted(() => ({
  pickerWorkspaceClient: {
    workspaceByCwd: () => ({
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
    }),
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      client: pickerWorkspaceClient,
      capabilities: { features: [] },
    }),
  };
});

const { I18nProvider } = await import('../../i18n');
const { WorkspaceSection } = await import('./WorkspaceSection');

const workspace: DaemonWorkspaceCapability = {
  id: 'secondary',
  cwd: '/tmp/secondary',
  primary: false,
  trusted: true,
  removable: true,
};

function makeClient(
  sessions: DaemonSessionSummary[],
  contentHits: Array<{
    session: DaemonSessionSummary;
    snippet: string;
  }> = [],
): DaemonClient {
  const page = { sessions, hasMore: false, total: sessions.length };
  const handle = {
    listWorkspaceSessionsPage: vi.fn().mockResolvedValue(page),
    listSessionGroups: vi
      .fn()
      .mockResolvedValue({ groups: [], colorOptions: [] }),
  };
  return {
    listWorkspaceSessionsPage: vi.fn().mockResolvedValue(page),
    workspaceByCwd: vi.fn(() => handle),
    searchWorkspaceSessions: vi
      .fn()
      .mockResolvedValue({ results: contentHits }),
  } as unknown as DaemonClient;
}

function stackRow(
  session: DaemonSessionSummary,
  options?: { tree?: SessionTreeRenderOptions },
) {
  const stack = options?.tree?.stack;
  return (
    <div
      key={session.sessionId}
      data-session-id={session.sessionId}
      data-stack={stack ? `${stack.stackPosition}/${stack.stackSize}` : 'none'}
      data-chain={stack ? stack.stackChain.join(',') : 'none'}
    >
      {session.displayName ?? session.sessionId}
    </div>
  );
}

/** A <- B <- C, each stacked on the previous session's head branch. */
function stackedSessions(): DaemonSessionSummary[] {
  const member = (
    id: string,
    number: number,
    base?: string,
  ): DaemonSessionSummary =>
    ({
      sessionId: id,
      workspaceCwd: workspace.cwd,
      displayName: id === 'a' ? 'Bottom A' : `Stacked ${id.toUpperCase()}`,
      sourceType: 'default',
      updatedAt: '2026-01-01T00:00:00.000Z',
      worktree: {
        slug: id,
        path: `/tmp/secondary/.qwen/worktrees/${id}`,
        branch: `feat/${id}`,
        ...(base ? { baseBranch: base } : {}),
      },
      prs: [
        {
          number,
          url: `https://github.com/o/r/pull/${number}`,
          state: 'open',
          source: 'delivery',
          headRefName: `feat/${id}`,
          baseRefName: base ?? 'main',
        },
      ],
    }) as unknown as DaemonSessionSummary;
  return [
    member('a', 101),
    member('b', 102, 'feat/a'),
    member('c', 103, 'feat/b'),
  ];
}

/** A fourth member stacked on the bottom, hidden until its first run. */
function pendingMember(): DaemonSessionSummary {
  const [bottom] = stackedSessions();
  return {
    ...bottom,
    sessionId: 'd',
    displayName: 'Stacked D',
    scheduledTaskPending: true,
    worktree: {
      slug: 'd',
      path: '/tmp/secondary/.qwen/worktrees/d',
      branch: 'feat/d',
      baseBranch: 'feat/a',
    },
    prs: [
      {
        number: 104,
        url: 'https://github.com/o/r/pull/104',
        state: 'open',
        source: 'delivery',
        headRefName: 'feat/d',
        baseRefName: 'feat/a',
      },
    ],
  } as unknown as DaemonSessionSummary;
}

let root: Root;
let container: HTMLDivElement;

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function render(
  sessions: DaemonSessionSummary[],
  searchQuery: string,
  mapSession?: (session: DaemonSessionSummary) => DaemonSessionSummary,
  contentHits: Array<{
    session: DaemonSessionSummary;
    snippet: string;
  }> = [],
  excludePinned = false,
) {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WorkspaceSection
          workspace={workspace}
          client={makeClient(sessions, contentHits)}
          reloadToken={0}
          expanded
          sourceType="default"
          searchQuery={searchQuery}
          excludePinned={excludePinned}
          renderSession={stackRow}
          mapSession={mapSession}
          onError={() => {}}
        />
      </I18nProvider>,
    );
  });
  await flush();
}

function row(id: string): HTMLElement {
  return container.querySelector<HTMLElement>(`[data-session-id="${id}"]`)!;
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.clearAllMocks();
});

describe('WorkspaceSection stack derivation under an active search', () => {
  it('keeps the full stack position and chain when the query hides the bottom member', async () => {
    const sessions = stackedSessions();
    await render(sessions, '');
    expect(row('b').getAttribute('data-stack')).toBe('2/3');
    expect(row('b').getAttribute('data-chain')).toBe('a,b,c');

    // Only B and C match; A is filtered out of the rendered rows.
    await render(sessions, 'Stacked');
    expect(container.querySelector('[data-session-id="a"]')).toBeNull();
    expect(row('b').getAttribute('data-stack')).toBe('2/3');
    expect(row('b').getAttribute('data-chain')).toBe('a,b,c');
  });

  it('still reports no stack for a session that has no edge on the full page', async () => {
    const sessions = stackedSessions();
    const loner = {
      sessionId: 'solo',
      workspaceCwd: workspace.cwd,
      displayName: 'Stacked SOLO',
      sourceType: 'default',
      updatedAt: '2026-01-01T00:00:00.000Z',
    } as unknown as DaemonSessionSummary;
    await render([...sessions, loner], 'Stacked SOLO');
    expect(row('solo').getAttribute('data-stack')).toBe('none');
  });

  it('keeps a hidden scheduled-task member out of both the rows and the chain', async () => {
    await render([...stackedSessions(), pendingMember()], '');
    // Deriving from the unfiltered page must not resurrect a session the page
    // itself hides until its first run.
    expect(container.querySelector('[data-session-id="d"]')).toBeNull();
    expect(row('b').getAttribute('data-stack')).toBe('2/3');
    expect(row('b').getAttribute('data-chain')).toBe('a,b,c');
  });

  it('keeps a hidden pinned bottom member in the stack page used for derivation', async () => {
    const sessions = stackedSessions().map((session) =>
      session.sessionId === 'a'
        ? ({ ...session, isPinned: true } as DaemonSessionSummary)
        : session,
    );
    await render(sessions, '', undefined, [], true);
    expect(container.querySelector('[data-session-id="a"]')).toBeNull();
    expect(row('b').getAttribute('data-stack')).toBe('2/3');
    expect(row('b').getAttribute('data-chain')).toBe('a,b,c');
  });

  it('derives the stack from the mapped catalog row', async () => {
    // The raw row carries no edge to A; only mapSession's base branch restores
    // the three-member chain, so dropping the mapping from the scoped memo
    // leaves B at the bottom of a two-member stack instead.
    const raw = stackedSessions().map((session) =>
      session.sessionId === 'b'
        ? ({
            ...session,
            worktree: { ...session.worktree!, baseBranch: undefined },
            prs: [],
          } as unknown as DaemonSessionSummary)
        : session,
    );
    const mapSession = (session: DaemonSessionSummary) =>
      session.sessionId === 'b'
        ? {
            ...session,
            worktree: { ...session.worktree!, baseBranch: 'feat/a' },
          }
        : session;
    await render(raw, '', mapSession);
    expect(row('b').getAttribute('data-stack')).toBe('2/3');
    expect(row('b').getAttribute('data-chain')).toBe('a,b,c');
  });

  it('keeps a content-search ghost hit in the stack page for a catalog row', async () => {
    const ghost = {
      sessionId: 'ghost',
      workspaceCwd: workspace.cwd,
      displayName: 'Unmatched ghost',
      sourceType: 'default',
      updatedAt: '2026-01-01T00:00:00.000Z',
      worktree: {
        slug: 'ghost',
        path: '/tmp/secondary/.qwen/worktrees/ghost',
        branch: 'feat/g',
      },
      prs: [
        {
          number: 105,
          url: 'https://github.com/o/r/pull/105',
          state: 'open',
          source: 'delivery',
          headRefName: 'feat/g',
          baseRefName: 'main',
        },
      ],
    } as unknown as DaemonSessionSummary;
    const child = {
      sessionId: 'child',
      workspaceCwd: workspace.cwd,
      displayName: 'Match child',
      sourceType: 'default',
      updatedAt: '2026-01-01T00:00:00.000Z',
      worktree: {
        slug: 'child',
        path: '/tmp/secondary/.qwen/worktrees/child',
        branch: 'feat/child',
        baseBranch: 'feat/g',
      },
      prs: [
        {
          number: 106,
          url: 'https://github.com/o/r/pull/106',
          state: 'open',
          source: 'delivery',
          headRefName: 'feat/child',
          baseRefName: 'feat/g',
        },
      ],
    } as unknown as DaemonSessionSummary;

    await render([child], 'match', undefined, [
      { session: ghost, snippet: 'needle' },
    ]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    await flush();
    expect(row('ghost')).not.toBeNull();
    expect(row('child').getAttribute('data-stack')).toBe('2/2');
    expect(row('child').getAttribute('data-chain')).toBe('ghost,child');
  });
});
