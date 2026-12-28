import { expect, test, type Page } from './utils/test';

const alpha = 'model-alpha(openai)';
const beta = 'model-beta(anthropic)';
const gamma = 'model-gamma(openai)';

async function openDemo(page: Page, query = '') {
  await page.goto(`/e2e/model-picker-content-demo.html${query}`);
  await expect(page.locator('[data-demo-composer="left"]')).toBeVisible();
}

async function openPicker(page: Page, pane = 'left') {
  await page
    .locator(`[data-demo-composer="${pane}"] [data-web-shell-model-button]`)
    .click();
  await expect(page.locator(`[data-demo-header="${pane}"]`)).toBeVisible();
}

function row(page: Page, id: string) {
  return page.locator(
    `[data-web-shell-toolbar-popover][data-state="open"] [data-model-id="${id}"], [data-web-shell-model-sheet] [data-model-id="${id}"]`,
  );
}

async function stats(page: Page) {
  return JSON.parse(
    (await page.locator('#demo-stats').textContent()) || '{}',
  ) as {
    mounts: number;
    disposes: number;
    actions: number;
    leftSelections: number;
    rightSelections: number;
  };
}

test('mounts host content and follows each composer current model', async ({
  page,
}) => {
  await openDemo(page);
  await openPicker(page);
  const leftHeader = page.locator('[data-demo-header="left"]');
  await expect(leftHeader).toHaveAttribute('data-current-model', alpha);
  await expect(leftHeader).toHaveAttribute(
    'data-workspace-cwd',
    '/example/left',
  );
  const leftComposerId = await leftHeader.getAttribute('data-composer-id');
  await expect(row(page, alpha)).toContainText('Example Alpha');
  await expect(
    row(page, alpha).locator('[data-web-shell-model-new]'),
  ).toHaveText('New');
  await expect(row(page, alpha)).toContainText('0.5×');
  await expect(row(page, gamma)).toHaveAttribute('aria-disabled', 'true');
  const mounted = (await stats(page)).mounts;

  await page.evaluate((modelId) => {
    window.dispatchEvent(
      new CustomEvent('model-picker-current-model', {
        detail: { pane: 'left', modelId },
      }),
    );
  }, beta);
  await expect(leftHeader).toHaveAttribute('data-current-model', beta);
  expect((await stats(page)).mounts).toBe(mounted);
  await row(page, alpha).hover();
  await expect(leftHeader).toHaveAttribute('data-current-model', beta);
  await page.getByTestId('outside').click();
  await openPicker(page, 'right');
  const rightHeader = page.locator('[data-demo-header="right"]');
  await expect(rightHeader).toHaveAttribute('data-current-model', beta);
  await expect(rightHeader).toHaveAttribute(
    'data-workspace-cwd',
    '/example/right',
  );
  expect(await rightHeader.getAttribute('data-composer-id')).not.toBe(
    leftComposerId,
  );
  await row(page, alpha).click();
  expect((await stats(page)).rightSelections).toBe(1);
  expect((await stats(page)).leftSelections).toBe(0);
});

for (const query of ['', '?reasoning=1', '?reasoning=1&shadow=1&theme=light']) {
  test(`keeps host overlay actions inside the picker ${query}`, async ({
    page,
  }, testInfo) => {
    await openDemo(page, query);
    await openPicker(page);
    if (query.includes('reasoning=1')) {
      await expect(
        row(page, alpha).locator('[data-web-shell-model-row-effort]'),
      ).toHaveText('Medium');
    } else {
      await expect(
        row(page, alpha).locator('[data-web-shell-model-row-effort]'),
      ).toBeHidden();
    }
    await row(page, alpha).focus();
    const overlay = page.locator(
      `[data-demo-overlay="${alpha}"][data-demo-pane="left"]`,
    );
    await expect(overlay).toBeVisible();
    await overlay.getByRole('button', { name: 'Read model details' }).click();
    await expect(page.locator('[data-demo-header="left"]')).toBeVisible();
    expect((await stats(page)).actions).toBe(1);
    expect((await stats(page)).leftSelections).toBe(0);
    await page.screenshot({ path: testInfo.outputPath('host-overlay.png') });
    if (query.includes('shadow=1')) {
      expect(
        await overlay.evaluate(
          (element) => element.getRootNode() instanceof ShadowRoot,
        ),
      ).toBe(true);
      await expect(page.locator('[data-demo-header="left"]')).toHaveAttribute(
        'data-theme',
        'light',
      );
    }
    await overlay
      .getByRole('button', { name: 'Read model details' })
      .press('Escape');
    await expect(overlay).toBeHidden();
    await expect(page.locator('[data-demo-header="left"]')).toBeVisible();
    await page.getByTestId('outside').click();
    await expect(overlay).toHaveCount(0);
    await expect(page.locator('[data-demo-header="left"]')).toHaveCount(0);
    const final = await stats(page);
    expect(final.disposes).toBe(final.mounts);
  });
}

