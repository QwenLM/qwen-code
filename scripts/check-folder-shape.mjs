/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Diff-scoped production directory-shape guard (breadth & kebab-case prefix
 * families). Complements `scripts/ts-file-size-ratchet.mjs` without duplicating
 * line-count checks. Dependency-free (`node:*` + `./ts-file-size-ratchet.mjs`).
 * See docs/design/2026-12-17-folder-shape-guardrail.md.
 */

import { appendFileSync, existsSync, readdirSync } from 'node:fs';
import { join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BYPASS_LABEL,
  CI_DIFF_REQUIRED_EVENTS,
  PARTIAL,
  SOURCE_ROOTS,
  WALK_SKIP_DIRS,
  ZERO_SHA_RE,
  curlJson,
  escapeAnnotation,
  escapeAnnotationProp,
  hasBypassLabel,
  isMainModule,
  isMeasuredProductionFile,
  makeGitRunner,
  withMergeBaseDiff,
} from './ts-file-size-ratchet.mjs';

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

// Minimum two characters so single-letter prefixes (`a-foo.ts`) are ignored.
const KEBAB_PREFIX_RE = /^[a-z][a-z0-9]+$/;
const KEBAB_SEGMENT_RE = /^[a-z0-9]+$/;
const TS_EXT_RE = /\.(?:ts|tsx)$/;

const fromFsPath = (p) => (sep === '\\' ? p.replace(/\\/g, '/') : p);
const fileStem = (p) => posix.basename(p).replace(TS_EXT_RE, '');
const repoDirOf = (p) => posix.dirname(p) || '.';

function directoryTokens(dirPathOrName) {
  if (!dirPathOrName) return [];
  const parts = dirPathOrName.split('/').filter(Boolean);
  let target = parts.at(-1) ?? '';
  if (target === 'src' && parts.length >= 2) target = parts.at(-2);
  return target
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .split(/[-_.]+/)
    .filter(Boolean);
}

function matchesDirectoryContext(prefix, tokens) {
  const stemMatch = (a, b) =>
    a === b ||
    b === `${a}s` ||
    b === `${a}es` ||
    (a.endsWith('y') && b === `${a.slice(0, -1)}ies`);
  return tokens.some((t) => stemMatch(prefix, t) || stemMatch(t, prefix));
}

function prefixMatchesDirectoryContext(prefix, tokens) {
  return prefix
    .split('-')
    .some((segment) => matchesDirectoryContext(segment, tokens));
}

function commonKebabPrefix(members, basePrefix) {
  const splitStems = members.map((p) => fileStem(p).split('-'));
  let shared = splitStems[0];
  for (let i = 1; i < splitStems.length; i++) {
    let k = 0;
    while (k < shared.length && shared[k] === splitStems[i][k]) k++;
    shared = shared.slice(0, k);
  }
  const clean = [basePrefix];
  for (let i = 1; i < shared.length && KEBAB_SEGMENT_RE.test(shared[i]); i++) {
    clean.push(shared[i]);
  }
  return clean.join('-');
}

export function extractKebabPrefix(filePath) {
  const stem = fileStem(filePath);
  const dash = stem.indexOf('-');
  if (dash <= 0 || dash === stem.length - 1 || stem[dash + 1] === '-') {
    return null;
  }
  const prefix = stem.slice(0, dash);
  return KEBAB_PREFIX_RE.test(prefix) && !GENERIC_PREFIXES.has(prefix)
    ? prefix
    : null;
}

