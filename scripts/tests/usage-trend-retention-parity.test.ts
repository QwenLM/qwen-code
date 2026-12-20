/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// The trend board reads the daemon's per-model sample arrays, so its caps must
// equal the retention caps that produce them. Neither module can import the
// other's constant: web-shell does not depend on core, and the trend module is
// not in web-shell's exports map. The pairs are compared as source instead. A
// desync is invisible to every package suite — the exact-cap pins import the
// web-shell exports, so raising core retention alone keeps them green while the
// legacy `timed === undefined` completeness heuristic and the `{count}` notes
// report the wrong limit.
const repoRoot = resolve(import.meta.dirname, '../..');
const source = (path: string) => readFileSync(join(repoRoot, path), 'utf8');

function exportedNumber(text: string, name: string): number {
  const match = new RegExp(`export const ${name} = (\\d+);`).exec(text);
  if (!match) throw new Error(`${name} is no longer a plain numeric export`);
  return Number(match[1]);
}

describe('usage trend sample caps match core stats retention', () => {
  const core = source('packages/core/src/telemetry/uiTelemetry.ts');
  const trend = source(
    'packages/web-shell/client/components/artifacts/usageTrend.ts',
  );

  it('keeps TIMING_SAMPLE_CAP equal to MAX_TIMING_SAMPLES', () => {
    expect(exportedNumber(trend, 'TIMING_SAMPLE_CAP')).toBe(
      exportedNumber(core, 'MAX_TIMING_SAMPLES'),
    );
  });

  it('keeps FAILURE_SAMPLE_CAP equal to MAX_FAILURE_SAMPLES', () => {
    expect(exportedNumber(trend, 'FAILURE_SAMPLE_CAP')).toBe(
      exportedNumber(core, 'MAX_FAILURE_SAMPLES'),
    );
  });
});
