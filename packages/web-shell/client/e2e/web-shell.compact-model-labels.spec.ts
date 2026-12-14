import { expect, test, type Locator } from './utils/test';

const firstModel =
  'qwen3.5-max-preview-thinking-2026-05-01-1630-extended-context';
const secondModel =
  'qwen3.5-max-preview-thinking-2026-06-15-0930-extended-context';

// The VS Code companion always renders the composer with compact overlays
// (#17435). Dated snapshots of one model family share a long prefix, so a
// single-line ellipsis makes every row read the same; the row must wrap far
// enough for the distinguishing suffix to stay visible.
test('compact model rows wrap instead of ellipsizing to the shared prefix', async ({
  page,
}) => {
  await page.setViewportSize({ width: 900, height: 720 });
  await page.goto('/e2e/model-picker-content-demo.html?compactModels');

  const composer = page.locator('[data-demo-composer="left"]');
  await expect(composer).toBeVisible();
  await composer.locator('[data-web-shell-model-button]').click();

  const popover = page.locator(
    '[data-web-shell-toolbar-popover][data-web-shell-compact-overlay][data-state="open"]',
  );
  await expect(popover).toBeVisible();
  // Above the sheet breakpoint, so this exercises the capped popover, not the
  // mobile sheet that already wraps its labels.
  await expect(page.locator('[data-web-shell-model-sheet]')).toHaveCount(0);

  const labels = popover.locator('[class*="dropdownItemLabel"]');
  await expect(labels.nth(0)).toHaveText(firstModel);
  await expect(labels.nth(1)).toHaveText(secondModel);

  await expectWrapped(labels.nth(0));
});

async function expectWrapped(label: Locator) {
  const metrics = await label.evaluate((label) => {
    const style = getComputedStyle(label);
    return {
      clientWidth: label.clientWidth,
      scrollWidth: label.scrollWidth,
      height: label.getBoundingClientRect().height,
      lineHeight: Number.parseFloat(style.lineHeight),
      whiteSpace: style.whiteSpace,
    };
  });

  expect(metrics.whiteSpace).toBe('normal');
  // No horizontal clipping: nothing is cut off with an ellipsis.
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);
  // A shared long prefix cannot fit on one line in the compact picker.
  expect(metrics.height).toBeGreaterThan(metrics.lineHeight);
}

test('a selected long model name wraps alongside the reasoning controls', async ({
  page,
}) => {
  await page.setViewportSize({ width: 900, height: 720 });
  await page.goto(
    '/e2e/model-picker-content-demo.html?compactModels&reasoning=1',
  );

  const composer = page.locator('[data-demo-composer="left"]');
  await expect(composer).toBeVisible();
  await composer.locator('[data-web-shell-model-button]').click();

  const popover = page.locator(
    '[data-web-shell-toolbar-popover][data-web-shell-compact-overlay][data-state="open"]',
  );
  await expect(popover).toBeVisible();
  await expect(page.locator('[data-web-shell-model-sheet]')).toHaveCount(0);

  const row = popover.locator(`[data-model-id="${firstModel}(openai)"]`);
  await row.click();
  await expect(popover).toBeHidden();
  await composer.locator('[data-web-shell-model-button]').click();
  await expect(row).toHaveAttribute('aria-pressed', 'true');
  await popover.locator('[data-web-shell-model-submenu-trigger]').click();
  const submenu = page.locator('[data-web-shell-model-submenu]');
  await expect(
    submenu.locator('[data-web-shell-model-reasoning]'),
  ).toBeVisible();
  await expect(submenu.locator('[data-model-id]')).toHaveCount(0);

  const selectedLabel = row.locator('[class*="dropdownItemLabel"]');
  await expect(selectedLabel).toHaveText(firstModel);
  await expectWrapped(selectedLabel);
});
