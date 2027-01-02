// @vitest-environment jsdom

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { ThemeProvider, WebShellThemeId } from '../../themeContext';
import type { ManagedAgentSessionSummary } from './managed-agent-provider';
import {
  computeManagedStandaloneSearchItems,
  ManagedStandaloneSearchResults,
} from './ManagedStandaloneSearchResults';
import {
  MANAGED_STANDALONE_SEARCH_DEBOUNCE_MS,
  planManagedSessionListFetch,
  replaceManagedSessionCatalog,
  syncManagedSessionSummary,
} from './managed-sidebar-bridge';
import { ManagedStandaloneSidebar } from './ManagedStandaloneSidebar';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function makeSession(
  sessionId: string,
  overrides: Partial<ManagedAgentSessionSummary> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId,
    title: `Session ${sessionId}`,
    createdAt: 1700000000000,
    admittedAt: 1700000000000,
    updatedAt: 1700000000000,
    phase: 'completed',
    runtimeReady: true,
    runtimeState: 'ready',
    lifecycleStatus: 'active',
    capabilities: { canSend: true, canCancel: false },
    ...overrides,
  };
}

describe('computeManagedStandaloneSearchItems', () => {
  const wsMap = new Map([
    ['ws-1', 'Frontend App'],
    ['ws-2', 'Payments API'],
  ]);

  it('shows recent sessions from unfilteredSessions when query is empty', () => {
    const a = makeSession('a', {
      title: 'Recent Alpha',
      workspace: { workspaceId: 'ws-1', cwdRelative: '.' },
    });
    const staleFiltered = makeSession('stale-hit', {
      title: 'Stale search hit',
      workspace: { workspaceId: 'ws-2', cwdRelative: '.' },
    });
    const archived = makeSession('arc', {
      title: 'Archived Alpha',
      lifecycleStatus: 'archived',
    });
    const items = computeManagedStandaloneSearchItems({
      query: '   ',
      sessions: [staleFiltered],
      unfilteredSessions: [a, archived],
      settledQuery: 'old-query',
      workspaceLabelMap: wsMap,
      archiveState: 'unarchived',
    });
    expect(items.map((i) => i.session.sessionId)).toEqual(['a']);
    expect(items[0]?.workspaceLabel).toBe('Frontend App');
  });

  it('matches node name and remote path via workspaceSearchLabels without changing displayed workspaceLabel', () => {
    const remote = makeSession('remote', {
      title: 'Build fix',
      workspace: { workspaceId: 'ws-1', cwdRelative: '.' },
    });
    const local = makeSession('local', {
      title: 'Local build',
      workspace: { workspaceId: 'ws-2', cwdRelative: '.' },
    });
    const labels = new Map([
      ['ws-1', 'Frontend App · MacBook Pro · /Users/wenshao/git/frontend'],
      ['ws-2', 'Payments API'],
    ]);
    for (const query of ['macbook', '/Users/wenshao/git']) {
      const items = computeManagedStandaloneSearchItems({
        query,
        sessions: [],
        unfilteredSessions: [remote, local],
        settledQuery: query,
        workspaceLabelMap: wsMap,
        workspaceSearchLabels: labels,
        archiveState: 'unarchived',
      });
      expect(items.map((i) => i.session.sessionId)).toEqual(['remote']);
      expect(items[0]?.workspaceLabel).toBe('Frontend App');
    }
  });

  it('trusts settled server hits even when title does not literally contain the query', () => {
    const serverMatch = makeSession('srv-body', {
      title: 'Weekly triage',
      workspace: { workspaceId: 'ws-1', cwdRelative: '.' },
    });
    const items = computeManagedStandaloneSearchItems({
      query: 'eviction',
      sessions: [serverMatch],
      unfilteredSessions: [],
      settledQuery: 'eviction',
      workspaceLabelMap: wsMap,
      archiveState: 'unarchived',
    });
    expect(items.map((i) => i.session.sessionId)).toEqual(['srv-body']);
  });

  it('merges settled server hits with client-side workspace and sessionId matches without leaking non-matching selected rows', () => {
    const selected = makeSession('cur', {
      title: 'Selected detail',
      workspace: { workspaceId: 'ws-1', cwdRelative: '.' },
    });
    const billing = makeSession('pay-99', {
      title: 'Fix retry',
      workspace: { workspaceId: 'ws-2', cwdRelative: '.' },
    });
    const serverOnly = makeSession('srv-1', {
      title: 'Payments reconciliation',
    });

    const matched = computeManagedStandaloneSearchItems({
      query: 'Payments',
      sessions: [serverOnly],
      unfilteredSessions: [selected, billing],
      settledQuery: 'Payments',
      workspaceLabelMap: wsMap,
      archiveState: 'unarchived',
    });
    expect(matched.map((i) => i.session.sessionId)).toEqual([
      'srv-1',
      'pay-99',
    ]);

    const unmatched = computeManagedStandaloneSearchItems({
      query: 'Unrelated',
      sessions: [],
      unfilteredSessions: [selected, billing],
      settledQuery: 'Unrelated',
      workspaceLabelMap: wsMap,
      archiveState: 'unarchived',
    });
    expect(unmatched).toEqual([]);
  });

  it('keeps matching previous server hits visible while a refined query is debouncing', () => {
    const remote1 = makeSession('r1', { title: 'Release notes v1' });
    const remote2 = makeSession('r2', { title: 'Release notes v2' });
    const items = computeManagedStandaloneSearchItems({
      query: 'Release notes v2',
      sessions: [remote1, remote2],
      unfilteredSessions: [],
      settledQuery: 'Release',
      workspaceLabelMap: wsMap,
    });
    expect(items.map((i) => i.session.sessionId)).toEqual(['r2']);
  });
});

