// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { SessionSearchDialog } from '../sidebar/SessionSearchDialog';
import {
  readWorkspaceFilter,
  writeWorkspaceFilter,
} from '../sidebar/SessionSortMenu';
import { ManagedArchivedSessions } from './ManagedArchivedSessions';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import {
  appendManagedArchivedWorkspaceOptions,
  buildManagedWorkspaceLabelMap,
  fetchManagedSessionCatalogOrSearch,
  filterManagedArchivedSessions,
  filterManagedNavigationSessionsForQuery,
  matchesManagedSearchQuery,
  shouldHideManagedWorkspaces,
  shouldResetArchivedWorkspaceFilter,
  toManagedWorkspaceFilterValue,
  useManagedSidebarBridge,
  type ManagedSidebarSearchCandidate,
  type ManagedSidebarSnapshot,
} from './managed-sidebar-bridge';
import { useManagedSessionRename } from './use-managed-session-rename';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedAgentWorkspace,
  ManagedSessionSearchMatch,
} from './managed-agent-provider';

function makeSession(
  id: string,
  title: string,
  workspaceId: string,
  lifecycleStatus: 'active' | 'archived' = 'active',
): ManagedAgentSessionSummary {
  return {
    sessionId: id,
    title,
    phase: 'idle',
    lifecycleStatus,
    updatedAt: 1_000,
    workspace: { workspaceId },
    capabilities: { canSend: true, canCancel: false, canRename: true },
  };
}

