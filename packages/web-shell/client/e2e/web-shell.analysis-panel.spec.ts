import { expect, test, type Page } from './utils/test';
import {
  applyTextFilter,
  openDaemonTable,
} from './web-shell.table-controls.fixtures';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  sessionUpdateEvent,
  toolCallEvent,
  turnCompleteEvent,
} from './utils/mockDaemon';

async function openFile(
  page: Page,
  baseURL: string,
  mobile: boolean,
  rowCount = 50,
  markdown?: string,
) {
  const name = markdown ? 'metrics.md' : mobile ? 'metrics.tsv' : 'metrics.csv';
  const path = `reports/${name}`;
  const content =
    markdown ??
    [
      'Team,Value,Other',
      'North,11,17',
      'East,2,3',
      'East,91,4',
      ...Array.from({ length: rowCount }, (_, i) => `East,${i + 3},9`),
    ]
      .join('\n')
      .replaceAll(',', mobile ? '\t' : ',');
  const scenario = createWebShellDaemonScenario({
    events: [
      toolCallEvent('table', 'Artifact', { file_path: path }, { id: 1 }),
      assistantTextEvent('Report ready.', { id: 2 }),
      turnCompleteEvent('done', { id: 3 }),
    ],
    artifacts: [
      {
        id: 'metrics',
        title: name,
        kind: 'document',
        storage: 'workspace',
        source: 'tool',
        status: 'available',
        workspacePath: path,
        mimeType: markdown
          ? 'text/markdown'
          : mobile
            ? 'text/tab-separated-values'
            : 'text/csv',
        retention: 'ephemeral',
        clientRetained: false,
        toolCallId: 'table',
        toolName: 'Artifact',
        createdAt: '2026-12-14T00:00:00Z',
        updatedAt: '2026-12-14T00:00:00Z',
      },
    ],
  });
  scenario.capabilities.features.push('session_artifacts');
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.route('**/stat?*', (route) =>
    route.fulfill({
      json: { type: 'file', sizeBytes: content.length, modifiedMs: 1 },
    }),
  );
  await page.route('**/file?*', (route) =>
    route.fulfill({
      json: {
        path,
        content,
        encoding: 'utf-8',
        sizeBytes: content.length,
        truncated: false,
      },
    }),
  );
  await page.goto(
    `/session/${scenario.sessionId}?theme=${mobile ? 'dark' : 'light'}&lang=en`,
  );
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await page
    .locator(`[data-web-shell-message-list] [title="${name}"] > button`)
    .click();
  if (markdown) return { daemon };
  const preview = page.locator('[data-web-shell-delimited-preview]');
  await preview.locator('input').first().fill('East');
  await preview.getByRole('button', { name: /Sort by Value/ }).click();
  await preview.getByRole('button', { name: /Sort by Value/ }).click();
  return { daemon };
}

test('Markdown file preview retains Chart without a dead statistics action', async ({
  page,
  baseURL,
}) => {
  await openFile(
    page,
    baseURL!,
    false,
    0,
    '| City | Units |\n|---|---|\n| East | 2 |\n| West | 5 |',
  );
  const grid = page.locator('[tabindex="0"][aria-description]');
  await grid.press('Enter');
  await grid.press('Shift+ArrowDown');
  await grid.press('Shift+ArrowRight');
  await expect(
    page.locator('[data-web-shell-table-chart-trigger]'),
  ).toBeVisible();
  await expect(
    page.locator(
      '[data-web-shell-profile-trigger], [data-web-shell-analysis-menu]',
    ),
  ).toHaveCount(0);
  await page.locator('[data-web-shell-table-chart-trigger]').click();
  await expect(
    page.locator('[data-web-shell-table-chart-dialog]'),
  ).toBeVisible();
  await expect(page.locator('[data-web-shell-analysis-open]')).toHaveCount(0);
});

