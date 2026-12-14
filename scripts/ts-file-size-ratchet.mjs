/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * TypeScript/TSX production file-size ratchet.
 *
 * Mirrors packages/managed-agent-server's ClassSizeRatchetTest for the core
 * TypeScript packages so oversized files cannot silently keep growing:
 *   1. No measured production file exceeds `globalMaxLines`.
 *   2. No pinned file exceeds its per-file ceiling in `ts-file-size-ratchet.json`.
 *   3. Every measured production file at or above `largeFileThreshold` is pinned.
 *   4. Every pin maps to an existing measured production file (no stale pins).
 *
 * Ratchet discipline: ceilings only ever go DOWN. When a file shrinks, lower
 * its ceiling; when a file is deleted or renamed, remove its pin.
 * See docs/design/2026-12-03-ts-file-size-ratchet.md.
 */

import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SOURCE_ROOTS = [
  'packages/core/src',
  'packages/cli/src',
  'packages/web-shell/client',
  'packages/acp-bridge/src',
  'packages/sdk-protocol/src',
  'packages/sdk-typescript/src',
  'packages/serve/src',
  'packages/settings/src',
  'packages/channels',
];

const DIRECT_PREFIXES = [
  'packages/core/src/',
  'packages/cli/src/',
  'packages/web-shell/client/',
  'packages/acp-bridge/src/',
  'packages/sdk-protocol/src/',
  'packages/sdk-typescript/src/',
  'packages/serve/src/',
  'packages/settings/src/',
];

const CHANNEL_SRC_RE = /^packages\/channels\/[^/]+\/src\//;
const TS_EXTENSION_RE = /\.(?:ts|tsx)$/;
const EXCLUDED_FILENAME_RE =
  /(?:\.(?:test|spec)(?:\.[^/]+)?\.(?:ts|tsx)|\.(?:d|generated|type-test|test-fixtures?|test-helpers?)\.(?:ts|tsx)|(?:^|\/|[-.])(?:test-mocks?|test-utils|test-helpers?|test-fixtures?|test-setup|testUtils)\.(?:ts|tsx)|(?:^|\/)test-tls-cert\.ts)$/;
const EXCLUDED_SEGMENT_RE =
  /(?:^|\/)(?:__tests__|__mocks__|__fixtures__|__snapshots__|__e2e__|fixtures|mocks|test-utils|testUtils|generated|locales|node_modules|dist)\//;
const WEB_SHELL_NON_PROD_RE =
  /^packages\/web-shell\/client\/(?:i18n(?:-|\.|\/)|(?:e2e|test)\/)/;
const GENERATED_DATA_TABLES = new Set([
  // Generated UTS #39 confusables lookup table (also excluded in eslint.config.js).
  'packages/web-shell/client/utils/unicodeConfusables.ts',
]);

const WALK_SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '__tests__',
  '__mocks__',
  '__fixtures__',
  '__snapshots__',
  '__e2e__',
  'fixtures',
  'mocks',
  'test-utils',
  'testUtils',
  'generated',
  'locales',
]);

export function toPosixPath(filePath) {
  return filePath.replace(/\\/g, '/');
}

export function isMeasuredProductionFile(repoRelativePath) {
  const normalized = toPosixPath(repoRelativePath);
  const inScope =
    DIRECT_PREFIXES.some((prefix) => normalized.startsWith(prefix)) ||
    CHANNEL_SRC_RE.test(normalized);
  if (!inScope) return false;
  if (!TS_EXTENSION_RE.test(normalized)) return false;
  if (EXCLUDED_FILENAME_RE.test(normalized)) return false;
  if (EXCLUDED_SEGMENT_RE.test(normalized)) return false;
  if (WEB_SHELL_NON_PROD_RE.test(normalized)) return false;
  if (GENERATED_DATA_TABLES.has(normalized)) return false;
  return true;
}

export function countNewlines(content) {
  const buf = typeof content === 'string' ? Buffer.from(content) : content;
  let lines = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) lines++;
  }
  return lines;
}

export function measureProductionFiles(repoRoot, sourceRoots = SOURCE_ROOTS) {
  const sizes = new Map();

  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (WALK_SKIP_DIRS.has(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const rel = toPosixPath(relative(repoRoot, fullPath));
        if (!isMeasuredProductionFile(rel)) continue;
        sizes.set(rel, countNewlines(readFileSync(fullPath)));
      }
    }
  }

  for (const root of sourceRoots) {
    const absRoot = join(repoRoot, root);
    if (!existsSync(absRoot)) {
      throw new Error(`Configured source root does not exist: ${root}`);
    }
    walk(absRoot);
  }

  return sizes;
}

