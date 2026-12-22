/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { gitEnv } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import {
  setBoundedLru,
  statSigAsync,
  touchLru,
} from '@qwen-code/serve/support/serve/stat-cache-utils.js';

/**
 * Hard ceiling before a fingerprint-validated `check-ignore` bucket is
 * re-probed even when all repo, config-graph, index, `HEAD`, and ancestor
 * `.gitignore` signatures match (aligned with `AUTOFIX_PR_WATCHES_CACHE_TTL_MS`).
 */
export const GIT_IGNORED_CACHE_TTL_MS = 300_000;

const MAX_REPO_CACHE_ENTRIES = 64;
const MAX_CACHED_PATHS_PER_REPO = 1_024;
const MAX_ANCESTOR_GITIGNORE_STATS = 512;
const MAX_GITDIR_POINTER_BYTES = 8_192;
const MAX_GIT_CONFIG_BYTES = 1024 * 1024;
const MAX_GIT_CONFIG_CONTINUATION_LINES = 1024;
const MAX_INCLUDE_DEPTH = 2;
const MAX_INCLUDED_CONFIG_FILES = 16;
const STAT_BATCH_SIZE = 32;

interface GitRepoDirs {
  repoRoot: string;
  realCwd: string;
  gitDir: string;
  commonDir: string;
}

interface CachedPathVerdict {
  ignored: boolean;
  dirGitignoreSig: string;
}

interface RepoIgnoreCacheBucket {
  repoFingerprint: string;
  expiresAt: number;
  paths: Map<string, CachedPathVerdict>;
}

interface CachedGitConfigGraph {
  configFileSigs: Array<{ path: string; sig: string }>;
  excludesPaths: string[];
}

interface InFlightIgnoreProbe {
  controller: AbortController;
  waiters: number;
  promise: Promise<{ ignored: string[]; complete: boolean }>;
}

const gitIgnoredCache = new Map<string, RepoIgnoreCacheBucket>();
const gitConfigGraphCache = new Map<string, CachedGitConfigGraph>();
const inFlightGitIgnoreProbes = new Map<string, InFlightIgnoreProbe>();

export function clearGitIgnoredCacheForTesting(): void {
  gitIgnoredCache.clear();
  gitConfigGraphCache.clear();
  inFlightGitIgnoreProbes.clear();
}

export function isGitIgnorePaths(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 256 &&
    value.every(
      (entry: unknown): entry is string =>
        typeof entry === 'string' && isCacheableRelativePath(entry),
    )
  );
}

// Single predicate for both request validation and cache eligibility: a path the
// route accepts must also be cacheable, or it would re-spawn git every request.
function isCacheableRelativePath(entry: string): boolean {
  return (
    entry.length > 0 &&
    entry.length <= 4096 &&
    !entry.startsWith('/') &&
    !/^[a-zA-Z]:/.test(entry) &&
    !entry.includes('\\') &&
    !entry.includes('\0') &&
    !entry.split('/').some((part) => part === '..' || part === '.')
  );
}

function isWithinOrEqual(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function readEnvEntry(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): { present: boolean; value: string | undefined } {
  if (Object.prototype.hasOwnProperty.call(env, name)) {
    return { present: true, value: env[name] };
  }
  if (process.platform !== 'win32') {
    return { present: false, value: undefined };
  }
  const target = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === target) {
      return { present: true, value: env[key] };
    }
  }
  return { present: false, value: undefined };
}

function tryOsHomedir(): string | undefined {
  try {
    return os.homedir() || undefined;
  } catch {
    return undefined;
  }
}

function resolveEnvInfo(env: Readonly<Record<string, string | undefined>>): {
  envKey: string;
  effectiveHome: string | undefined;
} {
  const homeEntry = readEnvEntry(env, 'HOME');
  const userProfileEntry =
    process.platform === 'win32'
      ? readEnvEntry(env, 'USERPROFILE')
      : { present: false, value: undefined };
  const pathEntry = readEnvEntry(env, 'PATH');

  let effectiveHome: string | undefined;
  let homeKey: string;
  if (homeEntry.present) {
    effectiveHome = homeEntry.value || undefined;
    homeKey = `set:${homeEntry.value ?? ''}`;
  } else if (userProfileEntry.present) {
    effectiveHome = userProfileEntry.value || undefined;
    homeKey = `win:${userProfileEntry.value ?? ''}`;
  } else {
    effectiveHome = tryOsHomedir();
    homeKey = `absent:${effectiveHome ?? ''}`;
  }

  return {
    envKey: `${homeKey}\0${pathEntry.present ? (pathEntry.value ?? '') : '<absent>'}`,
    effectiveHome,
  };
}

