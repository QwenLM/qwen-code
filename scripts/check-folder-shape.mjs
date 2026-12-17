/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Diff-scoped production directory-shape guard (breadth & kebab-case prefix
 * families).
 *
 * Complements `scripts/ts-file-size-ratchet.mjs` (which guards individual file
 * line counts) without duplicating line-count checks:
 *   - Directory breadth (diff-scoped to directories with net-added production
 *     TS/TSX files):
 *       * > 40 files (`SOFT_DIR_FILES`): advisory warning.
 *       * > 60 files (`HARD_DIR_FILES`): advisory warning by default, or
 *         blocking error with `--strict` (bypassed by `large-file-approved`).
 *   - Prefix-family clustering (for newly added files in net-added
 *     directories):
 *       * `<prefix>.ts(x)` + >= 3 `<prefix>-*.ts(x)`, or >= 4
 *         `<prefix>-*.ts(x)` (excluding generic prefixes such as `use`, `get`,
 *         `set`, `index`) emits an advisory suggestion to group into
 *         `<prefix>/`.
 *   - `--report`: read-only full-repo directory breadth and prefix-family
 *     summary.
 *
 * Dependency-free (`node:*` builtins + `./ts-file-size-ratchet.mjs`).
 */

import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  BYPASS_LABEL,
  SOURCE_ROOTS,
  curlJson,
  hasBypassLabel,
  isMeasuredProductionFile,
  parseNameStatus,
  toPosixPath,
} from './ts-file-size-ratchet.mjs';

const execFileAsync = promisify(execFile);

export { BYPASS_LABEL, SOURCE_ROOTS, isMeasuredProductionFile };

export const SOFT_DIR_FILES = 40;
export const HARD_DIR_FILES = 60;
export const ANCHORED_PREFIX_MIN_SIBLINGS = 3;
export const UNANCHORED_PREFIX_MIN_SIBLINGS = 4;