test('disposes filtered rows and mounts fresh content on reopening', async ({
  page,
}) => {
  await openDemo(page, '?manyModels=1');
  await openPicker(page);
  const before = await stats(page);
  await page.getByRole('searchbox').fill('Beta');
  await expect(row(page, alpha)).toHaveCount(0);
  await expect(row(page, beta)).toContainText('Example Beta');
  await expect(page.locator(`[data-demo-overlay="${alpha}"]`)).toHaveCount(0);
  expect((await stats(page)).disposes).toBeGreaterThan(before.disposes);
  await page.getByRole('searchbox').fill('');
  await expect(row(page, alpha)).toContainText('Example Alpha');
  expect((await stats(page)).mounts).toBeGreaterThan(before.mounts);
  await page.getByTestId('outside').click();
  await expect(page.locator('[data-demo-header]')).toHaveCount(0);
  const closed = await stats(page);
  expect(closed.disposes).toBe(closed.mounts);
  await openPicker(page);
  expect((await stats(page)).mounts).toBeGreaterThan(closed.mounts);
});

for (const failure of ['decline', 'throw']) {
  test(`restores unavailable-model content and explanation after ${failure}`, async ({
    page,
  }) => {
    await openDemo(page, `?failure=${failure}`);
    await openPicker(page);
    const disabled = row(page, gamma);
    await expect(disabled).toContainText('Example Gamma');
    await expect(disabled.locator('[data-demo-model]')).toHaveCount(0);
    await disabled.focus();
    await expect(
      page.locator('[data-web-shell-unavailable-model-tooltip]'),
    ).toContainText('This model is unavailable in the current demo plan.');
    await disabled.click({ force: true });
    expect((await stats(page)).leftSelections).toBe(0);
    await expect(page.locator('[data-demo-header="left"]')).toBeVisible();
  });
}

test('keeps search fixed while scrolling and avoids overlapping host overlays @smoke', async ({
  page,
}) => {
  await openDemo(page, '?reasoning=1&manyModels=1');
  await openPicker(page);
  const search = page.getByRole('searchbox', { name: 'Search models' });
  await expect(search).toBeFocused();
  await row(page, alpha).hover();
  const hoverCard = page.locator('[data-web-shell-model-hover-card]');
  const legacyOverlay = page.locator(
    `[data-demo-overlay="${alpha}"][data-demo-pane="left"]`,
  );
  await expect(hoverCard).toBeVisible();
  await expect(legacyOverlay).toBeVisible();
  const cardBox = (await hoverCard.boundingBox())!;
  const legacyBox = (await legacyOverlay.boundingBox())!;
  const overlaps =
    cardBox.x < legacyBox.x + legacyBox.width &&
    cardBox.x + cardBox.width > legacyBox.x &&
    cardBox.y < legacyBox.y + legacyBox.height &&
    cardBox.y + cardBox.height > legacyBox.y;
  expect(overlaps).toBe(false);

  const last = row(page, gamma);
  await expect(last).not.toBeInViewport();
  await expect(page.locator('[data-web-shell-model-picker]')).toHaveCSS(
    'transform',
    'none',
  );
  const header = page.locator('[data-demo-header="left"]');
  const headerTop = (await header.boundingBox())!;
  const top = (await search.boundingBox())!;
  expect(headerTop.y).toBeLessThan(top.y);
  expect(headerTop.y + headerTop.height).toBeLessThanOrEqual(top.y + 1);
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 1 });
  await expect(row(page, alpha)).not.toBeInViewport();
  await expect(hoverCard).toBeHidden();
  await expect(header).toBeInViewport({ ratio: 1 });
  expect(await header.boundingBox()).toEqual(headerTop);
  expect(await search.boundingBox()).toEqual(top);
  await search.fill('Beta');
  await expect(search).toBeVisible();
  await expect(row(page, beta)).toBeInViewport();
});

