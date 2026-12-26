#!/usr/bin/env node
/**
 * Diff-scoped test file size guard for pull requests.
 *
 * Prevents oversized test files from growing unchecked without requiring a
 * repo-wide static pin list:
 *   - Green  (<= 1,000 lines): silent pass.
 *   - Yellow (1,001–2,500 lines): advisory warning + job summary when a PR adds
 *     a new test file in this range or grows an existing one by >= +80 net lines
 *     (small edits to existing tests stay quiet). Never blocks CI.
 *   - Red    (> 2,500 lines): blocks CI when a PR adds a new test file above
 *     the hard ceiling or grows an existing one by > +30 net lines (small edits
 *     to existing assertions are still allowed). Bypassed when the PR carries
 *     the `large-test-approved` label.
 *
 * Dependency-free (node:* builtins only) so it runs in lint_and_static before
 * dependency installation and in HELPER_TESTS_DEP_FREE.
 */
import { execFile } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { curlJson } from './check-test-growth.mjs';

const execFileAsync = promisify(execFile);

export const SOFT_LIMIT_LINES = 1000;
export const SOFT_MIN_NET_GROWTH = 80;
export const HARD_LIMIT_LINES = 2500;
export const HARD_MAX_NET_GROWTH = 30;
export const BYPASS_LABEL = 'large-test-approved';

// Exempt from diff-scoped test file-size limits:
// - `packages/harness/` is synced from upstream and cannot be split here.
// - `packages/qwen/` is temporarily exempt while the new CLI is built out.
export const EXEMPT_PACKAGE_PREFIXES = ['packages/harness/', 'packages/qwen/'];

const TEST_FILE_RE =
  /(?:^|\/)[^/]+\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const EXCLUDED_PATH_RE =
  /(?:^|\/)(?:node_modules|dist|coverage|__snapshots__|generated)\/|\.(?:d|generated)\.(?:ts|tsx|js|mjs|cjs)$/;

const PARTIAL = [
  '-c',
  'extensions.partialClone=origin',
  '-c',
  'remote.origin.promisor=true',
];

// A blobless clone lazily fetches whatever `git diff`/`git show` asks for, and
// PARTIAL above opts into that on purpose — so offline mode has to forbid the
// transport. Same pair scripts/pre-push.mjs hardens its child guards with:
// GIT_NO_LAZY_FETCH needs Git 2.45+, so GIT_ALLOW_PROTOCOL covers older git.
const OFFLINE_GIT_ENV = {
  GIT_NO_LAZY_FETCH: '1',
  GIT_ALLOW_PROTOCOL: 'none',
};

export function isTrackedTestFile(filePath) {
  const normalized = filePath.replace(/\\/g, '/');
  if (EXEMPT_PACKAGE_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return false;
  }
  if (EXCLUDED_PATH_RE.test(normalized)) return false;
  return TEST_FILE_RE.test(normalized);
}

/** Counts logical lines matching `git diff --numstat`. */
export function countLogicalLines(content) {
  if (!content) return 0;
  let lines = 0;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) lines++;
  }
  return content.charCodeAt(content.length - 1) === 10 ? lines : lines + 1;
}

/**
 * Parses `git diff --name-status --no-renames -z` into a path -> status map.
 * NUL-delimited output keeps non-ASCII paths unquoted; git's default quoting
 * would wrap them in double quotes and break the extension match below.
 */
export function parseNameStatus(text) {
  const statuses = new Map();
  const parts = text.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (parts[i] && parts[i + 1]) statuses.set(parts[i + 1], parts[i][0]);
  }
  return statuses;
}

/** Parses `git diff --numstat --no-renames -z`, skipping binary files. */
export function parseNumstatZ(text) {
  const entries = [];
  for (const chunk of text.split('\0')) {
    const match = /^(\d+)\t(\d+)\t(.+)$/.exec(chunk);
    if (match) {
      entries.push({ added: +match[1], deleted: +match[2], path: match[3] });
    }
  }
  return entries;
}

/** Suggests a topic-split sibling filename such as `server.<topic>.test.ts`. */
export function suggestedSplitName(filePath) {
  const name = basename(filePath);
  const replaced = name.replace(
    /\.(test|spec)\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/,
    '.<topic>.$1.$2',
  );
  return replaced !== name ? replaced : `${name}.<topic>`;
}

/**
 * Classifies changed test files into red (blocking), yellow (advisory), and
 * green (quiet) buckets.
 */
