import { expect, test } from './utils/test';
import {
  mockManagedRightPanelRoutes,
  openManagedSession,
  RP_SESSION_1,
} from './utils/managedRightPanel';

test('Managed tool results open in the shared drawer on mobile @smoke', async ({
  page,
}, testInfo) => {
  await mockManagedRightPanelRoutes(page);
  const errors = await openManagedSession(page, RP_SESSION_1);
  await page
    .getByTestId('chat-context-header')
    .getByRole('button', { name: 'Toggle right panel' })
    .click();
  const dialog = page.locator('[role="dialog"]');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('tab', { name: 'Outputs' })).toBeVisible();
  await expect(dialog.locator('[data-managed-output-bytes="5"]')).toContainText(
    'hello',
  );
  await page.screenshot({
    path: testInfo.outputPath('panel-drawer-mobile.png'),
  });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(errors).toEqual([]);
});
