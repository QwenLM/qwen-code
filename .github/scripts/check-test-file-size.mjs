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
 *     the hard ceiling or grows an existing one by > +50 net lines (small edits
 *     to existing assertions are still allowed). Bypassed when the PR carries
 *     the `large-test-approved` label.
 *
 * Dependency-free (node:* builtins only) so it runs in lint_and_static before
 * dependency installation and in HELPER_TESTS_DEP_FREE.
 *
 * The diff plumbing below (merge-base resolution, partial-clone fallback,
 * NUL-delimited parsers, working-tree/index collection) is shared with
 * `scripts/ts-file-size-ratchet.mjs`, which imports it for its own diff-scoped
 * production guard. `npm run check:file-sizes` runs both guards locally.
 */
import { execFile } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { curlJson } from './check-test-growth.mjs';

const execFileAsync = promisify(execFile);

export const SOFT_LIMIT_LINES = 1000;
export const SOFT_MIN_NET_GROWTH = 80;
export const HARD_LIMIT_LINES = 2500;
export const HARD_MAX_NET_GROWTH = 50;
export const BYPASS_LABEL = 'large-test-approved';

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

export function isTrackedTestFile(filePath) {
  const normalized = filePath.replace(/\\/g, '/');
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

/**
 * Parses `git diff --numstat --no-renames -z`. Binary / `-diff`-attributed rows
 * (`-\t-\tpath`) are kept and flagged so callers can measure them instead of
 * silently dropping the file; `-z` preserves newlines inside paths, so the path
 * group must match across lines.
 */
export function parseNumstatZ(text) {
  const entries = [];
  for (const chunk of text.split('\0')) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(chunk);
    if (match) {
      entries.push({
        added: match[1] === '-' ? 0 : +match[1],
        deleted: match[2] === '-' ? 0 : +match[2],
        path: match[3],
        binary: match[1] === '-' || match[2] === '-',
      });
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

export const firstLine = (message) => String(message).split('\n')[0];

export function escapeAnnotation(value) {
  return String(value)
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

export function escapeAnnotationProp(value) {
  return escapeAnnotation(value).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

// GitHub splits table cells on unescaped pipes even inside code spans, and a
// backtick in a filename breaks out of the span; both let a crafted path forge
// rows in the summary reviewers read when deciding on a bypass label.
export function escapeMarkdownCell(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/`/g, '\\`');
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
      : ` Split new suites into a focused sibling file such as ${item.suggestedSplit} (or apply the '${BYPASS_LABEL}' label if justified). Re-run locally with 'npm run check:file-sizes'.`;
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
        `| ${bypassed ? 'Bypassed' : 'Blocked'} | \`${escapeMarkdownCell(item.path)}\` | ${item.isNew ? 'new' : fmt(item.baseLines)} | ${fmt(item.headLines)} | ${signed(item.netDelta)} | Split into \`${escapeMarkdownCell(item.suggestedSplit)}\` |`,
    ),
    ...result.yellow.map(
      (item) =>
        `| Advisory | \`${escapeMarkdownCell(item.path)}\` | ${item.isNew ? 'new' : fmt(item.baseLines)} | ${fmt(item.headLines)} | ${signed(item.netDelta)} | Consider \`${escapeMarkdownCell(item.suggestedSplit)}\` or \`it.each\` |`,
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
      `Modifying existing assertions in large test files is allowed (up to +${fmt(HARD_MAX_NET_GROWTH)} net lines), but do not append new suites above ${fmt(HARD_LIMIT_LINES)} lines. Create a sibling \`<module>.<topic>.test.*\` file reusing shared helpers, or have a maintainer add the \`${BYPASS_LABEL}\` label. Re-run both file size guards locally with \`npm run check:file-sizes\`.`,
      '',
    );
  }

  return lines.join('\n');
}

export async function hasBypassLabel({
  fetchJson,
  repo,
  prNumber,
  label = BYPASS_LABEL,
}) {
  if (!prNumber) return false;
  const pr = await fetchJson(`/repos/${repo}/pulls/${prNumber}`);
  if (!Array.isArray(pr?.labels)) return false;
  return pr.labels.some((entry) => entry?.name === label);
}

export async function runGitCommand(...args) {
  const { stdout } = await execFileAsync('git', args, {
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
  });
  return stdout;
}

const git = runGitCommand;

// `resolve` (not `join`) so callers may pass an absolute path resolved against
// the repository root rather than the invocation cwd.
function defaultReadLines(filePath) {
  const fullPath = resolve(process.cwd(), filePath);
  if (!existsSync(fullPath)) return 0;
  return countLogicalLines(readFileSync(fullPath, 'utf8'));
}

/**
 * Turns name-status + numstat into judgeable records. A `-diff`-attributed or
 * binary row carries no numeric delta, so its line delta is measured directly
 * against the base blob; an in-scope path with no numstat row at all fails
 * closed rather than passing unjudged.
 */
async function recordsFromNumstat({
  runGit,
  readLines,
  countLines,
  base,
  statuses,
  candidatePaths,
  numstatText,
  useIndex,
  isTracked,
}) {
  const entries = parseNumstatZ(numstatText);
  const seen = new Set(entries.map((entry) => entry.path));
  const missing = candidatePaths.filter((path) => !seen.has(path));
  if (missing.length > 0) {
    throw new Error(`numstat produced no row for: ${missing.join(', ')}`);
  }

  const records = [];
  for (const entry of entries) {
    const status = statuses.get(entry.path) ?? 'M';
    if (status === 'D' || !isTracked(entry.path)) continue;
    const headLines = useIndex
      ? countLines(await runGit('show', `:${entry.path}`))
      : readLines(entry.path);
    let { added, deleted } = entry;
    if (entry.binary) {
      let baseLines = 0;
      if (status !== 'A') {
        try {
          baseLines = countLines(await runGit('show', `${base}:${entry.path}`));
        } catch {
          baseLines = 0;
        }
      }
      added = Math.max(0, headLines - baseLines);
      deleted = Math.max(0, baseLines - headLines);
    }
    records.push({ path: entry.path, status, added, deleted, headLines });
  }
  return records;
}

/**
 * Collects changed-file records between a PR's merge base and head. `isTracked`
 * selects the guard's scope, so the production ratchet reuses this same
 * merge-base + partial-clone path instead of keeping a second copy.
 */
export async function measureDiff({
  fetchJson,
  runGit,
  readLines = defaultReadLines,
  repo,
  baseSha,
  headSha,
  isTracked = isTrackedTestFile,
}) {
  const compare = await fetchJson(
    `/repos/${repo}/compare/${baseSha}...${headSha}?per_page=1`,
  );
  const mergeBase = compare?.merge_base_commit?.sha;
  if (!mergeBase) throw new Error('compare API returned no merge base');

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
      .filter(([path, status]) => status !== 'D' && isTracked(path))
      .map(([path]) => path);
    if (candidatePaths.length === 0) {
      return { mergeBase, records: [] };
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

    const records = await recordsFromNumstat({
      runGit,
      readLines,
      countLines: countLogicalLines,
      base: mergeBase,
      statuses,
      candidatePaths,
      numstatText,
      useIndex: false,
      isTracked,
    });

    return { mergeBase, records };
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

export async function measure(options) {
  const { mergeBase, records } = await measureDiff(options);
  return { mergeBase, result: evaluateTestFileSizes(records) };
}

const LOCAL_BASE_CANDIDATES = ['origin/main', 'main', 'HEAD~1'];

/**
 * Resolves the base a local checkout is compared against, without network.
 * Returns the winning candidate too so callers can warn when the ladder fell
 * through to `HEAD~1` and judged only the last commit.
 */
export async function resolveLocalBase(runGit, baseRef) {
  const candidates = baseRef ? [baseRef] : LOCAL_BASE_CANDIDATES;
  for (const candidate of candidates) {
    try {
      const sha = (await runGit('merge-base', candidate, 'HEAD')).trim();
      if (sha) return { base: sha, candidate };
    } catch {
      // Candidate absent (no origin remote, no main branch, root commit).
    }
  }
  throw new Error(
    `no local base resolved (tried ${candidates.join(', ')}); pass an explicit base ref`,
  );
}

/**
 * Collects changed-file records from the local checkout.
 *
 * `staged` without an explicit file list compares HEAD with the index, read
 * through `git show :path` so unstaged edits cannot mask what the pending
 * commit contains. With a list — the `lint-staged` contract — it compares HEAD
 * with the working tree for those paths instead: lint-staged applies task
 * rewrites to the index only AFTER the whole chain, and stashes unstaged edits
 * for the duration, so during a task the working tree is what the commit will
 * contain while the index still holds the pre-formatter content.
 *
 * Otherwise the resolved base is compared with the working tree, covering
 * committed and uncommitted changes alike.
 */
export async function measureWorkingTree({
  runGit,
  readLines = defaultReadLines,
  countLines = countLogicalLines,
  baseRef,
  staged = false,
  paths,
  isTracked = isTrackedTestFile,
}) {
  // A merge / cherry-pick commit carries incoming history, not authored
  // growth; judging it against HEAD would block every merge that brings an
  // upstream edit to a large file. CI judges the PR diff instead.
  if (staged) {
    for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD']) {
      const incoming = await runGit(
        'rev-parse',
        '-q',
        '--verify',
        marker,
      ).catch(() => '');
      if (incoming.trim())
        return { base: 'HEAD', candidate: 'HEAD', records: [] };
    }
  }
  // git reports repo-root-relative paths but interprets bare pathspecs and
  // `readLines` against the invocation cwd; anchor both to the toplevel so a
  // run from a subdirectory measures the same change as one from the root.
  const root = (await runGit('rev-parse', '--show-toplevel')).trim();
  const readAtRoot = (path) => readLines(join(root, path));
  const useIndex = staged && !paths?.length;
  const resolved = staged
    ? { base: 'HEAD', candidate: 'HEAD' }
    : await resolveLocalBase(runGit, baseRef);
  const { base, candidate } = resolved;
  const scope = useIndex ? ['--cached'] : [];
  const pathspec = paths?.length ? ['--', ...paths] : [];
  const statuses = parseNameStatus(
    await runGit(
      'diff',
      '--name-status',
      '--no-renames',
      '-z',
      ...scope,
      base,
      ...pathspec,
    ),
  );

  const untracked = [];
  if (!staged) {
    // `git diff` never reports untracked paths, so a brand-new oversized file
    // would otherwise pass the local pre-flight until it is staged.
    const others = (
      await runGit(
        'ls-files',
        '--others',
        '--exclude-standard',
        '--full-name',
        '-z',
      )
    ).split('\0');
    for (const path of others) {
      if (path && isTracked(path) && !statuses.has(path)) {
        statuses.set(path, 'A');
        untracked.push(path);
      }
    }
  }

  const candidatePaths = [...statuses.entries()]
    .filter(([path, status]) => status !== 'D' && isTracked(path))
    .map(([path]) => path);
  if (candidatePaths.length === 0) {
    return { base, candidate, records: [] };
  }
  const trackedPaths = candidatePaths.filter(
    (path) => !untracked.includes(path),
  );

  const records = [];
  if (trackedPaths.length > 0) {
    const numstatText = await runGit(
      'diff',
      '--numstat',
      '--no-renames',
      '-z',
      ...scope,
      base,
      '--',
      ...trackedPaths.map((path) => `:(top)${path}`),
    );
    records.push(
      ...(await recordsFromNumstat({
        runGit,
        readLines: readAtRoot,
        countLines,
        base,
        statuses,
        candidatePaths: trackedPaths,
        numstatText,
        useIndex,
        isTracked,
      })),
    );
  }
  for (const path of untracked) {
    const headLines = readAtRoot(path);
    records.push({
      path,
      status: 'A',
      added: headLines,
      deleted: 0,
      headLines,
    });
  }
  return { base, candidate, records };
}

/**
 * Shared `--json` / `--local [baseRef]` / `--staged [files...]` arms. Returns
 * the index of the first token it did not consume so each entry point can
 * reject unknown arguments instead of silently ignoring them.
 */
export function parseScopeArgs(argv, start, options) {
  let i = start;
  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') options.json = true;
    else if (arg === '--local') {
      options.mode = 'local';
      if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        options.baseRef = argv[++i];
      }
    } else if (arg === '--staged') {
      options.mode = 'staged';
      while (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        options.paths.push(argv[++i]);
      }
    } else break;
  }
  if (options.mode === 'staged' && options.baseRef) {
    throw new Error('--local <ref> cannot be combined with --staged');
  }
  return i;
}

function parseArgs(argv) {
  const options = { mode: 'ci', json: false, paths: [] };
  const at = parseScopeArgs(argv, 0, options);
  if (at < argv.length) throw new Error(`unknown argument: ${argv[at]}`);
  return options;
}

async function runLocalMode(options, workingTreeFn) {
  let measured;
  try {
    measured = await workingTreeFn({
      runGit: git,
      baseRef: options.baseRef,
      staged: options.mode === 'staged',
      paths: options.paths,
    });
  } catch (error) {
    console.error(
      `test file size check could not run (${firstLine(error.message)}); failing the check`,
    );
    process.exitCode = 1;
    return;
  }

  const result = evaluateTestFileSizes(measured.records);
  if (options.json) {
    console.log(JSON.stringify({ base: measured.base, ...result }, null, 2));
  } else {
    if (!options.baseRef && measured.candidate === 'HEAD~1') {
      console.error(
        'warning: neither origin/main nor main resolved; comparing only the last commit (HEAD~1). Pass --local <ref> to widen the base.',
      );
    }
    const summary = renderSummary(result);
    if (summary) {
      console.log(`Base ${measured.base.slice(0, 12)}\n\n${summary}`);
    } else {
      console.log(
        `Test file size check passed (base ${measured.base.slice(0, 12)}, ${result.green.length} changed test file(s) within limits).`,
      );
    }
    for (const annotation of renderAnnotations(result)) {
      console.log(annotation);
    }
  }
  if (result.red.length > 0) process.exitCode = 1;
}

export async function main({
  measureFn = measure,
  workingTreeFn = measureWorkingTree,
} = {}) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(firstLine(error.message));
    process.exitCode = 1;
    return;
  }
  if (options.mode !== 'ci') {
    await runLocalMode(options, workingTreeFn);
    return;
  }
  const jsonMode = options.json;
  const { GITHUB_TOKEN, BASE_SHA, HEAD_SHA, GITHUB_REPOSITORY, PR_NUMBER } =
    process.env;
  if (!GITHUB_TOKEN || !BASE_SHA || !HEAD_SHA || !GITHUB_REPOSITORY) {
    console.log(
      '::error::test file size: BASE_SHA, HEAD_SHA, GITHUB_REPOSITORY or ' +
        'GITHUB_TOKEN missing; failing the check',
    );
    process.exitCode = 1;
    return;
  }

  const fetchJson = (path) => curlJson(path, GITHUB_TOKEN);
  let measured;
  try {
    measured = await measureFn({
      fetchJson,
      runGit: git,
      repo: GITHUB_REPOSITORY,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
    });
  } catch (error) {
    const reason = firstLine(error.message);
    console.log(
      `::error::test file size check could not run (${reason}); failing the check`,
    );
    process.exitCode = 1;
    return;
  }

  const { mergeBase, result } = measured;
  let bypassed = false;
  if (result.red.length > 0 && PR_NUMBER) {
    try {
      bypassed = await hasBypassLabel({
        fetchJson,
        repo: GITHUB_REPOSITORY,
        prNumber: PR_NUMBER,
      });
    } catch (error) {
      const reason = firstLine(error.message);
      console.log(
        `::warning::test file size: could not check PR labels (${reason})`,
      );
    }
  }

  if (jsonMode) {
    console.log(JSON.stringify({ mergeBase, bypassed, ...result }, null, 2));
  } else {
    const summary = renderSummary(result, { bypassed });
    if (summary) {
      console.log(`Merge base ${mergeBase.slice(0, 12)}\n\n${summary}`);
      if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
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

// Node realpath-resolves the entry module for import.meta.url but argv[1] keeps
// the caller's spelling; comparing the raw spellings silently skips main() on
// any symlinked invocation path (stock macOS tmpdir, symlinked workspaces).
function isMainModule() {
  if (!process.argv[1]) return false;
  let invoked = process.argv[1];
  try {
    invoked = realpathSync(invoked);
  } catch {
    invoked = resolve(invoked);
  }
  return import.meta.url === pathToFileURL(invoked).href;
}

if (isMainModule()) {
  await main();
}
