/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Diff-scoped TypeScript/TSX production file-size guard.
 *
 * Prevents oversized production TS/TSX modules from growing unchecked without
 * maintaining a repo-wide static line-count manifest:
 *   - Green  (<= 2,000 lines, or small edits within budget): silent pass.
 *   - Yellow (advisory, never blocks CI): a new 2,001–5,000 line file, an
 *     existing one growing by >= +80 net lines, or an existing file crossing
 *     the hard ceiling from below it. Emits a warning and a job summary table.
 *   - Red    (> 5,000 lines): blocks CI when a PR adds a new file above the
 *     hard ceiling or grows an existing one by > +30 net lines (small bugfixes
 *     and formatting wraps stay allowed). Bypassed when the PR carries the
 *     `large-file-approved` label.
 *
 * Dependency-free (node:* builtins + git/curl) so it runs in `Lint & Static`
 * before installing dependencies.
 * See docs/design/2026-12-03-ts-file-size-ratchet.md.
 */

import { execFile } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { basename, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  escapeMarkdownCell,
  firstLine,
  measureWorkingTree as measureSharedWorkingTree,
} from '../.github/scripts/check-test-file-size.mjs';

const execFileAsync = promisify(execFile);

export const SOFT_LIMIT_LINES = 2000;
export const SOFT_MIN_NET_GROWTH = 80;
export const HARD_LIMIT_LINES = 5000;
export const HARD_MAX_NET_GROWTH = 30;
export const BYPASS_LABEL = 'large-file-approved';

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

const PARTIAL = [
  '-c',
  'extensions.partialClone=origin',
  '-c',
  'remote.origin.promisor=true',
];

const ZERO_SHA_RE = /^0+$/;
const CI_DIFF_REQUIRED_EVENTS = new Set([
  'pull_request',
  'merge_group',
  'push',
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

/** Counts logical lines matching `git diff --numstat`. */
export function countLogicalLines(content) {
  const buf = typeof content === 'string' ? Buffer.from(content) : content;
  if (buf.length === 0) return 0;
  let lines = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) lines++;
  }
  return buf[buf.length - 1] === 0x0a ? lines : lines + 1;
}

export function parseNameStatus(text) {
  const statuses = new Map();
  const parts = text.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (parts[i] && parts[i + 1]) {
      statuses.set(toPosixPath(parts[i + 1]), parts[i][0]);
    }
  }
  return statuses;
}

export function parseNumstatZ(text) {
  const entries = [];
  for (const chunk of text.split('\0')) {
    const match = /^(\d+)\t(\d+)\t([\s\S]+)$/.exec(chunk);
    if (match) {
      entries.push({
        added: +match[1],
        deleted: +match[2],
        path: toPosixPath(match[3]),
      });
    }
  }
  return entries;
}

export function suggestedSplitName(filePath) {
  const name = basename(toPosixPath(filePath));
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  return `${stem}-<topic>${ext || '.ts'}`;
}

/**
 * Classifies changed production TS/TSX files into red (blocking), yellow
 * (advisory), and green (quiet) buckets.
 */
