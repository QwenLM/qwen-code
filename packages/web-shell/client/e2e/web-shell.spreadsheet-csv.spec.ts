import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from './utils/test';
import ExcelJS from 'exceljs';
import { readFile } from 'node:fs/promises';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  toolCallEvent,
  turnCompleteEvent,
} from './utils/mockDaemon';

test.use({ serviceWorkers: 'block' });

const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const XLSX_PATH = 'reports/q4-metrics.xlsx';
const CSV_PATH = 'reports/sales-q4.csv';
const TSV_PATH = 'reports/region-summary.tsv';

async function buildMetricsWorkbook(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Q4 Metrics');
  ws.columns = [
    { width: 8 },
    { width: 10 },
    { width: 26 },
    { width: 15 },
    { width: 12 },
    {},
  ];
  ws.addRow([
    'ID',
    'Code',
    'Project Name',
    'Budget',
    'Growth',
    'Quarterly Summary & Action Items',
  ]);
  ws.addRow([
    1,
    'PX-01',
    'Core Engine Migration',
    85000,
    0.185,
    'Completed phase 1 rollout across APAC and EU clusters; zero P0 incidents.',
  ]);
  ws.addRow([
    2,
    'PX-02',
    'Mobile Shell Redesign',
    62500,
    0.24,
    'Shipped adaptive tables and touch-friendly sheets; follow up on Safari RTL.',
  ]);
  ws.addRow([
    3,
    'PX-03',
    'Observability Pipeline',
    48000,
    0.112,
    'Reduced p99 ingestion latency by 42% after switching to batched writes.',
  ]);
  ws.addRow([
    '',
    'TOTAL',
    'All Active Initiatives',
    { formula: 'SUM(D2:D4)', result: 195500 },
    { formula: 'AVERAGE(E2:E4)', result: 0.179 },
    'Formula cells display full expression and value in the inspector bar on click/tap.',
  ]);

  for (let c = 1; c <= 6; c++) {
    const cell = ws.getCell(1, c);
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF1E3A5F' },
    };
  }
  for (let r = 2; r <= 5; r++) {
    ws.getCell(`D${r}`).numFmt = '"$"#,##0';
    ws.getCell(`E${r}`).numFmt = '0.0%';
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const SAMPLE_CSV = [
  'ID,Region,Owner,Revenue,Status,Notes',
  '101,APAC,"Chen, Wei",128400,Shipped,"Launched on schedule, zero rollbacks"',
  '102,EMEA,"Müller, Anna",94250,In Review,"Waiting on legal sign-off\nTarget date: Dec 20"',
  '103,NA,"Patel, Raj",215800,Shipped,"Exceeded Q4 quota by 18% (enterprise tier)"',
  '104,LATAM,"Silva, Lucas",51900,At Risk,"Needs ""priority"" escalation for payment gateway"',
].join('\n');

const SAMPLE_TSV = [
  'Region\tAccounts\tARR',
  'APAC\t42\t$540,000',
  'EMEA\t31\t$380,000',
  'NA\t58\t$820,000',
].join('\n');

function makeArtifacts(): DaemonSessionArtifact[] {
  return [
    {
      id: 'xlsx-metrics',
      title: 'q4-metrics.xlsx',
      kind: 'document',
      storage: 'workspace',
      source: 'tool',
      status: 'available',
      workspacePath: XLSX_PATH,
      mimeType: XLSX_MIME,
      retention: 'ephemeral',
      clientRetained: false,
      toolCallId: 'tool-xlsx',
      toolName: 'Artifact',
      createdAt: '2026-12-14T00:00:00Z',
      updatedAt: '2026-12-14T00:00:00Z',
    },
    {
      id: 'csv-sales',
      title: 'sales-q4.csv',
      kind: 'document',
      storage: 'workspace',
      source: 'tool',
      status: 'available',
      workspacePath: CSV_PATH,
      mimeType: 'text/csv',
      retention: 'ephemeral',
      clientRetained: false,
      toolCallId: 'tool-csv',
      toolName: 'Artifact',
      createdAt: '2026-12-14T00:00:00Z',
      updatedAt: '2026-12-14T00:00:00Z',
    },
    {
      id: 'tsv-summary',
      title: 'region-summary.tsv',
      kind: 'file',
      storage: 'workspace',
      source: 'tool',
      status: 'available',
      workspacePath: TSV_PATH,
      mimeType: 'text/tab-separated-values',
      retention: 'ephemeral',
      clientRetained: false,
      toolCallId: 'tool-tsv',
      toolName: 'Artifact',
      createdAt: '2026-12-14T00:00:00Z',
      updatedAt: '2026-12-14T00:00:00Z',
    },
  ];
}

async function openSession(
  page: Page,
  info: TestInfo,
  theme: 'dark' | 'light',
  files: Record<string, Buffer>,
) {
  const scenario = createWebShellDaemonScenario({
    events: [
      toolCallEvent(
        'tool-xlsx',
        'Artifact',
        { file_path: XLSX_PATH },
        { id: 1 },
      ),
      toolCallEvent('tool-csv', 'Artifact', { file_path: CSV_PATH }, { id: 2 }),
      toolCallEvent('tool-tsv', 'Artifact', { file_path: TSV_PATH }, { id: 3 }),
      assistantTextEvent('All tabular artifacts are ready.', { id: 4 }),
      turnCompleteEvent('done', { id: 5 }),
    ],
    artifacts: makeArtifacts(),
  });
  scenario.capabilities.features.push('session_artifacts');

  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  const textReads: string[] = [];

  await page.route('**/workspace/models', (route) =>
    route.fulfill({ json: { models: [] } }),
  );
  await page.route('**/stat?*', (route) => {
    const path = new URL(route.request().url()).searchParams.get('path') ?? '';
    const buf = files[path];
    if (!buf)
      return route.fulfill({ status: 404, json: { error: 'Not found' } });
    return route.fulfill({
      json: { type: 'file', sizeBytes: buf.length, modifiedMs: 1 },
    });
  });
  await page.route('**/file/bytes?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    const path = params.get('path') ?? '';
    const buf = files[path];
    if (!buf)
      return route.fulfill({ status: 404, json: { error: 'Not found' } });
    const offset = Number(params.get('offset') ?? 0);
    const chunk = buf.subarray(
      offset,
      offset + Number(params.get('maxBytes') ?? buf.length),
    );
    return route.fulfill({
      json: {
        path,
        offset,
        sizeBytes: buf.length,
        returnedBytes: chunk.length,
        contentBase64: chunk.toString('base64'),
      },
    });
  });
  await page.route('**/file?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    const path = params.get('path') ?? '';
    textReads.push(path);
    const buf = files[path];
    if (!buf)
      return route.fulfill({ status: 404, json: { error: 'Not found' } });
    return route.fulfill({
      json: {
        path,
        content: buf.toString('utf8'),
        encoding: 'utf-8',
        sizeBytes: buf.length,
        truncated: false,
      },
    });
  });

  await page.addInitScript(() => {
    const copied: string[] = [];
    (window as unknown as { __copiedTexts?: string[] }).__copiedTexts = copied;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
    });
  });

  await page.goto(`/session/${scenario.sessionId}?theme=${theme}&lang=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(
    page.locator('[data-web-shell-composer-editor] .cm-content'),
  ).toBeVisible();

  return { textReads };
}

test('adapts Excel theme colors, column widths and interactive formula bar in dark mode', async ({
  page,
}, info) => {
  const files: Record<string, Buffer> = {
    [XLSX_PATH]: await buildMetricsWorkbook(),
    [CSV_PATH]: Buffer.from(SAMPLE_CSV, 'utf8'),
    [TSV_PATH]: Buffer.from(SAMPLE_TSV, 'utf8'),
  };

  await page.setViewportSize({ width: 1440, height: 900 });
  await openSession(page, info, 'dark', files);
  await page
    .locator('[data-web-shell-message-list] [title="q4-metrics.xlsx"] > button')
    .click();

  const preview = page.locator('[data-web-shell-excel-preview]');
  const table = preview.getByRole('table', { name: 'Q4 Metrics', exact: true });
  await expect(table).toBeVisible();

  // Explicit navy header stays navy with white text.
  const headerCell = table.getByRole('cell', { name: 'ID', exact: true });
  await expect(headerCell).toHaveCSS('background-color', 'rgb(30, 58, 95)');
  await expect(headerCell).toHaveCSS('color', 'rgb(255, 255, 255)');

  // Unstyled data cell follows dark semantic theme instead of pure white.
  const dataCell = table.getByRole('cell', {
    name: 'Core Engine Migration',
    exact: true,
  });
  const dataBg = await dataCell.evaluate(
    (el) => getComputedStyle(el).backgroundColor,
  );
  expect(dataBg).not.toBe('rgb(255, 255, 255)');

  // Narrow explicit Excel column (ID) is narrower than adaptive long text column (Summary).
  const idWidth = await table
    .locator('thead th[aria-label="A"]')
    .evaluate((el) => el.getBoundingClientRect().width);
  const summaryWidth = await table
    .locator('thead th[aria-label="F"]')
    .evaluate((el) => el.getBoundingClientRect().width);
  expect(idWidth).toBeLessThan(100);
  expect(summaryWidth).toBeGreaterThan(220);

  // Clicking formula cell reveals address, formula, value, copy actions and detail dialog.
  const formulaCell = table.getByRole('cell', {
    name: '$195,500',
    exact: true,
  });
  await formulaCell.click();
  await expect(formulaCell).toHaveAttribute('data-selected', 'true');

  const inspector = preview.locator('[data-web-shell-spreadsheet-inspector]');
  await expect(inspector.locator('[data-web-shell-cell-address]')).toHaveText(
    'D5',
  );
  await expect(inspector.locator('[data-web-shell-cell-formula]')).toHaveText(
    '=SUM(D2:D4)',
  );
  await expect(inspector.locator('[data-web-shell-cell-value]')).toHaveText(
    '$195,500',
  );

  await inspector
    .getByRole('button', { name: 'Copy value', exact: true })
    .click();
  await inspector
    .getByRole('button', { name: 'Copy formula', exact: true })
    .click();
  const copied = await page.evaluate(
    () =>
      (window as unknown as { __copiedTexts?: string[] }).__copiedTexts ?? [],
  );
  expect(copied).toEqual(['$195,500', '=SUM(D2:D4)']);

  await inspector
    .getByRole('button', { name: 'Expand cell', exact: true })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Cell D5');
  await expect(dialog).toContainText('=SUM(D2:D4)');
  await expect(dialog).toContainText('$195,500');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('adapts Excel preview surface cleanly in light mode', async ({
  page,
}, info) => {
  const files: Record<string, Buffer> = {
    [XLSX_PATH]: await buildMetricsWorkbook(),
    [CSV_PATH]: Buffer.from(SAMPLE_CSV, 'utf8'),
    [TSV_PATH]: Buffer.from(SAMPLE_TSV, 'utf8'),
  };

  await page.setViewportSize({ width: 1440, height: 900 });
  await openSession(page, info, 'light', files);
  await page
    .locator('[data-web-shell-message-list] [title="q4-metrics.xlsx"] > button')
    .click();

  const preview = page.locator('[data-web-shell-excel-preview]');
  const table = preview.getByRole('table', { name: 'Q4 Metrics', exact: true });
  await expect(table).toBeVisible();
  const dataCell = table.getByRole('cell', {
    name: 'Core Engine Migration',
    exact: true,
  });
  const themeColors = await dataCell.evaluate((element) => {
    const sample = document.createElement('span');
    sample.style.color = 'var(--foreground)';
    sample.style.backgroundColor = 'var(--card)';
    element.append(sample);
    const computed = getComputedStyle(sample);
    const colors = {
      color: computed.color,
      backgroundColor: computed.backgroundColor,
    };
    sample.remove();
    return colors;
  });
  await expect(dataCell).toHaveCSS('color', themeColors.color);
  await expect(dataCell).toHaveCSS(
    'background-color',
    themeColors.backgroundColor,
  );
  await table.getByRole('cell', { name: '$195,500', exact: true }).click();
  await expect(
    preview.locator('[data-web-shell-spreadsheet-inspector]'),
  ).toContainText('=SUM(D2:D4)');
});

test('previews CSV and TSV artifacts as sortable searchable tables with Source toggle and Download preserved', async ({
  page,
}, info) => {
  const files: Record<string, Buffer> = {
    [XLSX_PATH]: await buildMetricsWorkbook(),
    [CSV_PATH]: Buffer.from(SAMPLE_CSV, 'utf8'),
    [TSV_PATH]: Buffer.from(SAMPLE_TSV, 'utf8'),
  };

  await page.setViewportSize({ width: 1440, height: 900 });
  const mock = await openSession(page, info, 'dark', files);
  await page
    .locator('[data-web-shell-message-list] [title="sales-q4.csv"] > button')
    .click();

  const rightPanel = page.getByRole('complementary', { name: 'Right panel' });
  const preview = rightPanel.locator('[data-web-shell-delimited-preview]');
  await expect(preview).toBeVisible();
  await expect(preview.locator('[data-web-shell-delimited-format]')).toHaveText(
    'CSV',
  );
  await expect(preview).toContainText('4 rows');

  // Verify RFC 4180 unescaped quotes, commas and multiline cells render properly.
  const table = preview.getByRole('table', { name: 'sales-q4.csv' });
  await expect(table).toContainText('Chen, Wei');
  await expect(table).toContainText('Needs "priority" escalation');
  await expect(table).toContainText('Waiting on legal sign-off');

  // Sort Revenue ascending then descending.
  const sortRevenue = preview.getByRole('button', { name: 'Sort by Revenue' });
  await sortRevenue.click();
  await expect(table.locator('tbody tr[data-index]').first()).toContainText(
    'Silva, Lucas',
  );
  await sortRevenue.click();
  await expect(table.locator('tbody tr[data-index]').first()).toContainText(
    'Patel, Raj',
  );

  // Filter rows and copy filtered TSV.
  const searchInput = preview.getByPlaceholder('Filter rows…');
  await searchInput.fill('EMEA');
  await expect(preview).toContainText('1 / 4 rows');
  await expect(table.locator('tbody tr[data-index]')).toHaveCount(1);
  await preview
    .getByRole('button', { name: 'Copy table', exact: true })
    .click();
  const copiedTsv = await page.evaluate(() =>
    (
      (window as unknown as { __copiedTexts?: string[] }).__copiedTexts ?? []
    ).at(-1),
  );
  expect(copiedTsv).toContain('Müller, Anna');
  expect(copiedTsv).not.toContain('Patel, Raj');

  await preview.getByRole('button', { name: 'Clear filter' }).click();
  await expect(table.locator('tbody tr[data-index]')).toHaveCount(4);

  // Inspect a quoted multiline cell.
  await table.getByRole('cell', { name: /Waiting on legal sign-off/ }).click();
  const inspector = preview.locator('[data-web-shell-spreadsheet-inspector]');
  await expect(inspector.locator('[data-web-shell-cell-address]')).toHaveText(
    'F3',
  );
  await expect(inspector).toContainText('Notes');

  // Toggle Table -> Source -> Table without re-reading the file.
  const readsBeforeToggle = mock.textReads.length;
  await preview.getByRole('button', { name: 'Source', exact: true }).click();
  await expect(rightPanel.locator('.cm-editor')).toBeVisible();
  await expect(preview.locator('table')).toHaveCount(0);
  await preview.getByRole('button', { name: 'Table', exact: true }).click();
  await expect(table).toBeVisible();
  expect(mock.textReads).toHaveLength(readsBeforeToggle);

  // Download bar stays available and downloads original CSV bytes.
  const downloadPromise = page.waitForEvent('download');
  await rightPanel
    .getByRole('button', { name: 'Download sales-q4.csv', exact: true })
    .click();
  const download = await downloadPromise;
  expect(await readFile((await download.path())!, 'utf8')).toBe(SAMPLE_CSV);

  // Open TSV artifact and verify auto-detected TSV delimiter.
  await page
    .locator(
      '[data-web-shell-message-list] [title="region-summary.tsv"] > button',
    )
    .click();
  await expect(preview.locator('[data-web-shell-delimited-format]')).toHaveText(
    'TSV',
  );
  await expect(preview).toContainText('$820,000');
});

test('keeps Excel formula bar usable without horizontal overflow on mobile 390px viewport', async ({
  page,
}, info) => {
  const files: Record<string, Buffer> = {
    [XLSX_PATH]: await buildMetricsWorkbook(),
    [CSV_PATH]: Buffer.from(SAMPLE_CSV, 'utf8'),
    [TSV_PATH]: Buffer.from(SAMPLE_TSV, 'utf8'),
  };

  await page.setViewportSize({ width: 390, height: 844 });
  await openSession(page, info, 'dark', files);
  await page
    .locator('[data-web-shell-message-list] [title="q4-metrics.xlsx"] > button')
    .click();

  const excelTable = page.locator('[data-web-shell-excel-preview] table');
  await expect(excelTable).toBeVisible();
  await excelTable.getByRole('cell', { name: '$195,500', exact: true }).click();
  const excelInspector = page.locator('[data-web-shell-spreadsheet-inspector]');
  await expect(excelInspector).toBeVisible();
  await expect(excelInspector).toContainText('=SUM(D2:D4)');

  const excelOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(excelOverflow).toBeLessThanOrEqual(1);
});

test('keeps CSV table preview usable without horizontal overflow on mobile 390px viewport', async ({
  page,
}, info) => {
  const files: Record<string, Buffer> = {
    [XLSX_PATH]: await buildMetricsWorkbook(),
    [CSV_PATH]: Buffer.from(SAMPLE_CSV, 'utf8'),
    [TSV_PATH]: Buffer.from(SAMPLE_TSV, 'utf8'),
  };

  await page.setViewportSize({ width: 390, height: 844 });
  await openSession(page, info, 'dark', files);
  await page
    .locator('[data-web-shell-message-list] [title="sales-q4.csv"] > button')
    .click();
  const csvPreview = page.locator('[data-web-shell-delimited-preview]');
  await expect(csvPreview.locator('table')).toBeVisible();
  await csvPreview.locator('table').getByRole('cell', { name: 'APAC' }).click();
  await expect(
    csvPreview.locator('[data-web-shell-spreadsheet-inspector]'),
  ).toContainText('B2');
  const csvOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(csvOverflow).toBeLessThanOrEqual(1);
});

test('keeps CSV keyboard focus clear of the sticky header and row numbers', async ({
  page,
}, info) => {
  const columns = Array.from({ length: 18 }, (_, index) =>
    String.fromCharCode(65 + index),
  );
  const csv = [
    columns.map((column) => `${column}1`).join(','),
    ...Array.from({ length: 300 }, (_, index) =>
      columns.map((column) => `${column}${index + 2}`).join(','),
    ),
  ].join('\n');
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSession(page, info, 'light', {
    [CSV_PATH]: Buffer.from(csv, 'utf8'),
  });
  await page
    .locator('[data-web-shell-message-list] [title="sales-q4.csv"] > button')
    .click();
  const preview = page.locator('[data-web-shell-delimited-preview]');
  const table = preview.getByRole('table', { name: 'sales-q4.csv' });
  const scroller = preview.locator('[data-web-shell-delimited-scroll]');
  await expect(table).toBeVisible();
  const cell = (row: number, col: number) =>
    table.locator(`tbody tr[data-index="${row}"] td[data-col="${col}"]`);
  const expectVisibleInsideGrid = async (target: Locator) => {
    const geometry = await target.evaluate((element) => {
      const scroll = element.closest<HTMLElement>(
        '[data-web-shell-delimited-scroll]',
      )!;
      const header = scroll.querySelector<HTMLElement>('thead')!;
      const rect = element.getBoundingClientRect();
      const view = scroll.getBoundingClientRect();
      const gutter =
        element.parentElement?.querySelector('th')?.getBoundingClientRect()
          .width ?? 0;
      return {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        visibleTop: header.getBoundingClientRect().bottom,
        visibleBottom: view.top + scroll.clientTop + scroll.clientHeight,
        visibleLeft: view.left + scroll.clientLeft + gutter,
        visibleRight: view.left + scroll.clientLeft + scroll.clientWidth,
      };
    });
    expect(geometry.top).toBeGreaterThanOrEqual(geometry.visibleTop - 1);
    expect(geometry.bottom).toBeLessThanOrEqual(geometry.visibleBottom + 1);
    expect(geometry.left).toBeGreaterThanOrEqual(geometry.visibleLeft - 1);
    expect(geometry.right).toBeLessThanOrEqual(geometry.visibleRight + 1);
  };

  await cell(0, 1).click();
  await expect(cell(0, 1)).toBeFocused();
  for (let i = 0; i < 40; i++) await page.keyboard.press('ArrowDown');
  await expect(cell(40, 1)).toBeFocused();
  await expect(cell(40, 1)).toHaveText('B42');
  for (let i = 0; i < 17; i++) await page.keyboard.press('ArrowUp');
  await expect(cell(23, 1)).toBeFocused();
  await expect(cell(23, 1)).toHaveAttribute('data-selected', 'true');
  await expect(cell(23, 1)).toHaveText('B25');
  await expect(
    preview.locator('[data-web-shell-spreadsheet-inspector]'),
  ).toContainText('B25');
  await expectVisibleInsideGrid(cell(23, 1));

  await scroller.evaluate((element) => {
    const current = element.querySelector<HTMLElement>(
      'tbody tr[data-index="23"] td[data-col="1"]',
    )!;
    const header = element.querySelector<HTMLElement>('thead')!;
    const currentRect = current.getBoundingClientRect();
    element.scrollTop +=
      currentRect.top -
      header.getBoundingClientRect().bottom +
      currentRect.height +
      5;
  });
  await page.keyboard.press('ArrowRight');
  await expect(cell(23, 2)).toBeFocused();
  await expect(cell(23, 2)).toHaveText('C25');
  await expect(
    preview.locator('[data-web-shell-spreadsheet-inspector]'),
  ).toContainText('C25');
  await expectVisibleInsideGrid(cell(23, 2));

  await scroller.evaluate((element) => {
    element.scrollTop = 0;
    element.scrollLeft = 0;
  });
  await expect(cell(0, 1)).toBeVisible();
  await cell(0, 1).click();
  await expect(cell(0, 1)).toBeFocused();
  for (let i = 0; i < 14; i++) await page.keyboard.press('ArrowRight');
  await expect(cell(0, 15)).toBeFocused();
  await expect(cell(0, 15)).toHaveText('P2');
  await expectVisibleInsideGrid(cell(0, 15));
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowLeft');
  await expect(cell(0, 11)).toBeFocused();
  await expect(cell(0, 11)).toHaveAttribute('data-selected', 'true');
  await expect(cell(0, 11)).toHaveText('L2');
  await expect(
    preview.locator('[data-web-shell-spreadsheet-inspector]'),
  ).toContainText('L2');
  await expectVisibleInsideGrid(cell(0, 11));
  expect(
    await scroller.evaluate((element) => element.scrollLeft),
  ).toBeGreaterThan(0);
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowLeft');
  await expect(cell(0, 7)).toBeFocused();
  await expect(cell(0, 7)).toHaveText('H2');
  await expectVisibleInsideGrid(cell(0, 7));
});
