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
 *
 * Running the four rules above against the whole tree makes every open PR pay
 * for a pin that a concurrent merge exhausted, so CI enforces a diff-scoped
 * guard instead (`--diff`), and the same guard is reachable locally without a
 * token (`--local`, `--staged`). The repo-wide scan stays the default for
 * manual runs and for the drift tracking that tightens the manifest.
 */

import {
  appendFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  escapeAnnotation,
  escapeAnnotationProp,
  escapeMarkdownCell,
  firstLine,
  hasBypassLabel,
  measureDiff,
  measureWorkingTree,
  parseScopeArgs,
  runGitCommand,
} from '../.github/scripts/check-test-file-size.mjs';
import { curlJson } from '../.github/scripts/check-test-growth.mjs';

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

export const MAX_LARGE_FILE_NET_GROWTH = 15;
export const BYPASS_LABEL = 'large-file-approved';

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

/**
 * Diff-scoped production guard: only files this change touches are judged, so
 * a pin exhausted by a concurrent merge cannot redden an unrelated PR.
 *
 * A file is "large" once it is pinned or already sits at/above the threshold.
 * Crossing the threshold is blocked outright; an already-large file may grow
 * by at most MAX_LARGE_FILE_NET_GROWTH net lines. Shrinking is always allowed.
 * Records carry the same shape as the test-file guard's.
 */