export function detectPrefixFamilies(files, { addedFiles, dirPath } = {}) {
  const dirTokens = directoryTokens(dirPath);
  const anchorsByStem = new Map();
  const siblingsByPrefix = new Map();

  for (const filePath of [...new Set(files)].sort()) {
    const stem = fileStem(filePath);
    if (KEBAB_PREFIX_RE.test(stem) && !GENERIC_PREFIXES.has(stem)) {
      const anchors = anchorsByStem.get(stem) ?? [];
      anchors.push(filePath);
      anchorsByStem.set(stem, anchors);
    }
    const prefix = extractKebabPrefix(filePath);
    if (!prefix || prefixMatchesDirectoryContext(prefix, dirTokens)) continue;
    const siblings = siblingsByPrefix.get(prefix) ?? [];
    siblings.push(filePath);
    siblingsByPrefix.set(prefix, siblings);
  }

  const addedSet = addedFiles ? new Set(addedFiles) : null;
  const families = [];

  for (const [basePrefix, rawSiblings] of siblingsByPrefix) {
    const baseAnchors = anchorsByStem.get(basePrefix) ?? [];
    const baseThreshold =
      baseAnchors.length > 0
        ? ANCHORED_PREFIX_MIN_SIBLINGS
        : UNANCHORED_PREFIX_MIN_SIBLINGS;
    if (rawSiblings.length < baseThreshold) continue;

    const members = [...baseAnchors, ...rawSiblings].sort();
    const prefix = commonKebabPrefix(members, basePrefix);
    if (
      prefix !== basePrefix &&
      prefixMatchesDirectoryContext(prefix, dirTokens)
    ) {
      continue;
    }

    const anchored = members.some((m) => fileStem(m) === prefix);
    const siblingsCount = members.filter((m) =>
      fileStem(m).startsWith(`${prefix}-`),
    ).length;
    const threshold = anchored
      ? ANCHORED_PREFIX_MIN_SIBLINGS
      : UNANCHORED_PREFIX_MIN_SIBLINGS;
    if (siblingsCount < threshold) continue;

    const addedMembers = addedSet ? members.filter((m) => addedSet.has(m)) : [];
    if (addedSet && addedMembers.length === 0) continue;

    families.push({
      prefix,
      anchored,
      siblingsCount,
      totalCount: members.length,
      members,
      addedMembers,
      suggestion: `${prefix}/`,
    });
  }

  return families.sort(
    (a, b) => b.totalCount - a.totalCount || a.prefix.localeCompare(b.prefix),
  );
}

export function evaluateFolderShape(changedDirs) {
  const hard = [];
  const soft = [];
  const prefixFamilies = [];
  const green = [];

  for (const entry of [...changedDirs].sort((a, b) =>
    a.dir.localeCompare(b.dir),
  )) {
    const { dir } = entry;
    const addedFiles = [...new Set(entry.addedFiles ?? [])]
      .filter(isMeasuredProductionFile)
      .sort();
    const deletedFiles = [...new Set(entry.deletedFiles ?? [])].filter(
      isMeasuredProductionFile,
    );
    const netAdded = addedFiles.length - deletedFiles.length;
    if (netAdded <= 0) continue;

    const filesAfter = [...new Set(entry.filesAfter ?? [])]
      .filter(isMeasuredProductionFile)
      .sort();
    const fileCount = filesAfter.length;
    const sampleFile = addedFiles[0] ?? filesAfter[0] ?? dir;
    let hasFinding = false;

    if (fileCount > HARD_DIR_FILES) {
      hard.push({ dir, fileCount, netAdded, addedFiles, sampleFile });
      hasFinding = true;
    } else if (fileCount > SOFT_DIR_FILES) {
      soft.push({ dir, fileCount, netAdded, addedFiles, sampleFile });
      hasFinding = true;
    }

    for (const family of detectPrefixFamilies(filesAfter, {
      addedFiles,
      dirPath: dir,
    })) {
      prefixFamilies.push({
        dir,
        ...family,
        sampleFile: family.addedMembers[0] ?? sampleFile,
      });
      hasFinding = true;
    }

    if (!hasFinding) green.push({ dir, fileCount, netAdded });
  }

  return { hard, soft, prefixFamilies, green };
}

/**
 * Parses `git diff --name-status -z` output, handling 3-field `R*`/`C*`
 * records without losing phase and preserving literal backslashes on POSIX.
 */
export function parseNameStatusZ(text) {
  const statuses = new Map();
  const parts = text.split('\0');
  const record = (filePath, next) => {
    const prev = statuses.get(filePath);
    statuses.set(
      filePath,
      (prev === 'A' && next === 'D') || (prev === 'D' && next === 'A')
        ? 'M'
        : next,
    );
  };

  for (let i = 0; i < parts.length; ) {
    const raw = parts[i];
    if (!raw) {
      i++;
      continue;
    }
    const code = raw[0];
    if (code === 'R' || code === 'C') {
      if (code === 'R' && parts[i + 1]) record(parts[i + 1], 'D');
      if (parts[i + 2]) record(parts[i + 2], 'A');
      i += 3;
    } else {
      if (parts[i + 1]) record(parts[i + 1], code);
      i += 2;
    }
  }
  return statuses;
}

