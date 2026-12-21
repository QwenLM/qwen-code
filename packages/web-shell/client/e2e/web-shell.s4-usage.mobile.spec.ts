import { expect, test } from './utils/test';

const FIXTURE = '/e2e/fixtures/s4-usage-managed.html';

// The fixture wrapper is the scroll container, so document-level overflow
// would stay 0 through a real horizontal regression; measure the wrapper.
async function wrapperOverflow(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const root = document.querySelector('[data-web-shell-root]')!;
    return root.scrollWidth - root.clientWidth;
  });
}

// The drawer is `position: fixed` (invisible to the outer wrapper) and vaul
// appends a `::after` rubber-band pseudo-element at `left: 100%; width: 200%`
// that inflates drawer-content.scrollWidth to 3×clientWidth; measure the
// drawer's real inner shell and tabpanel boxes instead.
async function drawerOverflow(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const drawer = document.querySelector('[data-slot="drawer-content"]');
    if (!drawer || drawer.clientWidth <= 0) {
      throw new Error('drawer-content missing or collapsed');
    }
    const shell = drawer.querySelector<HTMLElement>(':scope > div');
    const tabpanel = drawer.querySelector<HTMLElement>('[role="tabpanel"]');
    if (!shell || !tabpanel || tabpanel.clientWidth <= 0) {
      throw new Error('drawer inner shell or tabpanel missing');
    }
    return Math.max(
      shell.scrollWidth - shell.clientWidth,
      tabpanel.scrollWidth - tabpanel.clientWidth,
    );
  });
}

test('the right panel drawer offers and opens usage on a phone @smoke', async ({
  page,
}) => {
  await page.goto(`${FIXTURE}?view=panel`);
  const actions = page.locator('[data-testid="right-panel-empty-actions"]');
  await expect(actions).toBeVisible();
  await actions.getByRole('button', { name: 'Usage & Time' }).click();
  await expect(page.locator('[data-testid="token-usage-hero"]')).toBeVisible();
  expect(await drawerOverflow(page)).toBeLessThanOrEqual(0);
});

for (const view of ['rich', 'sparse'] as const) {
  test(`Managed usage tab fits a phone viewport (${view}) @smoke`, async ({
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
    expect(await wrapperOverflow(page)).toBeLessThanOrEqual(0);
  });
}
