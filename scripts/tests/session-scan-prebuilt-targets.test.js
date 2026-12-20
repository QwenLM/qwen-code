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

  // Non-vacuity: the release matrix must actually declare such targets, and
  // the ripgrep-only targets must stay out of the shipped set.
  expect(shippedByRelease.length).toBeGreaterThan(0);
  const ripgrepOnly = NATIVE_PLATFORM_SPECS.filter(
    (spec) => !spec.requiredTools.includes('session-scan'),
  ).map((spec) => spec.vendorDir);
  expect(ripgrepOnly).toEqual(
    expect.arrayContaining(['x64-darwin', 'x64-win32']),
  );

  const declared = readPrebuiltTargets();
  expect([...declared].sort()).toEqual([...shippedByRelease].sort());
  for (const target of ripgrepOnly) {
    expect(declared).not.toContain(target);
  }
});
