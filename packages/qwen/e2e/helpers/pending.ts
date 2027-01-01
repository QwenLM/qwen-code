/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { runs } from './run-qwen.js';

/**
 * A compatibility item that is not implemented yet.
 *
 * Unlike `it.fails`, which accepts any failure, the case passes only while
 * `contract` fails the way it fails today: every pattern in `today` must
 * match the assertion message or the last run's stderr / stdout. A changed
 * failure goes red as a diff, and so does the item landing; then turn the
 * case into a plain `it`.
 */
export function pending(
  name: string,
  today: RegExp[],
  contract: () => Promise<void>,
): void {
  it(name, async () => {
    const start = runs.length;
    const failure = await contract().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(
      failure,
      'the contract holds now; make this case a plain it',
    ).toBeDefined();
    const run = runs.slice(start).at(-1);
    const seen = [
      failure instanceof Error ? failure.message : String(failure),
      run?.stderr ?? '',
      run?.stdout ?? '',
    ].join('\n');
    for (const pattern of today) expect(seen).toMatch(pattern);
  });
}
