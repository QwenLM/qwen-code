// @vitest-environment jsdom
import { act, StrictMode, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedArchivedSessions } from './ManagedArchivedSessions';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function summary(
  id: string,
  overrides: { title?: string; workspaceId?: string } = {},
): ManagedAgentSessionSummary {
  return {
    sessionId: id,
    title: overrides.title ?? `Archive ${id}`,
    createdAt: 1,
    updatedAt: 2,
    phase: 'completed',
    runtimeReady: true,
    runtimeState: 'ready',
    lifecycleStatus: 'archived',
    workspace: {
      workspaceId: overrides.workspaceId ?? 'ws-archive',
      cwdRelative: '.',
    },
    capabilities: { canSend: false, canCancel: false, sessionUnarchive: true },
  };
}

let container: HTMLDivElement;
let root: Root;
const listSessions = vi.fn<ManagedAgentProvider['listSessions']>();
const onSelectSession = vi.fn();
const onSessionsChange = vi.fn();
const onStatusChange = vi.fn();
let provider: ManagedAgentProvider;

beforeEach(() => {
  vi.resetAllMocks();
  provider = { listSessions } as unknown as ManagedAgentProvider;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  container.remove();
});

async function render(
  options: {
    searchQuery?: string;
    workspaceFilter?: string;
    workspaceNames?: ReadonlyMap<string, string>;
    customProvider?: ManagedAgentProvider;
    strict?: boolean;
  } = {},
) {
  const element = (
    <I18nProvider language="en">
      <ManagedArchivedSessions
        provider={options.customProvider ?? provider}
        clientId="client-archive"
        active={false}
        searchQuery={options.searchQuery}
        workspaceFilter={options.workspaceFilter}
        workspaceNames={options.workspaceNames}
        onSelectSession={onSelectSession}
        renderSessionActions={(session) => (
          <span>Actions {session.sessionId}</span>
        )}
        onSessionsChange={onSessionsChange}
        onStatusChange={onStatusChange}
      />
    </I18nProvider>
  );
  await act(async () => {
    root.render(options.strict ? <StrictMode>{element}</StrictMode> : element);
  });
}

it('appends archive pages without duplicates and preserves the selected workspace', async () => {
  listSessions
    .mockResolvedValueOnce({ sessions: [summary('a')], nextCursor: 'page-2' })
    .mockResolvedValueOnce({ sessions: [summary('a'), summary('b')] });
  await render();
  expect(container.textContent).toContain('Archive a');
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="Load more Archived"]')!
      .click(),
  );
  expect(listSessions).toHaveBeenLastCalledWith(
    expect.objectContaining({
      clientId: 'client-archive',
      archiveState: 'archived',
      cursor: 'page-2',
    }),
  );
  const buttons = [...container.querySelectorAll('button')];
  expect(
    buttons.filter((button) => button.textContent === 'Archive a'),
  ).toHaveLength(1);
  await act(async () =>
    buttons.find((button) => button.textContent === 'Archive b')!.click(),
  );
  expect(onSelectSession).toHaveBeenCalledWith('b', 'ws-archive');
  expect(onStatusChange).toHaveBeenLastCalledWith({
    count: 2,
    loading: false,
    error: false,
  });
});

it('reports a failed archive query and retries it', async () => {
  listSessions
    .mockRejectedValueOnce(new Error('Archive unavailable'))
    .mockResolvedValueOnce({ sessions: [summary('a')] });
  await render();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    'Archive unavailable',
  );
  expect(onStatusChange).toHaveBeenLastCalledWith({
    count: 0,
    loading: false,
    error: true,
  });
  await act(async () =>
    container.querySelector<HTMLButtonElement>('button')!.click(),
  );
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.textContent).toContain('Archive a');
  expect(onStatusChange).toHaveBeenLastCalledWith({
    count: 1,
    loading: false,
    error: false,
  });
});

it('cancels archive reads on unmount and ignores a late response', async () => {
  let finish!: (value: { sessions: ManagedAgentSessionSummary[] }) => void;
  listSessions.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await render();
  const signal = listSessions.mock.calls[0][0].signal;
  const updates = onSessionsChange.mock.calls.length;
  await act(async () => root.render(null));
  expect(signal.aborted).toBe(true);
  await act(async () => finish({ sessions: [summary('late')] }));
  expect(onSessionsChange).toHaveBeenCalledTimes(updates);
  expect(container.textContent).toBe('');
});

