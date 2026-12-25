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
  toolCallEvent,
  turnCompleteEvent,
} from './utils/mockDaemon';

async function openFile(
  page: Page,
  baseURL: string,
  mobile: boolean,
  rowCount = 50,
) {
  const name = mobile ? 'metrics.tsv' : 'metrics.csv';
  const path = `reports/${name}`;
  const content = [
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
        mimeType: mobile ? 'text/tab-separated-values' : 'text/csv',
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
  const preview = page.locator('[data-web-shell-delimited-preview]');
  await preview.locator('input').first().fill('East');
  await preview.getByRole('button', { name: /Sort by Value/ }).click();
  await preview.getByRole('button', { name: /Sort by Value/ }).click();
  return { daemon };
}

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
  await trigger.click();
  await page.locator('[data-web-shell-chart-point="0"]').click();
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
  await page.keyboard.press('Tab');
  await expect(panel.locator('[data-web-shell-analysis-close]')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(panel.locator('summary')).toBeFocused();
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
    for (const file of [false, true]) {
      test(`@smoke move ${file ? 'preview' : 'Markdown'} chart without submitting or fetching`, async ({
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
        const trigger = page.locator('[data-web-shell-table-chart-trigger]');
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
        const move = async () => {
          await trigger.click();
          const dialog = page.locator('[data-web-shell-table-chart-dialog]');
          await dialog
            .getByRole('button', { name: 'Line', exact: true })
            .click();
          if (file) await dialog.locator('select').last().selectOption('2');
          else await dialog.locator('select').first().selectOption('1');
          await dialog.locator('[data-web-shell-chart-point="0"]').click();
          await dialog.locator('[data-web-shell-analysis-open]').click();
          await expect(dialog).toHaveCount(0);
          await expect(panel).toHaveAttribute(
            'data-web-shell-analysis-panel',
            file ? 'preview' : mobile ? 'drawer' : 'dock',
          );
          await expect(panel.locator('svg[role="img"]')).toHaveAttribute(
            'aria-label',
            /^Line:/,
          );
          await expect(panel.locator('select').first()).toHaveValue(
            file ? '0' : '1',
          );
          await expect(panel.locator('select').last()).toHaveValue('2');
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
            await expect(panel.locator('summary')).toBeFocused();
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
        await expect(chart.locator('select').last()).toHaveValue('2');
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
