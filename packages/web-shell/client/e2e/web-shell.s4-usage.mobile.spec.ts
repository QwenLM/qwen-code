import { expect, test } from './utils/test';

const FIXTURE = '/e2e/fixtures/s4-usage-managed.html';

test('the right panel drawer offers and opens usage on a phone', async ({
  page,
}) => {
  await page.goto(`${FIXTURE}?view=panel`);
  const actions = page.locator('[data-testid="right-panel-empty-actions"]');
  await expect(actions).toBeVisible();
  await actions.getByRole('button').click();
  await expect(page.locator('[data-testid="token-usage-hero"]')).toBeVisible();
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});

for (const view of ['rich', 'sparse'] as const) {
  test(`Managed usage tab fits a phone viewport (${view})`, async ({
    page,
  }) => {
    await page.goto(`${FIXTURE}?view=${view}`);
    await expect(
      page.locator('[data-testid="token-usage-hero"]'),
    ).toBeVisible();
    await page.evaluate(() => {
      const board = document.querySelector<HTMLDetailsElement>(
        '[data-testid="token-usage-time"]',
      );
      if (board && !board.open) {
        board.open = true;
        board.dispatchEvent(new Event('toggle'));
      }
    });
    await expect(
      page.locator('[data-testid="token-usage-tool-time-unavailable"]'),
    ).toBeVisible();
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
}
