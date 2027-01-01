import { expect, type Locator, type Page } from '@playwright/test';

/**
 * A plain click on a desktop PR entry opens the in-app decision console, so the
 * session details popover is reached by hovering and dismissed by moving away.
 */
export async function openPrDetailsByHover(
  page: Page,
  trigger: Locator,
): Promise<Locator> {
  await trigger.hover();
  const details = page.locator('[data-web-shell-session-details-content]');
  await expect(details).toBeVisible();
  return details;
}

export async function closePrDetailsByMovingAway(page: Page): Promise<void> {
  // Park inside the conversation area: the left rail hover-expands the sidebar,
  // which would remove the header pill this popover belongs to.
  const size = page.viewportSize() ?? { width: 1280, height: 800 };
  await page.mouse.move(Math.round(size.width / 2), size.height - 40);
  await expect(
    page.locator('[data-web-shell-session-details-content]'),
  ).toHaveCount(0);
}
