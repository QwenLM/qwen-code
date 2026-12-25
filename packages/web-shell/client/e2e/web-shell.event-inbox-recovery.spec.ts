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

test('PR binding filters and reversible local Done @smoke', async ({
  page,
}, testInfo) => {
  const workspaceCwd = '/tmp/inbox-recovery';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'author',
    sessions: ['author', 'reviewer'].map((sessionId, i) => ({
      workspaceCwd,
      sessionId,
      displayName: sessionId,
      clientCount: 1,
      hasActivePrompt: !!i,
      isWaitingForPermission: !!i,
      updatedAt: '2026-12-14T10:05:00.000Z',
      prs: [
        {
          number: i + 1,
          url: `https://github.com/example/demo/pull/${i + 1}`,
          state: 'merged' as const,
          source: i ? ('review' as const) : ('create' as const),
        },
      ],
    })),
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto('/event-inbox');
  const cards = page.getByTestId('event-inbox-card');
  const binding = page.getByTestId('event-inbox-binding');
  const done = page.getByTestId('event-inbox-ack-visible');
  await expect(cards).toHaveCount(1);
  await expect(page.getByTestId('event-inbox-merged-group')).toContainText('2');
  await page.getByTestId('event-inbox-merged-group-toggle').click();
  await expect(cards).toHaveCount(3);
  await expect(binding).toBeVisible();
  await binding.selectOption('merged');
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toHaveAttribute(
    'data-event-kind',
    'permission_requested',
  );
  await expect(cards.last()).toContainText('reviewer');
  await page.getByTestId('event-inbox-filter-pr').click();
  await expect(cards).toHaveCount(1);
  await done.click();
  await expect(cards).toHaveCount(0);
  await page.getByTestId('event-inbox-undo').click();
  await expect(cards).toHaveCount(1);
  await binding.selectOption('all');
  await expect(cards).toHaveCount(2);
  await done.click();
  await expect(cards).toHaveCount(0);
  await page.reload();
  await expect(cards).toHaveCount(1);
  await page.getByTestId('event-inbox-tab-resolved').click();
  await expect(cards).toHaveCount(2);
  await cards
    .filter({ hasText: 'author' })
    .getByTestId('event-inbox-restore')
    .click();
  await expect(cards).toHaveCount(1);
  const clear = page.getByTestId('event-inbox-clear');
  page.once('dialog', (dialog) => dialog.dismiss());
  await clear.click();
  await expect(cards).toHaveCount(1);
  page.once('dialog', (dialog) => dialog.accept());
  await clear.click();
  await expect(cards).toHaveCount(0);
  await page.getByTestId('event-inbox-tab-inbox').click();
  await expect(cards).toHaveCount(1);
  await expect(page.getByTestId('event-inbox-merged-group')).toContainText('2');
  await page.getByTestId('event-inbox-merged-group-toggle').click();
  await expect(cards).toHaveCount(3);
});