type BoundedReadResult =
  | { kind: 'ok'; content: string }
  | { kind: 'missing' }
  | { kind: 'unreadable' };

/**
 * Bounded non-blocking regular-file reader. Uses `O_NOFOLLOW` when
 * `followSymlinks` is false (`.git` / `commondir` pointers), while gitconfig
 * reads allow symlinked dotfiles (e.g. `~/.gitconfig -> ~/dotfiles/.gitconfig`)
 * under `O_NONBLOCK` + `handle.stat().isFile()` + byte cap. On Windows,
 * `O_NOFOLLOW` and `O_NONBLOCK` are undefined (0) and the post-open `isFile()`
 * plus `maxBytes + 1` read cap still bound special/oversized files.
 */
async function readBoundedRegularFileAsync(
  filePath: string,
  maxBytes: number,
  followSymlinks: boolean,
): Promise<BoundedReadResult> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    const flags =
      (fs.constants.O_RDONLY ?? 0) |
      (followSymlinks ? 0 : (fs.constants.O_NOFOLLOW ?? 0)) |
      (fs.constants.O_NONBLOCK ?? 0);
    handle = await fs.promises.open(filePath, flags);
    const st = await handle.stat();
    if (!st.isFile() || st.size > maxBytes) {
      return { kind: 'unreadable' };
    }
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let offset = 0;
    while (offset <= maxBytes) {
      const { bytesRead } = await handle.read(
        buf,
        offset,
        maxBytes + 1 - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) {
      return { kind: 'unreadable' };
    }
    return { kind: 'ok', content: buf.toString('utf8', 0, offset) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { kind: 'missing' };
    }
    return { kind: 'unreadable' };
  } finally {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
  }
}

async function resolveGitDirsAsync(cwd: string): Promise<GitRepoDirs | null> {
  let realCwd: string;
  try {
    realCwd = await fs.promises.realpath(cwd);
  } catch {
    return null;
  }

  let dir = realCwd;
  for (;;) {
    const dotGit = path.join(dir, '.git');
    let st: fs.Stats | null = null;
    try {
      st = await fs.promises.lstat(dotGit);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return null;
      }
    }

    if (st) {
      if (st.isSymbolicLink()) {
        return null;
      }
      if (st.isDirectory()) {
        try {
          await fs.promises.access(path.join(dotGit, 'HEAD'));
          const gitDir = await fs.promises.realpath(dotGit);
          return { repoRoot: dir, realCwd, gitDir, commonDir: gitDir };
        } catch {
          return null;
        }
      }
      if (!st.isFile()) {
        return null;
      }
      const ptr = await readBoundedRegularFileAsync(
        dotGit,
        MAX_GITDIR_POINTER_BYTES,
        false,
      );
      if (ptr.kind !== 'ok') return null;
      const match = /^gitdir:\s*(\S[^\n]*?)(?:\r?\n|$)/m.exec(ptr.content);
      const rawTarget = (match?.[1] ?? '').split('\0')[0]?.trim();
      if (!rawTarget) return null;

      let gitDir: string;
      try {
        gitDir = await fs.promises.realpath(path.resolve(dir, rawTarget));
      } catch {
        return null;
      }

      const commonPtr = await readBoundedRegularFileAsync(
        path.join(gitDir, 'commondir'),
        MAX_GITDIR_POINTER_BYTES,
        false,
      );
      if (commonPtr.kind === 'missing') {
        return { repoRoot: dir, realCwd, gitDir, commonDir: gitDir };
      }
      if (commonPtr.kind !== 'ok') return null;
      const firstLine = commonPtr.content
        .split('\n', 1)[0]
        ?.split('\0')[0]
        ?.trim();
      if (!firstLine) return null;
      try {
        const commonDir = await fs.promises.realpath(
          path.resolve(gitDir, firstLine),
        );
        return { repoRoot: dir, realCwd, gitDir, commonDir };
      } catch {
        return null;
      }
    }

    const parent = path.dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

function unquoteGitConfigValue(raw: string): string {
  let out = '';
  let inQuotes = false;
  let firstQuoted: number | null = null;
  let lastQuotedEnd: number | null = null;
  const append = (text: string, quoted: boolean): void => {
    if (quoted) {
      if (firstQuoted === null) firstQuoted = out.length;
      out += text;
      lastQuotedEnd = out.length;
      return;
    }
    out += text;
  };
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (!inQuotes && (ch === '#' || ch === ';')) {
      break;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      if (next === 'n') append('\n', inQuotes);
      else if (next === 't') append('\t', inQuotes);
      else if (next === 'b') append('\b', inQuotes);
      else append(next, inQuotes);
      i += 2;
      continue;
    }
    append(ch, inQuotes);
    i += 1;
  }
  // Git trims whitespace outside double quotes only; a quoted filename keeps
  // its leading/trailing spaces.
  const leftLimit = firstQuoted ?? out.length;
  let start = 0;
  while (start < leftLimit && /\s/.test(out[start]!)) start += 1;
  const rightLimit = lastQuotedEnd ?? 0;
  let end = out.length;
  while (end > rightLimit && /\s/.test(out[end - 1]!)) end -= 1;
  return out.slice(start, end);
}

