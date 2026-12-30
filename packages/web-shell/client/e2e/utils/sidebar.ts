import type { Page } from '@playwright/test';

export async function openRecentActivity(page: Page) {
  const recent = page.getByTestId('recent-sessions');
  await recent
    .getByRole('button', { name: 'Recent activity', exact: true })
    .click();
  return recent;
}

export async function openSidebarSettings(page: Page) {
  await page.locator('[data-web-shell-rail-more-trigger]').click();
  await page
    .locator('[data-web-shell-sidebar-more] [data-web-shell-rail-settings]')
    .click();
}