describe('replaceManagedSessionCatalog & syncManagedSessionSummary', () => {
  it('replaces page entries while preserving fresher updatedAt only for sessions in the new page', () => {
    const freshA = makeSession('a', { title: 'Fresh A', updatedAt: 200 });
    const staleB = makeSession('b', { title: 'Old B', updatedAt: 100 });
    const pageA = makeSession('a', { title: 'Server A', updatedAt: 150 });
    const pageC = makeSession('c', { title: 'Server C', updatedAt: 180 });
    const next = replaceManagedSessionCatalog([freshA, staleB], [pageA, pageC]);
    expect(next.map((s) => [s.sessionId, s.title])).toEqual([
      ['a', 'Fresh A'],
      ['c', 'Server C'],
    ]);
  });

  it('takes attention from the latest page, not the freshest detail', () => {
    const detail = makeSession('a', { updatedAt: 200 });
    const both = { ...detail, pendingApproval: true, pendingQuestion: true };
    const rows = syncManagedSessionSummary([both], detail, false);
    expect(rows).toEqual([both]);
    expect(syncManagedSessionSummary(rows, detail, false)).toBe(rows);
    const cleared = replaceManagedSessionCatalog(rows, [
      { ...detail, updatedAt: 100, pendingApproval: false },
    ]);
    expect(cleared[0]?.updatedAt).toBe(200);
    expect(cleared[0]?.pendingApproval).toBe(false);
    expect(cleared[0]?.pendingQuestion).toBeUndefined();
    expect(replaceManagedSessionCatalog(rows, [detail])).toEqual([detail]);
    const moved = {
      ...detail,
      workspace: { workspaceId: 'other', cwdRelative: '.' },
    };
    expect(replaceManagedSessionCatalog(rows, [moved])).toEqual([moved]);
    expect(syncManagedSessionSummary(rows, moved, false)).toEqual([moved]);
  });

  it('keeps a fresher row when the detail read is older', () => {
    const row = makeSession('a', {
      updatedAt: 200,
      queuedMessageCount: 2,
      childSessionCount: 3,
    });
    const olderDetail = makeSession('a', {
      updatedAt: 100,
      pendingApproval: true,
    });
    const kept = syncManagedSessionSummary([row], olderDetail, false);
    expect(kept[0]?.queuedMessageCount).toBe(2);
    expect(kept[0]?.childSessionCount).toBe(3);
    // Attention still comes from the row that the list owns.
    expect(kept[0]?.pendingApproval).toBe(row.pendingApproval);
    const newerDetail = makeSession('a', {
      updatedAt: 300,
      queuedMessageCount: 5,
    });
    const updated = syncManagedSessionSummary([row], newerDetail, false);
    expect(updated[0]?.queuedMessageCount).toBe(5);
    expect(updated[0]?.childSessionCount).toBeUndefined();
  });

  it('updates existing summaries and gates appending on allowAppend', () => {
    const a = makeSession('a', { title: 'Old' });
    const updatedA = makeSession('a', { title: 'Updated' });
    const b = makeSession('b', { title: 'Added' });
    expect(syncManagedSessionSummary([a], updatedA, false)).toEqual([updatedA]);
    expect(syncManagedSessionSummary([a], b, false)).toEqual([a]);
    expect(syncManagedSessionSummary([a], b, true)).toEqual([a, b]);
  });

  it('plans 300ms debounce only for non-empty gateway title queries and resets immediately on catalog/revision/clear', () => {
    const provider = {};
    const base = {
      provider,
      clientId: 'c1',
      archiveState: 'unarchived' as const,
      listRevision: 0,
    };
    expect(
      planManagedSessionListFetch(undefined, base, {
        gateway: true,
        titleQuery: 'abc',
      }),
    ).toEqual({
      catalogChanged: false,
      preserveSessions: true,
      delayMs: 0,
    });
    expect(
      planManagedSessionListFetch(base, base, {
        gateway: true,
        titleQuery: 'abc',
      }),
    ).toEqual({
      catalogChanged: false,
      preserveSessions: true,
      delayMs: MANAGED_STANDALONE_SEARCH_DEBOUNCE_MS,
    });
    expect(
      planManagedSessionListFetch(base, base, {
        gateway: true,
        titleQuery: '',
      }),
    ).toEqual({
      catalogChanged: false,
      preserveSessions: true,
      delayMs: 0,
    });
    expect(
      planManagedSessionListFetch(
        base,
        { ...base, listRevision: 1 },
        { gateway: true, titleQuery: 'abc' },
      ),
    ).toEqual({
      catalogChanged: false,
      preserveSessions: true,
      delayMs: 0,
    });
    expect(
      planManagedSessionListFetch(
        base,
        { ...base, archiveState: 'archived' },
        { gateway: true, titleQuery: 'abc' },
      ),
    ).toEqual({
      catalogChanged: true,
      preserveSessions: false,
      delayMs: 0,
    });
    expect(
      planManagedSessionListFetch(base, base, {
        gateway: false,
        titleQuery: 'abc',
      }),
    ).toEqual({
      catalogChanged: false,
      preserveSessions: false,
      delayMs: 0,
    });
  });
});

