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

function makeClient(sessions: DaemonSessionSummary[]): DaemonClient {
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

let root: Root;
let container: HTMLDivElement;

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function render(sessions: DaemonSessionSummary[], searchQuery: string) {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WorkspaceSection
          workspace={workspace}
          client={makeClient(sessions)}
          reloadToken={0}
          expanded
          sourceType="default"
          searchQuery={searchQuery}
          renderSession={stackRow}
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
});
