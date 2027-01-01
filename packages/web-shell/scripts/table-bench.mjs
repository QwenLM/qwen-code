/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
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
process.chdir(fileURLToPath(new URL('../', import.meta.url)));
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const revision = git('rev-parse', 'HEAD');
const dirty = !!git('status', '--porcelain', '--', 'client');
if (
  run === 'before' &&
  (dirty || existsSync('client/components/messages/PagedMarkdownTable.tsx'))
)
  throw Error(
    'before requires a clean pre-paging client checkout; this script never switches revisions',
  );
const dir = `../../.qwen/e2e-tests/table-parsing/${run}/${revision}${dirty ? '-dirty' : ''}`;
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
import {AssistantMessage} from '/components/messages/AssistantMessage.tsx';
import {WebShellCustomizationProvider} from '/customization';
import {I18nProvider} from '/i18n.tsx';
import '/styles/globals.css';
const root=createRoot(document.querySelector('main'));
window.reply=content=>flushSync(()=>root.render(React.createElement(I18nProvider,{language:'en'},React.createElement(WebShellCustomizationProvider,{value:{markdownTableMode:'advanced'}},React.createElement(AssistantMessage,{content,showFooterActions:true})))));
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
            row((i) => `R${r + 1}_C${i}`),
          ),
        ].join('\n');
        window.showReply = () => window.reply(text);
        const tsv = text
          .split('\n')
          .filter((_, i) => i !== 1)
          .map((line) => line.slice(2, -2).replaceAll(' | ', '\t'))
          .join('\n');
        Object.defineProperty(navigator, 'clipboard', {
          value: {
            writeText: async (value) => {
              window.result =
                value === text
                  ? 'markdown'
                  : value === tsv
                    ? 'tsv'
                    : 'mismatch';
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
            cells: document.querySelectorAll('tbody td').length,
            paged: !!document.querySelector('[data-table-page]'),
            enhanced: !!document.querySelector('th[aria-sort]'),
            overflow: document.documentElement.scrollWidth - innerWidth,
          };
        }
        const first = await draw(false);
        window.draw('', false);
        await frame();
        const streaming = await draw(true);
        const end = await draw(false);
        if (!streaming.paged) return { first, streaming, end };
        window.draw('', false);
        window.draw(
          text.slice(0, text.lastIndexOf(`R${count}_C${cols}`) + 1),
          true,
        );
        const input = document.querySelector('[data-table-page]');
        if (!input) throw Error('Incomplete final row lost paging');
        await new Promise((resolve) => setTimeout(resolve, 100));
        const append = await draw(true);
        if (input !== document.querySelector('[data-table-page]'))
          throw Error('Append remounted pager');
        document
          .querySelector('[data-selection-copy-ignore] > button:last-child')
          ?.click();
        if (window.result !== 'markdown')
          throw Error('Append did not render complete source');
        await draw(false);
        return { first, streaming, end, append };
      },
      { count, cols },
    );
    const enhanced = count <= 500 && cols <= 50;
    const paged = !enhanced && (count > 500 || count * cols > 5000);
    const size = Math.max(1, Math.min(100, Math.floor(1000 / cols)));
    if (run === 'after') {
      for (const phase of ['first', 'streaming', 'end', 'append']) {
        const stream = phase === 'streaming' || phase === 'append';
        const expectPage = stream ? count > size : paged;
        if (phase === 'append' && !expectPage) continue;
        const m = metrics[phase];
        if (
          !m ||
          m.paged !== expectPage ||
          m.enhanced !== (!stream && enhanced)
        )
          throw Error(`${phase}: wrong paging or enhanced state`);
        if (expectPage && m.cells !== size * cols)
          throw Error(`${phase}: page cell budget mismatch`);
        if (m.rows !== (expectPage ? size : count))
          throw Error(`${phase}: unexpected rows`);
      }
    }
    await page.screenshot({ path: path + '.png' });
    if (
      Object.values(metrics).some(
        (m) => m.ms > 10000 || m.dom > 80000 || m.overflow > 0,
      ) ||
      !metrics.end.rows
    )
      throw Error('Stop: budget exceeded or missing table');
    if (run === 'after' && paged) {
      await page.evaluate(() => window.showReply());
      const input = page.locator('[data-table-page]');
      if (count > size * 2) {
        await input.fill('3');
        await page.getByText('›', { exact: true }).click();
        if ((await input.inputValue()) !== '2')
          throw Error('Draft and Next both committed');
      }
      for (const n of [1, Math.ceil(count / 2), count]) {
        await input.fill(String(Math.ceil(n / metrics.end.rows)));
        await input.press('Enter');
        await page
          .getByText(`R${n}_C${cols}`, { exact: true })
          .waitFor({ timeout: 3000 });
        for (const format of ['markdown', 'tsv']) {
          const { result, ms } = await page.evaluate((format) => {
            window.result = null;
            const button =
              format === 'markdown'
                ? document
                    .querySelector('[data-table-page]')
                    .parentElement.parentElement.querySelector(
                      ':scope > button',
                    )
                : document.querySelector('button[aria-label="Copy content"]');
            const start = performance.now();
            button.click();
            return { result: window.result, ms: performance.now() - start };
          }, format);
          if (result !== format)
            throw Error(`row ${n}: ${format} copy mismatch`);
          if (n === 1 && format === 'tsv') metrics.firstTsvMs = Math.round(ms);
        }
      }
    }
    if (errors.length) throw errors[0];
    console.log(path, metrics);
    await writeFile(
      path + '.json',
      JSON.stringify({ revision, dirty, device, count, cols, run, ...metrics }),
    );
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