export function evaluateTestFileSizes(records) {
  const red = [];
  const yellow = [];
  const green = [];

  for (const record of records) {
    const { path, status, headLines, added, deleted } = record;
    if (status === 'D' || !isTrackedTestFile(path)) continue;
    const isNew = status === 'A';
    const netDelta = isNew ? headLines : added - deleted;
    const baseLines = isNew ? 0 : Math.max(0, headLines - netDelta);
    const entry = {
      path,
      isNew,
      baseLines,
      headLines,
      netDelta,
      suggestedSplit: suggestedSplitName(path),
    };

    const hitsHardLimit =
      headLines > HARD_LIMIT_LINES && (isNew || netDelta > HARD_MAX_NET_GROWTH);
    if (hitsHardLimit) {
      red.push(entry);
      continue;
    }

    const hitsSoftLimit =
      headLines > SOFT_LIMIT_LINES &&
      (isNew || netDelta >= SOFT_MIN_NET_GROWTH);
    if (hitsSoftLimit) {
      yellow.push(entry);
      continue;
    }

    green.push(entry);
  }

  return { red, yellow, green };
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
      ? 'Test file size limit (bypassed)'
      : 'Test file size limit';
    const action = item.isNew
      ? `New test file has ${fmt(item.headLines)} lines (hard limit ${fmt(HARD_LIMIT_LINES)}).`
      : `Oversized test file grew by ${signed(item.netDelta)} lines to ${fmt(item.headLines)} lines (hard limit ${fmt(HARD_LIMIT_LINES)}, max net growth +${fmt(HARD_MAX_NET_GROWTH)}).`;
    const suffix = bypassed
      ? ` Bypassed by label '${BYPASS_LABEL}'.`
      : ` Split new suites into a focused sibling file such as ${item.suggestedSplit} (or apply the '${BYPASS_LABEL}' label if justified).`;
    lines.push(
      `::${level} file=${escapeAnnotationProp(item.path)},line=1,title=${escapeAnnotationProp(title)}::${escapeAnnotation(action + suffix)}`,
    );
  }

  for (const item of result.yellow) {
    const detail = item.isNew
      ? `New test file has ${fmt(item.headLines)} lines (soft target ${fmt(SOFT_LIMIT_LINES)}, hard limit ${fmt(HARD_LIMIT_LINES)}).`
      : `Large test file grew by ${signed(item.netDelta)} lines to ${fmt(item.headLines)} lines (soft target ${fmt(SOFT_LIMIT_LINES)}).`;
    const guidance = ` Consider parameterizing with it.each or splitting new topic suites into ${item.suggestedSplit}.`;
    lines.push(
      `::warning file=${escapeAnnotationProp(item.path)},line=1,title=Large test file::${escapeAnnotation(detail + guidance)}`,
    );
  }

  return lines;
}

export function renderSummary(result, { bypassed = false } = {}) {
  if (result.red.length === 0 && result.yellow.length === 0) return '';

  const rows = [
    ...result.red.map(
      (item) =>
        `| ${bypassed ? 'Bypassed' : 'Blocked'} | \`${item.path}\` | ${item.isNew ? 'new' : fmt(item.baseLines)} | ${fmt(item.headLines)} | ${signed(item.netDelta)} | Split into \`${item.suggestedSplit}\` |`,
    ),
    ...result.yellow.map(
      (item) =>
        `| Advisory | \`${item.path}\` | ${item.isNew ? 'new' : fmt(item.baseLines)} | ${fmt(item.headLines)} | ${signed(item.netDelta)} | Consider \`${item.suggestedSplit}\` or \`it.each\` |`,
    ),
  ];

  const lines = [
    '### Test file size',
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
      `Modifying existing assertions in large test files is allowed (up to +${fmt(HARD_MAX_NET_GROWTH)} net lines), but do not append new suites above ${fmt(HARD_LIMIT_LINES)} lines. Create a sibling \`<module>.<topic>.test.*\` file reusing shared helpers, or have a maintainer add the \`${BYPASS_LABEL}\` label.`,
      '',
    );
  }

  return lines.join('\n');
}

export async function hasBypassLabel({ fetchJson, repo, prNumber }) {
  if (!prNumber) return false;
  const pr = await fetchJson(`/repos/${repo}/pulls/${prNumber}`);
  if (!Array.isArray(pr?.labels)) return false;
  return pr.labels.some((label) => label?.name === BYPASS_LABEL);
}

async function gitWith(env, ...args) {
  const { stdout } = await execFileAsync('git', args, {
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
    env,
  });
  return stdout;
}

const git = (...args) => gitWith(undefined, ...args);

