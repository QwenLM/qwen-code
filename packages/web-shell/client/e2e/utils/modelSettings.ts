import type { Locator, Page } from '@playwright/test';

/** One model row in Settings → Models, matched by its display name. */
export function modelRow(page: Page, name: string): Locator {
  return page
    .getByTestId('model-management')
    .getByRole('row')
    .filter({
      has: page.getByText(name, { exact: true }),
    });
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
  action: 'Provider configuration' | 'Delete',
): Promise<void> {
  const items = await openModelActions(page, name);
  await items.filter({ hasText: action }).click();
}
