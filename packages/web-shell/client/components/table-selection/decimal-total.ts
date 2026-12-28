/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Align only parser-approved number spellings, never arbitrary cell strings.
export class DecimalTotal {
  private units = 0n;
  private places = 0;

  add(value: number) {
    if (Number.isSafeInteger(value) && this.places === 0) {
      this.units += BigInt(value);
      return;
    }
    const [base, exponent = '0'] = String(value).split('e');
    const [whole, fraction = ''] = base!.split('.');
    const places = fraction.length - Number(exponent);
    if (places > this.places) {
      this.units *= 10n ** BigInt(places - this.places);
      this.places = places;
    }
    this.units +=
      BigInt(whole! + fraction) * 10n ** BigInt(this.places - places);
  }

  value() {
    return Number(`${this.units}e-${this.places}`);
  }

  format(language: string, count = 1) {
    const divisor = BigInt(count);
    const magnitude = this.units < 0n ? -this.units : this.units;
    // Keep at least six fractional digits for division, even for a mean
    // smaller than the smallest input. Never round an exact sum to double.
    const places = Math.max(6, this.places + String(count).length);
    const numerator = magnitude * 10n ** BigInt(places - this.places);
    const digits = String((numerator + divisor / 2n) / divisor).padStart(
      places + 1,
      '0',
    );
    const whole = BigInt(digits.slice(0, -places));
    const tail = digits.slice(-places).replace(/0+$/, '');
    const formatter = new Intl.NumberFormat(language);
    const integer = formatter.format(this.units < 0n ? -whole || -0 : whole);
    const point = formatter
      .formatToParts(0.1)
      .find((part) => part.type === 'decimal')!.value;
    return (
      integer +
      (tail &&
        point +
          tail.replace(/\d/g, (digit) => formatter.format(Number(digit)))) +
      (numerator % divisor ? ' ≈' : '')
    );
  }
}
