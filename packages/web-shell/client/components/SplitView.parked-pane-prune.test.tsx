// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/* eslint-disable @typescript-eslint/no-explicit-any */
// Per-pane terminal answers, split out of the oversized SplitView suite with
// the same mock seams it uses: a pane prunes when its own provider parked on
// a terminal answer or the settled catalog page proves the session is gone.
let connectionState: any;
let sessionsState: any[];
// Sessions per secondary workspace cwd, keyed by cwd — drives the
// workspace-locked branch of the mocked `useScopedSessions`.
let otherWorkspaceSessions: Record<string, any[]>;
// Stable client object (assigned once per test) so the prune effect, which
// depends on its identity, doesn't re-fire on every render.
let workspaceClient: {
  getStandaloneSession: ReturnType<typeof vi.fn>;
};
const parkedStates = {
  archived: { errorStatus: 409, sessionArchived: true },
  closed: { userClosedSession: true },
  missing: { errorStatus: 404, missingSession: true },
};
let parked: Map<string, keyof typeof parkedStates>;
const PaneSessionContext = React.createContext<string | undefined>(undefined);

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: (props: any) => (
    <PaneSessionContext.Provider value={props.sessionId}>
      <div
        data-session={props.sessionId}
        data-workspace={props.workspaceCwd}
      >
        {props.children}
      </div>
    </PaneSessionContext.Provider>
  ),
  useConnection: () => connectionState,
  useWorkspace: () => ({
    client: workspaceClient,
    capabilities: connectionState.capabilities,
    workspaceCwd: connectionState.workspaceCwd,
  }),
  // Per-pane connection state: a test parks a pane on the daemon's terminal
  // answer (archived / closed / missing) and re-renders.
  useSession: () => {
    const sessionId = React.useContext(PaneSessionContext);
    const reason = sessionId && parked.get(sessionId);
    if (reason) {
      return {
        connection: { status: 'disconnected', ...parkedStates[reason] },
      };
    }
    return { connection: { status: 'connected', sessionId, error: undefined } };
  },
  useSessions: () => ({ sessions: sessionsState, reload: async () => [] }),
}));

// Catalog-store push simulator: once the primary list has settled, a test can
// push an updated page (the daemon invalidation after an archive/delete) and
// every mounted hook re-renders with it.
let pushSettledPrimarySessions: ((next: any[]) => void) | undefined;
// Page-completeness markers the settle page reports (undefined = complete).
let primaryPageMeta: {
  truncated?: boolean;
  nextCursor?: string;
  liveMergeFailed?: boolean;
  stale?: boolean;
  error?: unknown;
} = {};

vi.mock('../hooks/useScopedSessions', () => ({
  useScopedSessions: (
    workspaceCwd: string | undefined,
    options?: { sourceType?: string | null },
  ) => {
    const isTaskQuery = options?.sourceType === 'scheduled_task';
    const [settled, setSettled] = React.useState(false);
    const [sessions, setSessions] = React.useState<any[]>(() =>
      isTaskQuery || workspaceCwd ? [] : sessionsState,
    );
    React.useEffect(() => {
      let cancelled = false;
      void Promise.resolve().then(() => {
        if (cancelled) return;
        if (workspaceCwd && !isTaskQuery) {
          setSessions([...(otherWorkspaceSessions[workspaceCwd] ?? [])]);
        }
        setSettled(true);
        if (!workspaceCwd && !isTaskQuery) {
          pushSettledPrimarySessions = (next: any[]) => {
            sessionsState = next;
            setSessions([...next]);
          };
        }
      });
      return () => {
        cancelled = true;
      };
    }, [workspaceCwd, isTaskQuery]);
    return {
      sessions,
      reload: async () => [],
      data: settled ? sessions : undefined,
      nextCursor: primaryPageMeta.nextCursor,
      liveMergeFailed: primaryPageMeta.liveMergeFailed,
      truncated: primaryPageMeta.truncated,
      stale: primaryPageMeta.stale,
      error: primaryPageMeta.error,
    };
  },
}));

// The other-workspace fan-out, mocked as a stateful seam.
let otherWorkspaceState: {
  sessions: Record<string, any[]>;
  loading: boolean;
  queriedCwds: string[];
  notReadyCwds: string[];
} = {
  sessions: {},
  loading: false,
  queriedCwds: [],
  notReadyCwds: [],
};
let forceOtherWorkspace: (() => void) | undefined;

