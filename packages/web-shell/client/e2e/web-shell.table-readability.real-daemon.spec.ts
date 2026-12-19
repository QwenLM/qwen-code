import { expect, test, type Page } from './utils/test';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRealDaemon } from './utils/real-daemon-server';

// Local real-daemon rig: spawns a real `qwen serve` child process, which CI
// visual lanes do not provide; skip there like the other real-server legs.
test.skip(!!process.env.CI, 'local real-daemon rig, not available in CI');
test.skip(
  !existsSync(
    resolve(
      fileURLToPath(import.meta.url),
      '../../../../../packages/cli/dist/index.js',
    ),
  ),
  'cli dist not built; run npm run build first',
);

const TEXT_55 = 'Fifty-five character summary that wraps in narrow cells';
const TEXT_65 =
  'Sixty-five character summary that used to collapse to a single ln';
const LONG =
  'Root cause: the incremental index reader retried full directory scans whenever sidecar mtime drifted across concurrent workers. Mitigation: reuse the cached manifest digest and only re-stat changed inodes. Verification: p95 cold restore dropped from 1.2 s to 450 µs across 1,200 sessions without changing wire output.';
const MARKDOWN = [
  '## Real Daemon Benchmark',
  '',
  '| Case | Latency | Payload | Speedup | Explicit Left | Description |',
  '| --- | --- | --- | --- | :--- | --- |',
  `| cold-start | 1.2 s | 1.5 MB | 1.5x | 1.2 s | ${TEXT_55} |`,
  `| warm-cache | 900 ms | 120 KB | 2.5x | 900 ms | ${TEXT_65} |`,
  `| hot-path | 450 µs | 512 B | 4.0x | 450 µs | ${LONG} |`,
].join('\n');

async function openTableSession(
  page: Page,
  daemon: {
    baseUrl: string;
    sessionId: string;
  },
) {
  await page.goto(
    `${daemon.baseUrl}/session/${daemon.sessionId}?theme=light&lang=en`,
    { timeout: 60000 },
  );
  await expect(
    page.getByRole('heading', { name: 'Real Daemon Benchmark' }),
  ).toBeVisible({ timeout: 60000 });
}

test.describe('real daemon + real browser table readability', () => {
  // Cold daemon boot + REST turn + browser render can exceed the default 60 s.
  test.setTimeout(240_000);
  test('serves clamping, numeric alignment, unit sorting, stats and cell dialog from a real serve process', async ({
    page,
  }) => {
    const daemon = await startRealDaemon({ markdown: MARKDOWN, port: 5295 });
    try {
      await page.setViewportSize({ width: 1280, height: 900 });
      await openTableSession(page, daemon);
      const shell = page.locator('[data-selection-copy-table]').first();
      await expect(shell).toBeVisible({ timeout: 30000 });
      await page.getByRole('button', { name: 'Collapse text' }).click();

      const clamp = await shell.evaluate((root) => {
        const el = (row: number) =>
          root.querySelector(
            `td[data-row-index="${row}"][data-column-index="5"] [data-overflow-tooltip="cell"]`,
          )!;
        const a = el(0);
        const b = el(1);
        const c = el(2);
        const cell = root.querySelector(
          'td[data-row-index="0"][data-column-index="1"]',
        )!;
        const explicit = root.querySelector(
          'td[data-row-index="0"][data-column-index="4"]',
        )!;
        return {
          h55: Math.round(a.getBoundingClientRect().height),
          h65: Math.round(b.getBoundingClientRect().height),
          clamp: getComputedStyle(c).webkitLineClamp,
          overflow: c.scrollHeight > c.clientHeight,
          tabular: getComputedStyle(cell).fontVariantNumeric,
          latencyAlign: getComputedStyle(cell).textAlign,
          explicitAlign: getComputedStyle(explicit).textAlign,
        };
      });
      expect(clamp.h65).toBeGreaterThanOrEqual(clamp.h55);
      expect(clamp.clamp).toBe('3');
      expect(clamp.overflow).toBe(true);
      expect(clamp.tabular).toContain('tabular-nums');
      expect(['end', 'right']).toContain(clamp.latencyAlign);
      expect(['start', 'left']).toContain(clamp.explicitAlign);

      await page.getByRole('button', { name: 'Sort by Latency' }).click();
      const order = await shell.locator('tbody tr').evaluateAll((rows) =>
        rows.map((r) =>
          Array.from(r.querySelectorAll('td'))
            .slice(1, 3)
            .map((c) => c.textContent?.trim())
            .join('|'),
        ),
      );
      expect(order).toEqual([
        'hot-path|450 µs',
        'warm-cache|900 ms',
        'cold-start|1.2 s',
      ]);

      const warm = shell.locator(
        'td[data-row-index="1"][data-column-index="1"]',
      );
      const cold = shell.locator(
        'td[data-row-index="2"][data-column-index="1"]',
      );
      const b1 = (await warm.boundingBox())!;
      const b2 = (await cold.boundingBox())!;
      await page.mouse.move(b1.x + b1.width / 2, b1.y + b1.height / 2);
      await page.mouse.down();
      await page.mouse.move(b2.x + b2.width / 2, b2.y + b2.height / 2);
      await page.mouse.up();
      await expect(shell).toContainText('Sum 2.1 s');
      await expect(shell).toContainText('Average 1.05 s');

      await cold.dblclick();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText('Current field value · Latency');
      const weight = await dialog.evaluate((d) => {
        const box = d.querySelector('[class*="cellDialogValue"]')!;
        return getComputedStyle(box).fontWeight;
      });
      expect(weight).toBe('400');
    } finally {
      await daemon.stop();
    }
  });

  test('opens cell details on portrait touch double-tap against the real daemon', async ({
    browser,
  }) => {
    const daemon = await startRealDaemon({ markdown: MARKDOWN, port: 5296 });
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    try {
      await openTableSession(page, daemon);
      const cell = page
        .locator('td[data-row-index="0"][data-column-index="1"]')
        .first();
      await expect(cell).toBeVisible({ timeout: 30000 });
      await cell.tap({ trial: true });
      const box = (await cell.boundingBox())!;
      // Synchronous in-page touch taps keep the double-tap gap deterministic
      // regardless of runner load.
      const prevented = await page.evaluate(
        ({ px, py }) => {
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
            return event.defaultPrevented;
          };
          fire('touchstart', [{ x: px, y: py }]);
          fire('touchend', []);
          fire('touchstart', [{ x: px, y: py }]);
          return fire('touchend', []);
        },
        { px: box.x + 5, py: box.y + 5 },
      );
      expect(prevented).toBe(true);
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText('Current field value · Latency');
    } finally {
      await context.close();
      await daemon.stop();
    }
  });
});
