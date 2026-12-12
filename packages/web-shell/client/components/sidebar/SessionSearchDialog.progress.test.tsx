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

function setup(stopped: boolean) {
  const portal = document.createElement('div');
  document.body.append(portal);
  const options: Parameters<typeof SessionSearchDialog>[0] = {
    client: undefined,
    initialSessions: [],
    workspaces: [{ cwd: '/a', displayName: 'Alpha' }],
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
    loading: false,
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
      timedOutWorkspaces: [],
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
  const bar = portal.querySelector('[role="progressbar"]');
  expect(bar).not.toBeNull();
  expect(bar?.getAttribute('aria-valuenow')).toBe('1');
  expect(bar?.getAttribute('aria-valuemax')).toBe('2');
  expect(bar?.getAttribute('aria-valuemin')).toBe('0');
});