it('settles when the host re-renders with a fresh inline status callback', async () => {
  listSessions.mockResolvedValue({ sessions: [summary('a')] });
  const seen: Array<{ count: number; loading: boolean; error: boolean }> = [];
  function Host() {
    const [status, setStatus] = useState<{
      count: number;
      loading: boolean;
      error: boolean;
    }>({ count: -1, loading: true, error: false });
    return (
      <I18nProvider language="en">
        <span data-managed-archived-count>{status.count}</span>
        <ManagedArchivedSessions
          provider={provider}
          clientId="client-archive"
          active={false}
          onSelectSession={onSelectSession}
          renderSessionActions={(session) => <span>{session.sessionId}</span>}
          onSessionsChange={onSessionsChange}
          onStatusChange={(next) => {
            seen.push(next);
            // A host keeps the whole status object, so every emit is a fresh
            // state value and therefore a re-render with a new callback. Cap
            // the state writes so a regression fails on the count instead of
            // looping until the test times out.
            if (seen.length <= 6) setStatus({ ...next });
          }}
        />
      </I18nProvider>
    );
  }

  await act(async () => {
    root.render(<Host />);
  });

  // Re-emitting on callback identity alone would loop without bound: the host
  // stores the status in state and therefore re-renders with a new closure.
  expect(seen.length).toBeLessThan(5);
  expect(
    container.querySelector('[data-managed-archived-count]')?.textContent,
  ).toBe('1');
  expect(seen.at(-1)).toEqual({ count: 1, loading: false, error: false });
});

it('delivers the settled status to a callback supplied after the list settled', async () => {
  listSessions.mockResolvedValue({ sessions: [summary('a')] });
  const late = vi.fn();
  const tree = (
    onStatusChange?: (status: {
      count: number;
      loading: boolean;
      error: boolean;
    }) => void,
  ) => (
    <I18nProvider language="en">
      <ManagedArchivedSessions
        provider={provider}
        clientId="client-archive"
        active={false}
        onSelectSession={onSelectSession}
        renderSessionActions={(session) => <span>{session.sessionId}</span>}
        onSessionsChange={onSessionsChange}
        onStatusChange={onStatusChange}
      />
    </I18nProvider>
  );

  await act(async () => root.render(tree(undefined)));
  expect(container.textContent).toContain('Archive a');
  expect(late).not.toHaveBeenCalled();

  // A host that only learns the count after mounting supplies the callback
  // later; the settled list will not change again, so this transition is the
  // only chance to deliver it.
  await act(async () => root.render(tree(late)));
  expect(late).toHaveBeenCalledTimes(1);
  expect(late).toHaveBeenCalledWith({ count: 1, loading: false, error: false });
});

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function makeProvider(titleSearch?: boolean): ManagedAgentProvider {
  return {
    listSessions,
    ...(titleSearch !== undefined ? { titleSearch } : {}),
  } as unknown as ManagedAgentProvider;
}

function loadMoreButton() {
  return container.querySelector<HTMLButtonElement>(
    '[aria-label="Load more Archived"]',
  );
}

async function clickRetry() {
  await act(async () =>
    [...container.querySelectorAll('button')]
      .find((b) => b.textContent === 'Retry the same request')!
      .click(),
  );
}

