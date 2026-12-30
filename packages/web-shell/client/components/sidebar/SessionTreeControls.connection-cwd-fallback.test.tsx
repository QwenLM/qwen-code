// @vitest-environment jsdom

import type { PropsWithChildren } from 'react';
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import { makeSidebarSession as makeSession } from '../../test/sidebarHarness';
import { useHeaderParentSession } from './SessionTreeControls';

it('keeps connection cwd for an uncached parent when the current summary is unavailable', async () => {
  const child = makeSession('child-a', {
    workspaceCwd: '/catalog-cwd',
    parentSessionId: 'parent-not-cached',
  });
  const client = {
    listWorkspaceSessionsPage: vi.fn(async (cwd: string) => ({
      sessions: cwd === child.workspaceCwd ? [child] : [],
    })),
  } as unknown as DaemonClient;
  await getSessionCatalogStore(client).loadOnce(
    {
      routeKind: 'legacy',
      workspaceCwd: child.workspaceCwd,
      options: { pageSize: 200 },
    },
    { fresh: true },
  );
  const onOpen = vi.fn();
  const { result, unmount } = renderHook(
    () =>
      useHeaderParentSession({
        enabled: true,
        connection: {
          sessionId: child.sessionId,
          workspaceCwd: '/connection-cwd',
        },
        currentSessionSummary: undefined,
        client,
        workspaces: [
          { id: '/ws-a', cwd: '/ws-a', primary: false, trusted: true },
        ],
        workspaceCatalogAdvertised: true,
        primaryWorkspaceCwd: '/ws-a',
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
  expect(result.current?.label).toBe('Parent session');
  act(() => result.current?.onOpen?.());
  await Promise.resolve();
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(onOpen).toHaveBeenCalledWith(
    'parent-not-cached',
    '/connection-cwd',
    undefined,
  );
  unmount();
});

it('forwards raw connection context into derived workspace facts', async () => {
  const child = makeSession('child-raw', {
    workspaceCwd: '/child-cwd',
    parentSessionId: 'parent-cached',
  });
  const parent = makeSession('parent-cached', {
    workspaceCwd: '/parent-cwd',
    displayName: 'Cached Parent',
  });
  const client = {
    listWorkspaceSessionsPage: vi.fn(async (cwd: string) => ({
      sessions: cwd === parent.workspaceCwd ? [parent] : [],
    })),
  } as unknown as DaemonClient;
  await getSessionCatalogStore(client).loadOnce(
    {
      routeKind: 'legacy',
      workspaceCwd: parent.workspaceCwd!,
      options: { pageSize: 200 },
    },
    { fresh: true },
  );
  const onOpen = vi.fn();
  const { result, unmount } = renderHook(
    () =>
      useHeaderParentSession({
        enabled: true,
        connection: {
          sessionId: child.sessionId,
          workspaceCwd: child.workspaceCwd,
          capabilities: { workspaces: [] },
        },
        currentSessionSummary: child,
        client,
        workspaces: [],
        workspace: { capabilities: { workspaceCwd: parent.workspaceCwd } },
        lockedWorkspaceCwd: undefined,
        onOpen,
      }),
    {
      wrapper: ({ children }: PropsWithChildren) => (
        <I18nProvider language="en">{children}</I18nProvider>
      ),
    },
  );

  // Dropping connection from the derived facts marks the catalog as
  // unadvertised, which reclassifies the parent's unknown scope as primary and
  // wrongly opens it.
  expect(result.current?.label).toBe('Cached Parent');
  expect(result.current?.onOpen).toBeUndefined();
  unmount();
});