function scanGitConfigLineContinuation(
  line: string,
  startInQuotes: boolean,
): { continues: boolean; endInQuotes: boolean } {
  let inQuotes = startInQuotes;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '\\') {
      if (i === line.length - 1) {
        return { continues: true, endInQuotes: inQuotes };
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (ch === '#' || ch === ';')) {
      return { continues: false, endInQuotes: inQuotes };
    }
  }
  return { continues: false, endInQuotes: inQuotes };
}

function joinGitConfigLogicalLines(
  rawLines: readonly string[],
): string[] | null {
  const logicalLines: string[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const parts: string[] = [];
    let line = rawLines[i]!;
    let inQuotes = false;
    let continuationCount = 0;
    for (;;) {
      const { continues, endInQuotes } = scanGitConfigLineContinuation(
        line,
        inQuotes,
      );
      if (!continues || i + 1 >= rawLines.length) {
        parts.push(line);
        break;
      }
      if (continuationCount >= MAX_GIT_CONFIG_CONTINUATION_LINES) return null;
      parts.push(line.slice(0, -1));
      continuationCount += 1;
      inQuotes = endInQuotes;
      i += 1;
      line = rawLines[i]!;
    }
    logicalLines.push(parts.join(''));
  }
  return logicalLines;
}

function parseGitConfigIgnoreDirectives(content: string): {
  excludesFiles: string[];
  includePaths: string[];
} | null {
  const excludesFiles: string[] = [];
  const includePaths: string[] = [];

  const logicalLines = joinGitConfigLogicalLines(content.split(/\r?\n/));
  if (!logicalLines) return null;

  let section = '';
  let hasSubsection = false;

  for (const rawLine of logicalLines) {
    let rest = rawLine.trim();
    if (!rest || rest.startsWith('#') || rest.startsWith(';')) continue;

    if (rest.startsWith('[')) {
      let closeIdx = -1;
      let inQuotes = false;
      for (let i = 1; i < rest.length; i += 1) {
        const ch = rest[i]!;
        if (ch === '\\' && inQuotes && i + 1 < rest.length) {
          i += 1;
          continue;
        }
        if (ch === '"') {
          inQuotes = !inQuotes;
          continue;
        }
        if (ch === ']' && !inQuotes) {
          closeIdx = i;
          break;
        }
      }
      if (closeIdx === -1) continue;
      const header = rest.slice(1, closeIdx).trim();
      const sepIdx = header.search(/[\s.]/);
      if (sepIdx === -1) {
        section = header.toLowerCase();
        hasSubsection = false;
      } else {
        section = header.slice(0, sepIdx).toLowerCase();
        hasSubsection = true;
      }
      rest = rest.slice(closeIdx + 1).trim();
      if (!rest || rest.startsWith('#') || rest.startsWith(';')) continue;
    }

    const eqIdx = rest.indexOf('=');
    if (eqIdx === -1) continue;
    const key = rest.slice(0, eqIdx).trim().toLowerCase();
    const value = unquoteGitConfigValue(rest.slice(eqIdx + 1));
    if (!value) continue;

    if (section === 'core' && !hasSubsection && key === 'excludesfile') {
      excludesFiles.push(value);
    } else if (
      (section === 'include' || section === 'includeif') &&
      key === 'path'
    ) {
      includePaths.push(value);
    }
  }

  return { excludesFiles, includePaths };
}

