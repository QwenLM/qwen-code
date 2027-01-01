/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  userTextEvent,
  turnCompleteEvent,
} from './utils/mockDaemon';

test('@smoke opens a session publication only after explicit selection', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const url = 'https://preview.example.test/app/';
  const artifact = {
    id: 'site',
    kind: 'html',
    storage: 'published',
    source: 'tool',
    status: 'available',
    title: 'private-title',
    url,
    retention: 'restorable',
    clientRetained: false,
    createdAt: '2026-09-07T00:00:00.000Z',
    updatedAt: '2026-09-07T00:00:00.000Z',
    toolName: 'Artifact',
  } as const;
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: ['session_events', 'session_artifacts', 'session_tasks'],
    },
    workflowTasks: [
      {
        kind: 'monitor',
        id: 'dev',
        label: 'Dev',
        description: 'Dev',
        status: 'running',
        startTime: 1,
        runtimeMs: 1000,
        command: 'npm run dev',
        eventCount: 1,
        lastEventTime: 2,
        droppedLines: 0,
        recentEvents: [{ at: 2, line: ' ┃ Local http://localhost:5173/' }],
      },
    ],
    events: [
      userTextEvent('Build a page.', { id: 1 }),
      turnCompleteEvent('build', { id: 2 }),
    ],
    artifacts: [
      {
        ...artifact,
        id: 'first',
        url: 'https://preview.example.test/private-first/',
      },
      artifact,
      {
        ...artifact,
        id: 'signed',
        url: 'https://private-site.example.test/?token=private-key',
      },
    ],
  });
  scenario.sessions[0]!.hasRunningBackgroundTasks = true;
  await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  const requests: string[] = [];
  await page.route(
    /^https?:\/\/(?:(?:preview|private-site)\.example\.test|localhost:5173)\//,
    async (route) => {
      requests.push(route.request().url());
      await route.fulfill({
        contentType: 'text/html',
        body: 'Selected preview',
      });
    },
  );
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await page
    .getByRole('button', { name: 'Toggle right panel', exact: true })
    .click();
  await page.getByTestId('right-panel-open-web-preview').click();
  const panel = page.locator('[data-web-shell-web-preview]:visible');
  await expect(
    panel.getByRole('textbox', { name: 'Development URL' }),
  ).toHaveValue('');
  const candidate = panel.getByRole('button', {
    name: /preview\.example\.test.*Published #2/,
  });
  await expect(
    panel.getByRole('button', { name: /Published #1/ }),
  ).toBeVisible();
  await expect(candidate).toBeVisible();
  await expect(
    panel.getByRole('button', { name: /localhost:5173/ }),
  ).toBeVisible();
  await expect(panel).toContainText('not a remote workspace');
  await expect(panel).not.toContainText('private-');
  await expect(panel.locator('iframe')).toHaveCount(0);
  await panel.screenshot({ path: info.outputPath('desktop.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(candidate).toBeInViewport();
  await panel.screenshot({ path: info.outputPath('narrow.png') });
  expect(requests).toEqual([]);
  await candidate.click();
  await expect(
    panel
      .frameLocator('iframe')
      .frameLocator('iframe')
      .getByText('Selected preview'),
  ).toBeVisible();
  expect(requests).toEqual([url]);
});
