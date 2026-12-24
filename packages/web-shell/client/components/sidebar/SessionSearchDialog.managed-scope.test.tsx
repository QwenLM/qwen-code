/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, useState, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { createJavaManagedAgentProvider } from '../managed/java-managed-agent-provider';
import type { JavaAgentSession } from '../managed/java-managed-agent-client';
import type { ManagedAgentProvider } from '../managed/managed-agent-provider';
import {
  MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS,
  type ManagedSidebarSnapshot,
} from '../managed/managed-sidebar-bridge';
import { ManagedSessionsPage } from '../managed/ManagedSessionsPage';
import { SessionSearchDialog } from './SessionSearchDialog';
import { useSessionSearch } from './use-session-search';

vi.mock('./use-session-search', () => ({ useSessionSearch: vi.fn() }));
vi.mock('../managed/WorkspaceBindingCreator', () => ({
  WorkspaceBindingCreator: () => <input data-draft />,
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type DialogProps = ComponentProps<typeof SessionSearchDialog>;

function makeJavaSession(
  sessionId: string,
  title: string,
  workspaceId: string | undefined,
  updatedAt: number,
): JavaAgentSession {
  return {
    sessionId,
    title,
    agentId: 'qwen-code',
    status: 'active',
    createdAt: updatedAt - 100,
    updatedAt,
    lastSequence: 2,
    ...(workspaceId
      ? {
          workspace: {
            workspaceId,
            cwdRelative: '.',
            contextRevision: 1,
            state: 'ready',
          },
        }
      : {}),
    capabilities: {
      actions: false,
      artifacts: false,
      tasks: false,
      workspaceTurns: true,
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('SessionSearchDialog Managed scope isolation & unassigned-only', () => {
  let container: HTMLDivElement;
  let portal: HTMLDivElement;
  let navSlot: HTMLElement;
  let root: Root;

  const baseProps: Omit<DialogProps, 'managedCandidates'> = {
    workspaces: [
      { cwd: '/local/primary', displayName: 'Local Primary' },
      { cwd: '/local/other', displayName: 'Other Local' },
    ],
    primaryWorkspaceCwd: '/local/primary',
    includeStandalone: false,
    organizationEnabled: true,
    qualified: false,
    catalogKey: 'k-scope',
    initialSessions: [],
    onClose: vi.fn(),
    onSelect: vi.fn(),
    restoreFocus: null,
    onQueryChange: vi.fn(),
  };

  beforeEach(() => {
    vi.mocked(useSessionSearch).mockReturnValue({
      entries: [],
      loading: false,
      failed: false,
      retry: vi.fn(),
      progress: undefined,
      stopped: false,
      stop: vi.fn(),
    });
    container = document.createElement('div');
    portal = document.createElement('div');
    navSlot = document.createElement('aside');
    document.body.append(container, portal, navSlot);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    portal.remove();
    navSlot.remove();
    vi.useRealTimers();
  });

  const flush = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  const dialogInput = () =>
    portal.querySelector<HTMLInputElement>('[role="dialog"] input')!;

  const typeQuery = async (value: string) => {
    const input = dialogInput();
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    await act(async () => {
      setter?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  const clickScope = async (label: 'All workspaces' | 'Current workspace') => {
    const button = [
      ...portal.querySelectorAll<HTMLButtonElement>('[role="group"] button'),
    ].find((node) => node.textContent === label);
    if (!button) throw new Error(`Missing scope button: ${label}`);
    await act(async () => {
      button.click();
    });
  };

  it('suppresses Managed searches when Current workspace selects Daemon, cancels pending work, and resumes on All workspaces', async () => {
    vi.useFakeTimers();

    const postedBodies: Array<{
      path: string;
      body: Record<string, unknown>;
      signal?: AbortSignal;
    }> = [];
    let holdInflight = false;
    let releaseInflight: (() => void) | undefined;

    const managedHit = makeJavaSession(
      'ms-cloud-1',
      'Cloud local-only-phrase report',
      'ws-cloud',
      9_000,
    );

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === 'string' ? input : input.toString(),
        );
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        postedBodies.push({
          path: url.pathname,
          body,
          signal: init?.signal ?? undefined,
        });
        if (url.pathname.endsWith('/sessions/search')) {
          if (holdInflight) {
            await new Promise<void>((resolve) => {
              releaseInflight = resolve;
            });
          }
          return jsonResponse({
            data: [{ session: managedHit, match: { field: 'title' } }],
            truncated: false,
          });
        }
        if (url.pathname.endsWith('/sessions/query')) {
          return jsonResponse({ data: [], hasMore: false });
        }
        if (url.pathname.endsWith('/user-messages/query')) {
          return jsonResponse({
            paused: false,
            messages: [],
            revision: 0,
          });
        }
        if (url.pathname.endsWith('/transcript/query')) {
          return jsonResponse({ items: [], hasMore: false });
        }
        if (url.pathname.endsWith('/workspaces/query')) {
          return jsonResponse({
            data: [{ workspaceId: 'ws-cloud', displayName: 'Cloud' }],
          });
        }
        return jsonResponse({ data: [] });
      },
    );

    const provider = createJavaManagedAgentProvider({
      baseUrl: 'http://managed.test',
      fetch: fetchMock as typeof fetch,
    });

    function DaemonActiveHarness() {
      const [query, setQuery] = useState('');
      const [snapshot, setSnapshot] = useState<ManagedSidebarSnapshot>();
      return (
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSessionsPage
              managedAgentProvider={provider}
              navigationTarget={navSlot}
              navigationActive={false}
              navigationSearch={query}
              interactive={false}
              onSelectSession={vi.fn()}
              onSidebarSnapshotChange={setSnapshot}
            />
            <SessionSearchDialog
              {...baseProps}
              client={undefined}
              initialSessions={[]}
              managedCandidates={snapshot?.searchCandidates}
              managedActive={false}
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

    await act(async () => {
      root.render(<DaemonActiveHarness />);
    });
    await flush();

    // 1. Daemon active + Current workspace selected first -> typing sends zero Managed requests (neither search nor list).
    await clickScope('Current workspace');
    const requestsBeforeTyping = postedBodies.length;
    await typeQuery('local-only-phrase');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS * 2,
      );
    });
    await flush();

    const carryingLocalPhrase = () =>
      postedBodies.filter(
        (req) =>
          req.body.query === 'local-only-phrase' ||
          req.body.titleQuery === 'local-only-phrase',
      );
    expect(postedBodies).toHaveLength(requestsBeforeTyping);
    expect(carryingLocalPhrase()).toHaveLength(0);

    // 2. Switching back to All workspaces without editing resumes immediately with the current text.
    await clickScope('All workspaces');
    await flush();

    expect(carryingLocalPhrase()).toHaveLength(1);
    expect(carryingLocalPhrase()[0]?.path).toMatch(/\/sessions\/search$/);
    expect(carryingLocalPhrase()[0]?.body).not.toHaveProperty('workspaceId');
    expect(carryingLocalPhrase()[0]?.body).not.toHaveProperty('unassignedOnly');
    expect(
      portal.querySelector('[data-managed-search-option="ms-cloud-1"]'),
    ).not.toBeNull();

    // 3. Pending debounced work is cancelled when switching from All to Current workspace.
    await typeQuery('pending-debounce-secret');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    await clickScope('Current workspace');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS * 2,
      );
    });
    await flush();
    expect(
      postedBodies.filter(
        (req) =>
          req.body.query === 'pending-debounce-secret' ||
          req.body.titleQuery === 'pending-debounce-secret',
      ),
    ).toHaveLength(0);

    // 4. An in-flight Managed request is aborted when switching to Current workspace.
    holdInflight = true;
    await clickScope('All workspaces');
    await flush();
    const inflightReq = postedBodies.find(
      (req) => req.body.query === 'pending-debounce-secret',
    );
    expect(inflightReq).toBeDefined();
    expect(inflightReq?.signal?.aborted).toBe(false);

    await clickScope('Current workspace');
    await flush();
    expect(inflightReq?.signal?.aborted).toBe(true);
    holdInflight = false;
    releaseInflight?.();
  });

  it('also suppresses titleSearch-only Managed providers when Current workspace selects Daemon', async () => {
    vi.useFakeTimers();

    const listSessions = vi.fn().mockResolvedValue({ sessions: [] });
    const titleOnlyProvider = {
      agentId: 'qwen-code',
      storageKey: 'http://title-only.test',
      titleSearch: true,
      listSessions,
      getSession: vi.fn(),
      createSession: vi.fn(),
      streamSession: vi.fn(),
    } as unknown as ManagedAgentProvider;

    function TitleOnlyHarness() {
      const [query, setQuery] = useState('');
      const [snapshot, setSnapshot] = useState<ManagedSidebarSnapshot>();
      return (
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSessionsPage
              managedAgentProvider={titleOnlyProvider}
              navigationTarget={navSlot}
              navigationActive={false}
              navigationSearch={query}
              interactive={false}
              onSelectSession={vi.fn()}
              onSidebarSnapshotChange={setSnapshot}
            />
            <SessionSearchDialog
              {...baseProps}
              client={undefined}
              initialSessions={[]}
              managedCandidates={snapshot?.searchCandidates}
              managedActive={false}
              onManagedSearchScopeChange={snapshot?.onSearchScopeChange}
              onQueryChange={setQuery}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>
      );
    }

    await act(async () => {
      root.render(<TitleOnlyHarness />);
    });
    await flush();

    await clickScope('Current workspace');
    await typeQuery('local-title-secret');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS * 2,
      );
    });
    await flush();

    expect(
      listSessions.mock.calls.filter(
        ([args]) => args?.titleQuery === 'local-title-secret',
      ),
    ).toHaveLength(0);

    await clickScope('All workspaces');
    await flush();
    expect(
      listSessions.mock.calls.filter(
        ([args]) => args?.titleQuery === 'local-title-secret',
      ),
    ).toHaveLength(1);
  });

  it('distinguishes unassigned-only Managed scope from All workspaces and applies unassignedOnly before the 50-hit limit', async () => {
    vi.useFakeTimers();

    const betaHits = Array.from({ length: 50 }, (_, index) => ({
      session: makeJavaSession(
        `beta-${index}`,
        `Beta unassigned-token #${index}`,
        'ws-beta',
        20_000 - index,
      ),
      match: { field: 'title' as const },
    }));
    const unassignedSession = makeJavaSession(
      'ms-unbound-body',
      'Unassigned scratchpad',
      undefined,
      5_000,
    );
    const unassignedHit = {
      session: unassignedSession,
      match: {
        field: 'content' as const,
        snippet: '…captured unassigned-token inside body…',
        matchStart: 10,
        matchEnd: 26,
        role: 'assistant' as const,
      },
    };
    const alphaHit = {
      session: makeJavaSession(
        'ms-alpha-1',
        'Alpha unassigned-token doc',
        'ws-alpha',
        6_000,
      ),
      match: { field: 'title' as const },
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
          if (body.unassignedOnly === true) {
            return jsonResponse({ data: [unassignedHit], truncated: false });
          }
          if (body.workspaceId === 'ws-alpha') {
            return jsonResponse({ data: [alphaHit], truncated: false });
          }
          return jsonResponse({ data: betaHits, truncated: true });
        }
        if (url.pathname.endsWith('/sessions/get')) {
          return jsonResponse(unassignedSession);
        }
        if (url.pathname.endsWith('/sessions/query')) {
          return jsonResponse({
            data: [betaHits[0]!.session],
            hasMore: false,
          });
        }
        if (url.pathname.endsWith('/user-messages/query')) {
          return jsonResponse({
            paused: false,
            messages: [],
            revision: 0,
          });
        }
        if (url.pathname.endsWith('/transcript/query')) {
          return jsonResponse({ items: [], hasMore: false });
        }
        if (url.pathname.endsWith('/workspaces/query')) {
          return jsonResponse({
            data: [
              { workspaceId: 'ws-alpha', displayName: 'Alpha' },
              { workspaceId: 'ws-beta', displayName: 'Beta' },
            ],
          });
        }
        return jsonResponse({ data: [] });
      },
    );

    const provider = createJavaManagedAgentProvider({
      baseUrl: 'http://managed.test',
      fetch: fetchMock as typeof fetch,
    });

    function UnassignedManagedHarness({
      sessionId,
      workspaceId,
    }: {
      sessionId?: string;
      workspaceId?: string;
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
              onSidebarSnapshotChange={setSnapshot}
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

    await act(async () => {
      root.render(<UnassignedManagedHarness sessionId="ms-unbound-body" />);
    });
    await flush();

    // Global page is filled by 50 Beta title matches.
    await typeQuery('unassigned-token');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS);
    });
    await flush();

    expect(searchBodies).toHaveLength(1);
    expect(searchBodies[0]).not.toHaveProperty('workspaceId');
    expect(searchBodies[0]).not.toHaveProperty('unassignedOnly');
    expect(
      portal.querySelector('[data-managed-search-option="ms-unbound-body"]'),
    ).toBeNull();

    // Switching to Current workspace without editing refetches with unassignedOnly: true.
    await clickScope('Current workspace');
    await flush();

    expect(searchBodies).toHaveLength(2);
    expect(searchBodies[1]).toMatchObject({
      query: 'unassigned-token',
      unassignedOnly: true,
      limit: 50,
    });
    expect(searchBodies[1]).not.toHaveProperty('workspaceId');
    const hitEl = portal.querySelector(
      '[data-managed-search-option="ms-unbound-body"]',
    );
    expect(hitEl).not.toBeNull();
    expect(
      hitEl?.querySelector('[data-managed-search-snippet] mark')?.textContent,
    ).toBe('unassigned-token');
    expect(portal.querySelector('[data-managed-search-truncated]')).toBeNull();

    // Switching back to All workspaces omits both unassignedOnly and workspaceId.
    await clickScope('All workspaces');
    await flush();

    expect(searchBodies).toHaveLength(3);
    expect(searchBodies[2]).not.toHaveProperty('unassignedOnly');
    expect(searchBodies[2]).not.toHaveProperty('workspaceId');

    // Switching from unassigned Current workspace to a bound workspace sends workspaceId without unassignedOnly.
    await clickScope('Current workspace');
    await flush();
    expect(searchBodies).toHaveLength(4);
    expect(searchBodies[3]?.unassignedOnly).toBe(true);

    await act(async () => {
      root.render(<UnassignedManagedHarness workspaceId="ws-alpha" />);
    });
    await flush();

    expect(searchBodies).toHaveLength(5);
    expect(searchBodies[4]).toMatchObject({
      query: 'unassigned-token',
      workspaceId: 'ws-alpha',
    });
    expect(searchBodies[4]).not.toHaveProperty('unassignedOnly');
    expect(
      portal.querySelector('[data-managed-search-option="ms-alpha-1"]'),
    ).not.toBeNull();
  });
});
