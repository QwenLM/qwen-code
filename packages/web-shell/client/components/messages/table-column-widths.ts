/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type AdaptiveTableDensity = 'standard' | 'compact' | 'comfortable';

export interface AdaptiveTableColumnInput {
  headerText: string;
  cellTexts: readonly string[];
}

export interface AdaptiveColumnMetric {
  headerFloor: number;
  baseWidth: number;
  unfulfilledDemand: number;
  autoFitWidth: number;
}

export const MIN_RESIZED_COLUMN_WIDTH = 80;
export const MAX_RESIZED_COLUMN_WIDTH = 640;

const TABLE_FONT_SIZE_PX = 14;
const NARROW_ASCII_RE = /^[iIl1|!.,;:'"()[\]{}/\\\- ]$/;
const WIDE_ASCII_RE = /^[WM@%#&]$/;
const UPPER_ASCII_RE = /^[A-Z]$/;

interface DensityWidthProfile {
  minWidth: number;
  maxBaseWidth: number;
  headerChromePx: number;
  cellPaddingPx: number;
  sublinearThresholdPx: number;
  sublinearFactor: number;
}

const DENSITY_PROFILES: Record<AdaptiveTableDensity, DensityWidthProfile> = {
  compact: {
    minWidth: 72,
    maxBaseWidth: 240,
    headerChromePx: 80,
    cellPaddingPx: 20,
    sublinearThresholdPx: 140,
    sublinearFactor: 8,
  },
  standard: {
    minWidth: 84,
    maxBaseWidth: 272,
    headerChromePx: 88,
    cellPaddingPx: 24,
    sublinearThresholdPx: 160,
    sublinearFactor: 8,
  },
  comfortable: {
    minWidth: 92,
    maxBaseWidth: 360,
    headerChromePx: 96,
    cellPaddingPx: 32,
    sublinearThresholdPx: 220,
    sublinearFactor: 14,
  },
};

function clampWidth(width: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(width)));
}

function isWideCodePoint(codePoint: number): boolean {
  return (
    codePoint >= 0x1100 &&
    (codePoint <= 0x115f ||
      codePoint === 0x2329 ||
      codePoint === 0x232a ||
      (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      codePoint >= 0x1f000)
  );
}

// One rendered glyph per grapheme: a ZWJ family emoji is a single wide glyph,
// not one contribution per component plus one per U+200D. Initialized lazily
// so importing this module has zero top-level side effects and static HTML
// export builds can tree-shake it out completely.
let graphemeSegmenter: Intl.Segmenter | null | undefined;
function getGraphemeSegmenter(): Intl.Segmenter | undefined {
  if (graphemeSegmenter === undefined) {
    graphemeSegmenter =
      typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : null;
  }
  return graphemeSegmenter ?? undefined;
}

/**
 * Estimates the single-line rendered pixel width of text at the table font size.
 * Multi-line strings return the width of their widest individual line.
 */
export function estimateTextWidthPx(
  text: string,
  measureSymbol?: (symbol: string) => number,
): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let maxLineWidth = 0;
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let width = 0;
    // Printable ASCII and unified ideographs are already single-code-point
    // graphemes. Avoid allocating a SegmentData object per character there.
    const glyphs = /^[ -~\u3400-\u4dbf\u4e00-\u9fff]+$/.test(line)
      ? line
      : (getGraphemeSegmenter()?.segment(line) ?? line);
    for (const glyph of glyphs) {
      const segment = typeof glyph === 'string' ? glyph : glyph.segment;
      const codePoint = segment.codePointAt(0) ?? 0;
      if (
        isWideCodePoint(codePoint) ||
        // A text-default base can be followed by a modifier or ZWJ emoji.
        (codePoint >= 0x2000 && /\p{Emoji_Presentation}/u.test(segment)) ||
        segment.includes('\ufe0f') ||
        segment.endsWith('\u20e3')
      ) {
        width += TABLE_FONT_SIZE_PX * 1.06;
      } else if (
        measureSymbol &&
        codePoint > 127 &&
        /^\p{Symbol}/u.test(segment)
      ) {
        width += measureSymbol(segment) || TABLE_FONT_SIZE_PX * 0.56;
      } else if (NARROW_ASCII_RE.test(segment)) {
        width += TABLE_FONT_SIZE_PX * 0.42;
      } else if (WIDE_ASCII_RE.test(segment)) {
        width += TABLE_FONT_SIZE_PX * 0.72;
      } else if (UPPER_ASCII_RE.test(segment)) {
        width += TABLE_FONT_SIZE_PX * 0.64;
      } else {
        width += TABLE_FONT_SIZE_PX * 0.56;
      }
    }
    if (width > maxLineWidth) maxLineWidth = width;
  }
  return Math.ceil(maxLineWidth);
}

