import { expect, test } from './utils/test';
import {
  applyTextFilter,
  openDaemonTable,
  warmDevServer,
} from './web-shell.table-controls.fixtures';

// Runs on the mobile-webkit (iPhone 13) and mobile-chromium (Pixel 7) projects,
// so the device emulation supplies viewport, touch and coarse pointer. Using
// the `page` fixture keeps baseURL, tracing and the boot-retry wrapper.
test.describe('Web Shell enhanced table controls on touch devices', () => {
  test.beforeAll(async ({ browser }, testInfo) => {
    // Cold Vite transform belongs to the hook budget, not a test's.
    testInfo.setTimeout(180_000);
    await warmDevServer(browser, String(testInfo.project.use.baseURL));
  });

  test('@smoke narrow viewport collapses search, keeps a single-row toolbar and hands focus back on Escape', async ({
    page,
  }, testInfo) => {
    const baseURL = String(testInfo.project.use.baseURL);
    await openDaemonTable(page, baseURL, { theme: 'dark' });

    const toolbar = page.locator(
      '[data-selection-copy-table] > [data-selection-copy-ignore]',
    );
    await expect
      .poll(async () => (await toolbar.boundingBox())!.height)
      .toBeLessThanOrEqual(40);

    // Search starts collapsed as a single icon trigger.
    const searchToggle = page.locator('[data-table-search-toggle]');
    const searchInput = page.locator('[data-table-search-input]');
    await expect(searchToggle).toBeVisible();
    await expect(searchInput).toBeHidden();

    await searchToggle.click();
    await expect(searchInput).toBeVisible();
    await expect
      .poll(async () => (await toolbar.boundingBox())!.height)
      .toBeLessThanOrEqual(40);

    await searchInput.fill('Berlin');
    await expect(page.locator('tbody tr')).toHaveCount(2);

    // First Escape clears the query; the field stays open for another query.
    await searchInput.press('Escape');
    await expect(searchInput).toHaveValue('');
    await expect(searchInput).toBeVisible();
    await expect(page.locator('tbody tr')).toHaveCount(5);

    // Second Escape collapses the focused field, which must hand focus to the
    // toggle rather than dropping it on <body>.
    await searchInput.press('Escape');
    await expect(searchInput).toBeHidden();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            document.activeElement?.getAttribute('data-table-search-toggle') !==
            null,
        ),
      )
      .toBe(true);

    // Freeze toggle stays directly reachable on touch.
    const freezeButton = page.locator('[data-table-freeze-toggle]');
    await expect(freezeButton).toBeVisible();
    await freezeButton.click();
    await expect(freezeButton).toHaveAttribute('aria-pressed', 'true');
    await freezeButton.click();

    // Coarse-pointer header controls: enlarged, non-overlapping hit boxes.
    const filterBox = (await page
      .getByRole('button', { name: 'Filter Service', exact: true })
      .boundingBox())!;
    const sortBox = (await page
      .getByRole('button', { name: 'Sort by Service', exact: true })
      .boundingBox())!;
    expect(filterBox.height).toBeGreaterThanOrEqual(30);
    expect(sortBox.height).toBeGreaterThanOrEqual(30);
    expect(sortBox.x).toBeGreaterThanOrEqual(
      filterBox.x + filterBox.width - 0.5,
    );
  });

  test('@smoke two active filters never starve the row summary at 360px', async ({
    page,
  }, testInfo) => {
    const baseURL = String(testInfo.project.use.baseURL);
    await openDaemonTable(page, baseURL, {
      theme: 'dark',
      width: 360,
      height: 780,
    });

    // Both columns are visible without horizontal scrolling: scrolling the
    // header would dismiss the filter popover before it can be filled.
    await applyTextFilter(
      page,
      'Filter Region',
      'markdown-table-text-filter-1',
      'Tokyo',
    );
    await applyTextFilter(
      page,
      'Filter Service',
      'markdown-table-text-filter-0',
      'Gateway',
    );
    const pill = page.locator('[data-table-clear-filters]');
    await expect(pill).toBeVisible();
    await expect(pill).toContainText('2 filters');

    const summary = page.locator(
      '[data-selection-copy-table] > [data-selection-copy-ignore] [class*="summary"]',
    );
    await expect(summary).toHaveCount(1);
    await expect
      .poll(async () => (await summary.boundingBox())!.width)
      .toBeGreaterThan(0);
    // The full row-count text must survive, not merely a non-zero box.
    await expect(summary).toContainText('rows');

    await expect(
      page.getByRole('button', { name: 'Add filtered rows to chat' }),
    ).toBeInViewport({ ratio: 1 });

    // Every trailing control stays inside the toolbar's client box.
    const overflow = await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>(
        '[data-selection-copy-table] > [data-selection-copy-ignore]',
      );
      if (!bar) return null;
      const barBox = bar.getBoundingClientRect();
      const controls = Array.from(
        bar.querySelectorAll<HTMLElement>('button, input'),
      ).filter((el) => el.getBoundingClientRect().width > 0);
      return controls.some(
        (el) => el.getBoundingClientRect().right > barBox.right + 0.5,
      );
    });
    expect(overflow).toBe(false);

    // The pill still clears both filters from the narrow layout.
    await pill.click();
    await expect(pill).toHaveCount(0);
    await expect(page.locator('tbody tr')).toHaveCount(5);

    await page.locator('td[data-row-index="0"][data-column-index="0"]').tap();
    const selected = page.getByText('Selected 1', { exact: true });
    await expect(selected).toBeVisible();
    expect(
      await selected.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBe(0);
    await page.getByRole('button', { name: 'Add to chat', exact: true }).tap();
    await expect(page.locator('[data-web-shell-composer-tag]')).toContainText(
      'Markdown',
    );
  });
});