it('debounces server titleQuery pass-through by 300ms and finds sessions beyond page 1', async () => {
  vi.useFakeTimers();
  const searchable = makeProvider(true);
  listSessions
    .mockResolvedValueOnce({
      sessions: [
        summary('arch-1', {
          title: 'Recent Archive',
          workspaceId: 'ws-alpha',
        }),
      ],
      nextCursor: 'unfiltered-p2',
    })
    .mockResolvedValueOnce({
      sessions: [
        summary('arch-51', {
          title: 'Older Release Migration',
          workspaceId: 'ws-beta',
        }),
      ],
      nextCursor: undefined,
    });

  const renderQuery = (searchQuery: string) =>
    render({ customProvider: searchable, searchQuery, workspaceFilter: 'all' });

  await renderQuery('');
  expect(listSessions).toHaveBeenCalledTimes(1);
  expect(listSessions.mock.calls[0]?.[0]).not.toHaveProperty('titleQuery');
  expect(container.textContent).toContain('Recent Archive');

  await renderQuery('  Older Release  ');
  // Still inside debounce window: no server search yet, loading stays true so
  // the host sidebar does not flash an empty-filtered state prematurely.
  await advance(299);
  expect(listSessions).toHaveBeenCalledTimes(1);
  expect(onStatusChange).toHaveBeenLastCalledWith(
    expect.objectContaining({ loading: true, error: false }),
  );

  await advance(1);
  expect(listSessions).toHaveBeenCalledTimes(2);
  expect(listSessions).toHaveBeenLastCalledWith(
    expect.objectContaining({
      clientId: 'client-archive',
      archiveState: 'archived',
      titleQuery: 'Older Release',
      limit: 50,
      cursor: undefined,
    }),
  );
  expect(container.textContent).toContain('Older Release Migration');
  expect(container.textContent).not.toContain('Recent Archive');
  expect(onStatusChange).toHaveBeenLastCalledWith(
    expect.objectContaining({
      count: 2,
      matchedCount: 1,
      loading: false,
      error: false,
    }),
  );
  expect(
    onSessionsChange.mock.calls.at(-1)?.[0].map((s) => s.sessionId),
  ).toEqual(['arch-51', 'arch-1']);

  // Whitespace-only edits that leave trimmedQuery unchanged do not re-fetch.
  await renderQuery('Older Release');
  await advance(400);
  expect(listSessions).toHaveBeenCalledTimes(2);

  const hitButton = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Older Release Migration',
  );
  await act(async () => hitButton!.click());
  expect(onSelectSession).toHaveBeenCalledWith('arch-51', 'ws-beta');
});

it('preserves workspace-name and sessionId matches from cached unfiltered sessions when server titleQuery returns empty', async () => {
  vi.useFakeTimers();
  const searchable = makeProvider(true);
  const workspaceNames = new Map([
    ['ws-alpha', 'Alpha Core'],
    ['ws-beta', 'Beta Studio'],
  ]);

  listSessions
    .mockResolvedValueOnce({
      sessions: [
        summary('sess-alpha-99', {
          title: 'Deploy Pipeline',
          workspaceId: 'ws-alpha',
        }),
        summary('sess-beta-42', {
          title: 'Design Review',
          workspaceId: 'ws-beta',
        }),
      ],
    })
    .mockResolvedValueOnce({ sessions: [] })
    .mockResolvedValueOnce({ sessions: [] })
    .mockResolvedValueOnce({
      sessions: [
        summary('arch-remote-alpha', {
          title: 'Shared Keyword Alpha',
          workspaceId: 'ws-alpha',
        }),
        summary('arch-remote-beta', {
          title: 'Shared Keyword Beta',
          workspaceId: 'ws-beta',
        }),
      ],
    });

  const renderQuery = (searchQuery: string, workspaceFilter = 'all') =>
    render({
      customProvider: searchable,
      searchQuery,
      workspaceFilter,
      workspaceNames,
    });

  await renderQuery('');

  // Workspace display name search matches immediately before debounce fires
  // and stays matched after server titleQuery returns [].
  await renderQuery('Beta Studio');
  expect(container.textContent).toContain('Design Review');
  expect(container.textContent).not.toContain('Deploy Pipeline');

  await advance(300);
  expect(listSessions).toHaveBeenLastCalledWith(
    expect.objectContaining({ titleQuery: 'Beta Studio' }),
  );
  expect(container.textContent).toContain('Design Review');
  expect(onStatusChange).toHaveBeenLastCalledWith(
    expect.objectContaining({
      count: 2,
      matchedCount: 1,
      loading: false,
      error: false,
      workspaces: [
        { workspaceId: 'ws-alpha', label: 'Alpha Core', count: 1 },
        { workspaceId: 'ws-beta', label: 'Beta Studio', count: 1 },
      ],
    }),
  );

  // sessionId search also stays matched when server titleQuery returns [].
  await renderQuery('sess-alpha-99');
  expect(container.textContent).toContain('Deploy Pipeline');
  await advance(300);
  expect(container.textContent).toContain('Deploy Pipeline');
  expect(onStatusChange).toHaveBeenLastCalledWith(
    expect.objectContaining({ matchedCount: 1, loading: false }),
  );

  // Active workspaceFilter still restricts server-returned search hits.
  await renderQuery('Shared Keyword', 'managed:ws-beta');
  await advance(300);
  expect(container.textContent).toContain('Shared Keyword Beta');
  expect(container.textContent).not.toContain('Shared Keyword Alpha');
  expect(onStatusChange).toHaveBeenLastCalledWith(
    expect.objectContaining({ matchedCount: 1, loading: false }),
  );
});