function makeOfflineGit(env) {
  return (...args) => gitWith({ ...env, ...OFFLINE_GIT_ENV }, ...args);
}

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

export async function measure({
  fetchJson,
  runGit,
  readLines,
  repo,
  baseSha,
  headSha,
}) {
  const resolveHeadLines = readLines ?? makeRevisionLineReader(runGit, headSha);
  let mergeBase;
  if (fetchJson && repo) {
    const compare = await fetchJson(
      `/repos/${repo}/compare/${baseSha}...${headSha}?per_page=1`,
    );
    mergeBase = compare?.merge_base_commit?.sha;
    if (!mergeBase) throw new Error('compare API returned no merge base');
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

  let partial = false;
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
      // A prior step (e.g. Report test growth) may have fetched mergeBase with
      // --filter=blob:none and unset remote.origin.partialclonefilter, leaving
      // the commit and trees locally without base blobs.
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
      .filter(([path, status]) => status !== 'D' && isTrackedTestFile(path))
      .map(([path]) => path);
    if (candidatePaths.length === 0) {
      return { mergeBase, result: evaluateTestFileSizes([]) };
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
      if (status === 'D' || !isTrackedTestFile(entry.path)) continue;
      records.push({
        path: entry.path,
        status,
        added: entry.added,
        deleted: entry.deleted,
        headLines: await resolveHeadLines(entry.path),
      });
    }

    return { mergeBase, result: evaluateTestFileSizes(records) };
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

function parseCliArgs(argv) {
  let base;
  let head;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') json = true;
    else if (arg === '--base' && argv[i + 1]) base = argv[++i];
    else if (arg === '--head' && argv[i + 1]) head = argv[++i];
  }
  return { base, head, json };
}

export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  runGit,
  measureFn = measure,
} = {}) {
  const args = parseCliArgs(argv);
  const {
    GITHUB_TOKEN,
    BASE_SHA,
    HEAD_SHA,
    GITHUB_REPOSITORY,
    PR_NUMBER,
    GITHUB_STEP_SUMMARY,
  } = env;

  const baseSha = args.base || BASE_SHA || '';
  const headSha = args.head || HEAD_SHA || (args.base ? 'HEAD' : '');
  const offlineCliMode = Boolean(args.base);
  const gitRunner = runGit ?? (offlineCliMode ? makeOfflineGit(env) : git);

  if (
    !offlineCliMode &&
    (!GITHUB_TOKEN || !baseSha || !headSha || !GITHUB_REPOSITORY)
  ) {
    console.log(
      '::error::test file size: BASE_SHA, HEAD_SHA, GITHUB_REPOSITORY or ' +
        'GITHUB_TOKEN missing; failing the check',
    );
    process.exitCode = 1;
    return;
  }

  const fetchJson =
    !offlineCliMode && GITHUB_TOKEN && GITHUB_REPOSITORY
      ? (path) => curlJson(path, GITHUB_TOKEN)
      : undefined;
  let measured;
  try {
    const measureOptions = {
      fetchJson,
      runGit: gitRunner,
      repo: GITHUB_REPOSITORY,
      baseSha,
      headSha,
    };
    if (offlineCliMode) {
      measureOptions.readLines = makeRevisionLineReader(gitRunner, headSha);
    }
    measured = await measureFn(measureOptions);
  } catch (error) {
    const reason = String(error.message).split('\n')[0];
    console.log(
      `::error::test file size check could not run (${reason}); failing the check`,
    );
    process.exitCode = 1;
    return;
  }

  const { mergeBase, result } = measured;
  let bypassed = false;
  if (result.red.length > 0 && PR_NUMBER && fetchJson && GITHUB_REPOSITORY) {
    try {
      bypassed = await hasBypassLabel({
        fetchJson,
        repo: GITHUB_REPOSITORY,
        prNumber: PR_NUMBER,
      });
    } catch (error) {
      const reason = String(error.message).split('\n')[0];
      console.log(
        `::warning::test file size: could not check PR labels (${reason})`,
      );
    }
  }

  if (args.json) {
    console.log(JSON.stringify({ mergeBase, bypassed, ...result }, null, 2));
  } else {
    const summary = renderSummary(result, { bypassed });
    if (summary) {
      console.log(`Merge base ${mergeBase.slice(0, 12)}\n\n${summary}`);
      if (GITHUB_STEP_SUMMARY) {
        appendFileSync(GITHUB_STEP_SUMMARY, `${summary}\n`);
      }
    } else {
      console.log(
        `Test file size check passed (${result.green.length} changed test file(s) within limits).`,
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
