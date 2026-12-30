/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from '../utils/mockDaemon';
import { gotoSession, installScenario, resolveBaseURL } from './harness';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

function skillEvent(id: string, output: string) {
  return toolCallEvent(
    id,
    'skill',
    { skill: 'review', args: 'private arguments' },
    { id: 2, rawOutput: output as unknown as Record<string, unknown> },
  );
}

test('keeps Skill card touch target and density rules active on coarse pointers', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Run skills', { id: 1 }),
      skillEvent('skill-1', 'Review changes'),
      skillEvent('skill-2', 'Second summary'),
      skillEvent('skill-3', 'Third summary'),
      assistantTextEvent('Done', { id: 3 }),
      turnCompleteEvent('prompt-skill-density', { id: 4 }),
    ],
  });
  const daemon = await installScenario(
    page,
    scenario,
    resolveBaseURL(testInfo),
  );
  await gotoSession(page, scenario, daemon, 'dark');

  await expect
    .poll(() =>
      page.evaluate(() => matchMedia('(any-pointer: coarse)').matches),
    )
    .toBe(true);
  await page.getByRole('button', { name: 'Expand steps', exact: true }).click();
  await page.getByText('Called 3 other tools', { exact: true }).click();

  const rows = page.locator('[data-transcript-tool-call-id]');
  await expect(rows).toHaveCount(3);
  const firstRow = rows.first();
  const firstHeader = firstRow.locator('[role="button"]').first();
  await expect(firstHeader).toBeVisible();
  await expect
    .poll(() => firstHeader.evaluate((el) => getComputedStyle(el).minHeight))
    .toBe('44px');
  await firstHeader.click();
  await expect(firstRow.getByText('Arguments', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      firstRow
        .locator('section')
        .first()
        .evaluate((el) => getComputedStyle(el).display),
    )
    .toBe('grid');
});

test('keeps the single Skill summary touch target on coarse pointers', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Run skill', { id: 1 }),
      skillEvent('skill-1', 'Review changes'),
      assistantTextEvent('Done', { id: 3 }),
      turnCompleteEvent('prompt-skill-summary', { id: 4 }),
    ],
  });
  const daemon = await installScenario(
    page,
    scenario,
    resolveBaseURL(testInfo),
  );
  await gotoSession(page, scenario, daemon, 'dark');
  await page.getByRole('button', { name: 'Expand steps', exact: true }).click();
  const summary = page
    .locator('button[aria-expanded]')
    .filter({ hasText: 'Skill' })
    .first();
  await expect(summary).toBeVisible();
  await expect
    .poll(() => summary.evaluate((el) => getComputedStyle(el).minHeight))
    .toBe('44px');
});