describe('ManagedStandaloneSearchResults & ManagedStandaloneSidebar keyboard UX', () => {
  let container: HTMLDivElement;
  let portal: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    portal.remove();
  });

  it('highlights titles, workspaces, regex chars, Unicode case-folding, and matched sessionIds plus running indicator', async () => {
    const now = Date.now();
    const running = makeSession('sess-unicode', {
      title: 'İstanbul (legacy) build',
      phase: 'agent_running',
      workspace: { workspaceId: 'ws-1', cwdRelative: '.' },
      updatedAt: now - 2 * 60_000,
    });
    const wsMap = new Map([['ws-1', 'Core (legacy) repo']]);
    const items = computeManagedStandaloneSearchItems({
      query: '(legacy)',
      sessions: [running],
      unfilteredSessions: [running],
      settledQuery: '(legacy)',
      workspaceLabelMap: wsMap,
    });
    const onSelect = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedStandaloneSearchResults
            listId="test-list"
            query="(legacy)"
            items={items}
            activeIndex={0}
            keyboardMode={false}
            loading={false}
            onActiveIndexChange={vi.fn()}
            onSelectItem={onSelect}
          />
        </I18nProvider>,
      );
    });
    const marks = Array.from(container.querySelectorAll('mark')).map(
      (el) => el.textContent,
    );
    expect(marks).toEqual(['(legacy)', '(legacy)']);
    expect(container.textContent).not.toContain('sess-unicode');
    expect(
      container.querySelector('[data-web-shell-session-running]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('2 min ago');

    // Matching by sessionId displays the highlighted sessionId sub-line.
    const idItems = computeManagedStandaloneSearchItems({
      query: 'unicode',
      sessions: [],
      unfilteredSessions: [running],
      settledQuery: 'unicode',
      workspaceLabelMap: wsMap,
    });
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedStandaloneSearchResults
            listId="test-list"
            query="unicode"
            items={idItems}
            activeIndex={0}
            keyboardMode={true}
            loading={false}
            onActiveIndexChange={vi.fn()}
            onSelectItem={onSelect}
          />
        </I18nProvider>,
      );
    });
    expect(container.querySelector('mark')?.textContent).toBe('unicode');
    const row = container.querySelector('[role="option"]')!;
    expect(row.classList.contains('hover:bg-accent/60')).toBe(false);
    await act(async () => {
      row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it('renders loading, empty, archived empty, and error+retry states accurately', async () => {
    const onRetry = vi.fn();
    const renderState = async (
      props: Partial<Parameters<typeof ManagedStandaloneSearchResults>[0]>,
    ) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ManagedStandaloneSearchResults
              listId="state-list"
              query=""
              items={[]}
              activeIndex={-1}
              keyboardMode={false}
              loading={false}
              onActiveIndexChange={vi.fn()}
              onSelectItem={vi.fn()}
              onRetry={onRetry}
              {...props}
            />
          </I18nProvider>,
        );
      });
    };

    await renderState({ query: 'abc', loading: true });
    expect(container.textContent).toContain('Searching sessions…');
    expect(container.textContent).not.toContain('No sessions found');

    await renderState({ query: 'abc', loading: false });
    expect(container.textContent).toContain('No sessions found');

    await renderState({ query: '', archiveState: 'archived', loading: false });
    expect(container.textContent).toContain('No archived sessions.');
    expect(container.textContent).toContain('Archived');

    await renderState({
      query: 'abc',
      loading: false,
      error: {
        httpError: {
          status: 502,
          code: 'bad_gateway',
          requestId: 'req-9',
          traceId: 'trace-7',
        },
      },
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Some sessions could not be searched.',
    );
    expect(container.textContent).toContain('Trace ID: trace-7');
    expect(container.textContent).not.toContain('No sessions found');
    const retry = container.querySelector('button')!;
    await act(async () => retry.click());
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('wires Home/End on listbox, ArrowDown/ArrowUp/Enter, and IME guards in ManagedStandaloneSidebar', async () => {
    const onSelectSession = vi.fn();
    const sessions = [
      makeSession('s1', { title: 'First task' }),
      makeSession('s2', { title: 'Second task' }),
      makeSession('s3', { title: 'Third task' }),
    ];

    function Host() {
      const [query, setQuery] = useState<string | undefined>('');
      return (
        <ThemeProvider value={WebShellThemeId.Dark}>
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portal}>
              <ManagedStandaloneSidebar
                navigation={<nav>Sidebar nav</nav>}
                busy={false}
                onNew={vi.fn()}
                onRefresh={vi.fn()}
                query={query}
                onSearch={setQuery}
                loading={false}
                open={false}
                onOpenChange={vi.fn()}
                searchSessions={sessions}
                unfilteredSessions={sessions}
                settledSearchQuery={(query ?? '').trim()}
                onSelectSession={onSelectSession}
              >
                <div>Main</div>
              </ManagedStandaloneSidebar>
            </WebShellPortalRootContext.Provider>
          </I18nProvider>
        </ThemeProvider>
      );
    }

    await act(async () => root.render(<Host />));
    const dialog = portal.querySelector('[data-web-shell-dialog]')!;
    const input = dialog.querySelector('input')!;
    const listbox = dialog.querySelector<HTMLElement>('[role="listbox"]')!;
    // Dialog renders listbox instead of dumping raw sidebar <nav>.
    expect(dialog.querySelector('nav')).toBeNull();
    expect(container.querySelector('aside nav')?.textContent).toBe(
      'Sidebar nav',
    );

    // Home/End on text input does not hijack caret navigation.
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'End',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const rows = () =>
      Array.from(dialog.querySelectorAll<HTMLElement>('[role="option"]'));
    expect(rows()[0]!.getAttribute('aria-selected')).toBe('true');

    // Home/End when listbox holds focus jumps to last / first option.
    await act(async () => {
      listbox.focus();
      listbox.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'End',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(rows()[2]!.getAttribute('aria-selected')).toBe('true');
    await act(async () => {
      listbox.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Home',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(rows()[0]!.getAttribute('aria-selected')).toBe('true');

    // IME composing Enter does not select or close.
    await act(async () => {
      input.focus();
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onSelectSession).not.toHaveBeenCalled();
    expect(portal.querySelector('[data-web-shell-dialog]')).not.toBeNull();

    // ArrowDown, ArrowDown, ArrowUp + Enter selects second session and closes dialog.
    const pressKey = (key: string, init: KeyboardEventInit = {}) =>
      act(async () => {
        input.dispatchEvent(
          new KeyboardEvent('keydown', {
            key,
            bubbles: true,
            cancelable: true,
            ...init,
          }),
        );
      });
    await pressKey('ArrowDown');
    await pressKey('ArrowDown');
    expect(rows()[2]!.getAttribute('aria-selected')).toBe('true');
    await pressKey('ArrowUp');
    expect(rows()[1]!.getAttribute('aria-selected')).toBe('true');
    await pressKey('Enter');
    expect(onSelectSession).toHaveBeenCalledExactlyOnceWith('s2', undefined);
    expect(portal.querySelector('[data-web-shell-dialog]')).toBeNull();
  });
});
