import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

const headers = [
  'Name',
  'Category',
  'Score',
  'Description',
  'Owner',
  'Region',
  'Status',
  'Notes',
  'Date',
  'Reference',
];
const fixture = [
  '## Fullscreen table acceptance',
  '',
  `| ${headers.join(' | ')} |`,
  `| ${headers.map(() => '---').join(' | ')} |`,
  ...Array.from(
    { length: 80 },
    (_, index) =>
      `| Item ${String(index + 1).padStart(2, '0')} | ${index % 2 ? 'Beta' : 'Alpha'} | ${80 - index} | A detailed description for item ${index + 1} that is longer than sixty characters to exercise the cell detail dialog. | Owner ${index % 4} | Region ${index % 5} | Active | Notes ${index} | 2026-10-07 | REF-${index} |`,
  ),
].join('\n');

const tooltipFixture = [
  '## Fullscreen table acceptance',
  '',
  '| Team | Detailed project label with an intentionally wide header |',
  '| --- | --- |',
  ...Array.from(
    { length: 8 },
    (_, index) =>
      `| Team ${index + 1} ${'Additional project ownership and deployment details. '.repeat(3)} | Project ${index + 1} |`,
  ),
].join('\n');

async function clickAtCenter(page: Page, control: Locator) {
  const box = (await control.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

async function collapseLongText(page: Page) {
  await page
    .getByRole('button', { name: 'Collapse text', exact: true })
    .click();
}

async function openFixture(
  page: Page,
  testInfo: TestInfo,
  options: {
    width?: number;
    shadow?: boolean;
    theme?: 'light' | 'dark';
    language?: 'en' | 'zh-CN';
    markdown?: string;
  } = {},
) {
  const { width = 1280, language = 'en' } = options;
  await page.setViewportSize({ width, height: width < 768 ? 844 : 800 });
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Show a wide and tall table.', { id: 1 }),
      assistantTextEvent(options.markdown ?? fixture, { id: 2 }),
      turnCompleteEvent('prompt-table', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  if (options.shadow) {
    await page.goto(
      `/e2e/table-fullscreen-shadow.html?sessionId=${encodeURIComponent(scenario.sessionId)}`,
    );
  } else {
    await page.goto(
      `/session/${encodeURIComponent(scenario.sessionId)}?theme=${options.theme ?? 'dark'}&lang=${language}`,
    );
  }
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(
    page.getByRole('heading', { name: 'Fullscreen table acceptance' }),
  ).toBeVisible();
  const copy = page.locator('[data-selection-copy-table]').getByRole('button', {
    name: language === 'zh-CN' ? '复制' : 'Copy',
    exact: true,
  });
  await expect(copy).toBeVisible();
  await page
    .locator('[data-selection-copy-table] > [data-selection-copy-ignore]')
    .scrollIntoViewIfNeeded();
  return { daemon, scenario };
}

for (const touch of [false, true]) {
  test.describe(touch ? 'touch' : 'mouse', () => {
    test.use({ hasTouch: touch, isMobile: touch });
    test('@smoke keeps both ends of a compact keyboard selection visible', async ({
      page,
    }, testInfo) => {
      await openFixture(page, testInfo, {
        width: touch ? 390 : 1280,
        theme: touch ? 'dark' : 'light',
        markdown: [
          '## Fullscreen table acceptance',
          '',
          '| Name | Category | Score |',
          '| --- | --- | --- |',
          ...Array.from({ length: 26 }, (_, i) => `| Item ${i} | A | ${i} |`),
        ].join('\n'),
      });
      const density = page.getByRole('button', { name: 'Table density' });
      await density.click();
      await page
        .getByRole('menuitemradio', { name: 'Compact', exact: true })
        .click();
      await expect(density).toBeFocused();
      const grid = page.getByRole('table').locator('..');
      await grid.press('Enter');
      await grid.press('ArrowRight');
      await grid.press('ArrowRight');
      await grid.press('Shift+ArrowDown');
      const bar = page.locator('[data-table-statistics]');
      await expect(bar).toContainText('Selected 2');
      const first = grid.locator(
        'td[data-row-index="0"][data-column-index="2"]',
      );
      await expect(first).toBeInViewport({ ratio: 0.99 });
      for (let i = 2; i < 26; i++) await grid.press('Shift+ArrowDown');
      await expect(bar).toContainText('Selected 26');
      const last = grid.locator(
        'td[data-row-index="25"][data-column-index="2"]',
      );
      await expect(last).toBeInViewport();
      await expect
        .poll(async () => {
          const cell = (await last.boundingBox())!;
          return cell.y + cell.height - (await bar.boundingBox())!.y;
        })
        .toBeLessThanOrEqual(1);
    });

    test('drags through the inline statistics bar and copies the exact range', async ({
      page,
      context,
    }, testInfo) => {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await openFixture(page, testInfo, {
        width: touch ? 390 : 1280,
        theme: touch ? 'dark' : 'light',
        markdown: fixture + '\n\nFollow-up paragraph.'.repeat(10),
      });
      const grid = page.getByRole('table').locator('..');
      const bar = page.locator('[data-table-statistics]');
      await grid.press('Enter');
      await grid.press('Shift+ArrowDown');
      await grid.evaluate((el) => el.scrollIntoView({ block: 'start' }));
      await expect(bar).toBeInViewport();
      const box = (await bar.boundingBox())!;
      const first = page.locator(
        'td[data-row-index="1"][data-column-index="0"]',
      );
      const start = (await first.boundingBox())!;
      const x = start.x + start.width / 2;
      const y = start.y + start.height / 2;
      const end = box.y + box.height / 2;
      expect(end - y).toBeGreaterThan(100);
      const cdp = await context.newCDPSession(page);
      const move = (
        type: 'touchStart' | 'touchMove' | 'touchEnd',
        top: number,
      ) =>
        cdp.send('Input.dispatchTouchEvent', {
          type,
          touchPoints: type === 'touchEnd' ? [] : [{ x, y: top }],
        });
      if (touch) await move('touchStart', y);
      else {
        await page.mouse.move(x, y);
        await page.mouse.down();
      }
      await expect(bar).toHaveCount(0);
      const next = (await page
        .locator('td[data-row-index="2"][data-column-index="0"]')
        .boundingBox())!;
      const middle = next.y + next.height / 2;
      if (touch) await move('touchMove', middle);
      else await page.mouse.move(x, middle);
      await expect(bar).toHaveCSS('position', 'static');
      const row = await page.evaluate(
        ({ x, end }) =>
          Number(
            document.elementFromPoint(x, end)?.closest('td')?.dataset.rowIndex,
          ),
        { x, end },
      );
      expect(row).toBeGreaterThan(2);
      if (touch) await move('touchMove', end);
      else await page.mouse.move(x, end);
      await expect(page.locator('td[class*="selectedCell"]')).toHaveCount(row);
      if (touch) await move('touchEnd', end);
      else await page.mouse.up();
      await expect(bar).toHaveCSS('position', 'sticky');
      const clipboard = () =>
        page.evaluate(() => navigator.clipboard.readText());
      await bar.getByRole('button', { name: 'Copy statistics' }).click();
      await expect
        .poll(clipboard)
        .toBe(`Selected ${row}\tNon-empty ${row}\tNumeric 0\tBlank 0`);
      await page
        .getByRole('button', { name: 'Copy text', exact: true })
        .click();
      await expect
        .poll(clipboard)
        .toBe(
          Array.from(
            { length: row },
            (_, i) => `Item ${String(i + 2).padStart(2, '0')}`,
          ).join('\n'),
        );
    });
  });
}

test('keeps selection statistics independent of the analysis sample', async ({
  page,
}, testInfo) => {
  const rows = Array.from({ length: 100 }, () => '| Alpha | 0 |');
  await openFixture(page, testInfo, {
    markdown: [
      '## Fullscreen table acceptance',
      '',
      '| Category | Score |',
      '| --- | --- |',
      ...rows,
      '| Alpha | 42 |',
      '| Alpha | 90 |',
      '| Beta | 99 |',
    ].join('\n'),
  });
  await page
    .getByRole('button', { name: 'Filter Category', exact: true })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Category' });
  await dialog.getByRole('checkbox', { name: /Beta/ }).uncheck();
  await dialog.getByRole('button', { name: 'Confirm' }).click();
  const grid = page.getByRole('table').locator('..');
  await grid.press('Enter');
  await grid.press('Shift+ArrowRight');
  await page.keyboard.down('Shift');
  for (let i = 0; i < 100; i++) await page.keyboard.press('ArrowDown');
  await page.keyboard.up('Shift');
  const bar = page.locator('[data-table-statistics]');
  await expect(bar).toContainText('Selected 202');
  await expect(bar).toContainText('Sum 42');
  await page.locator('[data-web-shell-table-chart-trigger]').click();
  const status = page.locator('[data-web-shell-table-chart] > [role="status"]');
  await expect(status).toContainText(
    'Total rows: 103 · Filtered rows: 102 · Selection 101 × 2',
  );
  await expect(status).toContainText('Analysis sample: First 100 × 2');
  await expect(status).toContainText('Omitted: 1 rows, 0 columns');
  await page.locator('[data-web-shell-analysis-open]').click();
  await page.locator('[data-web-shell-column-profile-toggle]').click();
  const profile = page.locator('[data-web-shell-column-profile]');
  await profile.getByRole('combobox', { name: 'Column' }).selectOption('1');
  await expect(profile.locator('dd').last()).toHaveText('0');
  await expect(bar).toContainText('Sum 42');
});

test('copies filtered statistics separately and never aggregates a partial range', async ({
  page,
  context,
}, testInfo) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const large = 'x'.repeat(4097);
  await openFixture(page, testInfo, {
    markdown: `## Fullscreen table acceptance\n\n| Category | Score |\n| --- | --- |\n| Alpha | 0.1 |\n| Beta | 99 |\n| Alpha | 0.2 |\n| Alpha | ${large} |`,
  });
  await page
    .getByRole('button', { name: 'Filter Category', exact: true })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Category' });
  await dialog.getByRole('checkbox', { name: /Beta/ }).uncheck();
  await dialog.getByRole('button', { name: 'Confirm' }).click();
  const bar = page.locator('[data-table-statistics]');
  await expect(bar).toHaveCount(0);
  await page.locator('td[data-row-index="0"][data-column-index="1"]').click();
  const grid = page.getByRole('table').locator('..');
  await grid.press('Shift+ArrowDown');
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  await bar.getByRole('button', { name: 'Copy statistics' }).click();
  await expect
    .poll(clipboard)
    .toBe(
      'Filtered selection\tSelected 2\tNon-empty 2\tNumeric 2\tBlank 0\tSum 0.3\tAverage 0.15\tMin 0.1\tMax 0.2',
    );
  await grid.press('Shift+ArrowDown');
  await expect(bar).toContainText('Selection too large for statistics');
  await expect(bar.getByRole('button')).toHaveCount(0);
  await expect(bar).not.toContainText('Sum');
  await page.getByRole('button', { name: 'Copy text', exact: true }).click();
  await expect.poll(clipboard).toBe(`0.1\n0.2\n${large}`);
});

test('table fullscreen baseline', async ({ page }, testInfo) => {
  test.skip(
    process.env['TABLE_FULLSCREEN_BASELINE'] !== '1',
    'Before-change capture only.',
  );
  await openFixture(page, testInfo);
  await expect(
    page.getByRole('button', { name: 'Fullscreen', exact: true }),
  ).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath('table-before-fullscreen.png'),
    fullPage: true,
  });
});