it('paginates active titleQuery on Load more and resets cursor when query changes', async () => {
  vi.useFakeTimers();
  const searchable = makeProvider(true);
  listSessions
    .mockResolvedValueOnce({
      sessions: [summary('u-1', { title: 'Unrelated Unfiltered' })],
      nextCursor: 'unfiltered-cursor-2',
    })
    .mockResolvedValueOnce({
      sessions: [summary('s-1', { title: 'Deploy One' })],
      nextCursor: 'search-cursor-2',
    })
    .mockResolvedValueOnce({
      sessions: [
        summary('s-1', { title: 'Deploy One' }),
        summary('s-2', { title: 'Deploy Two' }),
      ],
      nextCursor: 'search-cursor-3',
    })
    .mockResolvedValueOnce({
      sessions: [summary('r-1', { title: 'Release One' })],
      nextCursor: undefined,
    })
    .mockResolvedValueOnce({
      sessions: [summary('s-1', { title: 'Deploy One' })],
      nextCursor: undefined,
    });

  const renderQuery = (searchQuery: string) =>
    render({ customProvider: searchable, searchQuery, workspaceFilter: 'all' });

  await renderQuery('');
  expect(loadMoreButton()).toBeTruthy();

  await renderQuery('Deploy');
  // Unfiltered cursor must not be exposed while server search is debouncing.
  expect(loadMoreButton()).toBeNull();

  await advance(300);
  expect(container.textContent).toContain('Deploy One');

  // Load more during active search fires immediately (no 300ms debounce) with
  // the search cursor and active titleQuery.
  expect(loadMoreButton()).toBeTruthy();
  await act(async () => loadMoreButton()!.click());
  expect(listSessions).toHaveBeenCalledTimes(3);
  expect(listSessions).toHaveBeenLastCalledWith(
    expect.objectContaining({
      clientId: 'client-archive',
      archiveState: 'archived',
      titleQuery: 'Deploy',
      limit: 50,
      cursor: 'search-cursor-2',
    }),
  );
  const buttons = [...container.querySelectorAll('button')];
  expect(
    buttons.filter((button) => button.textContent === 'Deploy One'),
  ).toHaveLength(1);
  expect(container.textContent).toContain('Deploy Two');

  // Changing the query clears the previous search cursor immediately and
  // starts the new query at cursor: undefined.
  await renderQuery('Release');
  expect(loadMoreButton()).toBeNull();

  await advance(300);
  expect(listSessions).toHaveBeenLastCalledWith(
    expect.objectContaining({ titleQuery: 'Release', cursor: undefined }),
  );
  expect(container.textContent).toContain('Release One');

  // Returning to an earlier query starts fresh from cursor: undefined instead
  // of resurrecting its previous pagination cursor.
  await renderQuery('Deploy');
  await advance(300);
  expect(listSessions).toHaveBeenLastCalledWith(
    expect.objectContaining({ titleQuery: 'Deploy', cursor: undefined }),
  );
});

