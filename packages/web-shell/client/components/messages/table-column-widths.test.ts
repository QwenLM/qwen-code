/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  buildAdaptiveFlexibleWidths,
  computeAdaptiveColumnMetrics,
  estimateTextWidthPx,
  MAX_RESIZED_COLUMN_WIDTH,
  MIN_RESIZED_COLUMN_WIDTH,
} from './table-column-widths';

function extractShare(cssWidth: string): number {
  const match = cssWidth.match(/\*\s*([0-9.]+)\)\)$/);
  if (match) return Number(match[1]);
  if (cssWidth.includes('100cqw')) return 1;
  return 0;
}

describe('estimateTextWidthPx', () => {
  it('skips segmentation for plain text without bypassing complex glyphs', () => {
    const segment = vi.spyOn(Intl.Segmenter.prototype, 'segment');
    try {
      estimateTextWidthPx('Alpha 123 中文');
      expect(segment).not.toHaveBeenCalled();
      estimateTextWidthPx('1️⃣');
      expect(segment).toHaveBeenCalledWith('1️⃣');
    } finally {
      segment.mockRestore();
    }
  });

  it('returns 0 for empty and whitespace-only strings', () => {
    expect(estimateTextWidthPx('')).toBe(0);
    expect(estimateTextWidthPx('   \n\t  ')).toBe(0);
  });

  it('estimates CJK wider than ASCII and picks the widest individual line', () => {
    const ascii = estimateTextWidthPx('abcd');
    const cjk = estimateTextWidthPx('核心范围');
    expect(cjk).toBeGreaterThan(ascii);

    const multiline = estimateTextWidthPx(
      'short\na much wider second line\nend',
    );
    expect(multiline).toBe(estimateTextWidthPx('a much wider second line'));
  });

  it('measures text symbols once across header and body without changing emoji or ordinary text', () => {
    vi.stubGlobal('CanvasRenderingContext2D', class {});
    const measureText = vi.fn(() => ({ width: 12.25 }));
    const context = { font: '', measureText };
    const getContext = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(context as unknown as CanvasRenderingContext2D);
    const shell = document.createElement('div');
    shell.style.fontFamily = 'serif';
    try {
      computeAdaptiveColumnMetrics(
        [
          {
            headerText: 'ABC $',
            cellTexts: ['+ < = > | ~ ^ `', '中文 ⚠️ ❤️‍🔥 1️⃣'],
          },
        ],
        'standard',
        shell,
      );
      expect(getContext).not.toHaveBeenCalled();
      const columns = [{ headerText: '✓', cellTexts: ['✓'.repeat(12)] }];
      const [metric] = computeAdaptiveColumnMetrics(columns, 'standard', shell);
      expect(context.font).toBe('14px serif');
      expect(measureText).toHaveBeenCalledExactlyOnceWith('✓');
      expect(metric?.headerFloor).toBe(101);
      expect(metric?.autoFitWidth).toBe(171);
      // 14px × 0.56, rounded up once per line, plus 88px header or 24px body chrome.
      const fallback = { headerFloor: 96, autoFitWidth: 119 };
      measureText.mockReturnValue({ width: 0 });
      expect(
        computeAdaptiveColumnMetrics(columns, 'standard', shell)[0],
      ).toMatchObject(fallback);
      getContext.mockReturnValue(null);
      expect(
        computeAdaptiveColumnMetrics(columns, 'standard', shell)[0],
      ).toMatchObject(fallback);
      expect(
        computeAdaptiveColumnMetrics(columns, 'standard')[0],
      ).toMatchObject(fallback);
    } finally {
      getContext.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('measures the Latin-1 symbol band between ASCII and U+2713', () => {
    vi.stubGlobal('CanvasRenderingContext2D', class {});
    const measureText = vi.fn(() => ({ width: 10 }));
    const context = { font: '', measureText };
    const getContext = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(context as unknown as CanvasRenderingContext2D);
    const shell = document.createElement('div');
    shell.style.fontFamily = 'serif';
    try {
      // U+00A2 is the first \p{Symbol} above the ASCII guard, so it pins the
      // threshold as tightly as Unicode allows. U+00D7 additionally pins an
      // upper bound, which a monotone threshold cannot isolate on its own.
      const columns = [
        { headerText: '¢', cellTexts: ['¢'.repeat(12)] },
        { headerText: '×', cellTexts: ['×'.repeat(12)] },
      ];
      const metrics = computeAdaptiveColumnMetrics(columns, 'standard', shell);
      expect(measureText).toHaveBeenCalledTimes(2);
      expect(measureText).toHaveBeenNthCalledWith(1, '¢');
      expect(measureText).toHaveBeenNthCalledWith(2, '×');
      expect(metrics.map((metric) => metric.headerFloor)).toEqual([98, 98]);
      expect(metrics.map((metric) => metric.autoFitWidth)).toEqual([144, 144]);
      getContext.mockReturnValue(null);
      expect(
        computeAdaptiveColumnMetrics(columns, 'standard', shell).map(
          ({ headerFloor, autoFitWidth }) => ({ headerFloor, autoFitWidth }),
        ),
      ).toEqual([
        { headerFloor: 96, autoFitWidth: 119 },
        { headerFloor: 96, autoFitWidth: 119 },
      ]);
    } finally {
      getContext.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('measures complex lines without Intl.Segmenter', async () => {
    vi.stubGlobal('Intl', { Segmenter: undefined });
    try {
      vi.resetModules();
      const mod = await import('./table-column-widths');
      const width = mod.estimateTextWidthPx('👨‍👩‍👧‍👦 ✅');
      expect(Number.isFinite(width)).toBe(true);
      expect(width).toBeGreaterThan(0);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it('defers Intl.Segmenter construction until a non-ASCII/Han line is measured', async () => {
    const OriginalSegmenter = Intl.Segmenter;
    let calls = 0;
    class CountingSegmenter extends OriginalSegmenter {
      constructor(...args: ConstructorParameters<typeof Intl.Segmenter>) {
        super(...args);
        calls += 1;
      }
    }
    vi.stubGlobal('Intl', {
      ...Intl,
      Segmenter: CountingSegmenter,
    });
    try {
      vi.resetModules();
      const mod = await import('./table-column-widths');
      // Importing the module (and measuring plain ASCII/Han text) must execute
      // zero side effects so HTML export builds can tree-shake it out cleanly.
      expect(calls).toBe(0);
      expect(mod.estimateTextWidthPx('Status 切片 123')).toBeGreaterThan(0);
      expect(calls).toBe(0);
      // First non-ASCII/Han line constructs the segmenter once and caches it.
      expect(mod.estimateTextWidthPx('🇨🇳 1️⃣')).toBeGreaterThan(0);
      expect(calls).toBe(1);
      expect(mod.estimateTextWidthPx('👨‍👩‍👧‍👦')).toBeGreaterThan(0);
      expect(calls).toBe(1);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe('computeAdaptiveColumnMetrics', () => {
  it('allocates distinct adaptive widths for mixed short/medium/long columns', () => {
    const metrics = computeAdaptiveColumnMetrics(
      [
        { headerText: '切片', cellTexts: ['PR 1', 'PR 2'] },
        { headerText: '子会话', cellTexts: ['b9b2d107', '82a4c02b'] },
        {
          headerText: '目标分支',
          cellTexts: [
            'fix/web-shell-mobile-sidebar-readability',
            'perf/web-shell-sidebar-multi-workspace-mobile-ux',
          ],
        },
        {
          headerText: '核心范围',
          cellTexts: [
            '移动端两行会话布局与标题省略号（解决 0px 挤压与硬切半字）、合并运行态双指示器、触屏点击侧栏 PR 徽章改开 SessionActionSheet、修复 Home tooltip 遮挡、多选圆圈重叠',
            '消除多 Workspace 首屏 4 路重复 /sessions 请求风暴（附 24-workspace 实测 A/B 数据）、WorkspaceSection 加载骨架、移动端 Display options / WorkspaceMenu 改 Bottom Sheet',
          ],
        },
      ],
      'standard',
    );

    expect(metrics).toHaveLength(4);
    expect(metrics[0]!.baseWidth).toBeLessThan(130);
    expect(metrics[1]!.baseWidth).toBeLessThan(145);
    expect(metrics[0]!.baseWidth).toBeLessThan(metrics[1]!.baseWidth);
    expect(metrics[1]!.baseWidth).toBeLessThan(metrics[2]!.baseWidth);
    expect(metrics[2]!.baseWidth).toBeLessThan(metrics[3]!.baseWidth);
    expect(metrics[0]!.unfulfilledDemand).toBe(0);
    expect(metrics[1]!.unfulfilledDemand).toBe(0);
    expect(metrics[2]!.unfulfilledDemand).toBeGreaterThan(0);
    expect(metrics[3]!.unfulfilledDemand).toBeGreaterThan(
      metrics[2]!.unfulfilledDemand,
    );
    expect(metrics[3]!.autoFitWidth).toBe(MAX_RESIZED_COLUMN_WIDTH);
  });

  it('uses nearest-rank P90 so 2-row tables keep the wider cell while 10-row tables resist a single outlier', () => {
    const twoRows = computeAdaptiveColumnMetrics(
      [
        {
          headerText: 'Branch',
          cellTexts: ['a', 'perf/web-shell-sidebar-multi-workspace-mobile-ux'],
        },
      ],
      'standard',
    );
    expect(twoRows[0]!.baseWidth).toBe(201);
    expect(twoRows[0]!.baseWidth).toBeGreaterThan(twoRows[0]!.headerFloor);

    const tenRowsWithOneOutlier = computeAdaptiveColumnMetrics(
      [
        {
          headerText: 'Code',
          cellTexts: [
            'OK',
            'OK',
            'OK',
            'OK',
            'OK',
            'OK',
            'OK',
            'OK',
            'OK',
            'X'.repeat(200),
          ],
        },
      ],
      'standard',
    );
    expect(tenRowsWithOneOutlier[0]!.baseWidth).toBeLessThan(130);
  });

  it('respects density bounds from compact to comfortable', () => {
    const columns = [
      { headerText: '#', cellTexts: ['1', '2'] },
      { headerText: 'Notes', cellTexts: ['A'.repeat(300)] },
    ];
    const compact = computeAdaptiveColumnMetrics(columns, 'compact');
    const standard = computeAdaptiveColumnMetrics(columns, 'standard');
    const comfortable = computeAdaptiveColumnMetrics(columns, 'comfortable');

    expect(compact[0]!.baseWidth).toBeLessThan(standard[0]!.baseWidth);
    expect(standard[0]!.baseWidth).toBeLessThan(comfortable[0]!.baseWidth);
    expect(compact[1]!.baseWidth).toBe(240);
    expect(standard[1]!.baseWidth).toBe(272);
    expect(comfortable[1]!.baseWidth).toBe(360);
  });

  it('clamps autoFitWidth up to the resized minimum for a column whose natural width is below it', () => {
    // An empty header leaves only the compact chrome (80px), which is exactly
    // MIN_RESIZED_COLUMN_WIDTH; a lower floor would ship an unusable column.
    const emptyHeader = computeAdaptiveColumnMetrics(
      [{ headerText: '', cellTexts: ['1', '2'] }],
      'compact',
    );
    expect(emptyHeader[0]!.autoFitWidth).toBe(MIN_RESIZED_COLUMN_WIDTH);
    expect(emptyHeader[0]!.baseWidth).toBe(MIN_RESIZED_COLUMN_WIDTH);
  });

  it('excludes blank cells from the percentile so a ragged column sizes to its real content', () => {
    const wideCell = 'X'.repeat(40);
    const ragged = computeAdaptiveColumnMetrics(
      [
        {
          headerText: 'Code',
          cellTexts: ['', '', '', '', '', '', '', '', '', wideCell],
        },
      ],
      'standard',
    );
    const onlyWide = computeAdaptiveColumnMetrics(
      [{ headerText: 'Code', cellTexts: [wideCell] }],
      'standard',
    );
    // Nine zeros must not drag the P90 down to the padding-only floor.
    expect(ragged[0]).toEqual(onlyWide[0]);
    expect(ragged[0]!.baseWidth).toBe(202);
  });

  it('counts one rendered glyph per grapheme cluster and treats BMP emoji as wide', () => {
    // A ZWJ family is a single wide glyph, not one contribution per component
    // plus one per U+200D.
    expect(estimateTextWidthPx('👨‍👩‍👧‍👦')).toBe(estimateTextWidthPx('👨'));
    expect(estimateTextWidthPx('👨‍👩‍👧‍👦')).toBe(15);
    expect(estimateTextWidthPx('1')).toBe(6);
    for (const glyph of ['✓', '✗', '❤', '➜', '⬆', '⚠', '☝', '✍']) {
      expect(estimateTextWidthPx(glyph)).toBe(8);
    }
    for (const glyph of [
      '✅',
      '❌',
      '⭐',
      '⚠️',
      '❤️',
      '❤️\u20dd',
      '❤️‍🔥',
      '❤️‍🩹',
      '☝🏽',
      '✍🏽',
      '⬆️',
      '🇨🇳',
      '1️⃣',
      '#⃣',
      '*️⃣',
    ]) {
      expect({ glyph, width: estimateTextWidthPx(glyph) }).toEqual({
        glyph,
        width: 15,
      });
    }
    const emojiColumn = computeAdaptiveColumnMetrics(
      [{ headerText: 'E', cellTexts: ['👨‍👩‍👧‍👦'.repeat(4)] }],
      'standard',
    );
    expect(emojiColumn[0]!.unfulfilledDemand).toBe(0);
    expect(emojiColumn[0]!.baseWidth).toBe(97);
  });
});

describe('buildAdaptiveFlexibleWidths', () => {
  it('compresses wide columns down to untruncated headerFloor in compressToFit mode so 4-column tables fit inside 664px iPhone landscape', () => {
    const metrics = computeAdaptiveColumnMetrics(
      [
        { headerText: '切片', cellTexts: ['PR 1', 'PR 2'] },
        { headerText: '子会话', cellTexts: ['b9b2d107', '82a4c02b'] },
        {
          headerText: '目标分支',
          cellTexts: ['perf/web-shell-sidebar-multi-workspace-mobile-ux'],
        },
        {
          headerText: '核心范围',
          cellTexts: ['长说明'.repeat(50)],
        },
      ],
      'standard',
    );

    const compressed = buildAdaptiveFlexibleWidths({
      metrics,
      visibleColumnIndexes: [0, 1, 2, 3],
      manualWidths: {},
      actionColumnWidth: 40,
      compressToFit: true,
    });

    // Short columns keep exact untruncated headerFloor
    expect(compressed[0]).toBe(`${metrics[0]!.headerFloor}px`);
    expect(compressed[1]).toBe(`${metrics[1]!.headerFloor}px`);
    // Sum of all 4 floors + 40px action col fits inside 664px iPhone 13 landscape
    const sumFloors = metrics.reduce((sum, m) => sum + m.headerFloor, 0);
    expect(40 + sumFloors).toBeLessThan(664);

    const share2 = extractShare(compressed[2]!);
    const share3 = extractShare(compressed[3]!);
    expect(share3).toBeGreaterThan(share2);
    expect(share2 + share3).toBeLessThanOrEqual(1);
    expect(share2 + share3).toBeCloseTo(1, 4);

    // Wide columns floor at headerFloor in the shared-growth expression too,
    // both in the max() lower bound and in the growth base.
    for (const index of [2, 3]) {
      const floor = metrics[index]!.headerFloor;
      expect(metrics[index]!.baseWidth).toBeGreaterThan(floor);
      expect(
        compressed[index]!.startsWith(`max(${floor}px, calc(${floor}px + `),
      ).toBe(true);
    }
  });

  it('gives a zero-demand medium column a compress share from its baseWidth surplus over headerFloor', () => {
    const metrics = computeAdaptiveColumnMetrics(
      [
        { headerText: 'A', cellTexts: ['abcdefghijklmnop'] },
        { headerText: '核心范围', cellTexts: ['长说明'.repeat(50)] },
      ],
      'standard',
    );
    // The medium column fits its content (zero demand) but is wider than its
    // header floor, so only the surplus term can earn it a share.
    expect(metrics[0]!.unfulfilledDemand).toBe(0);
    expect(metrics[0]!.baseWidth).toBeGreaterThan(metrics[0]!.headerFloor);

    const compressed = buildAdaptiveFlexibleWidths({
      metrics,
      visibleColumnIndexes: [0, 1],
      manualWidths: {},
      actionColumnWidth: 40,
      compressToFit: true,
    });
    expect(compressed[0]).toBe(
      `max(97px, calc(97px + (100cqw - 40px - 0px - 245px) * 0.1599))`,
    );
    expect(extractShare(compressed[0]!)).toBeGreaterThan(0);
  });

  it('keeps manual widths authoritative in compressToFit mode and subtracts them from the compressed flexible budget', () => {
    const metrics = computeAdaptiveColumnMetrics(
      [
        { headerText: '切片', cellTexts: ['PR 1', 'PR 2'] },
        { headerText: '子会话', cellTexts: ['b9b2d107', '82a4c02b'] },
        {
          headerText: '目标分支',
          cellTexts: ['perf/web-shell-sidebar-multi-workspace-mobile-ux'],
        },
        { headerText: '核心范围', cellTexts: ['长说明'.repeat(50)] },
      ],
      'standard',
    );

    // One manually resized column stays out of the map; the remaining three
    // compress against a budget that already paid for the manual width.
    const withManual = buildAdaptiveFlexibleWidths({
      metrics,
      visibleColumnIndexes: [0, 1, 2, 3],
      manualWidths: { 0: 200 },
      actionColumnWidth: 40,
      compressToFit: true,
    });
    expect(withManual[0]).toBeUndefined();
    expect(withManual[1]).toBe(`${metrics[1]!.headerFloor}px`);
    const flexibleFloors =
      metrics[1]!.headerFloor +
      metrics[2]!.headerFloor +
      metrics[3]!.headerFloor;
    expect(withManual[2]).toContain(
      `100cqw - 40px - 200px - ${flexibleFloors}px`,
    );
    expect(withManual[3]).toContain(
      `100cqw - 40px - 200px - ${flexibleFloors}px`,
    );
    const manualShare2 = extractShare(withManual[2]!);
    const manualShare3 = extractShare(withManual[3]!);
    expect(manualShare2 + manualShare3).toBeCloseTo(1, 4);

    // With a single flexible column left, compression still floors at the
    // untruncated headerFloor (not baseWidth) and pays for every manual width.
    const singleFlex = buildAdaptiveFlexibleWidths({
      metrics,
      visibleColumnIndexes: [0, 1, 2, 3],
      manualWidths: { 0: 200, 1: 150, 2: 180 },
      actionColumnWidth: 40,
      compressToFit: true,
    });
    expect(singleFlex[3]).toBe(
      `max(${metrics[3]!.headerFloor}px, calc(100cqw - 40px - 530px))`,
    );
    expect(metrics[3]!.headerFloor).toBeLessThan(metrics[3]!.baseWidth);
  });

  it('keeps zero-demand short columns fixed and gives leftover width to overflowing columns without exceeding share sum 1', () => {
    const metrics = computeAdaptiveColumnMetrics(
      [
        { headerText: '切片', cellTexts: ['PR 1', 'PR 2'] },
        { headerText: '子会话', cellTexts: ['b9b2d107', '82a4c02b'] },
        {
          headerText: '目标分支',
          cellTexts: ['perf/web-shell-sidebar-multi-workspace-mobile-ux'],
        },
        {
          headerText: '核心范围',
          cellTexts: ['长说明'.repeat(40)],
        },
      ],
      'standard',
    );

    const widths = buildAdaptiveFlexibleWidths({
      metrics,
      visibleColumnIndexes: [0, 1, 2, 3],
      manualWidths: {},
      actionColumnWidth: 40,
    });

    expect(widths[0]).toBe(`${metrics[0]!.baseWidth}px`);
    expect(widths[1]).toBe(`${metrics[1]!.baseWidth}px`);
    expect(widths[2]).toContain('100cqw - 40px - 0px');
    expect(widths[3]).toContain('100cqw - 40px - 0px');

    // Outside compressToFit a wide column floors at baseWidth, not headerFloor,
    // in both the max() lower bound and the growth base.
    for (const index of [2, 3]) {
      const base = metrics[index]!.baseWidth;
      expect(base).toBeGreaterThan(metrics[index]!.headerFloor);
      expect(
        widths[index]!.startsWith(`max(${base}px, calc(${base}px + `),
      ).toBe(true);
    }
    // The flexible-floor budget subtracted from 100cqw is summed from the same
    // non-compress floors, not from headerFloor.
    const sumBases = metrics.reduce((sum, metric) => sum + metric.baseWidth, 0);
    expect(widths[2]).toContain(`100cqw - 40px - 0px - ${sumBases}px`);
    expect(widths[3]).toContain(`100cqw - 40px - 0px - ${sumBases}px`);

    const share2 = extractShare(widths[2]!);
    const share3 = extractShare(widths[3]!);
    expect(share3).toBeGreaterThan(share2);
    expect(share2 + share3).toBeLessThanOrEqual(1);
    expect(share2 + share3).toBeCloseTo(1, 4);
  });

  it('distributes space proportionally across all-short columns and simplifies when one flexible column remains', () => {
    const metrics = computeAdaptiveColumnMetrics(
      [
        { headerText: 'ID', cellTexts: ['1', '2'] },
        { headerText: 'Status', cellTexts: ['Active', 'Done'] },
      ],
      'standard',
    );

    const bothFlex = buildAdaptiveFlexibleWidths({
      metrics,
      visibleColumnIndexes: [0, 1],
      manualWidths: {},
      actionColumnWidth: 40,
    });
    const share0 = extractShare(bothFlex[0]!);
    const share1 = extractShare(bothFlex[1]!);
    expect(share0).toBeGreaterThan(0);
    expect(share1).toBeGreaterThan(share0);
    expect(share0 + share1).toBeCloseTo(1, 4);

    const oneFlex = buildAdaptiveFlexibleWidths({
      metrics,
      visibleColumnIndexes: [0, 1],
      manualWidths: { 0: 120 },
      actionColumnWidth: 40,
    });
    expect(oneFlex[0]).toBeUndefined();
    expect(oneFlex[1]).toBe(
      `max(${metrics[1]!.baseWidth}px, calc(100cqw - 40px - 120px))`,
    );

    const noneFlex = buildAdaptiveFlexibleWidths({
      metrics,
      visibleColumnIndexes: [0, 1],
      manualWidths: { 0: 120, 1: 180 },
      actionColumnWidth: 40,
    });
    expect(noneFlex).toEqual({});
  });
});
