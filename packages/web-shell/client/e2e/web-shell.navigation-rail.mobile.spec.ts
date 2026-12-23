import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

test('the phone navigation sheet exposes one touchable host action @smoke', async ({
  page,
  baseURL,
}) => {
  await installMockDaemon(page, createWebShellDaemonScenario(), { baseURL });
  await page.goto('/e2e/navigation-rail-harness.html?environment&light');
  await page.getByRole('button', { name: 'Toggle menu' }).tap();
  await page.locator('[data-web-shell-navigation-trigger]').tap();
  const sheet = page.locator('[data-web-shell-sidebar-more]');
  const action = sheet.getByRole('button', { name: 'Environment' });
  await action.tap();
  await expect(action).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('button[aria-label="Environment"]')).toHaveCount(1);
});