export function evaluateProductionFileDiff(manifest, records, renames) {
  const threshold = manifest?.largeFileThreshold;
  if (!Number.isInteger(threshold) || threshold <= 0) {
    throw new Error(
      'ratchet manifest must declare a positive integer largeFileThreshold',
    );
  }
  const pins = manifest.pins ?? {};
  const red = [];
  const green = [];

  for (const record of records) {
    const { path, status, headLines, added, deleted } = record;
    if (status === 'D' || !isMeasuredProductionFile(path)) continue;
    const move = renames?.get(path);
    const isNew = status === 'A' && !move;
    const netDelta = move
      ? headLines - move.oldLines
      : isNew
        ? headLines
        : added - deleted;
    const baseLines = move
      ? move.oldLines
      : isNew
        ? 0
        : Math.max(0, headLines - netDelta);
    const pinned =
      Object.hasOwn(pins, path) || (move && Object.hasOwn(pins, move.oldPath));
    const wasLarge = pinned || baseLines >= threshold;
    const entry = { path, isNew, pinned, baseLines, headLines, netDelta };

    let reason;
    if (!wasLarge && headLines >= threshold) {
      reason = isNew
        ? `new file has ${headLines} lines, at or above the ${threshold}-line threshold`
        : `crossed the ${threshold}-line threshold (${baseLines} -> ${headLines})`;
    } else if (wasLarge && netDelta > MAX_LARGE_FILE_NET_GROWTH) {
      reason = `grew by ${netDelta} net lines to ${headLines}, above the +${MAX_LARGE_FILE_NET_GROWTH} allowance for large files`;
    }

    if (reason) red.push({ ...entry, reason });
    else green.push(entry);
  }

  return { red, green };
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

const git = runGitCommand;

// The manifest's ceilings are in `wc -l` units, so head sizes must be counted
// the same way here rather than with the test guard's logical-line counter.
// `resolve` lets measureWorkingTree pass paths anchored at the repo root.
function readWorkingTreeLines(filePath) {
  const fullPath = resolve(process.cwd(), filePath);
  return existsSync(fullPath) ? countNewlines(readFileSync(fullPath)) : 0;
}

function renderAnnotations(result, { bypassed = false } = {}) {
  return result.red.map((item) => {
    const level = bypassed ? 'warning' : 'error';
    const title = bypassed
      ? 'Production file size limit (bypassed)'
      : 'Production file size limit';
    const guidance = bypassed
      ? ` Bypassed by label '${BYPASS_LABEL}'.`
      : ` Extract helper modules into a sibling file instead of growing this one (or apply the '${BYPASS_LABEL}' label if justified). Re-run locally with 'npm run check:file-sizes'.`;
    return `::${level} file=${escapeAnnotationProp(item.path)},line=1,title=${escapeAnnotationProp(title)}::${escapeAnnotation(`${item.reason}.${guidance}`)}`;
  });
}

function renderSummary(result, { bypassed = false, threshold } = {}) {
  if (result.red.length === 0) return '';
  const rows = result.red.map(
    (item) =>
      `| ${bypassed ? 'Bypassed' : 'Blocked'} | \`${escapeMarkdownCell(item.path)}\` | ${item.isNew ? 'new' : item.baseLines} | ${item.headLines} | ${item.netDelta > 0 ? '+' : ''}${item.netDelta} | ${escapeMarkdownCell(item.reason)} |`,
  );
  return [
    '### Production file size',
    '',
    '| Status | File | Base lines | Head lines | Net delta | Reason |',
    '| --- | --- | ---: | ---: | ---: | --- |',
    ...rows,
    '',
    `A file at or above ${threshold} lines (or already pinned) may grow by at most +${MAX_LARGE_FILE_NET_GROWTH} net lines per change; crossing the threshold is blocked outright. Extract helper modules, or have a maintainer add the \`${BYPASS_LABEL}\` label. Re-run both file size guards locally with \`npm run check:file-sizes\`.`,
    '',
  ].join('\n');
}

function emit(result, { base, bypassed, json, threshold, candidate, baseRef }) {
  if (json) {
    console.log(JSON.stringify({ base, bypassed, ...result }, null, 2));
    return;
  }
  if (!baseRef && candidate === 'HEAD~1') {
    console.error(
      'warning: neither origin/main nor main resolved; comparing only the last commit (HEAD~1). Pass --local <ref> to widen the base.',
    );
  }
  const summary = renderSummary(result, { bypassed, threshold });
  if (summary) {
    console.log(`Base ${base.slice(0, 12)}\n\n${summary}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
    }
  } else {
    console.log(
      `Production file size check passed (base ${base.slice(0, 12)}, ${result.green.length} changed production file(s) within limits).`,
    );
  }
  for (const annotation of renderAnnotations(result, { bypassed })) {
    console.log(annotation);
  }
}

/**
 * A pure move of a large/pinned file surfaces as D(old)+A(new) under
 * `--no-renames`, which would judge the destination as a brand-new file. Pair
 * the two through a rename-enabled name-status pass and carry the pin lineage
 * so a content-identical move is zero growth and an edited move is judged
 * against the source's size.
 */
async function renameLineage(base, head, scope = []) {
  const args = ['diff', '--name-status', '-M', '-z', ...scope, base];
  if (head) args.push(head);
  const parts = (await git(...args)).split('\0');
  const renames = new Map();
  let i = 0;
  while (i < parts.length && parts[i]) {
    if (parts[i].startsWith('R') && i + 2 < parts.length) {
      const oldPath = parts[i + 1];
      const newPath = parts[i + 2];
      let oldLines = 0;
      try {
        oldLines = countNewlines(await git('show', `${base}:${oldPath}`));
      } catch {
        oldLines = 0;
      }
      renames.set(newPath, { oldPath, oldLines });
      i += 3;
    } else {
      i += 2;
    }
  }
  return renames;
}

async function runDiffMode(manifest, options) {
  const { GITHUB_TOKEN, BASE_SHA, HEAD_SHA, GITHUB_REPOSITORY, PR_NUMBER } =
    process.env;
  if (!GITHUB_TOKEN || !BASE_SHA || !HEAD_SHA || !GITHUB_REPOSITORY) {
    console.log(
      '::error::production file size: BASE_SHA, HEAD_SHA, GITHUB_REPOSITORY or ' +
        'GITHUB_TOKEN missing; failing the check',
    );
    process.exitCode = 1;
    return;
  }

  const fetchJson = (path) => curlJson(path, GITHUB_TOKEN);
  let measured;
  try {
    measured = await measureDiff({
      fetchJson,
      runGit: git,
      readLines: readWorkingTreeLines,
      repo: GITHUB_REPOSITORY,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      isTracked: isMeasuredProductionFile,
    });
  } catch (error) {
    console.log(
      `::error::production file size check could not run (${firstLine(error.message)}); failing the check`,
    );
    process.exitCode = 1;
    return;
  }

  let renames;
  try {
    renames = await renameLineage(measured.mergeBase, HEAD_SHA);
  } catch (error) {
    console.log(
      `::error::production file size check could not run (${firstLine(error.message)}); failing the check`,
    );
    process.exitCode = 1;
    return;
  }

  const result = evaluateProductionFileDiff(
    manifest,
    measured.records,
    renames,
  );
  let bypassed = false;
  if (result.red.length > 0 && PR_NUMBER) {
    try {
      bypassed = await hasBypassLabel({
        fetchJson,
        repo: GITHUB_REPOSITORY,
        prNumber: PR_NUMBER,
        label: BYPASS_LABEL,
      });
    } catch (error) {
      console.log(
        `::warning::production file size: could not check PR labels (${firstLine(error.message)})`,
      );
    }
  }

  emit(result, {
    base: measured.mergeBase,
    bypassed,
    json: options.json,
    threshold: manifest.largeFileThreshold,
  });
  if (result.red.length > 0 && !bypassed) process.exitCode = 1;
}

async function runLocalMode(manifest, options) {
  let measured;
  try {
    measured = await measureWorkingTree({
      runGit: git,
      readLines: readWorkingTreeLines,
      countLines: countNewlines,
      baseRef: options.baseRef,
      staged: options.mode === 'staged',
      paths: options.paths,
      isTracked: isMeasuredProductionFile,
    });
  } catch (error) {
    console.error(
      `production file size check could not run (${firstLine(error.message)}); failing the check`,
    );
    process.exitCode = 1;
    return;
  }

  let renames;
  try {
    renames = await renameLineage(
      measured.base,
      undefined,
      options.mode === 'staged' ? ['--cached'] : [],
    );
  } catch (error) {
    console.error(
      `production file size check could not run (${firstLine(error.message)}); failing the check`,
    );
    process.exitCode = 1;
    return;
  }

  const result = evaluateProductionFileDiff(
    manifest,
    measured.records,
    renames,
  );
  emit(result, {
    base: measured.base,
    bypassed: false,
    json: options.json,
    threshold: manifest.largeFileThreshold,
    candidate: measured.candidate,
    baseRef: options.baseRef,
  });
  if (result.red.length > 0) process.exitCode = 1;
}

function parseArgs(argv) {
  const options = { mode: 'repo', json: false, paths: [] };
  let i = 0;
  while (i < argv.length) {
    if (argv[i] === '--diff') {
      options.mode = 'diff';
      i++;
      continue;
    }
    const next = parseScopeArgs(argv, i, options);
    if (next === i) throw new Error(`unknown argument: ${argv[i]}`);
    i = next;
  }
  return options;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(firstLine(error.message));
    process.exitCode = 1;
    return;
  }
  const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const manifest = loadDefaultManifest(repoRoot);

  if (options.mode === 'diff') {
    await runDiffMode(manifest, options);
    return;
  }
  if (options.mode !== 'repo') {
    await runLocalMode(manifest, options);
    return;
  }

  const sizes = measureProductionFiles(repoRoot);
  const violations = evaluateRatchet(manifest, sizes);
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          measured: sizes.size,
          pinned: Object.keys(manifest.pins).length,
          violations,
        },
        null,
        2,
      ),
    );
  } else if (violations.length > 0) {
    console.error(
      `TS file-size ratchet failed (${violations.length} violation(s)):`,
    );
    for (const violation of violations) {
      console.error(`  - ${violation}`);
    }
  } else {
    console.log(
      `TS file-size ratchet passed: ${sizes.size} production files measured, ${Object.keys(manifest.pins).length} pinned (threshold=${manifest.largeFileThreshold}, globalMaxLines=${manifest.globalMaxLines}).`,
    );
  }
  if (violations.length > 0) process.exitCode = 1;
}

if (isMainModule()) {
  await main();
}
