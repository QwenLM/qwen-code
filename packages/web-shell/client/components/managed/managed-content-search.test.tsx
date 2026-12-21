// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ThemeProvider } from '../../themeContext';
import { SessionSearchDialog } from '../sidebar/SessionSearchDialog';
import {
  JavaManagedAgentHttpError,
  type JavaAgentSession,
} from './java-managed-agent-client';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import type {
  ManagedAgentSessionSummary,
  ManagedSessionSearchMatch,
} from './managed-agent-provider';
import {
  computeManagedStandaloneSearchItems,
  ManagedStandaloneSearchResults,
} from './ManagedStandaloneSearchResults';
import { ManagedStandaloneSidebar } from './ManagedStandaloneSidebar';

function javaSession(
  sessionId: string,
  title: string,
  workspaceId?: string,
): JavaAgentSession {
  return {
    sessionId,
    title,
    agentId: 'qwen-code',
    status: 'active',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_050_000,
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

function summary(
  sessionId: string,
  title: string,
  workspaceId?: string,
): ManagedAgentSessionSummary {
  return {
    sessionId,
    title,
    agentId: 'qwen-code',
    phase: 'idle',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_050_000,
    lastEventId: 2,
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

describe('Managed full-text content search (B2-S2)', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    container?.remove();
    root = null;
    container = null;
    vi.restoreAllMocks();
  });

  function mount(node: React.ReactElement) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ThemeProvider>{node}</ThemeProvider>
        </I18nProvider>,
      );
    });
    return container;
  }

  it('calls /sessions/search and maps title + content snippet offsets + truncated flag', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        requests.push({ url, body });
        return jsonResponse({
          data: [
            {
              session: javaSession(
                'ms-title',
                'Kubernetes cluster setup',
                'ws-ops',
              ),
              match: {
                field: 'title',
                snippet: null,
                matchStart: null,
                matchEnd: null,
                role: null,
              },
            },
            {
              session: javaSession('ms-body', 'Weekly triage', 'ws-ops'),
              match: {
                field: 'content',
                snippet: '…Please inspect Kubernetes pod eviction metrics.',
                matchStart: 16,
                matchEnd: 26,
                role: 'assistant',
              },
            },
          ],
          truncated: true,
        });
      },
    );

    const provider = createJavaManagedAgentProvider({
      baseUrl: 'http://managed.test',
      fetch: fetchMock as typeof fetch,
    });
    expect(provider.contentSearch).toBe(true);

    const result = await provider.searchSessions!({
      clientId: 'client-1',
      query: 'kubernetes',
      archiveState: 'unarchived',
      workspaceId: 'ws-ops',
      limit: 20,
    });

    expect(requests).toEqual([
      {
        url: 'http://managed.test/api/agent/web-shell/v1/sessions/search',
        body: {
          query: 'kubernetes',
          archiveState: 'unarchived',
          workspaceId: 'ws-ops',
          limit: 20,
        },
      },
    ]);
    expect(result.truncated).toBe(true);
    expect(result.hits).toHaveLength(2);
    expect(result.hits[0]!.match).toEqual({ field: 'title' });
    expect(result.hits[1]!.session.sessionId).toBe('ms-body');
    expect(result.hits[1]!.match).toEqual({
      field: 'content',
      snippet: '…Please inspect Kubernetes pod eviction metrics.',
      matchStart: 16,
      matchEnd: 26,
      role: 'assistant',
    });
  });

  it.each([404, 405, 501])(
    'falls back to /sessions/query on %i and caches unsupported state per provider',
    async (status) => {
      const calledPaths: string[] = [];
      const fetchMock = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(
            typeof input === 'string' ? input : input.toString(),
          );
          calledPaths.push(url.pathname);
          if (url.pathname.endsWith('/sessions/search')) {
            return jsonResponse(
              { error: { code: 'not_found', message: 'No route' } },
              status,
            );
          }
          const body = init?.body ? JSON.parse(String(init.body)) : {};
          expect(body.titleQuery).toBe('billing');
          return jsonResponse({
            data: [
              javaSession('ms-1', 'Billing retry', 'ws-a'),
              javaSession('ms-2', 'Billing audit', 'ws-b'),
            ],
            hasMore: true,
            nextCursor: 'next-1',
          });
        },
      );

      const provider = createJavaManagedAgentProvider({
        baseUrl: 'http://old-server.test',
        fetch: fetchMock as typeof fetch,
      });

      const first = await provider.searchSessions!({
        clientId: 'client-1',
        query: 'billing',
        workspaceId: 'ws-b',
        limit: 20,
      });
      expect(first.truncated).toBe(true);
      expect(first.hits.map((h) => h.session.sessionId)).toEqual(['ms-2']);
      expect(first.hits[0]!.match).toEqual({ field: 'title' });

      const second = await provider.searchSessions!({
        clientId: 'client-1',
        query: 'billing',
        limit: 20,
      });
      expect(second.hits.map((h) => h.session.sessionId)).toEqual([
        'ms-1',
        'ms-2',
      ]);
      // Second call skips /sessions/search completely after unsupported status was cached.
      expect(calledPaths).toEqual([
        '/api/agent/web-shell/v1/sessions/search',
        '/api/agent/web-shell/v1/sessions/query',
        '/api/agent/web-shell/v1/sessions/query',
      ]);
    },
  );

  it('rethrows non-fallback HTTP 500 errors without disabling future content searches', async () => {
    let attempts = 0;
    const fetchMock = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        return jsonResponse(
          { error: { code: 'internal_error', message: 'boom' } },
          500,
        );
      }
      return jsonResponse({ data: [], truncated: false });
    });

    const provider = createJavaManagedAgentProvider({
      baseUrl: 'http://managed.test',
      fetch: fetchMock as typeof fetch,
    });

    await expect(
      provider.searchSessions!({ clientId: 'c', query: 'abc' }),
    ).rejects.toBeInstanceOf(JavaManagedAgentHttpError);

    const retry = await provider.searchSessions!({
      clientId: 'c',
      query: 'abc',
    });
    expect(retry).toEqual({ hits: [], truncated: false });
    expect(attempts).toBe(2);
  });

  it('renders Managed content snippets with exact highlight offsets and truncated notice in dual-mode SessionSearchDialog', () => {
    mount(
      <SessionSearchDialog
        client={undefined}
        workspaces={[]}
        initialSessions={[]}
        includeStandalone={false}
        organizationEnabled={false}
        qualified={false}
        catalogKey="k1"
        onClose={() => {}}
        onSelect={() => {}}
        restoreFocus={null}
        onQueryChange={() => {}}
        managedTruncated
        managedCandidates={[
          {
            sessionId: 'ms-content-only',
            title: 'Weekly sync',
            workspaceId: 'ws-ops',
            workspaceLabel: 'Ops Cluster',
            snippet: '…Please inspect Kubernetes pod eviction metrics.',
            matchStart: 16,
            matchEnd: 26,
            matchRole: 'assistant',
            onSelect: () => {},
          },
        ]}
      />,
    );

    const input = document.body.querySelector<HTMLInputElement>(
      'input[role="combobox"], input[type="search"], input',
    )!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(input, 'kubernetes');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const option = document.body.querySelector(
      '[data-managed-search-option="ms-content-only"]',
    );
    expect(option).not.toBeNull();
    const snippetEl = option!.querySelector('[data-managed-search-snippet]');
    expect(snippetEl?.textContent).toBe(
      '…Please inspect Kubernetes pod eviction metrics.',
    );
    expect(snippetEl?.querySelector('mark')?.textContent).toBe('Kubernetes');
    expect(document.body.textContent).toContain(
      'Showing top matches. Refine your search to see more.',
    );
    expect(document.body.textContent).not.toContain(
      'Only the 200 most recent sessions per workspace are searched.',
    );

    // Clearing query suppresses the truncation notice.
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(input, '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.body.textContent).not.toContain(
      'Showing top matches. Refine your search to see more.',
    );
  });

  it('renders content snippet highlights, truncated banner, and Search sessions label in standalone Managed search', () => {
    const matches = new Map<string, ManagedSessionSearchMatch>([
      [
        'ms-body-1',
        {
          field: 'content',
          snippet: 'Checked CanaryDeployment rollback plan',
          matchStart: 8,
          matchEnd: 24,
          role: 'user',
        },
      ],
    ]);
    const items = computeManagedStandaloneSearchItems({
      query: 'canarydeployment',
      sessions: [summary('ms-body-1', 'Release checklist', 'ws-prod')],
      unfilteredSessions: [summary('ms-other', 'Unrelated task', 'ws-prod')],
      settledQuery: 'canarydeployment',
      workspaceLabelMap: new Map([['ws-prod', 'Prod']]),
      searchMatches: matches,
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.snippet).toBe('Checked CanaryDeployment rollback plan');

    mount(
      <ManagedStandaloneSidebar
        navigation={<nav />}
        busy={false}
        onNew={() => {}}
        onRefresh={() => {}}
        query="canarydeployment"
        onSearch={() => {}}
        loading={false}
        open
        onOpenChange={() => {}}
        searchSessions={[summary('ms-body-1', 'Release checklist', 'ws-prod')]}
        unfilteredSessions={[summary('ms-other', 'Unrelated task', 'ws-prod')]}
        settledSearchQuery="canarydeployment"
        searchMatches={matches}
        searchTruncated
        contentSearch
        workspaceLabelMap={new Map([['ws-prod', 'Prod']])}
      >
        <div />
      </ManagedStandaloneSidebar>,
    );

    expect(
      document.body.querySelector('[aria-label="Search sessions"]'),
    ).not.toBeNull();
    const snippet = document.body.querySelector(
      '[data-managed-search-snippet]',
    );
    expect(snippet?.textContent).toBe('Checked CanaryDeployment rollback plan');
    expect(snippet?.querySelector('mark')?.textContent).toBe(
      'CanaryDeployment',
    );
    expect(
      document.body.querySelector('[data-managed-search-truncated]'),
    ).not.toBeNull();
  });

  it('keeps ManagedStandaloneSearchResults fallback HighlightMatch working when matchStart/End are omitted', () => {
    const host = mount(
      <ManagedStandaloneSearchResults
        listId="list-1"
        query="eviction"
        items={[
          {
            session: summary('ms-2', 'Ops check'),
            title: 'Ops check',
            running: false,
            snippet: 'Pod eviction alert fired',
          },
        ]}
        activeIndex={0}
        keyboardMode={false}
        loading={false}
        onActiveIndexChange={() => {}}
        onSelectItem={() => {}}
      />,
    );
    const mark = host.querySelector('[data-managed-search-snippet] mark');
    expect(mark?.textContent).toBe('eviction');
  });
});
