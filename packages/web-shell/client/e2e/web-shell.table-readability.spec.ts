import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

const TEXT_55 = 'Fifty-five character summary that wraps in narrow cells';
const TEXT_65 =
  'Sixty-five character summary that used to collapse to a single ln';
const LONG_DESCRIPTION = [
  'Root cause: the incremental index reader previously retried full directory scans whenever sidecar mtime drifted by more than 2ms across concurrent workers.',
  'Mitigation: reuse the cached manifest digest and only re-stat files whose inode or byte length changed.',
  'Verification: p95 cold restore dropped from 1.2 s to 450 µs on a 1,200-session corpus without changing wire output.',
  'Follow-up: confirm zero regressions in archive pagination and streaming transcript replay under load.',
].join('\n\n');

const BENCHMARK_MARKDOWN = [
  '## Benchmark & Readability Report',
  '',
  '| Case | Latency | Payload | Speedup | Explicit Left | Description |',
  '| --- | --- | --- | --- | :--- | --- |',
  `| cold-start | 1.2 s | 1.5 MB | 1.5x | 1.2 s | ${TEXT_55} |`,
  `| warm-cache | 900 ms | 120 KB | 2.5x | 900 ms | ${TEXT_65} |`,
  `| hot-path | 450 µs | 512 B | 4.0x | 450 µs | ${LONG_DESCRIPTION.replace(/\n\n/g, ' ')} |`,
].join('\n');

const DIALOG_MARKDOWN = [
  '## Error Detail Table',
  '',
  '| Endpoint | Error Details |',
  '| --- | --- |',
  `| /api/sessions | ${Array.from({ length: 16 }, (_, i) => `Step ${i + 1}: worker pool drained queued transcript frames cleanly without stalling event loop timers or dropping replay checkpoints.`).join(' ')} |`,
].join('\n');

async function openTableSession(
  page: Page,
  testInfo: TestInfo,
  markdown: string,
  heading: string,
) {
  const events = [
    userTextEvent('Show the benchmark table.', { id: 1 }),
    assistantTextEvent(markdown, { id: 2 }),
    turnCompleteEvent('prompt-table-readability', { id: 3 }),
  ];
  const scenario = createWebShellDaemonScenario({ events });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(
    `/session/${encodeURIComponent(scenario.sessionId)}?theme=light&lang=en`,
  );
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.getByRole('heading', { name: heading })).toBeVisible();
  return { daemon, scenario };
}

