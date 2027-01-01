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

test('keeps keyboard focus in the list when a task disappears', async ({
  page,
  baseURL,
}) => {
  const scenario = createWebShellDaemonScenario();
  scenario.capabilities.features.push('scheduled_task_owner_selection');
  await installMockDaemon(page, scenario, { baseURL: baseURL! });
  const tasks = ['alpha', 'beta'].map((name) => ({
    id: name,
    name,
    prompt: 'Check changes',
    enabled: true,
    recurring: true,
    createdAt: 1,
    lastFiredAt: null,
    nextRunAt: null,
    cron: '0 9 * * *',
    sessionId: null,
    runs: [],
  }));
  await page.route('**/scheduled-tasks', (route) =>
    route.fulfill({ json: { tasks } }),
  );
  await page.route('**/scheduled-tasks/*', (route) => {
    expect(new URL(route.request().url()).pathname).toBe(
      `/scheduled-tasks/${tasks[0]!.id}`,
    );
    if (route.request().method() === 'DELETE') {
      tasks.shift();
      return route.fulfill({ json: { ok: true } });
    }
    expect(route.request().method()).toBe('PATCH');
    expect(route.request().postDataJSON()).toMatchObject({ enabled: false });
    tasks[0]!.enabled = false;
    return route.fulfill({ json: tasks[0] });
  });

  await page.goto('/scheduled-tasks?language=en-US');
  const search = page.getByRole('searchbox');
  await search.fill('alpha');
  await page.getByRole('button', { name: 'Enabled 1' }).click();
  await page.getByRole('switch').press('Space');
  await expect(page.getByText('No matching tasks')).toBeVisible();
  await expect(search).toBeFocused();
  await page.getByRole('button', { name: 'All 1' }).click();
  for (const name of ['alpha', 'beta']) {
    await search.fill(name);
    await page
      .getByRole('button', { name: 'More task actions' })
      .press('Enter');
    page.once('dialog', (dialog) => dialog.accept());
    await page.getByRole('menuitem', { name: 'Delete' }).press('Enter');
    await expect(
      name === 'alpha'
        ? search
        : page.getByRole('button', { name: 'New scheduled task' }),
    ).toBeFocused();
  }
});

for (const mobile of [false, true]) {
  test.describe(mobile ? 'phone' : 'desktop', () => {
    test.use({
      hasTouch: mobile,
      viewport: mobile
        ? { width: 375, height: 812 }
        : { width: 1280, height: 800 },
    });
    test('scheduled task actions remain reachable', async ({
      page,
      baseURL,
    }, info) => {
      const scenario = createWebShellDaemonScenario({
        workspaceCwd: '/tmp/s2-fixture',
      });
      await installMockDaemon(page, scenario, { baseURL: baseURL! });
      const task = {
        id: 's2',
        name: 'Daily dependency check',
        prompt: 'Summarize recent changes. '.repeat(20),
        enabled: true,
        recurring: true,
        createdAt: 1,
        lastFiredAt: 120000,
        nextRunAt: null,
        cron: '0 9 * * *',
        sessionId: null,
        runs: [{ at: 120000, sessionDispatchFailed: true }],
      };
      await page.route('**/scheduled-tasks', (route) =>
        route.fulfill({
          json: {
            tasks: [
              task,
              {
                ...task,
                id: 's2-quiet',
                name: 'Watch releases',
                gate: './check',
                gateStatus: {
                  lastOutcome: 'quiet',
                  lastAt: 180000,
                  quietSinceDelivery: 1,
                  consecutiveFailures: 0,
                },
                runs: [{ ...task.runs[0], sessionId: 's' }],
              },
            ],
          },
        }),
      );
      await page.goto(
        `/scheduled-tasks?language=en-US&theme=${mobile ? 'dark' : 'light'}`,
      );
      for (const text of [
        task.name,
        'Dispatch failed · no session',
        'Gate quiet · no prompt sent',
        'Fell back to task session',
      ])
        await expect(page.getByText(text, { exact: true })).toBeVisible();
      await expect(page.getByRole('switch').first()).toBeInViewport();
      await expect(
        page.getByRole('button', { name: 'Run now' }).first(),
      ).toBeInViewport();
      const promptPreview = page.getByTitle(task.prompt.trim()).first();
      await expect(promptPreview).toBeVisible();
      const previewMetrics = await promptPreview.evaluate((el) => ({
        height: el.getBoundingClientRect().height,
        clientHeight: el.clientHeight,
        lineHeight: parseFloat(getComputedStyle(el).lineHeight),
      }));
      expect(previewMetrics.height).toBeGreaterThan(0);
      expect(previewMetrics.clientHeight).toBeLessThanOrEqual(
        previewMetrics.lineHeight + 1,
      );
      const more = page
        .getByRole('button', { name: 'More task actions' })
        .first();
      const edit = page.getByRole('menuitem', { name: 'Edit' });
      await expect(edit).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: 'Edit', exact: true }),
      ).toHaveCount(0);
      await page.screenshot({ path: info.outputPath('cards.png') });
      if (mobile) await more.tap();
      else await more.press('Enter');
      await expect(
        page.getByRole('menuitem', { name: 'Delete' }),
      ).toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: info.outputPath('menu.png') });
      await page.keyboard.press('Escape');
      await expect(more).toBeFocused();
      if (mobile) {
        await more.tap();
        await edit.tap();
      } else {
        await more.press('Enter');
        await edit.press('Enter');
      }
      await expect(
        page.getByRole('textbox', { name: 'Prompt', exact: true }),
      ).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(
        page.getByRole('textbox', { name: 'Prompt', exact: true }),
      ).toBeHidden();
      await expect(more).toBeFocused();
      if (!mobile) {
        await more.click();
        await edit.click();
        await expect(
          page.getByRole('textbox', { name: 'Prompt', exact: true }),
        ).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(
          page.getByRole('textbox', { name: 'Prompt', exact: true }),
        ).toBeHidden();
        await expect(more).toBeFocused();
      }
    });
  });
}