vi.mock('../hooks/useOtherWorkspaceSessions', () => ({
  useOtherWorkspaceSessions: (
    enabled = true,
    _pollIntervalMs?: number,
    _shouldPollWorkspace?: (workspaceCwd: string) => boolean,
    sourceType?: string | null,
  ) => {
    const isTaskFanOut = sourceType === 'scheduled_task';
    const [, force] = React.useReducer((n: number) => n + 1, 0);
    if (!isTaskFanOut) forceOtherWorkspace = force;
    const reload = React.useCallback(async () => undefined, []);
    // Stable while the test leaves `sessions` alone, like the real hook's
    // memoized list; replacing it (setOtherWorkspace) yields a new identity.
    const sessions = React.useMemo(
      () =>
        enabled && !isTaskFanOut
          ? Object.values(otherWorkspaceState.sessions).flat()
          : [],
      // eslint-disable-next-line react-hooks/exhaustive-deps -- module test state: replacing `sessions` is the change signal
      [enabled, otherWorkspaceState.sessions, isTaskFanOut],
    );
    if (!enabled || isTaskFanOut) {
      return {
        sessions,
        loading: false,
        queriedCwds: [],
        notReadyCwds: [],
        reload,
      };
    }
    return {
      sessions,
      loading: otherWorkspaceState.loading,
      queriedCwds: otherWorkspaceState.queriedCwds,
      notReadyCwds: otherWorkspaceState.notReadyCwds,
      reload,
    };
  },
}));

function setOtherWorkspace(partial: Partial<typeof otherWorkspaceState>): void {
  Object.assign(otherWorkspaceState, partial);
  act(() => forceOtherWorkspace?.());
}

vi.mock('./ChatPane', () => ({
  ChatPane: (props: any) => (
    <div data-testid="chat-pane" data-pane-workspace={props.workspaceCwd} />
  ),
}));

const { SplitView } = await import('./SplitView');

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  connectionState = {
    sessionId: 's3',
    capabilities: { features: [] },
    workspaceCwd: '/w',
  };
  sessionsState = [
    { sessionId: 's1', workspaceCwd: '/w', displayName: 'One' },
    { sessionId: 's2', workspaceCwd: '/w', displayName: 'Two' },
    { sessionId: 's3', workspaceCwd: '/w', displayName: 'Three' },
    { sessionId: 's4', workspaceCwd: '/w', displayName: 'Four' },
  ];
  otherWorkspaceSessions = {};
  otherWorkspaceState = {
    sessions: {},
    loading: false,
    queriedCwds: [],
    notReadyCwds: [],
  };
  parked = new Map();
  primaryPageMeta = {};
  workspaceClient = {
    // A workspace session id is not a standalone session: the prune probe
    // gets a not-found and the pane is pruned (override per test otherwise).
    getStandaloneSession: vi.fn(async () => {
      throw new DaemonHttpError(
        404,
        {
          error: 'standalone session not found',
          code: 'standalone_session_not_found',
        },
        'standalone session not found',
      );
    }),
  };
  pushSettledPrimarySessions = undefined;
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

// Flush the other-workspace hook's async fan-out (Promise.allSettled + the
// effect's `.then` setState). Three ticks so the state update lands in `act`.
async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

// Push an updated settled primary list and let the reconcile effect react.
async function pushCatalog(next: any[]): Promise<void> {
  await act(async () => {
    pushSettledPrimarySessions?.(next);
    await Promise.resolve();
    await Promise.resolve();
  });
}

function render(props: Record<string, unknown> = {}): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <I18nProvider language="en">
        <SplitView onExit={() => {}} {...props} />
      </I18nProvider>,
    ),
  );
}

function rerender(props: Record<string, unknown> = {}): void {
  act(() =>
    root!.render(
      <I18nProvider language="en">
        <SplitView onExit={() => {}} {...props} />
      </I18nProvider>,
    ),
  );
}

function panes(): HTMLElement[] {
  return Array.from(container!.querySelectorAll('[data-testid="chat-pane"]'));
}

const MULTI_WORKSPACE_CAPS = {
  features: [] as string[],
  workspaceCwd: '/w',
  workspaces: [
    { id: 'w0', cwd: '/w', primary: true, trusted: true },
    {
      id: 'w1',
      cwd: '/wsB',
      displayName: 'Payments API',
      primary: false,
      trusted: true,
    },
  ],
};

