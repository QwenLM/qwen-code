/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type NumericValueDimension =
  | 'number'
  | 'percent'
  | 'currency'
  | 'duration'
  | 'bytes-base'
  | 'bytes-dec'
  | 'bytes-bin'
  | 'multiplier';

export interface ParsedNumericValue {
  value: number;
  dimension: NumericValueDimension;
  currencySymbol?: string;
  multiplierSymbol?: 'x' | '×';
}

export type SelectionStatisticsFormat =
  | 'number'
  | 'percent'
  | 'currency'
  | 'duration'
  | 'bytes-dec'
  | 'bytes-bin'
  | 'multiplier';

export interface SelectionRange {
  anchorRow: number;
  anchorCol: number;
  focusRow: number;
  focusCol: number;
}

export interface SelectionStatistics {
  selectedCount: number;
  nonEmptyCount: number;
  numericCount: number;
  canAggregate: boolean;
  sum: number;
  average: number;
  min: number;
  max: number;
  format: SelectionStatisticsFormat;
  currencySymbol?: string;
  multiplierSymbol?: 'x' | '×';
}

export type NumberFilterOperator = 'gt' | 'gte' | 'lt' | 'lte' | 'between';

export interface NumberFilterSpec {
  operator: NumberFilterOperator;
  value: string;
  valueTo?: string;
}

export interface TableCellTextLike {
  text: string;
}

export interface TableRowCellsLike {
  cells: readonly TableCellTextLike[];
}

const NUMBER_BODY =
  '(?:[1-9]\\d{0,2}(?:,\\d{3})+(?:\\.\\d+)?|[1-9]\\d{0,2}(?: \\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?|\\.\\d+)';
const CURRENCY_RE = new RegExp(
  `^([+\\-\\u2212])?\\s*(?:([$€£¥₹])\\s*([+\\-\\u2212])?\\s*(${NUMBER_BODY})|(${NUMBER_BODY})\\s*([$€£¥₹]))$`,
);
const PERCENT_RE = new RegExp(`^([+\\-\\u2212])?(${NUMBER_BODY})\\s*%$`);
const UNIT_VALUE_RE = new RegExp(
  `^([+\\-\\u2212])?(${NUMBER_BODY})(?:\\s*(ns|µs|μs|us|ms|min|s|TiB|GiB|MiB|KiB|TB|GB|MB|KB|kB|B|x|X|×))?$`,
);

const DURATION_TO_MS: Record<string, number> = {
  ns: 1e-6,
  µs: 1e-3,
  μs: 1e-3,
  us: 1e-3,
  ms: 1,
  s: 1_000,
  min: 60_000,
};

const DECIMAL_BYTES_TO_B: Record<string, number> = {
  KB: 1e3,
  kB: 1e3,
  MB: 1e6,
  GB: 1e9,
  TB: 1e12,
};

const BINARY_BYTES_TO_B: Record<string, number> = {
  KiB: 1024,
  MiB: 1024 ** 2,
  GiB: 1024 ** 3,
  TiB: 1024 ** 4,
};

const DECIMAL_BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;
const BINARY_BYTE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const;

function parseSignedMagnitude(
  sign: string | undefined,
  body: string,
): number | null {
  const magnitude = Number(body.replace(/[,\s]/g, ''));
  if (!Number.isFinite(magnitude)) return null;
  const isNegative = sign === '-' || sign === '\u2212';
  const signed = isNegative ? -magnitude : magnitude;
  return signed === 0 ? 0 : signed;
}

export function parseNumericValue(value: string): ParsedNumericValue | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  const currencyMatch = CURRENCY_RE.exec(trimmed);
  if (currencyMatch) {
    const [
      ,
      signBefore,
      symbolLead,
      signAfter,
      bodyLead,
      bodyTrail,
      symbolTrail,
    ] = currencyMatch;
    if (signBefore && signAfter) return null;
    const symbol = symbolLead ?? symbolTrail;
    const body = bodyLead ?? bodyTrail;
    const parsed = parseSignedMagnitude(signBefore ?? signAfter, body!);
    if (parsed === null) return null;
    return {
      value: parsed,
      dimension: 'currency',
      currencySymbol: symbol,
    };
  }

  const percentMatch = PERCENT_RE.exec(trimmed);
  if (percentMatch) {
    const [, sign, body] = percentMatch;
    const parsed = parseSignedMagnitude(sign, body!);
    if (parsed === null) return null;
    return { value: parsed / 100, dimension: 'percent' };
  }

  const unitMatch = UNIT_VALUE_RE.exec(trimmed);
  if (!unitMatch) return null;
  const [, sign, body, unit] = unitMatch;
  const parsed = parseSignedMagnitude(sign, body!);
  if (parsed === null) return null;

  if (!unit) {
    return { value: parsed, dimension: 'number' };
  }

  const durationFactor = DURATION_TO_MS[unit];
  if (durationFactor !== undefined) {
    const scaled = parsed * durationFactor;
    return Number.isFinite(scaled)
      ? { value: scaled, dimension: 'duration' }
      : null;
  }

  if (unit === 'B') {
    return { value: parsed, dimension: 'bytes-base' };
  }

  const decByteFactor = DECIMAL_BYTES_TO_B[unit];
  if (decByteFactor !== undefined) {
    const scaled = parsed * decByteFactor;
    return Number.isFinite(scaled)
      ? { value: scaled, dimension: 'bytes-dec' }
      : null;
  }

  const binByteFactor = BINARY_BYTES_TO_B[unit];
  if (binByteFactor !== undefined) {
    const scaled = parsed * binByteFactor;
    return Number.isFinite(scaled)
      ? { value: scaled, dimension: 'bytes-bin' }
      : null;
  }

  if (unit === 'x' || unit === 'X' || unit === '×') {
    return {
      value: parsed,
      dimension: 'multiplier',
      multiplierSymbol: unit === '×' ? '×' : 'x',
    };
  }

  return null;
}

