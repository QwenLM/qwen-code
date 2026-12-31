// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { loadSessionCatalogOnce } from '../../session-catalog/session-catalog-store';
import { flushSidebar, makeSidebarSession } from '../../test/sidebarHarness';
import {
  active,
  connection,
  createDaemonSdkMock,
  createSessionCatalogHooksMock,
  setupWorkspaceRemovalSidebarSuite,
  workspace,
} from '../../test/workspaceRemovalSidebarHarness';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => createDaemonSdkMock());
vi.mock('../../session-catalog/session-catalog-hooks', () =>
  createSessionCatalogHooksMock(),
);

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');
const { renderSidebar, selectSidebarWorkspaceFilter, click } =
  setupWorkspaceRemovalSidebarSuite({ I18nProvider, WebShellSidebar });

it('keeps trusted continuations across filters but drops stale waits and closes Home preview on open', async () => {
  const workspaceCwd = '/tmp/other';
  workspace.client.listWorkspaceSessionsPage.mockResolvedValueOnce({
    sessions: [
      makeSidebarSession('wait', {
        workspaceCwd,
        isWaitingForPermission: true,
      }),
      makeSidebarSession('resume', {
        workspaceCwd,
        needsContinuation: true,
        artifactCount: 2,
      }),
    ],
  });
  await loadSessionCatalogOnce(workspace.client as unknown as DaemonClient, {
    routeKind: 'legacy',
    workspaceCwd,
    options: { archiveState: 'active' },
  });
  active.sessions.push(
    makeSidebarSession('question', { isWaitingForUserQuestion: true }),
  );
  const onLoadSession = vi.fn();
  const props = { layout: 'rail', activePage: 'home', onLoadSession } as const;
  const attention = () =>
    document.querySelector('section[aria-label="Needs your attention"]');
  const state = Object.assign(connection, { catchingUp: true });
  renderSidebar(props);
  await flushSidebar();
  expect(attention()).toBeNull();

  state.catchingUp = false;
  renderSidebar(props);
  await flushSidebar();
  expect(attention()?.textContent).toContain('Session wait');
  await selectSidebarWorkspaceFilter('project');
  expect(attention()?.textContent).not.toContain('Session wait');
  expect(attention()?.textContent).toContain('Session question');
  expect(attention()?.textContent).toContain('Session resume');

  renderSidebar({ ...props, activePage: 'plugins' });
  const hover = new PointerEvent('pointerover', { bubbles: true });
  Object.defineProperty(hover, 'pointerType', { value: 'mouse' });
  await act(async () => {
    document
      .querySelector('[data-web-shell-home-trigger]')!
      .dispatchEvent(hover);
  });
  const resume = attention()?.querySelector<HTMLButtonElement>(
    'button[aria-label="Continue · Session resume · /tmp/other"]',
  );
  expect(resume?.closest('[data-web-shell-home-popover]')).toBeTruthy();
  await act(async () => click(resume!));
  expect(onLoadSession.mock.calls).toEqual([['resume', workspaceCwd, 2]]);
  expect(document.querySelector('[data-web-shell-home-popover]')).toBeNull();
});
