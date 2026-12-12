// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionListPageOptions,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { useSidebarSecondaryCatalogs } from './use-sidebar-secondary-catalogs';
import { selectSecondaryPinnedWorkspaceCwds } from './sidebar-workspace-priority';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const CWDS = ['/work/zeta', '/work/mid', '/work/alpha'];

interface Recorded {
  cwd: string;
  options: DaemonSessionListPageOptions;
}

function makeSession(
  cwd: string,
  id: string,
  extra: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: cwd,
    displayName: id,
    updatedAt: '2026-12-11T10:00:00.000Z',
    ...extra,
  };
}

/**
 * Drives the real SessionCatalogStore (no hook mocks): only the daemon client
 * is stubbed, so subscription, queueing and snapshot fan-out are exercised.
 */
function createHarness({
  truncatedCwds = [] as string[],
  failingCwds = [] as string[],
  pinnedByCwd = {} as Record<string, DaemonSessionSummary[]>,
}) {
  const calls: Recorded[] = [];
  const client = {
    workspaceByCwd: (cwd: string) => ({
      listWorkspaceSessionsPage: async (
        options: DaemonSessionListPageOptions,
      ) => {
        calls.push({ cwd, options });
        if (failingCwds.includes(cwd) && options.group !== 'pinned') {
          throw new Error('active page unavailable');
        }
        if (options.group === 'pinned') {
          return { sessions: pinnedByCwd[cwd] ?? [] };
        }
        return {
          sessions: [makeSession(cwd, `${cwd}-active`)],
          ...(truncatedCwds.includes(cwd) ? { nextCursor: 'more' } : {}),
        };
      },
      listSessionGroups: async () => ({ groups: [], colorOptions: [] }),
      getSessionsLiveState: async () => ({
        v: 1,
        catalogVersion: { generation: 'g', revision: 1 },
        sessions: [],
      }),
    }),
    getSessionsLiveState: async ({ workspaces }: { workspaces: string[] }) => ({
      workspaces: workspaces.map((cwd) => ({
        workspace: cwd,
        cwd,
        v: 1,
        catalogVersion: { generation: 'g', revision: 1 },
        sessions: [],
      })),
    }),
    // The reconcile reads a confirming live-state snapshot before it commits
    // the staged catalog pages; without it no active page ever lands.
    getWorkspaceSessionLiveState: async () => ({
      v: 1,
      catalogVersion: { generation: 'g', revision: 1 },
      sessions: [],
    }),
  } as unknown as DaemonClient;
  return { client, calls };
}

const WORKSPACES: DaemonWorkspaceCapability[] = CWDS.map((cwd, index) => ({
  id: `ws-${index}`,
  cwd,
  primary: false,
  trusted: true,
  removable: true,
}));

let container: HTMLDivElement;
let root: Root;
let latest: ReturnType<typeof useSidebarSecondaryCatalogs> | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  latest = undefined;
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  container.remove();
  window.localStorage.clear();
});

async function renderHook(
  client: DaemonClient,
  overrides: {
    selectedSessionSource?: 'default' | 'channel';
    liveStateEnabled?: boolean;
    extraUncoveredCwd?: string;
  } = {},
) {
  const liveStateEnabled = overrides.liveStateEnabled ?? true;
  function Probe() {
    latest = useSidebarSecondaryCatalogs({
      client,
      displayedWorkspaces: WORKSPACES,
      liveStateWorkspaceCwdSet: new Set(CWDS),
      workspaceOrder: CWDS,
      primaryWorkspaceCwd: undefined,
      primaryExpanded: true,
      secondaryExpanded: {},
      activeWorkspaceCwds: [],
      workspaceSessionLiveStateEnabled: liveStateEnabled,
      workspaceSessionLiveStateBatchSupported: true,
      sessionLiveStatePollIntervalMs: 1_000,
      organizationEnabled: true,
      channelGroupingEnabled: false,
      secondaryWorkspaceCwds: overrides.extraUncoveredCwd
        ? [...CWDS, overrides.extraUncoveredCwd]
        : CWDS,
      sessionSort: 'recencyAt',
      sessionSortSupported: true,
      selectedSessionSource: overrides.selectedSessionSource,
      sessionCatalogRequestsEnabled: true,
      statusSurfaceHidden: false,
      secondaryWorkspaceSessionLiveStateEnabled: liveStateEnabled,
      onCatalogVersionChange: () => undefined,
    });
    return null;
  }
  await act(async () => {
    root.render(<Probe />);
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  });
  // The live-state poll interval is clamped to >=1s, and a pinned entry armed
  // after a reconcile commits is picked up by the next poll. Advance real
  // scheduled time instead of guessing a microtask count.
  for (let i = 0; i < 12; i += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
  }
}