it('restores loaded unfiltered pages, cursor, and workspace options when clearing search', async () => {
  vi.useFakeTimers();
  const searchable = makeProvider(true);
  const workspaceNames = new Map([
    ['ws-alpha', 'Alpha'],
    ['ws-beta', 'Beta'],
    ['ws-gamma', 'Gamma'],
  ]);

  listSessions
    .mockResolvedValueOnce({
      sessions: [
        summary('u-1', { title: 'Page 1 Item', workspaceId: 'ws-alpha' }),
      ],
      nextCursor: 'u-p2',
    })
    .mockResolvedValueOnce({
      sessions: [
        summary('u-2', { title: 'Page 2 Item', workspaceId: 'ws-beta' }),
      ],
      nextCursor: 'u-p3',
    })
    .mockResolvedValueOnce({
      sessions: [
        summary('s-remote', { title: 'Remote Match', workspaceId: 'ws-gamma' }),
      ],
      nextCursor: 's-p2',
    })
    .mockResolvedValueOnce({
      sessions: [
        summary('u-3', { title: 'Page 3 Item', workspaceId: 'ws-beta' }),
      ],
      nextCursor: undefined,
    });

  const renderQuery = (searchQuery: string) =>
    render({
      customProvider: searchable,
      searchQuery,
      workspaceFilter: 'all',
      workspaceNames,
    });

  await renderQuery('');
  await act(async () => loadMoreButton()!.click());
  expect(container.textContent).toContain('Page 1 Item');
  expect(container.textContent).toContain('Page 2 Item');

  await renderQuery('Remote');
  await advance(300);
  expect(container.textContent).toContain('Remote Match');
  expect(
    onStatusChange.mock.calls
      .at(-1)?.[0]
      ?.workspaces?.map((w) => w.workspaceId),
  ).toEqual(['ws-alpha', 'ws-beta', 'ws-gamma']);

  // Clearing to empty (or whitespace-only) restores cached pages and cursor
  // immediately without issuing an extra fetch.
  const callsBeforeClear = listSessions.mock.calls.length;
  await renderQuery('   ');
  expect(listSessions).toHaveBeenCalledTimes(callsBeforeClear);
  expect(container.textContent).toContain('Page 1 Item');
  expect(container.textContent).toContain('Page 2 Item');
  expect(container.textContent).not.toContain('Remote Match');
  expect(
    onStatusChange.mock.calls
      .at(-1)?.[0]
      ?.workspaces?.map((w) => w.workspaceId),
  ).toEqual(['ws-alpha', 'ws-beta']);

  await act(async () => loadMoreButton()!.click());
  expect(listSessions).toHaveBeenLastCalledWith(
    expect.objectContaining({ cursor: 'u-p3' }),
  );
  expect(listSessions.mock.calls.at(-1)?.[0]).not.toHaveProperty('titleQuery');
  expect(container.textContent).toContain('Page 3 Item');
});

it('cancels pending debounce timers and aborts in-flight search requests on rapid typing, clear, and unmount', async () => {
  vi.useFakeTimers();
  const searchable = makeProvider(true);
  const resolvers: Array<
    (value: { sessions: ManagedAgentSessionSummary[] }) => void
  > = [];
  const pendingSearch = () =>
    new Promise<{ sessions: ManagedAgentSessionSummary[] }>((resolve) => {
      resolvers.push(resolve);
    });

  listSessions
    .mockResolvedValueOnce({
      sessions: [summary('u-1', { title: 'Cached First' })],
    })
    .mockImplementationOnce(pendingSearch)
    .mockImplementationOnce(pendingSearch)
    .mockImplementationOnce(pendingSearch);

  const renderQuery = (searchQuery: string) =>
    render({ customProvider: searchable, searchQuery, workspaceFilter: 'all' });

  await renderQuery('');

  // Rapid typing collapses into a single debounced call.
  await renderQuery('o');
  await advance(100);
  await renderQuery('or');
  await advance(100);
  await renderQuery('orb');
  await advance(300);

  expect(listSessions).toHaveBeenCalledTimes(2);
  expect(listSessions.mock.calls[1]?.[0]).toEqual(
    expect.objectContaining({ titleQuery: 'orb' }),
  );
  const firstSearchSignal = listSessions.mock.calls[1]?.[0].signal;
  expect(firstSearchSignal?.aborted).toBe(false);

  // Changing the query while the first search is still in-flight aborts it
  // immediately without waiting for the next 300ms debounce.
  await renderQuery('orbit');
  expect(firstSearchSignal?.aborted).toBe(true);

  // A late resolution from the aborted request must be ignored.
  await act(async () =>
    resolvers[0]!({
      sessions: [summary('stale-orb', { title: 'Orbit Stale Result' })],
    }),
  );
  expect(container.textContent).not.toContain('Orbit Stale Result');

  await advance(300);
  expect(listSessions).toHaveBeenCalledTimes(3);
  const secondSearchSignal = listSessions.mock.calls[2]?.[0].signal;
  expect(secondSearchSignal?.aborted).toBe(false);

  // Clearing the query aborts the in-flight search immediately and restores
  // the cached unfiltered list without firing a new request.
  await renderQuery('');
  expect(secondSearchSignal?.aborted).toBe(true);
  await act(async () =>
    resolvers[1]!({
      sessions: [summary('cleared-orbit', { title: 'Orbit Cleared Result' })],
    }),
  );
  expect(container.textContent).toContain('Cached First');
  expect(container.textContent).not.toContain('Orbit Cleared Result');

  // Unmounting aborts an in-flight search request and ignores late results.
  await renderQuery('final');
  await advance(300);
  expect(listSessions).toHaveBeenCalledTimes(4);
  const thirdSearchSignal = listSessions.mock.calls[3]?.[0].signal;
  expect(thirdSearchSignal?.aborted).toBe(false);

  await act(async () => root.render(null));
  expect(thirdSearchSignal?.aborted).toBe(true);
  await act(async () =>
    resolvers[2]!({
      sessions: [summary('late-final', { title: 'Final Late Result' })],
    }),
  );
  expect(container.textContent).toBe('');
});