function expandGitPath(
  rawPath: string,
  effectiveHome: string | undefined,
): { kind: 'ok'; resolved: string; relative: boolean } | { kind: 'bypass' } {
  if (rawPath === '~' || rawPath.startsWith('~/')) {
    if (!effectiveHome) return { kind: 'bypass' };
    return {
      kind: 'ok',
      resolved:
        rawPath === '~'
          ? effectiveHome
          : path.join(effectiveHome, rawPath.slice(2)),
      relative: false,
    };
  }
  if (rawPath.startsWith('~') || rawPath.startsWith('%(prefix)/')) {
    // `~otheruser/...` requires passwd lookup and `%(prefix)/` depends on
    // Git's compile-time install prefix; fail open.
    return { kind: 'bypass' };
  }
  if (path.isAbsolute(rawPath)) {
    return { kind: 'ok', resolved: rawPath, relative: false };
  }
  return { kind: 'ok', resolved: rawPath, relative: true };
}

async function statPathsBounded(
  targets: readonly string[],
  followSymlinks: boolean,
): Promise<Map<string, string> | null> {
  const result = new Map<string, string>();
  try {
    for (let i = 0; i < targets.length; i += STAT_BATCH_SIZE) {
      const batch = targets.slice(i, i + STAT_BATCH_SIZE);
      const sigs = await Promise.all(
        batch.map((filePath) => statSigAsync(filePath, followSymlinks)),
      );
      for (let j = 0; j < batch.length; j += 1) {
        result.set(batch[j]!, sigs[j]!);
      }
    }
    return result;
  } catch {
    return null;
  }
}