function nearestRankPercentile(
  sortedAscending: readonly number[],
  percentile: number,
): number {
  if (sortedAscending.length === 0) return 0;
  const index = Math.min(
    sortedAscending.length - 1,
    Math.max(0, Math.ceil(sortedAscending.length * percentile) - 1),
  );
  return sortedAscending[index]!;
}

export interface AdaptiveColumnTextMeasurement {
  headerWidth: number;
  bodyP90: number;
}

/**
 * Measures density-independent text widths (header width and body P90 width)
 * for each column so density changes only recompute cheap profile arithmetic.
 */
export function measureAdaptiveColumnText(
  columns: readonly AdaptiveTableColumnInput[],
  shell?: HTMLElement | null,
): AdaptiveColumnTextMeasurement[] {
  // Only settled tables with text-presentation symbols need font metrics.
  const widths = new Map<string, number>();
  let context: CanvasRenderingContext2D | null | undefined;
  const measureSymbol = (symbol: string) => {
    if (
      context === undefined &&
      shell &&
      typeof CanvasRenderingContext2D !== 'undefined'
    ) {
      context = shell.ownerDocument.createElement('canvas').getContext('2d');
      if (context) {
        context.font = `${TABLE_FONT_SIZE_PX}px ${getComputedStyle(shell).fontFamily}`;
      }
    }
    if (!context) return 0;
    const cached = widths.get(symbol);
    if (cached !== undefined) return cached;
    const width = context.measureText(symbol).width;
    widths.set(symbol, width);
    return width;
  };
  return columns.map((column) => {
    const headerWidth = estimateTextWidthPx(column.headerText, measureSymbol);

    const nonEmptyWidths: number[] = [];
    for (const cellText of column.cellTexts) {
      const estimated = estimateTextWidthPx(cellText, measureSymbol);
      if (estimated > 0) nonEmptyWidths.push(estimated);
    }
    nonEmptyWidths.sort((left, right) => left - right);

    return {
      headerWidth,
      bodyP90: nearestRankPercentile(nonEmptyWidths, 0.9),
    };
  });
}

/**
 * Applies a density profile to pre-measured column text widths.
 */
export function computeAdaptiveColumnMetricsFromMeasurements(
  measurements: readonly AdaptiveColumnTextMeasurement[],
  density: AdaptiveTableDensity,
): AdaptiveColumnMetric[] {
  const profile = DENSITY_PROFILES[density];
  return measurements.map(({ headerWidth, bodyP90 }) => {
    const headerTarget = headerWidth + profile.headerChromePx;
    const rawBodyTarget = bodyP90 > 0 ? bodyP90 + profile.cellPaddingPx : 0;

    const scaledBodyWidth =
      rawBodyTarget <= profile.sublinearThresholdPx
        ? rawBodyTarget
        : profile.sublinearThresholdPx +
          Math.round(
            Math.sqrt(
              (rawBodyTarget - profile.sublinearThresholdPx) *
                profile.sublinearFactor,
            ),
          );

    const boundedHeader = Math.min(headerTarget, profile.maxBaseWidth);
    const headerFloor = clampWidth(
      Math.max(profile.minWidth, boundedHeader),
      profile.minWidth,
      profile.maxBaseWidth,
    );
    const baseWidth = clampWidth(
      Math.max(headerFloor, scaledBodyWidth),
      profile.minWidth,
      profile.maxBaseWidth,
    );

    const rawDesired = Math.max(headerTarget, rawBodyTarget);
    const unfulfilledDemand = Math.max(0, rawDesired - baseWidth);
    const autoFitWidth = clampWidth(
      Math.max(profile.minWidth, rawDesired),
      MIN_RESIZED_COLUMN_WIDTH,
      MAX_RESIZED_COLUMN_WIDTH,
    );

    return {
      headerFloor,
      baseWidth,
      unfulfilledDemand,
      autoFitWidth,
    };
  });
}

/**
 * Computes content-driven header floors, base widths, unfulfilled demand (for
 * leftover space distribution), and double-click auto-fit widths per column.
 */
export function computeAdaptiveColumnMetrics(
  columns: readonly AdaptiveTableColumnInput[],
  density: AdaptiveTableDensity,
  shell?: HTMLElement | null,
): AdaptiveColumnMetric[] {
  return computeAdaptiveColumnMetricsFromMeasurements(
    measureAdaptiveColumnText(columns, shell),
    density,
  );
}

