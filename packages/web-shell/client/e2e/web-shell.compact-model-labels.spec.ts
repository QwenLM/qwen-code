import { expect, test } from '@playwright/test';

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

  const metrics = await labels.nth(0).evaluate((label) => {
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
  // A shared long prefix cannot fit on one 22px line at the 360px cap.
  expect(metrics.height).toBeGreaterThan(metrics.lineHeight);
});

test('reasoning submenu rows and the trigger model name wrap instead of ellipsizing', async ({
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

  // With reasoning controls the rows live in a nested `data-web-shell-model-
  // submenu` popover, which has no compact flag and is portaled away from the
  // capped overlay, so it needs its own wrap rule.
  await popover.locator('[data-web-shell-model-submenu-trigger]').click();
  const submenu = page.locator('[data-web-shell-model-submenu]');
  await expect(submenu).toBeVisible();

  const submenuLabel = submenu.locator(
    `[data-model-id="${firstModel}(openai)"] [class*="dropdownItemLabel"]`,
  );
  await expect(submenuLabel).toHaveText(firstModel);
  const labelMetrics = await submenuLabel.evaluate((label) => {
    const style = getComputedStyle(label);
    return {
      clientWidth: label.clientWidth,
      scrollWidth: label.scrollWidth,
      whiteSpace: style.whiteSpace,
    };
  });
  expect(labelMetrics.whiteSpace).toBe('normal');
  expect(labelMetrics.scrollWidth).toBeLessThanOrEqual(
    labelMetrics.clientWidth + 1,
  );

  // Pick the long model so the submenu trigger's current-model name is long,
  // then reopen the picker.
  await submenu.locator(`[data-model-id="${firstModel}(openai)"]`).click();
  await expect(popover).toBeHidden();
  await composer.locator('[data-web-shell-model-button]').click();

  const triggerSpan = page
    .locator(
      '[data-web-shell-toolbar-popover][data-web-shell-compact-overlay][data-state="open"] [data-web-shell-model-submenu-trigger] > span',
    )
    .first();
  await expect(triggerSpan).toHaveText(firstModel);
  const triggerMetrics = await triggerSpan.evaluate((span) => {
    const style = getComputedStyle(span);
    return {
      height: span.getBoundingClientRect().height,
      lineHeight: Number.parseFloat(style.lineHeight),
      whiteSpace: style.whiteSpace,
    };
  });
  expect(triggerMetrics.whiteSpace).toBe('normal');
  expect(triggerMetrics.height).toBeGreaterThan(triggerMetrics.lineHeight);
});