test('keeps filtered models selectable below a tall desktop header @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 360 });
  await openDemo(page, '?manyModels=1&tallHeader=1');
  await page.evaluate(() =>
    window.scrollTo(0, document.documentElement.scrollHeight),
  );
  await openPicker(page);

  const search = page.getByRole('searchbox');
  await search.fill('Beta');
  const header = page.locator('[data-demo-header="left"]');
  await expect(header).toBeInViewport();
  await expect(search).toBeInViewport({ ratio: 1 });
  await expect(row(page, beta)).toBeInViewport({ ratio: 1 });
  await row(page, beta).click();
  await expect(page.locator('[data-web-shell-model-picker]')).toBeHidden();
  await openPicker(page);
  await expect(header).toHaveAttribute('data-current-model', beta);
});

test('mounts host item details into the unified desktop hover card without legacy overlap', async ({
  page,
}) => {
  await openDemo(page, '?reasoning=1&details=1');
  await openPicker(page);
  await row(page, alpha).hover();
  const card = page.locator('[data-web-shell-model-hover-card]');
  await expect(card).toBeVisible();
  await expect(card.locator(`[data-demo-details="${alpha}"]`)).toContainText(
    'Credit multiplier 0.5× · hasReasoning=true',
  );
  await expect(card.locator('[data-web-shell-model-reasoning]')).toBeVisible();
  await expect(page.locator(`[data-demo-overlay="${alpha}"]`)).toHaveCount(0);
  await page.getByTestId('outside').click();
  await expect(card).toHaveCount(0);
  const final = await stats(page);
  expect(final.disposes).toBe(final.mounts);
});

for (const { height, tallHeader, withoutReasoning } of [
  { height: 813 },
  { height: 420 },
  { height: 420, tallHeader: true },
  { height: 420, tallHeader: true, withoutReasoning: true },
]) {
  test(`scrolls inside the 506 × ${height} model sheet${withoutReasoning ? ' without reasoning' : ''}${tallHeader ? ' with a tall host header' : ''}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 506, height });
    await openDemo(
      page,
      `?reasoning=${withoutReasoning ? '0' : '1'}&manyModels=1${tallHeader ? '&tallHeader=1' : ''}`,
    );
    await openPicker(page);

    const panel = page.locator('[data-web-shell-model-sheet-list]');
    const last = row(page, gamma);
    await expect(row(page, beta)).toHaveAccessibleDescription(
      'Special rate of 0.5×.',
    );
    expect(
      await panel.evaluate(
        (element) => element.scrollHeight - element.clientHeight,
      ),
    ).toBe(0);
    await expect(last).not.toBeInViewport();
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport({ ratio: 1 });
    await expect(panel.getByRole('searchbox')).toBeInViewport({ ratio: 1 });
    await expect(panel.locator('[data-demo-header]')).not.toBeInViewport();
  });
}

test.describe('short touch viewport', () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 506, height: 420 },
  });

  test('keeps the model search touch target at least 44 px', async ({
    page,
  }) => {
    await openDemo(page, '?reasoning=1&manyModels=1');
    await openPicker(page);

    expect(
      (await page.getByRole('searchbox').boundingBox())!.height,
    ).toBeGreaterThanOrEqual(44);
  });
});

test('lets a touch host consume a row click before selection', async ({
  browser,
  baseURL,
}) => {
  const context = await browser.newContext({
    baseURL,
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  await openDemo(page, '?touch=1');
  await openPicker(page);
  await row(page, alpha).tap();
  const overlay = page.locator(`[data-demo-overlay="${alpha}"]`);
  await expect(overlay).toBeVisible();
  await expect(page.locator('[data-demo-header="left"]')).toBeVisible();
  expect((await stats(page)).leftSelections).toBe(0);
  // The modal sheet hides host overlays from the accessibility tree; this
  // touch case intentionally verifies their pointer interaction only.
  await overlay.locator('button').tap();
  await expect.poll(async () => (await stats(page)).actions).toBe(1);
  expect((await stats(page)).leftSelections).toBe(0);
  await expect(page.locator('[data-demo-header="left"]')).toBeVisible();
  await context.close();
});
