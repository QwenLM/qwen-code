import type { Page } from '@playwright/test';

export async function openSidebarSettings(page: Page) {
  await page.locator('[data-web-shell-settings-shortcut]').click();
}
