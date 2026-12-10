import type { Locator, Page } from '@playwright/test';

/** One model row in Settings → Models, matched by its display name. */
export function modelRow(page: Page, name: string): Locator {
  return page
    .getByTestId('model-management')
    .locator('[data-slot="collapsible"]')
    .filter({
      has: page.locator('[class*="nameText"]').getByText(name, {
        exact: true,
      }),
    });
}

/** Opens a collapsed model row so its defaults and provider details show. */
export async function expandModel(page: Page, name: string): Promise<void> {
  const trigger = modelRow(page, name).locator(
    '[data-slot="collapsible-trigger"]',
  );
  if ((await trigger.getAttribute('data-state')) === 'closed')
    await trigger.click();
}

export function modelActionsButton(page: Page, name: string): Locator {
  return page.getByRole('button', {
    name: `Model actions · ${name}`,
    exact: true,
  });
}

/** Opens a row's "⋯" menu and returns its items. */
export async function openModelActions(
  page: Page,
  name: string,
): Promise<Locator> {
  await modelActionsButton(page, name).click();
  return page.getByRole('menuitem');
}

export async function chooseModelAction(
  page: Page,
  name: string,
  action: 'Set current' | 'Delete',
): Promise<void> {
  const items = await openModelActions(page, name);
  await items.filter({ hasText: action }).click();
}