type CompareGroup = 'scalar' | 'duration' | 'bytes' | 'multiplier';

const COMPARE_GROUP_RANK: Record<CompareGroup, number> = {
  scalar: 0,
  duration: 1,
  bytes: 2,
  multiplier: 3,
};

function compareGroup(dimension: NumericValueDimension): CompareGroup {
  if (
    dimension === 'number' ||
    dimension === 'percent' ||
    dimension === 'currency'
  ) {
    return 'scalar';
  }
  if (
    dimension === 'bytes-base' ||
    dimension === 'bytes-dec' ||
    dimension === 'bytes-bin'
  ) {
    return 'bytes';
  }
  return dimension;
}

export function areDimensionsComparable(
  a: NumericValueDimension,
  b: NumericValueDimension,
): boolean {
  return compareGroup(a) === compareGroup(b);
}

export function compareCellText(a: string, b: string): number {
  const parsedA = parseNumericValue(a);
  const parsedB = parseNumericValue(b);
  // Lexicographic total order: numeric cells sort before text cells, numeric
  // cells order by dimension family then normalized magnitude. Mixing numeric
  // and locale comparisons per pair would make the comparator non-transitive
  // across families (e.g. 900 ms < 1.2 s < 2 KB < 900 ms), leaving Array.sort
  // order engine-dependent.
  if (parsedA !== null && parsedB !== null) {
    const rankA = COMPARE_GROUP_RANK[compareGroup(parsedA.dimension)];
    const rankB = COMPARE_GROUP_RANK[compareGroup(parsedB.dimension)];
    if (rankA !== rankB) return rankA - rankB;
    if (parsedA.value !== parsedB.value) return parsedA.value - parsedB.value;
  } else if (parsedA !== null) {
    return -1;
  } else if (parsedB !== null) {
    return 1;
  }
  return a.localeCompare(b, undefined, {
    numeric: true,
    sensitivity: 'base',
  });
}

function scalePercentFilterValue(
  cell: ParsedNumericValue,
  filter: ParsedNumericValue,
): number {
  if (cell.dimension !== 'percent' || filter.dimension !== 'number') {
    return filter.value;
  }
  // Bare numbers on a percent column accept both the displayed percentage
  // magnitude (`50` = 50%) and the legacy normalized-fraction scale (`0.75` =
  // 75%); values at or above 1 are percentage points, smaller magnitudes stay
  // fractions.
  return Math.abs(filter.value) >= 1 ? filter.value / 100 : filter.value;
}

export function matchesNumberFilter(
  value: string,
  filter: NumberFilterSpec | undefined,
): boolean {
  if (!filter?.value.trim()) return true;
  const cellParsed = parseNumericValue(value);
  const filterParsed = parseNumericValue(filter.value);
  if (
    cellParsed === null ||
    filterParsed === null ||
    !areDimensionsComparable(cellParsed.dimension, filterParsed.dimension)
  ) {
    return false;
  }
  const comparisonValue = scalePercentFilterValue(cellParsed, filterParsed);
  switch (filter.operator) {
    case 'gt':
      return cellParsed.value > comparisonValue;
    case 'gte':
      return cellParsed.value >= comparisonValue;
    case 'lt':
      return cellParsed.value < comparisonValue;
    case 'lte':
      return cellParsed.value <= comparisonValue;
    case 'between': {
      const filterToParsed = parseNumericValue(filter.valueTo ?? '');
      if (
        filterToParsed === null ||
        !areDimensionsComparable(cellParsed.dimension, filterToParsed.dimension)
      ) {
        return false;
      }
      const comparisonTo = scalePercentFilterValue(cellParsed, filterToParsed);
      const min = Math.min(comparisonValue, comparisonTo);
      const max = Math.max(comparisonValue, comparisonTo);
      return cellParsed.value >= min && cellParsed.value <= max;
    }
    default:
      return true;
  }
}