export function evaluateRatchet(manifest, sizes) {
  const violations = [];

  if (
    !manifest ||
    typeof manifest !== 'object' ||
    Array.isArray(manifest) ||
    !manifest.pins ||
    typeof manifest.pins !== 'object' ||
    Array.isArray(manifest.pins)
  ) {
    return ['ratchet manifest must be an object containing a `pins` map'];
  }

  const { largeFileThreshold, globalMaxLines, pins } = manifest;

  if (!Number.isInteger(largeFileThreshold) || largeFileThreshold <= 0) {
    violations.push(
      `largeFileThreshold must be a positive integer (got ${String(largeFileThreshold)})`,
    );
  }
  if (
    !Number.isInteger(globalMaxLines) ||
    globalMaxLines <= 0 ||
    (Number.isInteger(largeFileThreshold) &&
      globalMaxLines < largeFileThreshold)
  ) {
    violations.push(
      `globalMaxLines must be an integer >= largeFileThreshold (got ${String(globalMaxLines)})`,
    );
  }

  const pinEntries = Object.entries(pins);
  if (pinEntries.length === 0) {
    violations.push('ratchet manifest `pins` must not be empty');
  }

  for (let i = 0; i < pinEntries.length; i++) {
    const [file, ceiling] = pinEntries[i];
    if (i > 0 && pinEntries[i - 1][0] >= file) {
      violations.push(
        `ratchet pin keys must be sorted in ascending ASCII order ("${pinEntries[i - 1][0]}" precedes "${file}")`,
      );
    }
    if (!Number.isInteger(ceiling) || ceiling <= 0) {
      violations.push(
        `ratchet pin "${file}" must have a positive integer ceiling (got ${String(ceiling)})`,
      );
      continue;
    }
    if (Number.isInteger(globalMaxLines) && ceiling > globalMaxLines) {
      violations.push(
        `ratchet pin "${file}" ceiling ${ceiling} exceeds globalMaxLines ${globalMaxLines}`,
      );
    }
    if (!sizes.has(file)) {
      violations.push(
        `stale ratchet pin "${file}" no longer maps to a measured production file; remove it from scripts/ts-file-size-ratchet.json`,
      );
    }
  }

  for (const [file, lines] of sizes.entries()) {
    if (Number.isInteger(globalMaxLines) && lines > globalMaxLines) {
      violations.push(
        `${file} has ${lines} lines, above the global ceiling ${globalMaxLines} (the ceiling only ratchets down)`,
      );
    }
    const ceiling = Object.hasOwn(pins, file) ? pins[file] : undefined;
    if (Number.isInteger(ceiling) && lines > ceiling) {
      violations.push(
        `${file} grew to ${lines} lines, above its ratchet ceiling ${ceiling} (ceilings only go down; extract helper modules instead)`,
      );
    }
    if (
      ceiling === undefined &&
      Number.isInteger(largeFileThreshold) &&
      lines >= largeFileThreshold
    ) {
      violations.push(
        `${file} reached ${lines} lines (>= ${largeFileThreshold}) without a pin; extract helper modules or add an explicit pin in scripts/ts-file-size-ratchet.json`,
      );
    }
  }

  return violations;
}

export function loadDefaultManifest(
  repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url))),
) {
  const manifestPath = join(repoRoot, 'scripts/ts-file-size-ratchet.json');
  return JSON.parse(readFileSync(manifestPath, 'utf8'));
}

function isMainModule() {
  if (!process.argv[1]) return false;
  let invokedPath;
  try {
    invokedPath = realpathSync(process.argv[1]);
  } catch {
    invokedPath = resolve(process.argv[1]);
  }
  return pathToFileURL(invokedPath).href === import.meta.url;
}

if (isMainModule()) {
  const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const manifest = loadDefaultManifest(repoRoot);
  const sizes = measureProductionFiles(repoRoot);
  const violations = evaluateRatchet(manifest, sizes);
  if (violations.length > 0) {
    console.error(
      `TS file-size ratchet failed (${violations.length} violation(s)):`,
    );
    for (const violation of violations) {
      console.error(`  - ${violation}`);
    }
    process.exit(1);
  }
  console.log(
    `TS file-size ratchet passed: ${sizes.size} production files measured, ${Object.keys(manifest.pins).length} pinned (threshold=${manifest.largeFileThreshold}, globalMaxLines=${manifest.globalMaxLines}).`,
  );
}
