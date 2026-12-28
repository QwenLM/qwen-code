/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const workspaceCwd = '/tmp/event-inbox-focus-e2e/project';

function sessions() {
  return [
    {
      sessionId: 'idle-session',
      displayName: 'Baseline chat',
      hasActivePrompt: false,
      workspaceCwd,
      clientCount: 1,
      updatedAt: '2026-12-14T10:00:00.000Z',
    },
    {
      sessionId: 'error-session',
      displayName: 'Fix flaky parser',
      hasTurnError: true,
      hasActivePrompt: false,
      workspaceCwd,
      clientCount: 1,
      updatedAt: '2026-12-14T10:01:00.000Z',
    },
  ];
}

test('Filters can be collapsed and reopened without Assist @smoke', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 568, height: 320 });
  await installMockDaemon(
    page,
    createWebShellDaemonScenario({
      workspaceCwd,
      sessionId: 'idle-session',
      sessions: sessions(),
    }),
    { baseURL },
  );
  await page.route('**/daemon/inbox/agent', (route) =>
    route.fulfill({ json: { models: [], messages: [] } }),
  );
  await page.route('**/daemon/inbox', (route) =>
    route.fulfill({ json: { events: [] } }),
  );
  await page.goto('/event-inbox');
  const search = page.getByTestId('event-inbox-search');
  const summary = page
    .locator('details')
    .filter({ has: search })
    .locator('summary');
  await expect(search).toBeVisible();
  await summary.click();
  await expect(search).toBeHidden();
  await summary.press('Enter');
  await expect(search).toBeVisible();
  await page.getByRole('button', { name: 'Numbered events' }).click();
  await expect(search).toBeVisible();
  await summary.press('Enter');
  await expect(search).toBeHidden();
});

for (const width of [375, 1360]) {
  test(`Event Inbox search keeps filters open and focus after clearing at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await installMockDaemon(
      page,
      createWebShellDaemonScenario({
        workspaceCwd,
        sessionId: 'idle-session',
        sessions: sessions(),
        capabilities: {
          workspaces: [
            { id: 'project', cwd: workspaceCwd, trusted: true, primary: true },
          ],
        },
      }),
      { baseURL: String(testInfo.project.use.baseURL) },
    );
    await page.route('**/daemon/inbox/agent', (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill({
          json: {
            models: [{ id: 'model', label: 'Model' }],
            messages: [],
          },
        });
      }
      return route.fulfill({ status: 404, json: {} });
    });
    await page.route('**/daemon/inbox/agent/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/status')) {
        return route.fulfill({
          json: {
            mode: 'assist',
            queued: 0,
            running: 0,
            callsLastHour: 0,
            createdLastDay: 0,
          },
        });
      }
      if (path.endsWith('/cases'))
        return route.fulfill({ json: { items: [] } });
      return route.fulfill({ status: 404, json: {} });
    });
    await page.route('**/daemon/inbox', (route) =>
      route.fulfill({ json: { events: [] } }),
    );
    await page.route('**/daemon/inbox/events/123', (route) =>
      route.fulfill({
        json: {
          event: {
            id: 'deep-event',
            version: 'v1',
            kind: 'turn_completed',
            eventNumber: 123,
            workspaceId: 'project',
            sessionId: 'idle-session',
            summary: 'Deep linked record',
            occurredAt: 1,
          },
        },
      }),
    );

    const agent = page.getByRole('region', { name: 'Inbox Agent' });
    const exitAgentToInbox = async () => {
      await expect(agent).toBeVisible();
      await agent
        .getByRole('button', { name: 'All events', exact: true })
        .click();
      await expect(agent).toHaveCount(0);
    };

    await page.goto('/event-inbox');
    await exitAgentToInbox();
    const search = page.getByTestId('event-inbox-search');
    await expect(search).toBeHidden();
    await page.getByTestId('event-inbox-tab-all').click();
    await page
      .locator('details')
      .filter({ has: search })
      .locator('summary')
      .click();
    await expect(search).toBeVisible();
    await search.click();
    await page.keyboard.type('#123');
    await expect(search).toHaveValue('#123');
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
    await expect(search).toHaveValue('');
    await expect(search).toBeVisible();
    await expect(search).toBeFocused();
    await page.keyboard.type('#321');
    await expect(search).toHaveValue('#321');
    await expect(search).toBeFocused();

    await page.goto('/event-inbox?inboxEvent=E123');
    await expect(page.getByText('Deep linked record')).toBeVisible();
    await expect(agent).toHaveCount(0);
    const deepSearch = page.getByTestId('event-inbox-search');
    await expect(deepSearch).toBeVisible();
    await expect(deepSearch).toHaveValue('E123');
    await deepSearch.focus();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
    await expect(deepSearch).toHaveValue('');
    await expect(deepSearch).toBeVisible();
    await expect(deepSearch).toBeFocused();
    await page.keyboard.type('#321');
    await expect(deepSearch).toHaveValue('#321');
    await expect(deepSearch).toBeFocused();

    await page.goto('/event-inbox');
    await exitAgentToInbox();
    const numberedSearch = page.getByTestId('event-inbox-search');
    await expect(numberedSearch).toBeHidden();
    await page.getByRole('button', { name: 'Numbered events' }).click();
    await expect(numberedSearch).toBeVisible();
    await numberedSearch.click();
    await page.keyboard.type('#123');
    await expect(numberedSearch).toHaveValue('#123');
    await expect(numberedSearch).toBeVisible();
    await expect(numberedSearch).toBeFocused();
    await page.keyboard.press('Backspace');
    await expect(numberedSearch).toHaveValue('#12');
    await expect(numberedSearch).toBeFocused();
  });
}
