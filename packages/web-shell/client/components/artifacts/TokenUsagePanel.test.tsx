// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonSessionActions,
  DaemonSessionStatsStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { TokenUsagePanel } from './TokenUsagePanel';
import type { SessionUsagePanelSnapshot } from './tokenUsageTotals';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  vi.useRealTimers();
});

function statsFixture(): DaemonSessionStatsStatus {
  return {
    v: 1,
    sessionId: 's-1',
    workspaceCwd: '/ws',
    sessionStartTimeMs: 1_000,
    durationMs: 60_000,
    promptCount: 3,
    models: {
      'qwen-plus::hybrid': {
        api: { totalRequests: 4, totalErrors: 1, totalLatencyMs: 3_200 },
        tokens: {
          prompt: 900_000,
          candidates: 300_000,
          total: 1_200_000,
          cached: 300_000,
          thoughts: 30_000,
        },
      },
      'qwen-max::auto': {
        api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 1_200 },
        tokens: {
          prompt: 100_000,
          candidates: 50_000,
          total: 150_000,
          cached: 0,
          thoughts: 10_000,
        },
      },
    },
    tools: {
      totalCalls: 10,
      totalSuccess: 9,
      totalFail: 1,
      totalDurationMs: 5_000,
      byName: {
        edit: {
          count: 7,
          success: 7,
          fail: 0,
          durationMs: 2_800,
          decisions: { accept: 5, reject: 0, modify: 1, auto_accept: 1 },
        },
        read: {
          count: 3,
          success: 2,
          fail: 1,
          durationMs: 900,
          decisions: { accept: 1, reject: 1, modify: 0, auto_accept: 1 },
        },
      },
    },
    files: { totalLinesAdded: 120, totalLinesRemoved: 30 },
    sources: [
      {
        id: 'agent-1',
        type: 'general-purpose',
        name: 'echoer',
        tokens: {
          prompt: 200_000,
          candidates: 100_000,
          total: 300_000,
          cached: 80_000,
          thoughts: 15_000,
        },
      },
      {
        id: 'agent-2',
        type: 'code-reviewer',
        name: 'review the diff',
        tokens: {
          prompt: 100_000,
          candidates: 50_000,
          total: 150_000,
          cached: 20_000,
          thoughts: 5_000,
        },
      },
    ],
  };
}

function toolStats(count: number, durationMs: number, fail = 0) {
  return {
    count,
    success: count - fail,
    fail,
    durationMs,
    decisions: { accept: 0, reject: 0, modify: 0, auto_accept: count },
  };
}

function renderPanel(
  getStats?: ReturnType<typeof vi.fn>,
  language: 'en' | 'zh-CN' = 'en',
  sessionId?: string,
): HTMLElement {
  const sessionActions = getStats
    ? ({ getStats } as unknown as DaemonSessionActions)
    : undefined;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <TokenUsagePanel
          sessionActions={sessionActions}
          sessionId={sessionId}
        />
      </I18nProvider>,
    );
  });
  return container;
}

async function renderLoaded(
  stats: SessionUsagePanelSnapshot,
  language: 'en' | 'zh-CN' = 'en',
): Promise<HTMLElement> {
  const container = renderPanel(vi.fn().mockResolvedValue(stats), language);
  await act(async () => {});
  return container;
}

function section(
  container: HTMLElement,
  name: 'hero' | 'tokens' | 'time' | 'performance' | 'tools' | 'speed',
): HTMLElement {
  return container.querySelector<HTMLElement>(
    `[data-testid="token-usage-${name}"]`,
  )!;
}

function rows(scope: Element): Element[] {
  return Array.from(scope.querySelectorAll('[data-share-color], [data-tool]'))
    .filter((node) => node.matches('details, div'))
    .filter(
      (node) => node.parentElement?.closest('[data-share-color]') == null,
    );
}

/** Name, caption, value and share as a row shows them. */
function rowCells(row: Element): Array<string | null> {
  const head = row.querySelector(':scope > summary, :scope > div')!;
  const [, name, value, share] = Array.from(head.children);
  return [
    name!.children[0]!.textContent,
    name!.children[1]?.textContent ?? null,
    value!.textContent,
    share!.textContent,
  ];
}

function rowDetails(row: Element): Array<[string, string]> {
  return Array.from(row.querySelectorAll('dl > div')).map((item) => [
    item.querySelector('dt')?.textContent ?? '',
    item.querySelector('dd')?.textContent ?? '',
  ]);
}

function legend(scope: Element): string[] {
  return Array.from(scope.querySelectorAll(':scope > div > ul > li')).map(
    (item) => item.textContent ?? '',
  );
}

async function showAgents(container: HTMLElement): Promise<Element[]> {
  const tokens = section(container, 'tokens');
  const button = Array.from(tokens.querySelectorAll('button')).find(
    (node) => node.textContent === 'By agent' || node.textContent === '按agent',
  )!;
  await act(async () => button.click());
  return rows(tokens);
}

async function openSpeedDetails(container: HTMLElement): Promise<void> {
  const board = section(container, 'speed') as HTMLDetailsElement;
  await act(async () => {
    board.open = true;
    board.dispatchEvent(new Event('toggle'));
  });
}

function speedSpread(container: HTMLElement, color: string) {
  return section(container, 'speed').querySelector(
    `[data-share-color="${color}"] [data-testid="token-usage-speed-spread"]`,
  )?.textContent;
}

function modelStats(card: Element): Array<[string, string]> {
  // The first <dl> in a model card is its always-visible API timing grid.
  return Array.from(
    card.querySelectorAll(':scope > dl:first-of-type > div'),
  ).map((row) => [
    row.querySelector('dt')?.textContent ?? '',
    row.querySelector('dd')?.textContent ?? '',
  ]);
}

