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
  DaemonSessionListPage,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  getSessionCatalogStore,
  type SessionCatalogQuery,
} from '../../session-catalog/session-catalog-store';
import { useClosedActivityAttention } from './use-closed-activity-attention';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const waitingSession: DaemonSessionSummary = {
  sessionId: 'collapsed-waiting',
  workspaceCwd: '/work/collapsed',
  isWaitingForPermission: true,
};

interface ProbeOptions {
  workspaceCwds?: readonly string[];
  activityEnabled?: boolean;
  activityOpen?: boolean;
  liveStateEnabled: boolean;
}

describe('useClosedActivityAttention', () => {
  let root: Root;
  let listSessionsByCwd: ReturnType<typeof vi.fn>;
  let client: DaemonClient;
  let sessions: readonly DaemonSessionSummary[];

  beforeEach(() => {
    listSessionsByCwd = vi.fn(async (cwd: string) => ({
      sessions: cwd === '/work/collapsed' ? [waitingSession] : [],
    }));
    client = {
      workspaceByCwd: (cwd: string) => ({
        listWorkspaceSessionsPage: (options: unknown) =>
          listSessionsByCwd(cwd, options),
      }),
    } as unknown as DaemonClient;
    sessions = [];
    root = createRoot(document.body.appendChild(document.createElement('div')));
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
  });

  function Probe({
    workspaceCwds = ['/work/collapsed'],
    activityEnabled = true,
    activityOpen = false,
    liveStateEnabled,
  }: ProbeOptions) {
    sessions = useClosedActivityAttention({
      client,
      workspaceCwds,
      activityEnabled,
      activityOpen,
      liveStateEnabled,
      recencySortSupported: true,
    });
    return null;
  }

  it('keeps an unfiltered collapsed legacy workspace observable', async () => {
    await act(async () => {
      root.render(<Probe liveStateEnabled={false} />);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(sessions).toContain(waitingSession);
    expect(listSessionsByCwd).toHaveBeenCalledTimes(1);
    expect(listSessionsByCwd).toHaveBeenCalledWith(
      '/work/collapsed',
      expect.objectContaining({ pageSize: 100 }),
    );
    expect(listSessionsByCwd.mock.calls[0]?.[1]).not.toHaveProperty(
      'sourceType',
    );

    await act(async () => {
      root.render(<Probe liveStateEnabled={false} />);
      await Promise.resolve();
    });
    expect(listSessionsByCwd).toHaveBeenCalledTimes(1);
  });

  it('subscribes nothing on live-state daemons when no unloaded session needs attention', async () => {
    const store = getSessionCatalogStore(client);
    const releaseA = store.retainWorkspaceLiveState('/work/idle');
    const releaseB = store.retainWorkspaceLiveState('/work/collapsed');
    store.applyLiveState('/work/idle', []);
    store.applyLiveState('/work/collapsed', [
      {
        sessionId: 'running-only',
        clientCount: 1,
        hasActivePrompt: true,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
      },
    ]);

    await act(async () => {
      root.render(
        <Probe
          workspaceCwds={['/work/idle', '/work/collapsed']}
          liveStateEnabled
        />,
      );
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(sessions).toEqual([]);
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work/idle')).toBe(false);
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work/collapsed')).toBe(
      false,
    );
    expect(listSessionsByCwd).not.toHaveBeenCalled();

    releaseA();
    releaseB();
  });

  it('skips the compatibility root when the live attention session is already in a loaded catalog page', async () => {
    const store = getSessionCatalogStore(client);
    const activeQuery: SessionCatalogQuery = {
      routeKind: 'qualified',
      workspaceCwd: '/work/collapsed',
      options: {
        pageSize: 1000,
        archiveState: 'active',
        sortBy: 'recencyAt',
        view: 'organized',
        group: 'all',
        sourceType: 'default',
      },
    };
    const unsubscribe = store.subscribe(activeQuery, () => undefined);
    const release = store.retainWorkspaceLiveState('/work/collapsed');
    listSessionsByCwd.mockResolvedValueOnce({
      sessions: [waitingSession],
    } satisfies DaemonSessionListPage);
    store.commitWorkspaceRefresh(
      await store.stageWorkspaceRefresh('/work/collapsed'),
    );
    listSessionsByCwd.mockClear();

    store.applyLiveState('/work/collapsed', [
      {
        sessionId: waitingSession.sessionId,
        clientCount: 0,
        hasActivePrompt: false,
        isWaitingForPermission: true,
        isWaitingForUserQuestion: false,
      },
    ]);

    await act(async () => {
      root.render(<Probe liveStateEnabled />);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(sessions).toEqual([]);
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work/collapsed')).toBe(
      false,
    );
    expect(listSessionsByCwd).not.toHaveBeenCalled();

    release();
    unsubscribe();
  });

  it('loads the unfiltered root only for a workspace with an unloaded live attention session after its active page settles', async () => {
    const store = getSessionCatalogStore(client);
    const activeQuery: SessionCatalogQuery = {
      routeKind: 'qualified',
      workspaceCwd: '/work/collapsed',
      options: {
        pageSize: 1000,
        archiveState: 'active',
        sortBy: 'recencyAt',
        view: 'organized',
        group: 'all',
        sourceType: 'default',
      },
    };
    const unsubscribe = store.subscribe(activeQuery, () => undefined);
    const releaseIdle = store.retainWorkspaceLiveState('/work/idle');
    const releaseCollapsed = store.retainWorkspaceLiveState('/work/collapsed');

    // Live state reports an attention session while the filtered active page
    // is still loading: wait rather than racing the first render.
    store.applyLiveState('/work/idle', []);
    store.applyLiveState('/work/collapsed', [
      {
        sessionId: waitingSession.sessionId,
        clientCount: 0,
        hasActivePrompt: false,
        isWaitingForPermission: true,
        isWaitingForUserQuestion: false,
      },
    ]);

    await act(async () => {
      root.render(
        <Probe
          workspaceCwds={['/work/idle', '/work/collapsed']}
          liveStateEnabled
        />,
      );
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work/collapsed')).toBe(
      false,
    );
    expect(listSessionsByCwd).not.toHaveBeenCalled();

    // Filtered active page settles without the excluded channel session.
    listSessionsByCwd.mockResolvedValueOnce({ sessions: [] });
    await act(async () => {
      store.commitWorkspaceRefresh(
        await store.stageWorkspaceRefresh('/work/collapsed'),
      );
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });

    // Only /work/collapsed requests a live-state refresh for the compat root;
    // /work/idle stays untouched.
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work/idle')).toBe(false);
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work/collapsed')).toBe(
      true,
    );

    // Next reconcile stages both the filtered active page and the unfiltered
    // compat root; once committed, the compat root stays subscribed cleanly.
    listSessionsByCwd.mockImplementation(
      async (_cwd: string, options: { sourceType?: string }) => ({
        sessions: options?.sourceType === 'default' ? [] : [waitingSession],
      }),
    );
    await act(async () => {
      store.commitWorkspaceRefresh(
        await store.stageWorkspaceRefresh('/work/collapsed'),
      );
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(sessions).toEqual([waitingSession]);

    // Clearing attention in live state drops the compatibility subscription.
    await act(async () => {
      store.applyLiveState('/work/collapsed', []);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(sessions).toEqual([]);

    releaseIdle();
    releaseCollapsed();
    unsubscribe();
  });

  it.each([
    [
      'user question',
      {
        sessionId: 'q-1',
        clientCount: 0,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: true,
      },
    ],
    [
      'turn error',
      {
        sessionId: 'e-1',
        clientCount: 0,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        hasTurnError: true,
      },
    ],
  ])(
    'arms the compatibility root after a pending active page errors when live state reports a %s',
    async (_label, liveSession) => {
      const store = getSessionCatalogStore(client);
      const activeQuery: SessionCatalogQuery = {
        routeKind: 'qualified',
        workspaceCwd: '/work/collapsed',
        options: {
          pageSize: 1000,
          archiveState: 'active',
          sortBy: 'recencyAt',
          view: 'organized',
          group: 'all',
          sourceType: 'default',
        },
      };
      const unsubscribe = store.subscribe(activeQuery, () => undefined);
      const release = store.retainWorkspaceLiveState('/work/collapsed');
      store.applyLiveState('/work/collapsed', [liveSession]);

      await act(async () => {
        root.render(<Probe liveStateEnabled />);
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      });
      expect(store.hasWorkspaceLiveStateRefreshRequest('/work/collapsed')).toBe(
        false,
      );

      // Active page fails during reconcile: error notification must unblock
      // the compatibility root instead of leaving it waiting forever.
      listSessionsByCwd.mockRejectedValueOnce(new Error('active page failed'));
      await act(async () => {
        await expect(
          store.stageWorkspaceRefresh('/work/collapsed'),
        ).rejects.toThrow('active page failed');
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      });
      expect(store.hasWorkspaceLiveStateRefreshRequest('/work/collapsed')).toBe(
        true,
      );

      release();
      unsubscribe();
    },
  );

  it('drops foreign-workspace and archived rows from compatibility pages', async () => {
    listSessionsByCwd.mockResolvedValue({
      sessions: [
        {
          sessionId: 'foreign-waiting',
          workspaceCwd: '/work/hidden-elsewhere',
          isWaitingForPermission: true,
        },
        {
          sessionId: 'archived-waiting',
          workspaceCwd: '/work/collapsed',
          isArchived: true,
          isWaitingForPermission: true,
        },
        waitingSession,
      ],
    });
    await act(async () => {
      root.render(<Probe liveStateEnabled={false} />);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(sessions).toEqual([waitingSession]);
  });

  it('subscribes nothing when activity is disabled', async () => {
    await act(async () => {
      root.render(<Probe activityEnabled={false} liveStateEnabled={false} />);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(sessions).toEqual([]);
    expect(listSessionsByCwd).not.toHaveBeenCalled();
  });

  it('unloads the compatibility source when Activity opens', async () => {
    await act(async () => {
      root.render(<Probe liveStateEnabled={false} activityOpen />);
      await Promise.resolve();
    });
    expect(listSessionsByCwd).not.toHaveBeenCalled();
  });
});