async function computeRepoFingerprint(
  dirs: GitRepoDirs,
  effectiveHome: string | undefined,
): Promise<string | null> {
  const baseStatTargets = new Set<string>([
    path.join(dirs.gitDir, 'index'),
    // includeIf "onbranch:..." flips with HEAD even on HEAD-only updates such
    // as `git symbolic-ref HEAD` that do not rewrite the index.
    path.join(dirs.gitDir, 'HEAD'),
    path.join(dirs.commonDir, 'info', 'exclude'),
    path.join(dirs.commonDir, 'info', 'sparse-checkout'),
    path.join(dirs.commonDir, 'config'),
    // Honored in every worktree (main and linked) when extensions.worktreeConfig=true.
    path.join(dirs.gitDir, 'config.worktree'),
  ]);
  if (dirs.gitDir !== dirs.commonDir) {
    baseStatTargets.add(path.join(dirs.gitDir, 'info', 'exclude'));
    baseStatTargets.add(path.join(dirs.gitDir, 'info', 'sparse-checkout'));
  }

  const rootConfigs: string[] = [];
  if (process.platform !== 'win32') {
    rootConfigs.push('/etc/gitconfig');
  }
  if (effectiveHome) {
    rootConfigs.push(
      path.join(effectiveHome, '.gitconfig'),
      path.join(effectiveHome, '.config', 'git', 'config'),
    );
    baseStatTargets.add(path.join(effectiveHome, '.config', 'git', 'ignore'));
  }
  rootConfigs.push(
    path.join(dirs.commonDir, 'config'),
    path.join(dirs.gitDir, 'config.worktree'),
  );

  // Fast path: reuse the previously parsed config/include/excludesFile graph
  // without opening or re-parsing any gitconfig file as long as every config
  // file's stat signature is unchanged.
  const configGraphKey = JSON.stringify([
    dirs.repoRoot,
    dirs.realCwd,
    dirs.gitDir,
    dirs.commonDir,
    effectiveHome ?? '',
  ]);
  const cachedGraph = gitConfigGraphCache.get(configGraphKey);
  if (cachedGraph) {
    const fastTargets = new Set<string>(baseStatTargets);
    for (const entry of cachedGraph.configFileSigs) {
      fastTargets.add(entry.path);
    }
    for (const excludesPath of cachedGraph.excludesPaths) {
      fastTargets.add(excludesPath);
    }
    const sortedFast = [...fastTargets].sort();
    const fastSigs = await statPathsBounded(sortedFast, true);
    if (
      fastSigs &&
      cachedGraph.configFileSigs.every(
        (entry) => fastSigs.get(entry.path) === entry.sig,
      )
    ) {
      touchLru(gitConfigGraphCache, configGraphKey, cachedGraph);
      return sortedFast.map((t) => `${t}=${fastSigs.get(t)}`).join('\n');
    }
    gitConfigGraphCache.delete(configGraphKey);
  }

  const statTargets = new Set<string>(baseStatTargets);
  const visitedConfigs = new Set<string>();
  const configFileSigs: Array<{ path: string; sig: string }> = [];
  const excludesPaths = new Set<string>();
  const queue: Array<{ filePath: string; depth: number }> = rootConfigs.map(
    (filePath) => ({ filePath, depth: 0 }),
  );
  let includedCount = 0;

  while (queue.length > 0) {
    const current = queue.shift()!;
    const normalized = path.resolve(current.filePath);
    if (visitedConfigs.has(normalized)) continue;
    visitedConfigs.add(normalized);
    statTargets.add(normalized);

    let sigBefore: string;
    try {
      sigBefore = await statSigAsync(normalized, true);
    } catch {
      return null;
    }
    configFileSigs.push({ path: normalized, sig: sigBefore });
    if (sigBefore === 'missing') continue;

    const read = await readBoundedRegularFileAsync(
      normalized,
      MAX_GIT_CONFIG_BYTES,
      true,
    );
    if (read.kind === 'missing') continue;
    if (read.kind !== 'ok') return null;

    const parsedConfig = parseGitConfigIgnoreDirectives(read.content);
    if (!parsedConfig) return null;
    const { excludesFiles, includePaths } = parsedConfig;

    for (const rawExcludes of excludesFiles) {
      const expanded = expandGitPath(rawExcludes, effectiveHome);
      if (expanded.kind === 'bypass') return null;
      if (expanded.relative) {
        const fromRoot = path.resolve(dirs.repoRoot, expanded.resolved);
        const fromCwd = path.resolve(dirs.realCwd, expanded.resolved);
        statTargets.add(fromRoot);
        statTargets.add(fromCwd);
        excludesPaths.add(fromRoot);
        excludesPaths.add(fromCwd);
      } else {
        const abs = path.resolve(expanded.resolved);
        statTargets.add(abs);
        excludesPaths.add(abs);
      }
    }

    for (const rawInclude of includePaths) {
      if (
        current.depth >= MAX_INCLUDE_DEPTH ||
        includedCount >= MAX_INCLUDED_CONFIG_FILES
      ) {
        return null;
      }
      const expanded = expandGitPath(rawInclude, effectiveHome);
      if (expanded.kind === 'bypass') return null;
      const includeTarget = expanded.relative
        ? path.resolve(path.dirname(normalized), expanded.resolved)
        : path.resolve(expanded.resolved);
      includedCount += 1;
      queue.push({ filePath: includeTarget, depth: current.depth + 1 });
    }
  }

  const sortedTargets = [...statTargets].sort();
  const sigs = await statPathsBounded(sortedTargets, true);
  if (!sigs) return null;

  // Store the parsed config graph only when no config file mutated mid-parse.
  if (configFileSigs.every((entry) => sigs.get(entry.path) === entry.sig)) {
    setBoundedLru(
      gitConfigGraphCache,
      configGraphKey,
      { configFileSigs, excludesPaths: [...excludesPaths] },
      MAX_REPO_CACHE_ENTRIES,
    );
  }
  return sortedTargets.map((t) => `${t}=${sigs.get(t)}`).join('\n');
}