export const GENERIC_PREFIXES = new Set([
  'use',
  'get',
  'set',
  'index',
  'is',
  'has',
  'create',
  'make',
  'default',
  'common',
  'shared',
  'base',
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
const KEBAB_PREFIX_RE = /^[a-z][a-z0-9]*$/;
const TS_EXT_RE = /\.(?:ts|tsx)$/;
const CI_DIFF_REQUIRED_EVENTS = new Set([
  'pull_request',
  'merge_group',
  'push',
]);

function fileStem(filePath) {
  return basename(toPosixPath(filePath)).replace(TS_EXT_RE, '');
}

function repoDirOf(filePath) {
  const d = toPosixPath(dirname(toPosixPath(filePath)));
  return d === '' ? '.' : d;
}

export function extractKebabPrefix(filePath) {
  const stem = fileStem(filePath);
  const dash = stem.indexOf('-');
  if (dash <= 0 || dash === stem.length - 1) return null;
  const prefix = stem.slice(0, dash);
  if (!KEBAB_PREFIX_RE.test(prefix)) return null;
  if (GENERIC_PREFIXES.has(prefix)) return null;
  return prefix;
}

/**
 * Detects kebab-case prefix families in a single directory's production files.
 * When `addedFiles` is supplied, only families touched by an added file (as a
 * `<prefix>-*` sibling or `<prefix>` anchor) are returned. When `dirName` is
 * supplied, prefixes matching the directory's own name are skipped to avoid
 * suggesting redundant nested `<name>/<name>/` folders.
 */
export function detectPrefixFamilies(files, { addedFiles, dirName } = {}) {
  const sortedFiles = [...new Set(files.map(toPosixPath))].sort();
  const anchorsByStem = new Map();
  const siblingsByPrefix = new Map();

  for (const filePath of sortedFiles) {
    const stem = fileStem(filePath);
    if (KEBAB_PREFIX_RE.test(stem) && !GENERIC_PREFIXES.has(stem)) {
      let anchors = anchorsByStem.get(stem);
      if (!anchors) {
        anchors = [];
        anchorsByStem.set(stem, anchors);
      }
      anchors.push(filePath);
    }

    const prefix = extractKebabPrefix(filePath);
    if (!prefix || prefix === dirName) continue;
    let siblings = siblingsByPrefix.get(prefix);
    if (!siblings) {
      siblings = [];
      siblingsByPrefix.set(prefix, siblings);
    }
    siblings.push(filePath);
  }

  let addedSet = null;
  if (addedFiles) {
    addedSet = new Set(addedFiles.map(toPosixPath));
  }

  const families = [];
  for (const [prefix, siblings] of siblingsByPrefix) {
    const anchors = anchorsByStem.get(prefix) ?? [];
    const anchored = anchors.length > 0;
    const threshold = anchored
      ? ANCHORED_PREFIX_MIN_SIBLINGS
      : UNANCHORED_PREFIX_MIN_SIBLINGS;
    if (siblings.length < threshold) continue;

    const members = [...anchors, ...siblings].sort();
    const addedMembers = addedSet
      ? members.filter((member) => addedSet.has(member))
      : [];
    if (addedSet && addedMembers.length === 0) continue;

    families.push({
      prefix,
      anchored,
      siblingsCount: siblings.length,
      totalCount: members.length,
      members,
      addedMembers,
      suggestion: `${prefix}/`,
    });
  }

  families.sort(
    (a, b) => b.totalCount - a.totalCount || a.prefix.localeCompare(b.prefix),
  );
  return families;
}

/**
 * Evaluates net-added directories against breadth limits and prefix-family
 * clustering rules.
 */
export function evaluateFolderShape(changedDirs) {
  const hard = [];
  const soft = [];
  const prefixFamilies = [];
  const green = [];

  const sortedDirs = [...changedDirs].sort((a, b) =>
    toPosixPath(a.dir).localeCompare(toPosixPath(b.dir)),
  );

  for (const entry of sortedDirs) {
    const dir = toPosixPath(entry.dir);
    const addedFiles = [...new Set((entry.addedFiles ?? []).map(toPosixPath))]
      .filter((filePath) => isMeasuredProductionFile(filePath))
      .sort();
    const deletedFiles = [
      ...new Set((entry.deletedFiles ?? []).map(toPosixPath)),
    ]
      .filter((filePath) => isMeasuredProductionFile(filePath))
      .sort();

    const netAdded = addedFiles.length - deletedFiles.length;
    if (netAdded <= 0) continue;

    const filesAfter = [...new Set((entry.filesAfter ?? []).map(toPosixPath))]
      .filter((filePath) => isMeasuredProductionFile(filePath))
      .sort();
    const fileCount = filesAfter.length;
    const sampleFile = addedFiles[0] ?? filesAfter[0] ?? dir;

    let hasFinding = false;

    if (fileCount > HARD_DIR_FILES) {
      hard.push({
        dir,
        fileCount,
        netAdded,
        addedFiles,
        sampleFile,
      });
      hasFinding = true;
    } else if (fileCount > SOFT_DIR_FILES) {
      soft.push({
        dir,
        fileCount,
        netAdded,
        addedFiles,
        sampleFile,
      });
      hasFinding = true;
    }

    const families = detectPrefixFamilies(filesAfter, {
      addedFiles,
      dirName: basename(dir),
    });
    for (const family of families) {
      prefixFamilies.push({
        dir,
        ...family,
        sampleFile: family.addedMembers[0] ?? sampleFile,
      });
      hasFinding = true;
    }

    if (!hasFinding) {
      green.push({ dir, fileCount, netAdded });
    }
  }

  return { hard, soft, prefixFamilies, green };
}

export function parseLsTreeZ(text) {
  const files = [];
  for (const entry of text.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab <= 0) continue;
    const meta = entry.slice(0, tab).split(' ');
    if (meta[1] !== 'blob') continue;
    const filePath = toPosixPath(entry.slice(tab + 1));
    if (isMeasuredProductionFile(filePath)) {
      files.push(filePath);
    }
  }
  return files;
}

export function scanProductionDirectories(
  repoRoot,
  sourceRoots = SOURCE_ROOTS,
) {
  const byDir = new Map();

  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (WALK_SKIP_DIRS.has(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const rel = toPosixPath(relative(repoRoot, fullPath));
        if (!isMeasuredProductionFile(rel)) continue;
        const dirKey = repoDirOf(rel);
        let list = byDir.get(dirKey);
        if (!list) {
          list = [];
          byDir.set(dirKey, list);
        }
        list.push(rel);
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

  for (const list of byDir.values()) {
    list.sort();
  }
  return byDir;
}

export function buildRepoReport(byDir) {
  const totalDirs = byDir.size;
  let totalFiles = 0;
  const wideDirs = [];
  const prefixFamilies = [];

  for (const [dir, files] of byDir) {
    totalFiles += files.length;
    if (files.length > SOFT_DIR_FILES) {
      wideDirs.push({
        dir,
        fileCount: files.length,
        severity: files.length > HARD_DIR_FILES ? 'hard' : 'soft',
      });
    }
    for (const family of detectPrefixFamilies(files, {
      dirName: basename(dir),
    })) {
      prefixFamilies.push({ dir, ...family });
    }
  }

  wideDirs.sort(
    (a, b) => b.fileCount - a.fileCount || a.dir.localeCompare(b.dir),
  );
  prefixFamilies.sort(
    (a, b) =>
      b.totalCount - a.totalCount ||
      a.dir.localeCompare(b.dir) ||
      a.prefix.localeCompare(b.prefix),
  );

  return {
    totalDirs,
    totalFiles,
    softLimit: SOFT_DIR_FILES,
    hardLimit: HARD_DIR_FILES,
    wideDirs,
    prefixFamilies,
  };
}

function escapeAnnotation(value) {
  return String(value)
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

function escapeAnnotationProp(value) {
  return escapeAnnotation(value).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

export function renderAnnotations(
  result,
  { strict = false, bypassed = false } = {},
) {
  const lines = [];

  for (const item of result.hard) {
    const blocking = strict && !bypassed;
    const level = blocking ? 'error' : 'warning';
    const title =
      strict && bypassed
        ? 'Production directory breadth limit (bypassed)'
        : blocking
          ? 'Production directory breadth limit'
          : 'Wide production directory';
    const detail = `Directory '${item.dir}' grew by +${item.netAdded} production file(s) to ${item.fileCount} files (hard limit ${HARD_DIR_FILES}).`;
    const suffix =
      strict && bypassed
        ? ` Bypassed by label '${BYPASS_LABEL}'.`
        : blocking
          ? ` Group related modules into a focused subfolder (or apply the '${BYPASS_LABEL}' label if justified).`
          : ' Consider grouping related modules into a focused subfolder.';
    lines.push(
      `::${level} file=${escapeAnnotationProp(item.sampleFile)},line=1,title=${escapeAnnotationProp(title)}::${escapeAnnotation(detail + suffix)}`,
    );
  }

  for (const item of result.soft) {
    const detail = `Directory '${item.dir}' grew by +${item.netAdded} production file(s) to ${item.fileCount} files (soft target ${SOFT_DIR_FILES}, hard limit ${HARD_DIR_FILES}). Consider grouping related modules into a focused subfolder.`;
    lines.push(
      `::warning file=${escapeAnnotationProp(item.sampleFile)},line=1,title=Wide production directory::${escapeAnnotation(detail)}`,
    );
  }

  for (const item of result.prefixFamilies) {
    const pattern = item.anchored
      ? `${item.prefix}.ts(x) + ${item.siblingsCount} ${item.prefix}-*.ts(x)`
      : `${item.siblingsCount} ${item.prefix}-*.ts(x)`;
    const detail = `Directory '${item.dir}' has a '${item.prefix}' prefix family (${pattern}, ${item.totalCount} files total). Consider grouping these modules under '${item.dir}/${item.suggestion}'.`;
    lines.push(
      `::warning file=${escapeAnnotationProp(item.sampleFile)},line=1,title=Prefix-family clustering::${escapeAnnotation(detail)}`,
    );
  }

  return lines;
}

export function renderSummary(
  result,
  { strict = false, bypassed = false } = {},
) {
  if (
    result.hard.length === 0 &&
    result.soft.length === 0 &&
    result.prefixFamilies.length === 0
  ) {
    return '';
  }

  const rows = [
    ...result.hard.map((item) => {
      const status =
        strict && bypassed ? 'Bypassed' : strict ? 'Blocked' : 'Advisory';
      return `| ${status} | \`${item.dir}/\` | ${item.fileCount} files (+${item.netAdded}) | Group related modules into a subfolder (hard limit ${HARD_DIR_FILES}) |`;
    }),
    ...result.soft.map(
      (item) =>
        `| Advisory | \`${item.dir}/\` | ${item.fileCount} files (+${item.netAdded}) | Consider grouping into a subfolder (soft target ${SOFT_DIR_FILES}) |`,
    ),
    ...result.prefixFamilies.map(
      (item) =>
        `| Advisory | \`${item.dir}/${item.prefix}-*\` | ${item.totalCount} files | Consider moving into \`${item.dir}/${item.suggestion}\` |`,
    ),
  ];

  const lines = [
    '### Production folder shape',
    '',
    '| Status | Target | Count | Guidance |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
  ];

  if (strict && result.hard.length > 0 && bypassed) {
    lines.push(
      `Hard directory-breadth findings were bypassed because this PR carries the \`${BYPASS_LABEL}\` label.`,
      '',
    );
  } else if (strict && result.hard.length > 0) {
    lines.push(
      `Do not keep adding production files to directories above ${HARD_DIR_FILES} files. Group related modules into a subfolder, or have a maintainer add the \`${BYPASS_LABEL}\` label.`,
      '',
    );
  }

  return lines.join('\n');
}

export function renderReport(report) {
  const hardCount = report.wideDirs.filter((d) => d.severity === 'hard').length;
  const lines = [
    `Scanned ${report.totalFiles} production TS/TSX files across ${report.totalDirs} directories (${report.wideDirs.length} above ${report.softLimit} files, ${hardCount} above ${report.hardLimit} files, ${report.prefixFamilies.length} prefix families):`,
  ];

  if (report.wideDirs.length > 0) {
    lines.push('', 'Wide directories:');
    for (const item of report.wideDirs) {
      const tag = item.severity === 'hard' ? 'HARD' : 'soft';
      lines.push(
        `  ${String(item.fileCount).padStart(4)}  [${tag}]  ${item.dir}/`,
      );
    }
  }

  if (report.prefixFamilies.length > 0) {
    lines.push('', 'Prefix families (top 30):');
    for (const item of report.prefixFamilies.slice(0, 30)) {
      lines.push(
        `  ${String(item.totalCount).padStart(4)}  ${item.dir}/${item.prefix}-*  ->  ${item.suggestion}`,
      );
    }
  }

  return lines.join('\n');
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

function makeDiskDirLister(repoRoot) {
  return (dir) => {
    const absDir = dir === '.' ? repoRoot : join(repoRoot, dir);
    if (!existsSync(absDir)) return [];
    const files = [];
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const rel = dir === '.' ? entry.name : `${dir}/${entry.name}`;
      const normalized = toPosixPath(rel);
      if (isMeasuredProductionFile(normalized)) {
        files.push(normalized);
      }
    }
    return files;
  };
}

function makeRevisionDirLister(runGit, revision) {
  return async (dir) => {
    const pathspec = dir === '.' ? '.' : `${dir}/`;
    try {
      return parseLsTreeZ(
        await runGit('ls-tree', '-z', revision, '--', pathspec),
      );
    } catch {
      return parseLsTreeZ(
        await runGit(...PARTIAL, 'ls-tree', '-z', revision, '--', pathspec),
      );
    }
  };
}

function collectNetAddedDirectories(statuses, extraAdded = []) {
  const byDir = new Map();

  const ensureDir = (dir) => {
    let bucket = byDir.get(dir);
    if (!bucket) {
      bucket = { dir, addedFiles: [], deletedFiles: [] };
      byDir.set(dir, bucket);
    }
    return bucket;
  };

  for (const [filePath, status] of statuses) {
    if (!isMeasuredProductionFile(filePath)) continue;
    if (status === 'A') {
      ensureDir(repoDirOf(filePath)).addedFiles.push(filePath);
    } else if (status === 'D') {
      ensureDir(repoDirOf(filePath)).deletedFiles.push(filePath);
    }
  }

  for (const filePath of extraAdded) {
    if (!isMeasuredProductionFile(filePath)) continue;
    const status = statuses.get(filePath);
    if (status === 'D') {
      const bucket = byDir.get(repoDirOf(filePath));
      if (bucket) {
        bucket.deletedFiles = bucket.deletedFiles.filter((p) => p !== filePath);
      }
      continue;
    }
    if (status) continue;
    ensureDir(repoDirOf(filePath)).addedFiles.push(filePath);
  }

  return [...byDir.values()].filter(
    (entry) => entry.addedFiles.length > entry.deletedFiles.length,
  );
}

export async function measureDiff({
  runGit,
  fetchJson,
  repo,
  baseSha,
  headSha = 'HEAD',
  listDirFiles = makeRevisionDirLister(runGit, headSha),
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
    const netAddedDirs = collectNetAddedDirectories(statuses);
    if (netAddedDirs.length === 0) {
      return { mergeBase, result: evaluateFolderShape([]) };
    }

    const changedDirs = [];
    for (const entry of netAddedDirs) {
      changedDirs.push({
        ...entry,
        filesAfter: await listDirFiles(entry.dir),
      });
    }

    return { mergeBase, result: evaluateFolderShape(changedDirs) };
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

export async function measureWorkingTree({ runGit, listDirFiles }) {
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

  const netAddedDirs = collectNetAddedDirectories(statuses, untracked);
  if (netAddedDirs.length === 0) {
    return { mergeBase, result: evaluateFolderShape([]) };
  }

  const changedDirs = [];
  for (const entry of netAddedDirs) {
    changedDirs.push({
      ...entry,
      filesAfter: await listDirFiles(entry.dir),
    });
  }

  return { mergeBase, result: evaluateFolderShape(changedDirs) };
}

function parseCliArgs(argv) {
  let base;
  let head;
  let json = false;
  let report = false;
  let strict = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') json = true;
    else if (arg === '--report') report = true;
    else if (arg === '--strict') strict = true;
    else if (arg === '--base' && argv[i + 1]) base = argv[++i];
    else if (arg === '--head' && argv[i + 1]) head = argv[++i];
  }
  return { base, head, json, report, strict };
}

export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url))),
  runGit = makeGitRunner(repoRoot),
  listDirFiles = makeDiskDirLister(repoRoot),
  measureDiffFn = measureDiff,
  measureWorkingTreeFn = measureWorkingTree,
  fetchJsonFn,
} = {}) {
  const args = parseCliArgs(argv);

  if (args.report) {
    const report = buildRepoReport(scanProductionDirectories(repoRoot));
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(renderReport(report));
    }
    return;
  }

  const baseSha = args.base || env.BASE_SHA || '';
  const headSha = args.head || env.HEAD_SHA || 'HEAD';
  const isCi = env.GITHUB_ACTIONS === 'true';
  const eventName = env.GITHUB_EVENT_NAME ?? '';

  if (baseSha && ZERO_SHA_RE.test(baseSha)) {
    console.log(
      'Folder shape check skipped (base SHA is all zeros; initial branch push).',
    );
    return;
  }

  if (!baseSha && isCi && CI_DIFF_REQUIRED_EVENTS.has(eventName)) {
    if (args.strict) {
      console.log(
        `::error::Folder shape check: BASE_SHA missing for ${eventName}; failing the check`,
      );
      process.exitCode = 1;
    } else {
      console.log(
        `::warning::Folder shape check: BASE_SHA missing for ${eventName}; skipping advisory check`,
      );
    }
    return;
  }

  if (!baseSha && isCi) {
    console.log(
      `Folder shape check skipped (no BASE_SHA for event '${eventName || 'unknown'}').`,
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
      : await measureWorkingTreeFn({ runGit, listDirFiles });
  } catch (error) {
    const reason = String(error?.message ?? error).split('\n')[0];
    if (args.strict) {
      console.log(
        `::error::Folder shape check could not run (${reason}); failing the check`,
      );
      process.exitCode = 1;
    } else {
      console.log(
        `::warning::Folder shape check could not run (${reason}); skipping advisory check`,
      );
    }
    return;
  }

  const { mergeBase, result } = measured;
  let bypassed = false;
  if (
    args.strict &&
    result.hard.length > 0 &&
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
        `::warning::Folder shape check: could not check PR labels (${reason})`,
      );
    }
  }

  if (args.json) {
    console.log(
      JSON.stringify(
        { mergeBase, strict: args.strict, bypassed, ...result },
        null,
        2,
      ),
    );
  } else {
    const summary = renderSummary(result, { strict: args.strict, bypassed });
    if (summary) {
      console.log(`Merge base ${mergeBase.slice(0, 12)}\n\n${summary}`);
      if (env.GITHUB_STEP_SUMMARY) {
        appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
      }
    } else {
      console.log(
        result.green.length > 0
          ? `Folder shape check passed (${result.green.length} net-added production director${result.green.length === 1 ? 'y' : 'ies'} within limits).`
          : 'Folder shape check passed (no net-added production directories).',
      );
    }
    for (const annotation of renderAnnotations(result, {
      strict: args.strict,
      bypassed,
    })) {
      console.log(annotation);
    }
  }

  if (args.strict && result.hard.length > 0 && !bypassed) {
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
