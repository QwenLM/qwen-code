import { expect, test } from '@playwright/test';
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const workspaceCwd = '/tmp/tree-touch-workspace';

/**
 * The coarse-pointer inline sub-session expander is a real 40px target after
 * the title. Taps on the title open its session; only the expander toggles the
 * descendants.
 */
test('enlarges the sub-session expander tap target without covering the session title @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'sess-parent',
    capabilities: {
      features: [
        'session_events',
        'session_organization',
        'session_archive',
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
      ],
      workspaces: [
        { id: 'ws-primary', cwd: workspaceCwd, primary: true, trusted: true },
      ],
    },
    sessions: [
      {
        sessionId: 'sess-parent',
        workspaceCwd,
        displayName: 'Parent task with derived sessions',
        updatedAt: '2026-12-11T10:00:00Z',
        clientCount: 0,
      },
      {
        sessionId: 'sess-child',
        workspaceCwd,
        parentSessionId: 'sess-parent',
        displayName: 'Derived verification session',
        updatedAt: '2026-12-11T10:05:00Z',
        clientCount: 0,
      },
    ],
  });

  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.route(/\/session-groups(?:\?|$)/, async (route) => {
    await route.fulfill({ json: { groups: [], colorOptions: [] } });
  });

  await page.goto('/?lang=en');
  const menu = page.getByRole('button', { name: 'Toggle menu', exact: true });
  await expect(menu).toBeVisible();
  const body = page.locator('[data-web-shell-sidebar-body]');
  if (!(await body.isVisible())) await menu.click();
  await expect(body).toBeVisible();

  const section = page.locator(`[data-sidebar-workspace="${workspaceCwd}"]`);
  const toggle = section.locator('[class*="sessionTreeToggle"]').first();
  await expect(toggle).toBeVisible();
  await toggle.scrollIntoViewIfNeeded();

  const geometry = await toggle.evaluate((el) => {
    const row = el.closest('[class*="sessionRow"]') ?? el.parentElement!;
    const title = row.querySelector('[data-web-shell-session-title]');
    const t = el.getBoundingClientRect();
    const ti = title?.getBoundingClientRect();
    const hit = (x: number, y: number) => {
      const target = document.elementFromPoint(x, y);
      if (!target) return null;
      if (target.closest('[class*="sessionTreeToggle"]')) return 'toggle';
      if (target.closest('[data-web-shell-session-title]')) return 'title';
      return target.tagName.toLowerCase();
    };
    return {
      toggleWidth: t.width,
      toggleHeight: t.height,
      titleLeft: ti?.left ?? null,
      hitAtTitleStart: ti ? hit(ti.left + 2, ti.top + ti.height / 2) : null,
      hitAtChevron: hit(t.x + t.width / 2, t.y + t.height / 2),
      hitBeforeToggle: hit(t.x - 2, t.y + t.height / 2),
    };
  });

  expect(geometry.titleLeft).not.toBeNull();
  // The inline pill is a real 40px target after the title; it doesn't expand
  // backwards over the title to enlarge its tap area.
  expect(geometry.toggleWidth).toBeGreaterThanOrEqual(40);
  expect(geometry.toggleHeight).toBeGreaterThanOrEqual(40);
  expect(geometry.hitAtTitleStart).toBe('title');
  expect(geometry.hitAtChevron).toBe('toggle');
  expect(geometry.hitBeforeToggle).not.toBe('toggle');
});
