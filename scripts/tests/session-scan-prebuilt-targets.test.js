/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { NATIVE_PLATFORM_SPECS } from '../release-packages.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const scannerSource = readFileSync(
  join(repoRoot, 'packages/core/src/services/session-scanner.ts'),
  'utf8',
);

function readPrebuiltTargets() {
  const anchor =
    /const PREBUILT_SESSION_SCAN_TARGETS = new Set\(\[([\s\S]*?)\]\);/g;
  const matches = [...scannerSource.matchAll(anchor)];
  // A duplicated or renamed declaration must fail loudly rather than have the
  // guard silently read the first of several sets.
  expect(matches).toHaveLength(1);
  const entries = [...matches[0][1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  expect(entries.length).toBeGreaterThan(0);
  return entries;
}

it('mirrors the release matrix targets that ship a prebuilt session-scan', () => {
  const shippedByRelease = NATIVE_PLATFORM_SPECS.filter((spec) =>
    spec.requiredTools.includes('session-scan'),
  ).map((spec) => spec.vendorDir);

  // Non-vacuity: the release matrix must actually declare such targets.
  expect(shippedByRelease.length).toBeGreaterThan(0);
  // S3 extended coverage to every native platform: x64-darwin and x64-win32
  // now ship a prebuilt session-scan, so no native target is ripgrep-only.
  expect([...shippedByRelease].sort()).toEqual(
    [...NATIVE_PLATFORM_SPECS.map((spec) => spec.vendorDir)].sort(),
  );
  expect(shippedByRelease).toEqual(
    expect.arrayContaining(['x64-darwin', 'x64-win32']),
  );

  const declared = readPrebuiltTargets();
  expect([...declared].sort()).toEqual([...shippedByRelease].sort());
});