const pinnedCalls = (calls: Recorded[]) =>
  calls.filter((call) => call.options.group === 'pinned');

describe('useSidebarSecondaryCatalogs pinned subscription attribution', () => {
  it('subscribes a pinned page only for the truncated workspace and attributes it to that workspace cwd', async () => {
    const { client, calls } = createHarness({
      truncatedCwds: ['/work/mid'],
      pinnedByCwd: {
        '/work/mid': [
          makeSession('/work/mid', 'mid-pinned', { isPinned: true }),
        ],
      },
    });
    await renderHook(client);

    expect(pinnedCalls(calls).map((call) => call.cwd)).toEqual(['/work/mid']);
    expect(latest?.secondaryPinnedSessions.map((s) => s.sessionId)).toEqual([
      'mid-pinned',
    ]);
    // Active queries stay 1:1 with the workspace list, in the same order.
    expect(latest?.secondaryActiveQueries.map((q) => q.workspaceCwd)).toEqual(
      CWDS,
    );
    expect(latest?.secondaryActiveSnapshots).toHaveLength(CWDS.length);
  });

  it('issues no pinned request when no active page is truncated (negative control)', async () => {
    const { client, calls } = createHarness({ truncatedCwds: [] });
    await renderHook(client);

    expect(pinnedCalls(calls)).toEqual([]);
    expect(latest?.secondaryPinnedSessions).toEqual([]);
  });

  it('keeps every truncated workspace attributed to its own cwd when several are truncated', async () => {
    const { client, calls } = createHarness({
      truncatedCwds: ['/work/zeta', '/work/alpha'],
      pinnedByCwd: {
        '/work/zeta': [
          makeSession('/work/zeta', 'zeta-pinned', { isPinned: true }),
        ],
        '/work/alpha': [
          makeSession('/work/alpha', 'alpha-pinned', { isPinned: true }),
        ],
      },
    });
    await renderHook(client);

    expect(pinnedCalls(calls).map((call) => call.cwd)).toEqual([
      '/work/zeta',
      '/work/alpha',
    ]);
    expect(
      latest?.secondaryPinnedSessions.map((s) => [s.workspaceCwd, s.sessionId]),
    ).toEqual([
      ['/work/zeta', 'zeta-pinned'],
      ['/work/alpha', 'alpha-pinned'],
    ]);
  });

  it('does not subscribe pinned pages for the Channel source even when a page is truncated', async () => {
    const { client, calls } = createHarness({
      truncatedCwds: ['/work/mid'],
      pinnedByCwd: {
        '/work/mid': [
          makeSession('/work/mid', 'mid-pinned', { isPinned: true }),
        ],
      },
    });
    await renderHook(client, { selectedSessionSource: 'channel' });

    expect(pinnedCalls(calls)).toEqual([]);
    expect(latest?.secondaryPinnedSessions).toEqual([]);
    expect(latest?.secondaryActiveSnapshots).toHaveLength(CWDS.length);
  });

  it('still dedupes covered workspaces when the sidebar also lists an uncovered Live Conversations entry', async () => {
    const { client, calls } = createHarness({
      truncatedCwds: ['/work/mid'],
      pinnedByCwd: {
        '/work/mid': [
          makeSession('/work/mid', 'mid-pinned', { isPinned: true }),
        ],
      },
    });
    await renderHook(client, { extraUncoveredCwd: '/conversations' });

    // The uncovered entry keeps its own pinned page; the covered, untruncated
    // workspaces must not be dragged back into the legacy per-workspace fetch.
    expect(
      pinnedCalls(calls)
        .map((call) => call.cwd)
        .sort(),
    ).toEqual(['/conversations', '/work/mid']);
  });

  it('selects only the failed covered workspace for pinned recovery, without implying delivery while its refresh is failing', async () => {
    const { client } = createHarness({ failingCwds: ['/work/mid'] });
    await renderHook(client);

    const selected = selectSecondaryPinnedWorkspaceCwds(
      latest!.secondaryActiveQueries,
      latest!.secondaryActiveSnapshots,
      new Set(CWDS),
    );
    expect(selected).toEqual(['/work/mid']);
    expect(latest?.secondaryActiveSnapshots[1]?.error).toBeDefined();
    expect(latest?.secondaryActiveSnapshots[0]?.error).toBeUndefined();
    expect(latest?.secondaryActiveSnapshots[2]?.error).toBeUndefined();
  });

  it('keeps the legacy pinned subscription for every workspace when live-state is unavailable', async () => {
    const { client, calls } = createHarness({ truncatedCwds: [] });
    await renderHook(client, { liveStateEnabled: false });

    expect(pinnedCalls(calls).map((call) => call.cwd)).toEqual(CWDS);
  });
});