test.describe('table readability, numeric typography, and touch double-tap', () => {
  test('clamps long text softly without a 60-char cliff and supports unit-aware sorting and stats @smoke', async ({
    page,
  }, testInfo) => {
    expect(TEXT_55.length).toBe(55);
    expect(TEXT_65.length).toBe(65);
    await page.setViewportSize({ width: 1280, height: 900 });
    await openTableSession(
      page,
      testInfo,
      BENCHMARK_MARKDOWN,
      'Benchmark & Readability Report',
    );

    const table = page.locator('[data-selection-copy-table] table').first();
    await expect(table).toBeVisible();
    await page.getByRole('button', { name: 'Collapse text' }).click();

    // 1. 55-char vs 65-char parity: 65-char must not collapse shorter than 55-char
    const cell55Text = table.locator(
      'td[data-row-index="0"][data-column-index="5"] [data-overflow-tooltip="cell"]',
    );
    const cell65Text = table.locator(
      'td[data-row-index="1"][data-column-index="5"] [data-overflow-tooltip="cell"]',
    );
    const longCellText = table.locator(
      'td[data-row-index="2"][data-column-index="5"] [data-overflow-tooltip="cell"]',
    );
    await expect(cell55Text).toBeVisible();
    await expect(cell65Text).toBeVisible();
    await expect(longCellText).toBeVisible();

    const clampMetrics = await page.evaluate(() => {
      const getTextEl = (row: number) =>
        document.querySelector<HTMLElement>(
          `[data-selection-copy-table] td[data-row-index="${row}"][data-column-index="5"] [data-overflow-tooltip="cell"]`,
        )!;
      const el55 = getTextEl(0);
      const el65 = getTextEl(1);
      const elLong = getTextEl(2);
      const styleLong = getComputedStyle(elLong);
      return {
        h55: Math.round(el55.getBoundingClientRect().height),
        h65: Math.round(el65.getBoundingClientRect().height),
        hLong: Math.round(elLong.getBoundingClientRect().height),
        longScrollHeight: elLong.scrollHeight,
        longClientHeight: elLong.clientHeight,
        lineClamp: styleLong.webkitLineClamp,
      };
    });
    expect(clampMetrics.h65).toBeGreaterThanOrEqual(clampMetrics.h55);
    expect(clampMetrics.lineClamp).toBe('3');
    expect(clampMetrics.longScrollHeight).toBeGreaterThan(
      clampMetrics.longClientHeight,
    );

    // Expanding long text grows the clamped cell to full height
    await page.getByRole('button', { name: 'Expand text' }).click();
    await expect(
      page.getByRole('button', { name: 'Collapse text' }),
    ).toBeVisible();
    const expandedHeight = await table
      .locator('td[data-row-index="2"][data-column-index="5"]')
      .evaluate((el) => Math.round(el.getBoundingClientRect().height));
    expect(expandedHeight).toBeGreaterThan(clampMetrics.hLong + 20);
    await page.getByRole('button', { name: 'Collapse text' }).click();

    // 2. Tabular numerals and auto right-alignment vs explicit left alignment
    const alignment = await page.evaluate(() => {
      const root = document.querySelector('[data-selection-copy-table]')!;
      const ths = Array.from(
        root.querySelectorAll<HTMLElement>('thead th[aria-sort]'),
      );
      const td = (col: number) =>
        root.querySelector<HTMLElement>(
          `td[data-row-index="0"][data-column-index="${col}"]`,
        )!;
      return {
        tabularNums: getComputedStyle(td(1)).fontVariantNumeric,
        caseAlign: getComputedStyle(td(0)).textAlign,
        latencyHeaderAlign: getComputedStyle(ths[1]!).textAlign,
        latencyCellAlign: getComputedStyle(td(1)).textAlign,
        payloadCellAlign: getComputedStyle(td(2)).textAlign,
        speedupCellAlign: getComputedStyle(td(3)).textAlign,
        explicitLeftHeaderAlign: getComputedStyle(ths[4]!).textAlign,
        explicitLeftCellAlign: getComputedStyle(td(4)).textAlign,
      };
    });
    expect(alignment.tabularNums).toContain('tabular-nums');
    expect(['start', 'left']).toContain(alignment.caseAlign);
    expect(['end', 'right']).toContain(alignment.latencyHeaderAlign);
    expect(['end', 'right']).toContain(alignment.latencyCellAlign);
    expect(['end', 'right']).toContain(alignment.payloadCellAlign);
    expect(['end', 'right']).toContain(alignment.speedupCellAlign);
    expect(['start', 'left']).toContain(alignment.explicitLeftHeaderAlign);
    expect(['start', 'left']).toContain(alignment.explicitLeftCellAlign);

    // 3. Engineering unit sorting (450 µs < 900 ms < 1.2 s; 512 B < 120 KB < 1.5 MB)
    await page.getByRole('button', { name: 'Sort by Latency' }).click();
    const sortedByLatency = await table
      .locator('tbody tr')
      .evaluateAll((rows) =>
        rows.map((row) =>
          Array.from(row.querySelectorAll('td'))
            .slice(1, 3)
            .map((c) => c.textContent?.trim())
            .join('|'),
        ),
      );
    expect(sortedByLatency).toEqual([
      'hot-path|450 µs',
      'warm-cache|900 ms',
      'cold-start|1.2 s',
    ]);

    await page.getByRole('button', { name: 'Sort by Payload' }).click();
    const sortedByPayload = await table
      .locator('tbody tr')
      .evaluateAll((rows) =>
        rows.map((row) =>
          Array.from(row.querySelectorAll('td'))
            .slice(1, 4)
            .map((c) => c.textContent?.trim())
            .join('|'),
        ),
      );
    expect(sortedByPayload).toEqual([
      'hot-path|450 µs|512 B',
      'warm-cache|900 ms|120 KB',
      'cold-start|1.2 s|1.5 MB',
    ]);

    // 4. Same-dimension selection stats vs mixed-dimension safe degradation
    const latencyWarm = table.locator(
      'td[data-row-index="1"][data-column-index="1"]',
    );
    const latencyCold = table.locator(
      'td[data-row-index="2"][data-column-index="1"]',
    );
    const b1 = (await latencyWarm.boundingBox())!;
    const b2 = (await latencyCold.boundingBox())!;
    await page.mouse.move(b1.x + b1.width / 2, b1.y + b1.height / 2);
    await page.mouse.down();
    await page.mouse.move(b2.x + b2.width / 2, b2.y + b2.height / 2);
    await page.mouse.up();

    const shell = page.locator('[data-selection-copy-table]').first();
    await expect(shell).toContainText('Sum 2.1 s');
    await expect(shell).toContainText('Average 1.05 s');
    await expect(shell).toContainText('Min 900 ms');
    await expect(shell).toContainText('Max 1.2 s');

    // Cross-dimension drag (Latency + Payload) must hide Sum/Average/Min/Max
    const payloadCold = table.locator(
      'td[data-row-index="2"][data-column-index="2"]',
    );
    const b3 = (await payloadCold.boundingBox())!;
    await page.mouse.move(b1.x + b1.width / 2, b1.y + b1.height / 2);
    await page.mouse.down();
    await page.mouse.move(b3.x + b3.width / 2, b3.y + b3.height / 2);
    await page.mouse.up();

    await expect(shell).toContainText('Numeric 4');
    await expect(shell).not.toContainText('Sum ');
    await expect(shell).not.toContainText('Average ');
  });

  test('keeps the fullscreen scroll position when remeasuring expanded text', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const rows = Array.from(
      { length: 60 },
      (_, index) =>
        `| ${index + 1} | ${LONG_DESCRIPTION.replaceAll('\n', ' ').repeat(3)} |`,
    );
    await openTableSession(
      page,
      testInfo,
      [
        '## Tall table',
        '',
        '| ID | Description |',
        '| --- | --- |',
        ...rows,
      ].join('\n'),
      'Tall table',
    );

    await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Fullscreen' });
    const scroller = dialog.getByRole('table').locator('..');
    await expect(
      dialog.getByRole('button', { name: 'Collapse text' }),
    ).toBeVisible();
    const search = dialog.getByRole('textbox', { name: 'Search table' });
    await search.focus();
    const before = await scroller.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
      return { top: element.scrollTop, height: element.scrollHeight };
    });
    expect(before.top).toBeGreaterThan(1000);

    // Filtering remeasures the text while keeping the same rows and geometry.
    await search.fill('Root cause:');
    await expect(search).toHaveValue('Root cause:');
    await expect(dialog.getByRole('row')).toHaveCount(rows.length + 1);
    expect(
      await scroller.evaluate((element) => ({
        top: element.scrollTop,
        height: element.scrollHeight,
      })),
    ).toEqual(before);
  });

  test('renders cell details dialog with regular weight, column title, and responsive height on desktop', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await openTableSession(
      page,
      testInfo,
      DIALOG_MARKDOWN,
      'Error Detail Table',
    );

    const detailCell = page
      .locator(
        '[data-selection-copy-table] td[data-row-index="0"][data-column-index="1"]',
      )
      .first();
    await detailCell.dblclick();

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Current field value · Error Details');

    const boxMetrics = await dialog.evaluate((dlg) => {
      const valueBox = dlg.querySelector<HTMLElement>(
        '[class*="cellDialogValue"]',
      )!;
      const style = getComputedStyle(valueBox);
      return {
        fontWeight: style.fontWeight,
        height: Math.round(valueBox.getBoundingClientRect().height),
      };
    });
    expect(boxMetrics.fontWeight).toBe('400');
    expect(boxMetrics.height).toBeGreaterThan(260);
    expect(boxMetrics.height).toBeLessThanOrEqual(484);
  });

  test('opens cell details on portrait inline touch double-tap without rotated fullscreen @smoke', async ({
    browser,
  }, testInfo) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      baseURL: String(testInfo.project.use.baseURL),
    });
    const page = await context.newPage();
    try {
      await openTableSession(
        page,
        testInfo,
        BENCHMARK_MARKDOWN,
        'Benchmark & Readability Report',
      );

      const cell = page
        .locator(
          '[data-selection-copy-table] td[data-row-index="0"][data-column-index="1"]',
        )
        .first();
      await expect(cell).toBeVisible();
      await cell.tap({ trial: true });
      const cellBox = (await cell.boundingBox())!;
      const x = cellBox.x + cellBox.width / 2;
      const y = cellBox.y + cellBox.height / 2;

      // Dispatch two real DOM touch tap sequences synchronously in-page so
      // the gap cannot be stretched by runner load or by the first tap's
      // React render; the assertions below stay unconditional.
      const touchEnds = await page.evaluate(
        ({ px, py }) => {
          const ends: Array<{ t: number; prevented: boolean }> = [];
          const target = document.elementFromPoint(px, py)!;
          const fire = (
            type: string,
            points: Array<{ x: number; y: number }>,
          ) => {
            const touches = points.map(
              (p, i) =>
                new Touch({
                  identifier: i,
                  target,
                  clientX: p.x,
                  clientY: p.y,
                }),
            );
            const event = new TouchEvent(type, {
              bubbles: true,
              cancelable: true,
              touches,
              targetTouches: touches,
              changedTouches: touches,
            });
            target.dispatchEvent(event);
            return event;
          };
          const tap = () => {
            fire('touchstart', [{ x: px, y: py }]);
            const end = fire('touchend', []);
            ends.push({
              t: performance.now(),
              prevented: end.defaultPrevented,
            });
          };
          tap();
          tap();
          return ends;
        },
        { px: x, py: y },
      );

      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText('Current field value · Latency');
      await expect(dialog).toContainText('1.2 s');

      expect(touchEnds).toHaveLength(2);
      expect(touchEnds[1]!.t - touchEnds[0]!.t).toBeLessThanOrEqual(350);
      expect(touchEnds[0]!.prevented).toBe(false);
      expect(touchEnds[1]!.prevented).toBe(true);

      const box = (await dialog.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(844);
    } finally {
      await context.close();
    }
  });

  test('activates overflow tooltip and expand for a short cell once the column is narrowed, and cancels double-tap on real scroll', async ({
    browser,
  }, testInfo) => {
    const shortNote = 'W'.repeat(59);
    const narrowMarkdown = [
      '## Resize Narrow',
      '',
      '| Key | Note |',
      '| --- | --- |',
      `| a | ${shortNote} |`,
      '| b | second row note |',
    ].join('\n');
    const wideMarkdown = [
      '## Wide Bench',
      '',
      '| Case | Latency | Payload | Speedup | Memory | Threads | Region | Note |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
      '| cold | 1.2 s | 1.5 MB | 1.5x | 210 MB | 8 | cn-hz | long note text here |',
      '| warm | 900 ms | 120 KB | 2.5x | 90 MB | 4 | cn-sh | another note |',
    ].join('\n');

    // Arm 1: a <=60-char cell gains tooltip + expand only after real narrowing.
    const desktop = await browser.newContext({
      baseURL: String(testInfo.project.use.baseURL),
      viewport: { width: 1280, height: 800 },
    });
    const desktopPage = await desktop.newPage();
    try {
      await openTableSession(
        desktopPage,
        testInfo,
        narrowMarkdown,
        'Resize Narrow',
      );
      const cellText = desktopPage
        .locator('td[data-row-index="0"][data-column-index="1"]')
        .getByText(shortNote, { exact: true });
      const collapse = desktopPage.getByRole('button', {
        name: 'Collapse text',
      });
      await expect(collapse).toHaveCount(0);
      const before = await cellText.evaluate((el) => ({
        sh: el.scrollHeight,
        ch: el.clientHeight,
      }));
      expect(before.sh).toBeLessThanOrEqual(before.ch);
      const handle = desktopPage
        .getByRole('separator', { name: /Note/ })
        .first();
      await handle.focus();
      for (let i = 0; i < 32; i++)
        await desktopPage.keyboard.press('ArrowLeft');
      await expect(collapse).toBeVisible();
      await collapse.focus();
      await collapse.press('Enter');
      await expect(
        desktopPage.getByRole('button', { name: 'Expand text' }),
      ).toBeFocused();
      const after = await cellText.evaluate((el) => ({
        sh: el.scrollHeight,
        ch: el.clientHeight,
      }));
      expect(after.sh).toBeGreaterThan(after.ch);
      await cellText.hover();
      await expect(
        desktopPage.locator('[data-overflow-tooltip-content]').first(),
      ).toHaveText(shortNote);
      await expect(
        desktopPage.getByRole('button', { name: 'Expand text' }),
      ).toBeVisible();
    } finally {
      await desktop.close();
    }

    // Arm 2: real trusted horizontal scroll between taps on the same cell
    // cancels the double-tap; a double-tap without scroll opens the dialog.
    const touch = await browser.newContext({
      baseURL: String(testInfo.project.use.baseURL),
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const touchPage = await touch.newPage();
    try {
      await openTableSession(touchPage, testInfo, wideMarkdown, 'Wide Bench');
      const cell = touchPage
        .locator('td[data-row-index="0"][data-column-index="1"]')
        .first();
      await cell.tap({ trial: true });
      const fireTap = (px: number, py: number, taps: number) =>
        touchPage.evaluate(
          ({ x, y, count }) => {
            const target = document.elementFromPoint(x, y)!;
            const fire = (
              type: string,
              points: Array<{ x: number; y: number }>,
            ) => {
              const touches = points.map(
                (p, i) =>
                  new Touch({
                    identifier: i,
                    target,
                    clientX: p.x,
                    clientY: p.y,
                  }),
              );
              target.dispatchEvent(
                new TouchEvent(type, {
                  bubbles: true,
                  cancelable: true,
                  touches,
                  targetTouches: touches,
                  changedTouches: touches,
                }),
              );
            };
            for (let i = 0; i < count; i++) {
              fire('touchstart', [{ x, y }]);
              fire('touchend', []);
            }
          },
          { x: px, y: py, count: taps },
        );
      const box = (await cell.boundingBox())!;
      await fireTap(box.x + 5, box.y + 5, 1);
      await touchPage
        .locator('[data-selection-copy-table] table')
        .first()
        .evaluate((el) => {
          el.parentElement!.scrollLeft += 60;
        });
      // Scroll events dispatch at a frame boundary; let the scroller's
      // onScroll cancel land before the second tap.
      await touchPage.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      const moved = (await cell.boundingBox())!;
      await fireTap(moved.x + 5, moved.y + 5, 1);
      await expect(touchPage.getByRole('dialog')).toHaveCount(0);

      const control = touchPage
        .locator('td[data-row-index="0"][data-column-index="1"]')
        .first();
      await control.tap({ trial: true });
      const controlBox = (await control.boundingBox())!;
      await fireTap(controlBox.x + 5, controlBox.y + 5, 2);
      await expect(touchPage.getByRole('dialog')).toBeVisible();
    } finally {
      await touch.close();
    }
  });

  test('offers no text toggle for long single-line text that fits its column', async ({
    page,
  }, testInfo) => {
    const longSingleLine = 'A'.repeat(70);
    const markdown = [
      '## Fits Column',
      '',
      '| Note |',
      '| --- |',
      `| ${longSingleLine} |`,
    ].join('\n');
    await page.setViewportSize({ width: 1280, height: 900 });
    await openTableSession(page, testInfo, markdown, 'Fits Column');
    const shell = page.locator('[data-selection-copy-table]').first();
    await expect(shell).toBeVisible();
    const metrics = await shell
      .locator('td[data-row-index="0"][data-column-index="0"]')
      .getByText(longSingleLine, { exact: true })
      .evaluate((el) => ({
        sh: el.scrollHeight,
        ch: el.clientHeight,
      }));
    expect(metrics.sh).toBeLessThanOrEqual(metrics.ch);
    await expect(
      page.getByRole('button', { name: /^(Expand|Collapse) text$/ }),
    ).toHaveCount(0);
  });
});