describe('SplitView parked pane prune', () => {
  const incompletePages: [string, typeof primaryPageMeta][] = [
    ['nextCursor', { nextCursor: 'cursor-2' }],
    ['truncated', { truncated: true }],
    ['liveMergeFailed', { liveMergeFailed: true }],
    ['stale', { stale: true }],
    ['errored', { error: new Error('refresh failed') }],
  ];
  describe.each(incompletePages)('page with %s', (_label, meta) => {
    it.each(['archived', 'closed', 'missing'] as const)(
      'keeps an absent pane until its provider reports %s',
      async (reason) => {
        primaryPageMeta = meta;
        const onPanesChange = vi.fn();
        const props = { sessionIds: ['s1', 's2'], onPanesChange };
        render(props);
        await flushAsync();
        await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's2'));
        expect(onPanesChange).not.toHaveBeenCalled();
        parked.set('s2', reason);
        rerender(props);
        expect(onPanesChange).toHaveBeenLastCalledWith(['s1']);
      },
    );
  });

  it('prunes a missing pane before the first page settles', async () => {
    const onPanesChange = vi.fn();
    parked.set('s2', 'missing');
    render({ sessionIds: ['s1', 's2'], onPanesChange });
    expect(onPanesChange).toHaveBeenLastCalledWith(['s1']);
    await flushAsync();
  });

  it('keeps a missing-parked pane whose workspace never resolved (cold mount)', async () => {
    connectionState.capabilities = MULTI_WORKSPACE_CAPS;
    const onPanesChange = vi.fn();
    // x1 is in no loaded list: its owning workspace is unresolved, so the
    // pane attaches under the fallback cwd, where the load 404s while the
    // fan-out workspaces are still in flight. That transient park must not
    // prune the pane — it remounts and loads once the workspace resolves.
    setOtherWorkspace({
      sessions: {},
      loading: true,
      queriedCwds: ['/wsB'],
      notReadyCwds: [],
    });
    parked.set('x1', 'missing');
    render({ sessionIds: ['s1', 'x1'], onPanesChange });
    await flushAsync();
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(panes()).toHaveLength(2);
    // The unresolved pane has no workspaceCwd of its own yet: the provider
    // attaches it under its primary cwd (the mock echoes the prop, which is
    // undefined here), but the pane itself must survive.
    expect(
      container!
        .querySelectorAll('[data-session]')[1]
        ?.getAttribute('data-workspace'),
    ).toBeNull();
    // The owning workspace lands with x1 listed under it: the pane
    // re-attaches and the reload succeeds (the park clears) — nothing to
    // prune.
    parked.delete('x1');
    setOtherWorkspace({
      sessions: {
        '/wsB': [
          { sessionId: 'x1', workspaceCwd: '/wsB', displayName: 'X-Ray' },
        ],
      },
      loading: false,
      queriedCwds: ['/wsB'],
      notReadyCwds: [],
    });
    rerender({ sessionIds: ['s1', 'x1'], onPanesChange });
    await flushAsync();
    expect(
      container!
        .querySelectorAll('[data-session]')[1]
        ?.getAttribute('data-workspace'),
    ).toBe('/wsB');
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(panes()).toHaveLength(2);
    // x1 then leaves its own (now resolved) workspace and 404s there:
    // the park is terminal and the pane prunes.
    parked.set('x1', 'missing');
    setOtherWorkspace({
      sessions: { '/wsB': [] },
      queriedCwds: ['/wsB'],
      notReadyCwds: [],
    });
    rerender({ sessionIds: ['s1', 'x1'], onPanesChange });
    await flushAsync();
    expect(onPanesChange).toHaveBeenLastCalledWith(['s1']);
  });

  it('prunes a terminal-closed pane whose session is still listed in the catalog', async () => {
    // The released session — closed without delete, still listed — is the
    // one shape only the per-pane park can prune: absence-from-list cannot
    // infer it, so a later guard like `&& !knownSessionIds.has(id)` on the
    // terminal filter would bring the dead pane back and this row would red.
    primaryPageMeta = {};
    const onPanesChange = vi.fn();
    render({ sessionIds: ['s1', 's2'], onPanesChange });
    await flushAsync();
    await pushCatalog(sessionsState);
    expect(onPanesChange).not.toHaveBeenCalled();
    parked.set('s2', 'closed');
    rerender({ sessionIds: ['s1', 's2'], onPanesChange });
    expect(onPanesChange).toHaveBeenLastCalledWith(['s1']);
  });

  it.each(['archived', 'closed', 'missing'] as const)(
    'prunes the seed pane when its provider reports %s',
    async (reason) => {
      primaryPageMeta = { nextCursor: 'cursor-2' };
      const onPanesChange = vi.fn();
      const onExit = vi.fn();
      render({ sessionIds: ['s3', 's1'], onPanesChange, onExit });
      await flushAsync();
      parked.set('s3', reason);
      connectionState = {
        ...connectionState,
        sessionId: undefined,
        status: 'disconnected',
        ...parkedStates[reason],
      };
      rerender({ sessionIds: ['s3', 's1'], onPanesChange, onExit });
      await flushAsync();
      expect(onPanesChange).toHaveBeenLastCalledWith(['s1']);
      primaryPageMeta = {};
      await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's3'));
      expect(onPanesChange).toHaveBeenLastCalledWith(['s1']);
      expect(onExit).not.toHaveBeenCalled();
    },
  );

  it('exits the split when its only pane parks on a terminal answer', async () => {
    // The empty-pane fallback (hadPanesRef → onExit): the current
    // session archived while occluded leaves the split with nothing to
    // show — the seed exemption must not keep a dead last pane alive.
    primaryPageMeta = { nextCursor: 'cursor-2' };
    const onExit = vi.fn();
    render({ onExit });
    await flushAsync();
    parked.set('s3', 'archived');
    connectionState = {
      ...connectionState,
      sessionId: undefined,
      status: 'disconnected',
      errorStatus: 409,
      sessionArchived: true,
    };
    rerender({ onExit });
    await flushAsync();
    expect(panes()).toHaveLength(0);
    expect(onExit).toHaveBeenCalledTimes(1);
  });

});