describe('TokenUsagePanel', () => {
  it.each(['en', 'zh-CN'] as const)(
    'answers tokens and time in the hero in %s',
    async (language) => {
      const getStats = vi.fn().mockResolvedValue(statsFixture());
      const container = renderPanel(getStats, language);
      await act(async () => {});
      expect(getStats).toHaveBeenCalledTimes(1);
      // Time is API latency plus tool time: 4.4 s + 3.7 s. Without timed
      // requests there is no speed to show.
      expect(section(container, 'hero').textContent).toBe(
        language === 'zh-CN'
          ? '总 Token1.35M缓存命中30.0%累计耗时8.1s'
          : 'Total tokens1.35MCache hit30.0%Total time8.1s',
      );
    },
  );

  it('shows session output speed across timed models in the hero', async () => {
    const stats = statsFixture();
    stats.models['qwen-plus::hybrid'].generation = {
      timedRequests: 3,
      totalTtftMs: 3_000,
      totalGenerationDurationMs: 2_000,
      totalThroughputOutputTokens: 200,
      totalTimedGenerationDurationMs: 2_000,
      totalOutputSpeedTokens: 200,
      totalOutputSpeedDurationMs: 5_000,
    };
    stats.models['qwen-max::auto'].generation = {
      timedRequests: 1,
      totalTtftMs: 1_000,
      totalGenerationDurationMs: 2_000,
      totalThroughputOutputTokens: 400,
      totalTimedGenerationDurationMs: 2_000,
      totalOutputSpeedTokens: 400,
      totalOutputSpeedDurationMs: 3_000,
    };
    const hero = section(await renderLoaded(stats, 'zh-CN'), 'hero');
    // 600 tokens over 4 s of TTFT plus 4 s of generation; TTFT averaged
    // over 4 requests.
    expect(
      Array.from(hero.children)
        .slice(3)
        .map((figure) => figure.textContent),
    ).toEqual(['输出速度75.0 tok/s', '首 token1.0s']);
    expect(hero.querySelector('[data-level]')).toBeNull();
  });

  it('lists the boards in a fixed order with only Tokens open', async () => {
    window.localStorage.clear();
    const container = await renderLoaded(timedStats());
    const boards = Array.from(
      container.querySelectorAll<HTMLDetailsElement>('details[data-testid]'),
    ).filter((node) => node.parentElement?.closest('details') == null);
    expect(boards.map((node) => node.getAttribute('data-testid'))).toEqual([
      'token-usage-tokens',
      'token-usage-time',
      'token-usage-performance',
      'token-usage-tools',
      'token-usage-speed',
    ]);
    expect(boards.map((board) => board.open)).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(boards[1]?.querySelector(':scope > summary')?.textContent).toContain(
      'API 54.3% · Tools 45.7%',
    );
    // A closed board still says what is inside.
    expect(
      boards.map((board) => {
        const summary = board.querySelector(':scope > summary')!;
        return (
          summary.querySelector('[role="img"]')?.getAttribute('aria-label') ??
          summary.children[1]?.textContent
        );
      }),
    ).toEqual([
      'Input 1M (cache rate: 30.0%) · Output 350K',
      'API 54.3% · Tools 45.7%',
      '2 models · 4/5',
      '10 calls · 1 unsuccessful',
      '6 timed requests',
    ]);
  });

  it('remembers which boards are open', async () => {
    window.localStorage.clear();
    const first = await renderLoaded(statsFixture());
    const time = section(first, 'time') as HTMLDetailsElement;
    await act(async () => {
      time.open = true;
      time.dispatchEvent(new Event('toggle'));
    });
    const tokens = section(first, 'tokens') as HTMLDetailsElement;
    await act(async () => {
      tokens.open = false;
      tokens.dispatchEvent(new Event('toggle'));
    });
    const second = await renderLoaded(statsFixture());
    expect((section(second, 'time') as HTMLDetailsElement).open).toBe(true);
    // Closing the default-open board is remembered too.
    expect((section(second, 'tokens') as HTMLDetailsElement).open).toBe(false);
    window.localStorage.clear();
  });

  it('does not change the remembered board state when a nested row opens', async () => {
    window.localStorage.clear();
    const first = await renderLoaded(statsFixture());
    const second = await renderLoaded(statsFixture());
    const firstTokens = section(first, 'tokens') as HTMLDetailsElement;
    const secondTokens = section(second, 'tokens') as HTMLDetailsElement;
    const row = secondTokens.querySelector('details')!;
    expect(secondTokens.open).toBe(true);

    await act(async () => {
      firstTokens.open = false;
      firstTokens.dispatchEvent(new Event('toggle'));
      row.open = true;
      row.dispatchEvent(new Event('toggle'));
    });

    const reopened = await renderLoaded(statsFixture());
    expect((section(reopened, 'tokens') as HTMLDetailsElement).open).toBe(
      false,
    );
    window.localStorage.clear();
  });

  it('lists tools by how often they ran', async () => {
    const tools = section(await renderLoaded(statsFixture()), 'tools');
    expect(rows(tools).map((row) => row.getAttribute('title'))).toEqual([
      'edit',
      'read',
    ]);
    expect(rows(tools).map((row) => rowCells(row).slice(1))).toEqual([
      ['avg 400ms', '7 calls', '70.0%'],
      ['avg 300ms · 1 unsuccessful', '3 calls', '30.0%'],
    ]);
  });

  it.each(['en', 'zh-CN'] as const)(
    'splits session tokens into cache, uncached input and output in %s',
    async (language) => {
      const tokens = section(
        await renderLoaded(statsFixture(), language),
        'tokens',
      );
      const zh = language === 'zh-CN';
      expect(tokens.querySelector('h3')?.textContent).toBe(
        'Token' + (zh ? '' : 's'),
      );
      expect(
        tokens.querySelector(':scope > div > div > span')?.textContent,
      ).toBe(zh ? '输入：1M' : 'Input: 1M');
      expect(legend(tokens)).toEqual(
        zh
          ? [
              '缓存：300K（30.0%）',
              '未命中输入：700K',
              '输出：350K（思考 40K）',
            ]
          : [
              'Cache: 300K (30.0%)',
              'Uncached input: 700K',
              'Output: 350K (reasoning 40K)',
            ],
      );
      const bar = tokens.querySelector('[role="img"]')!;
      expect(bar.getAttribute('aria-label')).toBe(
        zh
          ? '输入 1M（缓存率 30.0%） · 输出 350K'
          : 'Input 1M (cache rate: 30.0%) · Output 350K',
      );
      expect(
        Array.from(bar.children).map((part) => [
          part.getAttribute('data-kind'),
          (part as HTMLElement).style.flexGrow,
        ]),
      ).toEqual([
        ['cached', '300000'],
        ['uncached', '700000'],
        ['output', '350000'],
      ]);
    },
  );

  it('lists models by tokens with details on demand', async () => {
    const stats = statsFixture();
    stats.models = Object.fromEntries(Object.entries(stats.models).reverse());
    const tokens = section(await renderLoaded(stats), 'tokens');
    const models = rows(tokens);
    // Colors follow first use, not the token ranking.
    expect(models.map((row) => row.getAttribute('data-share-color'))).toEqual([
      '1',
      '0',
    ]);
    expect(models.map(rowCells)).toEqual([
      ['qwen-plus::hybrid', 'cache 33.3%', '1.2M', '88.9%'],
      ['qwen-max::auto', 'cache 0.0%', '150K', '11.1%'],
    ]);
    expect(models.map((row) => row.getAttribute('title'))).toEqual([
      'qwen-plus::hybrid',
      'qwen-max::auto',
    ]);
    expect(models.every((row) => !(row as HTMLDetailsElement).open)).toBe(true);
    expect(rowDetails(models[0]!)).toEqual([
      ['Input', '900K (cache rate: 33.3%)'],
      ['Cache', '300K'],
      ['Total output', '300K'],
      ['Reasoning', '30K'],
    ]);
    act(() => models[0]!.querySelector('summary')!.click());
    expect((models[0] as HTMLDetailsElement).open).toBe(true);
  });

  it.each([
    { prompt: 200, cached: 100 },
    { prompt: 0, cached: 200 },
  ])(
    'sorts models by normalized total with legacy input $prompt/cache $cached',
    async ({ prompt, cached }) => {
      const stats = statsFixture();
      stats.models = {
        reported: {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
          tokens: {
            prompt: 100,
            candidates: 20,
            total: 120,
            cached: 0,
            thoughts: 5,
          },
        },
        legacy: {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
          tokens: { prompt, candidates: 30, total: 0, cached, thoughts: 10 },
        },
      };
      const tokens = section(await renderLoaded(stats), 'tokens');
      const models = rows(tokens);
      expect(models.map((row) => row.getAttribute('title'))).toEqual([
        'legacy',
        'reported',
      ]);
      expect(rowCells(models[0]!)[3]).toBe('66.7%');
      expect(legend(tokens)).toEqual([
        `Cache: ${cached} (${((cached / 300) * 100).toFixed(1)}%)`,
        `Uncached input: ${300 - cached}`,
        'Output: 60 (reasoning 15)',
      ]);
    },
  );

  it('switches the token rows to agents', async () => {
    const container = await renderLoaded(statsFixture());
    const tokens = section(container, 'tokens');
    const toggle = tokens.querySelector('[role="group"]')!;
    expect(
      Array.from(toggle.querySelectorAll('button')).map((button) => [
        button.textContent,
        button.getAttribute('aria-pressed'),
      ]),
    ).toEqual([
      ['By model', 'true'],
      ['By agent', 'false'],
    ]);
    const agents = await showAgents(container);
    expect(
      Array.from(toggle.querySelectorAll('button')).map((button) =>
        button.getAttribute('aria-pressed'),
      ),
    ).toEqual(['false', 'true']);
    expect(agents.map(rowCells)).toEqual([
      ['Main Agent', null, '900K', '66.7%'],
      ['echoer', 'General-purpose', '300K', '22.2%'],
      ['review the diff', 'code-reviewer', '150K', '11.1%'],
    ]);
    // The cache, input and output split stays the session's.
    expect(legend(tokens)[0]).toBe('Cache: 300K (30.0%)');
    expect(container.querySelector('[role="tablist"]')).toBeNull();
  });

  it('keeps individual sources sorted by normalized totals without grouping', async () => {
    const stats = statsFixture();
    stats.sources = [
      {
        ...stats.sources![0]!,
        id: 'invocation-one',
        tokens: {
          prompt: 100,
          cached: 80,
          candidates: 30,
          thoughts: 10,
          total: 130,
        },
      },
      {
        ...stats.sources![0]!,
        id: 'invocation-two',
        tokens: {
          prompt: 100,
          cached: 80,
          candidates: 30,
          thoughts: 10,
          total: 0,
        },
      },
    ];
    const container = await renderLoaded(stats);
    await showAgents(container);
    const cards = container.querySelectorAll('[data-source-id]');
    expect(cards).toHaveLength(2);
    expect(
      Array.from(cards).map((card) => card.getAttribute('data-source-id')),
    ).toEqual(['invocation-two', 'invocation-one']);
    expect(Array.from(cards).map((card) => card.getAttribute('title'))).toEqual(
      ['invocation-two', 'invocation-one'],
    );
    expect(rowCells(cards[0]!).slice(0, 2)).toEqual([
      'echoer',
      'General-purpose',
    ]);
    expect(rowDetails(cards[0]!)).toEqual([
      ['Input', '100 (cache rate: 80.0%)'],
      ['Cache', '80'],
      ['Total output', '40'],
      ['Reasoning', '10'],
    ]);
  });

  it('puts Main Agent first with the remaining session usage', async () => {
    const container = await renderLoaded(statsFixture());
    await showAgents(container);
    const main = container.querySelector('[data-main-agent]')!;
    expect(main.parentElement?.firstElementChild).toBe(main);
    expect(main.getAttribute('data-source-id')).toBeNull();
    expect(rowCells(main)[3]).toBe('66.7%');
    expect(rowDetails(main)).toEqual([
      ['Input', '700K (cache rate: 28.6%)'],
      ['Cache', '200K'],
      ['Total output', '200K'],
      ['Reasoning', '20K'],
    ]);
  });

  it('shows only Main Agent when there are no subagent calls', async () => {
    const stats = statsFixture();
    stats.sources = [];
    const container = await renderLoaded(stats, 'zh-CN');
    const agents = await showAgents(container);
    expect(agents).toHaveLength(1);
    expect(rowCells(agents[0]!)).toEqual(['主Agent', null, '1.35M', '100.0%']);
    expect(rowDetails(agents[0]!)).toEqual([
      ['输入', '1M（缓存率：30.0%）'],
      ['缓存', '300K'],
      ['总输出', '350K'],
      ['思考', '40K'],
    ]);
    expect(container.querySelectorAll('[data-source-id]')).toHaveLength(0);
  });

  it('normalizes each legacy source before deriving Main Agent', async () => {
    const stats = statsFixture();
    stats.models = {
      model: {
        api: { totalRequests: 3, totalErrors: 0, totalLatencyMs: 300 },
        tokens: {
          prompt: 100,
          candidates: 50,
          total: 160,
          cached: 40,
          thoughts: 10,
        },
      },
    };
    stats.sources = [
      {
        ...stats.sources![0]!,
        id: 'legacy',
        tokens: { prompt: 10, candidates: 5, total: 0, cached: 4, thoughts: 2 },
      },
      {
        ...stats.sources![1]!,
        id: 'reported',
        tokens: {
          prompt: 10,
          candidates: 5,
          total: 15,
          cached: 2,
          thoughts: 1,
        },
      },
    ];
    const container = await renderLoaded(stats);
    await showAgents(container);
    const main = container.querySelector('[data-main-agent]')!;
    expect(rowDetails(main).slice(0, 3)).toEqual([
      ['Input', '80 (cache rate: 42.5%)'],
      ['Cache', '34'],
      ['Total output', '48'],
    ]);
    expect(rowCells(main)[3]).toBe('80.0%');
  });

  it.each(['en', 'zh-CN'] as const)(
    'bounds and labels Main Agent details in %s',
    async (language) => {
      const stats = statsFixture();
      stats.models = {
        model: {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
          tokens: {
            prompt: 100,
            candidates: 20,
            total: 120,
            cached: 80,
            thoughts: 15,
          },
        },
      };
      stats.sources = [
        {
          ...stats.sources![0]!,
          tokens: {
            prompt: 80,
            candidates: 10,
            total: 90,
            cached: 10,
            thoughts: 1,
          },
        },
      ];
      const container = await renderLoaded(stats, language);
      await showAgents(container);
      expect(rowDetails(container.querySelector('[data-main-agent]')!)).toEqual(
        language === 'zh-CN'
          ? [
              ['输入', '20（缓存率：100.0%）'],
              ['缓存', '20'],
              ['总输出', '10'],
              ['思考', '10'],
            ]
          : [
              ['Input', '20 (cache rate: 100.0%)'],
              ['Cache', '20'],
              ['Total output', '10'],
              ['Reasoning', '10'],
            ],
      );
    },
  );

  it.each([
    {
      name: 'cached-only source',
      model: {
        prompt: 100,
        candidates: 50,
        total: 160,
        cached: 40,
        thoughts: 10,
      },
      source: { prompt: 0, candidates: 5, total: 20, cached: 12, thoughts: 1 },
      values: ['88 (cache rate: 31.8%)', '28', '52', '9'],
    },
    {
      name: 'over-reported input, cache and reasoning',
      model: {
        prompt: 100,
        candidates: 100,
        total: 200,
        cached: 20,
        thoughts: 10,
      },
      source: {
        prompt: 150,
        candidates: 5,
        total: 160,
        cached: 60,
        thoughts: 15,
      },
      values: ['0 (cache rate: 0.0%)', '0', '40', '0'],
    },
  ])(
    'normalizes and floors Main Agent for $name',
    async ({ model, source, values }) => {
      const stats = statsFixture();
      stats.models = {
        model: { ...stats.models['qwen-plus::hybrid']!, tokens: model },
      };
      stats.sources = [{ ...stats.sources![0]!, tokens: source }];
      const container = await renderLoaded(stats);
      await showAgents(container);
      expect(
        rowDetails(container.querySelector('[data-main-agent]')!).map(
          ([, value]) => value,
        ),
      ).toEqual(values);
    },
  );

  it.each([1, 2])(
    'keeps Main Agent at zero when sources account for %s times the session',
    async (factor) => {
      const stats = statsFixture();
      stats.models = {
        model: {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
          tokens: {
            prompt: 100,
            candidates: 20,
            total: 120,
            cached: 50,
            thoughts: 10,
          },
        },
      };
      stats.sources = [
        {
          ...stats.sources![0]!,
          tokens: {
            prompt: factor === 1 ? 100 : 50,
            candidates: 20 * factor,
            total: 120 * factor,
            cached: factor === 1 ? 50 : 0,
            thoughts: factor === 1 ? 10 : 0,
          },
        },
      ];
      const container = await renderLoaded(stats);
      await showAgents(container);
      const main = container.querySelector('[data-main-agent]')!;
      expect(main.parentElement?.firstElementChild).toBe(main);
      expect(rowCells(main)[3]).toBe('0.0%');
      expect(rowDetails(main).map(([, value]) => value)).toEqual([
        '0 (cache rate: 0.0%)',
        '0',
        '0',
        '0',
      ]);
      expect(main.textContent).not.toMatch(/NaN|Infinity|-/);
      if (factor === 2) {
        const source = container.querySelector('[data-source-id]')!;
        expect(rowCells(source)[3]).toBe('200.0%');
        expect(
          source.querySelector<HTMLElement>('[aria-hidden="true"] > span')
            ?.style.width,
        ).toBe('100%');
      }
    },
  );

  it('shows matching subagent name and type once', async () => {
    const stats = statsFixture();
    stats.sources = [
      'managed-auto-memory-extractor',
      'managed-auto-memory-dreamer',
    ].map((type, index) => ({
      ...stats.sources![0]!,
      type,
      name: type,
      id: `memory-${index}`,
    }));
    const container = await renderLoaded(stats, 'zh-CN');
    await showAgents(container);
    for (const [index, type] of [
      'managed-auto-memory-extractor',
      'managed-auto-memory-dreamer',
    ].entries()) {
      const row = container.querySelector(
        `[data-source-id="memory-${index}"]`,
      )!;
      expect(rowCells(row)).toEqual([type, null, '300K', '22.2%']);
      expect(rowDetails(row)).toEqual([
        ['输入', '200K（缓存率：40.0%）'],
        ['缓存', '80K'],
        ['总输出', '100K'],
        ['思考', '15K'],
      ]);
    }
  });

  it.each(['en', 'zh-CN'] as const)(
    'deduplicates localized agent names in %s',
    async (language) => {
      const stats = statsFixture();
      stats.sources = [
        {
          ...stats.sources![0]!,
          name: 'general-purpose',
          type: 'general-purpose',
        },
      ];
      const container = await renderLoaded(stats, language);
      await showAgents(container);
      expect(
        rowCells(container.querySelector('[data-source-id]')!).slice(0, 2),
      ).toEqual(
        language === 'zh-CN'
          ? ['general-purpose', '通用']
          : ['general-purpose', null],
      );
    },
  );

  it('uses zero shares and cache rates when API requests have no tokens', async () => {
    const stats = statsFixture();
    for (const model of Object.values(stats.models)) {
      model.tokens = {
        prompt: 0,
        cached: 0,
        candidates: 0,
        thoughts: 0,
        total: 0,
      };
    }
    stats.sources = stats.sources?.map((source) => ({
      ...source,
      tokens: { prompt: 0, cached: 0, candidates: 0, thoughts: 0, total: 0 },
    }));
    const container = await renderLoaded(stats);
    const model = rows(section(container, 'tokens'))[0]!;
    expect(rowCells(model).slice(1)).toEqual(['cache 0.0%', '0', '0.0%']);
    expect(legend(section(container, 'tokens'))[0]).toBe('Cache: 0 (0.0%)');
    expect(
      section(container, 'tokens').querySelector('[role="img"]')?.children,
    ).toHaveLength(0);
    await showAgents(container);
    const source = container.querySelector('[data-source-id]')!;
    expect(rowCells(source)[3]).toBe('0.0%');
    expect(rowDetails(source)[0]).toEqual(['Input', '0 (cache rate: 0.0%)']);
    expect(container.innerHTML).not.toMatch(/NaN|Infinity/);
  });

  it.each([
    { total: 130, expectedOutput: '30' },
    { total: 140, expectedOutput: '40' },
  ])(
    'shows complete input and output when total is $total',
    async ({ total, expectedOutput }) => {
      const stats = statsFixture();
      stats.models = {
        model: {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 10 },
          tokens: {
            prompt: 100,
            candidates: 30,
            total,
            cached: 80,
            thoughts: 10,
          },
        },
      };
      const container = await renderLoaded(stats);
      expect(rowDetails(rows(section(container, 'tokens'))[0]!)).toEqual([
        ['Input', '100 (cache rate: 80.0%)'],
        ['Cache', '80'],
        ['Total output', expectedOutput],
        ['Reasoning', '10'],
      ]);
    },
  );

  it('uses cached input when prompt tokens are omitted', async () => {
    const stats = statsFixture();
    const tokens = {
      prompt: 0,
      candidates: 10,
      total: 52,
      cached: 40,
      thoughts: 2,
    };
    stats.models = {
      model: {
        api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 10 },
        tokens,
      },
    };
    stats.sources = [
      {
        id: 'agent-1',
        type: 'general-purpose',
        name: 'cached-only-agent',
        tokens,
      },
    ];
    const container = await renderLoaded(stats);
    const expected = [
      ['Input', '40 (cache rate: 100.0%)'],
      ['Cache', '40'],
      ['Total output', '12'],
      ['Reasoning', '2'],
    ];
    expect(rowDetails(rows(section(container, 'tokens'))[0]!)).toEqual(
      expected,
    );
    await showAgents(container);
    expect(rowDetails(container.querySelector('[data-source-id]')!)).toEqual(
      expected,
    );
  });

  it.each([
    { candidates: 10, thoughts: 2, expected: '52', expectedOutput: '12' },
    { candidates: 10, thoughts: 20, expected: '70', expectedOutput: '30' },
  ])(
    'derives totals when a daemon omits totals ($candidates candidates, $thoughts thoughts)',
    async ({ candidates, thoughts, expected, expectedOutput }) => {
      const stats = statsFixture();
      stats.models = {
        model: {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 10 },
          tokens: {
            prompt: 40,
            candidates,
            total: 0,
            cached: 5,
            thoughts,
          },
        },
      };
      const container = await renderLoaded(stats);
      expect(section(container, 'hero').querySelector('dd')?.textContent).toBe(
        expected,
      );
      expect(rowDetails(rows(section(container, 'tokens'))[0]!)[2]).toEqual([
        'Total output',
        expectedOutput,
      ]);
    },
  );

  it('does not show a legacy reported total below input plus output', async () => {
    const stats = statsFixture();
    stats.models = {
      model: {
        api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 10 },
        tokens: {
          prompt: 100,
          candidates: 10,
          total: 90,
          cached: 20,
          thoughts: 2,
        },
      },
    };
    const container = await renderLoaded(stats);
    expect(section(container, 'hero').querySelector('dd')?.textContent).toBe(
      '110',
    );
    expect(rowDetails(rows(section(container, 'tokens'))[0]!)[2]).toEqual([
      'Total output',
      '10',
    ]);
  });

  it('promotes compact values that round into the next unit', async () => {
    const stats = statsFixture();
    stats.models = {
      qwen: {
        api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 1 },
        tokens: {
          prompt: 1,
          candidates: 999_999_998,
          total: 999_999_999,
          cached: 0,
          thoughts: 0,
        },
      },
    };
    const container = await renderLoaded(stats);

    expect(container.textContent).toContain('1B');
    expect(container.textContent).not.toContain('1000M');
  });

  it.each(['en', 'zh-CN'] as const)(
    'ranks model requests and tools together by time in %s',
    async (language) => {
      const time = section(
        await renderLoaded(statsFixture(), language),
        'time',
      );
      const zh = language === 'zh-CN';
      expect(time.querySelector('h3')?.textContent).toBe(zh ? '耗时' : 'Time');
      expect(time.querySelector(':scope > div > div > span')?.textContent).toBe(
        zh ? '累计 8.1s' : '8.1s total',
      );
      expect(legend(time)).toEqual(
        zh
          ? ['API 4.4s · 54.3%', '工具 3.7s · 45.7%']
          : ['API 4.4s · 54.3%', 'Tools 3.7s · 45.7%'],
      );
      expect(
        time.querySelector('[role="img"]')?.getAttribute('aria-label'),
      ).toBe(zh ? 'API 54.3% · 工具 45.7%' : 'API 54.3% · Tools 45.7%');
      expect(time.querySelector('p')?.textContent).toBe(
        zh
          ? '工具耗时包含等待审批的时间。'
          : 'Tool durations include time spent waiting for approval.',
      );
      const ranked = rows(time);
      expect(ranked.map((row) => row.getAttribute('title'))).toEqual([
        'qwen-plus::hybrid',
        'edit',
        'qwen-max::auto',
        'read',
      ]);
      expect(ranked.map((row) => rowCells(row).slice(1))).toEqual(
        zh
          ? [
              ['API · 4 次', '3.2s', '39.5%'],
              ['7 次', '2.8s', '34.6%'],
              ['API · 1 次', '1.2s', '14.8%'],
              ['3 次 · 1 次未成功', '900ms', '11.1%'],
            ]
          : [
              ['API · 4 requests', '3.2s', '39.5%'],
              ['7 calls', '2.8s', '34.6%'],
              ['API · 1 request', '1.2s', '14.8%'],
              ['3 calls · 1 unsuccessful', '900ms', '11.1%'],
            ],
      );
      // Models keep their color; tools share the neutral swatch.
      expect(
        ranked.map((row) =>
          row.hasAttribute('data-tool')
            ? 'tool'
            : row.getAttribute('data-share-color'),
        ),
      ).toEqual(['0', 'tool', '1', 'tool']);
      expect(ranked[0]!.tagName).toBe('DIV');
      expect(ranked[3]!.querySelector('summary + div')?.textContent).toBe(
        zh
          ? 'read · 平均 300ms · 成功 2/3'
          : 'read · avg 300ms · 2/3 succeeded',
      );
    },
  );

  it('shows localized tool names and keeps the wire name in the details', async () => {
    const stats = statsFixture();
    stats.tools.byName = {
      grep_search: toolStats(1, 20),
      glob: toolStats(1, 10),
    };
    const time = section(await renderLoaded(stats, 'zh-CN'), 'time');
    const tools = rows(time).filter((row) => row.hasAttribute('data-tool'));
    expect(tools.map((row) => rowCells(row)[0])).toEqual([
      '搜索内容',
      '查找文件',
    ]);
    expect(tools.map((row) => row.getAttribute('title'))).toEqual([
      'grep_search',
      'glob',
    ]);
    expect(tools[0]!.querySelector('summary + div')?.textContent).toBe(
      'grep_search · 平均 20ms · 成功 1/1',
    );
  });

  it('subtracts prompt-hook API time while keeping ordinary calls without timing', async () => {
    const stats = statsFixture();
    stats.tools.byName = {
      read: {
        ...toolStats(2, 3_000),
        timing: { attributedMs: 500, overlapMs: 1_000 },
      },
    };
    const time = section(await renderLoaded(stats), 'time');
    const read = rows(time).find(
      (row) => row.getAttribute('title') === 'read',
    )!;
    expect(rowCells(read).slice(1)).toEqual(['2 calls', '2.0s', '31.3%']);
    const excluded = time.querySelector(
      '[data-testid="token-usage-excluded-time"]',
    )!;
    expect(excluded.textContent).toContain('Overlap: 1.0s');
    expect(excluded.textContent).not.toContain('Unallocated:');
  });

  it('keeps unclassified wrapper time and per-tool diagnostics outside the ranked time', async () => {
    const stats = statsFixture();
    stats.tools.byName.agent = toolStats(2, 200_000, 1);
    stats.tools.byName.workflow = toolStats(1, 60_000);
    stats.tools.byName.advisor = toolStats(1, 10_000);
    stats.tools.byName.exec = toolStats(1, 4_000);
    stats.tools.byName.task = toolStats(1, 9_000);
    const container = await renderLoaded(stats);
    const time = section(container, 'time');
    expect(legend(time)).toEqual(['API 4.4s · 54.3%', 'Tools 3.7s · 45.7%']);
    expect(section(container, 'hero').textContent).toContain(
      'Attributed time8.1s',
    );
    expect(time.querySelector(':scope > div > div > span')?.textContent).toBe(
      '8.1s attributed',
    );
    expect(rows(time).map((row) => row.getAttribute('title'))).toEqual([
      'qwen-plus::hybrid',
      'edit',
      'qwen-max::auto',
      'read',
    ]);
    const excluded = time.querySelector<HTMLDetailsElement>(
      '[data-testid="token-usage-excluded-time"]',
    )!;
    expect(excluded.open).toBe(false);
    expect(excluded.querySelector('summary')?.textContent).toBe(
      'Excluded tool time',
    );
    excluded.querySelector('summary')!.click();
    expect(excluded.open).toBe(true);
    expect(excluded.querySelector('p')?.textContent).toBe(
      'Unallocated time may include work already counted elsewhere or work missing from the total.',
    );
    const diagnostics = Array.from(
      excluded.querySelectorAll('li'),
      (row) => row.textContent,
    );
    expect(diagnostics).toHaveLength(5);
    expect(diagnostics[0]).toContain('2 calls · 1 unsuccessful');
    expect(diagnostics[0]).toContain(
      'agent · 1m 40s average per full call · 1/2 succeeded',
    );
    expect(diagnostics[0]).toContain('Unallocated: 3m 20s');
    expect(diagnostics[1]).toContain(
      'workflow · 1m average per full call · 1/1 succeeded',
    );
    expect(diagnostics[2]).toContain(
      'advisor · 10.0s average per full call · 1/1 succeeded',
    );
    expect(diagnostics[3]).toContain(
      'exec · 4.0s average per full call · 1/1 succeeded',
    );
    expect(diagnostics[4]).toContain(
      'task · 9.0s average per full call · 1/1 succeeded',
    );
    expect(diagnostics[4]).toContain('Unallocated: 9.0s');
  });

  it('ranks the attributed portion of wrapper timing and discloses overlap and unallocated time', async () => {
    const stats = statsFixture();
    stats.tools.byName.exec = {
      ...toolStats(2, 4_000, 1),
      timing: { attributedMs: 2_000, overlapMs: 1_500 },
    };
    stats.tools.byName.agent = {
      ...toolStats(1, 2_000),
      timing: { attributedMs: 0, overlapMs: 2_000 },
    };
    stats.tools.byName.advisor = {
      ...toolStats(1, 1_000),
      timing: { attributedMs: 1_000, overlapMs: 0 },
    };
    const time = section(await renderLoaded(stats), 'time');
    expect(legend(time)).toEqual(['API 4.4s · 39.6%', 'Tools 6.7s · 60.4%']);
    expect(rows(time).map((row) => row.getAttribute('title'))).toEqual([
      'qwen-plus::hybrid',
      'edit',
      'exec',
      'qwen-max::auto',
      'advisor',
    ]);
    const exec = rows(time)[2]!;
    expect(rowCells(exec).slice(1)).toEqual([
      '2 calls · 1 unsuccessful',
      '2.0s',
      '18.0%',
    ]);
    expect(exec.querySelector('summary + div')?.textContent).toBe(
      'exec · 2.0s average per full call · 1/2 succeeded',
    );
    const excluded = time.querySelector(
      '[data-testid="token-usage-excluded-time"]',
    )!;
    expect(excluded.querySelector('summary')?.textContent).toBe(
      'Excluded tool time',
    );
    expect(excluded.textContent).toContain(
      'Overlapping time also appears in nested tool or API calls.',
    );
    expect(excluded.textContent).toContain('Overlap: 1.5s');
    expect(excluded.textContent).toContain('Unallocated: 500ms');
    expect(excluded.textContent).toContain(
      'agent · 2.0s average per full call · 1/1 succeeded',
    );
    expect(excluded.textContent).not.toContain('advisor');
  });

  it('shows the legacy tool total as unallocated when per-tool details are absent', async () => {
    const stats = statsFixture();
    Reflect.deleteProperty(stats.tools, 'byName');
    const time = section(await renderLoaded(stats), 'time');
    expect(legend(time)).toEqual(['API 4.4s · 100.0%', 'Tools 0s · 0.0%']);
    expect(rows(time).map((row) => row.getAttribute('title'))).toEqual([
      'qwen-plus::hybrid',
      'qwen-max::auto',
    ]);
    expect(time.querySelector(':scope > div > div > span')?.textContent).toBe(
      '4.4s attributed',
    );
    const excluded = time.querySelector(
      '[data-testid="token-usage-excluded-time"]',
    )!;
    expect(excluded.querySelector('summary')?.textContent).toBe(
      'Excluded tool time',
    );
    expect(excluded.textContent).toContain('Unallocated: 5.0s');
  });

  it('shows zero time without dividing by it', async () => {
    const stats = statsFixture();
    for (const model of Object.values(stats.models)) {
      model.api.totalLatencyMs = 0;
    }
    stats.tools.byName = {};
    const container = await renderLoaded(stats);
    const time = section(container, 'time');
    expect(legend(time)).toEqual(['API 0s · 0.0%', 'Tools 0s · 0.0%']);
    expect(time.querySelector('[role="img"]')?.children).toHaveLength(0);
    expect(section(container, 'hero').textContent).toContain('Total time0s');
    expect(container.innerHTML).not.toMatch(/NaN|Infinity/);
  });

  it('rounds the two legend shares to a combined 100 percent', async () => {
    const stats = statsFixture();
    stats.models['qwen-plus::hybrid']!.api.totalLatencyMs = 1_000;
    stats.models['qwen-max::auto']!.api.totalLatencyMs = 0;
    stats.tools.byName = { edit: toolStats(1, 15_000) };
    const time = section(await renderLoaded(stats), 'time');

    expect(legend(time)).toEqual(['API 1.0s · 6.3%', 'Tools 15.0s · 93.7%']);
    expect(time.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe(
      'API 6.3% · Tools 93.7%',
    );
  });

  it('shows the five longest time rows until asked for the rest', async () => {
    const stats = statsFixture();
    stats.tools.byName = Object.fromEntries(
      Array.from({ length: 6 }, (_, index) => [
        `tool_${index}`,
        toolStats(1, 1_000 * (index + 1)),
      ]),
    );
    const time = section(await renderLoaded(stats), 'time');
    expect(rows(time)).toHaveLength(5);
    const more = time.querySelector<HTMLButtonElement>(
      'button[aria-expanded]',
    )!;
    // Hidden: tool_1 (2 s), tool_0 (1 s) and qwen-max (1.2 s).
    expect(more.textContent).toBe('Show 3 more · 4.2s');
    expect(more.getAttribute('aria-expanded')).toBe('false');

    await act(async () => more.click());
    expect(rows(time)).toHaveLength(8);
    expect(more.textContent).toBe('Show fewer');
    expect(more.getAttribute('aria-expanded')).toBe('true');
  });

  it('splits timed model latency into first token and generation', async () => {
    const stats = statsFixture();
    stats.models['qwen-plus::hybrid'].generation = {
      timedRequests: 4,
      totalTtftMs: 4_800,
      totalGenerationDurationMs: 2_000,
      totalThroughputOutputTokens: 170,
      totalTimedGenerationDurationMs: 2_000,
      totalOutputSpeedTokens: 170,
      totalOutputSpeedDurationMs: 6_800,
    };
    stats.models['qwen-max::auto'].generation = {
      timedRequests: 1,
      totalTtftMs: 900,
      totalGenerationDurationMs: 0,
      totalThroughputOutputTokens: 0,
      totalTimedGenerationDurationMs: 0,
      totalOutputSpeedTokens: 0,
      totalOutputSpeedDurationMs: 0,
    };
    const container = await renderLoaded(stats);

    const models = container.querySelectorAll('[data-color]');
    expect(modelStats(models[0]!)).toEqual([
      ['Output speed', '25.0 tok/s'],
      ['First token', '1.2s'],
      ['Generation', '500ms'],
      ['Avg latency', '800ms'],
    ]);
    expect(modelStats(models[1]!)).toEqual([
      ['First token', '900ms'],
      ['Avg latency', '1.2s'],
    ]);
  });

  it('keeps the generation-window rate for daemons without request time', async () => {
    const stats = statsFixture();
    stats.models['qwen-plus::hybrid'].generation = {
      timedRequests: 4,
      totalTtftMs: 4_800,
      totalGenerationDurationMs: 2_000,
      totalThroughputOutputTokens: 170,
    };
    const container = await renderLoaded(stats);

    // An older daemon's sums cover different requests; its own rate is the
    // only one they support.
    expect(modelStats(container.querySelector('[data-color]')!)).toContainEqual(
      ['Output speed', '85.0 tok/s'],
    );
  });

  it('shows generation time for timed requests without reported tokens', async () => {
    const stats = statsFixture();
    stats.models['qwen-plus::hybrid'].generation = {
      timedRequests: 3,
      totalTtftMs: 3_000,
      totalGenerationDurationMs: 4_500,
      totalThroughputOutputTokens: 0,
      totalTimedGenerationDurationMs: 4_500,
      totalOutputSpeedTokens: 0,
      totalOutputSpeedDurationMs: 0,
    };
    const container = await renderLoaded(stats);

    // No usage means no rate, but the time still adds up with First token.
    expect(modelStats(container.querySelector('[data-color]')!)).toEqual([
      ['First token', '1.0s'],
      ['Generation', '1.5s'],
      ['Avg latency', '800ms'],
    ]);
  });

  it.each(['en', 'zh-CN'] as const)(
    'keeps full model timing labels and values in titles in %s',
    async (language) => {
      const stats = statsFixture();
      stats.models['qwen-plus::hybrid'].generation = {
        timedRequests: 4,
        totalTtftMs: 4_800,
        totalGenerationDurationMs: 2_000,
        totalThroughputOutputTokens: 898,
        totalTimedGenerationDurationMs: 2_000,
        totalOutputSpeedTokens: 898,
        totalOutputSpeedDurationMs: 6_800,
      };
      const container = await renderLoaded(stats, language);

      const timing = container.querySelector('[data-color] > dl')!;
      expect(timing.textContent).toContain('132.1 tok/s');
      for (const text of timing.querySelectorAll('dt, dd')) {
        expect(text.getAttribute('title')).toBe(text.textContent);
      }
    },
  );

  it('localizes the model timing grid', async () => {
    const stats = statsFixture();
    stats.models['qwen-plus::hybrid'].generation = {
      timedRequests: 2,
      totalTtftMs: 1_000,
      totalGenerationDurationMs: 4_000,
      totalThroughputOutputTokens: 300,
      totalTimedGenerationDurationMs: 4_000,
      totalOutputSpeedTokens: 300,
      totalOutputSpeedDurationMs: 5_000,
    };
    const container = await renderLoaded(stats, 'zh-CN');

    expect(
      section(container, 'performance').querySelector('h3')?.textContent,
    ).toBe('模型');
    expect(modelStats(container.querySelector('[data-color]')!)).toEqual([
      ['输出速度', '60.0 tok/s'],
      ['首 token', '500ms'],
      ['生成', '2.0s'],
      ['平均延迟', '800ms'],
    ]);
  });

  it('omits timing metrics for models without streamed timing', async () => {
    const container = await renderLoaded(statsFixture());

    expect(modelStats(container.querySelector('[data-color]')!)).toEqual([
      ['Avg latency', '800ms'],
    ]);
    expect(container.textContent).not.toContain('First token');
  });

  it.each([
    { requests: 2_000, errors: 1, rate: '99.9%', level: 'warning' },
    { requests: 10, errors: 1, rate: '90.0%', level: 'warning' },
    { requests: 10, errors: 2, rate: '80.0%', level: 'error' },
    { requests: 3, errors: 3, rate: '0.0%', level: 'error' },
    { requests: 3, errors: 0, rate: '100%', level: 'ok' },
  ])(
    'marks a model with $rate success as $level for $errors of $requests failed',
    async ({ requests, errors, level }) => {
      const stats = statsFixture();
      stats.models = {
        qwen: {
          api: {
            totalRequests: requests,
            totalErrors: errors,
            totalLatencyMs: 100,
          },
          tokens: {
            prompt: 10,
            candidates: 5,
            total: 15,
            cached: 0,
            thoughts: 0,
          },
        },
      };
      const container = await renderLoaded(stats);
      const detail =
        errors === 0
          ? `All ${requests.toLocaleString('en-US')} requests succeeded`
          : `${errors} of ${requests.toLocaleString('en-US')} requests failed`;

      const model = container.querySelector('[data-color]')!;
      const outcome = model.querySelector('[data-level]')!;
      expect(outcome.getAttribute('data-level')).toBe(level);
      expect(outcome.textContent).toBe(
        `${(requests - errors).toLocaleString('en-US')}/${requests.toLocaleString('en-US')}`,
      );
      expect(outcome.getAttribute('title')).toBe(detail);
    },
  );

  it('keeps each model color when the token ranking changes', async () => {
    vi.useFakeTimers();
    const first = statsFixture();
    const second = statsFixture();
    second.models['qwen-max::auto'].tokens = {
      prompt: 5_000_000,
      candidates: 100_000,
      total: 5_100_000,
      cached: 0,
      thoughts: 0,
    };
    const getStats = vi
      .fn()
      .mockResolvedValueOnce(first)
      .mockResolvedValue(second);
    const container = renderPanel(getStats);
    await act(async () => {});
    const colors = () =>
      Array.from(container.querySelectorAll('[data-color]')).map((card) => [
        card.querySelector('[title]')?.getAttribute('title'),
        card.getAttribute('data-color'),
      ]);
    expect(colors()).toEqual([
      ['qwen-plus::hybrid', '0'],
      ['qwen-max::auto', '1'],
    ]);

    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    await act(async () => {});

    expect(colors()).toEqual([
      ['qwen-max::auto', '1'],
      ['qwen-plus::hybrid', '0'],
    ]);
  });

  it('gives models past the sixth a shared neutral color', async () => {
    const stats = statsFixture();
    stats.models = Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => [
        `model-${index}`,
        {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
          tokens: {
            prompt: 100 * (index + 1),
            candidates: 10,
            total: 100 * (index + 1) + 10,
            cached: 0,
            thoughts: 0,
          },
        },
      ]),
    );
    const container = await renderLoaded(stats);

    expect(
      Array.from(container.querySelectorAll('[data-color]')).map((card) =>
        card.getAttribute('data-color'),
      ),
    ).toEqual(['other', 'other', '5', '4', '3', '2', '1', '0']);
    expect(
      rows(section(container, 'tokens')).map((row) =>
        row.getAttribute('data-share-color'),
      ),
    ).toEqual(['other', 'other', '5', '4', '3', '2', '1', '0']);
  });

  it('shows an empty state when no model has API calls', async () => {
    const stats = statsFixture();
    stats.models = {};
    const container = await renderLoaded(stats);
    expect(container.textContent).toContain(
      'No API calls in this session yet.',
    );
  });

  it('shows loading without reporting an empty session before the first response', () => {
    const getStats = vi.fn().mockReturnValue(new Promise(() => {}));
    const container = renderPanel(getStats);

    expect(container.textContent).toContain('Loading...');
    expect(container.textContent).not.toContain(
      'No API calls in this session yet.',
    );
  });

  it('does not render stats returned for another session', async () => {
    const getStats = vi.fn().mockResolvedValue(statsFixture());
    const container = renderPanel(getStats, 'en', 's-2');

    await act(async () => {});

    expect(container.textContent).toContain(
      'Usage is unavailable for this session.',
    );
    expect(container.textContent).not.toContain('qwen-plus::hybrid');
  });

  it('clears a previous error when retry returns another session', async () => {
    const getStats = vi
      .fn()
      .mockRejectedValueOnce(new Error('Load stats timed out'))
      .mockResolvedValueOnce(statsFixture());
    const container = renderPanel(getStats, 'en', 's-2');
    await act(async () => {});

    act(() => container.querySelector('button')!.click());
    await act(async () => {});

    expect(container.textContent).toContain(
      'Usage is unavailable for this session.',
    );
    expect(container.textContent).not.toContain('Load stats timed out');
  });

  it.each([
    'fetch failed',
    'Failed to fetch',
    'NetworkError when attempting to fetch resource',
    'Load failed',
  ])('keeps polling after transient transport error %s', async (message) => {
    vi.useFakeTimers();
    const getStats = vi
      .fn()
      .mockRejectedValueOnce(new TypeError(message))
      .mockResolvedValue(statsFixture());
    const container = renderPanel(getStats);
    await act(async () => {});

    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    await act(async () => {});
    expect(getStats).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('qwen-plus::hybrid');
  });

  it('shows unavailable when session actions are missing', () => {
    const container = renderPanel();

    expect(container.textContent).toContain(
      'Usage is unavailable for this session.',
    );
    expect(container.textContent).not.toContain('Loading...');
  });

  it('surfaces load errors with a retry action', async () => {
    const getStats = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(statsFixture());
    const container = renderPanel(getStats);
    await act(async () => {});
    expect(container.textContent).toContain('boom');
    expect(container.textContent).not.toContain(
      'No API calls in this session yet.',
    );
    const retry = container.querySelector('button');
    expect(retry).not.toBeNull();
    act(() => retry!.click());
    await act(async () => {});
    expect(getStats).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('qwen-plus::hybrid');
  });

  it('polls while open and stops after unmount', async () => {
    vi.useFakeTimers();
    const getStats = vi.fn().mockResolvedValue(statsFixture());
    renderPanel(getStats);
    await act(async () => {});
    expect(getStats).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    await act(async () => {});
    expect(getStats).toHaveBeenCalledTimes(2);
    // Unmount the active panel: the interval must be torn down.
    const { root } = mounted.pop()!;
    act(() => root.unmount());
    const calls = getStats.mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(getStats.mock.calls.length).toBe(calls);
  });

  it('does not poll while the document is hidden', async () => {
    vi.useFakeTimers();
    let visibility: DocumentVisibilityState = 'hidden';
    const visibilitySpy = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockImplementation(() => visibility);
    const getStats = vi.fn().mockResolvedValue(statsFixture());
    renderPanel(getStats);
    await act(async () => {});

    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });

    expect(getStats).toHaveBeenCalledTimes(1);
    visibility = 'visible';
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(getStats).toHaveBeenCalledTimes(2);
    visibilitySpy.mockRestore();
  });

  it('does not update state after an in-flight request is unmounted', async () => {
    let resolveStats!: (stats: DaemonSessionStatsStatus) => void;
    const getStats = vi.fn().mockReturnValue(
      new Promise<DaemonSessionStatsStatus>((resolve) => {
        resolveStats = resolve;
      }),
    );
    renderPanel(getStats);
    const { root } = mounted.pop()!;
    act(() => root.unmount());
    const now = vi.spyOn(Date, 'now');

    await act(async () => resolveStats(statsFixture()));

    expect(now).not.toHaveBeenCalled();
    now.mockRestore();
  });

  it('pauses automatic polling after an error and resumes on retry', async () => {
    vi.useFakeTimers();
    const getStats = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(statsFixture());
    const container = renderPanel(getStats);
    await act(async () => {});

    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(getStats).toHaveBeenCalledTimes(1);

    act(() => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent === 'Retry')!
        .click();
    });
    await act(async () => {});
    expect(getStats).toHaveBeenCalledTimes(2);

    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(getStats).toHaveBeenCalledTimes(3);
  });

  it('retries silently while the session reconnects', async () => {
    vi.useFakeTimers();
    const getStats = vi
      .fn()
      .mockRejectedValueOnce(new Error('Daemon session is not connected'))
      .mockResolvedValue(statsFixture());
    const container = renderPanel(getStats);
    await act(async () => {});

    expect(container.textContent).toContain('Loading...');
    expect(container.textContent).not.toContain(
      'Daemon session is not connected',
    );

    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    await act(async () => {});

    expect(getStats).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('qwen-plus::hybrid');
  });

  it('clears an existing error when the session is reconnecting', async () => {
    const getStats = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockRejectedValueOnce(new Error('Daemon session is not connected'));
    const container = renderPanel(getStats);
    await act(async () => {});
    expect(container.textContent).toContain('boom');

    act(() => container.querySelector('button')!.click());
    await act(async () => {});

    expect(container.textContent).not.toContain('boom');
    expect(container.textContent).not.toContain(
      'Daemon session is not connected',
    );
  });

  it('shows a polling error after data has already loaded', async () => {
    vi.useFakeTimers();
    const getStats = vi
      .fn()
      .mockResolvedValueOnce(statsFixture())
      .mockRejectedValueOnce(new Error('refresh failed'))
      .mockResolvedValue(statsFixture());
    const container = renderPanel(getStats);
    await act(async () => {});

    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    await act(async () => {});
    expect(container.textContent).toContain('refresh failed');

    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(getStats).toHaveBeenCalledTimes(2);

    act(() => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent === 'Retry')!
        .click();
    });
    await act(async () => {});
    expect(container.textContent).toContain('qwen-plus::hybrid');
  });

  it('keeps repeated subagent invocations distinct by id', async () => {
    const stats = statsFixture();
    stats.sources = [
      { ...stats.sources![0]!, id: 'agent-1' },
      { ...stats.sources![0]!, id: 'agent-2' },
    ];
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const container = await renderLoaded(stats);
    await showAgents(container);

    expect(container.querySelectorAll('[data-source-id]')).toHaveLength(2);
    expect(
      consoleError.mock.calls.some(([message]) =>
        String(message).includes('same key'),
      ),
    ).toBe(false);
    consoleError.mockRestore();
  });

  it('does not offer an agent view without per-agent details', async () => {
    const stats = statsFixture();
    delete stats.sources;
    const container = await renderLoaded(stats);

    expect(section(container, 'tokens').querySelector('[role="group"]')).toBe(
      null,
    );
    expect(container.textContent).not.toContain('By agent');
    expect(container.querySelector('[data-main-agent]')).toBeNull();
  });

  it('places refresh and updated time above the totals', async () => {
    const container = await renderLoaded(statsFixture());
    const refresh = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh"]',
    );
    expect(refresh?.parentElement?.textContent).toContain('Updated');
    expect(refresh?.parentElement?.nextElementSibling).toBe(
      section(container, 'hero'),
    );
  });

  function timedStats(): DaemonSessionStatsStatus {
    const stats = statsFixture();
    const at = (minute: number) => Date.UTC(2026, 10, 2, 6, minute);
    stats.models['qwen-plus::hybrid'].timingSamples = [
      { at: at(0), ttftMs: 1_000, generationMs: 2_000, outputTokens: 100 },
      { at: at(1), ttftMs: 1_200, generationMs: 1_000, outputTokens: 80 },
      // A short generation window still has a rate: TTFT is in the time.
      { at: at(2), ttftMs: 900, generationMs: 50, outputTokens: 10 },
      {
        at: at(3),
        ttftMs: 1_500,
        generationMs: 4_000,
        outputTokens: 120,
        source: 'explorer',
      },
    ];
    stats.models['qwen-plus::hybrid'].failures = {
      byKind: { timeout: 1, '429': 2 },
      recent: [
        { at: at(1), kind: '429' },
        { at: at(2), kind: '429' },
        { at: at(3), kind: 'timeout', source: 'explorer' },
      ],
    };
    stats.models['qwen-max::auto'].timingSamples = [
      { at: at(1), ttftMs: 400, generationMs: 1_000, outputTokens: 150 },
      { at: at(2), ttftMs: 500, generationMs: 1_000, outputTokens: 130 },
    ];
    return stats;
  }

  function seriesDots(container: HTMLElement) {
    const trend = container.querySelector('[data-testid="token-usage-trend"]')!;
    return Array.from(trend.querySelectorAll('circle')).map((dot) =>
      dot.getAttribute('data-share-color'),
    );
  }

  it('counts timed requests outside the retained trend samples', async () => {
    const stats = timedStats();
    const model = stats.models['qwen-plus::hybrid'];
    model.api.totalRequests = 201;
    model.generation = {
      timedRequests: 201,
      totalTtftMs: 201_000,
      totalGenerationDurationMs: 402_000,
      totalThroughputOutputTokens: 20_100,
    };
    model.timingSamples = Array.from({ length: 200 }, (_, index) => ({
      at: index * 3_000,
      ttftMs: 1_000,
      generationMs: 2_000,
      outputTokens: 100,
    }));

    const board = section(await renderLoaded(stats), 'speed');
    expect(board.querySelector('summary')?.textContent).toContain(
      '203 timed requests',
    );
  });

  it('keeps the speed board unrendered until it is opened', async () => {
    const container = await renderLoaded(timedStats());
    const board = section(container, 'speed') as HTMLDetailsElement;
    expect(board.querySelector('h3')?.textContent).toBe('Speed trend');
    expect(board.open).toBe(false);
    expect(
      container.querySelector('[data-testid="token-usage-trend"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="token-usage-speed-spread"]'),
    ).toBeNull();
    // Failures are not hidden behind the board.
    expect(container.querySelector('[data-color]')?.textContent).toContain(
      'Failed: 429 ×2 · timeout ×1',
    );

    await openSpeedDetails(container);
    expect(
      container.querySelector('[data-testid="token-usage-trend"]'),
    ).not.toBeNull();
  });

  it('plots each timed request per model and marks failures', async () => {
    const container = await renderLoaded(timedStats());
    await openSpeedDetails(container);
    const trend = container.querySelector('[data-testid="token-usage-trend"]')!;

    expect(trend.querySelector('h3')?.textContent).toBe('Speed over time');
    // Every sample has a speed, the 50 ms window included; colors follow
    // the model cards.
    expect(seriesDots(container)).toEqual(['0', '0', '0', '0', '1', '1']);
    expect(trend.querySelectorAll('path[data-share-color]')).toHaveLength(2);
    expect(trend.textContent).toContain('Failed');
    expect(
      Array.from(trend.querySelectorAll('svg > path')).filter(
        (path) => !path.hasAttribute('data-share-color'),
      ),
    ).toHaveLength(3);
    expect(trend.querySelector('svg')?.getAttribute('aria-label')).toBe(
      'Output speed per request over time. Median: qwen-plus::hybrid 28, qwen-max::auto 97',
    );

    const [speedButton, ttftButton] = Array.from(
      trend.querySelectorAll<HTMLButtonElement>('[role="group"] button'),
    );
    expect(speedButton?.getAttribute('aria-pressed')).toBe('true');
    await act(async () => ttftButton!.click());
    expect(ttftButton?.getAttribute('aria-pressed')).toBe('true');
    expect(seriesDots(container)).toEqual(['0', '0', '0', '0', '1', '1']);
    expect(trend.textContent).toContain('seconds');

    const legendButtons = Array.from(
      trend.querySelectorAll<HTMLButtonElement>('ul button'),
    );
    expect(legendButtons.map((button) => button.textContent)).toEqual([
      'qwen-plus::hybrid',
      'qwen-max::auto',
    ]);
    await act(async () => legendButtons[0]!.click());
    expect(legendButtons[0]?.getAttribute('aria-pressed')).toBe('false');
    expect(seriesDots(container)).toEqual(['1', '1']);
    // Hiding the last visible series shows every series again.
    await act(async () => legendButtons[1]!.click());
    expect(legendButtons.map((b) => b.getAttribute('aria-pressed'))).toEqual([
      'true',
      'true',
    ]);
  });

  it('shows the nearest request in a tooltip on pointer move', async () => {
    const container = await renderLoaded(timedStats());
    await openSpeedDetails(container);
    const trend = container.querySelector('[data-testid="token-usage-trend"]')!;
    const svg = trend.querySelector('svg')!;
    const move = async (x: number, y: number) =>
      act(async () => {
        svg.dispatchEvent(
          new MouseEvent('pointermove', {
            bubbles: true,
            clientX: x,
            clientY: y,
          }),
        );
      });
    const lastDot = Array.from(svg.querySelectorAll('circle')).find(
      (dot) => dot.getAttribute('data-share-color') === '0',
    )!;
    await move(
      Number(lastDot.getAttribute('cx')),
      Number(lastDot.getAttribute('cy')),
    );
    const tooltip = trend.querySelector('[role="tooltip"]');
    expect(tooltip?.textContent).toMatch(/^qwen-plus::hybrid/);
    expect(tooltip?.textContent).toContain('33.3 tok/s · first token 1.0s');
    expect(tooltip?.textContent).toContain('100 output tokens in 3.0s');

    const failure = Array.from(svg.querySelectorAll('svg > path')).find(
      (path) => !path.hasAttribute('data-share-color'),
    )!;
    const [, fx, fy] = /^M([\d.]+),([\d.]+)/.exec(failure.getAttribute('d')!)!;
    await move(Number(fx) + 3.5, Number(fy) + 3.5);
    expect(trend.querySelector('[role="tooltip"]')?.textContent).toContain(
      'Failed · 429',
    );

    await act(async () => {
      svg.dispatchEvent(new MouseEvent('pointerleave', { bubbles: false }));
    });
    await move(-500, -500);
    expect(trend.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('shows per-model speed spread and failure kinds on cards', async () => {
    const container = await renderLoaded(timedStats(), 'zh-CN');
    await openSpeedDetails(container);
    const [plus, max] = Array.from(container.querySelectorAll('[data-color]'));

    // Speeds over TTFT plus generation: 33.3, 36.4, 10.5 and 21.8 tok/s.
    expect(speedSpread(container, '0')).toBe('p50 28 · p10–p90 14–35 tok/s');
    expect(plus?.textContent).toContain('失败：429 ×2 · timeout ×1');
    expect(speedSpread(container, '1')).toBe('p50 97 · p10–p90 89–105 tok/s');
    expect(max?.textContent).not.toContain('失败：');
    expect(
      container.querySelector('[data-testid="token-usage-trend"] h3')
        ?.textContent,
    ).toBe('速度趋势');
  });

  it('keeps generation-window sample speeds for daemons without request time', async () => {
    const stats = timedStats();
    stats.models['qwen-plus::hybrid'].generation = {
      timedRequests: 4,
      totalTtftMs: 4_600,
      totalGenerationDurationMs: 7_000,
      totalThroughputOutputTokens: 300,
    };
    const container = await renderLoaded(stats);
    await openSpeedDetails(container);
    const [plus] = Array.from(container.querySelectorAll('[data-color]'));

    // The card and its samples share the older daemon's rule: tokens over the
    // generation window, without the 50 ms one: 50, 80 and 30 tok/s.
    expect(modelStats(plus!)).toContainEqual(['Output speed', '42.9 tok/s']);
    expect(speedSpread(container, '0')).toBe('p50 50 · p10–p90 34–74 tok/s');
    expect(speedSpread(container, '1')).toBe('p50 140 · p10–p90 132–148 tok/s');
    expect(seriesDots(container)).toEqual(['0', '0', '0', '1', '1']);
  });

  it('omits the speed details for daemons without timing samples', async () => {
    const container = await renderLoaded(statsFixture());

    expect(
      section(container, 'performance').querySelector('[aria-expanded]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="token-usage-trend"]'),
    ).toBeNull();
  });
});

describe('TokenUsagePanel neutral backend contract', () => {
  function neutralFixture(): SessionUsagePanelSnapshot {
    const stats = statsFixture();
    return {
      sessionId: stats.sessionId,
      promptCount: stats.promptCount,
      models: stats.models,
    };
  }

  it('renders API-only time and an unavailable note without tool stats', async () => {
    const container = await renderLoaded(neutralFixture());
    expect(section(container, 'hero').textContent).toBe(
      'Total tokens1.35MCache hit30.0%API time4.4s',
    );
    const time = section(container, 'time');
    expect(
      time.querySelector('[data-testid="token-usage-tool-time-unavailable"]')
        ?.textContent,
    ).toBe('Tool time is unavailable from this backend.');
    // Without the tool legend the API share would claim tools take 0% of a
    // total that no longer includes them; the legend drops the percent.
    expect(legend(time)).toEqual(['API time · 4.4s']);
    // The collapsed board keeps an accessible summary even without the bar.
    expect(
      time.querySelector('summary [role="img"]')?.getAttribute('aria-label'),
    ).toBe('API time · 4.4s');
    expect(time.textContent).not.toContain(
      'Tool durations include time spent waiting for approval.',
    );
    expect(
      container.querySelector('[data-testid="token-usage-tools"]'),
    ).toBeNull();
    expect(rows(time).map((row) => rowCells(row)[0])).toEqual([
      'qwen-plus::hybrid',
      'qwen-max::auto',
    ]);
  });

  it('marks unknown cache usage unavailable across hero, legend and details', async () => {
    const stats = neutralFixture();
    const models = Object.fromEntries(
      Object.entries(stats.models).map(([key, metrics]) => [
        key,
        { ...metrics, tokens: { ...metrics.tokens, cached: 0 } },
      ]),
    );
    const container = await renderLoaded({
      ...stats,
      models,
      cacheHitUnknown: true,
    });
    expect(section(container, 'hero').textContent).toBe(
      'Total tokens1.35MCache hitUnavailableAPI time4.4s',
    );
    const tokens = section(container, 'tokens');
    // Accessible name must omit the fabricated "cache rate: 0.0%".
    const bar = tokens.querySelector('summary [role="img"]')!;
    expect(bar.getAttribute('aria-label')).toBe('Input 1M · Output 350K');
    // Input stays proportional under its own kind instead of letting output
    // fill 100% of the track.
    const inputPart = bar.querySelector<HTMLElement>('[data-kind="input"]');
    const outputPart = bar.querySelector<HTMLElement>('[data-kind="output"]');
    expect(inputPart?.style.flexGrow).toBe('1000000');
    expect(outputPart?.style.flexGrow).toBe('350000');
    expect(legend(tokens)).toContain('Cache: Unavailable');
    // The zeroed cache must not reappear as a fabricated uncached figure.
    expect(
      legend(tokens).some((entry) => entry.startsWith('Uncached input')),
    ).toBe(false);
    expect(tokens.querySelectorAll('[data-kind="uncached"]')).toHaveLength(0);
    const [first] = rows(tokens);
    expect(rowCells(first!)[1]).toBeNull();
    await act(async () => {
      (first as HTMLDetailsElement).open = true;
    });
    expect(rowDetails(first!)).toContainEqual(['Input', '900K']);
    expect(rowDetails(first!)).toContainEqual(['Cache', 'Unavailable']);
  });

  it('keeps an input bar segment when unknown cache has zero output', async () => {
    const container = await renderLoaded({
      sessionId: 's-1',
      promptCount: 0,
      cacheHitUnknown: true,
      models: {
        m: {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 500 },
          tokens: {
            prompt: 900_000,
            candidates: 0,
            total: 900_000,
            cached: 0,
            thoughts: 0,
          },
        },
      },
    });
    const bar = section(container, 'tokens').querySelector(
      'summary [role="img"]',
    )!;
    expect(bar.querySelectorAll('[data-kind="input"]')).toHaveLength(1);
    expect(bar.querySelectorAll('[data-kind="output"]')).toHaveLength(0);
  });

  it('excludes per-model unknown cache rows from cache captions and session hit rate', async () => {
    const container = await renderLoaded({
      sessionId: 's-1',
      promptCount: 0,
      cacheHitUnknown: false,
      models: {
        known: {
          label: 'model-known',
          api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 1_000 },
          tokens: {
            prompt: 100_000,
            candidates: 10_000,
            total: 110_000,
            cached: 40_000,
            thoughts: 0,
          },
        },
        unknown: {
          label: 'model-unknown',
          cacheHitUnknown: true,
          api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 1_000 },
          tokens: {
            prompt: 100_000,
            candidates: 5_000,
            total: 105_000,
            cached: 0,
            thoughts: 0,
          },
        },
      },
    });
    // Session hit rate uses only the bucket that reported cache counts (40K / 100K = 40.0%).
    expect(section(container, 'hero').textContent).toContain('Cache hit40.0%');
    const tokens = section(container, 'tokens');
    expect(legend(tokens)).toContain('Input (cache unavailable): 100K');
    expect(
      tokens.querySelectorAll('summary [role="img"] [data-kind="input"]'),
    ).toHaveLength(1);
    const [knownRow, unknownRow] = rows(tokens);
    expect(rowCells(knownRow!)[0]).toBe('model-known');
    expect(rowCells(knownRow!)[1]).toBe('cache 40.0%');
    expect(rowCells(unknownRow!)[0]).toBe('model-unknown');
    expect(rowCells(unknownRow!)[1]).toBeNull();
    await act(async () => {
      (unknownRow as HTMLDetailsElement).open = true;
    });
    expect(rowDetails(unknownRow!)).toContainEqual(['Input', '100K']);
    expect(rowDetails(unknownRow!)).toContainEqual(['Cache', 'Unavailable']);
  });

  it('shows the model display label while keeping the key as title', async () => {
    const stats = neutralFixture();
    const container = await renderLoaded({
      ...stats,
      models: {
        ...stats.models,
        'qwen-plus::hybrid': {
          ...stats.models['qwen-plus::hybrid']!,
          label: 'Qwen Plus',
        },
      },
    });
    const [first] = rows(section(container, 'tokens'));
    expect(rowCells(first!)[0]).toBe('Qwen Plus');
    expect(first!.getAttribute('title')).toBe('qwen-plus::hybrid');
  });

  it('polls at the provided interval instead of the daemon cadence', async () => {
    vi.useFakeTimers();
    const getStats = vi.fn().mockResolvedValue(neutralFixture());
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <TokenUsagePanel
            sessionActions={{ getStats }}
            sessionId="s-1"
            pollIntervalMs={5_000}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {});
    expect(getStats).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(4_999);
    });
    expect(getStats).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    await act(async () => {});
    expect(getStats).toHaveBeenCalledTimes(2);
  });

  it('averages TTFT and generation over their own populations', async () => {
    const stats: SessionUsagePanelSnapshot = {
      sessionId: 's-1',
      promptCount: 0,
      models: {
        m: {
          api: { totalRequests: 10, totalErrors: 0, totalLatencyMs: 5_000 },
          tokens: {
            prompt: 100,
            candidates: 10,
            total: 110,
            cached: 0,
            thoughts: 0,
          },
          generation: {
            timedRequests: 5,
            totalTtftMs: 1_000,
            generationWindowCount: 2,
            totalGenerationDurationMs: 400,
            totalThroughputOutputTokens: 100,
          },
        },
      },
    };
    const container = await renderLoaded(stats);
    expect(section(container, 'hero').textContent).toContain(
      'First token200ms',
    );
    const [card] = Array.from(container.querySelectorAll('[data-color]'));
    const rows = modelStats(card!);
    expect(rows).toContainEqual(['First token', '200ms']);
    expect(rows).toContainEqual(['Generation', '200ms']);
  });

  it('keeps the generation average when no request recorded a first token', async () => {
    const stats: SessionUsagePanelSnapshot = {
      sessionId: 's-1',
      promptCount: 0,
      models: {
        m: {
          api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 1_000 },
          tokens: {
            prompt: 100,
            candidates: 10,
            total: 110,
            cached: 0,
            thoughts: 0,
          },
          generation: {
            timedRequests: 0,
            totalTtftMs: 0,
            generationWindowCount: 2,
            totalGenerationDurationMs: 400,
            totalThroughputOutputTokens: 100,
          },
        },
      },
    };
    const container = await renderLoaded(stats);
    expect(section(container, 'hero').textContent).not.toContain('First token');
    const [card] = Array.from(container.querySelectorAll('[data-color]'));
    const rows = modelStats(card!);
    expect(rows).not.toContainEqual(['First token', '0s']);
    expect(rows).toContainEqual(['Generation', '200ms']);
  });

  it('renders the unavailable state for backends that never measured usage', async () => {
    const container = await renderLoaded({
      ...neutralFixture(),
      unavailable: true,
    });
    expect(
      container.querySelector('[data-testid="token-usage-panel"]')!.textContent,
    ).toBe('Usage is unavailable for this session.');
  });

  it('discloses a trimmed observation window and counts plotted samples when requested', async () => {
    const container = await renderLoaded({
      sessionId: 's-1',
      promptCount: 0,
      models: {
        m: {
          api: { totalRequests: 60, totalErrors: 0, totalLatencyMs: 60_000 },
          tokens: {
            prompt: 100,
            candidates: 10,
            total: 110,
            cached: 0,
            thoughts: 0,
          },
          generation: {
            timedRequests: 5,
            totalTtftMs: 750,
            generationWindowCount: 5,
            totalGenerationDurationMs: 4_000,
            totalThroughputOutputTokens: 400,
          },
          timingSamples: [
            { at: 1, ttftMs: 100, generationMs: 900, outputTokens: 90 },
            { at: 2, ttftMs: 200, generationMs: 800, outputTokens: 80 },
          ],
        },
      },
      trendUsesSampleCount: true,
      timingSamplesTruncated: true,
      timingWindowSize: 20,
    });
    const summary = section(container, 'speed').querySelector('summary')!;
    expect(summary.textContent).toContain('2 timed requests');
    expect(summary.textContent).not.toContain('5 timed requests');
    expect(summary.textContent).toContain('showing the last 20 observations');
  });
});