it('retries failed search page 1, search page 2, and unfiltered requests appropriately', async () => {
  vi.useFakeTimers();
  const searchable = makeProvider(true);
  listSessions
    .mockRejectedValueOnce(new Error('Unfiltered offline'))
    .mockRejectedValueOnce(new Error('Search offline'))
    .mockResolvedValueOnce({
      sessions: [summary('s-1', { title: 'Needle Page 1' })],
      nextCursor: 'needle-p2',
    })
    .mockRejectedValueOnce(new Error('Page 2 timeout'))
    .mockResolvedValueOnce({
      sessions: [summary('s-2', { title: 'Needle Page 2' })],
      nextCursor: undefined,
    })
    .mockResolvedValueOnce({
      sessions: [summary('u-1', { title: 'Recovered Unfiltered' })],
      nextCursor: undefined,
    });

  const renderQuery = (searchQuery: string) =>
    render({ customProvider: searchable, searchQuery, workspaceFilter: 'all' });

  await renderQuery('');
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    'Unfiltered offline',
  );

  // Switching to search hides the unfiltered error and runs debounced search.
  await renderQuery('Needle');
  expect(container.querySelector('[role="alert"]')).toBeNull();

  await advance(300);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    'Search offline',
  );
  expect(onStatusChange).toHaveBeenLastCalledWith(
    expect.objectContaining({ error: true, loading: false }),
  );

  // Retry during search fires immediately (no 300ms wait) with titleQuery.
  await clickRetry();
  expect(listSessions).toHaveBeenLastCalledWith(
    expect.objectContaining({ titleQuery: 'Needle', cursor: undefined }),
  );
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.textContent).toContain('Needle Page 1');

  // Search page 2 fails; page 1 stays visible and Retry reuses needle-p2.
  await act(async () => loadMoreButton()!.click());
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    'Page 2 timeout',
  );
  expect(container.textContent).toContain('Needle Page 1');

  await clickRetry();
  expect(listSessions).toHaveBeenLastCalledWith(
    expect.objectContaining({ titleQuery: 'Needle', cursor: 'needle-p2' }),
  );
  expect(container.textContent).toContain('Needle Page 1');
  expect(container.textContent).toContain('Needle Page 2');

  // Clearing search reveals the earlier unfiltered error and Retry recovers it.
  await renderQuery('');
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    'Unfiltered offline',
  );

  await clickRetry();
  expect(listSessions.mock.calls.at(-1)?.[0]).not.toHaveProperty('titleQuery');
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.textContent).toContain('Recovered Unfiltered');
});