async function computeAncestorGitignoreSigs(
  dirs: GitRepoDirs,
  uniquePaths: readonly string[],
): Promise<Map<string, string> | null> {
  if (!isWithinOrEqual(dirs.repoRoot, dirs.realCwd)) {
    return null;
  }

  const cwdAncestors: string[] = [dirs.repoRoot];
  const relCwd = path.relative(dirs.repoRoot, dirs.realCwd);
  if (relCwd) {
    let cursor = dirs.repoRoot;
    for (const segment of relCwd.split(path.sep)) {
      if (!segment) continue;
      cursor = path.join(cursor, segment);
      cwdAncestors.push(cursor);
    }
  }

  const uniqueDirs = new Set<string>(cwdAncestors);
  const pathExtraDirs = new Map<string, string[]>();

  for (const relPath of uniquePaths) {
    if (!isCacheableRelativePath(relPath)) {
      return null;
    }
    const trimmed = relPath.endsWith('/') ? relPath.slice(0, -1) : relPath;
    const segments = trimmed.split('/');
    const extraDirs: string[] = [];
    let cursor = dirs.realCwd;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]!;
      if (!seg) continue;
      cursor = path.join(cursor, seg);
      extraDirs.push(cursor);
      uniqueDirs.add(cursor);
      if (uniqueDirs.size > MAX_ANCESTOR_GITIGNORE_STATS) {
        return null;
      }
    }
    pathExtraDirs.set(relPath, extraDirs);
  }

  const gitignoreTargets = [...uniqueDirs].map((dir) =>
    path.join(dir, '.gitignore'),
  );
  const sigs = await statPathsBounded(gitignoreTargets, false);
  if (!sigs) return null;

  const cwdSigPrefix = cwdAncestors
    .map((dir) => sigs.get(path.join(dir, '.gitignore'))!)
    .join('|');
  const perPathSig = new Map<string, string>();
  for (const relPath of uniquePaths) {
    const extra = pathExtraDirs.get(relPath)!;
    if (extra.length === 0) {
      perPathSig.set(relPath, cwdSigPrefix);
    } else {
      const extraSigs = extra
        .map((dir) => sigs.get(path.join(dir, '.gitignore'))!)
        .join('|');
      perPathSig.set(relPath, `${cwdSigPrefix}|${extraSigs}`);
    }
  }
  return perPathSig;
}

