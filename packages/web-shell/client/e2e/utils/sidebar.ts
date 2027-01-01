import type { Page } from '@playwright/test';

export async function selectSidebarView(
  page: Page,
  name: 'Workspace' | 'Recently visited' | 'Recent activity',
) {
  const header = page.locator('[data-session-view-header]');
  const trigger = header.getByRole('button', {
    name: 'Display options',
    exact: true,
  });
  const option = page
    .getByRole('group', { name: 'View by', exact: true })
    .getByRole('menuitemradio', { name, exact: true });
  if (await page.evaluate(() => navigator.maxTouchPoints > 0)) {
    await trigger.tap();
    await option.tap();
  } else {
    await header.hover();
    await trigger.click();
    await option.click();
  }
  await option.waitFor({ state: 'hidden' });
}

export async function openRecentActivity(page: Page) {
  await selectSidebarView(page, 'Recent activity');
  return page.getByTestId('recent-sessions');
}

export async function openSidebarSettings(page: Page) {
  await page.locator('[data-web-shell-rail-more-trigger]').click();
  await page
    .locator('[data-web-shell-sidebar-more] [data-web-shell-rail-settings]')
    .click();
}
