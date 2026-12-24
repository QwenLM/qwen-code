/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';
import {
  activeRowOf,
  chooseFilter,
  expectFilter,
  openTrajectory,
  recordMeta,
  resizePanel,
  sessionUpdate,
  transcriptEvents,
} from './utils/trajectoryFixture';

test('links chat tools and replies to selected records and back @smoke', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const events = transcriptEvents(1);
  events.push(
    sessionUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Final response' },
      _meta: recordMeta('final'),
    }),
  );
  const scenario = createWebShellDaemonScenario({
    events,
    transcriptPage: { events },
  });
  await installMockDaemon(page, scenario, { baseURL: baseURL! });
  await page.goto(`/session/${scenario.sessionId}`);
  const chat = page.locator('[data-web-shell-message-list]');
  const links = chat.getByRole('button', { name: 'Show in trajectory' });
  await chat.getByRole('button', { name: 'Expand steps' }).click();
  await expect(links).toHaveCount(2);
  await links.first().click();
  const grid = page.getByTestId('trajectory-rows');
  const selected = grid.locator('[aria-selected="true"]');
  await expect(selected).toContainText('note-1.txt');
  await selected.click();
  const detail = page.getByTestId('trajectory-detail');
  await detail.getByText('Raw JSON').click();
  await expect(detail.locator('[data-section="raw"] pre')).toContainText(
    'file_path',
  );
  await detail.getByRole('button', { name: 'Show in chat' }).click();
  await expect(chat.locator('[class*="_flash_"]')).toContainText('note-1.txt');
  await links.last().click();
  await expect(selected).toContainText('Final response');
  await selected.click();
  await detail.getByRole('button', { name: 'Show in chat' }).click();
  await expect(chat.locator('[class*="_flash_"]')).toContainText(
    'Final response',
  );
});

test('does not guess by text or ordinal across history windows @smoke', async ({
  page,
  baseURL,
}) => {
  const answer = (id: string) =>
    sessionUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Same reply' },
      _meta: recordMeta(id),
    });
  const prompt = transcriptEvents(1)[0]!;
  const scenario = createWebShellDaemonScenario({
    events: [prompt, answer('chat')],
    transcriptPage: { events: [prompt, answer('trajectory')] },
  });
  await installMockDaemon(page, scenario, { baseURL: baseURL! });
  await page.goto(`/session/${scenario.sessionId}`);
  await page.getByRole('button', { name: 'Show in trajectory' }).click();
  const panel = page.getByTestId('trajectory-panel');
  await expect(panel.getByText(/No unique match/)).toBeVisible();
  await expect(panel.locator('[aria-selected="true"]')).toHaveCount(0);
  await panel.getByText('Same reply').click();
  const detail = page.getByTestId('trajectory-detail');
  await detail.getByRole('button', { name: 'Show in chat' }).click();
  await expect(detail.getByText(/No unique match/)).toBeVisible();
});

test('shows recorded trends and reveals insight rows @smoke', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  const usage = (inputTokens: number) =>
    sessionUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: { usage: { inputTokens, outputTokens: 13 } },
    });
  const events = [
    ...transcriptEvents(1),
    usage(1000),
    ...transcriptEvents(1, 2),
    usage(2500),
    sessionUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Compressed history' },
      _meta: {
        ...recordMeta('compressed'),
        contextCompression: {
          phase: 'done',
          originalTokenCount: 2600,
          newTokenCount: 800,
          newTokenCountIsEstimated: true,
        },
      },
    }),
    ...transcriptEvents(20, 3),
    usage(2500),
  ];
  const grid = await openTrajectory(page, baseURL!, {
    transcriptPage: { events },
  });
  await resizePanel(page, 320);
  const panel = page.getByTestId('trajectory-panel');
  const button = (name: string) =>
    panel.getByRole('button', { name, exact: true });
  await button('Tokens').click();
  await expect(button('2513 #2')).toBeVisible();
  await expect(panel.getByLabel('Not recorded').first()).toBeVisible();
  const last = button('2513 #22');
  await expect(last).not.toBeInViewport();
  await last.click();
  await expect(last).toHaveAttribute('aria-current', 'true');
  for (const [view, point] of [
    ['Tokens', '2513 #22'],
    ['Context', '2500 #22'],
  ] as const) {
    await button('Duration').click();
    await button(view).click();
    await expect(button(point)).toHaveAttribute('aria-current', 'true');
    await expect(button(point)).toBeInViewport({ ratio: 0.95 });
  }
  await button('Context').click();
  await expect(button('2500 #2')).toBeVisible();
  await button('2600 → ~800 ↓ Compression').click();
  await expect(await activeRowOf(page, grid)).toContainText(
    'Compressed history',
  );
  const toggle = panel.getByRole('button', { name: /Insights \(1\)/ });
  await toggle.click();
  await panel
    .getByRole('button', { name: /Input tokens ≥ 2×.*1000 → 2500/ })
    .click();
  const active = await activeRowOf(page, grid);
  await expect(active.getByTestId('trajectory-row-request')).toHaveAttribute(
    'data-row-key',
    'req:rec-2-timing',
  );
  mkdirSync(resolve(process.cwd(), '../../.qwen/e2e-tests'), {
    recursive: true,
  });
  await panel.screenshot({
    path: resolve(process.cwd(), '../../.qwen/e2e-tests/trajectory-p4.png'),
  });
  await toggle.click();
  await button('Duration').click();
  await expect(page.getByTestId('trajectory-overview')).toBeVisible();
});

