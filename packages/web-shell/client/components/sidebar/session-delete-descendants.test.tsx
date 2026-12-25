// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DaemonHttpError,
  type DaemonClient,
  type DaemonSessionListPage,
  type DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  getSessionCatalogStore,
  isSessionCatalogDeleted,
  markSessionCatalogDeleted,
  peekSessionCatalogSummary,
} from '../../session-catalog/session-catalog-store';
import { I18nProvider } from '../../i18n';
import {
  resolveParentSessionInfo,
  useHeaderParentSession,
  useParentSessionDetails,
  type HeaderParentSession,
} from './SessionTreeControls';
import {
  collectKnownDeleteDescendants,
  executeSidebarBulkDeleteBatches,
  fetchWorkspaceDeleteDescendants,
  resolveDeletedAttachedSessionId,
} from './session-delete-descendants';

function makeSession(
  id: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    cwd: '/tmp/repo',
    workspaceCwd: '/tmp/repo',
    displayName: `Session ${id}`,
    startTime: '2026-12-22T00:00:00.000Z',
    mtime: 1_766_361_600_000,
    ...overrides,
  };
}

describe('collectKnownDeleteDescendants', () => {
  it('collects multi-level same-workspace descendants, isolates other workspaces, and classifies worktree/current/protected state', () => {
    const parent = makeSession('parent');
    const idleChild = makeSession('child-idle', {
      parentSessionId: 'parent',
      worktree: {
        path: '/tmp/repo/.qwen/worktrees/child-idle',
        branch: 'feat/child-idle',
      },
    });
    const grandchildCurrent = makeSession('grandchild-current', {
      parentSessionId: 'child-idle',
    });
    const archivedChild = makeSession('child-archived', {
      parentSessionId: 'parent',
      isArchived: true,
    });
    const activeChild = makeSession('child-active', {
      parentSessionId: 'parent',
      hasActivePrompt: true,
    });
    const unknownStateChild = makeSession('child-unknown', {
      parentSessionId: 'parent',
      activeWorkState: 'unknown',
    });
    const foreignChild = makeSession('child-other-ws', {
      parentSessionId: 'parent',
      workspaceCwd: '/tmp/other',
      cwd: '/tmp/other',
    });

    const impact = collectKnownDeleteDescendants({
      roots: [parent],
      knownSessions: [
        parent,
        idleChild,
        grandchildCurrent,
        archivedChild,
        activeChild,
        unknownStateChild,
        foreignChild,
      ],
      primaryWorkspaceCwd: '/tmp/repo',
      isCurrentSession: (s) => s.sessionId === 'grandchild-current',
      canDeleteDescendant: (s) => !s.hasActivePrompt,
    });

    expect(impact.descendants.map((s) => s.sessionId)).toEqual([
      'child-idle',
      'child-archived',
      'child-active',
      'child-unknown',
      'grandchild-current',
    ]);
    expect(impact.deletable.map((s) => s.sessionId)).toEqual([
      'child-idle',
      'child-archived',
      'grandchild-current',
    ]);
    expect(impact.protected.map((s) => s.sessionId)).toEqual([
      'child-active',
      'child-unknown',
    ]);
    expect(impact.hasLiveWorktreeInDeletable).toBe(true);
    expect(impact.includesCurrentInDeletable).toBe(true);
    expect(impact.deletable).toContain(archivedChild);
    expect(impact.truncated).toBe(false);
  });

  it('propagates truncated when discovery hit a cap', () => {
    const parent = makeSession('parent');
    const child = makeSession('child', { parentSessionId: 'parent' });
    const impact = collectKnownDeleteDescendants({
      roots: [parent],
      knownSessions: [parent, child],
      primaryWorkspaceCwd: '/tmp/repo',
      isCurrentSession: () => false,
      canDeleteDescendant: () => true,
      truncated: true,
    });
    expect(impact.truncated).toBe(true);

    const emptyImpact = collectKnownDeleteDescendants({
      roots: [parent],
      knownSessions: [parent],
      primaryWorkspaceCwd: '/tmp/repo',
      isCurrentSession: () => false,
      canDeleteDescendant: () => true,
      truncated: true,
    });
    expect(emptyImpact.descendants).toEqual([]);
    expect(emptyImpact.truncated).toBe(true);

    const noKnownSessionsImpact = collectKnownDeleteDescendants({
      roots: [parent],
      knownSessions: [],
      primaryWorkspaceCwd: '/tmp/repo',
      isCurrentSession: () => false,
      canDeleteDescendant: () => true,
      truncated: true,
    });
    expect(noKnownSessionsImpact.descendants).toEqual([]);
    expect(noKnownSessionsImpact.truncated).toBe(true);
  });

  it('does not report attachedCandidateId when it was not actually removed', () => {
    expect(
      resolveDeletedAttachedSessionId({
        attachedCandidateId: 'parent-1',
        currentSessionId: 'parent-1',
        currentWorkspaceCwd: '/tmp/repo',
        deletedWorkspaceCwd: '/tmp/repo',
        removedIds: ['child-1'],
      }),
    ).toBeUndefined();
    expect(
      resolveDeletedAttachedSessionId({
        attachedCandidateId: undefined,
        currentSessionId: 'child-1',
        currentWorkspaceCwd: '/tmp/repo',
        deletedWorkspaceCwd: '/tmp/repo',
        removedIds: ['parent-1', 'child-1'],
      }),
    ).toBe('child-1');
  });

  it('handles parent-child cycles without looping infinitely', () => {
    const a = makeSession('a', { parentSessionId: 'b' });
    const b = makeSession('b', { parentSessionId: 'a' });
    const impact = collectKnownDeleteDescendants({
      roots: [a],
      knownSessions: [a, b],
      primaryWorkspaceCwd: '/tmp/repo',
      isCurrentSession: () => false,
      canDeleteDescendant: () => true,
    });
    expect(impact.descendants.map((s) => s.sessionId)).toEqual(['b']);
  });
});

