/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from '@playwright/test';
import { createGitWorkspaceScenario } from './utils/gitScenario';
import { installMockDaemon } from './utils/mockDaemon';

test('wraps long lines inside the Changes panel @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createGitWorkspaceScenario();
  const removed = '  https://example.com/' + 'a'.repeat(180);
  const added = '    ' + 'x'.repeat(240);
  const context = '  return result;';
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.route('**/git/diff/file?**', (route) =>
    route.fulfill({
      json: {
        v: 1,
        available: true,
        workspaceCwd: scenario.workspaceCwd,
        path: 'src/foo.ts',
        hunks: [
          {
            oldStart: 1,
            oldLines: 2,
            newStart: 1,
            newLines: 2,
            lines: ['-' + removed, '+' + added, ' ' + context],
          },
        ],
      },
    }),
  );

  await page.goto('/session/' + encodeURIComponent(scenario.sessionId), {
    waitUntil: 'domcontentloaded',
  });
  await page.locator('[data-web-shell-environment-toggle]').click();
  await page
    .getByTestId('environment-panel')
    .getByRole('button', { name: /Changes/ })
    .click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /src\/foo\.ts/ }).click();
  await page.setViewportSize({ width: 560, height: 760 });

  for (const [text, gutter, wraps] of [
    [removed, ['1', '', '-'], true],
    [added, ['', '1', '+'], true],
    [context, ['2', '2', ''], false],
  ] as const) {
    const content = dialog.locator('code').filter({ hasText: text.trim() });
    await expect(content).toBeVisible();
    expect(await content.innerText()).toBe(text);
    const layout = await content.evaluate((line) => {
      const row = line.parentElement!;
      const labels = Array.from(row.children).filter((cell) => cell !== line);
      return {
        fits: line.scrollWidth <= line.clientWidth,
        wraps:
          line.clientHeight >
          Math.ceil(parseFloat(getComputedStyle(line).lineHeight)),
        gutter: labels.map((cell) => cell.textContent?.trim()),
        aligned: labels.every(
          (cell) =>
            cell.getBoundingClientRect().top ===
            line.getBoundingClientRect().top,
        ),
      };
    });
    expect(layout).toEqual({ fits: true, wraps, gutter, aligned: true });
  }
});
