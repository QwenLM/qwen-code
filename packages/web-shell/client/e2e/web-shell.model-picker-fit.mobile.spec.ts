import { expect, test } from './utils/test';

const prefixed = [
  '[OpenRouter] DeepSeek/deepseek-v4.1-flash',
  '[DashScope] deepseek-v4.1-flash-1214',
  '[Gateway] gemini-4-hydrogen-xhigh',
];
const pastCap = 'qwen3.5-max-preview-thinking-2026-05-01-1630-extended-context';

// The phone picker is the bottom sheet, which the desktop width rule must not
// reach: its rows keep wrapping so a distinguishing suffix is never clipped.
test('the model sheet keeps every long name readable @smoke', async ({
  page,
}) => {
  await page.goto('/e2e/model-picker-content-demo.html?longNames&manyModels');
  const composer = page.locator('[data-demo-composer="left"]');
  await expect(composer).toBeVisible();
  await composer.locator('[data-web-shell-model-button]').click();

  const sheet = page.locator('[data-web-shell-model-sheet]');
  await expect(sheet).toBeVisible();
  await expect(
    page.locator(
      '[data-web-shell-toolbar-popover][data-web-shell-model-picker]',
    ),
  ).toHaveCount(0);

  for (const name of [...prefixed, pastCap]) {
    const row = sheet.locator(
      `[data-model-id="${name}(openai)"] [class*="dropdownItemLabel"]`,
    );
    await expect(row).toHaveText(name);
    const measured = await row.evaluate((element) => ({
      clientWidth: element.clientWidth,
      scrollWidth: element.scrollWidth,
      height: element.getBoundingClientRect().height,
      lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
    }));
    expect(measured.scrollWidth).toBeLessThanOrEqual(measured.clientWidth + 1);
    if (name === pastCap) {
      // The sheet is narrow enough that this name still has to wrap.
      expect(measured.height).toBeGreaterThan(measured.lineHeight);
    }
  }

  const last = sheet.locator(`[data-model-id="${pastCap}(openai)"]`);
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 1 });
});