function formatShare(share: number): string {
  return Number(share.toFixed(4)).toString();
}

/**
 * Builds pure CSS `width` values for each flexible (unresized) visible column.
 *
 * When `compressToFit` is false (default), each column keeps at least its
 * adaptive `baseWidth` and distributes surplus container width by unfulfilled
 * content demand (or proportionally to `baseWidth` when all columns fit on one
 * line). When `compressToFit` is true (used in the phone rotated-landscape
 * fullscreen stage), wide columns compress gracefully down to their untruncated
 * `headerFloor` so multi-column tables fit side-by-side inside shorter phone
 * landscape viewports (such as 664px iPhone Safari) while still expanding when
 * wider room is available. Normalized shares never exceed 1.
 */
export function buildAdaptiveFlexibleWidths({
  metrics,
  visibleColumnIndexes,
  manualWidths,
  actionColumnWidth,
  compressToFit = false,
}: {
  metrics: readonly AdaptiveColumnMetric[];
  visibleColumnIndexes: readonly number[];
  manualWidths: Readonly<Record<number, number>>;
  actionColumnWidth: number;
  compressToFit?: boolean;
}): Record<number, string> {
  const flexibleIndexes: number[] = [];
  let fixedWidth = 0;

  for (const columnIndex of visibleColumnIndexes) {
    const manualWidth = manualWidths[columnIndex];
    if (manualWidth !== undefined) {
      fixedWidth += manualWidth;
    } else {
      flexibleIndexes.push(columnIndex);
    }
  }

  if (flexibleIndexes.length === 0) return {};

  let sumFlexibleFloors = 0;
  const demandWeights: number[] = [];
  let totalDemandWeight = 0;

  for (const columnIndex of flexibleIndexes) {
    const metric = metrics[columnIndex];
    const baseWidth = metric?.baseWidth ?? DENSITY_PROFILES.standard.minWidth;
    const headerFloor = metric?.headerFloor ?? baseWidth;
    const floorWidth = compressToFit ? headerFloor : baseWidth;
    const demand = metric?.unfulfilledDemand ?? 0;
    sumFlexibleFloors += floorWidth;

    const weight = compressToFit
      ? Math.max(0, baseWidth - headerFloor) +
        (demand > 0 ? Math.sqrt(demand) * 3 : 0)
      : demand > 0
        ? Math.sqrt(demand)
        : 0;
    demandWeights.push(weight);
    totalDemandWeight += weight;
  }

  const weights =
    totalDemandWeight > 0
      ? demandWeights
      : flexibleIndexes.map(
          (columnIndex) =>
            metrics[columnIndex]?.baseWidth ??
            DENSITY_PROFILES.standard.minWidth,
        );
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);

  const shares = weights.map((weight) =>
    totalWeight > 0 && weight > 0
      ? Math.floor((weight / totalWeight) * 10_000) / 10_000
      : 0,
  );

  let largestIndex = 0;
  for (let i = 1; i < weights.length; i++) {
    if (weights[i]! > weights[largestIndex]!) largestIndex = i;
  }
  const sumOtherShares = shares.reduce(
    (sum, share, index) => (index === largestIndex ? sum : sum + share),
    0,
  );
  shares[largestIndex] = Math.max(
    0,
    Math.round((1 - sumOtherShares) * 10_000) / 10_000,
  );

  const result: Record<number, string> = {};
  for (let i = 0; i < flexibleIndexes.length; i++) {
    const columnIndex = flexibleIndexes[i]!;
    const metric = metrics[columnIndex];
    const baseWidth = metric?.baseWidth ?? DENSITY_PROFILES.standard.minWidth;
    const floorWidth = compressToFit
      ? (metric?.headerFloor ?? baseWidth)
      : baseWidth;
    const share = shares[i]!;
    if (share <= 0) {
      result[columnIndex] = `${floorWidth}px`;
    } else if (share >= 1 && flexibleIndexes.length === 1) {
      result[columnIndex] =
        `max(${floorWidth}px, calc(100cqw - ${actionColumnWidth}px - ${fixedWidth}px))`;
    } else {
      result[columnIndex] =
        `max(${floorWidth}px, calc(${floorWidth}px + (100cqw - ${actionColumnWidth}px - ${fixedWidth}px - ${sumFlexibleFloors}px) * ${formatShare(share)}))`;
    }
  }

  return result;
}
