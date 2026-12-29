/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChartSample } from './chart-data';

function decimalMean(values: number[]) {
  // Use bounded chartNumber spellings, never raw cell strings. Allow up to
  // 324 fractional places, division by 100 rows and 17 significant digits.
  const precision = 17;
  const scale = 324 + 2 + precision;
  let sum = 0n;
  for (const value of values) {
    const [base, exp = '0'] = String(value).split('e');
    const [whole, fraction = ''] = base!.split('.');
    const shift = scale + Number(exp) - fraction.length;
    sum += BigInt(whole! + fraction) * 10n ** BigInt(shift);
  }
  if (sum === 0n) return '0';

  const magnitude = sum < 0n ? -sum : sum;
  const count = BigInt(values.length);
  const length = String(magnitude / count).length;
  // chartNumber accepts canonical round-tripping decimals with at most 17
  // significant digits and magnitude <= MAX_SAFE_INTEGER. Keep the scale
  // nonnegative for callers with more rows than the 100-row UI sample.
  const exponent = length - precision;
  const numerator =
    exponent < 0 ? magnitude * 10n ** BigInt(-exponent) : magnitude;
  const divisor = count * 10n ** BigInt(Math.max(0, exponent));
  const rounded = String((numerator + divisor / 2n) / divisor);
  const prefix = (numerator % divisor ? '≈ ' : '') + (sum < 0n ? '-' : '');
  const point = rounded.length + length - precision - scale;
  const digits = rounded.replace(/0+$/, '');
  if (point < -5) {
    const tail = digits.slice(1);
    return `${prefix}${digits[0]}${tail && `.${tail}`}e${point - 1}`;
  }
  if (point <= 0) return `${prefix}0.${'0'.repeat(-point)}${digits}`;
  const tail = digits.slice(point);
  return prefix + rounded.slice(0, point) + (tail && `.${tail}`);
}

export function isNonblank(value: string | number | boolean | null) {
  return value !== null && (typeof value !== 'string' || value.trim() !== '');
}

export function columnProfile(column: ChartSample['columns'][number]) {
  const nulls = column.values.filter((value) => value === null).length;
  const nonblank = column.values.filter(isNonblank);
  const distinct = new Set(nonblank).size;
  const values = column.numbers.filter((value) => value !== null);
  return {
    nulls,
    blank: column.values.length - nonblank.length - nulls,
    nonblank: nonblank.length,
    distinct,
    repeats: nonblank.length - distinct,
    numeric: values.length,
    stats: values.length
      ? {
          min: Math.min(...values),
          max: Math.max(...values),
          mean: decimalMean(values),
        }
      : undefined,
  };
}