describe('fetchWorkspaceDeleteDescendants', () => {
  it('fetches active and archived pages and filters out unrelated sessions from broad mocks', async () => {
    const parent = makeSession('parent');
    const activeChild = makeSession('child-active', {
      parentSessionId: 'parent',
    });
    const archivedChild = makeSession('child-archived', {
      parentSessionId: 'parent',
      workspaceCwd: undefined,
    });
    const unrelated = makeSession('unrelated', { parentSessionId: 'other' });

    const fetchPage = vi.fn(
      async (opts: {
        parentSessionId?: string;
        archiveState?: 'active' | 'archived';
      }): Promise<DaemonSessionListPage> => {
        if (opts.parentSessionId !== 'parent') {
          return { sessions: [] };
        }
        if (opts.archiveState === 'active') {
          return { sessions: [activeChild, unrelated] };
        }
        return { sessions: [archivedChild, unrelated] };
      },
    );

    const discovered = await fetchWorkspaceDeleteDescendants({
      roots: [parent],
      primaryWorkspaceCwd: '/tmp/repo',
      resolveListPage: () => fetchPage,
      signal: new AbortController().signal,
    });

    expect(discovered.truncated).toBe(false);
    expect(discovered.sessions.map((s) => s.sessionId)).toEqual([
      'child-active',
      'child-archived',
    ]);
    expect(discovered.sessions[1]?.isArchived).toBe(true);
    expect(discovered.sessions[1]?.workspaceCwd).toBe('/tmp/repo');
  });

  it('marks truncated when a page carries nextCursor or truncated', async () => {
    const parent = makeSession('parent');
    const child = makeSession('child-active', {
      parentSessionId: 'parent',
    });
    const fetchPage = vi.fn(
      async (opts: {
        parentSessionId?: string;
        archiveState?: 'active' | 'archived';
      }): Promise<DaemonSessionListPage> =>
        opts.archiveState === 'active'
          ? { sessions: [child], nextCursor: 'page-2' }
          : { sessions: [], truncated: true },
    );

    const result = await fetchWorkspaceDeleteDescendants({
      roots: [parent],
      primaryWorkspaceCwd: '/tmp/repo',
      resolveListPage: () => fetchPage,
      signal: new AbortController().signal,
    });

    expect(result.truncated).toBe(true);
    expect(result.sessions.map((s) => s.sessionId)).toEqual(['child-active']);
  });

  it('never probes a different workspace and limits the combined active/archive request budget', async () => {
    const roots = Array.from({ length: 12 }, (_, i) =>
      makeSession(`root-${i}`),
    );
    const fetchPage = vi.fn(async () => ({
      sessions: [
        makeSession('foreign', {
          workspaceCwd: '/foreign',
          parentSessionId: 'root-0',
        }),
      ],
    }));
    const result = await fetchWorkspaceDeleteDescendants({
      roots,
      primaryWorkspaceCwd: '/tmp/repo',
      resolveListPage: () => fetchPage,
      signal: new AbortController().signal,
    });
    expect(result.sessions).toEqual([]);
    expect(fetchPage).toHaveBeenCalledTimes(20);
    expect(result.truncated).toBe(true);
  });

  it('treats a failed live merge as incomplete even with no next page', async () => {
    const result = await fetchWorkspaceDeleteDescendants({
      roots: [makeSession('p')],
      primaryWorkspaceCwd: '/tmp/repo',
      resolveListPage: () => async () => ({
        sessions: [],
        liveMergeFailed: true,
      }),
      signal: new AbortController().signal,
    });
    expect(result.truncated).toBe(true);
  });

  it('respects an already-aborted signal without issuing requests', async () => {
    const fetchPage = vi.fn();
    const controller = new AbortController();
    controller.abort();
    const discovered = await fetchWorkspaceDeleteDescendants({
      roots: [makeSession('parent')],
      primaryWorkspaceCwd: '/tmp/repo',
      resolveListPage: () => fetchPage,
      signal: controller.signal,
    });
    expect(discovered).toEqual({ sessions: [], truncated: false });
    expect(fetchPage).not.toHaveBeenCalled();
  });
});