test.describe('enhanced table fullscreen', () => {
  test.skip(
    process.env['TABLE_FULLSCREEN_BASELINE'] === '1',
    'After-change acceptance only.',
  );

  test('auto-fits text symbols against rendered glyphs rather than a fixed narrow width', async ({
    page,
  }, testInfo) => {
    const symbols = ['✓', '⚠', '☺', '⛹'];
    await openFixture(page, testInfo, {
      markdown: `## Fullscreen table acceptance\n\n| A | B | C | D |\n| --- | --- | --- | --- |\n| ${symbols.map((s) => s.repeat(12)).join(' | ')} |`,
    });
    for (const [index, label] of ['A', 'B', 'C', 'D'].entries()) {
      const cell = page.locator(`td[data-column-index="${index}"]`).first();
      const rendered = await cell.evaluate((td) => {
        const span = document.createElement('span');
        span.style.cssText = 'position:absolute;white-space:nowrap';
        span.textContent = td.textContent;
        td.appendChild(span);
        const width = span.getBoundingClientRect().width;
        span.remove();
        return width;
      });
      expect(rendered).toBeGreaterThan(0);
      await page
        .getByRole('separator', { name: `Resize ${label}`, exact: true })
        .dblclick();
      const fitted = await page
        .locator('col')
        .nth(index + 1)
        .evaluate((col) => parseFloat(col.style.width));
      expect(
        Math.abs(fitted - (rendered + 24)),
        symbols[index],
      ).toBeLessThanOrEqual(2);
    }
  });

  test('resizes a flexible column wider than the manual cap without snapping back', async ({
    page,
  }, testInfo) => {
    await openFixture(page, testInfo, {
      markdown: `## Fullscreen table acceptance\n\n| A | B |\n| --- | --- |\n| x | ${'X'.repeat(200)} |`,
    });
    await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    const handle = page.getByRole('separator', {
      name: 'Resize B',
      exact: true,
    });
    const header = page.locator('th').filter({ has: handle });
    const width = () =>
      header.evaluate((el) => Math.round(el.getBoundingClientRect().width));
    const initial = await width();
    expect(initial).toBeGreaterThan(640);
    await expect(handle).toHaveAttribute('aria-valuenow', String(initial));
    await expect(handle).toHaveAttribute('aria-valuemax', String(initial));
    const box = (await handle.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 10, y);
    await page.mouse.up();
    expect(await width()).toBe(initial);
    await handle.press('ArrowRight');
    expect(await width()).toBe(initial);
    await handle.press('ArrowLeft');
    await expect.poll(width).toBe(initial - 16);
  });

  test('keeps the sort button clickable while a cell tooltip is open @smoke', async ({
    page,
  }, testInfo) => {
    await openFixture(page, testInfo);
    await collapseLongText(page);
    await page
      .locator('tbody td[data-column-index="3"] [data-overflow-tooltip="cell"]')
      .first()
      .hover();
    await expect(
      page.locator('[data-overflow-tooltip-content]'),
    ).toBeInViewport();

    const sort = page.getByRole('button', { name: /^Sort by Description/ });
    await expect(sort).toHaveAttribute('data-sort-direction', 'none');
    await clickAtCenter(page, sort);
    await expect(sort).toHaveAttribute('data-sort-direction', 'asc');
  });

  for (const { action, target, control } of [
    {
      action: 'the density menu',
      target: '[data-overflow-tooltip="header"][data-column-index="1"]',
      control: /^Table density$/,
    },
    {
      action: 'row details',
      target:
        '[data-row-index="2"][data-column-index="0"] [data-overflow-tooltip="cell"]',
      control: /details for row 2$/,
    },
  ]) {
    test(`keeps ${action} clickable while a nearby tooltip is open`, async ({
      page,
    }, testInfo) => {
      await openFixture(page, testInfo, {
        width: 1000,
        markdown: tooltipFixture,
      });
      await collapseLongText(page);
      const button = page.getByRole('button', { name: control });
      await expect(button).toHaveAttribute('aria-expanded', 'false');
      await page.locator(target).hover();
      await expect(
        page.locator('[data-overflow-tooltip-content]'),
      ).toBeInViewport();

      await clickAtCenter(page, button);
      await expect(button).toHaveAttribute('aria-expanded', 'true');
    });
  }

  test('selects or opens a data cell covered by a tooltip', async ({
    page,
  }, testInfo) => {
    await page.clock.install();
    await openFixture(page, testInfo, {
      width: 1000,
      markdown: tooltipFixture,
    });
    await collapseLongText(page);
    const target = page.locator(
      'td[data-row-index="2"][data-column-index="0"] [data-overflow-tooltip="cell"]',
    );
    const covered = page.locator(
      'td[data-row-index="1"][data-column-index="0"]',
    );
    const tooltip = page.locator('[data-overflow-tooltip-content]');

    const openCoveringTooltip = async () => {
      await target.hover();
      await expect(tooltip).toBeInViewport();
      await expect
        .poll(() =>
          covered.evaluate((cell) => {
            const { x, y, width, height } = cell.getBoundingClientRect();
            return Boolean(
              document
                .elementFromPoint(x + width / 2, y + height / 2)
                ?.closest('[data-overflow-tooltip-content]'),
            );
          }),
        )
        .toBe(true);
    };

    await openCoveringTooltip();
    await clickAtCenter(page, covered);
    await expect(covered).toHaveClass(/selectedCell/);
    await expect(tooltip).toHaveCount(0);
    // The revealed cell must not open its own tooltip under a stationary pointer.
    await page.clock.runFor(500);
    await expect(tooltip).toHaveCount(0);

    await openCoveringTooltip();
    const box = (await covered.boundingBox())!;
    await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
    await expect(
      page.getByRole('dialog', { name: /^Current field value/ }),
    ).toContainText('Team 2 Additional project ownership');
  });

  test('fills the viewport, scrolls both axes, and restores inline focus and position', async ({
    page,
  }, testInfo) => {
    await openFixture(page, testInfo, { theme: 'light' });
    const table = page.getByRole('table');
    const scroller = table.locator('..');
    const chat = page.locator('[data-web-shell-message-list]');
    const fullscreen = page.getByRole('button', {
      name: 'Fullscreen',
      exact: true,
    });
    await fullscreen.scrollIntoViewIfNeeded();
    const chatTop = await chat.evaluate((element) => element.scrollTop);
    await scroller.evaluate((element) => {
      element.scrollLeft = 180;
      element.scrollTop = 300;
    });
    const before = await scroller.evaluate((element) => ({
      left: element.scrollLeft,
      top: element.scrollTop,
    }));
    await fullscreen.click();
    const dialog = page.getByRole('dialog', {
      name: 'Fullscreen',
      exact: true,
    });
    await expect(dialog).toBeVisible();
    await expect(scroller).toBeFocused();
    await expect(page.getByRole('tooltip')).toHaveCount(0);
    const bounds = await dialog.boundingBox();
    expect(bounds!.x).toBeCloseTo(0, 0);
    expect(bounds!.y).toBeCloseTo(0, 0);
    expect(bounds!.width).toBeCloseTo(1280, 0);
    expect(bounds!.height).toBeCloseTo(800, 0);
    await expect
      .poll(() =>
        scroller.evaluate((element) => ({
          left: element.scrollLeft,
          top: element.scrollTop,
        })),
      )
      .toEqual(before);
    await expect
      .poll(() =>
        scroller.evaluate(
          (element) =>
            element.scrollWidth > element.clientWidth &&
            element.scrollHeight > element.clientHeight,
        ),
      )
      .toBe(true);
    // Measure the reachable extent explicitly so the assertion pins the
    // table's real overflow rather than any maximum above the precondition.
    const maxScrollLeft = await scroller.evaluate(
      (element) => element.scrollWidth - element.clientWidth,
    );
    expect(maxScrollLeft).toBeGreaterThanOrEqual(before.left);
    const after = await scroller.evaluate((element) => {
      element.scrollLeft = Math.min(
        280,
        element.scrollWidth - element.clientWidth,
      );
      element.scrollTop = 350;
      return {
        left: element.scrollLeft,
        top: element.scrollTop,
      };
    });
    expect(after.left).toBe(Math.min(280, maxScrollLeft));
    expect(after.left).toBeGreaterThan(before.left);
    expect(after.top).toBe(350);
    await page.screenshot({
      path: testInfo.outputPath('table-fullscreen-light.png'),
    });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(fullscreen).toBeFocused();
    await expect
      .poll(() =>
        scroller.evaluate((element) => ({
          left: element.scrollLeft,
          top: element.scrollTop,
        })),
      )
      .toEqual(after);
    await expect
      .poll(() => chat.evaluate((element) => element.scrollTop))
      .toBe(chatTop);
  });

  test('closes table dialogs when browser history leaves the chat @smoke', async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    await openFixture(page, testInfo, { theme: 'light' });
    const table = page.locator('[data-selection-copy-table]').first();
    const rail = page.locator('[data-web-shell-navigation-rail]');
    await rail.getByRole('button', { name: 'Goals', exact: true }).click();
    await expect(page.getByTestId('goals-page')).toBeVisible();
    await page.goBack();
    await expect(table).toBeVisible();

    await page
      .getByRole('button', { name: 'Sort by Name', exact: true })
      .click();
    await page
      .getByRole('button', { name: 'Sort by Name, ascending', exact: true })
      .click();
    await page
      .getByRole('button', { name: 'Filter Category', exact: true })
      .click();
    const filter = page.getByRole('dialog', { name: 'Category', exact: true });
    await filter.getByRole('checkbox', { name: /Beta/ }).uncheck();
    await filter.getByRole('button', { name: 'Confirm', exact: true }).click();
    await page
      .getByRole('button', { name: 'Custom columns', exact: true })
      .click();
    await page
      .getByRole('checkbox', { name: 'Reference', exact: true })
      .first()
      .uncheck();
    await page.keyboard.press('Escape');
    const resize = page.getByRole('separator', {
      name: 'Resize Name',
      exact: true,
    });
    await resize.focus();
    await page.keyboard.press('ArrowRight');
    const columnWidth = await resize.getAttribute('aria-valuenow');
    const firstCell = table.locator(
      'td[data-row-index="0"][data-column-index="0"]',
    );
    const assertLayout = async () => {
      await expect(firstCell).toHaveText('Item 79');
      await expect(page.locator('td[data-column-index="0"]')).toHaveCount(40);
      await expect(
        page.getByRole('columnheader', { name: /^Reference/ }),
      ).toHaveCount(0);
      await expect(resize).toHaveAttribute('aria-valuenow', columnWidth!);
    };
    await assertLayout();

    const menus = [
      ['Table density', '[data-density-menu]'],
      ['Copy', '[data-copy-menu]'],
      ['Custom columns', '[data-slot="popover-content"]'],
    ] as const;
    for (const [button, menu] of menus) {
      await table.getByRole('button', { name: button, exact: true }).click();
      await expect(page.locator(menu)).toBeVisible();
      await page.goForward();
      await expect(page.getByTestId('goals-page')).toBeVisible();
      await expect(page.locator(menu)).toHaveCount(0);
      await page.goBack();
      await expect(table).toBeVisible();
      await assertLayout();
    }

    await table
      .getByRole('button', { name: 'Fullscreen', exact: true })
      .hover();
    await expect(page.getByRole('tooltip')).toBeVisible();
    await page.goForward();
    await expect(page.getByTestId('goals-page')).toBeVisible();
    await expect(page.getByRole('tooltip')).toHaveCount(0);
    await page.goBack();
    await expect(table).toBeVisible();
    await assertLayout();

    await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    await expect(
      page.getByRole('dialog', { name: 'Fullscreen' }),
    ).toBeVisible();
    await page.goForward();
    await expect(page.getByTestId('goals-page')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(
      await page.evaluate(() => getComputedStyle(document.body).pointerEvents),
    ).not.toBe('none');
    await rail.getByRole('button', { name: 'Goals', exact: true }).click();
    await expect(page.getByTestId('goals-page')).toBeVisible();

    await page.goBack();
    await expect(table).toBeVisible();
    await table
      .locator('td[data-row-index="0"][data-column-index="0"]')
      .dblclick();
    await expect(
      page.getByRole('dialog', { name: /^Current field value/ }),
    ).toBeVisible();
    await page.goForward();
    await expect(page.getByTestId('goals-page')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(
      await page.evaluate(() => getComputedStyle(document.body).pointerEvents),
    ).not.toBe('none');
    await rail.getByRole('button', { name: 'Goals', exact: true }).click();
    await expect(page.getByTestId('goals-page')).toBeVisible();

    await page.goBack();
    await expect(table).toBeVisible();
    await assertLayout();
  });

  test('preserves sorting, filters, column settings, density, details and selection', async ({
    page,
    context,
  }, testInfo) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await openFixture(page, testInfo);
    await page
      .getByRole('button', { name: 'Sort by Name', exact: true })
      .click();
    await page
      .getByRole('button', { name: 'Sort by Name, ascending', exact: true })
      .click();
    await page
      .getByRole('button', { name: 'Filter Category', exact: true })
      .click();
    const filter = page.getByRole('dialog', { name: 'Category', exact: true });
    await filter.getByRole('checkbox', { name: /Beta/ }).uncheck();
    await filter.getByRole('button', { name: 'Confirm', exact: true }).click();
    await page.getByRole('button', { name: 'Table density' }).click();
    await page
      .getByRole('menuitemradio', { name: 'Comfortable', exact: true })
      .click();
    await page
      .getByRole('button', { name: 'Custom columns', exact: true })
      .click();
    await page
      .getByRole('checkbox', { name: 'Reference', exact: true })
      .first()
      .uncheck();
    await page.keyboard.press('Escape');
    const resize = page.getByRole('separator', {
      name: 'Resize Name',
      exact: true,
    });
    await resize.focus();
    await page.keyboard.press('ArrowRight');
    const columnWidth = await resize.getAttribute('aria-valuenow');
    await page
      .getByRole('button', { name: 'View details for row 1', exact: true })
      .click();
    await page.locator('td[data-row-index="0"][data-column-index="0"]').click();
    const selectedScroller = page.getByRole('table').locator('..');
    await expect(selectedScroller).toHaveAttribute(
      'data-pointer-focus',
      'true',
    );
    await expect(selectedScroller).toHaveCSS('outline-style', 'none');
    const assertState = async () => {
      await expect(
        page.locator('td[data-row-index="0"][data-column-index="0"]'),
      ).toHaveText('Item 79');
      await expect(
        page.getByRole('button', {
          name: 'Sort by Name, descending',
          exact: true,
        }),
      ).toBeVisible();
      await expect(page.locator('td[data-column-index="0"]')).toHaveCount(40);
      await expect(
        page.getByRole('button', { name: 'Table density' }),
      ).toContainText('Comfortable');
      await expect(resize).toHaveAttribute('aria-valuenow', columnWidth!);
      await expect(
        page.getByRole('columnheader', { name: /^Reference/ }),
      ).toHaveCount(0);
      await expect(
        page.getByRole('button', {
          name: 'Hide details for row 1',
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Copy text', exact: true }),
      ).toBeVisible();
    };
    await assertState();
    await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    await assertState();
    await page.getByRole('button', { name: 'Copy text', exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe('Item 79');
    await page
      .locator('[data-selection-copy-table]')
      .getByRole('button', { name: 'Copy', exact: true })
      .click();
    await page
      .getByRole('menuitem', { name: 'Copy text', exact: true })
      .click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toContain('Item 79');
    await page
      .getByRole('button', { name: 'Exit fullscreen', exact: true })
      .click();
    await assertState();
    await expect(
      page.getByRole('button', { name: 'Fullscreen', exact: true }),
    ).toBeFocused();
  });

  test('Escape dismisses inner popovers and cell details before fullscreen', async ({
    page,
  }, testInfo) => {
    const { daemon } = await openFixture(page, testInfo);
    await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    const dialog = page.getByRole('dialog', {
      name: 'Fullscreen',
      exact: true,
    });
    await page
      .getByRole('button', { name: 'Filter Category', exact: true })
      .click();
    const filter = page.getByRole('dialog', { name: 'Category', exact: true });
    await expect(filter).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(filter).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await page
      .locator('td[data-row-index="0"][data-column-index="3"]')
      .dblclick();
    const cell = page.getByRole('dialog', {
      name: /^Current field value/,
    });
    await expect(cell).toBeVisible();
    await expect(cell).toContainText('A detailed description for item 1');
    await page.keyboard.press('Escape');
    await expect(cell).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await page.getByRole('button', { name: 'Table density' }).click();
    await expect(
      page.getByRole('menu', { name: 'Table density' }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu', { name: 'Table density' })).toHaveCount(
      0,
    );
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    expect(
      daemon.requests.filter(
        (request) =>
          request.method === 'POST' &&
          /\/(prompt|cancel|interrupt)$/.test(request.path),
      ),
    ).toEqual([]);
  });

  test('@smoke keeps the inline toolbar from overlapping after selecting a cell in a narrow window', async ({
    page,
  }, testInfo) => {
    await openFixture(page, testInfo, {
      width: 620,
      language: 'zh-CN',
      theme: 'light',
    });
    const table = page.locator('[data-selection-copy-table]');
    const rowCount = table.getByText('共80行', { exact: true });
    const copySelection = table.getByRole('button', { name: '复制文本' });
    const density = table.getByRole('button', { name: '表格密度' });
    const copyTable = table.getByRole('button', { name: '复制', exact: true });
    const rowCountBefore = (await rowCount.boundingBox())!;
    await expect(copySelection).toHaveCount(0);

    await table.getByRole('cell', { name: 'Item 01', exact: true }).click();

    await expect(copySelection).toBeVisible();
    const selectionBox = (await copySelection.boundingBox())!;
    const densityBox = (await density.boundingBox())!;
    expect(selectionBox.x + selectionBox.width).toBeLessThanOrEqual(
      densityBox.x,
    );
    expect((await rowCount.boundingBox())!.height).toBe(rowCountBefore.height);
    await expect(copyTable).toBeInViewport({ ratio: 1 });
  });

  test('keeps English numeric selection actions visible in a narrow window', async ({
    page,
  }, testInfo) => {
    await openFixture(page, testInfo, { width: 570, theme: 'light' });
    const table = page.locator('[data-selection-copy-table]');
    const toolbar = table.locator(':scope > [data-selection-copy-ignore]');
    const statistics = toolbar.getByRole('group', {
      name: 'Numeric selection statistics',
      includeHidden: true,
    });

    await table.getByRole('cell', { name: '80', exact: true }).click();

    for (const width of [570, 600]) {
      await test.step(`check the toolbar at ${width} px`, async () => {
        await page.setViewportSize({ width, height: 844 });
        await toolbar.scrollIntoViewIfNeeded();
        await expect(
          toolbar.getByRole('button', { name: 'Add to chat', exact: true }),
        ).toBeInViewport({ ratio: 1 });
        await expect(
          toolbar.getByText('Selected 1', { exact: true }),
        ).toBeInViewport({ ratio: 1 });
        await expect(
          toolbar.getByText('Non-empty 1', { exact: true }),
        ).toBeHidden();
        await expect(
          toolbar.getByText('Numeric 1', { exact: true }),
        ).toBeHidden();
        await expect(
          toolbar.getByRole('button', { name: 'Copy text', exact: true }),
        ).toBeInViewport({ ratio: 1 });
        await expect(
          toolbar.getByRole('button', { name: 'Copy', exact: true }),
        ).toBeInViewport({ ratio: 1 });
        expect(
          await toolbar.evaluate((el) => el.scrollWidth - el.clientWidth),
        ).toBe(0);
        await expect(statistics).toHaveCount(1);
        await expect(statistics).toBeHidden();
      });
    }
  });

  test('keeps the English toolbar actions in view without a selection', async ({
    page,
  }, testInfo) => {
    await openFixture(page, testInfo, { width: 1010, theme: 'light' });
    const table = page.locator('[data-selection-copy-table]');
    const toolbar = table.locator(':scope > [data-selection-copy-ignore]');

    await expect(
      toolbar.getByRole('button', { name: 'Copy', exact: true }),
    ).toBeInViewport({ ratio: 1 });
    expect(
      await toolbar.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBe(0);
  });

  test('compacts the mid-width toolbar only while cells are selected', async ({
    page,
  }, testInfo) => {
    // The desktop chrome leaves the toolbar container ~500px narrower than
    // the page; 1280 lands it in the 620–1200px band that hides labels only
    // while a selection exists (700 lands below 620px, always compact).
    await openFixture(page, testInfo, { width: 1280, theme: 'light' });
    const table = page.locator('[data-selection-copy-table]');
    const toolbar = table.locator(':scope > [data-selection-copy-ignore]');
    const copy = toolbar.getByRole('button', { name: 'Copy', exact: true });
    const copyLabel = copy.getByText('Copy', { exact: true });
    await expect(copyLabel).toBeVisible();

    await table.getByRole('cell', { name: '80', exact: true }).click();

    await expect(copyLabel).toBeHidden();
    await expect(copy).toBeInViewport({ ratio: 1 });
    expect(
      await toolbar.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBe(0);

    await page
      .getByRole('heading', { name: 'Fullscreen table acceptance' })
      .click();
    await expect(copyLabel).toBeVisible();
  });

  test('keeps every toolbar action in view after selecting a numeric cell at desktop width', async ({
    page,
  }, testInfo) => {
    const longScore = '1234567890.123456';
    await openFixture(page, testInfo, {
      width: 1280,
      theme: 'light',
      markdown: fixture.replace(' | 79 | ', ` | ${longScore} | `),
    });
    const table = page.locator('[data-selection-copy-table]');
    const statistics = table.getByRole('group', {
      name: 'Numeric selection statistics',
    });
    const expectActionsInView = async () => {
      const numeric = table.getByText('Numeric 1', { exact: true });
      await expect(numeric).toBeVisible();
      expect(
        await numeric.evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBe(0);
      for (const name of [
        'Add to chat',
        'Copy text',
        'Table density',
        'Custom columns',
        'Collapse text',
        'Copy',
      ]) {
        await expect(
          table.getByRole('button', { name, exact: true }),
        ).toBeInViewport({ ratio: 1 });
      }
    };

    await table.getByRole('cell', { name: '80', exact: true }).click();
    await expect(
      statistics.getByText('Sum 80', { exact: true }),
    ).toBeInViewport({ ratio: 1 });
    await expectActionsInView();

    await table.getByRole('cell', { name: longScore, exact: true }).click();
    await expectActionsInView();
    await statistics.press('ArrowRight');
    await expect
      .poll(() => statistics.evaluate((element) => element.scrollLeft))
      .toBeGreaterThan(0);
    await expectActionsInView();

    await table
      .getByRole('button', { name: 'Fullscreen', exact: true })
      .click();
    await expect(
      page.getByRole('dialog', { name: 'Fullscreen' }).getByText('Copy', {
        exact: true,
      }),
    ).toBeVisible();
  });

  test('adds a chart point from a fullscreen shadow portal without sending', async ({
    page,
  }, testInfo) => {
    test.skip(process.env.TABLE_FULLSCREEN_BUILT === '1', 'No test harnesses.');
    const { daemon } = await openFixture(page, testInfo, {
      shadow: true,
      markdown:
        '## Fullscreen table acceptance\n\n| Team | Units | Note |\n|---|---:|---|\n| East | 5 | first |\n| East | 0 | second |',
    });
    const editor = page
      .locator('[data-web-shell-composer-editor] .cm-content')
      .first();
    await editor.focus();
    await page.keyboard.insertText('Check this');
    await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    const viewer = page.getByRole('dialog', {
      name: 'Fullscreen',
      exact: true,
    });
    await viewer.locator('[tabindex="0"][aria-description]').focus();
    for (const key of [
      'Enter',
      'Shift+ArrowDown',
      'Shift+ArrowRight',
      'Shift+ArrowRight',
    ])
      await page.keyboard.press(key);
    const launch = viewer.getByRole('button', { name: 'Chart', exact: true });
    await launch.click();
    const chart = page.getByRole('dialog', { name: 'Chart', exact: true });
    expect(
      await chart.evaluate((node) => node.getRootNode() instanceof ShadowRoot),
    ).toBe(true);
    await expect(chart.locator('[data-web-shell-analysis-open]')).toHaveCount(
      0,
    );
    await chart.getByRole('region').focus();
    await page.keyboard.press('Tab');
    await expect(
      chart.locator('[data-web-shell-chart-point="0"]'),
    ).toBeFocused();
    await page.keyboard.press('ArrowRight');
    const zero = chart.locator('[data-web-shell-chart-point="1"]');
    await expect(zero).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(chart.getByRole('button', { name: 'Close' })).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(zero).toBeFocused();
    await expect(chart.locator('details')).toHaveCount(0);
    await page.keyboard.press('Enter');
    await expect(zero).toHaveAttribute('aria-pressed', 'true');
    const colors = () =>
      zero.evaluate((el) => [
        getComputedStyle(el).backgroundColor,
        getComputedStyle(el).color,
      ]);
    await page.mouse.move(1, 1);
    const selectedColors = await colors();
    await zero.hover();
    expect(await colors()).toEqual(selectedColors);
    await chart.locator('summary').click();
    await expect(chart.locator('dd')).toHaveText(['East', '0', 'second']);
    await expect(page.locator('[data-web-shell-composer-tag]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(launch).toBeFocused();
    await launch.click();
    await chart.locator('svg [data-source-row="2"] circle').click();
    await chart.getByRole('button', { name: 'Add point to draft' }).click();
    await expect(
      page.locator('[data-web-shell-table-chart-dialog]'),
    ).toHaveCount(0);
    await expect(viewer).toHaveCount(0);
    await expect(editor).toBeFocused();
    await expect(editor).toHaveText('Check this');
    await expect(page.locator('[data-web-shell-composer-tag]')).toContainText(
      'A2, B2',
    );
    expect(daemon.promptRequests()).toHaveLength(0);
  });

  test('keeps narrow-screen controls and Shadow DOM portals usable', async ({
    page,
  }, testInfo) => {
    test.skip(
      process.env['TABLE_FULLSCREEN_BUILT'] === '1',
      'The production bundle does not include test-only host harnesses.',
    );
    await openFixture(page, testInfo, { width: 390, shadow: true });
    const copy = page
      .locator('[data-selection-copy-table]')
      .getByRole('button', { name: 'Copy', exact: true });
    const collapse = page.getByRole('button', {
      name: 'Collapse text',
      exact: true,
    });
    await expect(copy.locator('span')).toBeHidden();
    await expect(collapse.locator('span')).toBeHidden();
    await expect(copy.locator('svg').first()).toBeVisible();
    await expect(collapse.locator('svg')).toBeVisible();
    await collapse.click();
    await expect(
      page.getByRole('button', { name: 'Expand text', exact: true }),
    ).toBeVisible();
    await page
      .getByRole('button', { name: 'Expand text', exact: true })
      .click();
    await page.screenshot({
      path: testInfo.outputPath('table-toolbar-narrow-inline.png'),
    });
    await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    const dialog = page.getByRole('dialog', {
      name: 'Fullscreen',
      exact: true,
    });
    await expect(dialog).toBeVisible();
    await expect(copy.locator('span')).toBeHidden();
    await expect(collapse.locator('span')).toBeHidden();
    const bounds = await dialog.boundingBox();
    expect(bounds!.x).toBeCloseTo(0, 0);
    expect(bounds!.y).toBeCloseTo(0, 0);
    expect(bounds!.width).toBeCloseTo(390, 0);
    expect(bounds!.height).toBeCloseTo(844, 0);
    expect(
      await dialog.evaluate(
        (element) => element.getRootNode() instanceof ShadowRoot,
      ),
    ).toBe(true);
    expect(
      await dialog.evaluate(
        (element) => element.closest('[data-web-shell-portal-root]') !== null,
      ),
    ).toBe(true);
    await expect(
      page.getByRole('button', { name: 'Exit fullscreen', exact: true }),
    ).toBeInViewport();
    await page.screenshot({
      path: testInfo.outputPath('table-fullscreen-shadow-narrow.png'),
    });
    const exit = page.getByRole('button', {
      name: 'Exit fullscreen',
      exact: true,
    });
    await exit.focus();
    await page.keyboard.press('Shift+Tab');
    await expect(
      page.getByRole('button', {
        name: 'View details for row 80',
        exact: true,
      }),
    ).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(exit).toBeFocused();
    await page
      .locator('td[data-row-index="0"][data-column-index="0"]')
      .dblclick();
    const cell = page.getByRole('dialog', {
      name: /^Current field value/,
    });
    await expect(cell).toBeVisible();
    const cellCloseButtons = cell.getByRole('button', {
      name: 'Close',
      exact: true,
    });
    await cellCloseButtons.first().focus();
    await page.keyboard.press('Shift+Tab');
    await expect(cellCloseButtons.last()).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(cellCloseButtons.first()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(cell).toHaveCount(0);
    await expect(page.getByRole('table').locator('..')).toBeFocused();
    await page.locator('td[data-row-index="0"][data-column-index="0"]').click();
    await expect(
      page.getByRole('button', { name: 'Copy text', exact: true }),
    ).toHaveCount(1);
    await page
      .getByRole('button', { name: 'Filter Name', exact: true })
      .click();
    const filter = page.getByRole('dialog', { name: 'Name', exact: true });
    await expect(filter).toBeVisible();
    expect(
      await filter.evaluate(
        (element) => element.getRootNode() instanceof ShadowRoot,
      ),
    ).toBe(true);
    const filterSearch = filter.getByRole('textbox').first();
    await filterSearch.focus();
    await page.keyboard.press('Shift+Tab');
    await expect(
      filter.getByRole('button', { name: 'Confirm', exact: true }),
    ).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(filterSearch).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(filter).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await page
      .getByRole('button', { name: 'Custom columns', exact: true })
      .click();
    const columnCheckboxes = page
      .locator('[data-slot="popover-content"]')
      .getByRole('checkbox');
    await columnCheckboxes.last().focus();
    await page.keyboard.press('Tab');
    await expect(columnCheckboxes.first()).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(columnCheckboxes.last()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-slot="popover-content"]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: 'Fullscreen', exact: true }),
    ).toBeFocused();
  });

  test('keeps header controls beside the label and auto-scrolls while dragging', async ({
    page,
    context,
  }, testInfo) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await openFixture(page, testInfo);
    await expect(
      page
        .getByRole('button', { name: 'Collapse text', exact: true })
        .locator('svg'),
    ).toBeVisible();
    await page
      .locator('[data-selection-copy-table]')
      .getByRole('button', { name: 'Copy', exact: true })
      .click();
    const copyMenu = page.getByRole('menu', { name: 'Copy' });
    await expect(copyMenu).toBeVisible();
    expect((await copyMenu.boundingBox())!.width).toBeLessThan(220);
    await page
      .getByRole('menuitem', { name: 'Copy Markdown', exact: true })
      .click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toContain('| Name | Category |');
    await expect(
      page
        .locator('[data-selection-copy-table]')
        .getByRole('button', { name: 'Copy', exact: true }),
    ).toContainText('Copy');
    await page
      .locator('[data-selection-copy-table]')
      .getByRole('button', { name: 'Copy', exact: true })
      .click();
    await page.keyboard.press('ArrowDown');
    await expect(
      page.getByRole('menuitem', { name: 'Copy text', exact: true }),
    ).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(
      page.getByRole('menuitem', { name: 'Copy Markdown', exact: true }),
    ).toBeFocused();
    await page.evaluate(() => navigator.clipboard.writeText(''));
    await page.keyboard.press('Enter');
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toContain('| Name | Category |');
    await page
      .locator('[data-selection-copy-table]')
      .getByRole('button', { name: 'Copy', exact: true })
      .click();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(
      page
        .locator('[data-selection-copy-table]')
        .getByRole('button', { name: 'Copy', exact: true }),
    ).toBeFocused();
    const header = page.getByRole('columnheader', { name: /^Name/ });
    const headerText = header.locator('span').first();
    const filter = page.getByRole('button', {
      name: 'Filter Name',
      exact: true,
    });
    const headerTextBox = await headerText.boundingBox();
    const filterBox = await filter.boundingBox();
    expect(headerTextBox).not.toBeNull();
    expect(filterBox).not.toBeNull();
    const gap = filterBox!.x - (headerTextBox!.x + headerTextBox!.width);
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(24);

    const sortPathColors = (label: string) =>
      page
        .getByRole('button', { name: label, exact: true })
        .locator('svg path')
        .evaluateAll((paths) =>
          paths.map((path) => getComputedStyle(path).stroke),
        );
    const sortButton = page.getByRole('button', {
      name: 'Sort by Name',
      exact: true,
    });
    await expect(sortButton.locator('svg')).toHaveCount(1);
    await sortButton.click();
    const ascendingColors = await sortPathColors('Sort by Name, ascending');
    expect(ascendingColors).toHaveLength(4);
    expect(ascendingColors[0]).toBe(ascendingColors[1]);
    expect(ascendingColors[2]).toBe(ascendingColors[3]);
    expect(ascendingColors[0]).not.toBe(ascendingColors[3]);
    await page
      .getByRole('button', { name: 'Sort by Name, ascending', exact: true })
      .click();
    const descendingColors = await sortPathColors('Sort by Name, descending');
    expect(descendingColors[0]).toBe(ascendingColors[3]);
    expect(descendingColors[2]).toBe(ascendingColors[0]);
    await page
      .getByRole('button', { name: 'Sort by Name, descending', exact: true })
      .click();

    const scroller = page.getByRole('table').locator('..');
    await scroller.scrollIntoViewIfNeeded();
    await scroller.evaluate((element) => {
      element.scrollTop = 0;
    });
    const cell = page.locator('td[data-row-index="0"][data-column-index="0"]');
    const cellBox = await cell.boundingBox();
    const scrollerBox = await scroller.boundingBox();
    expect(cellBox).not.toBeNull();
    expect(scrollerBox).not.toBeNull();
    await page.mouse.move(
      cellBox!.x + cellBox!.width / 2,
      cellBox!.y + cellBox!.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      scrollerBox!.x + scrollerBox!.width / 2,
      scrollerBox!.y + scrollerBox!.height - 10,
      { steps: 12 },
    );
    await expect
      .poll(() => scroller.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(0);
    const selectedRows = () =>
      page
        .locator('td[data-row-index][class*="selectedCell"]')
        .evaluateAll((cells) =>
          Math.max(
            ...cells.map((cell) =>
              Number((cell as HTMLElement).dataset.rowIndex),
            ),
          ),
        );
    const initialEnd = await selectedRows();
    await expect.poll(selectedRows).toBeGreaterThan(initialEnd);
    await page.mouse.up();
    const stoppedAt = await scroller.evaluate((element) => element.scrollTop);
    await page.waitForTimeout(100);
    expect(await scroller.evaluate((element) => element.scrollTop)).toBe(
      stoppedAt,
    );
  });

  test('uses a non-color cue for sort direction in forced colors', async ({
    page,
  }, testInfo) => {
    await openFixture(page, testInfo);
    await page.emulateMedia({ forcedColors: 'active' });
    const header = page.getByRole('columnheader', { name: /^Name/ });
    const opacities = () =>
      header
        .locator('button[aria-label^="Sort by"] svg path')
        .evaluateAll((paths) =>
          paths.map((path) => getComputedStyle(path).opacity),
        );
    await page
      .getByRole('button', { name: 'Sort by Name', exact: true })
      .click();
    await expect.poll(opacities).toEqual(['0.35', '0.35', '1', '1']);
    await page
      .getByRole('button', { name: 'Sort by Name, ascending', exact: true })
      .click();
    await expect.poll(opacities).toEqual(['1', '1', '0.35', '0.35']);
    await page.screenshot({
      path: testInfo.outputPath('table-sort-forced-colors.png'),
    });
  });

  for (const fullscreen of [false, true]) {
    test(`supports toolbar menus with a Shadow DOM portal, fullscreen=${fullscreen}`, async ({
      page,
      context,
    }, testInfo) => {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await openFixture(page, testInfo, { shadow: true });
      if (fullscreen)
        await page
          .getByRole('button', { name: 'Fullscreen', exact: true })
          .click();
      const density = page.getByRole('button', { name: 'Table density' });
      await density.focus();
      await page.keyboard.press('ArrowDown');
      const standard = page.getByRole('menuitemradio', {
        name: 'Standard',
        exact: true,
      });
      const compact = page.getByRole('menuitemradio', {
        name: 'Compact',
        exact: true,
      });
      await expect(
        page.getByRole('menu', { name: 'Table density', exact: true }),
      ).toBeVisible();
      await expect(standard).toBeFocused();
      await expect(standard).toHaveAttribute('aria-checked', 'true');
      await page.keyboard.press('ArrowDown');
      await expect(compact).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(density).toContainText('Compact density');
      await expect(density).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(compact).toHaveAttribute('aria-checked', 'true');
      await expect(standard).toHaveAttribute('aria-checked', 'false');
      await page.keyboard.press('Escape');
      await expect(density).toBeFocused();
      await expect(page.getByRole('menu')).toHaveCount(0);
      const copy = page
        .locator('[data-selection-copy-table]')
        .getByRole('button', {
          name: 'Copy',
          exact: true,
        });
      await copy.focus();
      await page.keyboard.press('ArrowDown');
      const tsv = page.getByRole('menuitem', {
        name: 'Copy text',
        exact: true,
      });
      const markdown = page.getByRole('menuitem', {
        name: 'Copy Markdown',
        exact: true,
      });
      await expect(
        page.getByRole('menu', { name: 'Copy', exact: true }),
      ).toBeVisible();
      await expect(tsv).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(markdown).toBeFocused();
      await page.keyboard.press('Enter');
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toContain('| Name | Category |');
      await expect(
        page.locator('[data-selection-copy-table]').getByRole('status'),
      ).toContainText('Copied!');
      await copy.focus();
      await page.keyboard.press('ArrowDown');
      await expect(
        page.getByRole('menu', { name: 'Copy', exact: true }),
      ).toBeVisible();
      await expect(tsv).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(copy).toBeFocused();
      await expect(page.getByRole('menu')).toHaveCount(0);
      if (fullscreen)
        await expect(
          page.getByRole('dialog', { name: 'Fullscreen', exact: true }),
        ).toBeVisible();
    });
  }

  for (const shadow of [false, true]) {
    for (const fullscreen of [false, true]) {
      test(`keeps table controls nonmodal, shadow=${shadow}, fullscreen=${fullscreen}`, async ({
        page,
      }, testInfo) => {
        await openFixture(page, testInfo, { shadow });
        if (fullscreen)
          await page
            .getByRole('button', { name: 'Fullscreen', exact: true })
            .click();
        const pageModality = () =>
          page.evaluate(() => ({
            pointerEvents: document.body.style.pointerEvents,
            scrollLock: document.body.getAttribute('data-scroll-locked'),
          }));
        const baseline = await pageModality();
        expect(baseline.scrollLock).toBe(fullscreen ? '1' : null);
        const density = page.getByRole('button', { name: 'Table density' });
        const copy = page
          .locator('[data-selection-copy-table]')
          .getByRole('button', { name: 'Copy', exact: true });
        await copy.click();
        await expect(page.getByRole('menu', { name: 'Copy' })).toBeVisible();
        await expect.poll(pageModality).toEqual(baseline);
        await density.click();
        await expect(page.getByRole('menu', { name: 'Copy' })).toHaveCount(0);
        await expect(
          page.getByRole('menu', { name: 'Table density' }),
        ).toBeVisible();
        await expect.poll(pageModality).toEqual(baseline);
        await page
          .getByRole('menuitemradio', { name: 'Compact', exact: true })
          .click();
        await expect(density).toContainText('Compact density');
        await density.click();
        await expect(
          page.getByRole('menu', { name: 'Table density' }),
        ).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(density).toBeFocused();
        await expect(page.getByRole('menu')).toHaveCount(0);
        await copy.click();
        await page
          .getByRole('menuitem', { name: 'Copy text', exact: true })
          .click();
        await copy.click();
        await expect(page.getByRole('menu', { name: 'Copy' })).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(copy).toBeFocused();
        await expect(page.getByRole('menu')).toHaveCount(0);

        const columns = page.getByRole('button', {
          name: 'Custom columns',
          exact: true,
        });
        await columns.click();
        await expect(
          page.getByText('Columns shown in the table', { exact: true }),
        ).toBeVisible();
        await expect.poll(pageModality).toEqual(baseline);
        await page.keyboard.press('Escape');
        await expect(columns).toBeFocused();

        for (const [column, operatorName, optionName] of [
          ['Category', 'Text filter for Category', 'Equals'],
          ['Score', 'Number filter for Score', 'Between'],
        ]) {
          await page
            .getByRole('button', { name: `Filter ${column}`, exact: true })
            .click();
          const filter = page.getByRole('dialog', {
            name: column,
            exact: true,
          });
          await expect(filter).toBeVisible();
          await expect.poll(pageModality).toEqual(baseline);
          const operator = filter.getByRole('button', {
            name: operatorName,
            exact: true,
          });
          await operator.focus();
          await page.keyboard.press('ArrowDown');
          await expect(page.getByRole('menu')).toBeVisible();
          await expect.poll(pageModality).toEqual(baseline);
          await page.keyboard.press('End');
          await expect(page.getByRole('menuitemradio').last()).toBeFocused();
          if (column === 'Category') {
            await page.keyboard.press('Home');
            await expect(page.getByRole('menuitemradio').first()).toBeFocused();
            await page.keyboard.press('ArrowDown');
          }
          await expect(
            page.getByRole('menuitemradio', { name: optionName, exact: true }),
          ).toBeFocused();
          await page.keyboard.press('Enter');
          await expect(operator).toContainText(optionName);
          await expect(operator).toBeFocused();
          await expect(filter).toBeVisible();
          await operator.click();
          await expect(
            page.getByRole('menuitemradio', { name: optionName, exact: true }),
          ).toHaveAttribute('aria-checked', 'true');
          await page.keyboard.press('Escape');
          await expect(page.getByRole('menu')).toHaveCount(0);
          await expect(filter).toBeVisible();
          await expect(operator).toBeFocused();
          await operator.click();
          const input = filter.getByRole('textbox').first();
          await input.click();
          await expect(page.getByRole('menu')).toHaveCount(0);
          await expect(filter).toBeVisible();
          await expect(input).toBeFocused();
          await filter
            .getByRole('button', { name: 'Cancel', exact: true })
            .click();
          await expect(filter).toHaveCount(0);
          await expect.poll(pageModality).toEqual(baseline);
        }
        if (fullscreen)
          await expect(
            page.getByRole('dialog', { name: 'Fullscreen', exact: true }),
          ).toBeVisible();
      });
    }
  }

  for (const fullscreen of [false, true]) {
    test(`copies through the legacy clipboard fallback, fullscreen=${fullscreen}`, async ({
      page,
      context,
    }, testInfo) => {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await openFixture(page, testInfo, { shadow: fullscreen });
      if (fullscreen)
        await page
          .getByRole('button', { name: 'Fullscreen', exact: true })
          .click();
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: undefined,
        });
      });
      const probe = await context.newPage();
      await probe.route('**/clipboard-probe', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: '<title>Clipboard probe</title>',
        }),
      );
      await probe.goto('/clipboard-probe');
      for (const [label, expectedHeader] of [
        ['Copy text', headers.join('\t')],
        ['Copy Markdown', `| ${headers.join(' | ')} |`],
      ]) {
        await probe.bringToFront();
        await probe.evaluate(() =>
          navigator.clipboard.writeText('before copy'),
        );
        await page.bringToFront();
        await page
          .locator('[data-selection-copy-table]')
          .getByRole('button', { name: 'Copy', exact: true })
          .click();
        await page.getByRole('menuitem', { name: label, exact: true }).click();
        await expect(page.getByRole('menu')).toHaveCount(0);
        await probe.bringToFront();
        await expect
          .poll(() => probe.evaluate(() => navigator.clipboard.readText()))
          .toContain(expectedHeader);
        expect(
          await probe.evaluate(() => navigator.clipboard.readText()),
        ).toContain('Item 01');
      }
      await probe.close();
    });
  }

  test('keeps later columns reachable when a wide frozen header outgrows a narrow pane', async ({
    page,
  }, testInfo) => {
    await openFixture(page, testInfo, {
      markdown:
        '## Fullscreen table acceptance\n\n| 这是一个用于展示自适应列宽冻结行为的超长中文表头 | 状态 | 编号 |\n| --- | --- | --- |\n| Alpha | Done | 001 |\n| Beta | Pending | 002 |',
    });
    await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    await page.getByRole('button', { name: 'Table density' }).click();
    await page.getByRole('menuitemradio', { name: 'Comfortable' }).click();
    const table = page.getByRole('table');
    const first = table.locator('thead th').nth(1);
    await first.click({ button: 'right' });
    await page
      .getByRole('menuitem', { name: 'Freeze first column', exact: true })
      .click();
    const scroller = table.locator('..');
    await scroller.evaluate((el) => {
      el.style.width = '320px';
      el.scrollLeft = el.scrollWidth;
    });
    expect(await scroller.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    await expect(first).toHaveCSS('position', 'sticky');
    const pane = (await scroller.boundingBox())!;
    expect((await first.boundingBox())!.x - pane.x).toBeCloseTo(40, 0);
    const last = table.locator('td[data-column-index="2"]').first();
    const box = (await last.boundingBox())!;
    await page.mouse.click(pane.x + pane.width - 32, box.y + box.height / 2);
    await expect(last).toHaveClass(/selectedCell/);
    await scroller.evaluate((el) => {
      el.style.width = '800px';
    });
    const width = async () => Math.round((await first.boundingBox())!.width);
    await expect.poll(width).toBeGreaterThan(320);
    const handle = first.getByRole('separator');
    const manual = (await width()) - 16;
    await handle.press('ArrowLeft');
    await expect.poll(width).toBe(manual);
    const resize = (px: number) =>
      scroller.evaluate((el, value) => {
        el.style.width = `${value}px`;
      }, px);
    await resize(320);
    await expect(handle).toHaveAttribute('aria-valuemax', '200');
    await handle.press('ArrowRight');
    await resize(800);
    await expect.poll(width).toBe(manual);
    await resize(320);
    await handle.press('ArrowLeft');
    await expect.poll(width).toBe(184);
    const grip = (await handle.boundingBox())!;
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      grip.x + grip.width / 2 - 24,
      grip.y + grip.height / 2,
    );
    await page.mouse.up();
    await expect.poll(width).toBe(160);
    // Only the pane changes size: observing the header alone misses the new limit.
    await expect(handle).toHaveAttribute('aria-valuemax', '200');
    await resize(360);
    await expect(handle).toHaveAttribute('aria-valuemax', '240');
    expect(await width()).toBe(160);
    await resize(180);
    await expect.poll(width).toBe(80);
    await expect(handle).toHaveAttribute('aria-valuemax', '80');
  });

  for (const freeze of [false, true]) {
    test(`extends selection through the left action gutter while scrolling, frozen=${freeze}`, async ({
      page,
    }, testInfo) => {
      await openFixture(page, testInfo);
      await page
        .getByRole('button', { name: 'Fullscreen', exact: true })
        .click();
      if (freeze) {
        await page
          .getByRole('columnheader', { name: /^Name/ })
          .click({ button: 'right' });
        await page
          .getByRole('menuitem', { name: 'Freeze first column', exact: true })
          .click();
      }
      const scroller = page.getByRole('table').locator('..');
      const anchor = await page
        .locator('td[data-row-index="3"][data-column-index="0"]')
        .boundingBox();
      const bounds = (await scroller.boundingBox())!;
      await page.mouse.move(
        anchor!.x + anchor!.width / 2,
        anchor!.y + anchor!.height / 2,
      );
      await page.mouse.down();
      await page.mouse.move(bounds.x + 1, bounds.y + bounds.height - 10, {
        steps: 4,
      });
      const endRow = () =>
        page
          .locator('td[data-row-index][class*="selectedCell"]')
          .evaluateAll((cells) =>
            Math.max(
              ...cells.map((cell) =>
                Number((cell as HTMLElement).dataset.rowIndex),
              ),
            ),
          );
      const initialEnd = await endRow();
      await expect.poll(endRow).toBeGreaterThan(initialEnd + 3);
      await page.mouse.up();
      const stoppedAt = await scroller.evaluate((element) => element.scrollTop);
      const finalEnd = await endRow();
      await page.waitForTimeout(100);
      expect(await scroller.evaluate((element) => element.scrollTop)).toBe(
        stoppedAt,
      );
      expect(await endRow()).toBe(finalEnd);
    });
  }
});