export function evaluateProductionFileSizes(records) {
  const red = [];
  const yellow = [];
  const green = [];

  for (const record of records) {
    const { path, status, headLines, added, deleted } = record;
    const normalizedPath = toPosixPath(path);
    if (status === 'D' || !isMeasuredProductionFile(normalizedPath)) continue;
    const isNew = status === 'A';
    const netDelta = isNew ? headLines : added - deleted;
    const baseLines = isNew ? 0 : Math.max(0, headLines - netDelta);
    // Entering the oversized bucket happens once per file, so surface it even
    // when the growth itself stays inside the budget that keeps formatting
    // wraps quiet.
    const crossesHardLimit =
      !isNew && baseLines <= HARD_LIMIT_LINES && headLines > HARD_LIMIT_LINES;
    const entry = {
      path: normalizedPath,
      isNew,
      baseLines,
      headLines,
      netDelta,
      crossesHardLimit,
      suggestedSplit: suggestedSplitName(normalizedPath),
    };

    const hitsHardLimit =
      headLines > HARD_LIMIT_LINES && (isNew || netDelta > HARD_MAX_NET_GROWTH);
    if (hitsHardLimit) {
      red.push(entry);
      continue;
    }

    const hitsSoftLimit =
      headLines > SOFT_LIMIT_LINES &&
      (isNew || crossesHardLimit || netDelta >= SOFT_MIN_NET_GROWTH);
    if (hitsSoftLimit) {
      yellow.push(entry);
      continue;
    }

    green.push(entry);
  }

  return { red, yellow, green };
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
        sizes.set(rel, countLogicalLines(readFileSync(fullPath)));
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

const fmt = (n) => Math.abs(n).toLocaleString('en-US');
const signed = (n) => (n > 0 ? '+' : n < 0 ? '−' : '') + fmt(n);

function escapeAnnotation(value) {
  return String(value)
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

function escapeAnnotationProp(value) {
  return escapeAnnotation(value).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

export function renderAnnotations(result, { bypassed = false } = {}) {
  const lines = [];
  for (const item of result.red) {
    const level = bypassed ? 'warning' : 'error';
    const title = bypassed
      ? 'TypeScript file size limit (bypassed)'
      : 'TypeScript file size limit';
    const action = item.isNew
      ? `New production file has ${fmt(item.headLines)} lines (hard limit ${fmt(HARD_LIMIT_LINES)}).`
      : `Oversized production file grew by ${signed(item.netDelta)} lines to ${fmt(item.headLines)} lines (hard limit ${fmt(HARD_LIMIT_LINES)}, max net growth +${fmt(HARD_MAX_NET_GROWTH)}).`;
    const suffix = bypassed
      ? ` Bypassed by label '${BYPASS_LABEL}'.`
      : ` Extract new logic into a focused sibling module such as ${item.suggestedSplit} (or apply the '${BYPASS_LABEL}' label if justified). Re-run locally with 'npm run check:file-sizes'.`;
    lines.push(
      `::${level} file=${escapeAnnotationProp(item.path)},line=1,title=${escapeAnnotationProp(title)}::${escapeAnnotation(action + suffix)}`,
    );
  }

  for (const item of result.yellow) {
    const detail = item.isNew
      ? `New production file has ${fmt(item.headLines)} lines (soft target ${fmt(SOFT_LIMIT_LINES)}, hard limit ${fmt(HARD_LIMIT_LINES)}).`
      : item.crossesHardLimit
        ? `Production file crossed the hard limit: ${fmt(item.baseLines)} -> ${fmt(item.headLines)} lines (hard limit ${fmt(HARD_LIMIT_LINES)}) on a ${signed(item.netDelta)} net change within the +${fmt(HARD_MAX_NET_GROWTH)} budget.`
        : `Large production file grew by ${signed(item.netDelta)} lines to ${fmt(item.headLines)} lines (soft target ${fmt(SOFT_LIMIT_LINES)}).`;
    const guidance = ` Consider extracting cohesive helpers into ${item.suggestedSplit}.`;
    lines.push(
      `::warning file=${escapeAnnotationProp(item.path)},line=1,title=Large TypeScript file::${escapeAnnotation(detail + guidance)}`,
    );
  }

  return lines;
}

export function renderSummary(result, { bypassed = false } = {}) {
  if (result.red.length === 0 && result.yellow.length === 0) return '';

  const rows = [
    ...result.red.map(
      (item) =>
        `| ${bypassed ? 'Bypassed' : 'Blocked'} | \`${escapeMarkdownCell(item.path)}\` | ${item.isNew ? 'new' : fmt(item.baseLines)} | ${fmt(item.headLines)} | ${signed(item.netDelta)} | Extract into \`${escapeMarkdownCell(item.suggestedSplit)}\` |`,
    ),
    ...result.yellow.map(
      (item) =>
        `| Advisory | \`${escapeMarkdownCell(item.path)}\` | ${item.isNew ? 'new' : fmt(item.baseLines)} | ${fmt(item.headLines)} | ${signed(item.netDelta)} | Consider extracting \`${escapeMarkdownCell(item.suggestedSplit)}\` |`,
    ),
  ];

  const lines = [
    '### TypeScript production file size',
    '',
    '| Status | File | Base lines | Head lines | Net delta | Guidance |',
    '| --- | --- | ---: | ---: | ---: | --- |',
    ...rows,
    '',
  ];

  if (result.red.length > 0 && bypassed) {
    lines.push(
      `Hard-limit findings were bypassed because this PR carries the \`${BYPASS_LABEL}\` label.`,
      '',
    );
  } else if (result.red.length > 0) {
    lines.push(
      `Small edits and formatting changes in existing large files are allowed (up to +${fmt(HARD_MAX_NET_GROWTH)} net lines), but do not keep growing files above ${fmt(HARD_LIMIT_LINES)} lines. Extract new logic into a sibling module, or have a maintainer add the \`${BYPASS_LABEL}\` label.`,
      '',
    );
  }

  return lines.join('\n');
}

export async function curlJson(path, token, { exec = execFileAsync } = {}) {
  const apiUrl = (
    process.env.GITHUB_API_URL || 'https://api.github.com'
  ).replace(/\/+$/, '');
  let result;
  try {
    result = await exec(
      'curl',
      [
        '-fsSL',
        '--max-time',
        '30',
        '-H',
        'Accept: application/vnd.github+json',
        '-H',
        'X-GitHub-Api-Version: 2022-11-28',
        '-H',
        `Authorization: Bearer ${token}`,
        `${apiUrl}${path}`,
      ],
      { maxBuffer: 16 * 1024 * 1024, timeout: 35_000 },
    );
  } catch (error) {
    // execFile puts the full argv — bearer token included — on line 1 of
    // error.message, which main() prints. Actions masks the exact secret, but
    // a local run would leak it, so rebuild the error from the exit code and
    // curl's own stderr, as check-lint-gate-freshness.mjs does.
    const stderr = String(error.stderr ?? '')
      .trim()
      .split('\n')
      .pop();
    throw new Error(
      `GET ${path} failed (curl exit ${error.code ?? '?'})${stderr ? `: ${stderr}` : ''}`,
    );
  }
  return JSON.parse(result.stdout);
}

export async function hasBypassLabel({ fetchJson, repo, prNumber }) {
  if (!prNumber || !fetchJson || !repo) return false;
  const pr = await fetchJson(`/repos/${repo}/pulls/${prNumber}`);
  if (!Array.isArray(pr?.labels)) return false;
  return pr.labels.some((label) => label?.name === BYPASS_LABEL);
}

function makeGitRunner(repoRoot) {
  return async (...args) => {
    const { stdout } = await execFileAsync('git', args, {
      cwd: repoRoot,
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000,
    });
    return stdout;
  };
}

function makeLineReader(repoRoot) {
  return (filePath) => {
    const fullPath = join(repoRoot, filePath);
    if (!existsSync(fullPath)) return 0;
    return countLogicalLines(readFileSync(fullPath));
  };
}

/**
 * Sizes come from `revision` because the checkout may be a different commit.
 * Every path measured here was just listed by `diff --numstat` for that
 * revision, so an unreadable blob is a measurement error, not a small file:
 * it propagates and main() fails the check instead of scoring 0 lines. The
 * retry mirrors runDiff — a blobless checkout has the trees but not the blobs.
 */
function makeRevisionLineReader(runGit, revision) {
  return async (filePath) => {
    const target = `${revision}:${filePath}`;
    try {
      return countLogicalLines(await runGit('show', target));
    } catch {
      return countLogicalLines(await runGit(...PARTIAL, 'show', target));
    }
  };
}

export async function measureDiff({
  runGit,
  fetchJson,
  repo,
  baseSha,
  headSha = 'HEAD',
  readLines = makeRevisionLineReader(runGit, headSha),
}) {
  let mergeBase;
  let partial = false;

  if (fetchJson && repo) {
    const compare = await fetchJson(
      `/repos/${repo}/compare/${baseSha}...${headSha}?per_page=1`,
    );
    mergeBase = compare?.merge_base_commit?.sha;
    if (!mergeBase) {
      throw new Error(
        `compare API returned no merge base between ${baseSha} and ${headSha}`,
      );
    }
  } else {
    try {
      mergeBase = (await runGit('merge-base', baseSha, headSha)).trim();
    } catch {
      // handled below
    }
    if (!mergeBase) {
      throw new Error(
        `could not resolve merge base between ${baseSha} and ${headSha}`,
      );
    }
  }

  try {
    await runGit('cat-file', '-e', `${mergeBase}^{commit}`);
  } catch {
    const fetch = ['fetch', '--no-tags', '--depth=1'];
    try {
      await runGit(
        ...PARTIAL,
        ...fetch,
        '--filter=blob:none',
        'origin',
        mergeBase,
      );
      partial = true;
    } catch {
      await runGit(...fetch, 'origin', mergeBase);
    }
  }

  const runDiff = async (...diffArgs) => {
    if (partial) return runGit(...PARTIAL, 'diff', ...diffArgs);
    try {
      return await runGit('diff', ...diffArgs);
    } catch {
      // A prior step (e.g. Fetch incremental lint history) may have fetched
      // mergeBase with --filter=blob:none and unset partialclonefilter.
      partial = true;
      return runGit(...PARTIAL, 'diff', ...diffArgs);
    }
  };

  try {
    const nameStatusText = await runDiff(
      '--name-status',
      '--no-renames',
      '-z',
      mergeBase,
      headSha,
    );
    const statuses = parseNameStatus(nameStatusText);
    const candidatePaths = [...statuses.entries()]
      .filter(
        ([filePath, status]) =>
          status !== 'D' && isMeasuredProductionFile(filePath),
      )
      .map(([filePath]) => filePath);

    if (candidatePaths.length === 0) {
      return { mergeBase, result: evaluateProductionFileSizes([]) };
    }

    const numstatText = await runDiff(
      '--numstat',
      '--no-renames',
      '-z',
      mergeBase,
      headSha,
      '--',
      ...candidatePaths,
    );

    const records = [];
    for (const entry of parseNumstatZ(numstatText)) {
      const status = statuses.get(entry.path) ?? 'M';
      if (status === 'D' || !isMeasuredProductionFile(entry.path)) continue;
      records.push({
        path: entry.path,
        status,
        added: entry.added,
        deleted: entry.deleted,
        headLines: await readLines(entry.path),
      });
    }

    return { mergeBase, result: evaluateProductionFileSizes(records) };
  } finally {
    if (partial) {
      await runGit(
        'config',
        '--unset',
        'remote.origin.partialclonefilter',
      ).catch(() => {});
    }
  }
}

export async function measureWorkingTree({ runGit, readLines }) {
  const mergeBase = (await runGit('rev-parse', 'HEAD')).trim();
  const nameStatusText = await runGit(
    'diff',
    '--name-status',
    '--no-renames',
    '-z',
    'HEAD',
  );
  const statuses = parseNameStatus(nameStatusText);

  const untrackedText = await runGit(
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
  );
  const untracked = untrackedText
    .split('\0')
    .filter(Boolean)
    .map(toPosixPath)
    .filter((filePath) => isMeasuredProductionFile(filePath));

  const diffCandidates = [...statuses.entries()]
    .filter(
      ([filePath, status]) =>
        status !== 'D' && isMeasuredProductionFile(filePath),
    )
    .map(([filePath]) => filePath);

  const records = [];
  if (diffCandidates.length > 0) {
    const numstatText = await runGit(
      'diff',
      '--numstat',
      '--no-renames',
      '-z',
      'HEAD',
      '--',
      ...diffCandidates,
    );
    for (const entry of parseNumstatZ(numstatText)) {
      const status = statuses.get(entry.path) ?? 'M';
      if (status === 'D' || !isMeasuredProductionFile(entry.path)) continue;
      records.push({
        path: entry.path,
        status,
        added: entry.added,
        deleted: entry.deleted,
        headLines: readLines(entry.path),
      });
    }
  }

  for (const filePath of untracked) {
    if (statuses.has(filePath)) continue;
    const headLines = readLines(filePath);
    records.push({
      path: filePath,
      status: 'A',
      added: headLines,
      deleted: 0,
      headLines,
    });
  }

  return { mergeBase, result: evaluateProductionFileSizes(records) };
}

function parseCliArgs(argv) {
  let base;
  let head;
  let json = false;
  let report = false;
  let mode;
  let baseRef;
  const paths = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') json = true;
    else if (arg === '--report') report = true;
    else if (arg === '--base' && argv[i + 1]) base = argv[++i];
    else if (arg === '--head' && argv[i + 1]) head = argv[++i];
    else if (arg === '--local') {
      mode = 'local';
      if (argv[i + 1] && !argv[i + 1].startsWith('--')) baseRef = argv[++i];
    } else if (arg === '--staged') {
      mode = 'staged';
      while (argv[i + 1] && !argv[i + 1].startsWith('--'))
        paths.push(argv[++i]);
    }
  }
  if (mode === 'staged' && baseRef) {
    throw new Error('--local <ref> cannot be combined with --staged');
  }
  return { base, head, json, report, mode, baseRef, paths };
}

export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url))),
  runGit = makeGitRunner(repoRoot),
  readLines = makeLineReader(repoRoot),
  measureDiffFn = measureDiff,
  measureWorkingTreeFn = measureWorkingTree,
  fetchJsonFn,
} = {}) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    console.error(firstLine(error.message));
    process.exitCode = 1;
    return;
  }

  // Token-free local modes share the test guard's working-tree/index plumbing
  // so `npm run check:file-sizes` and lint-staged judge the same change shape
  // in both guards: committed + uncommitted + untracked, or the pending commit.
  if (args.mode === 'local' || args.mode === 'staged') {
    let measured;
    try {
      measured = await measureSharedWorkingTree({
        runGit,
        baseRef: args.baseRef,
        staged: args.mode === 'staged',
        paths: args.paths,
        isTracked: isMeasuredProductionFile,
      });
    } catch (error) {
      console.error(
        `TS file-size check could not run (${firstLine(error.message)}); failing the check`,
      );
      process.exitCode = 1;
      return;
    }
    const result = evaluateProductionFileSizes(measured.records);
    if (args.json) {
      console.log(JSON.stringify({ base: measured.base, ...result }, null, 2));
    } else {
      if (!args.baseRef && measured.candidate === 'HEAD~1') {
        console.error(
          'warning: neither origin/main nor main resolved; comparing only the last commit (HEAD~1). Pass --local <ref> to widen the base.',
        );
      }
      const summary = renderSummary(result);
      if (summary) {
        console.log(`Base ${measured.base.slice(0, 12)}\n\n${summary}`);
      } else {
        console.log(
          `TS file-size check passed (base ${measured.base.slice(0, 12)}, ${result.green.length} changed production file(s) within limits).`,
        );
      }
      for (const annotation of renderAnnotations(result)) {
        console.log(annotation);
      }
    }
    if (result.red.length > 0) process.exitCode = 1;
    return;
  }

  if (args.report) {
    const sizes = measureProductionFiles(repoRoot);
    const large = [...sizes.entries()]
      .filter(([, lines]) => lines > SOFT_LIMIT_LINES)
      .sort((a, b) => b[1] - a[1]);
    if (args.json) {
      console.log(
        JSON.stringify(
          {
            measuredFiles: sizes.size,
            softLimit: SOFT_LIMIT_LINES,
            hardLimit: HARD_LIMIT_LINES,
            largeFiles: large.map(([path, lines]) => ({ path, lines })),
          },
          null,
          2,
        ),
      );
      return;
    }
    console.log(
      `Measured ${sizes.size} production TS/TSX files (${large.length} above ${SOFT_LIMIT_LINES} lines, ${large.filter(([, l]) => l > HARD_LIMIT_LINES).length} above ${HARD_LIMIT_LINES} lines):`,
    );
    for (const [path, lines] of large) {
      console.log(`  ${String(lines).padStart(6)}  ${path}`);
    }
    return;
  }

  // `||`, not `??`: an empty-string env var (`HEAD_SHA=""`) must fall through
  // to the default rather than reach git as an empty revision.
  const baseSha = args.base || env.BASE_SHA || '';
  const headSha = args.head || env.HEAD_SHA || 'HEAD';
  const isCi = env.GITHUB_ACTIONS === 'true';
  const eventName = env.GITHUB_EVENT_NAME ?? '';

  if (baseSha && ZERO_SHA_RE.test(baseSha)) {
    console.log(
      'TS file-size check skipped (base SHA is all zeros; initial branch push).',
    );
    return;
  }

  if (!baseSha && isCi && CI_DIFF_REQUIRED_EVENTS.has(eventName)) {
    console.log(
      `::error::TS file-size check: BASE_SHA missing for ${eventName}; failing the check`,
    );
    process.exitCode = 1;
    return;
  }

  if (!baseSha && isCi) {
    console.log(
      `TS file-size check skipped (no BASE_SHA for event '${eventName || 'unknown'}').`,
    );
    return;
  }

  const fetchJson =
    fetchJsonFn ??
    (env.GITHUB_TOKEN ? (path) => curlJson(path, env.GITHUB_TOKEN) : undefined);

  let measured;
  try {
    measured = baseSha
      ? await measureDiffFn({
          runGit,
          fetchJson,
          repo: env.GITHUB_REPOSITORY,
          baseSha,
          headSha,
        })
      : await measureWorkingTreeFn({ runGit, readLines });
  } catch (error) {
    const reason = String(error?.message ?? error).split('\n')[0];
    console.log(
      `::error::TS file-size check could not run (${reason}); failing the check`,
    );
    process.exitCode = 1;
    return;
  }

  const { mergeBase, result } = measured;
  let bypassed = false;
  if (
    result.red.length > 0 &&
    env.PR_NUMBER &&
    fetchJson &&
    env.GITHUB_REPOSITORY
  ) {
    try {
      bypassed = await hasBypassLabel({
        fetchJson,
        repo: env.GITHUB_REPOSITORY,
        prNumber: env.PR_NUMBER,
      });
    } catch (error) {
      const reason = String(error?.message ?? error).split('\n')[0];
      console.log(
        `::warning::TS file-size check: could not check PR labels (${reason})`,
      );
    }
  }

  if (args.json) {
    console.log(JSON.stringify({ mergeBase, bypassed, ...result }, null, 2));
  } else {
    const summary = renderSummary(result, { bypassed });
    if (summary) {
      console.log(`Merge base ${mergeBase.slice(0, 12)}\n\n${summary}`);
      if (env.GITHUB_STEP_SUMMARY) {
        appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
      }
    } else {
      console.log(
        `TS file-size check passed (${result.green.length} changed production file(s) within limits).`,
      );
    }
    for (const annotation of renderAnnotations(result, { bypassed })) {
      console.log(annotation);
    }
  }

  if (result.red.length > 0 && !bypassed) {
    process.exitCode = 1;
  }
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
  await main();
}
