// @vitest-environment jsdom

import type { PropsWithChildren } from 'react';
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { I18nProvider, getTranslator } from '../../i18n';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import { makeSidebarSession as makeSession } from '../../test/sidebarHarness';
import {
  resolveHeaderParentSession,
  useHeaderParentSession,
  useParentSessionDetails,
} from './SessionTreeControls';
import { resolveSessionPrWorkspaceScope } from './session-pr-refresh';

const child = makeSession('child-b', {
  workspaceCwd: '/child-ws',
  parentSessionId: 'parent-a',
});
const parent = makeSession('parent-a', {
  displayName: 'Cross Parent A',
  workspaceCwd: '/parent-ws',
});
const workspaceFacts = {
  workspaces: [
    { id: '/parent-ws', cwd: '/parent-ws', primary: false, trusted: true },
    { id: '/child-ws', cwd: '/child-ws', primary: false, trusted: true },
  ],
  workspaceCatalogAdvertised: true,
  primaryWorkspaceCwd: '/primary',
} as const;

function parentCatalogClient(): DaemonClient {
  return {
    listWorkspaceSessionsPage: vi.fn(async (cwd: string) => {
      if (cwd !== '/parent-ws')
        return { sessions: [], hasMore: false, total: 0 };
      return { sessions: [parent], hasMore: false, total: 1 };
    }),
  } as unknown as DaemonClient;
}

it('does not infer a cross-workspace parent owner before the parent is known', () => {
  const client = parentCatalogClient();
  const header = resolveHeaderParentSession({
    ...workspaceFacts,
    enabled: true,
    sessionId: child.sessionId,
    sessionContextKind: 'workspace',
    currentSessionSummary: child,
    workspaceCwd: child.workspaceCwd,
    lockedWorkspaceCwd: undefined,
    client,
    t: getTranslator('en'),
    onOpen: vi.fn(),
  });
  const onOpenSession = vi.fn();
  const {
    result: details,
    rerender,
    unmount,
  } = renderHook(
    ({ client }: { client: DaemonClient | undefined }) =>
      useParentSessionDetails({
        client,
        knownSessions: [],
        resolveWorkspaceScope: (session) =>
          resolveSessionPrWorkspaceScope({
            sessionWorkspaceCwd: session.workspaceCwd,
            workspaces: workspaceFacts.workspaces,
            workspaceCatalogAdvertised: true,
            primaryWorkspaceCwd: '/primary',
            allowImplicitPrimaryFallback: true,
          }),
        lockedWorkspaceCwd: undefined,
        onOpenSession,
      }),
    {
      initialProps: { client: client as DaemonClient | undefined },
      wrapper: ({ children }: PropsWithChildren) => (
        <I18nProvider language="en">{children}</I18nProvider>
      ),
    },
  );

  expect(header?.label).toBe('Parent session');
  expect(header?.onOpen).toBeUndefined();
  expect(
    details.current(child, child.workspaceCwd, false)?.onOpen,
  ).toBeUndefined();
  rerender({ client: undefined });
  details.current(child, child.workspaceCwd, false)?.onOpen?.();
  expect(onOpenSession).toHaveBeenCalledWith(
    'parent-a',
    '/child-ws',
    undefined,
  );
  unmount();
});

it('refreshes header lineage and parent owner when a catalog page arrives', async () => {
  const client = parentCatalogClient();
  const onOpen = vi.fn();
  const { result, unmount } = renderHook(
    () =>
      useHeaderParentSession({
        enabled: true,
        connection: {
          sessionId: child.sessionId,
          workspaceCwd: child.workspaceCwd,
        },
        currentSessionSummary: child,
        client,
        ...workspaceFacts,
        lockedWorkspaceCwd: undefined,
        onOpen,
      }),
    {
      wrapper: ({ children }: PropsWithChildren) => (
        <I18nProvider language="en">{children}</I18nProvider>
      ),
    },
  );
  expect(result.current?.hasResolvedName).toBe(false);
  // Subscribing to catalog pages is passive: mounting the header adds no
  // catalog fetch of its own.
  expect(client.listWorkspaceSessionsPage).not.toHaveBeenCalled();

  await act(async () => {
    await getSessionCatalogStore(client).loadOnce(
      {
        routeKind: 'legacy',
        workspaceCwd: parent.workspaceCwd,
        options: { pageSize: 200 },
      },
      { fresh: true },
    );
  });

  expect(client.listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
  expect(result.current?.label).toBe('Cross Parent A');
  expect(result.current?.hasResolvedName).toBe(true);
  act(() => result.current?.onOpen?.());
  await Promise.resolve();
  expect(onOpen).toHaveBeenCalledWith('parent-a', '/parent-ws', undefined);
  unmount();
});

it('releases the catalog page listener when the header unmounts', () => {
  const client = parentCatalogClient();
  const store = getSessionCatalogStore(client);
  const listeners = Reflect.get(store, 'catalogPageListeners') as Set<
    () => void
  >;
  const { unmount } = renderHook(
    () =>
      useHeaderParentSession({
        enabled: true,
        connection: {
          sessionId: child.sessionId,
          workspaceCwd: child.workspaceCwd,
        },
        currentSessionSummary: child,
        client,
        ...workspaceFacts,
        lockedWorkspaceCwd: undefined,
        onOpen: vi.fn(),
      }),
    {
      wrapper: ({ children }: PropsWithChildren) => (
        <I18nProvider language="en">{children}</I18nProvider>
      ),
    },
  );
  expect(listeners.size).toBe(1);
  unmount();
  expect(listeners.size).toBe(0);
});
