import { expect, test } from './utils/test';

test('@smoke rejected credential saves keep keyboard focus in the dialog', async ({
  page,
}) => {
  await page.route('**/workspaces/github/credentials/status', (route) =>
    route.fulfill({
      json: {
        workspaceId: 'one',
        configured: false,
        source: 'none',
        localGhFallbackEnabled: false,
      },
    }),
  );
  await page.route('**/workspaces/github/credentials/set', (route) =>
    route.fulfill({
      status: 403,
      json: { error: { code: 'forbidden', message: 'Operator required' } },
    }),
  );
  await page.goto('/e2e/fixtures/managed-git-credentials.html');
  const opener = page.getByRole('button', { name: 'Open credentials' });
  await opener.click();
  const dialog = page.getByRole('dialog');
  const token = dialog.getByLabel('GitHub token');
  await token.fill('synthetic-test-value');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('alert')).toHaveText('Operator required');
  await expect(token).toHaveValue('');
  await expect(token).toBeFocused();
  for (const key of ['Tab', 'Shift+Tab']) {
    for (let i = 0; i < 5; i++) {
      await page.keyboard.press(key);
      await expect(dialog.locator(':focus')).toHaveCount(1);
    }
  }
  await page.keyboard.press('Escape');
  await expect(opener).toBeFocused();
});
