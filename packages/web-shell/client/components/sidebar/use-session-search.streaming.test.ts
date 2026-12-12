/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  useSessionSearch,
  type UseSessionSearchOptions,
} from './use-session-search';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function session(id: string, workspaceCwd = '/a'): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd,
    displayName: `Chat ${id}`,
    updatedAt: '2026-04-01T00:00:00.000Z',
  };
}

function streamOf(events: unknown[]) {
  return (async function* () {
    for (const event of events) yield event;
  })();
}

let root: Root;
let container: HTMLDivElement;
let result: ReturnType<typeof useSessionSearch>;
let listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
let searchWorkspaceSessions: ReturnType<typeof vi.fn>;
let searchSessionsStream: ReturnType<typeof vi.fn>;
let client: DaemonClient;
let defaults: UseSessionSearchOptions;

function Harness({ props }: { props: UseSessionSearchOptions }) {
  result = useSessionSearch(props);
  return null;
}

async function render(overrides: Partial<UseSessionSearchOptions> = {}) {
  await act(async () =>
    root.render(
      createElement(Harness, { props: { ...defaults, ...overrides } }),
    ),
  );
}

async function advance(ms = 350) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('useSessionSearch streaming & legacy progress contracts', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    listWorkspaceSessionsPage = vi.fn().mockResolvedValue({ sessions: [] });
    searchWorkspaceSessions = vi.fn().mockResolvedValue({ results: [] });
    searchSessionsStream = vi.fn();
    client = {
      listWorkspaceSessionsPage,
      searchWorkspaceSessions,
      searchSessionsStream,
      workspaceByCwd: (cwd: string) => ({
        listWorkspaceSessionsPage: (options?: unknown, opts?: unknown) =>
          listWorkspaceSessionsPage(cwd, options, opts),
      }),
    } as unknown as DaemonClient;
    defaults = {
      client,
      query: '',
      initialSessions: [],
      workspaces: [
        { cwd: '/a', displayName: 'Alpha' },
        { cwd: '/b', displayName: 'Beta' },
      ],
      includeStandalone: false,
      organizationEnabled: true,
      qualified: true,
      catalogKey: 'initial',
    };
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('forwards sourceType to searchSessionsStream when source is selected and omits it otherwise', async () => {
    searchSessionsStream.mockImplementation(
      () =>
        streamOf([
          { type: 'start', v: 1, totalWorkspaces: 2, workspaces: [] },
          { type: 'done', v: 1 },
        ]) as ReturnType<DaemonClient['searchSessionsStream']>,
    );

    await render({
      query: 'needle',
      streamingSupported: true,
      source: 'default',
    });
    await advance();
    expect(searchSessionsStream.mock.calls[0]?.[0]).toEqual({
      q: 'needle',
      workspaces: ['/a', '/b'],
      sourceType: 'default',
    });

    await render({
      query: 'other',
      streamingSupported: true,
      source: undefined,
    });
    await advance();
    expect(searchSessionsStream.mock.calls[1]?.[0]).toEqual({
      q: 'other',
      workspaces: ['/a', '/b'],
    });
  });

  it.each([
    [
      'stream-level error frame',
      [
        { type: 'start', v: 1, totalWorkspaces: 1, workspaces: [] },
        {
          type: 'error',
          v: 1,
          status: 500,
          code: 'session_search_failed',
          message: 'boom',
        },
      ],
    ],
    [
      'per-workspace error frame',
      [
        { type: 'start', v: 1, totalWorkspaces: 1, workspaces: [] },
        {
          type: 'workspace_done',
          v: 1,
          workspaceCwd: '/a',
          error: { code: 'session_search_incomplete', message: 'truncated' },
        },
        { type: 'done', v: 1 },
      ],
    ],
  ])('sets failed on a %s', async (_label, events) => {
    searchSessionsStream.mockImplementation(
      () =>
        streamOf(events) as ReturnType<DaemonClient['searchSessionsStream']>,
    );
    await render({ query: 'needle', streamingSupported: true });
    await advance();
    expect(result.failed).toBe(true);
    expect(result.loading).toBe(false);
  });

  it('transitions legacy progress from metadata to content while content search is still running', async () => {
    let finishContentA!: (value: { results: unknown[] }) => void;
    let finishContentB!: (value: { results: unknown[] }) => void;
    listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [session('s1')],
    });
    searchWorkspaceSessions.mockImplementation((cwd: string) => {
      return new Promise((resolve) => {
        if (cwd === '/a') finishContentA = resolve;
        else finishContentB = resolve;
      });
    });

    await render({ query: 'needle', streamingSupported: false });
    await advance();

    // Both metadata crawls finished, but content searches are still pending:
    // progress must report the content stage at 0/2 rather than 2/2 metadata.
    expect(result.loading).toBe(true);
    expect(result.progress?.stage).toBe('content');
    expect(result.progress?.completedWorkspaces).toBe(0);
    expect(result.progress?.totalWorkspaces).toBe(2);

    await act(async () => {
      finishContentA({ results: [] });
      await Promise.resolve();
    });
    expect(result.progress?.stage).toBe('content');
    expect(result.progress?.completedWorkspaces).toBe(1);

    await act(async () => {
      finishContentB({ results: [] });
      await Promise.resolve();
    });
    expect(result.loading).toBe(false);
    expect(result.progress?.completedWorkspaces).toBe(2);
  });
});
