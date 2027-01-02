/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { expect, it } from 'vitest';
import {
  CORE_NATIVE_PLATFORM_SPECS,
  NATIVE_PLATFORM_SPECS,
} from '../release-packages.mjs';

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

// prepare-runtime.js keeps a self-contained copy of the release matrix so it
// stays runnable inside isolated desktop fixtures. Only desktop-release.yml
// runs test-release.js, so this is the sole PR-time gate on that copy: a target
// left behind there fails open at packaging time instead of failing closed.
it('desktop packaging mirrors the release matrix for every desktop target', () => {
  const source = readFileSync(
    join(repoRoot, 'packages/desktop/scripts/prepare-runtime.js'),
    'utf8',
  );
  const anchor = /const VENDOR_TARGET_SPECS = new Map\((\[[\s\S]*?\n\])\);/g;
  const matches = [...source.matchAll(anchor)];
  expect(matches).toHaveLength(1);
  const entries = vm.runInNewContext(`(${matches[0][1]})`);
  expect(entries.length).toBeGreaterThan(0);

  expect(entries.map(([id]) => id).sort()).toEqual(
    CORE_NATIVE_PLATFORM_SPECS.map((spec) => spec.id).sort(),
  );

  const drifted = entries
    .map(([id, spec]) => {
      const release = NATIVE_PLATFORM_SPECS.find((spec) => spec.id === id);
      const want = [...release.requiredTools].sort();
      const got = [...spec.requiredTools].sort();
      // `os` drives the helper leaf name (win32 keeps `.exe`) and the chmod
      // guard, so a drift there misnames binaries rather than only changing a
      // label.
      return spec.os === release.os &&
        spec.vendorDir === release.vendorDir &&
        got.join(',') === want.join(',')
        ? null
        : `${id}: desktop=${spec.os}/${spec.vendorDir}/[${got}] release=${release.os}/${release.vendorDir}/[${want}]`;
    })
    .filter(Boolean);
  expect(drifted).toEqual([]);
});
