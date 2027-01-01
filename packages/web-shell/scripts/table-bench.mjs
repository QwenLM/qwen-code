/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium, devices, webkit } from '@playwright/test';
import { createServer } from 'vite';

const [sizes = '501', width = '10', device = 'desktop', run = 'after'] =
  process.argv.slice(2);
const rows = sizes.split(',').map(Number);
const cols = Number(width);
const profiles = {
  desktop: { viewport: { width: 1280, height: 800 } },
  ipad: devices['iPad (gen 7)'],
  iphone: devices['iPhone 13'],
};
if (
  !Object.hasOwn(profiles, device) ||
  !['before', 'after'].includes(run) ||
  ![...rows, cols].every((n) => Number.isSafeInteger(n) && n > 0) ||
  rows.some(
    (n) => n * cols > 1_000_000 || (run === 'before' && n * cols > 50000),
  )
)
  throw Error(
    'Expected rows[,rows...] columns desktop|ipad|iphone before|after',
  );
const dir = `../../.qwen/e2e-tests/table-parsing/${run}`;
await mkdir(dir, { recursive: true });
const server = await createServer({
  server: { host: '127.0.0.1', port: 0, open: false },
  logLevel: 'error',
  plugins: [
    {
      name: 'table-bench',
      configureServer(vite) {
        vite.middlewares.use('/table-bench', async (_, res) => {
          res.setHeader('Content-Type', 'text/html');
          res.end(
            await vite.transformIndexHtml(
              '/table-bench.html',
              `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><main data-web-shell-root data-web-shell-shadcn></main><script type="module">
import React from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {Markdown} from '/components/messages/Markdown.tsx';
import {I18nProvider} from '/i18n.tsx';
import '/styles/globals.css';
const root=createRoot(document.querySelector('main'));
window.draw=(content,isStreaming)=>flushSync(()=>root.render(content ? React.createElement(I18nProvider,{language:'en'},React.createElement(Markdown,{content,isStreaming,source:'assistant',tableMode:'advanced'})):null));
</script>`,
            ),
          );
        });
      },
    },
  ],
});
let browser;
try {
  await server.listen();
  browser = await (device === 'desktop' ? chromium : webkit).launch();
  for (const count of rows) {
    const path = `${dir}/${device}-${count}x${cols}`;
    const page = await browser.newPage(profiles[device]);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error));
    await page.goto(new URL('/table-bench', server.resolvedUrls.local[0]).href);
    await page.waitForFunction(() => !!window.draw);
    const metrics = await page.evaluate(
      async ({ count, cols }) => {
        const row = (fn) =>
          '| ' +
          Array.from({ length: cols }, (_, i) => fn(i + 1)).join(' | ') +
          ' |';
        const text = [
          row((i) => 'C' + i),
          row(() => '---'),
          ...Array.from({ length: count }, (_, r) =>
            row((i) => `R${r + 1}C${i}`),
          ),
        ].join('\n');
        Object.defineProperty(navigator, 'clipboard', {
          value: {
            writeText: async (value) => {
              window.exact = value === text;
            },
          },
        });
        const frame = () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          );
        async function draw(stream) {
          const start = performance.now();
          window.draw(text, stream);
          await frame();
          return {
            ms: Math.round(performance.now() - start),
            dom: document.querySelectorAll('main *').length,
            rows: document.querySelectorAll('tbody tr').length,
            overflow: document.documentElement.scrollWidth - innerWidth,
          };
        }
        const first = await draw(false);
        window.draw('', false);
        await frame();
        const streaming = await draw(true);
        const end = await draw(false);
        if (count <= 501 || !document.querySelector('[data-table-page]'))
          return { first, streaming, end };
        window.draw('', false);
        window.draw(text.slice(0, text.lastIndexOf('\n')), true);
        await new Promise((resolve) => setTimeout(resolve, 100));
        const append = await draw(true);
        if (
          !document.querySelector('main')?.textContent.includes(`${count} rows`)
        )
          throw Error('Append did not render');
        await draw(false);
        return { first, streaming, end, append };
      },
      { count, cols },
    );
    console.log(path, metrics);
    await writeFile(path + '.json', JSON.stringify(metrics));
    await page.screenshot({ path: path + '.png' });
    if (
      Object.values(metrics).some(
        (m) => m.ms > 10000 || m.dom > 80000 || m.overflow > 0,
      ) ||
      !metrics.end.rows
    )
      throw Error('Stop: budget exceeded or missing table');
    if (
      run === 'after' &&
      (count > 500 || cols > 50) &&
      (count > 500 || count * cols > 5000)
    ) {
      if (metrics.end.rows > 100) throw Error('Unbounded rows');
      const input = page.locator('[data-table-page]');
      for (const n of [1, Math.ceil(count / 2), count]) {
        await input.fill(String(Math.ceil(n / metrics.end.rows)));
        await input.press('Enter');
        await page
          .getByText(`R${n}C${cols}`, { exact: true })
          .waitFor({ timeout: 3000 });
      }
      await page
        .getByRole('button', { name: 'Copy Markdown', exact: true })
        .click();
      await page.waitForFunction(() => window.exact, null, { timeout: 3000 });
    }
    if (errors.length) throw errors[0];
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
