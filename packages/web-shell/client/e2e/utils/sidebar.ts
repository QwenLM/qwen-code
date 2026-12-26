import type { Page } from '@playwright/test';

export async function openSidebarSettings(page: Page) {
  await page.locator('[data-web-shell-rail-more-trigger]').click();
  await page
    .locator('[data-web-shell-sidebar-more] [data-web-shell-rail-settings]')
    .click();
}
