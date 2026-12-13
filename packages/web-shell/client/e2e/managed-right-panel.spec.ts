import { expect, test } from './utils/test';
import {
  mockManagedRightPanelRoutes,
  openManagedSession,
  RP_SESSION_1,
} from './utils/managedRightPanel';

test('Managed tool results open in the shared docked right panel @smoke', async ({
  page,
}, testInfo) => {
  await mockManagedRightPanelRoutes(page);
  const errors = await openManagedSession(page, RP_SESSION_1);
  await page.getByRole('button', { name: 'Outputs', exact: true }).click();
  const aside = page.locator('aside[aria-label="Right panel"]');
  await expect(aside).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Outputs' })).toBeVisible();
  await expect(page.locator('[data-managed-output-bytes="5"]')).toContainText(
    'hello',
  );
  await page.screenshot({
    path: testInfo.outputPath('panel-docked-desktop.png'),
  });

  // Add menu lists the contribution while a tab is active.
  await page.locator('button[aria-label="Add panel"]').click();
  await expect(page.getByRole('menuitem', { name: 'Outputs' })).toBeVisible();
  await page.keyboard.press('Escape');

  // Closing the last tab leaves the shared empty state; the action reopens.
  await page.locator('button[aria-label="Close Outputs"]').click();
  const empty = page.locator('[data-testid="right-panel-empty-actions"]');
  await expect(empty).toBeVisible();
  // The long hint must ellipsize inside the panel, not push the chevron out.
  const asideBox = (await aside.boundingBox())!;
  const emptyBox = (await empty.boundingBox())!;
  expect(emptyBox.x + emptyBox.width).toBeLessThanOrEqual(
    asideBox.x + asideBox.width,
  );
  await expect(
    empty
      .getByRole('button', { name: /Outputs/ })
      .locator('svg')
      .last(),
  ).toBeInViewport();
  await page.screenshot({
    path: testInfo.outputPath('panel-empty-desktop.png'),
  });
  await empty.getByRole('button', { name: /Outputs/ }).click();
  await expect(page.getByRole('tab', { name: 'Outputs' })).toBeVisible();

  // Header toggle closes the panel.
  await page.locator('button[aria-label="Toggle right panel"]').click();
  await expect(aside).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('floating-to-docked hand-over keeps focus on the task toggle (StrictMode root) @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await mockManagedRightPanelRoutes(page);
  const errors = await openManagedSession(page, RP_SESSION_1);
  await page.getByRole('button', { name: 'Outputs', exact: true }).click();
  const aside = page.locator('aside[aria-label="Right panel"]');
  await expect(aside).toBeVisible();

  // The wide task panel owns the dock, so the right panel hand-overs to a
  // floating drawer and back when the task panel closes. The app root renders
  // under StrictMode; a stale unmountedRef would let the hand-over's FocusScope
  // unmount steal focus back to the Outputs opener while the panel stays open.
  const tasks = page.getByRole('button', { name: 'Session tasks' });
  await tasks.click();
  await expect(page.locator('[role="dialog"]')).toBeVisible();
  // The modal drawer makes the background inert, so reach the toggle via DOM.
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((node) =>
      (node.getAttribute('aria-label') || node.textContent || '').includes(
        'Session tasks',
      ),
    );
    button?.focus();
    button?.click();
  });
  await expect(aside).toBeVisible();
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
  const focused = await page.evaluate(
    () =>
      document.activeElement?.getAttribute('aria-label') ||
      document.activeElement?.textContent,
  );
  expect(focused).toContain('Session tasks');
  expect(errors).toEqual([]);
});

test('Managed right panel never carries tabs across sessions', async ({
  page,
}) => {
  await mockManagedRightPanelRoutes(page);
  const errors = await openManagedSession(page, RP_SESSION_1);
  await page.getByRole('button', { name: 'Outputs', exact: true }).click();
  await expect(page.locator('[data-managed-output-bytes="5"]')).toContainText(
    'hello',
  );
  await page.getByText('Second conversation').click();
  await expect(page.locator('aside[aria-label="Right panel"]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Outputs', exact: true }).click();
  await expect(page.locator('[data-managed-output-bytes="7"]')).toContainText(
    'world!!',
  );
  await expect(page.locator('[data-managed-output-bytes="5"]')).toHaveCount(0);
  expect(errors).toEqual([]);
});