it('falls back to pure client-side filtering when provider.titleSearch is false or omitted', async () => {
  vi.useFakeTimers();
  for (const titleSearch of [false, undefined] as const) {
    listSessions.mockReset();
    const nonSearchable = makeProvider(titleSearch);
    listSessions
      .mockResolvedValueOnce({
        sessions: [summary('a', { title: 'Alpha Archived' })],
        nextCursor: 'page-2',
      })
      .mockResolvedValueOnce({
        sessions: [summary('b', { title: 'Beta Archived' })],
        nextCursor: undefined,
      });

    const renderQuery = (searchQuery: string) =>
      render({
        customProvider: nonSearchable,
        searchQuery,
        workspaceFilter: 'all',
      });

    await renderQuery('');
    expect(listSessions).toHaveBeenCalledTimes(1);

    await renderQuery('Beta');
    await advance(1_000);
    // No server titleQuery call is ever issued when titleSearch is falsy.
    expect(listSessions).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain('Alpha Archived');

    // Load more still paginates the unfiltered cursor.
    await act(async () => loadMoreButton()!.click());
    expect(listSessions).toHaveBeenCalledTimes(2);
    expect(listSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: 'page-2' }),
    );
    expect(listSessions.mock.calls[1]?.[0]).not.toHaveProperty('titleQuery');
    expect(container.textContent).toContain('Beta Archived');
  }
});

it('handles React StrictMode mount and debounced server search cleanly', async () => {
  vi.useFakeTimers();
  const searchable = makeProvider(true);
  listSessions.mockImplementation(async ({ titleQuery }) => ({
    sessions: titleQuery
      ? [summary('strict-hit', { title: `Strict ${titleQuery}` })]
      : [summary('strict-base', { title: 'Strict Base' })],
  }));

  await render({
    customProvider: searchable,
    searchQuery: '',
    workspaceFilter: 'all',
    strict: true,
  });
  expect(container.textContent).toContain('Strict Base');

  await render({
    customProvider: searchable,
    searchQuery: 'Match',
    workspaceFilter: 'all',
    strict: true,
  });
  await advance(300);
  expect(container.textContent).toContain('Strict Match');
  expect(
    [...container.querySelectorAll('button')].filter(
      (button) => button.textContent === 'Strict Match',
    ),
  ).toHaveLength(1);
});

it('retains cached workspace-label matches alongside non-empty server titleQuery hits', async () => {
  vi.useFakeTimers();
  const searchable = makeProvider(true);
  listSessions.mockImplementation(async ({ titleQuery }) => ({
    sessions: titleQuery
      ? [
          summary('srv-title', {
            title: 'Payments Audit',
            workspaceId: 'ws-other',
          }),
        ]
      : [
          summary('ws-match', {
            title: 'Retry triage',
            workspaceId: 'ws-pay',
          }),
        ],
  }));

  const workspaceNames = new Map([
    ['ws-pay', 'Payments API'],
    ['ws-other', 'Core'],
  ]);
  await render({
    customProvider: searchable,
    searchQuery: '',
    workspaceFilter: 'all',
    workspaceNames,
  });
  expect(container.textContent).toContain('Retry triage');

  await render({
    customProvider: searchable,
    searchQuery: 'Payments',
    workspaceFilter: 'all',
    workspaceNames,
  });
  await advance(300);

  expect(container.textContent).toContain('Payments Audit');
  expect(container.textContent).toContain('Retry triage');
});