it('clears archived extra rows for confirmed bulk ids and does not label cleanup failures as skipped', async () => {
  const removeArchivedExtraSessions = vi.fn();
  const onError = vi.fn();
  const message = 'Scheduled task lifecycle update failed.';
  const client = {
    deleteSessionsData: vi.fn().mockResolvedValue({
      removed: ['p', 'c'],
      notFound: ['gone'],
      errors: [
        { sessionId: 'c', error: message },
        { sessionId: 'busy', error: 'Session is busy' },
      ],
    }),
  } as unknown as DaemonClient;
  await executeSidebarBulkDeleteBatches({
    groups: [
      {
        scope: { kind: 'primary', cwd: '/tmp/repo' },
        entries: [{ identity: 'p', session: makeSession('p') }],
      },
    ],
    rootClient: client,
    includeChildren: true,
    hasDeleteIncludeChildren: true,
    batchSize: 100,
    isStale: () => false,
    isCurrentSession: () => false,
    getCurrentAttachment: () => ({
      sessionId: undefined,
      workspaceCwd: undefined,
    }),
    bumpWorkspaceReload: vi.fn(),
    refreshWorkspace: vi.fn(),
    removeArchivedExtraSessions,
    onError,
    deleteFailedLabel: 'delete failed',
    childrenSkippedNotice: () => 'skipped',
    setSessionBusy: vi.fn(),
  });
  expect(removeArchivedExtraSessions).toHaveBeenCalledWith('/tmp/repo', [
    'p',
    'c',
    'gone',
  ]);
  expect(onError).toHaveBeenCalledWith(
    expect.objectContaining({ message }),
    'delete failed',
  );
});