describe('V1 managed sidebar parity (search, archive, workspace filter, rename)', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    window.localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('matches Managed sessions by workspace name and supports managed workspace filter persistence', () => {
    const workspaces: ManagedAgentWorkspace[] = [
      { workspaceId: 'ws-beta', displayName: 'Beta Workspace' },
      { workspaceId: 'ws-alpha', displayName: 'Alpha Workspace' },
    ];
    const labels = buildManagedWorkspaceLabelMap(workspaces);
    const sessions = [
      makeSession('m-1', 'Orbit Sync', 'ws-beta'),
      makeSession('m-2', 'Other Task', 'ws-alpha'),
    ];
    const matches = filterManagedNavigationSessionsForQuery(
      sessions,
      'Beta Workspace',
      labels,
    );
    expect(matches.map((s) => s.sessionId)).toEqual(['m-1']);

    const filter = toManagedWorkspaceFilterValue('ws-beta');
    writeWorkspaceFilter('test-host', filter as `managed:${string}`);
    expect(readWorkspaceFilter('test-host')).toBe('managed:ws-beta');
    expect(shouldHideManagedWorkspaces('all')).toBe(false);
    expect(shouldHideManagedWorkspaces('managed:ws-beta')).toBe(false);
    expect(shouldHideManagedWorkspaces('workspace:/tmp/local')).toBe(true);
    expect(shouldHideManagedWorkspaces('standalone')).toBe(true);
    expect(shouldResetArchivedWorkspaceFilter('cloud', 'managed:ws-beta')).toBe(
      false,
    );
    expect(
      shouldResetArchivedWorkspaceFilter('cloud', 'workspace:/tmp/local'),
    ).toBe(true);
    expect(shouldResetArchivedWorkspaceFilter('local', 'managed:ws-beta')).toBe(
      true,
    );
    expect(shouldResetArchivedWorkspaceFilter('all', 'managed:ws-beta')).toBe(
      false,
    );
    expect(
      shouldResetArchivedWorkspaceFilter('channels', '__standalone__'),
    ).toBe(true);
  });

  it('renders Managed candidates as first-class listbox options in SessionSearchDialog with keyboard selection and no conflicting empty state', async () => {
    const onSelectManaged = vi.fn();
    const onClose = vi.fn();
    const managedCandidates: ManagedSidebarSearchCandidate[] = [
      {
        sessionId: 'm-cloud-1',
        title: 'CloudOnly Orbit Sync',
        workspaceId: 'ws-beta',
        workspaceLabel: 'Beta Workspace',
        onSelect: onSelectManaged,
      },
    ];

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SessionSearchDialog
            workspaces={[]}
            initialSessions={[]}
            onClose={onClose}
            onSelect={vi.fn()}
            restoreFocus={null}
            managedCandidates={managedCandidates}
            onQueryChange={vi.fn()}
          />
        </I18nProvider>,
      );
      await Promise.resolve();
    });

    const input = document.body.querySelector<HTMLInputElement>(
      '[role="dialog"] input',
    );
    expect(input).toBeTruthy();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(input, 'Beta Workspace');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });

    const options = [...document.body.querySelectorAll('[role="option"]')];
    expect(options.length).toBe(1);
    expect(options[0]?.textContent).toContain('CloudOnly Orbit Sync');
    expect(document.body.textContent).not.toContain('No sessions found');
    expect(input?.getAttribute('aria-activedescendant')).toBe(options[0]?.id);

    await act(async () => {
      input!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      await Promise.resolve();
    });

    expect(onSelectManaged).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('filters ManagedArchivedSessions by searchQuery and workspaceFilter without leaks', async () => {
    const archivedSessions = [
      makeSession('arch-a', 'Archived Alpha Task', 'ws-alpha', 'archived'),
      makeSession('arch-b', 'Archived Beta Task', 'ws-beta', 'archived'),
    ];
    const provider = {
      listSessions: vi.fn().mockResolvedValue({
        sessions: archivedSessions,
        nextCursor: undefined,
      }),
    } as unknown as ManagedAgentProvider;
    const workspaceNames = new Map([
      ['ws-alpha', 'Alpha Workspace'],
      ['ws-beta', 'Beta Workspace'],
    ]);
    const onStatusChange = vi.fn();

    const renderArchived = async (
      searchQuery: string,
      workspaceFilter: string,
    ) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ManagedArchivedSessions
              provider={provider}
              clientId="c1"
              active={false}
              searchQuery={searchQuery}
              workspaceFilter={workspaceFilter}
              workspaceNames={workspaceNames}
              onSelectSession={vi.fn()}
              renderSessionActions={() => null}
              onSessionsChange={vi.fn()}
              onStatusChange={onStatusChange}
            />
          </I18nProvider>,
        );
        for (let i = 0; i < 15; i++) await Promise.resolve();
      });
    };

    // Unmatched search hides all cloud archived rows.
    await renderArchived('nonexistent-xyz', 'all');
    expect(container.textContent).not.toContain('Archived Alpha Task');
    expect(container.textContent).not.toContain('Archived Beta Task');
    expect(onStatusChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ count: 2, matchedCount: 0 }),
    );

    // Local workspace filter excludes cloud archived rows.
    await renderArchived('', '/tmp/local-daemon-workspace');
    expect(container.textContent).not.toContain('Archived Beta Task');
    expect(onStatusChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ matchedCount: 0 }),
    );

    // Managed workspace filter keeps only that managed workspace.
    await renderArchived('', 'managed:ws-beta');
    expect(container.textContent).toContain('Archived Beta Task');
    expect(container.textContent).not.toContain('Archived Alpha Task');

    const combined = appendManagedArchivedWorkspaceOptions(
      [{ value: '/tmp/local', label: 'Local', count: 1 }],
      onStatusChange.mock.calls.at(-1)?.[0]?.workspaces,
      'managed:ws-beta',
    );
    expect(combined.map((item) => item.value)).toEqual([
      '/tmp/local',
      'managed:ws-alpha',
      'managed:ws-beta',
    ]);
  });

  it('keeps load-more reachable when a filter empties the first archived page and reveals matches from older pages', async () => {
    const listSessions = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [
          makeSession('arch-1', 'Unrelated First Page', 'ws-alpha', 'archived'),
        ],
        nextCursor: 'archived-cursor-2',
      })
      .mockResolvedValueOnce({
        sessions: [
          makeSession('arch-2', 'Filtered Match Older', 'ws-alpha', 'archived'),
        ],
        nextCursor: undefined,
      });
    const provider = { listSessions } as unknown as ManagedAgentProvider;

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedArchivedSessions
            provider={provider}
            clientId="c1"
            active={false}
            searchQuery="Filtered Match"
            workspaceFilter="all"
            onSelectSession={vi.fn()}
            renderSessionActions={() => null}
            onSessionsChange={vi.fn()}
          />
        </I18nProvider>,
      );
      for (let i = 0; i < 15; i++) await Promise.resolve();
    });

    expect(container.textContent).not.toContain('Unrelated First Page');
    const loadMore = container.querySelector<HTMLButtonElement>(
      '[data-managed-archived-sessions] button[aria-label]',
    );
    expect(loadMore).toBeTruthy();
    await act(async () => {
      loadMore!.click();
      for (let i = 0; i < 15; i++) await Promise.resolve();
    });
    expect(listSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: 'archived-cursor-2' }),
    );
    expect(container.textContent).toContain('Filtered Match Older');
  });

  it('carries content snippets and offsets into dual-mode host candidates and marks the exact range', async () => {
    const session = makeSession('m-content', 'Unrelated Title', 'ws-beta');
    const snippet = '…the runbook mentions cirrus-veil-7 in step 3…';
    const matchStart = snippet.indexOf('cirrus-veil-7');
    const matchEnd = matchStart + 'cirrus-veil-7'.length;
    const searchMatches = new Map<string, ManagedSessionSearchMatch>([
      [
        session.sessionId,
        { field: 'content', snippet, matchStart, matchEnd, role: 'assistant' },
      ],
    ]);
    const snapshots: ManagedSidebarSnapshot[] = [];

    function Harness() {
      useManagedSidebarBridge({
        sessions: [session],
        unfilteredSessions: [session],
        navigationSummaries: [session],
        listTitleQuery: 'cirrus-veil-7',
        lifecycleEnabled: false,
        onSelectSession: vi.fn(),
        searchMatches,
        onSidebarSnapshotChange: (snapshot) => snapshots.push(snapshot),
      });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });

    const candidate = snapshots
      .at(-1)
      ?.searchCandidates.find((c) => c.sessionId === 'm-content');
    expect(candidate).toMatchObject({
      snippet,
      matchStart,
      matchEnd,
      matchRole: 'assistant',
    });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SessionSearchDialog
            workspaces={[]}
            initialSessions={[]}
            onClose={vi.fn()}
            onSelect={vi.fn()}
            restoreFocus={null}
            managedCandidates={[candidate!]}
            onQueryChange={vi.fn()}
          />
        </I18nProvider>,
      );
      await Promise.resolve();
    });
    const input = document.body.querySelector<HTMLInputElement>(
      '[role="dialog"] input',
    );
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(input, 'cirrus-veil-7');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });

    // The title does not contain the query: only the propagated snippet keeps
    // this content-only hit visible, and the offsets select the marked range.
    const options = [...document.body.querySelectorAll('[role="option"]')];
    expect(options.length).toBe(1);
    const snippetNode = document.body.querySelector(
      '[data-managed-search-snippet]',
    );
    expect(snippetNode?.textContent).toBe(snippet);
    expect(snippetNode?.querySelector('mark')?.textContent).toBe(
      'cirrus-veil-7',
    );
  });

  it('routes gateway search to the content endpoint only when flag, query and capability all hold', async () => {
    const hit = makeSession('m-hit', 'Body Hit', 'ws-beta');
    const searchSessions = vi.fn().mockResolvedValue({
      hits: [
        {
          session: hit,
          match: {
            field: 'content',
            snippet: 'body cirrus',
            matchStart: 5,
            matchEnd: 11,
          },
        },
      ],
      truncated: true,
    });
    const listSessions = vi.fn().mockResolvedValue({
      sessions: [hit],
      nextCursor: 'cursor-2',
    });
    const provider = {
      searchSessions,
      listSessions,
      lifecycle: {},
    } as unknown as ManagedAgentProvider;
    const signal = new AbortController().signal;
    const base = {
      clientId: 'c1',
      archiveState: 'unarchived' as const,
      query: 'cirrus',
      limit: 50,
      signal,
    };

    const searched = await fetchManagedSessionCatalogOrSearch(provider, {
      ...base,
      useContentSearch: true,
    });
    expect(searchSessions).toHaveBeenCalledWith({
      clientId: 'c1',
      query: 'cirrus',
      archiveState: 'unarchived',
      limit: 50,
      signal,
    });
    expect(listSessions).not.toHaveBeenCalled();
    expect(searched.sessions.map((s) => s.sessionId)).toEqual(['m-hit']);
    expect(searched.searchMatches.get('m-hit')).toMatchObject({
      field: 'content',
      snippet: 'body cirrus',
      matchStart: 5,
      matchEnd: 11,
    });
    expect(searched.truncated).toBe(true);
    expect(searched.nextCursor).toBeUndefined();

    searchSessions.mockClear();
    await fetchManagedSessionCatalogOrSearch(provider, {
      ...base,
      useContentSearch: true,
      workspaceId: 'ws-alpha',
    });
    expect(searchSessions).toHaveBeenCalledWith({
      clientId: 'c1',
      query: 'cirrus',
      archiveState: 'unarchived',
      workspaceId: 'ws-alpha',
      limit: 50,
      signal,
    });

    searchSessions.mockClear();
    listSessions.mockClear();
    const listed = await fetchManagedSessionCatalogOrSearch(provider, {
      ...base,
      useContentSearch: false,
    });
    expect(searchSessions).not.toHaveBeenCalled();
    expect(listSessions).toHaveBeenCalledWith({
      clientId: 'c1',
      archiveState: 'unarchived',
      titleQuery: 'cirrus',
      limit: 50,
      signal,
    });
    expect(listed.searchMatches.size).toBe(0);
    expect(listed.truncated).toBe(false);
    expect(listed.nextCursor).toBe('cursor-2');

    searchSessions.mockClear();
    listSessions.mockClear();
    await fetchManagedSessionCatalogOrSearch(provider, {
      ...base,
      query: '',
      useContentSearch: true,
    });
    expect(searchSessions).not.toHaveBeenCalled();
    expect(listSessions).toHaveBeenCalledWith({
      clientId: 'c1',
      archiveState: 'unarchived',
      limit: 50,
      signal,
    });

    searchSessions.mockClear();
    listSessions.mockClear();
    const titleOnly = {
      listSessions,
      lifecycle: {},
    } as unknown as ManagedAgentProvider;
    await fetchManagedSessionCatalogOrSearch(titleOnly, {
      ...base,
      useContentSearch: true,
    });
    expect(listSessions).toHaveBeenCalledWith(
      expect.objectContaining({ titleQuery: 'cirrus' }),
    );
  });

  it('matches content snippets symmetrically across NBSP (U+00A0) and ideographic spaces (U+3000)', () => {
    const nbspCandidate = {
      sessionId: 'm-nbsp',
      title: 'Unrelated title',
      snippet: '…deploy\u00A0canary rollout completed…',
    };
    const ideographicCandidate = {
      sessionId: 'm-ideo',
      title: 'Unrelated title',
      snippet: '…发布\u3000清单已确认…',
    };

    expect(matchesManagedSearchQuery(nbspCandidate, 'deploy\u00A0canary')).toBe(
      true,
    );
    expect(matchesManagedSearchQuery(nbspCandidate, 'deploy canary')).toBe(
      true,
    );
    expect(
      matchesManagedSearchQuery(ideographicCandidate, '发布\u3000清单'),
    ).toBe(true);
    expect(matchesManagedSearchQuery(ideographicCandidate, '发布 清单')).toBe(
      true,
    );
    expect(matchesManagedSearchQuery(nbspCandidate, 'absent phrase')).toBe(
      false,
    );
  });

  it('allows renaming a Managed sidebar session even while viewing a Daemon session (interactive=false)', async () => {
    const renameSession = vi.fn().mockResolvedValue({
      sessionId: 'm-1',
      displayName: 'Renamed From Daemon',
    });
    const onRenamed = vi.fn();
    const provider = {
      renameSession,
    } as unknown as ManagedAgentProvider;
    const session = makeSession('m-1', 'Old Title', 'ws-alpha');
    let api: ReturnType<typeof useManagedSessionRename> | undefined;

    function Harness() {
      api = useManagedSessionRename(
        provider,
        'client-1',
        undefined,
        undefined,
        false,
        onRenamed,
      );
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });

    expect(api?.canRename(session)).toBe(true);
    await act(async () => {
      api?.open(session);
      await Promise.resolve();
    });
    expect(api?.editor?.value).toBe('Old Title');

    await act(async () => {
      await api?.submit('Renamed From Daemon');
    });
    expect(renameSession).toHaveBeenCalledWith(
      'm-1',
      'Renamed From Daemon',
      expect.objectContaining({ clientId: 'client-1' }),
    );
    expect(onRenamed).toHaveBeenCalledWith('m-1', 'Renamed From Daemon');
  });

  it('retains content-only archived hits in filterManagedArchivedSessions including NBSP and ideographic spaces', () => {
    const sessions = [
      makeSession('arch-body', 'Weekly Notes', 'ws-alpha', 'archived'),
      makeSession('arch-nbsp', 'Ops Log', 'ws-alpha', 'archived'),
      makeSession('arch-ideo', 'Release Log', 'ws-beta', 'archived'),
    ];
    const searchMatches = new Map<string, ManagedSessionSearchMatch>([
      [
        'arch-body',
        { field: 'content', snippet: '…cirrus-veil-7 rollback note…' },
      ],
      [
        'arch-nbsp',
        { field: 'content', snippet: '…deploy\u00A0canary passed…' },
      ],
      ['arch-ideo', { field: 'content', snippet: '…发布\u3000清单已完成…' }],
    ]);

    // Without searchMatches, backward-compatible filtering drops content-only hits.
    expect(
      filterManagedArchivedSessions(sessions, {
        searchQuery: 'cirrus-veil-7',
        workspaceFilter: 'all',
      }),
    ).toEqual([]);

    // With searchMatches, content-only hits survive client filtering.
    expect(
      filterManagedArchivedSessions(sessions, {
        searchQuery: 'cirrus-veil-7',
        workspaceFilter: 'all',
        searchMatches,
      }).map((s) => s.sessionId),
    ).toEqual(['arch-body']);

    // Symmetric NBSP and U+3000 whitespace folding via snippet pass-through.
    expect(
      filterManagedArchivedSessions(sessions, {
        searchQuery: 'deploy canary',
        workspaceFilter: 'all',
        searchMatches,
      }).map((s) => s.sessionId),
    ).toEqual(['arch-nbsp']);
    expect(
      filterManagedArchivedSessions(sessions, {
        searchQuery: 'deploy\u00A0canary',
        workspaceFilter: 'all',
        searchMatches,
      }).map((s) => s.sessionId),
    ).toEqual(['arch-nbsp']);
    expect(
      filterManagedArchivedSessions(sessions, {
        searchQuery: '发布 清单',
        workspaceFilter: 'managed:ws-beta',
        searchMatches,
      }).map((s) => s.sessionId),
    ).toEqual(['arch-ideo']);
    expect(
      filterManagedArchivedSessions(sessions, {
        searchQuery: '发布\u3000清单',
        workspaceFilter: 'managed:ws-alpha',
        searchMatches,
      }),
    ).toEqual([]);
    expect(
      filterManagedArchivedSessions(sessions, {
        searchQuery: 'cirrus-veil-7',
        workspaceFilter: '/tmp/local-daemon',
        searchMatches,
      }),
    ).toEqual([]);
  });

  it('matches ISTANBUL case-insensitively independent of Turkish locale folding', () => {
    vi.spyOn(String.prototype, 'toLocaleLowerCase').mockImplementation(
      function (this: string) {
        return this.replace(/I/g, 'ı').toLowerCase();
      },
    );
    expect(
      matchesManagedSearchQuery(
        { sessionId: 's', title: 'ISTANBUL plan' },
        'istanbul',
      ),
    ).toBe(true);
    const session = makeSession(
      'arch-tr',
      'Weekly Notes',
      'ws-alpha',
      'archived',
    );
    const searchMatches = new Map<string, ManagedSessionSearchMatch>([
      ['arch-tr', { field: 'content', snippet: 'ISTANBUL rollout canary' }],
    ]);
    expect(
      filterManagedArchivedSessions([session], {
        searchQuery: 'istanbul',
        workspaceFilter: 'all',
        searchMatches,
      }).map((s) => s.sessionId),
    ).toEqual(['arch-tr']);
  });

  it('folds dotted capital I to plain i like the server simple case fold', () => {
    const candidate = { sessionId: 's', title: 'İstanbul plan' };
    expect(matchesManagedSearchQuery(candidate, 'istanbul')).toBe(true);
    const session = makeSession('arch-dot', 'Notes', 'ws-alpha', 'archived');
    const matches = new Map<string, ManagedSessionSearchMatch>([
      ['arch-dot', { field: 'content', snippet: 'İstanbul rollout' }],
    ]);
    expect(
      filterManagedArchivedSessions([session], {
        searchQuery: 'istanbul',
        searchMatches: matches,
      }).map((s) => s.sessionId),
    ).toEqual(['arch-dot']);
  });

  it('falls back seamlessly on HTTP 404 with real createJavaManagedAgentProvider in ManagedArchivedSessions', async () => {
    vi.useFakeTimers();
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const makeJavaArchived = (
      sessionId: string,
      title: string,
      workspaceId: string,
    ) => ({
      sessionId,
      title,
      agentId: 'qwen-code',
      status: 'archived',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_050_000,
      lastSequence: 2,
      workspace: {
        workspaceId,
        cwdRelative: '.',
        contextRevision: 1,
        state: 'ready',
      },
      capabilities: {
        actions: false,
        artifacts: false,
        tasks: false,
        workspaceTurns: true,
      },
    });
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === 'string' ? input : input.toString(),
        );
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        requests.push({ path: url.pathname, body });

        if (url.pathname.endsWith('/sessions/search')) {
          return json(
            { error: { code: 'not_found', message: 'Route not found' } },
            404,
          );
        }
        if (url.pathname.endsWith('/sessions/query')) {
          if (!body.titleQuery) {
            return json({
              data: [makeJavaArchived('u-1', 'Recent Archive', 'ws-alpha')],
              hasMore: false,
            });
          }
          if (!body.cursor) {
            return json({
              data: [makeJavaArchived('a-1', 'Legacy Audit Alpha', 'ws-alpha')],
              hasMore: true,
              nextCursor: 'p2',
            });
          }
          return json({
            data: [makeJavaArchived('b-2', 'Legacy Audit Beta', 'ws-beta')],
            hasMore: true,
            nextCursor: 'p3',
          });
        }
        throw new Error(`Unexpected path: ${url.pathname}`);
      },
    );

    const provider = createJavaManagedAgentProvider({
      baseUrl: 'http://legacy-managed.test',
      fetch: fetchMock as typeof fetch,
    });
    const onStatusChange = vi.fn();

    const renderArchived = async (
      searchQuery: string,
      workspaceFilter: string,
    ) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ManagedArchivedSessions
              provider={provider}
              clientId="c1"
              active={false}
              searchQuery={searchQuery}
              workspaceFilter={workspaceFilter}
              onSelectSession={vi.fn()}
              renderSessionActions={() => null}
              onSessionsChange={vi.fn()}
              onStatusChange={onStatusChange}
            />
          </I18nProvider>,
        );
        await Promise.resolve();
      });
    };

    try {
      await renderArchived('', 'all');
      expect(container.textContent).toContain('Recent Archive');

      await renderArchived('Legacy Audit', 'managed:ws-beta');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });

      expect(container.textContent).toContain('Legacy Audit Beta');
      expect(container.textContent).not.toContain('Legacy Audit Alpha');
      expect(
        container.querySelector('[data-managed-search-snippet]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-managed-search-truncated]'),
      ).toBeTruthy();
      expect(
        container.querySelector('[aria-label="Load more Archived"]'),
      ).toBeNull();
      expect(onStatusChange).toHaveBeenLastCalledWith(
        expect.objectContaining({
          matchedCount: 1,
          loading: false,
          error: false,
        }),
      );

      // Verify /sessions/search was attempted once with archived + workspaceId,
      // then fell back to /sessions/query with archiveState: 'archived'.
      const searchCalls = requests.filter((r) =>
        r.path.endsWith('/sessions/search'),
      );
      expect(searchCalls).toEqual([
        {
          path: '/api/agent/web-shell/v1/sessions/search',
          body: {
            query: 'Legacy Audit',
            archiveState: 'archived',
            workspaceId: 'ws-beta',
            limit: 50,
          },
        },
      ]);

      // Subsequent workspace switch skips /sessions/search (cached 404) and hits immediately.
      await renderArchived('Legacy Audit', 'managed:ws-alpha');
      expect(
        requests.filter((r) => r.path.endsWith('/sessions/search')),
      ).toHaveLength(1);
      expect(container.textContent).toContain('Legacy Audit Alpha');
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards managed workspaceId immediately on workspace switch and suppresses search for local workspaces', async () => {
    vi.useFakeTimers();
    const listSessions = vi.fn().mockResolvedValue({
      sessions: [makeSession('u-1', 'Base', 'ws-alpha', 'archived')],
      nextCursor: 'u-p2',
    });
    const searchSessions =
      vi.fn<NonNullable<ManagedAgentProvider['searchSessions']>>();
    let resolveAll!: (value: { hits: []; truncated: boolean }) => void;
    searchSessions
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAll = resolve;
          }),
      )
      .mockResolvedValueOnce({
        hits: [
          {
            session: makeSession('b-hit', 'Unrelated', 'ws-beta', 'archived'),
            match: {
              field: 'content',
              snippet: 'scoped needle beta',
              matchStart: 7,
              matchEnd: 13,
            },
          },
        ],
        truncated: false,
      })
      .mockResolvedValueOnce({
        hits: [
          {
            session: makeSession('a-hit', 'Unrelated', 'ws-alpha', 'archived'),
            match: {
              field: 'content',
              snippet: 'scoped needle alpha',
              matchStart: 7,
              matchEnd: 13,
            },
          },
        ],
        truncated: false,
      });
    const contentProvider = {
      listSessions,
      searchSessions,
    } as unknown as ManagedAgentProvider;
    const onStatusChange = vi.fn();
    const mountArchived = async (
      prov: ManagedAgentProvider,
      searchQuery: string,
      workspaceFilter: string,
    ) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ManagedArchivedSessions
              provider={prov}
              clientId="c1"
              active={false}
              searchQuery={searchQuery}
              workspaceFilter={workspaceFilter}
              onSelectSession={vi.fn()}
              renderSessionActions={() => null}
              onSessionsChange={vi.fn()}
              onStatusChange={onStatusChange}
            />
          </I18nProvider>,
        );
        await Promise.resolve();
      });
    };

    try {
      await mountArchived(contentProvider, 'needle', 'all');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(searchSessions).toHaveBeenCalledTimes(1);
      const allSignal = searchSessions.mock.calls[0]?.[0].signal;

      // Switching to managed:<wsId> without changing query fires immediately & aborts prior call.
      await mountArchived(contentProvider, 'needle', 'managed:ws-beta');
      expect(allSignal?.aborted).toBe(true);
      expect(searchSessions).toHaveBeenCalledTimes(2);
      expect(searchSessions).toHaveBeenLastCalledWith(
        expect.objectContaining({
          query: 'needle',
          archiveState: 'archived',
          workspaceId: 'ws-beta',
          limit: 50,
        }),
      );
      await act(async () => resolveAll({ hits: [], truncated: true }));
      expect(
        container.querySelector('[data-managed-search-snippet] mark')
          ?.textContent,
      ).toBe('needle');
      expect(
        container.querySelector('[data-managed-search-truncated]'),
      ).toBeNull();

      // Local Daemon workspace filter sends 0 Managed search calls and suppresses Load more.
      await mountArchived(contentProvider, 'needle', '/tmp/local-daemon');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      expect(searchSessions).toHaveBeenCalledTimes(2);
      expect(
        container.querySelector('[aria-label="Load more Archived"]'),
      ).toBeNull();
      expect(onStatusChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ matchedCount: 0, loading: false }),
      );

      // Returning to a managed workspace re-queries immediately without 300ms wait.
      await mountArchived(contentProvider, 'needle', 'managed:ws-alpha');
      expect(searchSessions).toHaveBeenCalledTimes(3);
      expect(searchSessions).toHaveBeenLastCalledWith(
        expect.objectContaining({ workspaceId: 'ws-alpha' }),
      );

      // Legacy titleSearch-only provider suppresses server titleQuery under local workspaces.
      listSessions.mockClear();
      const legacyTitleOnly = {
        listSessions,
        titleSearch: true,
      } as unknown as ManagedAgentProvider;
      await mountArchived(legacyTitleOnly, 'secret-local', '/tmp/local-daemon');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      expect(listSessions).toHaveBeenCalledTimes(1);
      expect(listSessions.mock.calls[0]?.[0]).not.toHaveProperty('titleQuery');
    } finally {
      vi.useRealTimers();
    }
  });
});