it('uses searchSessions for archived content hits, highlights exact and fallback snippets, handles truncation, and retries', async () => {
  vi.useFakeTimers();
  const searchSessions =
    vi.fn<NonNullable<ManagedAgentProvider['searchSessions']>>();
  const contentProvider = {
    listSessions,
    titleSearch: true,
    searchSessions,
  } as unknown as ManagedAgentProvider;
  const renderSearch = (searchQuery: string) =>
    render({
      customProvider: contentProvider,
      searchQuery,
      workspaceFilter: 'all',
    });

  listSessions.mockResolvedValue({
    sessions: [
      summary('u-1', { title: 'Unfiltered Archive', workspaceId: 'ws-alpha' }),
    ],
    nextCursor: 'unfiltered-p2',
  });
  const snippet = '…first cirrus-veil-7 then second cirrus-veil-7 recovery…';
  const secondStart = snippet.lastIndexOf('cirrus-veil-7');
  const secondEnd = secondStart + 'cirrus-veil-7'.length;
  const fallbackSnippet = '🚀🚀🚀🚀🚀abcdefghijkCIRRUS-VEIL-7 note';
  const fallbackStart = fallbackSnippet.indexOf('CIRRUS-VEIL-7');
  searchSessions
    .mockResolvedValueOnce({
      hits: [
        {
          session: summary('arch-body', { title: 'Weekly Notes' }),
          match: {
            field: 'content',
            snippet,
            matchStart: secondStart,
            matchEnd: secondEnd,
          },
        },
        {
          session: summary('arch-fallback', { title: 'Runbook Draft' }),
          match: {
            field: 'content',
            snippet: fallbackSnippet,
            matchStart: 999,
            matchEnd: 1020,
          },
        },
        {
          session: summary('arch-title', { title: 'cirrus-veil-7 title only' }),
          match: { field: 'title' },
        },
        {
          session: summary('arch-former', { title: 'Former Match' }),
          match: {
            field: 'title_history',
            snippet: 'old cirrus-veil-7 former title',
          },
        },
      ],
      truncated: true,
    })
    .mockRejectedValueOnce(new Error('Search index offline'))
    .mockResolvedValueOnce({
      hits: [
        {
          session: summary('arch-retry', { title: 'Recovered' }),
          match: { field: 'content', snippet: 'retry-needle hit' },
        },
      ],
      truncated: false,
    });
  await renderSearch('');
  expect(loadMoreButton()).toBeTruthy();

  await renderSearch('cirrus-veil-7');
  await advance(299);
  expect(searchSessions).not.toHaveBeenCalled();
  await advance(1);

  expect(listSessions).toHaveBeenCalledTimes(1);
  expect(searchSessions).toHaveBeenCalledWith(
    expect.objectContaining({
      clientId: 'client-archive',
      query: 'cirrus-veil-7',
      archiveState: 'archived',
      limit: 50,
    }),
  );
  expect(searchSessions.mock.calls[0]?.[0]).not.toHaveProperty('workspaceId');
  expect(
    container.querySelector('[data-managed-search-truncated]')?.textContent,
  ).toBe('Showing top matches. Refine your search to see more.');
  expect(loadMoreButton()).toBeNull();
  const snippets = [
    ...container.querySelectorAll('[data-managed-search-snippet]'),
  ];
  expect(snippets).toHaveLength(3);
  expect(snippets[0]?.textContent).toBe(
    `…${snippet.slice(secondStart - 12, secondStart)}cirrus-veil-7${snippet.slice(secondEnd)}`,
  );
  expect(snippets[0]?.querySelector('mark')?.textContent).toBe('cirrus-veil-7');
  const surrogateSafeStart = fallbackStart - 13;
  expect(snippets[1]?.textContent).toBe(
    `…${fallbackSnippet.slice(surrogateSafeStart, fallbackStart)}CIRRUS-VEIL-7${fallbackSnippet.slice(fallbackStart + 13)}`,
  );
  expect(snippets[1]?.querySelector('mark')?.textContent).toBe('CIRRUS-VEIL-7');
  expect(snippets[2]?.textContent).toContain('old cirrus-veil-7 former title');
  expect(snippets[2]?.textContent).toContain('title:');
  expect(snippets[2]?.querySelector('mark')?.textContent).toBe('cirrus-veil-7');
  expect(onStatusChange).toHaveBeenLastCalledWith(
    expect.objectContaining({
      count: 5,
      matchedCount: 4,
      loading: false,
      error: false,
    }),
  );

  await renderSearch('retry-needle');
  await advance(300);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    'Search index offline',
  );
  expect(container.querySelector('[data-managed-search-truncated]')).toBeNull();
  await clickRetry();
  expect(searchSessions).toHaveBeenCalledTimes(3);
  expect(
    container.querySelector('[data-managed-search-snippet] mark')?.textContent,
  ).toBe('retry-needle');

  await renderSearch('');
  expect(container.querySelector('[data-managed-search-snippet]')).toBeNull();
  expect(loadMoreButton()).toBeTruthy();
});
