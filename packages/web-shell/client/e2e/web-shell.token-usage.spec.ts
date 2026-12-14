import { expect, test, type Locator, type Page } from './utils/test';
import type { DaemonSessionStatsStatus } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

async function resizePanel(page: Page, resize: Locator, deltaX: number) {
  const box = (await resize.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + deltaX, y, { steps: 5 });
  await page.mouse.up();
}

for (const { width, language, theme } of [
  { width: 1200, language: 'en', theme: 'light' },
  { width: 1200, language: 'zh-CN', theme: 'light' },
  { width: 1200, language: 'en', theme: 'dark' },
  { width: 1200, language: 'ar', theme: 'light' },
  { width: 390, language: 'en', theme: 'light' },
  { width: 390, language: 'zh-CN', theme: 'light' },
  { width: 390, language: 'zh-CN', theme: 'dark' },
]) {
  test.describe(`token usage ${width}px ${language} ${theme}`, () => {
    test.use({ hasTouch: width === 390, timezoneId: 'UTC' });
    test(`token usage disclosure ${width}px ${language} ${theme} @smoke`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 960 });
      await page.clock.setFixedTime(new Date('2026-10-20T11:49:29Z'));
      await page.addInitScript(
        ({ language, theme }) => {
          localStorage.setItem('qwen-code-web-shell-language', language);
          localStorage.setItem('qwen-code-web-shell-theme', theme);
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            get: () => 'hidden',
          });
        },
        { language, theme },
      );
      const scenario = createWebShellDaemonScenario({
        currentModel: 'qwen3.8-flash',
      });
      const daemon = await installMockDaemon(page, scenario, {
        baseURL: String(testInfo.project.use.baseURL),
      });
      const metrics = (
        prompt: number,
        candidates: number,
        cached: number,
        totalErrors = 0,
        totalLatencyMs = 2404500,
      ) => ({
        api: { totalRequests: 105, totalErrors, totalLatencyMs },
        tokens: {
          prompt,
          candidates,
          total: prompt + candidates,
          cached,
          thoughts: Math.floor(candidates / 2),
        },
      });
      const tool = (count: number, durationMs: number, fail = 0) => ({
        count,
        success: count - fail,
        fail,
        durationMs,
        decisions: { accept: 0, reject: 0, modify: 0, auto_accept: count },
      });
      const at = (minute: number) =>
        Date.UTC(2026, 9, 20, 11, 20) + minute * 60_000;
      // Deterministic per-request timing: a wobble around `speed` tok/s.
      const timeline = (count: number, speed: number, ttftMs: number) =>
        Array.from({ length: count }, (_, index) => {
          const generationMs = 2_000 + (index % 5) * 300;
          const sampleTtftMs = ttftMs + (index % 4) * 150;
          const rate = speed * (1 + 0.25 * Math.sin(index * 1.7));
          return {
            at: at((index * 24) / count),
            ttftMs: sampleTtftMs,
            generationMs,
            outputTokens: Math.round(
              (rate * (sampleTtftMs + generationMs)) / 1000,
            ),
          };
        });
      const stats: DaemonSessionStatsStatus = {
        v: 1,
        sessionId: scenario.sessionId,
        workspaceCwd: scenario.workspaceCwd,
        sessionStartTimeMs: 1000,
        durationMs: 42000,
        promptCount: 2,
        models: {
          'qwen3.8-flash': {
            ...metrics(14000000, 250000, 12320000),
            generation: {
              timedRequests: 4,
              totalTtftMs: 4800,
              totalGenerationDurationMs: 2000,
              totalThroughputOutputTokens: 7480,
              totalTimedGenerationDurationMs: 2000,
              totalOutputSpeedTokens: 7480,
              totalOutputSpeedDurationMs: 6800,
            },
          },
          'qwen3.8-max-0902': {
            ...metrics(3000000, 750000, 2700000, 7, 600000),
            timingSamples: timeline(24, 62, 1100),
            failures: {
              byKind: { '429': 5, timeout: 2 },
              recent: [9, 9.5, 10, 10.4, 11, 17, 19].map((minute, index) => ({
                at: at(minute),
                kind: index < 5 ? '429' : 'timeout',
              })),
            },
          },
          'gpt-6.1-sol': {
            ...metrics(500000, 100000, 490000, 0, 120000),
            timingSamples: timeline(16, 148, 450),
          },
          'gpt-5.6-sol': metrics(300000, 100000, 294000, 0, 60000),
          'bailian/kimi-k3-with-a-very-long-model-name-for-layout': metrics(
            900000,
            90000,
            720000,
            0,
            90000,
          ),
        },
        tools: {
          totalCalls: 41,
          totalSuccess: 39,
          totalFail: 2,
          totalDurationMs: 1863000,
          byName: {
            run_shell_command: tool(14, 1200000),
            web_fetch: tool(2, 36000, 1),
            read_file: tool(22, 18000),
            agent: {
              ...tool(2, 600000, 1),
              // A 2m external call and a native call without overlap timing.
              timing: { attributedMs: 120000, overlapMs: 0 },
            },
            exec: {
              ...tool(1, 9000),
              // Five seconds of Shell work is recorded under Shell above.
              timing: { attributedMs: 4000, overlapMs: 5000 },
            },
          },
        },
        files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
        sources: [
          {
            id: 'invocation-extractor-one',
            type: 'general-purpose',
            name: 'Review tests e2e and docs',
            tokens: metrics(500000, 5000, 350000).tokens,
          },
          {
            id: 'invocation-extractor-two',
            type: 'managed-auto-memory-extractor',
            name: 'managed-auto-memory-extractor',
            tokens: metrics(250000, 2500, 200000).tokens,
          },
          {
            id: 'invocation-dreamer-one',
            type: 'managed-auto-memory-dreamer',
            name: 'managed-auto-memory-dreamer',
            tokens: metrics(100000, 1000, 80000).tokens,
          },
        ],
      };
      let reads = 0;
      await page.route('**/session/*/stats', (route) => {
        reads++;
        return route.fulfill({ json: stats });
      });
      await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
      const connection = await daemon.sse.waitForConnection(scenario.sessionId);
      await daemon.sendEvent(
        replayCompleteEvent({
          sessionId: connection.sessionId,
          replayedCount: 0,
        }),
      );
      const zh = language === 'zh-CN';
      const ar = language === 'ar';
      if (width === 390) {
        await page
          .getByTestId('chat-context-header')
          .getByRole('button', { name: zh ? '更多操作' : 'More actions' })
          .tap();
      }
      await page
        .getByRole(width === 390 ? 'menuitem' : 'button', {
          name: ar
            ? 'استخدام الجلسة ووقتها'
            : zh
              ? '会话用量与耗时'
              : 'Session usage and time',
          exact: true,
        })
        .click();
      const panel = page.getByTestId('token-usage-panel');
      const resize = page.locator(
        '[role="separator"][aria-orientation="vertical"][aria-valuenow]',
      );
      if (ar) {
        const tools = panel.getByTestId('token-usage-tools');
        const summary = tools.locator(':scope > summary > span');
        await expect(tools).toHaveJSProperty('open', false);
        await expect(summary).toHaveCSS('direction', 'rtl');
        await expect(summary).toHaveText(
          'عدد الاستدعاءات 41 · الاستدعاءات غير الناجحة 2',
        );
        const initialWidth = Number(await resize.getAttribute('aria-valuenow'));
        const minWidth = Number(await resize.getAttribute('aria-valuemin'));
        await resizePanel(page, resize, minWidth - initialWidth);
        await expect(resize).toHaveAttribute('aria-valuenow', String(minWidth));
        const overflow = (element: Locator) =>
          element.evaluate((node) => node.scrollWidth - node.clientWidth);
        await expect.poll(() => overflow(summary)).toBeLessThanOrEqual(1);
        await tools.locator(':scope > summary').click();
        const fetchCaption = tools.locator(
          '[title="web_fetch"] [title] + span',
        );
        await expect(fetchCaption).toBeVisible();
        await expect(fetchCaption).toHaveText(
          'المتوسط 18.0s · الاستدعاءات غير الناجحة 1',
        );
        await expect.poll(() => overflow(fetchCaption)).toBeLessThanOrEqual(1);
        return;
      }
      const hero = panel.getByTestId('token-usage-hero');
      // Include measured external agent and exec time; identify partial coverage.
      await expect(hero).toHaveText(
        zh
          ? '总 Token19.99M缓存命中88.4%已归类耗时1h 17m 32s输出速度1100.0 tok/s首 token1.2s'
          : 'Total tokens19.99MCache hit88.4%Attributed time1h 17m 32sOutput speed1100.0 tok/sFirst token1.2s',
      );
      await expect(hero.locator('[data-level]')).toHaveCount(0);
      const checkHeroOverflow = async () => {
        const clipped = await hero
          .locator('dd')
          .evaluateAll((elements) =>
            elements
              .filter((element) => element.scrollWidth > element.clientWidth)
              .map((element) => element.textContent),
          );
        expect(clipped).toEqual([]);
      };
      await checkHeroOverflow();
      const checkContrast = async (
        target: Locator,
        property: 'color' | 'outlineColor',
        minimum = 3,
      ) => {
        const contrast = await target.evaluate((element, property) => {
          const context = document.createElement('canvas').getContext('2d')!;
          const rgba = (color: string) => {
            context.clearRect(0, 0, 1, 1);
            context.fillStyle = color;
            context.fillRect(0, 0, 1, 1);
            return Array.from(context.getImageData(0, 0, 1, 1).data);
          };
          let surface = element.parentElement;
          while (
            surface &&
            rgba(getComputedStyle(surface).backgroundColor)[3] === 0
          ) {
            surface = surface.parentElement;
          }
          if (!surface) throw new Error('Missing adjacent background');
          const luminance = (color: number[]) =>
            color.slice(0, 3).reduce((sum, channel, index) => {
              const value = channel / 255;
              const linear =
                value <= 0.04045
                  ? value / 12.92
                  : ((value + 0.055) / 1.055) ** 2.4;
              return sum + linear * [0.2126, 0.7152, 0.0722][index];
            }, 0);
          const foreground = luminance(
            rgba(getComputedStyle(element)[property]),
          );
          const background = luminance(
            rgba(getComputedStyle(surface).backgroundColor),
          );
          return (
            (Math.max(foreground, background) + 0.05) /
            (Math.min(foreground, background) + 0.05)
          );
        }, property);
        expect(contrast).toBeGreaterThanOrEqual(minimum);
      };
      for (const text of await hero.locator('dt, dd').all()) {
        await checkContrast(text, 'color', 4.5);
      }
      const overviewPath = testInfo.outputPath(
        `token-usage-${width}-${language}-${theme}.png`,
      );
      await page.screenshot({
        path: overviewPath,
        fullPage: true,
        animations: 'disabled',
      });
      await testInfo.attach('Usage & Time overview (simulated daemon)', {
        path: overviewPath,
        contentType: 'image/png',
      });

      const rowCells = (rows: Locator) =>
        rows.evaluateAll((elements) =>
          elements.map((row) => {
            const head = row.querySelector(':scope > summary, :scope > div')!;
            const [, name, value, share] = Array.from(head.children);
            return [
              row.getAttribute('title'),
              name!.children[1]?.textContent ?? null,
              value!.textContent,
              share!.textContent,
            ];
          }),
        );
      const swatchColors = (rows: Locator) =>
        rows.evaluateAll((elements) =>
          Object.fromEntries(
            elements.map((row) => [
              row.getAttribute('title') ??
                row.querySelector('[title]')!.getAttribute('title'),
              getComputedStyle(row.querySelector('span')!).backgroundColor,
            ]),
          ),
        );

      // Trend and Tokens start open; a closed board still summarizes itself.
      const boards = panel.locator('details[data-testid^="token-usage-"]', {
        has: page.locator(':scope > summary > h3'),
      });
      await expect(boards).toHaveCount(5);
      expect(
        await boards.evaluateAll((nodes) =>
          nodes.map((node) => (node as HTMLDetailsElement).open),
        ),
      ).toEqual([true, true, false, false, false]);
      const time = panel.getByTestId('token-usage-time');
      const timeSummary = time.locator(':scope > summary');
      const timeShares = timeSummary.getByText(
        zh ? 'API 70.4% · 工具 29.6%' : 'API 70.4% · Tools 29.6%',
        { exact: true },
      );
      await expect(timeShares).toBeVisible();
      await checkContrast(timeShares, 'color', 4.5);
      await expect(
        panel
          .getByTestId('token-usage-performance')
          .locator(':scope > summary'),
      ).toContainText(zh ? '5 个 · 518/525' : '5 models · 518/525');
      for (const id of ['time', 'performance', 'tools']) {
        await panel
          .getByTestId(`token-usage-${id}`)
          .locator(':scope > summary')
          .click();
      }
      const tokens = panel.getByTestId('token-usage-tokens');
      await expect(
        tokens.getByText(zh ? '输入：18.7M' : 'Input: 18.7M', { exact: true }),
      ).toBeVisible();
      await expect(tokens.locator('li')).toHaveText(
        zh
          ? [
              '缓存：16.52M（88.4%）',
              '未命中输入：2.18M',
              '输出：1.29M（思考 645K）',
            ]
          : [
              'Cache: 16.52M (88.4%)',
              'Uncached input: 2.18M',
              'Output: 1.29M (reasoning 645K)',
            ],
      );
      const tokenRows = tokens.locator('ul + div > *');
      expect(await rowCells(tokenRows)).toEqual([
        ['qwen3.8-flash', zh ? '缓存 88.0%' : 'cache 88.0%', '14.25M', '71.3%'],
        [
          'qwen3.8-max-0902',
          zh ? '缓存 90.0%' : 'cache 90.0%',
          '3.75M',
          '18.8%',
        ],
        [
          'bailian/kimi-k3-with-a-very-long-model-name-for-layout',
          zh ? '缓存 80.0%' : 'cache 80.0%',
          '990K',
          '5.0%',
        ],
        ['gpt-6.1-sol', zh ? '缓存 98.0%' : 'cache 98.0%', '600K', '3.0%'],
        ['gpt-5.6-sol', zh ? '缓存 98.0%' : 'cache 98.0%', '400K', '2.0%'],
      ]);
      const modelColors = await swatchColors(tokenRows);
      expect(new Set(Object.values(modelColors)).size).toBe(5);
      const flashRow = tokens.locator('details[title="qwen3.8-flash"]');
      const flashDetail = flashRow.locator('dl');
      await expect(flashDetail).toBeHidden();
      await flashRow.locator('summary').click();
      await expect(flashDetail.locator('dd')).toHaveText([
        zh ? '14M（缓存率：88.0%）' : '14M (cache rate: 88.0%)',
        '12.32M',
        '250K',
        '125K',
      ]);
      await checkContrast(flashDetail.locator('dt').first(), 'color', 4.5);
      await flashRow.locator('summary').click();
      const longName = tokenRows
        .nth(2)
        .locator(
          'span[title="bailian/kimi-k3-with-a-very-long-model-name-for-layout"]',
        );
      await expect(longName).toHaveCSS('white-space', 'nowrap');
      await expect(longName).toHaveCSS('text-overflow', 'ellipsis');
      for (const caption of await tokenRows
        .locator(
          'summary > span:nth-child(2) > span:nth-child(2), summary > span:nth-child(4)',
        )
        .all()) {
        await checkContrast(caption, 'color', 4.5);
      }
      for (const item of await tokens.locator('li').all()) {
        await checkContrast(item, 'color', 4.5);
      }

      await expect(timeShares).toBeHidden();
      await expect(time.locator(':scope > div > ul > li')).toHaveText(
        zh
          ? ['API 54m 34s · 70.4%', '工具 22m 58s · 29.6%']
          : ['API 54m 34s · 70.4%', 'Tools 22m 58s · 29.6%'],
      );
      const timeRows = time.locator('ul + div > *');
      expect(await rowCells(timeRows)).toEqual([
        [
          'qwen3.8-flash',
          zh ? 'API · 105 次' : 'API · 105 requests',
          '40m 4s',
          '51.7%',
        ],
        ['run_shell_command', zh ? '14 次' : '14 calls', '20m', '25.8%'],
        [
          'qwen3.8-max-0902',
          zh ? 'API · 105 次' : 'API · 105 requests',
          '10m',
          '12.9%',
        ],
        [
          'gpt-6.1-sol',
          zh ? 'API · 105 次' : 'API · 105 requests',
          '2m',
          '2.6%',
        ],
        [
          'agent',
          zh ? '2 次 · 1 次未成功' : '2 calls · 1 unsuccessful',
          '2m',
          '2.6%',
        ],
      ]);
      // A model keeps its color across the token and time rows.
      const timeColors = await swatchColors(timeRows);
      for (const [name, color] of Object.entries(timeColors)) {
        if (name in modelColors) expect(color).toBe(modelColors[name]);
      }
      const shellSwatch = timeRows.nth(1).locator('summary > span').first();
      await expect(shellSwatch).toHaveCSS('border-radius', '2px');
      const more = time.locator('button[aria-expanded]');
      await expect(more).toHaveText(
        zh ? '显示其余 5 项 · 3m 28s' : 'Show 5 more · 3m 28s',
      );
      await expect(more).toHaveAttribute('aria-expanded', 'false');
      await more.click();
      await expect(more).toHaveText(zh ? '收起' : 'Show fewer');
      await expect(timeRows).toHaveCount(10);
      const execRow = time.locator('details[title="exec"]');
      expect(await rowCells(execRow)).toEqual([
        ['exec', zh ? '1 次' : '1 call', '4.0s', '0.1%'],
      ]);
      const fetchRow = time.locator('details[title="web_fetch"]');
      await expect(fetchRow.locator('summary')).toContainText(
        zh ? '2 次 · 1 次未成功' : '2 calls · 1 unsuccessful',
      );
      await checkContrast(
        fetchRow.getByText(zh ? '1 次未成功' : '1 unsuccessful'),
        'color',
        4.5,
      );
      await fetchRow.locator('summary').click();
      await expect(fetchRow.locator('summary + div')).toHaveText(
        zh
          ? 'web_fetch · 平均 18.0s · 成功 1/2'
          : 'web_fetch · avg 18.0s · 1/2 succeeded',
      );
      const approvalNote = time.locator(':scope > div > p');
      await expect(approvalNote).toHaveText(
        zh
          ? '工具耗时包含等待审批的时间。'
          : 'Tool durations include time spent waiting for approval.',
      );
      await checkContrast(approvalNote, 'color', 4.5);
      const excluded = time.getByTestId('token-usage-excluded-time');
      const excludedSummary = excluded.locator('summary');
      await expect(excludedSummary).toHaveText(
        zh ? '未计入的工具耗时' : 'Excluded tool time',
      );
      await expect(excluded.locator('ul')).toBeHidden();
      await excludedSummary.click();
      const agentDiagnostic = excluded.locator('li').filter({
        hasText: zh
          ? 'agent · 全程平均 5m · 成功 1/2'
          : 'agent · 5m average per full call · 1/2 succeeded',
      });
      await expect(agentDiagnostic).toContainText(
        zh ? '未归类：8m' : 'Unallocated: 8m',
      );
      const execDiagnostic = excluded.locator('li').filter({
        hasText: zh
          ? 'exec · 全程平均 9.0s · 成功 1/1'
          : 'exec · 9.0s average per full call · 1/1 succeeded',
      });
      await expect(execDiagnostic).toContainText(
        zh ? '重叠：5.0s' : 'Overlap: 5.0s',
      );

      const performance = panel.getByTestId('token-usage-performance');
      const flash = performance
        .locator('[data-color]')
        .filter({ has: page.locator('[title="qwen3.8-flash"]') });
      const timing = zh
        ? [
            ['输出速度', '1100.0 tok/s'],
            ['首 token', '1.2s'],
            ['生成', '500ms'],
            ['平均延迟', '22.9s'],
          ]
        : [
            ['Output speed', '1100.0 tok/s'],
            ['First token', '1.2s'],
            ['Generation', '500ms'],
            ['Avg latency', '22.9s'],
          ];
      const timingGrid = flash.locator('dl');
      await expect(timingGrid.locator('dt')).toHaveText(
        timing.map(([label]) => label),
      );
      await expect(timingGrid.locator('dd')).toHaveText(
        timing.map(([, value]) => value),
      );
      await expect(flash.locator('[data-level]')).toHaveText('105/105');
      const checkTimingOverflow = async () => {
        for (const text of await timingGrid.locator('dt, dd').all()) {
          await expect(text).toBeVisible();
          await expect(text).toHaveCSS('white-space', 'nowrap');
          const clipped = await text.evaluate(
            (element) => element.scrollWidth > element.clientWidth,
          );
          if (clipped) {
            await expect(text).toHaveAttribute(
              'title',
              (await text.textContent())!,
            );
          }
        }
      };
      await checkTimingOverflow();
      for (const label of await timingGrid.locator('dt').all()) {
        await checkContrast(label, 'color', 4.5);
      }
      const maxCard = performance
        .locator('[data-color]')
        .filter({ has: page.locator('[title="qwen3.8-max-0902"]') });
      await expect(maxCard.locator('dl dt')).toHaveText([
        zh ? '平均延迟' : 'Avg latency',
      ]);
      await expect(maxCard.locator('[data-level]')).toHaveAttribute(
        'data-level',
        'warning',
      );
      await expect(maxCard.locator('[data-level]')).toHaveText('98/105');
      await expect(maxCard).toContainText(
        zh ? '失败：429 ×5 · timeout ×2' : 'Failed: 429 ×5 · timeout ×2',
      );
      for (const outcome of await panel.locator('span[data-level]').all()) {
        await checkContrast(outcome, 'color', 4.5);
      }
      const cardColors = await performance
        .locator('[data-color]')
        .evaluateAll((elements) =>
          Object.fromEntries(
            elements.map((card) => [
              card.querySelector('[title]')!.getAttribute('title'),
              getComputedStyle(card.querySelector('span')!).backgroundColor,
            ]),
          ),
        );
      expect(cardColors).toEqual(modelColors);

      const speedBoard = panel.getByTestId('token-usage-speed');
      const speedDetails = speedBoard.locator(':scope > summary');
      await expect(speedDetails).toContainText(
        zh ? '44 次计时请求' : '44 timed requests',
      );
      await expect(panel.getByTestId('token-usage-trend')).toBeVisible();
      await speedDetails.click();
      await expect(panel.getByTestId('token-usage-trend')).toHaveCount(0);
      await expect(panel.getByTestId('token-usage-speed-spread')).toHaveCount(
        0,
      );
      await speedDetails.click();
      const trend = panel.getByTestId('token-usage-trend');
      const charts = trend.locator('svg[role="img"]');
      await expect(charts).toHaveCount(2);
      await expect(charts.first().locator('circle')).toHaveCount(40);
      await expect(
        charts.last().locator('path:not([data-share-color])'),
      ).toHaveCount(7);
      const trendColors = await charts
        .first()
        .locator('path[data-share-color]')
        .evaluateAll((paths) =>
          paths.map((path) => getComputedStyle(path).stroke),
        );
      expect(trendColors).toEqual([
        modelColors['qwen3.8-max-0902'],
        modelColors['gpt-6.1-sol'],
      ]);
      const spread = speedBoard
        .locator('[data-share-color]', {
          has: page.locator('[title="qwen3.8-max-0902"]'),
        })
        .getByTestId('token-usage-speed-spread');
      await expect(spread).toContainText('tok/s');
      expect(
        await spread.evaluate(
          (element) =>
            getComputedStyle(element.firstElementChild!, '::before')
              .backgroundColor,
        ),
      ).not.toBe('rgba(0, 0, 0, 0)');
      const firstDot = charts.first().locator('circle').first();
      if (width === 390) await firstDot.tap({ force: true });
      else await firstDot.hover({ force: true });
      const trendTip = trend.getByRole('tooltip');
      await expect(trendTip).toBeVisible();
      const firstModel = trendTip
        .locator('div[data-share-color]')
        .filter({ hasText: 'qwen3.8-max-0902' });
      await expect(firstModel).toContainText('n=1');
      await expect(firstModel).toContainText('61.9 tok/s');
      await expect(charts.locator('line[x1="5"][y1="0"]')).toHaveCount(2);
      await page.mouse.move(0, 0);
      await trend
        .getByRole('button', { name: zh ? '生成速度' : 'Generation speed' })
        .click();
      await expect(charts.first()).toHaveAccessibleName(
        zh ? '生成速度' : 'Generation speed',
      );
      await expect(charts.last()).toHaveAccessibleName(/TTFT/);
      const cursor = trend.getByRole('slider');
      await cursor.press('Home');
      await expect(cursor).toHaveAttribute('aria-valuenow', '1');
      await cursor.press('ArrowRight');
      await expect(charts.locator('line[x1="15"][y1="0"]')).toHaveCount(2);
      await trend.getByRole('button', { name: '5m', exact: true }).click();
      await expect(trendTip).toHaveCount(0);
      await expect(charts.first().locator('circle')).toHaveCount(8);
      await trend
        .getByRole('button', { name: zh ? '全部' : 'All', exact: true })
        .click();
      await expect(charts.first().locator('circle')).toHaveCount(40);

      const toggle = tokens.locator('[role="group"]');
      await toggle
        .getByRole('button', { name: zh ? '按agent' : 'By agent', exact: true })
        .click();
      await expect(
        toggle.getByRole('button', {
          name: zh ? '按agent' : 'By agent',
          exact: true,
        }),
      ).toHaveAttribute('aria-pressed', 'true');
      const agentRows = tokens.locator('ul + div > *');
      expect(await rowCells(agentRows)).toEqual([
        [zh ? '主Agent' : 'Main Agent', null, '19.13M', '95.7%'],
        [
          'invocation-extractor-one',
          zh ? '通用' : 'General-purpose',
          '505K',
          '2.5%',
        ],
        ['invocation-extractor-two', null, '252.5K', '1.3%'],
        ['invocation-dreamer-one', null, '101K', '0.5%'],
      ]);
      const mainAgent = tokens.locator('[data-main-agent]');
      await mainAgent.locator('summary').click();
      await expect(mainAgent.locator('dd')).toHaveText([
        zh ? '17.85M（缓存率：89.0%）' : '17.85M (cache rate: 89.0%)',
        '15.89M',
        '1.28M',
        '640.8K',
      ]);
      const expandedPath = testInfo.outputPath(
        `token-usage-expanded-${width}-${language}-${theme}.png`,
      );
      await page.screenshot({
        path: expandedPath,
        fullPage: true,
        animations: 'disabled',
      });
      await testInfo.attach('Usage & Time expanded (simulated daemon)', {
        path: expandedPath,
        contentType: 'image/png',
      });

      const headings = panel.locator('details > summary > h3');
      await expect(headings).toHaveText(
        zh
          ? ['速度趋势', 'Token', '耗时', '模型', '工具']
          : ['Speed trend', 'Tokens', 'Time', 'Models', 'Tools'],
      );
      for (const heading of await headings.all()) {
        await checkContrast(heading, 'color', 4.5);
      }
      const refresh = panel.getByRole('button', {
        name: zh ? '刷新' : 'Refresh',
        exact: true,
      });
      await page.keyboard.press('Tab');
      for (const target of [
        refresh,
        toggle.getByRole('button').first(),
        mainAgent.locator('summary'),
        more,
        excludedSummary,
        speedDetails,
      ]) {
        await target.focus();
        expect(
          await target.evaluate(
            (element) =>
              element.matches(':focus-visible') &&
              getComputedStyle(element).outlineStyle !== 'none',
          ),
        ).toBe(true);
        await checkContrast(target, 'outlineColor');
        await target.blur();
      }

      const fits = () =>
        panel.evaluate(
          (element) => element.scrollWidth <= element.clientWidth + 1,
        );
      expect(await fits()).toBe(true);
      if (width === 1200) {
        const initialWidth = Number(await resize.getAttribute('aria-valuenow'));
        const minWidth = Number(await resize.getAttribute('aria-valuemin'));
        for (const targetWidth of [minWidth, initialWidth]) {
          const currentWidth = Number(
            await resize.getAttribute('aria-valuenow'),
          );
          await resizePanel(page, resize, currentWidth - targetWidth);
          await expect(resize).toHaveAttribute(
            'aria-valuenow',
            String(targetWidth),
          );
          expect(await fits()).toBe(true);
          await checkHeroOverflow();
          await checkTimingOverflow();
          if (targetWidth === minWidth) {
            const minPath = testInfo.outputPath(
              `token-usage-min-${language}-${theme}.png`,
            );
            await page.screenshot({ path: minPath, animations: 'disabled' });
            await testInfo.attach('Usage & Time at the minimum width', {
              path: minPath,
              contentType: 'image/png',
            });
          }
        }
      }

      expect(await page.evaluate(() => document.visibilityState)).toBe(
        'hidden',
      );
      const oldTokens = stats.models['qwen3.8-flash']!.tokens;
      stats.models['qwen3.8-flash']!.tokens = {
        ...oldTokens,
        prompt: 15000000,
        total: 15250000,
      };
      const before = reads;
      await refresh.click();
      await expect.poll(() => reads).toBe(before + 1);
      await toggle
        .getByRole('button', { name: zh ? '按模型' : 'By model', exact: true })
        .click();
      expect((await rowCells(tokenRows))[0]).toEqual([
        'qwen3.8-flash',
        zh ? '缓存 82.1%' : 'cache 82.1%',
        '15.25M',
        '72.7%',
      ]);
      await expect(hero).toContainText('20.99M');
      await expect(
        tokens.getByText(zh ? '输入：19.7M' : 'Input: 19.7M', { exact: true }),
      ).toBeVisible();
    });
  });
}