export function isMostlyNumericColumn(
  rows: readonly TableRowCellsLike[],
  columnIndex: number,
): boolean {
  let filledCount = 0;
  let numericCount = 0;
  for (const row of rows) {
    const value = row.cells[columnIndex]?.text ?? '';
    if (!value) continue;
    filledCount += 1;
    if (parseNumericValue(value) !== null) numericCount += 1;
  }
  return filledCount > 0 && numericCount / filledCount >= 0.7;
}

export function getSelectionRowBounds(range: SelectionRange) {
  return {
    minRow: Math.min(range.anchorRow, range.focusRow),
    maxRow: Math.max(range.anchorRow, range.focusRow),
  };
}

export function getSelectedColumnIndexes(
  range: SelectionRange | null,
  visibleColumnIndexes: readonly number[],
): number[] {
  if (!range) return [];
  const anchorIndex = visibleColumnIndexes.indexOf(range.anchorCol);
  const focusIndex = visibleColumnIndexes.indexOf(range.focusCol);
  if (anchorIndex === -1 || focusIndex === -1) return [];
  const minIndex = Math.min(anchorIndex, focusIndex);
  const maxIndex = Math.max(anchorIndex, focusIndex);
  return visibleColumnIndexes.slice(minIndex, maxIndex + 1);
}

type StatFamily =
  | 'scalar'
  | 'duration'
  | 'bytes-base'
  | 'bytes-dec'
  | 'bytes-bin'
  | 'multiplier'
  | 'mixed';

function mergeStatFamily(
  current: StatFamily | null,
  dimension: NumericValueDimension,
): StatFamily {
  const incoming: StatFamily =
    dimension === 'number' ||
    dimension === 'percent' ||
    dimension === 'currency'
      ? 'scalar'
      : dimension;
  if (current === null) return incoming;
  if (current === 'mixed') return 'mixed';
  if (current === incoming) return current;
  if (
    current === 'bytes-base' &&
    (incoming === 'bytes-dec' || incoming === 'bytes-bin')
  ) {
    return incoming;
  }
  if (
    incoming === 'bytes-base' &&
    (current === 'bytes-dec' || current === 'bytes-bin')
  ) {
    return current;
  }
  return 'mixed';
}

export function getSelectionStatistics(
  range: SelectionRange | null,
  rows: readonly TableRowCellsLike[],
  visibleColumnIndexes: readonly number[],
): SelectionStatistics | null {
  if (!range) return null;
  const { minRow, maxRow } = getSelectionRowBounds(range);
  const selectedColumns = getSelectedColumnIndexes(range, visibleColumnIndexes);
  if (selectedColumns.length === 0) return null;

  let selectedCount = 0;
  let nonEmptyCount = 0;
  let numericCount = 0;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  let family: StatFamily | null = null;
  let scalarKind: 'percent' | 'currency' | 'number' | null = null;
  let scalarUniform = true;
  let currencySymbol: string | undefined;
  let allTimesSign = true;

  for (let rowIndex = minRow; rowIndex <= maxRow; rowIndex++) {
    const row = rows[rowIndex];
    if (!row) continue;
    for (const columnIndex of selectedColumns) {
      const cell = row.cells[columnIndex];
      if (!cell) continue;
      selectedCount += 1;
      const value = cell.text.trim();
      if (!value) continue;
      nonEmptyCount += 1;
      const parsed = parseNumericValue(value);
      if (parsed === null) continue;

      numericCount += 1;
      family = mergeStatFamily(family, parsed.dimension);
      sum += parsed.value;
      min = Math.min(min, parsed.value);
      max = Math.max(max, parsed.value);

      if (
        parsed.dimension === 'number' ||
        parsed.dimension === 'percent' ||
        parsed.dimension === 'currency'
      ) {
        const kind =
          parsed.dimension === 'percent'
            ? 'percent'
            : parsed.dimension === 'currency'
              ? 'currency'
              : 'number';
        if (scalarKind === null) {
          scalarKind = kind;
        } else if (scalarKind !== kind) {
          scalarUniform = false;
        }
        if (parsed.dimension === 'currency') {
          if (currencySymbol === undefined) {
            currencySymbol = parsed.currencySymbol;
          } else if (currencySymbol !== parsed.currencySymbol) {
            scalarUniform = false;
          }
        }
      }
      if (parsed.dimension === 'multiplier') {
        allTimesSign = allTimesSign && parsed.multiplierSymbol === '×';
      }
    }
  }

  if (selectedCount === 0) return null;
  const canAggregate =
    numericCount > 0 &&
    family !== null &&
    family !== 'mixed' &&
    (family !== 'scalar' || scalarUniform);

  let format: SelectionStatisticsFormat = 'number';
  if (
    numericCount > 0 &&
    family !== null &&
    family !== 'mixed' &&
    (family !== 'scalar' || scalarUniform)
  ) {
    if (family === 'scalar') {
      format =
        scalarKind === 'percent'
          ? 'percent'
          : scalarKind === 'currency' && currencySymbol
            ? 'currency'
            : 'number';
    } else if (family === 'bytes-base' || family === 'bytes-dec') {
      format = 'bytes-dec';
    } else {
      format = family;
    }
  }

  return {
    selectedCount,
    nonEmptyCount,
    numericCount,
    canAggregate,
    sum: canAggregate ? sum : 0,
    average: canAggregate ? sum / numericCount : 0,
    min: canAggregate ? min : 0,
    max: canAggregate ? max : 0,
    format,
    currencySymbol: format === 'currency' ? currencySymbol : undefined,
    multiplierSymbol:
      format === 'multiplier' ? (allTimesSign ? '×' : 'x') : undefined,
  };
}

