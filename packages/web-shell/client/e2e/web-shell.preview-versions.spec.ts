/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

for (const width of [1440, 390]) {
  test(`opens the published page only on request at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme: width === 390 ? 'dark' : 'light' });
    const publishedUrl = 'https://preview.example.test/demo?v=2';
    const createdAt = '2026-09-07T12:34:00.000Z';
    const scenario = createWebShellDaemonScenario({
      capabilities: { features: ['session_events', 'session_artifacts'] },
      events: [
        userTextEvent('Save the page', { id: 1, promptId: 'round-7' }),
        toolCallEvent('publish', 'Artifact', {}, { id: 2 }),
        turnCompleteEvent('done', { id: 3 }),
      ],
      artifacts: [
        {
          id: 'history',
          title: 'September report',
          kind: 'html',
          storage: 'published',
          source: 'tool',
          status: 'available',
          retention: 'restorable',
          clientRetained: false,
          turnId: 'round-7',
          toolName: 'Artifact',
          toolCallId: 'publish',
          createdAt,
          updatedAt: createdAt,
          url: 'file:///snapshots/report.html',
          metadata: { artifactType: 'web_preview_snapshot', publishedUrl },
        },
      ],
    });
    await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    await page.route('**/artifacts/history/content', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<h1>Archived report</h1>',
      }),
    );
    let requests = 0;
    await page.route(publishedUrl, (route) => {
      requests++;
      return route.fulfill({
        contentType: 'text/html',
        body: '<h1>Current report</h1>',
      });
    });
    await page.goto(`/session/${scenario.sessionId}?language=en`);
    await page
      .locator(
        '[data-web-shell-message-list] [title="September report"] > button',
      )
      .click();
    const saved = page.locator('[data-web-shell-saved-preview]');
    await expect(saved.locator('iframe')).toHaveAttribute(
      'sandbox',
      'allow-scripts',
    );
    await expect(saved).toContainText('Saved version');
    await expect(saved.locator('time')).toHaveAttribute('datetime', createdAt);
    await expect(saved).toContainText('Turn ID: round-7');
    await expect(saved.locator('bdi')).toBeInViewport({ ratio: 1 });
    await expect(
      saved.getByRole('button', { name: 'Open live page' }),
    ).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: testInfo.outputPath('saved.png') });
    expect(await saved.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
    expect(requests).toBe(0);
    await saved.getByRole('button', { name: 'Open live page' }).click();
    await expect(page.getByText('Live page', { exact: true })).toBeVisible();
    await expect(
      page
        .frameLocator('iframe[title="Web preview frame"]')
        .frameLocator('iframe')
        .getByRole('heading'),
    ).toHaveText('Current report');
    expect(requests).toBe(1);
    await page.screenshot({ path: testInfo.outputPath('live.png') });
  });
}