type GitIgnoreQueryFn = (
  paths: readonly string[],
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

async function collectGitIgnoredPathsWithStatus(
  paths: readonly string[],
  query: GitIgnoreQueryFn,
  signal: AbortSignal,
  batchSize = 256,
): Promise<{ ignored: string[]; complete: boolean }> {
  let remaining = 32;
  let complete = true;
  const ignored = new Set<string>();
  const probe = async (batch: readonly string[]): Promise<void> => {
    if (!batch.length) return;
    if (signal.aborted || remaining-- <= 0) {
      complete = false;
      return;
    }
    let result: Awaited<ReturnType<GitIgnoreQueryFn>>;
    try {
      result = await query(batch);
    } catch (error) {
      if (signal.aborted) {
        complete = false;
        return;
      }
      throw error;
    }
    if (signal.aborted) {
      complete = false;
      return;
    }
    for (const entry of result.stdout.split('\0').filter(Boolean)) {
      ignored.add(entry.replace(/^\.\//, ''));
    }
    if (result.exitCode === 0 || result.exitCode === 1) return;
    if (result.stderr.includes('not a git repository')) {
      complete = false;
      return;
    }
    if (
      result.stderr.includes('beyond a symbolic link') ||
      result.stderr.includes('is in submodule')
    ) {
      if (batch.length === 1) return;
      const unknown = batch.filter((entry) => !ignored.has(entry));
      const middle = Math.ceil(unknown.length / 2);
      await probe(unknown.slice(0, middle));
      await probe(unknown.slice(middle));
      return;
    }
    throw new Error('Git ignore status is unavailable');
  };
  for (let index = 0; index < paths.length; index += batchSize) {
    if (signal.aborted) {
      complete = false;
      break;
    }
    await probe(paths.slice(index, index + batchSize));
  }
  return { ignored: [...ignored], complete };
}

function createLocalGitIgnoreQuery(
  cwd: string,
  env: NodeJS.ProcessEnv,
  requestSignal: AbortSignal,
): GitIgnoreQueryFn {
  return (batch) =>
    new Promise((resolve, reject) => {
      const child = execFile(
        'git',
        [...NO_EXEC_CONFIG, 'check-ignore', '-z', '--stdin'],
        {
          cwd,
          env: { ...gitEnv(env), LC_ALL: 'C' },
          signal: requestSignal,
          timeout: 5_000,
          maxBuffer: 2 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          if (error && (error.killed || typeof error.code !== 'number'))
            reject(new Error('Git ignore status is unavailable'));
          else
            resolve({
              exitCode: (error?.code as number) ?? 0,
              stdout,
              stderr,
            });
        },
      );
      child.stdin?.on('error', () => {});
      child.stdin?.end(batch.map((entry) => `./${entry}\0`).join(''));
    });
}

async function runCoalescedGitIgnoreProbe(
  probeKey: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  sortedMisses: readonly string[],
  requestSignal: AbortSignal,
): Promise<{ ignored: string[]; complete: boolean }> {
  if (requestSignal.aborted) {
    return { ignored: [], complete: false };
  }
  let entry = inFlightGitIgnoreProbes.get(probeKey);
  if (!entry) {
    const controller = new AbortController();
    const sharedSignal = AbortSignal.any([
      AbortSignal.timeout(5_000),
      controller.signal,
    ]);
    const sharedQuery = createLocalGitIgnoreQuery(cwd, env, sharedSignal);
    const created: InFlightIgnoreProbe = {
      controller,
      waiters: 0,
      promise: collectGitIgnoredPathsWithStatus(
        sortedMisses,
        sharedQuery,
        sharedSignal,
      ).finally(() => {
        if (inFlightGitIgnoreProbes.get(probeKey) === created) {
          inFlightGitIgnoreProbes.delete(probeKey);
        }
      }),
    };
    // Prevent unhandled rejections if all callers abort before settlement.
    void created.promise.catch(() => {});
    inFlightGitIgnoreProbes.set(probeKey, created);
    entry = created;
  }

  entry.waiters += 1;
  return await new Promise<{ ignored: string[]; complete: boolean }>(
    (resolve, reject) => {
      let done = false;
      const release = (aborted: boolean) => {
        if (done) return;
        done = true;
        requestSignal.removeEventListener('abort', onAbort);
        entry.waiters -= 1;
        if (aborted && entry.waiters === 0) {
          if (inFlightGitIgnoreProbes.get(probeKey) === entry) {
            inFlightGitIgnoreProbes.delete(probeKey);
          }
          entry.controller.abort();
        }
      };
      const onAbort = () => {
        release(true);
        resolve({ ignored: [], complete: false });
      };
      if (requestSignal.aborted) {
        onAbort();
        return;
      }
      requestSignal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        (result) => {
          release(false);
          resolve(result);
        },
        (error) => {
          release(false);
          reject(error);
        },
      );
    },
  );
}

export async function getGitIgnoredPaths(
  cwd: string,
  paths: readonly string[],
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string[]> {
  const requestSignal = AbortSignal.any([
    AbortSignal.timeout(5_000),
    ...(signal ? [signal] : []),
  ]);
  if (paths.length === 0 || requestSignal.aborted) {
    return [];
  }

  const uniquePaths: string[] = [];
  const seen = new Set<string>();
  for (const entry of paths) {
    if (!seen.has(entry)) {
      seen.add(entry);
      uniquePaths.push(entry);
    }
  }

  const dirs = await resolveGitDirsAsync(cwd);
  if (requestSignal.aborted) return [];
  if (!dirs) {
    const query = createLocalGitIgnoreQuery(cwd, env, requestSignal);
    return collectGitIgnoredPaths(uniquePaths, query, requestSignal);
  }

  const { envKey, effectiveHome } = resolveEnvInfo(env);
  const [repoFingerprint, perPathSig] = await Promise.all([
    computeRepoFingerprint(dirs, effectiveHome),
    computeAncestorGitignoreSigs(dirs, uniquePaths),
  ]);
  if (requestSignal.aborted) return [];
  if (!repoFingerprint || !perPathSig) {
    // No fingerprint means the config parser bailed out (oversize config,
    // include count/depth limits), so the rule sources it never reached —
    // external core.excludesFile, included configs — cannot be keyed. Probe
    // per call instead of coalescing: a concurrent caller must never inherit a
    // verdict read before such a file changed.
    const query = createLocalGitIgnoreQuery(cwd, env, requestSignal);
    return collectGitIgnoredPaths(uniquePaths, query, requestSignal);
  }

  const bucketKey = JSON.stringify([
    dirs.realCwd,
    dirs.gitDir,
    dirs.commonDir,
    envKey,
  ]);
  const now = Date.now();
  const existing = gitIgnoredCache.get(bucketKey);
  const validBucket =
    existing &&
    existing.repoFingerprint === repoFingerprint &&
    now < existing.expiresAt
      ? existing
      : undefined;

  const verdicts = new Map<string, boolean>();
  const misses: string[] = [];

  if (validBucket) {
    touchLru(gitIgnoredCache, bucketKey, validBucket);
    for (const p of uniquePaths) {
      const cached = validBucket.paths.get(p);
      if (cached && cached.dirGitignoreSig === perPathSig.get(p)) {
        touchLru(validBucket.paths, p, cached);
        verdicts.set(p, cached.ignored);
      } else {
        misses.push(p);
      }
    }
  } else {
    misses.push(...uniquePaths);
  }

  if (misses.length === 0) {
    return uniquePaths.filter((p) => verdicts.get(p) === true);
  }

  const sortedMisses = [...misses].sort();
  const probeKey = `${bucketKey}\0${repoFingerprint}\0${sortedMisses
    .map((p) => `${p}\0${perPathSig.get(p)!}`)
    .join('\0')}`;
  const { ignored: missIgnored, complete } = await runCoalescedGitIgnoreProbe(
    probeKey,
    cwd,
    env,
    sortedMisses,
    requestSignal,
  );
  const missIgnoredSet = new Set(missIgnored);
  for (const p of misses) {
    verdicts.set(p, missIgnoredSet.has(p));
  }

  if (complete && !requestSignal.aborted) {
    const writeNow = Date.now();
    const current = gitIgnoredCache.get(bucketKey);
    let targetBucket: RepoIgnoreCacheBucket;
    if (
      current &&
      current.repoFingerprint === repoFingerprint &&
      writeNow < current.expiresAt
    ) {
      targetBucket = current;
      touchLru(gitIgnoredCache, bucketKey, targetBucket);
    } else if (
      !current ||
      current === existing ||
      writeNow >= current.expiresAt
    ) {
      targetBucket = {
        repoFingerprint,
        expiresAt: writeNow + GIT_IGNORED_CACHE_TTL_MS,
        paths: new Map(),
      };
      setBoundedLru(
        gitIgnoredCache,
        bucketKey,
        targetBucket,
        MAX_REPO_CACHE_ENTRIES,
      );
    } else {
      return uniquePaths.filter((p) => verdicts.get(p) === true);
    }

    for (const p of misses) {
      setBoundedLru(
        targetBucket.paths,
        p,
        { ignored: missIgnoredSet.has(p), dirGitignoreSig: perPathSig.get(p)! },
        MAX_CACHED_PATHS_PER_REPO,
      );
    }
  }

  return uniquePaths.filter((p) => verdicts.get(p) === true);
}

export async function collectGitIgnoredPaths(
  paths: readonly string[],
  query: GitIgnoreQueryFn,
  signal: AbortSignal,
  batchSize = 256,
): Promise<string[]> {
  const { ignored } = await collectGitIgnoredPathsWithStatus(
    paths,
    query,
    signal,
    batchSize,
  );
  return ignored;
}
