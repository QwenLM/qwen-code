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

for (const width of [375, 1360]) {
  test(`numbered event snapshot at ${width}px @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 812 });
    const scenario = createWebShellDaemonScenario({
      workspaceCwd: '/tmp/inbox-number',
      sessionId: 'sample',
    });
    await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    await page.route('**/daemon/inbox', (route) =>
      route.fulfill({
        json: {
          events: [
            {
              id: 'a',
              version: '1',
              kind: 'turn_completed',
              summary: 'Recorded completion',
              occurredAt: 1,
              eventNumber: 123,
            },
          ],
        },
      }),
    );
    await page.goto('/event-inbox?lang=en');
    await page.getByRole('button', { name: 'Numbered events' }).click();
    const record = page
      .getByRole('article')
      .filter({ hasText: 'Recorded completion' });
    await expect(
      record.getByRole('button', { name: 'Copy number E123' }),
    ).toBeVisible();
    await expect(record.getByText('Copy link')).toBeVisible();
    await page
      .context()
      .grantPermissions(['clipboard-read', 'clipboard-write']);
    await record.getByText('Copy link').click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(`${new URL(page.url()).origin}/event-inbox?inboxEvent=E123`);
    expect(
      await record.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
  });
}