describe('orphan parent link clearance on deletion', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('clears cached parent links immediately when markSessionCatalogDeleted is called and stays workspace-scoped', () => {
    const client = {
      listWorkspaceSessionsPage: vi.fn(),
    } as unknown as DaemonClient;
    const parentInA = makeSession('p1', {
      workspaceCwd: '/ws-a',
      displayName: 'Parent A',
    });
    const parentInB = makeSession('p1', {
      workspaceCwd: '/ws-b',
      displayName: 'Parent B',
    });

    const store = getSessionCatalogStore(client);
    const t = ((key: string) => key) as never;

    expect(
      resolveParentSessionInfo({
        parentSessionId: 'p1',
        workspaceCwd: '/ws-a',
        client,
        t,
        knownSessions: [parentInA],
      })?.label,
    ).toBe('Parent A');

    markSessionCatalogDeleted(client, ['p1'], '/ws-a');

    expect(isSessionCatalogDeleted(client, 'p1', '/ws-a')).toBe(true);
    expect(isSessionCatalogDeleted(client, 'p1', '/ws-b')).toBe(false);
    expect(peekSessionCatalogSummary(client, 'p1', '/ws-a')).toBeUndefined();
    expect(
      resolveParentSessionInfo({
        parentSessionId: 'p1',
        workspaceCwd: '/ws-a',
        client,
        t,
        knownSessions: [parentInA],
      }),
    ).toBeUndefined();
    expect(
      resolveParentSessionInfo({
        parentSessionId: 'p1',
        workspaceCwd: '/ws-b',
        client,
        t,
        knownSessions: [parentInB],
      })?.label,
    ).toBe('Parent B');
    store.dispose();
  });

  it('clears the header parent button immediately on markSessionCatalogDeleted and on 404 session_not_found, but not on transient session_closing', async () => {
    const client = {
      listWorkspaceSessionsPage: vi.fn(),
    } as unknown as DaemonClient;
    const child = makeSession('child-1', {
      parentSessionId: 'parent-1',
      workspaceCwd: '/tmp/repo',
    });

    let openImpl: () => Promise<void> = async () => {
      throw new DaemonHttpError(404, { code: 'session_closing' }, 'closing');
    };
    const onError = vi.fn();
    let latestHeader: HeaderParentSession | undefined;
    let latestDetails: ReturnType<ReturnType<typeof useParentSessionDetails>>;

    function Harness() {
      latestHeader = useHeaderParentSession({
        enabled: true,
        connection: {
          sessionId: child.sessionId,
          workspaceCwd: '/tmp/repo',
          sessionContext: { kind: 'workspace' },
          capabilities: { qwenCodeVersion: '1.0.0', features: [] },
        },
        currentSessionSummary: child,
        client,
        workspaces: undefined,
        lockedWorkspaceCwd: undefined,
        workspace: {
          capabilities: { qwenCodeVersion: '1.0.0', features: [] },
          workspaceCwd: '/tmp/repo',
        },
        onOpen: () => openImpl(),
        onError,
      });
      const getDetails = useParentSessionDetails({
        client,
        knownSessions: [],
        resolveWorkspaceScope: () => ({ kind: 'primary', cwd: '/tmp/repo' }),
        lockedWorkspaceCwd: undefined,
        onOpenSession: () => {},
      });
      latestDetails = getDetails(child, '/tmp/repo', false);
      return null;
    }

    act(() => {
      root.render(
        <I18nProvider language="en">
          <Harness />
        </I18nProvider>,
      );
    });

    expect(latestHeader).toBeDefined();
    expect(latestDetails).toBeDefined();

    // Transient session_closing must NOT permanently mark the parent deleted.
    await act(async () => {
      latestHeader?.onOpen?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestHeader).toBeDefined();
    expect(onError).toHaveBeenCalledTimes(1);

    // Permanent 404 session_not_found clears both header and tooltip links immediately.
    openImpl = async () => {
      throw new DaemonHttpError(404, { code: 'session_not_found' }, 'gone');
    };
    await act(async () => {
      latestHeader?.onOpen?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(latestHeader).toBeUndefined();
    expect(latestDetails).toBeUndefined();
    expect(isSessionCatalogDeleted(client, 'parent-1', '/tmp/repo')).toBe(true);
    getSessionCatalogStore(client).dispose();
  });
});