function formatScaledUnit(
  value: number,
  unit: string,
  locale: string,
  space: string,
): string {
  const normalized = Object.is(value, -0) || Math.abs(value) < 5e-4 ? 0 : value;
  const formatted = new Intl.NumberFormat(locale, {
    maximumFractionDigits: 3,
  }).format(normalized);
  return `${formatted}${space}${unit}`;
}

function formatBytesStatistic(
  bytes: number,
  base: 1000 | 1024,
  units: readonly string[],
  locale: string,
): string {
  const abs = Math.abs(bytes);
  let unitIndex = 0;
  let scaled = bytes;
  while (unitIndex < units.length - 1 && Math.abs(scaled) >= base) {
    scaled /= base;
    unitIndex += 1;
  }
  return formatScaledUnit(
    abs === 0 ? 0 : scaled,
    units[unitIndex]!,
    locale,
    ' ',
  );
}

function formatDurationStatistic(ms: number, locale: string): string {
  const abs = Math.abs(ms);
  if (abs === 0) return '0 ms';
  if (abs < 1e-3) return formatScaledUnit(ms * 1e6, 'ns', locale, ' ');
  if (abs < 1) return formatScaledUnit(ms * 1e3, 'µs', locale, ' ');
  if (abs < 1_000) return formatScaledUnit(ms, 'ms', locale, ' ');
  if (abs < 60_000) return formatScaledUnit(ms / 1_000, 's', locale, ' ');
  return formatScaledUnit(ms / 60_000, 'min', locale, ' ');
}

export function formatSelectionStatistic(
  value: number,
  statistics: SelectionStatistics,
  language: string,
): string {
  const normalizedValue = Object.is(value, -0) ? 0 : value;
  const locale = language === 'en' ? 'en-US' : language;
  if (statistics.format === 'percent') {
    const roundedPercent =
      Math.abs(normalizedValue) < 5e-7 ? 0 : normalizedValue;
    return new Intl.NumberFormat(locale, {
      style: 'percent',
      maximumFractionDigits: 6,
    }).format(roundedPercent);
  }
  if (statistics.format === 'duration') {
    return formatDurationStatistic(normalizedValue, locale);
  }
  if (statistics.format === 'bytes-dec') {
    return formatBytesStatistic(
      normalizedValue,
      1000,
      DECIMAL_BYTE_UNITS,
      locale,
    );
  }
  if (statistics.format === 'bytes-bin') {
    return formatBytesStatistic(
      normalizedValue,
      1024,
      BINARY_BYTE_UNITS,
      locale,
    );
  }
  if (statistics.format === 'multiplier') {
    return formatScaledUnit(
      normalizedValue,
      statistics.multiplierSymbol ?? 'x',
      locale,
      '',
    );
  }

  const roundedScalar = Math.abs(normalizedValue) < 5e-7 ? 0 : normalizedValue;
  const numberFormatter = new Intl.NumberFormat(locale, {
    maximumFractionDigits: 6,
  });
  if (statistics.format === 'currency' && statistics.currencySymbol) {
    const parts = numberFormatter.formatToParts(roundedScalar);
    const firstDigit = parts.findIndex(
      (part) =>
        part.type === 'integer' ||
        part.type === 'group' ||
        part.type === 'decimal',
    );
    if (firstDigit === -1) return parts.map((part) => part.value).join('');
    const sign = parts
      .slice(0, firstDigit)
      .map((part) => part.value)
      .join('');
    const magnitude = parts
      .slice(firstDigit)
      .map((part) => part.value)
      .join('');
    return `${sign}${statistics.currencySymbol}${magnitude}`;
  }
  return numberFormatter.format(roundedScalar);
}