test('@smoke loops through source details in a narrow Shadow DOM drawer', async ({
  page,
  baseURL,
}) => {
  test.skip(
    process.env['TABLE_FULLSCREEN_BUILT'] === '1',
    'Shadow fixture requires the dev host',
  );
  await page.setViewportSize({ width: 390, height: 844 });
  const scenario = createWebShellDaemonScenario({
    events: [
      assistantTextEvent(
        '| City | Units |\n|---|---|\n| East | 2 |\n| West | 5 |',
        { id: 1 },
      ),
      turnCompleteEvent('done', { id: 2 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL: baseURL! });
  await page.goto(
    `/e2e/table-fullscreen-shadow.html?sessionId=${scenario.sessionId}`,
  );
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await page.locator('[tabindex="0"][aria-description]').focus();
  for (const key of ['Enter', 'Shift+ArrowDown', 'Shift+ArrowRight'])
    await page.keyboard.press(key);
  const trigger = page.locator('[data-web-shell-table-chart-trigger]');
  await trigger.press('Enter');
  await expect(
    page.getByRole('menuitem', { name: 'Statistics' }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(
    page.locator(
      '[data-web-shell-analysis-panel], [data-web-shell-table-chart-dialog]',
    ),
  ).toHaveCount(0);
  await trigger.press('Enter');
  await page
    .getByRole('menuitem', { name: 'Chart', exact: true })
    .press('Enter');
  await page.locator('[data-web-shell-chart-point="0"]').click();
  const point = page.locator('[data-web-shell-chart-point="0"]');
  await point.focus();
  for (const width of [800, 768, 767, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.locator('[data-web-shell-analysis-menu]')).toHaveCount(
      width <= 767 ? 1 : 0,
    );
    await expect(trigger).toHaveCount(1);
    await expect(point).toBeFocused();
    await expect(
      page.locator('[data-web-shell-chart-point="0"]'),
    ).toHaveAttribute('aria-pressed', 'true');
  }
  await page.locator('[data-web-shell-analysis-open]').click();
  const panel = page.locator('[data-web-shell-analysis-panel="drawer"]');
  expect(
    await panel.evaluate((node) => node.getRootNode() instanceof ShadowRoot),
  ).toBe(true);
  await expect(panel.locator('[data-web-shell-analysis-close]')).toBeFocused();
  await page.keyboard.press('Tab');
  const toggle = panel.locator('[data-web-shell-column-profile-toggle]');
  await expect(toggle).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  const profile = panel.locator('[data-web-shell-column-profile]');
  await expect(profile.locator('select')).toBeFocused();
  await page.keyboard.press('b');
  await expect(profile.locator('select')).toHaveValue('1');
  await expect(profile.locator('dd').last()).toHaveText('3.5');
  await page.keyboard.press('Shift+Tab');
  await expect(toggle).toBeFocused();
  await panel.locator('[data-web-shell-chart-point-add]').focus();
  await page.keyboard.press('Tab');
  await expect(panel.locator('summary')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(panel.locator('details')).toHaveAttribute('open', '');
  const report = panel.getByRole('button', { name: 'Analysis report' });
  await page.keyboard.press('Tab');
  await expect(report).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(panel.locator('[data-web-shell-analysis-close]')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(report).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(panel.locator('summary')).toBeFocused();
  await report.click();
  const note = panel.getByLabel('Conclusion');
  await note.fill('Keep this draft');
  await note.press('Escape');
  await expect(note).toHaveValue('Keep this draft');
  await report.focus();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
});

for (const mobile of [false, true]) {
  test.describe(mobile ? 'touch' : 'desktop', () => {
    test.use({
      serviceWorkers: 'block',
      viewport: mobile
        ? { width: 390, height: 844 }
        : { width: 1440, height: 900 },
      hasTouch: mobile,
      isMobile: mobile,
    });
    test('opens only statistics for the selected text column', async ({
      page,
      baseURL,
    }) => {
      await openDaemonTable(page, baseURL!, {
        theme: mobile ? 'dark' : 'light',
      });
      const grid = page.locator('[tabindex="0"][aria-description]');
      await grid.press('Enter');
      await grid.press('ArrowRight');
      await grid.press('Shift+ArrowDown');
      const stats = page.locator('[data-web-shell-profile-trigger]');
      await expect(
        page.locator(
          '[data-web-shell-table-chart-trigger], [data-web-shell-analysis-menu]',
        ),
      ).toHaveCount(0);
      if (mobile) await stats.tap();
      else await stats.press('Enter');
      const panel = page.locator('[data-web-shell-analysis-panel]');
      await expect(panel).toContainText('Selection 2 × 1');
      await expect(
        panel
          .getByRole('combobox', { name: 'Column' })
          .locator('option:checked'),
      ).toHaveText('B · Region');
      await expect(panel.locator('dd')).toHaveText([
        '0 / 2 · 0%',
        '2',
        '0',
        '0 / 2 · 0%',
      ]);
      await expect(
        page.locator(
          '[data-web-shell-table-chart], [data-web-shell-table-chart-dialog], [data-web-shell-composer-tag]',
        ),
      ).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(stats).toBeFocused();
    });
    test('profiles typed result cells in the sample overview', async ({
      page,
      baseURL,
    }) => {
      const text =
        'data-result/v1 ' +
        JSON.stringify({
          columns: [
            { name: 'Category', type: 'mixed' },
            { name: 'Items', type: 'int' },
          ],
          rows: [
            [null, 0],
            [' ', 1],
            [false, 2],
            [0, 3],
            ['NULL', 4],
          ],
          truncated: false,
          totalRows: 5,
        });
      const scenario = createWebShellDaemonScenario({
        events: [
          sessionUpdateEvent(
            {
              sessionUpdate: 'tool_call',
              toolCallId: 'query',
              toolName: 'Query',
              title: 'Query',
              kind: 'other',
              status: 'completed',
              content: [{ type: 'content', content: { type: 'text', text } }],
            },
            1,
          ),
          turnCompleteEvent('done', { id: 2 }),
        ],
      });
      const daemon = await installMockDaemon(page, scenario, {
        baseURL: baseURL!,
      });
      await page.goto(
        `/session/${scenario.sessionId}?theme=${mobile ? 'dark' : 'light'}&lang=en`,
      );
      await daemon.sse.waitForConnection(scenario.sessionId);
      await daemon.sendEvent(
        replayCompleteEvent({
          sessionId: scenario.sessionId,
          replayedCount: scenario.events.length,
        }),
      );
      await page.getByRole('button', { name: 'Query', exact: true }).click();
      await expect(page.locator('[data-table-statistics]')).toHaveCount(0);
      await page.getByRole('button', { name: 'Reference result' }).click();
      await expect(page.locator('[data-web-shell-composer-tag]')).toContainText(
        'Limited snapshot',
      );
      const trigger = page.locator('[data-web-shell-table-chart-trigger]');
      const stats = mobile
        ? trigger
        : page.locator('[data-web-shell-profile-trigger]');
      await stats.click();
      if (mobile)
        await page.getByRole('menuitem', { name: 'Statistics' }).tap();
      const direct = page.locator('[data-web-shell-analysis-panel]');
      await expect(direct).toContainText('Rows shown: 5 / 5');
      await expect(direct).toContainText('Analysis sample: 5 × 2');
      await expect(direct).toContainText('Blank + NULL 2 / 10');
      await expect(page.locator('[data-web-shell-table-chart]')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(stats).toBeFocused();
      await expect(page.locator('[data-web-shell-composer-tag]')).toHaveCount(
        1,
      );
      await trigger.click();
      if (mobile)
        await page.getByRole('menuitem', { name: 'Chart', exact: true }).tap();
      await page.locator('[data-web-shell-analysis-open]').click();
      await page.locator('[data-web-shell-column-profile-toggle]').click();
      const profile = page.locator('[data-web-shell-column-profile]');
      const scope = page.locator(
        '[data-web-shell-table-chart] > [role="status"]',
      );
      await expect(scope).toContainText('Rows shown: 5 / 5');
      await expect(scope).toContainText('Analysis sample: 5 × 2');
      await expect(scope).not.toContainText(
        /Selection|Preview rows|Total rows|truncated|Omitted/,
      );
      expect(
        await scope.evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
      await expect(
        profile.locator('[data-web-shell-dataset-overview]'),
      ).toContainText('Blank + NULL 2 / 10');
      await expect(profile.locator('dd')).toHaveText([
        '1 / 5 · 20%',
        '1 / 5 · 20%',
        '3',
        '0',
        '1 / 3 · 33.3%',
        '0',
        '0',
        '0',
      ]);
      expect(
        await profile.evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
      await expect(page.locator('[data-table-highlighted]')).toHaveCount(0);
      await direct.getByRole('button', { name: 'Blanks A' }).click();
      await expect(page.locator('[data-web-shell-composer-tag]')).toHaveCount(
        2,
      );
      await expect(
        page.locator('[data-web-shell-composer-tag]').last(),
      ).toContainText('Limited snapshot');
      expect(daemon.promptRequests()).toHaveLength(0);
      expect(daemon.modelRequests()).toHaveLength(0);
      await page.keyboard.press('Escape');
      await page.locator('[data-web-shell-composer-submit]').click();
      await expect.poll(() => daemon.promptRequests()).toHaveLength(1);
      expect(daemon.promptRequests()[0].body).toMatchObject({
        suppressInputHistory: true,
        _meta: {
          inputAnnotations: [
            { reference: { kind: 'table-selection' } },
            { reference: { kind: 'table-selection' } },
          ],
        },
      });
    });
    const openChart = async (page: Page) => {
      await page.locator('[data-web-shell-table-chart-trigger]').click();
      if (mobile)
        await page.getByRole('menuitem', { name: 'Chart', exact: true }).tap();
    };
    for (const mode of ['Line', 'Horizontal', 'Scatter', 'Histogram']) {
      const smoke = !mobile && mode === 'Line' ? '@smoke ' : '';
      test(`${smoke}downloaded ${mode} matches the chart-only report`, async ({
        page,
        baseURL,
      }, info) => {
        const text =
          'data-result/v1 ' +
          JSON.stringify({
            columns: ['Team', 'Value', 'Other', 'PRIVATE_COLUMN'].map(
              (name) => ({ name, type: 'mixed' }),
            ),
            rows: [
              [null, -2, 3, 'PRIVATE_CELL'],
              ['NULL', -1, 4, 'private'],
              [false, 0, null, 'private'],
              ['East', 2, 6, 'private'],
            ],
            source: '/private/path',
            displaySql: 'SELECT PRIVATE_SQL',
            resultId: 'PRIVATE_ID',
            truncated: true,
            totalRows: 150,
          });
        const scenario = createWebShellDaemonScenario({
          events: [
            sessionUpdateEvent(
              {
                sessionUpdate: 'tool_call',
                toolCallId: 'plot',
                toolName: 'Query',
                title: 'Query',
                kind: 'other',
                status: 'completed',
                content: [{ type: 'content', content: { type: 'text', text } }],
              },
              1,
            ),
            turnCompleteEvent('done', { id: 2 }),
          ],
        });
        const daemon = await installMockDaemon(page, scenario, {
          baseURL: baseURL!,
        });
        await page.goto(
          `/session/${scenario.sessionId}?theme=${mobile ? 'dark' : 'light'}&lang=en`,
        );
        await daemon.sse.waitForConnection(scenario.sessionId);
        await daemon.sendEvent(
          replayCompleteEvent({
            sessionId: scenario.sessionId,
            replayedCount: scenario.events.length,
          }),
        );
        await page.getByRole('button', { name: 'Query', exact: true }).click();
        await openChart(page);
        await page.locator('[data-web-shell-analysis-open]').click();
        const chart = page.locator('[data-web-shell-table-chart]');
        await chart.getByRole('button', { name: mode, exact: true }).click();
        if (mode === 'Line')
          await chart
            .getByRole('combobox', { name: /Second line/ })
            .selectOption('2');
        if (mode !== 'Histogram')
          await chart
            .getByRole('combobox', { name: 'Number format' })
            .selectOption(mode === 'Line' ? 'percent' : 'fixed');
        else {
          await chart.locator('svg[role="img"] rect').first().click();
          await expect(
            chart.locator(
              '[data-web-shell-chart-point],[data-web-shell-chart-locate],[data-web-shell-chart-point-add],[data-source-row]',
            ),
          ).toHaveCount(0);
        }
        const report = page.locator('[data-web-shell-analysis-report]');
        await report.getByRole('button', { name: 'Analysis report' }).click();
        await report.getByLabel('Chart snapshot').check();
        await report.getByRole('button', { name: 'Local preview' }).click();
        const offline = await page.context().newPage();
        const external: string[] = [];
        await offline.route(/^https?:/, (route) => {
          external.push(route.request().url());
          return route.abort();
        });
        const preview = report
          .frameLocator('iframe')
          .frameLocator('iframe')
          .locator('body > .scroll > svg');
        const expected = await preview.evaluate((el) => el.outerHTML);
        for (const ext of ['svg', 'html']) {
          const save =
            ext === 'svg'
              ? chart.getByTitle('Save chart as SVG')
              : report.getByRole('button', { name: 'Download HTML' });
          const pending = page.waitForEvent('download');
          if (mobile) await save.tap();
          else await save.click();
          const path = info.outputPath(`${mode}.${ext}`);
          await (await pending).saveAs(path);
          await offline.goto(new URL(`file://${path}`).href);
          const image = offline.locator('svg').first();
          const content = await offline.content();
          expect(content).not.toMatch(
            /PRIVATE|private|SELECT |data-source-row|<table|<script|<iframe|<foreignObject/,
          );
          if (ext === 'html')
            expect(await image.evaluate((el) => el.outerHTML)).toBe(expected);
          await expect(image).toContainText('Analysis sample: First 4 × 4');
          await expect(image).toContainText('Result truncated');
          if (mode === 'Line') {
            await expect(image.locator('circle')).toHaveCount(7);
            await expect(
              image.locator('line[stroke-dasharray="6 4"]'),
            ).toHaveCount(1);
            await expect(image).toContainText('300.00%');
            await expect(image).toContainText('∅ NULL');
          } else if (mode === 'Horizontal') {
            await expect(image.locator('line')).toHaveAttribute('x1', '50%');
            await expect(image.locator('rect').first()).toHaveAttribute(
              'x',
              '5%',
            );
            await expect(image).toContainText('-2.00');
          } else if (mode === 'Scatter') {
            expect(
              await image
                .locator('circle')
                .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('cx'))),
            ).toEqual(['5%', '35%', '95%']);
            await expect(image).not.toContainText('East');
          } else {
            await expect(image.locator('rect')).toHaveCount(2);
            await expect(image).toContainText('Count: 2 · [-2, 0)');
            await expect(image).toContainText('Count: 2 · [0, 2]');
            await expect(image).not.toContainText('East');
          }
        }
        await offline.close();
        expect(external).toEqual([]);
        expect(daemon.promptRequests()).toHaveLength(0);
        expect(daemon.modelRequests()).toHaveLength(0);
      });
    }
    test('local report previews and exports only chosen material', async ({
      page,
      baseURL,
    }, info) => {
      const { daemon } = await openFile(page, baseURL!, mobile, 120);
      await openChart(page);
      await page.locator('[data-web-shell-analysis-open]').click();
      const report = page.locator('[data-web-shell-analysis-report]');
      const toggle = report.getByRole('button', { name: 'Analysis report' });
      await expect(toggle).toBeVisible();
      const requests: string[] = [];
      page.on('request', (r) => {
        if (
          /\/(file|stat|artifacts|prompt|models?|generate|share)(\/|$)/.test(
            new URL(r.url()).pathname,
          )
        )
          requests.push(r.url());
      });
      if (mobile) await toggle.tap();
      else await toggle.press('Enter');
      const preview = report.getByRole('button', { name: 'Local preview' });
      await expect(preview).toBeDisabled();
      await report.getByLabel('Chart snapshot').check();
      await report.getByLabel('Table sample').check();
      const note =
        '<script>alert(1)</script><img src="https://invalid.example">';
      const conclusion = report.getByLabel('Conclusion');
      await conclusion.fill(note);
      await conclusion.press('Escape');
      await expect(conclusion).toHaveValue(note);
      if (mobile) await preview.tap();
      else await preview.click();
      const doc = report.frameLocator('iframe').frameLocator('iframe');
      await expect(doc.locator('tbody tr')).toHaveCount(100);
      await expect(doc.locator('body')).toContainText(note);
      await expect(doc.locator('svg rect')).toHaveCount(100);
      const save = report.getByRole('button', { name: 'Download HTML' });
      await save.scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath('report.png') });
      const pending = page.waitForEvent('download');
      if (mobile) await save.tap();
      else await save.click();
      const download = await pending;
      const offline = await page.context().newPage();
      const external: string[] = [];
      await offline.route(/^https?:/, (route) => {
        external.push(route.request().url());
        return route.abort();
      });
      const path = info.outputPath('report.html');
      await download.saveAs(path);
      await offline.goto(new URL(`file://${path}`).href);
      await expect(offline.locator('body')).toContainText('Omitted: 22 rows');
      await expect(offline.locator('body')).not.toContainText('North');
      expect(await offline.content()).not.toMatch(
        /reports\/metrics|metrics\.(csv|tsv)/,
      );
      await expect(
        offline.locator('tbody tr').last().locator('td').nth(1),
      ).toHaveText('24');
      await expect(offline.locator('body')).toContainText(note);
      await expect(
        offline.locator('script,img,iframe,[data-source-row]'),
      ).toHaveCount(0);
      await expect(offline.locator('tbody tr')).toHaveCount(100);
      await offline.close();
      expect(external).toEqual([]);
      expect(requests).toEqual([]);
      expect(daemon.modelRequests()).toHaveLength(0);
      await report.getByLabel('Table sample').uncheck();
      await expect(save).toHaveCount(0);
    });
    test('W9 locates a virtual record and appends a bounded question', async ({
      page,
      baseURL,
    }, testInfo) => {
      const calls: string[] = [];
      page.on('request', (req) => {
        const path = new URL(req.url()).pathname;
        if (
          /\/(prompt|models?|file|stat|list|artifacts|generate|btw|mid-turn-message)(\/|$)/.test(
            path,
          )
        )
          calls.push(path);
      });
      const { daemon } = await openFile(page, baseURL!, mobile);
      const trigger = page.locator('[data-web-shell-table-chart-trigger]');
      await expect(trigger).toBeVisible();
      const initial = calls.length;
      await openChart(page);
      await page.locator('[data-web-shell-analysis-open]').click();
      const panel = page.locator('[data-web-shell-analysis-panel]');
      const point = panel.locator('[data-web-shell-chart-point="51"]');
      if (mobile) await point.tap();
      else await point.click();
      const locate = panel.getByRole('button', {
        name: 'Locate source row · B3',
      });
      await expect(locate).toBeVisible();
      await locate.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath('chart.png') });
      if (mobile) await locate.tap();
      else await locate.click();
      const cell = page.locator('td[data-selected=true]');
      await expect(cell).toHaveText('2');
      await expect(cell).toBeFocused();
      await expect(cell).toBeInViewport();
      if (mobile)
        await page.getByRole('button', { name: 'Clear selection' }).tap();
      else await cell.press('Escape');
      await openChart(page);
      const question = page.getByRole('button', { name: 'Outliers B' });
      await expect(question).toBeVisible();
      if (mobile) await question.tap();
      else await question.click();
      const editor = page.locator(
        mobile
          ? 'textarea[data-web-shell-composer-editor]'
          : '[data-web-shell-composer-editor] .cm-content',
      );
      await expect(editor).toBeFocused();
      if (mobile) await expect(editor).toHaveValue(/possible outliers/);
      else await expect(editor).toContainText('possible outliers');
      await expect(page.locator('[data-web-shell-composer-tag]')).toContainText(
        '52×1',
      );
      await page.screenshot({ path: testInfo.outputPath('draft.png') });
      expect(calls.slice(initial)).toEqual([]);
      expect(daemon.promptRequests()).toHaveLength(0);
      expect(daemon.modelRequests()).toHaveLength(0);
    });
    test('W9 links the Markdown range and preserves the draft', async ({
      page,
      baseURL,
    }) => {
      const { daemon } = await openDaemonTable(page, baseURL!, {
        theme: mobile ? 'dark' : 'light',
      });
      const editor = page.locator(
        mobile
          ? 'textarea[data-web-shell-composer-editor]'
          : '[data-web-shell-composer-editor] .cm-content',
      );
      await editor.click();
      await page.keyboard.insertText('keep draft');
      await applyTextFilter(
        page,
        'Filter Region',
        'markdown-table-text-filter-1',
        'Berlin',
      );
      await page
        .getByRole('button', { name: 'Sort by Service', exact: true })
        .click();
      await openChart(page);
      await page.locator('[data-web-shell-analysis-open]').click();
      const panel = page.locator('[data-web-shell-analysis-panel]');
      const cell = page.locator(
        'td[data-row-index="1"][data-column-index="2"]',
      );
      if (!mobile) {
        await cell.click();
        await expect(panel.locator('[data-table-highlighted]')).toHaveAttribute(
          'data-web-shell-chart-point',
          '1',
        );
        await expect(
          panel.getByRole('button', { name: /Ranking/ }),
        ).toHaveCount(0);
      }
      await panel.locator('[data-web-shell-chart-point="0"]').click();
      await panel
        .getByRole('button', { name: 'Locate source row · C5' })
        .click();
      await expect(
        page.locator('td[data-row-index="0"][data-column-index="2"]'),
      ).toHaveClass(/selectedCell/);
      await page.keyboard.press('Escape');
      await openChart(page);
      const rank = page.getByRole('button', { name: /Ranking A, C/ });
      if (mobile) await rank.tap();
      else await rank.click();
      await expect(editor).toBeFocused();
      if (mobile)
        await expect(editor).toHaveValue(
          /^keep draft\nUse only the attached preview .*rank/,
        );
      else
        await expect(editor).toContainText(
          /keep draft.*Use only the attached preview .*rank/s,
        );
      await expect(page.locator('[data-web-shell-composer-tag]')).toContainText(
        '2×2',
      );
      expect(daemon.promptRequests()).toHaveLength(0);
      expect(daemon.modelRequests()).toHaveLength(0);
    });
    for (const file of [false, true]) {
      test(`move ${file ? 'preview' : 'Markdown'} chart without submitting or fetching`, async ({
        page,
        baseURL,
      }) => {
        const requests: string[] = [];
        page.on('request', (request) => {
          const path = new URL(request.url()).pathname;
          if (
            /\/(prompt|models?|file|stat|list|artifacts|generate|btw|mid-turn-message)(\/|$)/.test(
              path,
            ) &&
            ['xhr', 'fetch'].includes(request.resourceType())
          )
            requests.push(path);
        });
        const { daemon } = file
          ? await openFile(page, baseURL!, mobile)
          : await openDaemonTable(page, baseURL!, {
              theme: mobile ? 'dark' : 'light',
            });
        const editor = page.locator(
          mobile
            ? 'textarea[data-web-shell-composer-editor]'
            : '[data-web-shell-composer-editor] .cm-content',
        );
        if (!file) {
          await applyTextFilter(
            page,
            'Filter Region',
            'markdown-table-text-filter-1',
            'Berlin',
          );
          await page
            .getByRole('button', { name: 'Sort by Service', exact: true })
            .click();
        } else
          expect(requests.some((path) => path.endsWith('/file'))).toBe(true);
        const panel = page.locator('[data-web-shell-analysis-panel]');
        const preview = page.locator('[data-web-shell-delimited-preview]');
        const trigger = page.locator(
          mobile
            ? '[data-web-shell-analysis-menu]'
            : '[data-web-shell-table-chart-trigger]',
        );
        await expect(panel).toHaveCount(0);
        await expect(trigger).toBeVisible();
        const grid = page.locator('[data-web-shell-delimited-scroll]');
        const scroll = file
          ? await grid.evaluateHandle((node) => {
              node.scrollTop = 100;
              return node;
            })
          : undefined;
        if (scroll) await expect(grid).toHaveJSProperty('scrollTop', 100);
        const initial = requests.length;
        const stats = mobile
          ? trigger
          : page.locator('[data-web-shell-profile-trigger]');
        if (mobile) {
          await stats.tap();
          await page.getByRole('menuitem', { name: 'Statistics' }).tap();
        } else await stats.press('Enter');
        await expect(
          panel.locator('[data-web-shell-analysis-close]'),
        ).toBeFocused();
        await expect(
          page.locator(
            '[data-web-shell-table-chart-dialog], [data-web-shell-table-chart]',
          ),
        ).toHaveCount(0);
        const direct = panel.locator('[data-web-shell-column-profile]');
        await direct
          .getByRole('combobox', { name: 'Column' })
          .selectOption(file ? '1' : '2');
        await expect(direct.locator('dl dd').last()).toHaveText(
          file ? '≈ 28.230769230769231' : '87.5',
        );
        await expect(page.locator('[data-web-shell-composer-tag]')).toHaveCount(
          0,
        );
        await page.keyboard.press('Escape');
        await expect(panel).toHaveCount(0);
        await expect(stats).toBeFocused();
        const move = async () => {
          await trigger.click();
          if (mobile)
            await page
              .getByRole('menuitem', { name: 'Chart', exact: true })
              .tap();
          const dialog = page.locator('[data-web-shell-table-chart-dialog]');
          await dialog
            .getByRole('button', { name: 'Line', exact: true })
            .click();
          if (file)
            await dialog
              .getByRole('combobox', { name: 'Measure', exact: true })
              .selectOption('2');
          else await dialog.locator('select').first().selectOption('1');
          await dialog.locator('[data-web-shell-chart-point="0"]').click();
          await dialog.locator('[data-web-shell-analysis-open]').click();
          await expect(dialog).toHaveCount(0);
          await expect(panel).toHaveAttribute(
            'data-web-shell-analysis-panel',
            file ? 'preview' : mobile ? 'drawer' : 'dock',
          );
          const scope = panel.locator(
            '[data-web-shell-table-chart] > [role="status"]',
          );
          await expect(scope).toContainText(
            file
              ? 'Total rows: 53 · Preview rows: 53 · Filtered rows 52 × 3'
              : 'Total rows: 5 · Filtered rows 2 × 8',
          );
          await expect(scope).toContainText(
            file ? 'Analysis sample: 52 × 3' : 'Analysis sample: 2 × 8',
          );
          await expect(scope).not.toContainText(/Selection|Omitted|truncated/);
          await expect(panel.locator('svg[role="img"]')).toHaveAttribute(
            'aria-label',
            /^Line:/,
          );
          await expect(panel.locator('select').first()).toHaveValue(
            file ? '0' : '1',
          );
          await expect(
            panel.getByRole('combobox', { name: 'Measure', exact: true }),
          ).toHaveValue('2');
          const point = panel.locator(
            '[data-web-shell-chart-point-details] [role="status"]',
          );
          await expect(point).toContainText(file ? 'C4' : 'C5');
          await expect(point).toContainText(file ? 'A4' : 'B5');
          await expect(
            page.locator('[data-web-shell-composer-tag]'),
          ).toHaveCount(0);
          await expect(
            panel.locator('[data-web-shell-analysis-close]'),
          ).toBeFocused();
          if (file) {
            await expect(grid).toBeAttached();
            await expect(grid).toBeHidden();
            await expect(preview).toHaveCSS('display', 'grid');
            await expect(preview).toHaveCSS('overflow-y', 'auto');
            await expect(grid).toHaveCSS('grid-column-start', '1');
            await expect(grid).toHaveCSS('grid-row-start', '4');
            await expect(panel).toHaveCSS('grid-column-start', '1');
            await expect(panel).toHaveCSS('grid-row-start', '4');
          }
        };
        await move();
        if (mobile) {
          const close = panel.locator('[data-web-shell-analysis-close]');
          if (file) {
            await page.keyboard.press('Shift+Tab');
            await expect(trigger).toBeFocused();
            await page.keyboard.press('Tab');
            await expect(close).toBeFocused();
          } else {
            await page.keyboard.press('Shift+Tab');
            const report = panel.getByRole('button', {
              name: 'Analysis report',
            });
            await expect(report).toBeFocused();
            await page.keyboard.press('Shift+Tab');
            await expect(panel.locator('summary')).toBeFocused();
            await page.keyboard.press('Tab');
            await expect(report).toBeFocused();
            await page.keyboard.press('Tab');
            await expect(close).toBeFocused();
          }
        }
        if (!mobile) {
          await editor.click();
          await page.keyboard.insertText('keep draft');
          await expect(panel).toBeVisible();
          await panel.locator('[data-web-shell-analysis-close]').focus();
        }
        await page.keyboard.press('Escape');
        await expect(panel).toHaveCount(0);
        await expect(trigger).toBeFocused();
        if (scroll) {
          await expect(grid).toBeVisible();
          expect(await scroll.evaluate((node) => node.isConnected)).toBe(true);
          await expect(grid).toHaveJSProperty('scrollTop', 100);
        }
        await move();
        const toggle = panel.locator('[data-web-shell-column-profile-toggle]');
        const profile = panel.locator('[data-web-shell-column-profile]');
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');
        await expect(profile).toHaveCount(0);
        if (mobile) await toggle.tap();
        else await toggle.press('Enter');
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');
        const overview = profile.locator('[data-web-shell-dataset-overview]');
        await expect(overview).toContainText(
          file ? 'Sample 52 × 3' : 'Sample 2 × 8',
        );
        await expect(overview).toContainText(
          file ? 'Blank + NULL 0 / 156' : 'Blank + NULL 0 / 16',
        );
        expect(
          await overview.evaluate((el) => el.scrollWidth <= el.clientWidth),
        ).toBe(true);
        const column = profile.getByRole('combobox', { name: 'Column' });
        await column.selectOption(file ? '1' : '2');
        await expect(column.locator('option:checked')).toHaveText(
          file ? 'B · Value' : 'C · Score',
        );
        await expect(profile.locator('dd')).toHaveText(
          file
            ? [
                '0 / 52 · 0%',
                '52',
                '0',
                '52 / 52 · 100%',
                '2',
                '91',
                '≈ 28.230769230769231',
              ]
            : ['0 / 2 · 0%', '2', '0', '2 / 2 · 100%', '78', '97', '87.5'],
        );
        const chart = panel.locator('[data-web-shell-table-chart]');
        await expect(chart.locator('select').first()).toHaveValue(
          file ? '0' : '1',
        );
        await expect(
          chart.getByRole('combobox', { name: 'Measure', exact: true }),
        ).toHaveValue('2');
        await expect(chart.locator('svg[role="img"]')).toHaveAttribute(
          'aria-label',
          /^Line:/,
        );
        await expect(
          chart.locator('[data-web-shell-chart-point="0"]'),
        ).toHaveAttribute('aria-pressed', 'true');
        await expect(page.locator('[data-web-shell-composer-tag]')).toHaveCount(
          0,
        );
        const add = panel.locator('[data-web-shell-chart-point-add]');
        if (mobile) await add.tap();
        else await add.click();
        await expect(panel).toHaveCount(0);
        await expect(editor).toBeFocused();
        if (!mobile) await expect(editor).toHaveText('keep draft');
        await expect(
          page.locator('[data-web-shell-composer-tag]'),
        ).toContainText(file ? 'A4, C4' : 'B5, C5');
        expect(daemon.promptRequests()).toHaveLength(0);
        expect(daemon.modelRequests()).toHaveLength(0);
        expect(requests.slice(initial)).toEqual([]);
      });
    }
  });
}

test.describe('short viewport preview', () => {
  test.use({
    serviceWorkers: 'block',
    viewport: { width: 1280, height: 400 },
  });

  test('keeps bottom scroll position when preview analysis panel closes below 12rem', async ({
    page,
    baseURL,
  }) => {
    await openFile(page, baseURL!, false, 200);
    const preview = page.locator('[data-web-shell-delimited-preview]');
    const grid = preview.locator('[data-web-shell-delimited-scroll]');
    const panel = preview.locator('[data-web-shell-analysis-panel="preview"]');
    await expect(grid).toBeVisible();
    const initialHeight = await grid.evaluate((node) => node.clientHeight);
    expect(initialHeight).toBeLessThan(192);
    const readScroll = () =>
      grid.evaluate((node) => {
        const rows = [
          ...node.querySelectorAll<HTMLElement>('tbody tr[data-index]'),
        ];
        const last = rows[rows.length - 1];
        const gridRect = node.getBoundingClientRect();
        return {
          scrollTop: node.scrollTop,
          clientHeight: node.clientHeight,
          maxScrollTop: node.scrollHeight - node.clientHeight,
          lastVisible:
            !!last &&
            last.getBoundingClientRect().bottom <= gridRect.bottom + 1 &&
            last.getBoundingClientRect().bottom > gridRect.top,
        };
      });
    await expect
      .poll(async () => {
        await grid.evaluate((node) => {
          node.scrollTop = node.scrollHeight;
        });
        const state = await readScroll();
        return state.lastVisible && state.maxScrollTop - state.scrollTop <= 1;
      })
      .toBe(true);
    const bottom = await readScroll();
    expect(bottom.scrollTop).toBeGreaterThan(0);

    const trigger = page.locator('[data-web-shell-table-chart-trigger]');
    await trigger.click();
    await page.locator('[data-web-shell-analysis-open]').click();
    await expect(panel).toBeVisible();
    await expect(grid).toHaveCSS('grid-column-start', '1');
    await expect(grid).toHaveCSS('grid-row-start', '4');
    await expect(panel).toHaveCSS('grid-column-start', '1');
    await expect(panel).toHaveCSS('grid-row-start', '4');
    await expect(grid).toBeHidden();
    expect(await grid.evaluate((node) => node.clientHeight)).toBe(
      initialHeight,
    );
    expect((await readScroll()).scrollTop).toBe(bottom.scrollTop);
    expect((await panel.boundingBox())!.height).toBeGreaterThanOrEqual(192);

    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(grid).toBeVisible();
    const after = await readScroll();
    expect(after.clientHeight).toBe(initialHeight);
    expect(after.scrollTop).toBe(bottom.scrollTop);
    expect(after.lastVisible).toBe(true);
  });
});
