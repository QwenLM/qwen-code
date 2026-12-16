import { expect, test, type Locator, type Page } from './utils/test';

// A multi-provider daemon reports names with the provider prefixed, so the
// distinguishing tail sits past the width a fixed picker leaves for the label.
const prefixed = [
  '[OpenRouter] DeepSeek/deepseek-v4.1-flash',
  '[DashScope] deepseek-v4.1-flash-1214',
  '[Gateway] gemini-4-hydrogen-xhigh',
];
const pastCap = 'qwen3.5-max-preview-thinking-2026-05-01-1630-extended-context';

async function openDesktopPicker(page: Page, query: string) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/e2e/model-picker-content-demo.html?${query}`);
  const composer = page.locator('[data-demo-composer="left"]');
  await expect(composer).toBeVisible();
  await composer.locator('[data-web-shell-model-button]').click();
  const popover = page.locator(
    '[data-web-shell-toolbar-popover][data-web-shell-model-picker][data-state="open"]',
  );
  await expect(popover).toBeVisible();
  // The anchored popover, not the compact overlay or the mobile sheet: both of
  // those keep their current sizing and are covered by their own suites.
  await expect(page.locator('[data-web-shell-model-sheet]')).toHaveCount(0);
  expect(
    await popover.evaluate((element) =>
      element.hasAttribute('data-web-shell-compact-overlay'),
    ),
  ).toBe(false);
  return popover;
}

function label(popover: Locator, name: string) {
  return popover.locator(
    `[data-model-id="${name}(openai)"] [class*="dropdownItemLabel"]`,
  );
}

async function metrics(target: Locator) {
  return target.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      text: element.textContent ?? '',
      clientWidth: element.clientWidth,
      scrollWidth: element.scrollWidth,
      height: element.getBoundingClientRect().height,
      lineHeight: Number.parseFloat(style.lineHeight),
      whiteSpace: style.whiteSpace,
    };
  });
}

test('provider-prefixed model names stay on one line in the desktop picker @smoke', async ({
  page,
}) => {
  const popover = await openDesktopPicker(page, 'longNames&reasoning=1');
  const width = await popover.evaluate(
    (element) => element.getBoundingClientRect().width,
  );
  // The floor is 280px; the catalogue's widest row pushes past it, up to the cap.
  expect(width).toBeGreaterThan(280);
  expect(width).toBeLessThanOrEqual(500);

  for (const name of prefixed) {
    const row = popover.locator(`[data-model-id="${name}(openai)"]`);
    const rowLabel = row.locator('[class*="dropdownItemLabel"]');
    await expect(rowLabel).toHaveText(name);
    await expect(
      row.locator('[data-web-shell-model-row-effort]'),
    ).not.toBeEmpty();
    const measured = await row.evaluate((element) => {
      const label = element.querySelector<HTMLElement>(
        '[class*="dropdownItemLabel"]',
      )!;
      const nameRow = element.querySelector<HTMLElement>(
        '[class*="dropdownItemNameRow"]',
      );
      const style = getComputedStyle(label);
      return {
        clientWidth: label.clientWidth,
        scrollWidth: label.scrollWidth,
        height: label.getBoundingClientRect().height,
        nameRowHeight: nameRow?.getBoundingClientRect().height ?? 0,
        lineHeight: Number.parseFloat(style.lineHeight),
      };
    });
    // One line, and nothing clipped: the dated suffix that tells two snapshots
    // apart is on the same line as the model it belongs to, and the inline
    // reasoning label shares that line.
    expect(measured.height).toBeLessThanOrEqual(measured.lineHeight + 1);
    expect(measured.scrollWidth).toBeLessThanOrEqual(measured.clientWidth + 1);
    expect(measured.nameRowHeight).toBeLessThanOrEqual(measured.lineHeight + 1);
  }
});

test('a name past the width cap still wraps rather than ellipsizing', async ({
  page,
}) => {
  const popover = await openDesktopPicker(page, 'longNames&reasoning=1');
  const measured = await metrics(label(popover, pastCap));
  expect(measured.text).toBe(pastCap);
  expect(measured.whiteSpace).toBe('normal');
  expect(measured.height).toBeGreaterThan(measured.lineHeight);
  expect(measured.scrollWidth).toBeLessThanOrEqual(measured.clientWidth + 1);
});

test('the desktop list shows more rows than the floor height fits', async ({
  page,
}) => {
  const popover = await openDesktopPicker(
    page,
    'longNames&reasoning=1&manyModels',
  );
  const list = popover.locator('[class*="dropdownList"]');
  const measured = await list.evaluate((element) => {
    const rows = [...element.querySelectorAll('[data-model-id]')];
    const heights = rows.map((row) => row.getBoundingClientRect().height);
    const average = heights.reduce((total, h) => total + h, 0) / heights.length;
    const box = element.getBoundingClientRect();
    const fullyVisible = rows.filter((row) => {
      const rect = row.getBoundingClientRect();
      return rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1;
    }).length;
    return {
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
      fullyVisible,
      floorCapacity: Math.floor(232 / average),
    };
  });
  expect(measured.scrollHeight).toBeGreaterThan(measured.clientHeight);
  expect(measured.clientHeight).toBeGreaterThan(232);
  expect(measured.fullyVisible).toBeGreaterThan(measured.floorCapacity);
});
