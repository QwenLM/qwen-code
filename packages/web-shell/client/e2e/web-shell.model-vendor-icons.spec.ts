import { expect, test, type Page } from './utils/test';

async function openVendorPicker(page: Page) {
  await page.goto('/e2e/model-picker-content-demo.html?vendors');
  await expect(page.locator('[data-demo-composer="left"]')).toBeVisible();
  await page
    .locator('[data-demo-composer="left"] [data-web-shell-model-button]')
    .click();
  await expect(
    page.locator('[data-web-shell-toolbar-popover][data-state="open"]'),
  ).toBeVisible();
}

function vendorIcon(page: Page, id: string) {
  return page.locator(
    `[data-web-shell-toolbar-popover] [data-model-id="${id}"] [data-model-vendor]`,
  );
}

test('shows vendor icons on recognized model rows only', async ({ page }) => {
  await openVendorPicker(page);

  await expect(vendorIcon(page, 'qwen3.8-max(openai)')).toHaveAttribute(
    'data-model-vendor',
    'qwen',
  );
  await expect(
    vendorIcon(page, 'deepseek-v4.1-flash(anthropic)'),
  ).toHaveAttribute('data-model-vendor', 'deepseek');
  await expect(
    vendorIcon(page, 'claude-sonnet-4-5(anthropic)'),
  ).toHaveAttribute('data-model-vendor', 'anthropic');
  await expect(vendorIcon(page, 'gpt-5-codex(openai)')).toHaveAttribute(
    'data-model-vendor',
    'openai',
  );
  await expect(vendorIcon(page, 'gemini-2.5-pro(gemini)')).toHaveAttribute(
    'data-model-vendor',
    'gemini',
  );
  await expect(vendorIcon(page, 'glm-4.6(openai)')).toHaveAttribute(
    'data-model-vendor',
    'zhipu',
  );
  await expect(vendorIcon(page, 'kimi-k2(openai)')).toHaveAttribute(
    'data-model-vendor',
    'moonshot',
  );
  await expect(vendorIcon(page, 'opaque-model(openai)')).toHaveCount(0);
  await expect(
    page.locator('[data-model-id="opaque-model(openai)"]'),
  ).toContainText('opaque-model');
});