test('returns to chat with the located message inside the viewport @smoke', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const events = transcriptEvents(6);
  const scenario = createWebShellDaemonScenario({
    events,
    transcriptPage: { events },
  });
  await installMockDaemon(page, scenario, { baseURL: baseURL! });
  await page.goto(`/session/${scenario.sessionId}`);
  const chat = page.locator('[data-web-shell-message-list]');
  await page
    .getByRole('button', { name: /Toggle right panel|切换右侧扩展区/ })
    .click();
  await page.getByTestId('right-panel-open-trajectory').click();
  const grid = page.getByTestId('trajectory-rows');
  await expect(grid).toBeVisible();
  // The other direction (chat → trajectory) is covered above. This case
  // starts from the known record; `first()` in the live list is not it.
  const selected = grid
    .getByTestId('trajectory-row-tool')
    .filter({ hasText: 'ReadFile: note-1.txt' });
  await expect(selected).toBeVisible();
  await selected.click();
  const detail = page.getByTestId('trajectory-detail');
  await expect(detail).toContainText('ReadFile: note-1.txt');
  await detail.getByRole('button', { name: 'Show in chat' }).click();
  const flashed = chat.locator('[class*="_flash_"]');
  await expect(flashed).toContainText('note-1.txt');
  // Highlighting is not enough: the row has to be on screen after the panel
  // gives the transcript its width back.
  await expect(flashed).toBeInViewport({ ratio: 0.5 });
});

test('filters slow calls and reveals both rankings in record order @smoke', async ({
  page,
}, testInfo) => {
  const events = transcriptEvents(3);
  events.splice(
    3,
    0,
    sessionUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        usage: { inputTokens: 123, outputTokens: 7, cachedReadTokens: 90 },
      },
    }),
  );
  const grid = await openTrajectory(
    page,
    String(testInfo.project.use.baseURL),
    {
      transcriptPage: { events },
    },
  );
  const metrics = page.getByTestId('trajectory-metrics');
  const before = await metrics.innerText();
  await expectFilter(page, 'Slow calls', 'No threshold');
  await chooseFilter(page, 'Slow calls', '≥ 5 s');
  await expectFilter(page, 'Slow calls', '≥ 5 s');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('trajectory-row-request')).toHaveCount(0);
  expect(await metrics.innerText()).toBe(before);
  await metrics.click();
  const stats = page.getByTestId('trajectory-statistics');
  await expect(stats).toContainText('123 / 7 / 90');
  await stats.getByRole('button').first().click();
  await expect(await activeRowOf(page, grid)).toContainText('#3');
  await expect(stats).toBeHidden();
  await metrics.click();
  await stats.getByRole('button', { name: /130$/ }).click();
  await expect(await activeRowOf(page, grid)).toContainText('#1');
  await expect(grid.getByTestId('trajectory-row-tool')).toHaveText([
    /note-1/,
    /note-2/,
    /note-3/,
  ]);
});
