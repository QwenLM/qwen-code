/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { startGeneratedUiSandbox } from './utils/generatedUiSandbox';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';
import { expect, test } from './utils/test';

const summary = {
  totalTokens: 7000000,
  inputTokens: 5000000,
  outputTokens: 2000000,
  cachedTokens: 2500000,
  cacheReadRate: 0.5,
  thoughtsTokens: 0,
  requests: 120,
  sessions: 9,
  toolCalls: 15,
  linesAdded: 17,
  linesRemoved: 3,
};

test.use({ hasTouch: true });

test('Usage generates only on submit and keeps the native dashboard usable during outages @smoke', async ({
  page,
}, testInfo) => {
  const sandbox = await startGeneratedUiSandbox();
  try {
    const cwd = '/tmp/usage-s3';
    const scenario = createWebShellDaemonScenario({
      workspaceCwd: cwd,
      capabilities: {
        workspaces: [
          {
            cwd,
            id: 'project',
            trusted: true,
            primary: true,
            workspaceGeneration: 'current',
          },
        ],
      },
    });
    await page.addInitScript(() => {
      const originalFetch = window.fetch.bind(window);
      const encoder = new TextEncoder();
      const controllers = new Set<
        ReadableStreamDefaultController<Uint8Array>
      >();
      (
        window as Window & { __revokeGeneratedUiPolicy?: () => void }
      ).__revokeGeneratedUiPolicy = () => {
        for (const ctrl of controllers) {
          try {
            ctrl.enqueue(encoder.encode('event: revoked\ndata: {}\n\n'));
            ctrl.close();
          } catch {
            // Stream already closed.
          }
        }
        controllers.clear();
      };
      window.fetch = (input, init) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes('/generated-ui/events')) {
          const body = new ReadableStream<Uint8Array>({
            start(ctrl) {
              controllers.add(ctrl);
              ctrl.enqueue(encoder.encode('event: ready\ndata: {}\n\n'));
              init?.signal?.addEventListener(
                'abort',
                () => {
                  controllers.delete(ctrl);
                  try {
                    ctrl.close();
                  } catch {
                    // Stream already closed.
                  }
                },
                { once: true },
              );
            },
          });
          return Promise.resolve(
            new Response(body, {
              status: 200,
              headers: { 'content-type': 'text/event-stream; charset=utf-8' },
            }),
          );
        }
        return originalFetch(input, init);
      };
    });
    await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    await page.route('**/usage/dashboard*', (route) => {
      const range =
        new URL(route.request().url()).searchParams.get('range') ?? 'today';
      const nowIso = new Date().toISOString();
      return route.fulfill({
        json: {
          range,
          generatedAt: nowIso,
          serverTime: nowIso,
          summary,
          models: [],
          skills: [{ name: 'private-skill', count: 2 }],
          daily: [],
          heatmap: {},
          heatmapDays: 365,
          recentDaily: Array.from({ length: 8 }, (_, index) => ({
            date: `2026-12-${16 + index}`,
            tokens: index === 7 ? 7000000 : 1000000,
            sessions: 9,
          })),
        },
      });
    });
    await page.route('**/mcp-app-sandbox?*', async (route) => {
      const url = new URL(route.request().url());
      const response = await fetch(
        `${sandbox.url}${url.pathname}${url.search}`,
        { redirect: 'manual' },
      );
      await route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: await response.text(),
      });
    });
    let permissions = 0;
    await page.route(
      '**/workspaces/project/generated-ui/runtime?workspaceGeneration=current',
      (route) => {
        permissions++;
        return route.request().method() === 'HEAD'
          ? route.fulfill({ status: 204 })
          : route.fulfill({
              json: {
                version: 1,
                workspaceId: 'project',
                workspaceGeneration: 'current',
                appHtml: sandbox.appHtml,
              },
            });
      },
    );
    const requests: unknown[] = [];
    await page.route(
      '**/workspaces/project/generated-ui/usage?workspaceGeneration=current',
      (route) => {
        requests.push(route.request().postDataJSON());
        return requests.length === 1
          ? route.fulfill({
              json: sandbox.createShowResult({
                title: 'Team expansion',
                summary:
                  'Compare headcount and individual workloads against a team of four.',
                html: '<label for="people">Team size</label><input id="people" type="number" value="8"><label for="load">Workload (%)</label><input id="load" type="number" value="100"><output id="total"></output>',
                css: 'output{display:block;font-weight:bold}input{display:block;max-width:100%}',
                javascript:
                  "function calc(){ui.text('total',String(Number(ui.input('people').value)/4*Number(ui.input('load').value)/100*7)+'M tokens')} ui.on('people','input',calc);ui.on('load','input',calc);calc();",
              }),
            })
          : route.fulfill({
              status: 503,
              json: { code: 'usage_analysis_failed' },
            });
      },
    );
    await page.setViewportSize({ width: 1440, height: 920 });
    await page.goto('/?language=en');
    await page.getByRole('button', { name: 'More', exact: true }).click();
    await page.getByRole('button', { name: 'Daemon Status' }).click();
    await page.locator('#daemon-tab-usage').click();
    const tab = page.locator('#daemon-tabpanel-usage');
    const toggle = tab.getByRole('button', { name: 'Estimates', exact: true });
    await expect(tab.getByText('tokens consumed')).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await page.screenshot({ path: testInfo.outputPath('usage-collapsed.png') });
    await toggle.press('Enter');
    const output = tab.locator('output');
    await expect(output).toHaveText('Forecast: 30,000,000 Tokens');
    await tab.getByLabel('Change vs. average').fill('20');
    await expect(output).toHaveText('Forecast: 36,000,000 Tokens');
    await tab.getByRole('button', { name: 'Cost estimate' }).click();
    await tab.getByLabel('Uncached input').fill('2');
    await tab.getByLabel('Cached input', { exact: true }).fill('0.5');
    await tab.getByLabel('Output', { exact: true }).fill('4');
    await expect(output).toHaveText('Cost estimate: 14.25');
    await tab.getByRole('button', { name: 'Cache savings' }).click();
    await expect(output).toHaveText('Cache savings: 2.25');
    await expect(tab.locator('iframe')).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('usage-local.png') });
    await tab.getByRole('button', { name: 'Custom analysis' }).click();
    const field = tab.getByRole('textbox', { name: 'Ask about this period' });
    await tab.getByRole('button', { name: 'Team growth' }).click();
    await expect(field).toBeFocused();
    await expect(field).toHaveValue(/headcount/);
    expect(permissions).toBe(0);
    expect(requests).toHaveLength(0);
    await field.fill(
      'Scale a team of four with adjustable headcount and workload',
    );
    await field.press('Control+Enter');
    const view = tab
      .frameLocator('iframe')
      .frameLocator('iframe')
      .frameLocator('#view');
    await expect(view.locator('#total')).toHaveText('14M tokens');
    expect(requests).toEqual([
      {
        question: 'Scale a team of four with adjustable headcount and workload',
        language: 'en',
        data: { scope: 'daemon', range: 'today', ...summary },
      },
    ]);
    await expect(field).toHaveCount(0);
    await view.locator('#people').fill('16');
    await expect(view.locator('#total')).toHaveText('28M tokens');
    await view.locator('#load').fill('75');
    await expect(view.locator('#total')).toHaveText('21M tokens');
    await page.screenshot({ path: testInfo.outputPath('usage-analysis.png') });
    await tab.getByRole('button', { name: 'Edit question' }).click();
    await expect(field).toBeFocused();
    await expect(field).toHaveValue(/team of four/);
    await expect(view.locator('#total')).toHaveText('21M tokens');
    expect(requests).toHaveLength(1);
    await tab.getByRole('button', { name: 'Generate', exact: true }).click();
    await expect(tab.getByText(/Showing the previous result/)).toBeVisible();
    await expect(view.locator('#total')).toHaveText('21M tokens');
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(toggle).toBeVisible();
    expect(
      await toggle.evaluate((el) => el.getBoundingClientRect().height),
    ).toBeGreaterThanOrEqual(44);
    await tab
      .getByText(/Showing the previous result/)
      .evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await expect
      .poll(() => tab.evaluate((node) => node.scrollWidth - node.clientWidth))
      .toBeLessThanOrEqual(1);
    await view.locator('#load').fill('50');
    await expect(view.locator('#total')).toHaveText('14M tokens');
    await expect(view.locator('#total')).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath('usage-mobile.png') });
    await field.fill('Keep my draft across refresh');
    await page.route(
      '**/usage/dashboard?*',
      (route) =>
        route.fulfill({
          status: 500,
          json: { code: 'usage_dashboard_failed' },
        }),
      { times: 1 },
    );
    await tab
      .locator('header')
      .getByRole('button', { name: 'Refresh' })
      .click();
    const retry = tab.getByRole('button', { name: 'Try again' });
    await expect(retry).toBeVisible();
    await expect(tab.locator('iframe')).toHaveCount(0);
    const retryRequest = page.waitForRequest('**/usage/dashboard?*');
    await retry.click();
    expect(
      new URL((await retryRequest).url()).searchParams.get('refresh'),
    ).toBe('1');
    await expect(field).toHaveValue('Keep my draft across refresh');
    const refreshed = page.waitForResponse('**/usage/dashboard?*');
    await tab
      .locator('header')
      .getByRole('button', { name: 'Refresh' })
      .click();
    await refreshed;
    await expect(field).toHaveValue('Keep my draft across refresh');
    await tab.getByRole('button', { name: '7D' }).click();
    await expect(tab.locator('iframe')).toHaveCount(0);
    await expect(field).toHaveValue('');
    await expect(tab.getByText('tokens consumed')).toBeVisible();
    await tab.getByRole('button', { name: 'Cost estimate' }).click();
    await expect(output).toHaveText('Cost estimate: 14.25');
    await output.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await expect
      .poll(() => tab.evaluate((node) => node.scrollWidth - node.clientWidth))
      .toBeLessThanOrEqual(1);
    await page.screenshot({
      path: testInfo.outputPath('usage-mobile-local.png'),
    });
    expect(requests).toHaveLength(2);
  } finally {
    await sandbox.close();
  }
});
