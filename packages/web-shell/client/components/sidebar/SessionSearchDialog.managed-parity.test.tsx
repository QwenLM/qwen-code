/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, useCallback, useRef, useState, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS,
  replaceManagedSessionCatalog,
  type ManagedSidebarSearchCandidate,
  type ManagedSidebarSnapshot,
} from '../managed/managed-sidebar-bridge';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from '../managed/managed-agent-provider';
import { createJavaManagedAgentProvider } from '../managed/java-managed-agent-provider';
import type { JavaAgentSession } from '../managed/java-managed-agent-client';
import { ManagedSessionsPage } from '../managed/ManagedSessionsPage';
import { SessionSearchDialog } from './SessionSearchDialog';
import { useSessionSearch } from './use-session-search';

vi.mock('./use-session-search', () => ({ useSessionSearch: vi.fn() }));
vi.mock('../managed/WorkspaceBindingCreator', () => ({
  WorkspaceBindingCreator: () => <input data-draft />,
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type DialogProps = ComponentProps<typeof SessionSearchDialog>;
const fakeClient = {} as NonNullable<DialogProps['client']>;

function makeManagedCandidate(
  sessionId: string,
  title: string,
  workspaceId?: string,
  workspaceLabel?: string,
  onSelect = vi.fn(),
): ManagedSidebarSearchCandidate {
  return {
    sessionId,
    title,
    workspaceId,
    workspaceLabel,
    updatedAt: 1_000,
    onSelect,
  };
}

function makeManagedSummary(
  sessionId: string,
  title: string,
  workspaceId?: string,
  updatedAt = 1_000,
): ManagedAgentSessionSummary {
  return {
    sessionId,
    title,
    phase: 'idle',
    lifecycleStatus: 'active',
    updatedAt,
    ...(workspaceId ? { workspace: { workspaceId } } : {}),
    capabilities: { canSend: true, canCancel: false, canRename: true },
  };
}

describe('SessionSearchDialog Managed dual-mode parity', () => {
  let root: Root;
  let container: HTMLDivElement;
  let portal: HTMLDivElement;
  let search: ReturnType<typeof useSessionSearch>;
  let baseProps: DialogProps;

  function DialogHost({ options }: { options: DialogProps }) {
    const [open, setOpen] = useState(true);
    return (
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portal}>
          {open && (
            <SessionSearchDialog
              {...options}
              onClose={() => {
                options.onClose();
                setOpen(false);
              }}
            />
          )}
        </WebShellPortalRootContext.Provider>
      </I18nProvider>
    );
  }

  async function renderDialog(overrides: Partial<DialogProps> = {}) {
    await act(async () => {
      root.render(<DialogHost options={{ ...baseProps, ...overrides }} />);
    });
  }

  function dialogInput() {
    return portal.querySelector<HTMLInputElement>('input')!;
  }

  async function typeQuery(value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(dialogInput(), value);
      dialogInput().dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  async function clickScope(label: 'All workspaces' | 'Current workspace') {
    const button = [
      ...portal.querySelectorAll<HTMLButtonElement>('[role="group"] button'),
    ].find((candidate) => candidate.textContent === label);
    expect(button).toBeDefined();
    await act(async () => {
      button!.click();
    });
  }

  beforeEach(() => {
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);
    search = {
      entries: [
        {
          session: { sessionId: 'daemon-1', displayName: 'Local Daemon Chat' },
          workspaceCwd: '/local/primary',
        },
      ],
      loading: false,
      failed: false,
      retry: vi.fn(),
      progress: undefined,
      stopped: false,
      stop: vi.fn(),
    };
    vi.mocked(useSessionSearch).mockImplementation(() => search);
    baseProps = {
      client: fakeClient,
      initialSessions: [
        {
          sessionId: 'daemon-1',
          displayName: 'Local Daemon Chat',
          workspaceCwd: '/local/primary',
        },
      ],
      primaryWorkspaceCwd: '/local/primary',
      workspaces: [{ cwd: '/local/primary', displayName: 'Local Primary' }],
      includeStandalone: false,
      organizationEnabled: true,
      qualified: true,
      catalogKey: 'v1',
      onClose: vi.fn(),
      onSelect: vi.fn(),
      onQueryChange: vi.fn(),
      restoreFocus: null,
    };
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
    portal.remove();
    vi.clearAllMocks();
  });

  it('scopes Current workspace to activeManagedWorkspaceId and suppresses Daemon search when Managed is active', async () => {
    const selectAlpha = vi.fn();
    const candidates = [
      makeManagedCandidate(
        'm-alpha',
        'Alpha Task',
        'ws-alpha',
        'Alpha Cloud',
        selectAlpha,
      ),
      makeManagedCandidate('m-beta', 'Beta Task', 'ws-beta', 'Beta Cloud'),
      makeManagedCandidate('m-unbound', 'Unassigned Task'),
    ];
    search.loading = true;
    search.failed = true;
    search.progress = {
      stage: 'content',
      completedWorkspaces: 0,
      totalWorkspaces: 1,
      activeWorkspace: '/local/primary',
      timedOutWorkspaces: ['/local/primary'],
      truncatedWorkspaces: ['/local/primary'],
    };

    await renderDialog({
      managedCandidates: candidates,
      managedActive: true,
      activeManagedWorkspaceId: 'ws-alpha',
    });

    // Scope defaults to 'all': both Daemon and all Managed candidates appear.
    expect(
      [...portal.querySelectorAll('[role="option"]')].map((n) => n.textContent),
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Local Daemon Chat'),
        expect.stringContaining('Alpha Task'),
        expect.stringContaining('Beta Task'),
        expect.stringContaining('Unassigned Task'),
      ]),
    );

    await clickScope('Current workspace');

    // Daemon search is suppressed on hook inputs and rendered outputs.
    const hookArgs = vi.mocked(useSessionSearch).mock.lastCall?.[0];
    expect(hookArgs?.client).toBeUndefined();
    expect(hookArgs?.initialSessions).toEqual([]);
    expect(portal.querySelector('[role="progressbar"]')).toBeNull();
    expect(portal.textContent).not.toContain(
      'Some sessions could not be searched.',
    );
    expect(portal.textContent).not.toContain('Local Daemon Chat');

    // Only Managed candidates in ws-alpha remain.
    const options = [...portal.querySelectorAll('[role="option"]')];
    expect(options).toHaveLength(1);
    expect(options[0]?.getAttribute('data-managed-search-option')).toBe(
      'm-alpha',
    );
    expect(options[0]?.textContent).toContain('Alpha Task');

    // Switching back to All workspaces restores Daemon client and all candidates.
    await clickScope('All workspaces');
    expect(vi.mocked(useSessionSearch).mock.lastCall?.[0].client).toBe(
      fakeClient,
    );
    expect(portal.querySelectorAll('[role="option"]')).toHaveLength(4);

    // Selecting via keyboard inside Managed Current workspace invokes candidate.onSelect.
    await clickScope('Current workspace');
    await act(async () => {
      dialogInput().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(selectAlpha).toHaveBeenCalledOnce();
    expect(baseProps.onSelect).not.toHaveBeenCalled();
    expect(baseProps.onClose).toHaveBeenCalledOnce();
  });

  it('applies Managed workspace scoping before the 20-item recent-session cap', async () => {
    const candidates: ManagedSidebarSearchCandidate[] = [];
    for (let i = 0; i < 22; i++) {
      candidates.push(
        makeManagedCandidate(
          `beta-${i}`,
          `Beta Recent ${i}`,
          'ws-beta',
          'Beta',
        ),
      );
    }
    candidates.push(
      makeManagedCandidate('alpha-1', 'Alpha Recent 1', 'ws-alpha', 'Alpha'),
      makeManagedCandidate('alpha-2', 'Alpha Recent 2', 'ws-alpha', 'Alpha'),
    );

    await renderDialog({
      managedCandidates: candidates,
      managedActive: true,
      activeManagedWorkspaceId: 'ws-alpha',
    });

    await clickScope('Current workspace');

    const ids = [
      ...portal.querySelectorAll('[data-managed-search-option]'),
    ].map((node) => node.getAttribute('data-managed-search-option'));
    expect(ids).toEqual(['alpha-1', 'alpha-2']);
  });

  it('keeps only unassigned Managed candidates when Managed is active without a workspace', async () => {
    const candidates = [
      makeManagedCandidate('m-alpha', 'Alpha Task', 'ws-alpha', 'Alpha'),
      makeManagedCandidate('m-unbound-1', 'Loose Cloud Task'),
      makeManagedCandidate('m-unbound-2', 'Another Loose Task'),
    ];

    await renderDialog({
      managedCandidates: candidates,
      managedActive: true,
      activeManagedWorkspaceId: undefined,
    });

    await clickScope('Current workspace');

    const ids = [
      ...portal.querySelectorAll('[data-managed-search-option]'),
    ].map((node) => node.getAttribute('data-managed-search-option'));
    expect(ids).toEqual(['m-unbound-1', 'm-unbound-2']);
    expect(portal.textContent).not.toContain('Local Daemon Chat');
  });

  it('preserves Daemon-active Current workspace behavior and ignores Managed state when out of scope', async () => {
    const candidates = [
      makeManagedCandidate('m-alpha', 'Alpha Task', 'ws-alpha', 'Alpha'),
    ];

    await renderDialog({
      managedCandidates: candidates,
      managedActive: false,
      activeManagedWorkspaceId: 'ws-alpha',
      managedLoading: true,
      managedFailed: true,
    });

    // In All workspaces scope, Managed loading and failure are visible.
    expect(portal.querySelector('[aria-label="Loading..."]')).not.toBeNull();
    expect(portal.textContent).toContain(
      'Some sessions could not be searched.',
    );

    await clickScope('Current workspace');

    expect(vi.mocked(useSessionSearch).mock.lastCall?.[0].client).toBe(
      fakeClient,
    );
    expect(vi.mocked(useSessionSearch).mock.lastCall?.[0].scope).toBe(
      'current',
    );
    expect(
      portal.querySelectorAll('[data-managed-search-option]'),
    ).toHaveLength(0);
    expect(portal.textContent).toContain('Local Daemon Chat');
    expect(portal.querySelector('[aria-label="Loading..."]')).toBeNull();
    expect(portal.textContent).not.toContain(
      'Some sessions could not be searched.',
    );
  });

  it('shows loading state and suppresses premature empty state while Managed search is in flight', async () => {
    search.entries = [];
    search.loading = false;

    await renderDialog({
      managedCandidates: [],
      managedLoading: true,
    });
    await typeQuery('remote-only');

    expect(portal.querySelector('[aria-label="Loading..."]')).not.toBeNull();
    expect(
      portal.querySelector('[role="listbox"]')?.getAttribute('aria-busy'),
    ).toBe('true');
    expect(portal.textContent).toContain('Searching sessions…');
    expect(portal.textContent).not.toContain('No sessions found');

    await renderDialog({
      managedCandidates: [],
      managedLoading: false,
    });

    expect(portal.querySelector('[aria-label="Loading..."]')).toBeNull();
    expect(
      portal.querySelector('[role="listbox"]')?.getAttribute('aria-busy'),
    ).toBe('false');
    expect(portal.textContent).toContain('No sessions found');
  });

  it('surfaces Managed partial failure with Retry calling both sources in All scope and Managed-only in Managed Current scope', async () => {
    const onRetryManaged = vi.fn();
    search.entries = [];

    await renderDialog({
      managedCandidates: [],
      managedActive: true,
      activeManagedWorkspaceId: 'ws-alpha',
      managedFailed: true,
      onRetryManaged,
    });
    await typeQuery('needle');

    expect(portal.textContent).toContain(
      'Some sessions could not be searched.',
    );
    expect(portal.textContent).not.toContain('No sessions found');

    const findRetry = () =>
      [...portal.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === 'Try again',
      )!;

    // In All workspaces scope, Retry calls both Daemon retry() and onRetryManaged().
    await act(async () => {
      findRetry().click();
    });
    expect(search.retry).toHaveBeenCalledTimes(1);
    expect(onRetryManaged).toHaveBeenCalledTimes(1);
    expect(baseProps.onClose).not.toHaveBeenCalled();

    // In Managed Current workspace scope, Retry calls only onRetryManaged().
    await clickScope('Current workspace');
    await act(async () => {
      findRetry().click();
    });
    expect(search.retry).toHaveBeenCalledTimes(1);
    expect(onRetryManaged).toHaveBeenCalledTimes(2);
  });

  it('replaces catalog rows on search success while preserving newer updatedAt entries', () => {
    const olderLocal = makeManagedSummary('s-1', 'Local older', 'ws-a', 100);
    const newerLocal = makeManagedSummary(
      's-2',
      'Local newer title',
      'ws-a',
      500,
    );
    const unrelatedOld = makeManagedSummary(
      's-old',
      'Stale prev query',
      'ws-a',
      900,
    );

    const next = replaceManagedSessionCatalog(
      [olderLocal, newerLocal, unrelatedOld],
      [
        makeManagedSummary('s-1', 'Server newer', 'ws-a', 200),
        makeManagedSummary('s-2', 'Server stale title', 'ws-a', 300),
        makeManagedSummary('s-3', 'Brand new match', 'ws-b', 150),
      ],
    );

    expect(next.map((s) => [s.sessionId, s.title])).toEqual([
      ['s-1', 'Server newer'],
      ['s-2', 'Local newer title'],
      ['s-3', 'Brand new match'],
    ]);
  });

  it('debounces dual-mode navigationSearch by 300ms without wiping sessions, propagates loading/error/retry and activeWorkspaceId into SessionSearchDialog', async () => {
    vi.useFakeTimers();
    const initialSessions = [
      makeManagedSummary('m-local-alpha', 'Alpha Local Task', 'ws-alpha', 200),
      makeManagedSummary('m-local-beta', 'Beta Local Task', 'ws-beta', 100),
    ];
    const remoteSession = makeManagedSummary(
      'm-remote-alpha',
      'Remote Orbit Task',
      'ws-alpha',
      300,
    );

    let failRemote = false;
    const listSessions = vi.fn(
      async ({ titleQuery }: { titleQuery?: string }) => {
        if (!titleQuery) {
          return { sessions: initialSessions, nextCursor: undefined };
        }
        if (failRemote) {
          throw new Error('search boom');
        }
        return {
          sessions:
            titleQuery === 'rem' || titleQuery === 'remo'
              ? [remoteSession]
              : [],
          nextCursor: undefined,
        };
      },
    );

    const provider = {
      storageKey: 'managed-parity-test',
      titleSearch: true,
      lifecycle: true,
      workspaceBinding: {
        agentId: 'agent',
        list: vi.fn().mockResolvedValue({
          data: [
            { workspaceId: 'ws-alpha', displayName: 'Alpha Cloud' },
            { workspaceId: 'ws-beta', displayName: 'Beta Cloud' },
          ],
        }),
      },
      listSessions,
      getSession: vi.fn(async (id: string) =>
        makeManagedSummary(id, 'Unassigned Detail', undefined, 400),
      ),
      getTranscript: vi.fn().mockResolvedValue({
        events: [],
        lastEventId: 0,
      }),
      async *subscribeEvents(_id: string, opts: { signal: AbortSignal }) {
        await new Promise<void>((resolve) => {
          if (opts.signal.aborted) resolve();
          else
            opts.signal.addEventListener('abort', () => resolve(), {
              once: true,
            });
        });
        yield* [];
      },
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
    } as unknown as ManagedAgentProvider;

    const navSlot = document.createElement('aside');
    document.body.append(navSlot);
    search.entries = [];

    const snapshots: ManagedSidebarSnapshot[] = [];

    function DualModeHarness({
      workspaceId,
      sessionId,
    }: {
      workspaceId?: string;
      sessionId?: string;
    }) {
      const [query, setQuery] = useState('');
      const [snapshot, setSnapshot] = useState<ManagedSidebarSnapshot>();
      return (
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSessionsPage
              managedAgentProvider={provider}
              sessionId={sessionId}
              workspaceId={workspaceId}
              navigationTarget={navSlot}
              navigationActive
              navigationSearch={query}
              interactive
              onSelectSession={vi.fn()}
              onSidebarSnapshotChange={(next) => {
                snapshots.push(next);
                setSnapshot(next);
              }}
            />
            <SessionSearchDialog
              {...baseProps}
              client={undefined}
              initialSessions={[]}
              managedCandidates={snapshot?.searchCandidates}
              managedActive
              activeManagedWorkspaceId={snapshot?.activeWorkspaceId}
              managedLoading={snapshot?.searchLoading}
              managedFailed={snapshot?.searchFailed}
              managedTruncated={snapshot?.searchTruncated}
              onRetryManaged={snapshot?.onRetrySearch}
              onManagedSearchScopeChange={snapshot?.onSearchScopeChange}
              onQueryChange={setQuery}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>
      );
    }

    try {
      await act(async () => {
        root.render(<DualModeHarness workspaceId="ws-alpha" />);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(listSessions).toHaveBeenCalledTimes(1);
      expect(snapshots.at(-1)?.activeWorkspaceId).toBe('ws-alpha');
      expect(snapshots.at(-1)?.searchLoading).toBe(false);

      // Current workspace scope immediately scopes to ws-alpha using snapshot.activeWorkspaceId.
      await clickScope('Current workspace');
      expect(
        [...portal.querySelectorAll('[data-managed-search-option]')].map((n) =>
          n.getAttribute('data-managed-search-option'),
        ),
      ).toEqual(['m-local-alpha']);

      // Rapid keystrokes must debounce by 300ms (zero per-keystroke calls),
      // keep previous sessions in snapshot (no wipe), and set loading immediately.
      await typeQuery('r');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      await typeQuery('re');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      await typeQuery('rem');

      expect(listSessions).toHaveBeenCalledTimes(1);
      expect(snapshots.at(-1)?.searchLoading).toBe(true);
      expect(snapshots.at(-1)?.searchCandidates.length).toBe(2);
      expect(portal.textContent).toContain('Searching sessions…');
      expect(portal.textContent).not.toContain('No sessions found');

      // Just before 300ms: still no backend request.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(
          MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS - 1,
        );
      });
      expect(listSessions).toHaveBeenCalledTimes(1);

      // At 300ms: exactly one backend search fires for 'rem' and renders remote match.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
      });
      expect(listSessions).toHaveBeenCalledTimes(2);
      expect(listSessions).toHaveBeenLastCalledWith(
        expect.objectContaining({ titleQuery: 'rem' }),
      );
      expect(snapshots.at(-1)?.searchLoading).toBe(false);
      expect(portal.textContent).toContain('Remote Orbit Task');

      // Narrowing from 'rem' to 'remo' must NOT wipe remote-only sessions (not in
      // unfilteredSessions) during the 300ms debounce window (zero flicker).
      await typeQuery('remo');
      expect(listSessions).toHaveBeenCalledTimes(2);
      expect(snapshots.at(-1)?.searchLoading).toBe(true);
      expect(
        snapshots.at(-1)?.searchCandidates.map((c) => c.sessionId),
      ).toContain('m-remote-alpha');
      expect(portal.textContent).toContain('Remote Orbit Task');

      // Letting the narrowed search fail clears stale remote-only sessions while
      // preserving unfilteredSessions and surfacing Retry.
      failRemote = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(
          MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS,
        );
        await Promise.resolve();
      });
      expect(listSessions).toHaveBeenCalledTimes(3);
      expect(snapshots.at(-1)?.searchFailed).toBe(true);
      expect(snapshots.at(-1)?.searchLoading).toBe(false);
      expect(
        snapshots.at(-1)?.searchCandidates.map((c) => c.sessionId),
      ).not.toContain('m-remote-alpha');
      expect(
        snapshots.at(-1)?.searchCandidates.map((c) => c.sessionId),
      ).toEqual(expect.arrayContaining(['m-local-alpha', 'm-local-beta']));
      expect(portal.textContent).toContain(
        'Some sessions could not be searched.',
      );

      failRemote = false;
      const retryButton = [
        ...portal.querySelectorAll<HTMLButtonElement>('button'),
      ].find((button) => button.textContent === 'Try again')!;
      await act(async () => {
        retryButton.click();
        await Promise.resolve();
      });
      // Immediate retry (0ms delay, no timer advance needed).
      expect(listSessions).toHaveBeenCalledTimes(4);
      expect(listSessions).toHaveBeenLastCalledWith(
        expect.objectContaining({ titleQuery: 'remo' }),
      );
      expect(snapshots.at(-1)?.searchFailed).toBe(false);
      expect(portal.textContent).toContain('Remote Orbit Task');

      // Clearing back to '' fires immediately (0ms delay, without waiting 300ms)
      // and replaces remote-only rows with the unfiltered catalog.
      await typeQuery('');
      await act(async () => {
        await Promise.resolve();
      });
      expect(listSessions).toHaveBeenCalledTimes(5);
      expect(listSessions.mock.calls.at(-1)?.[0]).not.toHaveProperty(
        'titleQuery',
      );
      expect(
        [...portal.querySelectorAll('[data-managed-search-option]')].map((n) =>
          n.getAttribute('data-managed-search-option'),
        ),
      ).toEqual(['m-local-alpha']);

      // Switching to an unassigned Managed session clears activeWorkspaceId in the snapshot
      // even when a stale workspaceId prop is still supplied.
      await act(async () => {
        root.render(
          <DualModeHarness workspaceId="ws-alpha" sessionId="m-unbound-live" />,
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(snapshots.at(-1)?.activeWorkspaceId).toBeUndefined();
    } finally {
      navSlot.remove();
    }
  });

  it('scopes Current workspace before the 50-hit limit and refetches when scope or active workspace changes', async () => {
    vi.useFakeTimers();

    const makeJavaSession = (
      sessionId: string,
      title: string,
      workspaceId: string,
      updatedAt: number,
    ): JavaAgentSession => ({
      sessionId,
      title,
      agentId: 'qwen-code',
      status: 'active',
      createdAt: updatedAt - 100,
      updatedAt,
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

    // 50 Beta title matches fill the global page ahead of Alpha's body-only hit.
    const betaHits = Array.from({ length: 50 }, (_, index) => ({
      session: makeJavaSession(
        `beta-${index}`,
        `Beta orbit-token #${index}`,
        'ws-beta',
        10_000 - index,
      ),
      match: { field: 'title' as const },
    }));
    const alphaBodyHit = {
      session: makeJavaSession('alpha-body', 'Alpha notes', 'ws-alpha', 5_000),
      match: {
        field: 'content' as const,
        snippet: '…inspect orbit-token latency…',
        matchStart: 9,
        matchEnd: 20,
        role: 'assistant' as const,
      },
    };
    const gammaBodyHit = {
      session: makeJavaSession('gamma-body', 'Gamma notes', 'ws-gamma', 4_000),
      match: {
        field: 'content' as const,
        snippet: '…gamma orbit-token trace…',
        matchStart: 7,
        matchEnd: 18,
        role: 'user' as const,
      },
    };

    const searchBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === 'string' ? input : input.toString(),
        );
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        if (url.pathname.endsWith('/sessions/search')) {
          searchBodies.push(body);
          if (body.workspaceId === 'ws-alpha') {
            return new Response(
              JSON.stringify({ data: [alphaBodyHit], truncated: false }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (body.workspaceId === 'ws-gamma') {
            return new Response(
              JSON.stringify({ data: [gammaBodyHit], truncated: false }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({ data: betaHits, truncated: true }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.pathname.endsWith('/sessions/query')) {
          return new Response(
            JSON.stringify({
              data: [betaHits[0]!.session],
              hasMore: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.pathname.endsWith('/workspaces/query')) {
          return new Response(
            JSON.stringify({
              data: [
                { workspaceId: 'ws-alpha', displayName: 'Alpha Cloud' },
                { workspaceId: 'ws-beta', displayName: 'Beta Cloud' },
                { workspaceId: 'ws-gamma', displayName: 'Gamma Cloud' },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    );

    const provider = createJavaManagedAgentProvider({
      baseUrl: 'http://managed.test',
      fetch: fetchMock as typeof fetch,
    });
    const navSlot = document.createElement('aside');
    document.body.append(navSlot);
    search.entries = [];

    const scopeEvents: Array<'all' | 'current'> = [];

    function ScopedDualModeHarness({ workspaceId }: { workspaceId: string }) {
      const [query, setQuery] = useState('');
      const [open, setOpen] = useState(true);
      const [snapshot, setSnapshot] = useState<ManagedSidebarSnapshot>();
      const snapshotScopeChangeRef = useRef(snapshot?.onSearchScopeChange);
      snapshotScopeChangeRef.current = snapshot?.onSearchScopeChange;
      const handleScopeChange = useCallback((next: 'all' | 'current') => {
        scopeEvents.push(next);
        snapshotScopeChangeRef.current?.(next);
      }, []);
      return (
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <button
              type="button"
              data-reopen-search
              onClick={() => setOpen(true)}
            >
              Reopen
            </button>
            <ManagedSessionsPage
              managedAgentProvider={provider}
              workspaceId={workspaceId}
              navigationTarget={navSlot}
              navigationActive
              navigationSearch={query}
              interactive
              onSelectSession={vi.fn()}
              onSidebarSnapshotChange={setSnapshot}
            />
            {open && (
              <SessionSearchDialog
                {...baseProps}
                client={undefined}
                initialSessions={[]}
                managedCandidates={snapshot?.searchCandidates}
                managedActive
                activeManagedWorkspaceId={snapshot?.activeWorkspaceId}
                managedLoading={snapshot?.searchLoading}
                managedFailed={snapshot?.searchFailed}
                managedTruncated={snapshot?.searchTruncated}
                onRetryManaged={snapshot?.onRetrySearch}
                onManagedSearchScopeChange={handleScopeChange}
                onQueryChange={setQuery}
                onClose={() => {
                  setOpen(false);
                  setQuery('');
                }}
              />
            )}
          </WebShellPortalRootContext.Provider>
        </I18nProvider>
      );
    }

    const flush = async () => {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    try {
      await act(async () => {
        root.render(<ScopedDualModeHarness workspaceId="ws-alpha" />);
      });
      await flush();

      // Global search sends no workspaceId and receives the 50 Beta hits.
      await typeQuery('orbit-token');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(
          MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS,
        );
      });
      await flush();

      expect(searchBodies).toHaveLength(1);
      expect(searchBodies[0]).toMatchObject({
        query: 'orbit-token',
        limit: 50,
      });
      expect(searchBodies[0]).not.toHaveProperty('workspaceId');
      expect(
        portal.querySelector('[data-managed-search-option="alpha-body"]'),
      ).toBeNull();
      expect(
        portal.querySelector('[data-managed-search-truncated]'),
      ).not.toBeNull();

      // Switching to Current workspace without editing the query immediately
      // refetches with workspaceId: 'ws-alpha' and reveals Alpha's body hit.
      await clickScope('Current workspace');
      await flush();

      expect(searchBodies).toHaveLength(2);
      expect(searchBodies[1]).toMatchObject({
        query: 'orbit-token',
        workspaceId: 'ws-alpha',
        limit: 50,
      });
      const alphaOption = portal.querySelector(
        '[data-managed-search-option="alpha-body"]',
      );
      expect(alphaOption).not.toBeNull();
      expect(
        alphaOption?.querySelector('[data-managed-search-snippet] mark')
          ?.textContent,
      ).toBe('orbit-token');
      expect(
        portal.querySelector('[data-managed-search-truncated]'),
      ).toBeNull();

      // Switching back to All workspaces without editing the query refetches
      // without workspaceId.
      await clickScope('All workspaces');
      await flush();

      expect(searchBodies).toHaveLength(3);
      expect(searchBodies[2]).not.toHaveProperty('workspaceId');
      expect(
        portal.querySelector('[data-managed-search-option="beta-0"]'),
      ).not.toBeNull();

      // In Current workspace scope, changing active workspace refetches with the new workspaceId.
      await clickScope('Current workspace');
      await flush();
      expect(searchBodies).toHaveLength(4);
      expect(searchBodies[3]?.workspaceId).toBe('ws-alpha');

      await act(async () => {
        root.render(<ScopedDualModeHarness workspaceId="ws-gamma" />);
      });
      await flush();

      expect(searchBodies).toHaveLength(5);
      expect(searchBodies[4]).toMatchObject({
        query: 'orbit-token',
        workspaceId: 'ws-gamma',
      });
      expect(
        portal.querySelector('[data-managed-search-option="gamma-body"]'),
      ).not.toBeNull();

      // Closing and reopening the dialog resets Managed scope back to All workspaces
      // without issuing an extra unscoped search on close.
      expect(scopeEvents.at(-1)).toBe('current');
      await act(async () => {
        dialogInput().dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      await flush();
      expect(scopeEvents.at(-1)).toBe('all');
      expect(searchBodies).toHaveLength(5);

      const reopen = container.querySelector<HTMLButtonElement>(
        '[data-reopen-search]',
      )!;
      await act(async () => {
        reopen.click();
      });
      await flush();

      await typeQuery('orbit-token');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(
          MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS,
        );
      });
      await flush();

      expect(searchBodies).toHaveLength(6);
      expect(searchBodies[5]).not.toHaveProperty('workspaceId');
    } finally {
      navSlot.remove();
    }
  });
});