/** Keeps regular-file blobs (`100644`/`100755`); excludes `120000` symlinks. */
export function parseLsTreeZ(text) {
  const files = [];
  for (const entry of text.split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab <= 0) continue;
    const [mode, type] = entry.slice(0, tab).split(' ');
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) continue;
    const filePath = entry.slice(tab + 1);
    if (isMeasuredProductionFile(filePath)) files.push(filePath);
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
        const rel = fromFsPath(relative(repoRoot, fullPath));
        if (!isMeasuredProductionFile(rel)) continue;
        const dirKey = repoDirOf(rel);
        const list = byDir.get(dirKey) ?? [];
        list.push(rel);
        byDir.set(dirKey, list);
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

  for (const list of byDir.values()) list.sort();
  return byDir;
}

export function buildRepoReport(byDir) {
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
    for (const family of detectPrefixFamilies(files, { dirPath: dir })) {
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
    totalDirs: byDir.size,
    totalFiles,
    softLimit: SOFT_DIR_FILES,
    hardLimit: HARD_DIR_FILES,
    wideDirs,
    prefixFamilies,
  };
}

export function formatMarkdownCodeCell(value) {
  const safe = String(value)
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\|/g, '\\|');
  let maxRun = 0;
  for (const m of safe.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  const fence = '`'.repeat(maxRun + 1);
  const needsPad =
    safe.startsWith('`') ||
    safe.endsWith('`') ||
    (safe.startsWith(' ') && safe.endsWith(' ') && safe.trim().length > 0);
  return needsPad ? `${fence} ${safe} ${fence}` : `${fence}${safe}${fence}`;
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
    const suffix =
      strict && bypassed
        ? ` Bypassed by label '${BYPASS_LABEL}'.`
        : blocking
          ? ` Group related modules into a focused subfolder (or apply the '${BYPASS_LABEL}' label if justified).`
          : ' Consider grouping related modules into a focused subfolder.';
    const msg = `Directory '${item.dir}' grew by +${item.netAdded} production file(s) to ${item.fileCount} files (hard limit ${HARD_DIR_FILES}).${suffix}`;
    lines.push(
      `::${level} file=${escapeAnnotationProp(item.sampleFile)},line=1,title=${escapeAnnotationProp(title)}::${escapeAnnotation(msg)}`,
    );
  }

  for (const item of result.soft) {
    const msg = `Directory '${item.dir}' grew by +${item.netAdded} production file(s) to ${item.fileCount} files (soft target ${SOFT_DIR_FILES}, hard limit ${HARD_DIR_FILES}). Consider grouping related modules into a focused subfolder.`;
    lines.push(
      `::warning file=${escapeAnnotationProp(item.sampleFile)},line=1,title=Wide production directory::${escapeAnnotation(msg)}`,
    );
  }

  for (const item of result.prefixFamilies) {
    const pattern = item.anchored
      ? `${item.prefix}.ts(x) + ${item.siblingsCount} ${item.prefix}-*.ts(x)`
      : `${item.siblingsCount} ${item.prefix}-*.ts(x)`;
    const msg = `Directory '${item.dir}' has a '${item.prefix}' prefix family (${pattern}, ${item.totalCount} files total). Consider grouping these modules under '${item.dir}/${item.suggestion}'.`;
    lines.push(
      `::warning file=${escapeAnnotationProp(item.sampleFile)},line=1,title=Prefix-family clustering::${escapeAnnotation(msg)}`,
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
      return `| ${status} | ${formatMarkdownCodeCell(`${item.dir}/`)} | ${item.fileCount} files (+${item.netAdded}) | Group related modules into a subfolder (hard limit ${HARD_DIR_FILES}) |`;
    }),
    ...result.soft.map(
      (item) =>
        `| Advisory | ${formatMarkdownCodeCell(`${item.dir}/`)} | ${item.fileCount} files (+${item.netAdded}) | Consider grouping into a subfolder (soft target ${SOFT_DIR_FILES}) |`,
    ),
    ...result.prefixFamilies.map(
      (item) =>
        `| Advisory | ${formatMarkdownCodeCell(`${item.dir}/${item.prefix}-*`)} | ${item.totalCount} files | Consider moving into ${formatMarkdownCodeCell(`${item.dir}/${item.suggestion}`)} |`,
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

  if (strict && result.hard.length > 0) {
    lines.push(
      bypassed
        ? `Hard directory-breadth findings were bypassed because this PR carries the \`${BYPASS_LABEL}\` label.`
        : `Do not keep adding production files to directories above ${HARD_DIR_FILES} files. Group related modules into a subfolder, or have a maintainer add the \`${BYPASS_LABEL}\` label.`,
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

function makeDiskDirLister(repoRoot) {
  return (dir) => {
    let entries;
    try {
      entries = readdirSync(dir === '.' ? repoRoot : join(repoRoot, dir), {
        withFileTypes: true,
      });
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
      throw error;
    }
    const files = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const rel = dir === '.' ? entry.name : `${dir}/${entry.name}`;
      if (isMeasuredProductionFile(rel)) files.push(rel);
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
  const bucketFor = (dir) => {
    let bucket = byDir.get(dir);
    if (!bucket) {
      bucket = { dir, addedFiles: [], deletedFiles: [] };
      byDir.set(dir, bucket);
    }
    return bucket;
  };

  for (const [filePath, status] of statuses) {
    if (!isMeasuredProductionFile(filePath)) continue;
    if (status === 'A' || status === 'T')
      bucketFor(repoDirOf(filePath)).addedFiles.push(filePath);
    if (status === 'D' || status === 'T') {
      bucketFor(repoDirOf(filePath)).deletedFiles.push(filePath);
    }
  }

  for (const filePath of new Set(extraAdded)) {
    if (!isMeasuredProductionFile(filePath)) continue;
    const status = statuses.get(filePath);
    if (status === 'D') {
      bucketFor(repoDirOf(filePath)).addedFiles.push(filePath);
      continue;
    }
    if (!status) bucketFor(repoDirOf(filePath)).addedFiles.push(filePath);
  }

  return [...byDir.values()].filter((entry) => entry.addedFiles.length > 0);
}

async function resolveChangedDirectories(
  netAddedDirs,
  listDirFiles,
  listBaseDirFiles,
) {
  const changedDirs = [];
  for (const entry of netAddedDirs) {
    const filesAfter = await listDirFiles(entry.dir);
    const afterSet = new Set(filesAfter);
    const addedFiles = entry.addedFiles.filter((p) => afterSet.has(p));
    let deletedFiles = entry.deletedFiles;
    if (deletedFiles.length > 0 && listBaseDirFiles) {
      const baseSet = new Set(await listBaseDirFiles(entry.dir));
      deletedFiles = deletedFiles.filter((p) => baseSet.has(p));
    }
    if (addedFiles.length <= deletedFiles.length) continue;
    changedDirs.push({ ...entry, addedFiles, deletedFiles, filesAfter });
  }
  return changedDirs;
}

export async function measureDiff({
  runGit,
  fetchJson,
  repo,
  baseSha,
  headSha = 'HEAD',
  listDirFiles = makeRevisionDirLister(runGit, headSha),
}) {
  return withMergeBaseDiff(
    { runGit, fetchJson, repo, baseSha, headSha },
    async ({ mergeBase, runDiff }) => {
      const statuses = parseNameStatusZ(
        await runDiff(
          '--name-status',
          '--no-renames',
          '-z',
          mergeBase,
          headSha,
        ),
      );
      const netAddedDirs = collectNetAddedDirectories(statuses);
      const changedDirs =
        netAddedDirs.length > 0
          ? await resolveChangedDirectories(
              netAddedDirs,
              listDirFiles,
              makeRevisionDirLister(runGit, mergeBase),
            )
          : [];
      return { mergeBase, result: evaluateFolderShape(changedDirs) };
    },
  );
}

export async function measureWorkingTree({ runGit, listDirFiles }) {
  const mergeBase = (await runGit('rev-parse', 'HEAD')).trim();
  const statuses = parseNameStatusZ(
    await runGit('diff', '--name-status', '--no-renames', '-z', 'HEAD'),
  );
  const untracked = (
    await runGit('ls-files', '--others', '--exclude-standard', '-z')
  )
    .split('\0')
    .filter((p) => p && isMeasuredProductionFile(p));

  const netAddedDirs = collectNetAddedDirectories(statuses, untracked);
  const changedDirs =
    netAddedDirs.length > 0
      ? await resolveChangedDirectories(
          netAddedDirs,
          listDirFiles,
          makeRevisionDirLister(runGit, mergeBase),
        )
      : [];
  return { mergeBase, result: evaluateFolderShape(changedDirs) };
}

function parseCliArgs(argv) {
  const opts = {
    base: undefined,
    head: undefined,
    json: false,
    report: false,
    strict: false,
  };
  const readVal = (flag, val) => {
    if (!val || val.startsWith('-')) {
      throw new Error(`missing value for ${flag}`);
    }
    return val;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--report') opts.report = true;
    else if (arg === '--strict') opts.strict = true;
    else if (arg === '--base') opts.base = readVal('--base', argv[++i]);
    else if (arg.startsWith('--base=')) {
      opts.base = readVal('--base', arg.slice(7));
    } else if (arg === '--head') {
      opts.head = readVal('--head', argv[++i]);
    } else if (arg.startsWith('--head=')) {
      opts.head = readVal('--head', arg.slice(7));
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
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
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    const message = `Folder shape check: ${String(error?.message ?? error)}`;
    const line = `::error::${escapeAnnotation(message)}`;
    if (argv.includes('--json')) {
      console.error(line);
      console.log(
        JSON.stringify(
          {
            error: message,
            strict: argv.includes('--strict'),
            skipped: false,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(line);
    }
    process.exitCode = 1;
    return;
  }

  const emitJsonDiagnostic = (line, payload) => {
    console.error(line);
    console.log(JSON.stringify(payload, null, 2));
  };

  const failUsage = (message) => {
    const line = `::error::Folder shape check: ${escapeAnnotation(message)}`;
    if (args.json) {
      emitJsonDiagnostic(line, {
        error: message,
        strict: args.strict,
        skipped: false,
      });
    } else {
      console.log(line);
    }
    process.exitCode = 1;
  };

  const skip = (message) => {
    if (args.json) {
      emitJsonDiagnostic(message, {
        error: message,
        strict: args.strict,
        skipped: true,
      });
    } else {
      console.log(message);
    }
  };

  if (args.report) {
    const conflicting = [
      args.base ? '--base' : '',
      args.head ? '--head' : '',
      args.strict ? '--strict' : '',
    ].filter(Boolean);
    if (conflicting.length > 0) {
      failUsage(`--report cannot be combined with ${conflicting.join(', ')}`);
      return;
    }
    let report;
    try {
      report = buildRepoReport(scanProductionDirectories(repoRoot));
    } catch (error) {
      const reason = String(error?.message ?? error).split('\n')[0];
      failUsage(`could not build report (${reason})`);
      return;
    }
    console.log(
      args.json ? JSON.stringify(report, null, 2) : renderReport(report),
    );
    return;
  }

  const failOrWarn = (message) => {
    const level = args.strict ? 'error' : 'warning';
    const tail = args.strict ? 'failing the check' : 'skipping advisory check';
    const line = `::${level}::${escapeAnnotation(message)}; ${tail}`;
    if (args.json) {
      emitJsonDiagnostic(line, {
        error: message,
        strict: args.strict,
        skipped: !args.strict,
      });
    } else {
      console.log(line);
    }
    if (args.strict) process.exitCode = 1;
  };

  const baseSha = args.base || env.BASE_SHA || '';
  const headSha = args.head || env.HEAD_SHA || 'HEAD';
  const isCi = env.GITHUB_ACTIONS === 'true';
  const eventName = env.GITHUB_EVENT_NAME ?? '';

  if (args.head && !baseSha) {
    failUsage('--head requires --base (or BASE_SHA)');
    return;
  }

  if (baseSha && ZERO_SHA_RE.test(baseSha)) {
    skip(
      'Folder shape check skipped (base SHA is all zeros; initial branch push).',
    );
    return;
  }
  if (!baseSha && isCi && CI_DIFF_REQUIRED_EVENTS.has(eventName)) {
    failOrWarn(`Folder shape check: BASE_SHA missing for ${eventName}`);
    return;
  }
  if (!baseSha && isCi) {
    skip(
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
    failOrWarn(`Folder shape check could not run (${reason})`);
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
      const reason = escapeAnnotation(
        String(error?.message ?? error).split('\n')[0],
      );
      const logWarning = args.json ? console.error : console.log;
      logWarning(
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

if (isMainModule(import.meta.url)) {
  await main();
}
