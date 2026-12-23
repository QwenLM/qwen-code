/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { startGeneratedUiSandbox } from './utils/generatedUiSandbox';
import { expect, test } from './utils/test';

let sandbox: Awaited<ReturnType<typeof startGeneratedUiSandbox>>;

test.beforeAll(async () => {
  sandbox = await startGeneratedUiSandbox();
});

test.afterAll(async () => {
  await sandbox?.close();
});

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const originalFetch = window.fetch.bind(window);
    const encoder = new TextEncoder();
    const controllers = new Set<ReadableStreamDefaultController<Uint8Array>>();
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
          cancel() {
            // Cleaned up via abort.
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
  await page.route(
    '**/workspaces/usage/generated-ui/runtime?workspaceGeneration=first',
    (route) =>
      route.request().method() === 'HEAD'
        ? route.fulfill({ status: 204 })
        : route.fulfill({
            json: {
              version: 1,
              workspaceId: 'usage',
              workspaceGeneration: 'first',
              appHtml: sandbox.appHtml,
            },
          }),
  );
  await page.goto(
    `/e2e/fixtures/generated-ui-surface.html?port=${new URL(sandbox.url).port}`,
  );
});

function capacity(rate: number) {
  return sandbox.createShowResult({
    title: 'Capacity estimate',
    summary: `Two workers handle ${rate * 2} requests per second.`,
    html: '<label for="workers">Workers</label><input type="number" id="workers" value="2"><button id="apply">Calculate</button><output id="answer"></output>',
    css: 'input{width:5em} output{display:block;margin-top:12px}',
    javascript: `function calculate() {ui.text('answer', String(Number(ui.input('workers').value) * ${rate}) + ' requests/s');} ui.on('apply', 'click', calculate); calculate();`,
  });
}

test('a model outage preserves the native page and the last live calculation without a chat session @smoke', async ({
  page,
}, testInfo) => {
  let requests = 0;
  await page.route('**/fixtures/analysis', (route) => {
    requests++;
    if (requests === 1) return route.fulfill({ status: 503 });
    if (requests === 3) return route.abort('connectionfailed');
    if (requests === 7) return route.fulfill({ status: 403 });
    return route.fulfill({ json: capacity(requests === 2 ? 25 : 50) });
  });
  const analyze = page.getByRole('button', { name: 'Analyze' });
  const filter = page.getByLabel('Native filter');
  const frame = page.locator('iframe');
  const app = frame.contentFrame().frameLocator('iframe');
  const view = app.frameLocator('#view');
  const workers = view.locator('#workers');
  const apply = view.getByRole('button', { name: 'Calculate' });
  const answer = view.locator('#answer');
  const firstRequest = page.waitForRequest('**/fixtures/analysis');
  await analyze.click();
  expect((await firstRequest).postDataJSON()).toEqual({
    scope: 'daemon',
    range: 'week',
    totalTokens: 100,
    inputTokens: 80,
    outputTokens: 20,
    cachedTokens: 40,
    thoughtsTokens: 4,
    requests: 5,
    sessions: 2,
    toolCalls: 3,
    linesAdded: 4,
    linesRemoved: 1,
    cacheReadRate: 0.5,
  });
  await expect(page.getByRole('status')).toHaveText(
    'The model service is unavailable. Try again later.',
  );
  await filter.fill('current');
  await expect(frame).toHaveCount(0);
  expect(page.workers()).toHaveLength(0);

  await analyze.click();
  await expect(answer).toHaveText('50 requests/s');
  await expect(app.locator('#continue-analysis')).toBeHidden();
  const [worker] = page.workers();
  expect(worker).toBeDefined();
  await workers.fill('8');
  await apply.press('Enter');
  await expect(answer).toHaveText('200 requests/s');
  await analyze.click();
  await expect(page.getByRole('status')).toContainText(
    'Showing the previous result',
  );
  await expect(workers).toHaveValue('8');
  await expect(answer).toHaveText('200 requests/s');
  await page.screenshot({ path: testInfo.outputPath('desktop.png') });
  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByRole('button', { name: 'Theme & language' }).click();
  await expect(app.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await expect(view.locator('html')).toHaveCSS('color-scheme', 'dark');
  await expect(page.getByRole('status')).toContainText('当前显示上次的结果');
  await workers.fill('9');
  await apply.press('Enter');
  await expect(answer).toHaveText('225 requests/s');
  await expect(app.locator('#continue-analysis')).toBeHidden();
  expect(page.workers()[0]).toBe(worker);
  expect(requests).toBe(3);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(375);
  await page.screenshot({ path: testInfo.outputPath('narrow.png') });

  await analyze.click();
  await expect(answer).toHaveText('100 requests/s');
  await expect(page.getByRole('status')).toHaveCount(0);
  await expect.poll(() => page.workers().length).toBe(1);
  expect(page.workers()[0]).not.toBe(worker);
  await expect(filter).toHaveValue('current');
  await page.getByRole('button', { name: 'Close' }).click();
  await expect(frame).toHaveCount(0);
  await expect.poll(() => page.workers().length).toBe(0);
  await analyze.click();
  await expect(answer).toHaveText('100 requests/s');
  await page.evaluate(() => {
    (
      window as Window & { __revokeGeneratedUiPolicy?: () => void }
    ).__revokeGeneratedUiPolicy?.();
  });
  await expect(frame).toHaveCount(0);
  await expect.poll(() => page.workers().length).toBe(0);
  await analyze.click();
  await expect(answer).toHaveText('100 requests/s');
  await analyze.click();
  await expect(frame).toHaveCount(0);
  await expect(page.getByRole('status')).toHaveCount(0);
  await expect.poll(() => page.workers().length).toBe(0);
  expect(requests).toBe(7);
});

test('a changed document is refused before a Worker starts', async ({
  page,
}) => {
  const result = capacity(25);
  const meta = result['_meta'] as Record<string, Record<string, unknown>>;
  meta['qwen/generated-ui']['javascript'] = 'ui.text("answer", "modified")';
  await page.route('**/fixtures/analysis', (route) =>
    route.fulfill({ json: result }),
  );
  let workers = 0;
  page.on('worker', () => workers++);
  await page.getByRole('button', { name: 'Analyze' }).click();
  const app = page.frameLocator('iframe').frameLocator('iframe');
  await expect(app.locator('#status')).toHaveAttribute('data-state', 'error');
  await expect(app.locator('#view')).toBeHidden();
  expect(workers).toBe(0);
});
