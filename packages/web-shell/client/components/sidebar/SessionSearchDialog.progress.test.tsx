/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { SessionSearchDialog } from './SessionSearchDialog';
import { useSessionSearch } from './use-session-search';

vi.mock('./use-session-search', () => ({ useSessionSearch: vi.fn() }));

function setup(
  stopped: boolean,
  overrides: {
    loading?: boolean;
    timedOutWorkspaces?: string[];
    workspaces?: Array<{ cwd: string; displayName: string }>;
  } = {},
) {
  const portal = document.createElement('div');
  document.body.append(portal);
  const options: Parameters<typeof SessionSearchDialog>[0] = {
    client: {} as Parameters<typeof SessionSearchDialog>[0]['client'],
    initialSessions: [],
    workspaces: overrides.workspaces ?? [
      { cwd: '/a', displayName: 'Alpha' },
      { cwd: '/b', displayName: 'Beta' },
    ],
    includeStandalone: false,
    organizationEnabled: true,
    qualified: true,
    catalogKey: '',
    onClose: () => {},
    onSelect: () => {},
    onQueryChange: () => {},
    restoreFocus: null,
  };
  vi.mocked(useSessionSearch).mockReturnValue({
    entries: [],
    loading: overrides.loading ?? false,
    failed: false,
    retry: vi.fn(),
    stopped,
    stop: vi.fn(),
    progress: {
      stage: 'content',
      completedWorkspaces: 1,
      totalWorkspaces: 2,
      activeWorkspace: '/a',
      scannedFiles: 40,
      totalFiles: 200,
      timedOutWorkspaces: overrides.timedOutWorkspaces ?? [],
      truncatedWorkspaces: [],
    },
  });
  const root = createRoot(portal);
  return { portal, root, options };
}

beforeEach(() => {
  document.body.replaceChildren();
});

it('announces the stop state exactly once and exposes progressbar semantics', async () => {
  const { portal, root, options } = setup(true);
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portal}>
          <SessionSearchDialog {...options} />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    ),
  );
  expect(portal.textContent?.split('Search stopped.').length - 1).toBe(1);
  expect(portal.textContent).not.toContain('Searching conversations');
  const bar = portal.querySelector('[role="progressbar"]');
  expect(bar).not.toBeNull();
  expect(bar?.getAttribute('aria-valuenow')).toBe('1');
  expect(bar?.getAttribute('aria-valuemax')).toBe('2');
  expect(bar?.getAttribute('aria-valuemin')).toBe('0');
  const scopeGroup = portal.querySelector('[role="group"]');
  expect(scopeGroup?.getAttribute('aria-label')).toBe('Workspace');
  await act(async () => root.unmount());
});

it('keeps both stopped and timed-out notices when stopped after a workspace timeout', async () => {
  const { portal, root, options } = setup(true, {
    loading: false,
    timedOutWorkspaces: ['/b'],
  });
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portal}>
          <SessionSearchDialog {...options} />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    ),
  );
  expect(portal.textContent).toContain('Search stopped.');
  expect(portal.textContent).toContain(
    'Some workspaces timed out, so their results are partial.',
  );
  expect(portal.textContent).not.toContain('Searching conversations');
  await act(async () => root.unmount());
});
