/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  type Dirent,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { RequestError, type PromptResponse } from '@agentclientprotocol/sdk';
import type {
  Content,
  FunctionCall,
  FunctionDeclaration,
  GenerateContentResponse,
  GenerateContentResponseUsageMetadata,
  Part,
} from '@google/genai';
import { Minimatch } from 'minimatch';
import { z } from 'zod';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  FinishReason,
  type ProviderCompletion,
} from '@qwen-code/qwen-code-core/core/genai-compat.js';
import { markApiHistoryPrompt } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import { gitEnv } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import type { RestrictedTurnCapture } from './tool-ceiling.js';

export const RESTRICTED_READONLY_TOOL_NAMES = [
  'read_file',
  'list_directory',
  'glob',
  'grep_search',
] as const;

export type RestrictedReadOnlyToolName =
  (typeof RESTRICTED_READONLY_TOOL_NAMES)[number];

const ALLOWED_TOOL_NAME_SET = new Set<string>(RESTRICTED_READONLY_TOOL_NAMES);

export const RESTRICTED_READONLY_LIMITS = Object.freeze({
  maxIterations: 6,
  maxToolCallsPerStep: 8,
  maxFileBytes: 64 * 1024,
  maxTotalToolResultBytes: 256 * 1024,
  maxDirEntries: 200,
  maxDirScanEntries: 1000,
  maxWalkEntries: 5000,
  maxWalkDepth: 16,
  maxGlobMatches: 200,
  maxGrepMatches: 100,
  maxGrepLineChars: 500,
  maxPatternLength: 256,
});

const ALLOWED_ENV_BASENAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
]);

const SKIP_WALK_DIRS = new Set([
  '.git',
  'node_modules',
  'vendor',
  'dist',
  'build',
  '.next',
  '.turbo',
  '.cache',
  'coverage',
  'target',
  '.venv',
  'venv',
  '__pycache__',
]);

const CONTROL_CHAR_PATTERN = /[\p{Cc}]/u;
const PATTERN_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

const readFileArgsSchema = z
  .strictObject({
    path: z.string().min(1).optional(),
    file_path: z.string().min(1).optional(),
    offset: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).optional(),
  })
  .refine(
    (value) =>
      (value.path !== undefined || value.file_path !== undefined) &&
      (value.path === undefined ||
        value.file_path === undefined ||
        value.path === value.file_path),
    { message: 'read_file requires a valid path' },
  );

const listDirectoryArgsSchema = z.strictObject({
  path: z.string().min(1).optional(),
});

const globArgsSchema = z.strictObject({
  pattern: z.string().min(1).max(RESTRICTED_READONLY_LIMITS.maxPatternLength),
  path: z.string().min(1).optional(),
});

const grepSearchArgsSchema = z.strictObject({
  pattern: z.string().min(1).max(RESTRICTED_READONLY_LIMITS.maxPatternLength),
  path: z.string().min(1).optional(),
  glob: z
    .string()
    .min(1)
    .max(RESTRICTED_READONLY_LIMITS.maxPatternLength)
    .optional(),
});

export const RESTRICTED_READONLY_TOOL_DECLARATIONS: readonly FunctionDeclaration[] =
  Object.freeze([
    {
      name: 'read_file',
      description:
        'Read a UTF-8 text file inside the authorized workspace. Supports optional 0-based line offset and line limit.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description:
              'Workspace-relative (or workspace-contained absolute) path to the file.',
          },
          offset: {
            type: 'integer',
            minimum: 0,
            description: 'Optional 0-based starting line number.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            description: 'Optional maximum number of lines to return.',
          },
        },
        required: ['path'],
      },
    },
    {
      name: 'list_directory',
      description:
        'List files and subdirectories directly inside an authorized workspace directory.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description:
              'Optional workspace-relative directory path (defaults to workspace root).',
          },
        },
      },
    },
    {
      name: 'glob',
      description:
        'Find workspace files matching a glob pattern (for example "**/*.ts" or "src/*.json").',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          pattern: {
            type: 'string',
            description: 'Glob pattern relative to the search directory.',
          },
          path: {
            type: 'string',
            description:
              'Optional workspace-relative directory to search within (defaults to workspace root).',
          },
        },
        required: ['pattern'],
      },
    },
    {
      name: 'grep_search',
      description:
        'Search UTF-8 text files inside the authorized workspace using a regular expression.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          pattern: {
            type: 'string',
            description: 'Regular expression pattern to match line-by-line.',
          },
          path: {
            type: 'string',
            description:
              'Optional workspace-relative file or directory path (defaults to workspace root).',
          },
          glob: {
            type: 'string',
            description:
              'Optional glob pattern to filter searched files (for example "*.ts" or "src/**/*.ts").',
          },
        },
        required: ['pattern'],
      },
    },
  ]);

function policyError(message: string): RequestError {
  return new RequestError(-32000, message);
}

function toPosix(relPath: string): string {
  return sep === '/' ? relPath : relPath.split(sep).join('/');
}

function isPathWithinRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return (
    rel === '' ||
    (rel !== '..' &&
      !rel.startsWith(`..${sep}`) &&
      !rel.startsWith('../') &&
      !isAbsolute(rel))
  );
}

export function isSensitiveWorkspacePath(relativePath: string): boolean {
  if (!relativePath) return false;
  const segments = relativePath
    .split(/[/\\]+/)
    .filter((segment) => segment.length > 0 && segment !== '.');
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (lower === '.git' || lower === '.git-credentials') {
      return true;
    }
    if (
      lower === '.env' ||
      lower === '.envrc' ||
      (lower.startsWith('.env.') && !ALLOWED_ENV_BASENAMES.has(lower))
    ) {
      return true;
    }
  }
  return false;
}

function resolveCanonicalWorkspaceRoot(rawDir: string): {
  rawRoot: string;
  canonicalRoot: string;
} {
  if (
    typeof rawDir !== 'string' ||
    !rawDir ||
    !isAbsolute(rawDir) ||
    CONTROL_CHAR_PATTERN.test(rawDir)
  ) {
    throw policyError('Invalid workspace root for read-only ceiling');
  }
  const rawRoot = resolve(rawDir);
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(rawRoot);
    if (!lstatSync(canonicalRoot).isDirectory()) {
      throw policyError('Workspace root is not a directory');
    }
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw policyError('Workspace root is unavailable');
  }
  return { rawRoot, canonicalRoot };
}

type ResolvedWorkspaceTarget =
  | {
      kind: 'file' | 'directory';
      realPath: string;
      relPath: string;
    }
  | {
      kind: 'missing';
      relPath: string;
    };

function resolveRestrictedWorkspacePath(
  roots: { rawRoot: string; canonicalRoot: string },
  rawPath: string,
  expectedKind: 'file' | 'directory' | 'file-or-directory',
): ResolvedWorkspaceTarget {
  if (
    typeof rawPath !== 'string' ||
    rawPath.length === 0 ||
    CONTROL_CHAR_PATTERN.test(rawPath)
  ) {
    throw policyError('Invalid path argument');
  }
  const { rawRoot, canonicalRoot } = roots;
  let lexical: string;
  if (isAbsolute(rawPath)) {
    const candidate = resolve(rawPath);
    if (isPathWithinRoot(canonicalRoot, candidate)) {
      lexical = candidate;
    } else if (
      rawRoot !== canonicalRoot &&
      isPathWithinRoot(rawRoot, candidate)
    ) {
      lexical = join(canonicalRoot, relative(rawRoot, candidate));
    } else {
      throw policyError('Path escapes authorized workspace');
    }
  } else {
    lexical = resolve(canonicalRoot, rawPath);
    if (!isPathWithinRoot(canonicalRoot, lexical)) {
      throw policyError('Path escapes authorized workspace');
    }
  }

  const lexicalRel = toPosix(relative(canonicalRoot, lexical));
  if (isSensitiveWorkspacePath(lexicalRel)) {
    throw policyError('Access to sensitive workspace path is denied');
  }

  // Walk every segment so an escaping intermediate symlink or broken symlink
  // fails closed even when the leaf does not exist.
  const segments = lexicalRel ? lexicalRel.split('/') : [];
  let cursor = canonicalRoot;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]!);
    let stat;
    try {
      stat = lstatSync(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { kind: 'missing', relPath: lexicalRel };
      }
      throw policyError('Unable to inspect workspace path');
    }
    if (stat.isSymbolicLink()) {
      let realSegment: string;
      try {
        realSegment = realpathSync(cursor);
      } catch {
        throw policyError('Unresolvable symbolic link is denied');
      }
      if (!isPathWithinRoot(canonicalRoot, realSegment)) {
        throw policyError('Symbolic link escapes authorized workspace');
      }
      const realRel = toPosix(relative(canonicalRoot, realSegment));
      if (isSensitiveWorkspacePath(realRel)) {
        throw policyError('Symbolic link targets sensitive workspace path');
      }
      cursor = realSegment;
    } else if (!stat.isFile() && !stat.isDirectory()) {
      throw policyError('Non-regular filesystem entry is denied');
    }
  }

  let finalReal: string;
  let finalStat;
  try {
    finalReal = realpathSync(cursor);
    finalStat = lstatSync(finalReal);
  } catch {
    throw policyError('Unable to resolve workspace path');
  }
  if (!isPathWithinRoot(canonicalRoot, finalReal)) {
    throw policyError('Resolved path escapes authorized workspace');
  }
  const finalRel = toPosix(relative(canonicalRoot, finalReal));
  if (isSensitiveWorkspacePath(finalRel)) {
    throw policyError('Access to sensitive workspace path is denied');
  }

  if (finalStat.isFile()) {
    if (expectedKind === 'directory') {
      throw policyError('Expected a directory path');
    }
    return { kind: 'file', realPath: finalReal, relPath: finalRel };
  }
  if (finalStat.isDirectory()) {
    if (expectedKind === 'file') {
      throw policyError('Expected a regular file path');
    }
    return { kind: 'directory', realPath: finalReal, relPath: finalRel };
  }
  throw policyError('Non-regular filesystem entry is denied');
}

function validateRelativeGlobPattern(pattern: string): void {
  if (
    !pattern ||
    pattern.length > RESTRICTED_READONLY_LIMITS.maxPatternLength ||
    CONTROL_CHAR_PATTERN.test(pattern) ||
    pattern.startsWith('/') ||
    pattern.startsWith('\\') ||
    PATTERN_TRAVERSAL_RE.test(pattern)
  ) {
    throw policyError('Invalid or out-of-workspace glob pattern');
  }
}

type BoundedFileRead =
  | { kind: 'text'; text: string }
  | { kind: 'binary' }
  | { kind: 'too_large' };

function readBoundedRegularFile(
  realPath: string,
  maxBytes: number,
): BoundedFileRead {
  const flags =
    constants.O_RDONLY |
    (constants.O_NONBLOCK ?? 0) |
    (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(realPath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') {
      throw policyError('Symbolic link race rejected');
    }
    throw policyError('Unable to open workspace file');
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw policyError('Non-regular filesystem entry is denied');
    }
    if (stat.size > maxBytes) {
      return { kind: 'too_large' };
    }
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let totalRead = 0;
    while (totalRead < buffer.length) {
      const n = readSync(
        fd,
        buffer,
        totalRead,
        buffer.length - totalRead,
        null,
      );
      if (n <= 0) break;
      totalRead += n;
    }
    if (totalRead > maxBytes) {
      return { kind: 'too_large' };
    }
    const slice = buffer.subarray(0, totalRead);
    if (slice.includes(0)) {
      return { kind: 'binary' };
    }
    return { kind: 'text', text: slice.toString('utf8') };
  } finally {
    closeSync(fd);
  }
}

function splitLines(content: string): string[] {
  if (content.length === 0) return [];
  const raw = content.split(/\r?\n/);
  if (raw.length > 0 && raw[raw.length - 1] === '') {
    raw.pop();
  }
  return raw;
}

interface WalkOutcome {
  files: Array<{
    realPath: string;
    relFromSearch: string;
    relFromRoot: string;
  }>;
  truncated: boolean;
  skippedLargeDirs: number;
}

function readDirectoryEntriesBounded(
  dirPath: string,
  limit: number,
  onEntryRead?: () => void,
): { entries: Dirent[]; hasMore: boolean } {
  const dir = opendirSync(dirPath);
  try {
    const entries: Dirent[] = [];
    while (entries.length < limit) {
      const entry = dir.readSync();
      if (entry === null) return { entries, hasMore: false };
      entries.push(entry);
      onEntryRead?.();
    }
    const hasMore = dir.readSync() !== null;
    if (hasMore) onEntryRead?.();
    return { entries, hasMore };
  } finally {
    dir.closeSync();
  }
}

function isSkippedWalkDirectory(
  canonicalRoot: string,
  dirPath: string,
): boolean {
  const relPath = toPosix(relative(canonicalRoot, dirPath));
  if (!relPath || relPath === '.') return false;
  return relPath.split('/').some((segment) => SKIP_WALK_DIRS.has(segment));
}

function walkWorkspaceFiles(
  canonicalRoot: string,
  searchRealDir: string,
  signal?: AbortSignal,
): WalkOutcome {
  if (isSkippedWalkDirectory(canonicalRoot, searchRealDir)) {
    return { files: [], truncated: false, skippedLargeDirs: 0 };
  }
  const files: WalkOutcome['files'] = [];
  let truncated = false;
  let skippedLargeDirs = 0;
  let visitedEntries = 0;

  const stack: Array<{ dir: string; depth: number }> = [
    { dir: searchRealDir, depth: 0 },
  ];

  while (stack.length > 0) {
    if (signal?.aborted) break;
    const current = stack.pop()!;
    const remainingBudget =
      RESTRICTED_READONLY_LIMITS.maxWalkEntries - visitedEntries;
    if (remainingBudget <= 0) {
      truncated = true;
      return { files, truncated, skippedLargeDirs };
    }
    const limit = Math.min(
      RESTRICTED_READONLY_LIMITS.maxDirScanEntries,
      remainingBudget - 1,
    );
    let read: { entries: Dirent[]; hasMore: boolean };
    try {
      read = readDirectoryEntriesBounded(current.dir, limit, () => {
        visitedEntries++;
      });
    } catch {
      truncated = true;
      continue;
    }
    if (read.hasMore) {
      truncated = true;
      if (limit < RESTRICTED_READONLY_LIMITS.maxDirScanEntries) {
        return { files, truncated, skippedLargeDirs };
      }
      skippedLargeDirs++;
      continue;
    }
    read.entries.sort((a, b) => a.name.localeCompare(b.name));
    const subdirs: Array<{ dir: string; depth: number }> = [];
    for (const entry of read.entries) {
      if (signal?.aborted) break;
      if (entry.isSymbolicLink()) {
        // Never follow symlinks during recursive walks.
        continue;
      }
      const entryPath = join(current.dir, entry.name);
      const relFromRoot = toPosix(relative(canonicalRoot, entryPath));
      if (isSensitiveWorkspacePath(relFromRoot)) {
        continue;
      }
      if (entry.isDirectory()) {
        if (SKIP_WALK_DIRS.has(entry.name)) {
          continue;
        }
        if (current.depth + 1 > RESTRICTED_READONLY_LIMITS.maxWalkDepth) {
          truncated = true;
          continue;
        }
        subdirs.push({ dir: entryPath, depth: current.depth + 1 });
      } else if (entry.isFile()) {
        const relFromSearch = toPosix(relative(searchRealDir, entryPath));
        files.push({ realPath: entryPath, relFromSearch, relFromRoot });
      }
    }
    for (let i = subdirs.length - 1; i >= 0; i--) {
      stack.push(subdirs[i]!);
    }
  }
  return { files, truncated, skippedLargeDirs };
}

function runReadFile(
  roots: { rawRoot: string; canonicalRoot: string },
  rawArgs: unknown,
): Record<string, unknown> {
  const parsed = readFileArgsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    throw policyError('Invalid arguments for read_file');
  }
  const requestedPath = (parsed.data.path ?? parsed.data.file_path)!;
  const resolved = resolveRestrictedWorkspacePath(roots, requestedPath, 'file');
  if (resolved.kind === 'missing') {
    return { error: 'File not found', path: resolved.relPath };
  }
  const read = readBoundedRegularFile(
    resolved.realPath,
    RESTRICTED_READONLY_LIMITS.maxFileBytes,
  );
  if (read.kind === 'too_large') {
    throw policyError(
      `File exceeds read-only size limit (${RESTRICTED_READONLY_LIMITS.maxFileBytes} bytes)`,
    );
  }
  if (read.kind === 'binary') {
    return {
      path: resolved.relPath,
      skipped: true,
      reason: 'Binary file skipped',
    };
  }
  const lines = splitLines(read.text);
  const start = parsed.data.offset ?? 0;
  const slice =
    parsed.data.limit !== undefined
      ? lines.slice(start, start + parsed.data.limit)
      : lines.slice(start);
  return {
    path: resolved.relPath,
    totalLines: lines.length,
    startLine: slice.length > 0 ? start + 1 : 0,
    endLine: slice.length > 0 ? start + slice.length : 0,
    content: slice.join('\n'),
  };
}

function runListDirectory(
  roots: { rawRoot: string; canonicalRoot: string },
  rawArgs: unknown,
): Record<string, unknown> {
  const parsed = listDirectoryArgsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    throw policyError('Invalid arguments for list_directory');
  }
  const requestedPath = parsed.data.path ?? '.';
  const resolved = resolveRestrictedWorkspacePath(
    roots,
    requestedPath,
    'directory',
  );
  if (resolved.kind === 'missing') {
    return { error: 'Directory not found', path: resolved.relPath };
  }
  let listed: { entries: Dirent[]; hasMore: boolean };
  try {
    listed = readDirectoryEntriesBounded(
      resolved.realPath,
      RESTRICTED_READONLY_LIMITS.maxDirScanEntries,
    );
  } catch {
    throw policyError('Unable to read workspace directory');
  }
  listed.entries.sort((a, b) => a.name.localeCompare(b.name));
  let truncated = listed.hasMore;
  const entries: Array<{ name: string; type: 'file' | 'directory' }> = [];
  for (const entry of listed.entries) {
    const entryPath = join(resolved.realPath, entry.name);
    const relFromRoot = toPosix(relative(roots.canonicalRoot, entryPath));
    if (isSensitiveWorkspacePath(relFromRoot)) {
      continue;
    }
    let type: 'file' | 'directory' | undefined;
    if (entry.isFile()) {
      type = 'file';
    } else if (entry.isDirectory()) {
      type = 'directory';
    } else if (entry.isSymbolicLink()) {
      try {
        const targetReal = realpathSync(entryPath);
        if (!isPathWithinRoot(roots.canonicalRoot, targetReal)) continue;
        const targetRel = toPosix(relative(roots.canonicalRoot, targetReal));
        if (isSensitiveWorkspacePath(targetRel)) continue;
        const targetStat = lstatSync(targetReal);
        if (targetStat.isFile()) type = 'file';
        else if (targetStat.isDirectory()) type = 'directory';
      } catch {
        continue;
      }
    }
    if (!type) continue;
    if (entries.length >= RESTRICTED_READONLY_LIMITS.maxDirEntries) {
      truncated = true;
      break;
    }
    entries.push({ name: entry.name, type });
  }
  return {
    path: resolved.relPath || '.',
    entries,
    truncated,
  };
}

function runGlob(
  roots: { rawRoot: string; canonicalRoot: string },
  rawArgs: unknown,
  signal?: AbortSignal,
): Record<string, unknown> {
  const parsed = globArgsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    throw policyError('Invalid arguments for glob');
  }
  validateRelativeGlobPattern(parsed.data.pattern);
  const resolved = resolveRestrictedWorkspacePath(
    roots,
    parsed.data.path ?? '.',
    'directory',
  );
  if (resolved.kind === 'missing') {
    return {
      path: resolved.relPath,
      pattern: parsed.data.pattern,
      files: [],
      truncated: false,
      error: 'Directory not found',
    };
  }
  const matcher = new Minimatch(parsed.data.pattern, {
    dot: true,
    nocomment: true,
    nonegate: true,
  });
  const walk = walkWorkspaceFiles(
    roots.canonicalRoot,
    resolved.realPath,
    signal,
  );
  const matched: string[] = [];
  let truncated = walk.truncated;
  for (const file of walk.files) {
    if (signal?.aborted) break;
    if (matcher.match(file.relFromSearch)) {
      if (matched.length >= RESTRICTED_READONLY_LIMITS.maxGlobMatches) {
        truncated = true;
        break;
      }
      matched.push(file.relFromRoot);
    }
  }
  return {
    path: resolved.relPath || '.',
    pattern: parsed.data.pattern,
    files: matched,
    truncated,
    skippedLargeDirs: walk.skippedLargeDirs,
  };
}

function runGrepSearch(
  roots: { rawRoot: string; canonicalRoot: string },
  rawArgs: unknown,
  signal?: AbortSignal,
): Record<string, unknown> {
  const parsed = grepSearchArgsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    throw policyError('Invalid arguments for grep_search');
  }
  if (parsed.data.glob !== undefined) {
    validateRelativeGlobPattern(parsed.data.glob);
  }
  const resolved = resolveRestrictedWorkspacePath(
    roots,
    parsed.data.path ?? '.',
    'file-or-directory',
  );
  if (resolved.kind === 'missing') {
    return {
      path: resolved.relPath,
      pattern: parsed.data.pattern,
      matches: [],
      truncated: false,
      error: 'Path not found',
    };
  }
  let regex: RegExp;
  try {
    regex = new RegExp(parsed.data.pattern);
  } catch {
    return {
      path: resolved.relPath || '.',
      pattern: parsed.data.pattern,
      matches: [],
      truncated: false,
      error: 'Invalid regular expression pattern',
    };
  }
  const globFilter = parsed.data.glob;
  const matcher = globFilter
    ? new Minimatch(globFilter, {
        dot: true,
        matchBase: !globFilter.includes('/'),
        nocomment: true,
        nonegate: true,
      })
    : undefined;

  let candidates: Array<{
    realPath: string;
    relFromSearch: string;
    relFromRoot: string;
  }>;
  let truncated = false;
  let skippedLargeDirs = 0;

  if (resolved.kind === 'file') {
    candidates = isSkippedWalkDirectory(
      roots.canonicalRoot,
      dirname(resolved.realPath),
    )
      ? []
      : [
          {
            realPath: resolved.realPath,
            relFromSearch: resolved.relPath,
            relFromRoot: resolved.relPath,
          },
        ];
  } else {
    const walk = walkWorkspaceFiles(
      roots.canonicalRoot,
      resolved.realPath,
      signal,
    );
    candidates = walk.files;
    truncated = walk.truncated;
    skippedLargeDirs = walk.skippedLargeDirs;
  }

  const matches: Array<{ path: string; line: number; text: string }> = [];
  let skippedBinaryFiles = 0;
  let skippedLargeFiles = 0;
  let limitExceeded = false;

  for (const candidate of candidates) {
    if (signal?.aborted) break;
    if (
      matcher &&
      !matcher.match(candidate.relFromSearch) &&
      !matcher.match(candidate.relFromRoot)
    ) {
      continue;
    }
    let read: BoundedFileRead;
    try {
      read = readBoundedRegularFile(
        candidate.realPath,
        RESTRICTED_READONLY_LIMITS.maxFileBytes,
      );
    } catch (error) {
      if (resolved.kind === 'file') {
        return {
          path: resolved.relPath || '.',
          pattern: parsed.data.pattern,
          matches: [],
          truncated: true,
          skippedBinaryFiles: 0,
          skippedLargeFiles: 0,
          skippedLargeDirs: 0,
          error:
            error instanceof Error
              ? error.message
              : 'Unable to read workspace file',
        };
      }
      truncated = true;
      continue;
    }
    if (read.kind === 'too_large') {
      skippedLargeFiles++;
      continue;
    }
    if (read.kind === 'binary') {
      skippedBinaryFiles++;
      continue;
    }
    const lines = splitLines(read.text);
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i]!;
      if (regex.test(lineText)) {
        if (matches.length >= RESTRICTED_READONLY_LIMITS.maxGrepMatches) {
          truncated = true;
          limitExceeded = true;
          break;
        }
        matches.push({
          path: candidate.relFromRoot,
          line: i + 1,
          text:
            lineText.length > RESTRICTED_READONLY_LIMITS.maxGrepLineChars
              ? `${lineText.slice(0, RESTRICTED_READONLY_LIMITS.maxGrepLineChars)}...`
              : lineText,
        });
      }
    }
    if (limitExceeded) {
      break;
    }
  }

  return {
    path: resolved.relPath || '.',
    pattern: parsed.data.pattern,
    matches,
    truncated,
    skippedBinaryFiles,
    skippedLargeFiles,
    skippedLargeDirs,
  };
}

interface GitSnapshotEntry {
  path: string;
  oid: string;
  size: number;
}
interface GitSnapshotTree {
  files: Map<string, GitSnapshotEntry>;
  directories: Map<string, GitSnapshotTree>;
}
interface GitWorkspaceSnapshot {
  cwd: string;
  files: Map<string, GitSnapshotEntry>;
  directories: Set<string>;
  entries: GitSnapshotEntry[];
  tree: GitSnapshotTree;
}
const SNAPSHOT_MAX_BUFFER = 32 * 1024 * 1024;
const VERIFIED_COMMIT_PATTERN =
  /at verified commit ([a-f0-9]{40}(?:[a-f0-9]{24})?)/;
const SNAPSHOT_OID_PATTERN = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

function snapshotGit(cwd: string, args: string[], encoding: 'utf8'): string;
function snapshotGit(cwd: string, args: string[], maxBuffer: number): Buffer;
function snapshotGit(
  cwd: string,
  args: string[],
  option: 'utf8' | number,
): string | Buffer {
  return execFileSync('git', [...NO_EXEC_CONFIG, ...args], {
    cwd,
    env: gitEnv(),
    timeout: 10_000,
    maxBuffer: option === 'utf8' ? SNAPSHOT_MAX_BUFFER : option,
    ...(option === 'utf8' ? { encoding: 'utf8' as const } : {}),
  });
}

function stripGitLine(output: string): string {
  return output.replace(/\r?\n$/, '');
}

function createGitWorkspaceSnapshot(
  roots: { rawRoot: string; canonicalRoot: string },
  text?: string,
): GitWorkspaceSnapshot | undefined {
  const expected = text?.match(VERIFIED_COMMIT_PATTERN)?.[1];
  let top: string;
  let prefix: string;
  let head: string;
  let topReal: string;
  try {
    top = stripGitLine(
      snapshotGit(
        roots.canonicalRoot,
        ['rev-parse', '--show-toplevel'],
        'utf8',
      ),
    );
    prefix = stripGitLine(
      snapshotGit(roots.canonicalRoot, ['rev-parse', '--show-prefix'], 'utf8'),
    );
    head = stripGitLine(
      snapshotGit(
        roots.canonicalRoot,
        ['rev-parse', '--verify', 'HEAD'],
        'utf8',
      ),
    );
    topReal = realpathSync(top);
  } catch {
    if (expected) {
      throw policyError('Unable to read verified workspace snapshot');
    }
    return undefined;
  }
  if (!SNAPSHOT_OID_PATTERN.test(head)) {
    if (expected) {
      throw policyError(
        'Workspace checkout does not match the verified commit',
      );
    }
    return undefined;
  }
  if (
    lstatSync(join(roots.canonicalRoot, '.git'), { throwIfNoEntry: false }) &&
    topReal !== roots.canonicalRoot
  ) {
    if (expected) {
      throw policyError(
        'Workspace checkout does not match the verified commit',
      );
    }
    return undefined;
  }
  if (expected && head !== expected) {
    throw policyError('Workspace checkout does not match the verified commit');
  }
  try {
    const raw = snapshotGit(
      roots.canonicalRoot,
      ['ls-tree', '-l', '-r', '-z', '--full-tree', head],
      'utf8',
    );
    const files = new Map<string, GitSnapshotEntry>();
    const directories = new Set<string>();
    const entries: GitSnapshotEntry[] = [];
    const tree: GitSnapshotTree = {
      files: new Map(),
      directories: new Map(),
    };
    for (const record of raw.split('\0')) {
      if (!record) continue;
      const tab = record.indexOf('\t');
      if (tab < 0) continue;
      const [mode, type, oid, sizeText] = record
        .slice(0, tab)
        .trim()
        .split(/\s+/);
      const size = Number(sizeText);
      if (
        type !== 'blob' ||
        (mode !== '100644' && mode !== '100755') ||
        !oid ||
        !SNAPSHOT_OID_PATTERN.test(oid) ||
        !Number.isSafeInteger(size) ||
        size < 0
      ) {
        continue;
      }
      const fullPath = record.slice(tab + 1);
      if (!fullPath || !fullPath.startsWith(prefix)) continue;
      const path = fullPath.slice(prefix.length);
      if (
        !path ||
        CONTROL_CHAR_PATTERN.test(path) ||
        path.startsWith('/') ||
        path.split('/').includes('..') ||
        isSensitiveWorkspacePath(path)
      ) {
        continue;
      }
      const entry = { path, oid, size };
      files.set(path, entry);
      entries.push(entry);
      let slash = path.lastIndexOf('/');
      while (slash > 0) {
        const dir = path.slice(0, slash);
        if (directories.has(dir)) break;
        directories.add(dir);
        slash = dir.lastIndexOf('/');
      }
      const parts = path.split('/');
      let node = tree;
      for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i]!;
        let child = node.directories.get(part);
        if (!child) {
          child = { files: new Map(), directories: new Map() };
          node.directories.set(part, child);
        }
        node = child;
      }
      node.files.set(parts.at(-1)!, entry);
    }
    entries.sort((a, b) => a.path.localeCompare(b.path));
    return {
      cwd: roots.canonicalRoot,
      files,
      directories,
      entries,
      tree,
    };
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw policyError('Unable to read verified workspace snapshot');
  }
}

function snapshotRelativePath(
  roots: { rawRoot: string; canonicalRoot: string },
  rawPath: string,
): string {
  if (
    typeof rawPath !== 'string' ||
    rawPath.length === 0 ||
    CONTROL_CHAR_PATTERN.test(rawPath)
  ) {
    throw policyError('Invalid path argument');
  }
  const { rawRoot, canonicalRoot } = roots;
  let lexical: string;
  if (isAbsolute(rawPath)) {
    const candidate = resolve(rawPath);
    if (isPathWithinRoot(canonicalRoot, candidate)) {
      lexical = candidate;
    } else if (
      rawRoot !== canonicalRoot &&
      isPathWithinRoot(rawRoot, candidate)
    ) {
      lexical = join(canonicalRoot, relative(rawRoot, candidate));
    } else {
      throw policyError('Path escapes authorized workspace');
    }
  } else {
    lexical = resolve(canonicalRoot, rawPath);
    if (!isPathWithinRoot(canonicalRoot, lexical)) {
      throw policyError('Path escapes authorized workspace');
    }
  }
  const rel = toPosix(relative(canonicalRoot, lexical));
  if (isSensitiveWorkspacePath(rel)) {
    throw policyError('Access to sensitive workspace path is denied');
  }
  return rel === '.' ? '' : rel;
}

function snapshotHasDirectory(
  snapshot: GitWorkspaceSnapshot,
  path: string,
): boolean {
  return path === '' || snapshot.directories.has(path);
}

function readGitSnapshotBlob(
  snapshot: GitWorkspaceSnapshot,
  entry: GitSnapshotEntry,
): BoundedFileRead {
  if (entry.size > RESTRICTED_READONLY_LIMITS.maxFileBytes) {
    return { kind: 'too_large' };
  }
  try {
    const data = snapshotGit(
      snapshot.cwd,
      ['cat-file', 'blob', entry.oid],
      RESTRICTED_READONLY_LIMITS.maxFileBytes + 1,
    );
    if (data.length > RESTRICTED_READONLY_LIMITS.maxFileBytes) {
      return { kind: 'too_large' };
    }
    if (data.includes(0)) return { kind: 'binary' };
    return { kind: 'text', text: data.toString('utf8') };
  } catch (error) {
    if (error instanceof RequestError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    const message = error instanceof Error ? error.message : '';
    if (
      code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ||
      code === 'ENOBUFS' ||
      message.includes('maxBuffer')
    ) {
      return { kind: 'too_large' };
    }
    throw policyError('Unable to read workspace file');
  }
}

function readGitSnapshotBlobs(
  snapshot: GitWorkspaceSnapshot,
  entries: GitSnapshotEntry[],
): BoundedFileRead[] {
  const input = `${entries.map((entry) => entry.oid).join('\n')}\n`;
  const total = entries.reduce((sum, entry) => sum + entry.size, 0);
  let output: Buffer;
  try {
    output = execFileSync('git', [...NO_EXEC_CONFIG, 'cat-file', '--batch'], {
      cwd: snapshot.cwd,
      env: gitEnv(),
      input,
      timeout: 10_000,
      maxBuffer: total + entries.length * 80 + 64,
    });
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw policyError('Unable to read workspace file');
  }
  const reads: BoundedFileRead[] = [];
  let offset = 0;
  for (const entry of entries) {
    const newline = output.indexOf(10, offset);
    if (newline < 0) throw policyError('Unable to read workspace file');
    const header = output.subarray(offset, newline).toString('utf8').split(' ');
    const size = Number(header[2]);
    if (
      header[0] !== entry.oid ||
      header[1] !== 'blob' ||
      !Number.isSafeInteger(size) ||
      size < 0
    ) {
      throw policyError('Unable to read workspace file');
    }
    const start = newline + 1;
    const end = start + size;
    if (end + 1 > output.length) {
      throw policyError('Unable to read workspace file');
    }
    const data = output.subarray(start, end);
    reads.push(
      data.length > RESTRICTED_READONLY_LIMITS.maxFileBytes
        ? { kind: 'too_large' }
        : data.includes(0)
          ? { kind: 'binary' }
          : { kind: 'text', text: data.toString('utf8') },
    );
    offset = end + 1;
  }
  return reads;
}

function snapshotTreeAt(
  root: GitSnapshotTree,
  rel: string,
): GitSnapshotTree | undefined {
  let node = root;
  if (!rel) return node;
  for (const segment of rel.split('/')) {
    const child = node.directories.get(segment);
    if (!child) return undefined;
    node = child;
  }
  return node;
}

function walkGitSnapshot(
  snapshot: GitWorkspaceSnapshot,
  searchRel: string,
  signal?: AbortSignal,
): {
  files: Array<{
    entry: GitSnapshotEntry;
    relFromSearch: string;
    relFromRoot: string;
  }>;
  truncated: boolean;
  skippedLargeDirs: number;
} {
  if (searchRel && snapshotSkipsDirectory(searchRel)) {
    return { files: [], truncated: false, skippedLargeDirs: 0 };
  }
  const searchNode = snapshotTreeAt(snapshot.tree, searchRel);
  if (!searchNode) return { files: [], truncated: false, skippedLargeDirs: 0 };
  const files: Array<{
    entry: GitSnapshotEntry;
    relFromSearch: string;
    relFromRoot: string;
  }> = [];
  let truncated = false;
  let skippedLargeDirs = 0;
  let visitedEntries = 0;
  const stack: Array<{
    rel: string;
    node: GitSnapshotTree;
    depth: number;
  }> = [{ rel: searchRel, node: searchNode, depth: 0 }];
  while (stack.length > 0) {
    if (signal?.aborted) break;
    const current = stack.pop()!;
    const remainingBudget =
      RESTRICTED_READONLY_LIMITS.maxWalkEntries - visitedEntries;
    if (remainingBudget <= 0) {
      truncated = true;
      return { files, truncated, skippedLargeDirs };
    }
    const limit = Math.min(
      RESTRICTED_READONLY_LIMITS.maxDirScanEntries,
      remainingBudget - 1,
    );
    const names = [
      ...current.node.files.keys(),
      ...current.node.directories.keys(),
    ].sort((a, b) => a.localeCompare(b));
    if (names.length > limit) {
      visitedEntries += limit + 1;
      truncated = true;
      if (limit < RESTRICTED_READONLY_LIMITS.maxDirScanEntries) {
        return { files, truncated, skippedLargeDirs };
      }
      skippedLargeDirs++;
      continue;
    }
    visitedEntries += names.length;
    const subdirs: Array<{
      rel: string;
      node: GitSnapshotTree;
      depth: number;
    }> = [];
    for (const name of names) {
      if (signal?.aborted) break;
      const relFromRoot = current.rel ? `${current.rel}/${name}` : name;
      const file = current.node.files.get(name);
      if (file) {
        files.push({
          entry: file,
          relFromSearch: searchRel
            ? relFromRoot.slice(searchRel.length + 1)
            : relFromRoot,
          relFromRoot,
        });
        continue;
      }
      const dir = current.node.directories.get(name);
      if (!dir) continue;
      if (SKIP_WALK_DIRS.has(name)) continue;
      if (current.depth + 1 > RESTRICTED_READONLY_LIMITS.maxWalkDepth) {
        truncated = true;
        continue;
      }
      subdirs.push({
        rel: relFromRoot,
        node: dir,
        depth: current.depth + 1,
      });
    }
    for (let i = subdirs.length - 1; i >= 0; i--) {
      stack.push(subdirs[i]!);
    }
  }
  return { files, truncated, skippedLargeDirs };
}

function runReadFileSnapshot(
  roots: { rawRoot: string; canonicalRoot: string },
  snapshot: GitWorkspaceSnapshot,
  rawArgs: unknown,
): Record<string, unknown> {
  const parsed = readFileArgsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    throw policyError('Invalid arguments for read_file');
  }
  const requestedPath = (parsed.data.path ?? parsed.data.file_path)!;
  const rel = snapshotRelativePath(roots, requestedPath);
  const entry = snapshot.files.get(rel);
  if (!entry) {
    if (snapshotHasDirectory(snapshot, rel)) {
      throw policyError('Expected a regular file path');
    }
    return { error: 'File not found', path: rel };
  }
  const read = readGitSnapshotBlob(snapshot, entry);
  if (read.kind === 'too_large') {
    throw policyError(
      `File exceeds read-only size limit (${RESTRICTED_READONLY_LIMITS.maxFileBytes} bytes)`,
    );
  }
  if (read.kind === 'binary') {
    return {
      path: rel,
      skipped: true,
      reason: 'Binary file skipped',
    };
  }
  const lines = splitLines(read.text);
  const start = parsed.data.offset ?? 0;
  const slice =
    parsed.data.limit !== undefined
      ? lines.slice(start, start + parsed.data.limit)
      : lines.slice(start);
  return {
    path: rel,
    totalLines: lines.length,
    startLine: slice.length > 0 ? start + 1 : 0,
    endLine: slice.length > 0 ? start + slice.length : 0,
    content: slice.join('\n'),
  };
}

function runListDirectorySnapshot(
  roots: { rawRoot: string; canonicalRoot: string },
  snapshot: GitWorkspaceSnapshot,
  rawArgs: unknown,
): Record<string, unknown> {
  const parsed = listDirectoryArgsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    throw policyError('Invalid arguments for list_directory');
  }
  const rel = snapshotRelativePath(roots, parsed.data.path ?? '.');
  if (!snapshotHasDirectory(snapshot, rel)) {
    if (snapshot.files.has(rel)) {
      throw policyError('Expected a directory path');
    }
    return { error: 'Directory not found', path: rel };
  }
  const prefix = rel ? `${rel}/` : '';
  const children = new Map<string, 'file' | 'directory'>();
  for (const entry of snapshot.entries) {
    if (!entry.path.startsWith(prefix)) continue;
    const rest = entry.path.slice(prefix.length);
    const slash = rest.indexOf('/');
    const name = slash < 0 ? rest : rest.slice(0, slash);
    if (!name) continue;
    const childPath = rel ? `${rel}/${name}` : name;
    if (isSensitiveWorkspacePath(childPath)) continue;
    children.set(name, slash < 0 ? 'file' : 'directory');
  }
  const names = [...children.keys()].sort((a, b) => a.localeCompare(b));
  const truncated = names.length > RESTRICTED_READONLY_LIMITS.maxDirEntries;
  return {
    path: rel || '.',
    entries: names
      .slice(0, RESTRICTED_READONLY_LIMITS.maxDirEntries)
      .map((name) => ({ name, type: children.get(name)! })),
    truncated,
  };
}

function snapshotSkipsDirectory(rel: string): boolean {
  return rel.split('/').some((segment) => SKIP_WALK_DIRS.has(segment));
}

function snapshotSkipsAncestor(rel: string): boolean {
  const slash = rel.lastIndexOf('/');
  return slash > 0 && snapshotSkipsDirectory(rel.slice(0, slash));
}

function runGlobSnapshot(
  roots: { rawRoot: string; canonicalRoot: string },
  snapshot: GitWorkspaceSnapshot,
  rawArgs: unknown,
  signal?: AbortSignal,
): Record<string, unknown> {
  const parsed = globArgsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    throw policyError('Invalid arguments for glob');
  }
  validateRelativeGlobPattern(parsed.data.pattern);
  const rel = snapshotRelativePath(roots, parsed.data.path ?? '.');
  if (!snapshotHasDirectory(snapshot, rel)) {
    if (snapshot.files.has(rel)) {
      throw policyError('Expected a directory path');
    }
    return {
      path: rel,
      pattern: parsed.data.pattern,
      files: [],
      truncated: false,
      error: 'Directory not found',
    };
  }
  const matcher = new Minimatch(parsed.data.pattern, {
    dot: true,
    nocomment: true,
    nonegate: true,
  });
  const walk = walkGitSnapshot(snapshot, rel, signal);
  const matched: string[] = [];
  let truncated = walk.truncated;
  for (const file of walk.files) {
    if (signal?.aborted) break;
    if (!matcher.match(file.relFromSearch)) continue;
    if (matched.length >= RESTRICTED_READONLY_LIMITS.maxGlobMatches) {
      truncated = true;
      break;
    }
    matched.push(file.relFromRoot);
  }
  return {
    path: rel || '.',
    pattern: parsed.data.pattern,
    files: matched,
    truncated,
    skippedLargeDirs: walk.skippedLargeDirs,
  };
}

function runGrepSearchSnapshot(
  roots: { rawRoot: string; canonicalRoot: string },
  snapshot: GitWorkspaceSnapshot,
  rawArgs: unknown,
  signal?: AbortSignal,
): Record<string, unknown> {
  const parsed = grepSearchArgsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    throw policyError('Invalid arguments for grep_search');
  }
  if (parsed.data.glob !== undefined) {
    validateRelativeGlobPattern(parsed.data.glob);
  }
  const rel = snapshotRelativePath(roots, parsed.data.path ?? '.');
  const fileEntry = snapshot.files.get(rel);
  const isFile = !!fileEntry;
  if (!fileEntry && !snapshotHasDirectory(snapshot, rel)) {
    return {
      path: rel,
      pattern: parsed.data.pattern,
      matches: [],
      truncated: false,
      error: 'Path not found',
    };
  }
  let regex: RegExp;
  try {
    regex = new RegExp(parsed.data.pattern);
  } catch {
    return {
      path: rel || '.',
      pattern: parsed.data.pattern,
      matches: [],
      truncated: false,
      error: 'Invalid regular expression pattern',
    };
  }
  const globFilter = parsed.data.glob;
  const matcher = globFilter
    ? new Minimatch(globFilter, {
        dot: true,
        matchBase: !globFilter.includes('/'),
        nocomment: true,
        nonegate: true,
      })
    : undefined;
  const candidates: Array<{
    entry: GitSnapshotEntry;
    relFromSearch: string;
    relFromRoot: string;
  }> = [];
  let truncated = false;
  let skippedLargeDirs = 0;
  if (fileEntry) {
    if (!snapshotSkipsAncestor(rel)) {
      candidates.push({
        entry: fileEntry,
        relFromSearch: rel,
        relFromRoot: rel,
      });
    }
  } else {
    const walk = walkGitSnapshot(snapshot, rel, signal);
    candidates.push(...walk.files);
    truncated = walk.truncated;
    skippedLargeDirs = walk.skippedLargeDirs;
  }
  const matches: Array<{ path: string; line: number; text: string }> = [];
  let skippedBinaryFiles = 0;
  let skippedLargeFiles = 0;
  let limitExceeded = false;
  const readable: typeof candidates = [];
  for (const candidate of candidates) {
    if (signal?.aborted) break;
    if (
      matcher &&
      !matcher.match(candidate.relFromSearch) &&
      !matcher.match(candidate.relFromRoot)
    ) {
      continue;
    }
    if (candidate.entry.size > RESTRICTED_READONLY_LIMITS.maxFileBytes) {
      skippedLargeFiles++;
      continue;
    }
    readable.push(candidate);
  }
  const MAX_BATCH_FILES = 32;
  const MAX_BATCH_BYTES = 256 * 1024;
  for (let offset = 0; offset < readable.length && !limitExceeded; ) {
    if (signal?.aborted) break;
    let end = offset;
    let bytes = 0;
    while (
      end < readable.length &&
      end - offset < MAX_BATCH_FILES &&
      (end === offset || bytes + readable[end]!.entry.size <= MAX_BATCH_BYTES)
    ) {
      bytes += readable[end]!.entry.size;
      end++;
    }
    const chunk = readable.slice(offset, end);
    offset = end;
    let reads: BoundedFileRead[];
    try {
      reads = readGitSnapshotBlobs(
        snapshot,
        chunk.map((candidate) => candidate.entry),
      );
    } catch (error) {
      if (isFile) {
        return {
          path: rel || '.',
          pattern: parsed.data.pattern,
          matches: [],
          truncated: true,
          skippedBinaryFiles: 0,
          skippedLargeFiles: 0,
          skippedLargeDirs: 0,
          error:
            error instanceof Error
              ? error.message
              : 'Unable to read workspace file',
        };
      }
      truncated = true;
      continue;
    }
    for (let index = 0; index < chunk.length; index++) {
      const candidate = chunk[index]!;
      const read = reads[index]!;
      if (read.kind === 'too_large') {
        skippedLargeFiles++;
        continue;
      }
      if (read.kind === 'binary') {
        skippedBinaryFiles++;
        continue;
      }
      const lines = splitLines(read.text);
      for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i]!;
        if (regex.test(lineText)) {
          if (matches.length >= RESTRICTED_READONLY_LIMITS.maxGrepMatches) {
            truncated = true;
            limitExceeded = true;
            break;
          }
          matches.push({
            path: candidate.relFromRoot,
            line: i + 1,
            text:
              lineText.length > RESTRICTED_READONLY_LIMITS.maxGrepLineChars
                ? `${lineText.slice(0, RESTRICTED_READONLY_LIMITS.maxGrepLineChars)}...`
                : lineText,
          });
        }
      }
      if (limitExceeded) break;
    }
  }
  return {
    path: rel || '.',
    pattern: parsed.data.pattern,
    matches,
    truncated,
    skippedBinaryFiles,
    skippedLargeFiles,
    skippedLargeDirs,
  };
}

function restrictedToolOutput(
  roots: { rawRoot: string; canonicalRoot: string },
  snapshot: GitWorkspaceSnapshot | undefined,
  name: RestrictedReadOnlyToolName,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Record<string, unknown> {
  switch (name) {
    case 'read_file':
      return snapshot
        ? runReadFileSnapshot(roots, snapshot, args)
        : runReadFile(roots, args);
    case 'list_directory':
      return snapshot
        ? runListDirectorySnapshot(roots, snapshot, args)
        : runListDirectory(roots, args);
    case 'glob':
      return snapshot
        ? runGlobSnapshot(roots, snapshot, args, signal)
        : runGlob(roots, args, signal);
    case 'grep_search':
      return snapshot
        ? runGrepSearchSnapshot(roots, snapshot, args, signal)
        : runGrepSearch(roots, args, signal);
    default:
      throw policyError(
        `Tool '${name}' is not permitted under read-only-workspace ceiling`,
      );
  }
}

export function executeRestrictedReadOnlyTool(
  workspaceDir: string,
  name: string,
  rawArgs: unknown,
  signal?: AbortSignal,
): string {
  if (!ALLOWED_TOOL_NAME_SET.has(name)) {
    throw policyError(
      `Tool '${name}' is not permitted under read-only-workspace ceiling`,
    );
  }
  if (
    rawArgs !== undefined &&
    (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))
  ) {
    throw policyError(`Invalid argument payload for tool '${name}'`);
  }
  const args = (rawArgs ?? {}) as Record<string, unknown>;
  const roots = resolveCanonicalWorkspaceRoot(workspaceDir);
  const snapshot = createGitWorkspaceSnapshot(roots);
  const output = restrictedToolOutput(
    roots,
    snapshot,
    name as RestrictedReadOnlyToolName,
    args,
    signal,
  );
  return JSON.stringify(output);
}

function mergeUsageMetadata(
  acc: GenerateContentResponseUsageMetadata | undefined,
  next: GenerateContentResponseUsageMetadata | undefined,
): GenerateContentResponseUsageMetadata | undefined {
  if (!next) return acc;
  if (!acc) return { ...next };
  const add = (a?: number, b?: number) =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  return {
    ...acc,
    promptTokenCount: add(acc.promptTokenCount, next.promptTokenCount),
    candidatesTokenCount: add(
      acc.candidatesTokenCount,
      next.candidatesTokenCount,
    ),
    totalTokenCount: add(acc.totalTokenCount, next.totalTokenCount),
    cachedContentTokenCount: add(
      acc.cachedContentTokenCount,
      next.cachedContentTokenCount,
    ),
    thoughtsTokenCount: add(acc.thoughtsTokenCount, next.thoughtsTokenCount),
    toolUsePromptTokenCount: add(
      acc.toolUsePromptTokenCount,
      next.toolUsePromptTokenCount,
    ),
  };
}

interface ExtractedStepCalls {
  calls: Array<{
    call: FunctionCall;
    thoughtSignature?: string;
    partMetadata?: Part['partMetadata'];
  }>;
  textParts: Part[];
  candidateParts: Part[];
}

function assertCompletionFinishReason(
  response: GenerateContentResponse & {
    providerCompletion?: ProviderCompletion;
  },
): void {
  if (response.providerCompletion?.explicitFinishReason === false) {
    throw policyError('Restricted read-only turn ended abnormally (missing)');
  }
  const finishReason = response.candidates?.[0]?.finishReason;
  if (finishReason === FinishReason.STOP) {
    return;
  }
  throw policyError(
    `Restricted read-only turn ended abnormally (${finishReason ?? 'missing'})`,
  );
}

function extractStepCalls(
  response: GenerateContentResponse,
): ExtractedStepCalls {
  if (
    response.candidates
      ?.slice(1)
      .some((candidate) =>
        candidate.content?.parts?.some((part) => part.functionCall),
      )
  ) {
    throw policyError('Unexpected tool call in secondary model candidate');
  }
  const candidateParts = response.candidates?.[0]?.content?.parts ?? [];
  const calls: ExtractedStepCalls['calls'] = [];
  const textParts: Part[] = [];
  for (const part of candidateParts) {
    if (part.functionCall) {
      calls.push({
        call: part.functionCall,
        thoughtSignature: part.thoughtSignature,
        partMetadata: part.partMetadata,
      });
    } else if (!part.thought && typeof part.text === 'string') {
      textParts.push({ text: part.text });
    }
  }
  if (calls.length === 0 && response.functionCalls?.length) {
    for (const call of response.functionCalls) {
      calls.push({ call });
    }
  }
  return { calls, textParts, candidateParts };
}

export async function runReadOnlyWorkspacePrompt(
  config: Config,
  text: string,
  promptId: string,
  signal: AbortSignal,
  emit: (text: string) => Promise<void>,
  restricted: RestrictedTurnCapture,
): Promise<PromptResponse> {
  const workspaceDir = config.getTargetDir();
  // Fail closed up front if the workspace root itself is invalid.
  const roots = resolveCanonicalWorkspaceRoot(workspaceDir);
  const snapshot = createGitWorkspaceSnapshot(roots, text);

  const client = config.getLlmClient();
  const chat = client.getChat();
  const model = config.getModel();
  const userParts = [{ text }];
  const user = { role: 'user', parts: userParts };
  const workingContents: Content[] = [...chat.getHistory(true), user];
  const tools = [
    { functionDeclarations: [...RESTRICTED_READONLY_TOOL_DECLARATIONS] },
  ];

  let cumulativeResultBytes = 0;
  let mergedTokens: GenerateContentResponseUsageMetadata | undefined;
  // Track call IDs across the whole turn so OpenAI request conversion never
  // drops a tool call or response when a model reuses an ID in a later step.
  const usedCallIds = new Set<string>();

  for (let step = 0; step <= RESTRICTED_READONLY_LIMITS.maxIterations; step++) {
    if (signal.aborted) return { stopReason: 'cancelled' };
    const response = await client.generateContent(
      workingContents,
      { tools },
      signal,
      model,
      promptId,
      !!restricted.modelOverride,
    );
    restricted.turnId = promptId;
    if (signal.aborted) return { stopReason: 'cancelled' };
    mergedTokens = mergeUsageMetadata(mergedTokens, response.usageMetadata);
    assertCompletionFinishReason(response);

    const { calls, textParts, candidateParts } = extractStepCalls(response);
    if (
      response.providerCompletion?.hiddenToolCallOutput === true ||
      response.providerCompletion?.unparsedToolCallArguments === true ||
      (response.providerCompletion?.toolCallOutput && calls.length === 0)
    ) {
      throw policyError(
        'Restricted read-only turn returned an unsupported tool call',
      );
    }
    if (calls.length === 0) {
      const answer = textParts
        .map((part) => ('text' in part && part.text ? part.text : ''))
        .join('');
      if (!answer.trim()) {
        throw policyError('Expected a text response');
      }
      if (signal.aborted) return { stopReason: 'cancelled' };

      // Commit only the verified plain-text user/assistant pair so V2-C cold
      // restore continues to see a strict plain-text transcript and history.
      markApiHistoryPrompt(user, promptId);
      chat.addHistory(user);
      const assistantParts = [{ text: answer }];
      chat.addHistory({ role: 'model', parts: assistantParts });
      const recording = config.getChatRecordingService();
      recording?.recordUserMessage(userParts, undefined, undefined, promptId);
      recording?.recordAssistantTurn({
        model,
        message: assistantParts,
        tokens: mergedTokens,
      });
      await emit(answer);
      restricted.generated = true;
      return { stopReason: 'end_turn' };
    }

    if (step >= RESTRICTED_READONLY_LIMITS.maxIterations) {
      throw policyError('Restricted read-only tool iteration limit exceeded');
    }
    if (calls.length > RESTRICTED_READONLY_LIMITS.maxToolCallsPerStep) {
      throw policyError(
        'Restricted read-only tool call count per response exceeded',
      );
    }

    // Validate the entire batch before executing any tool call.
    const stepIds = new Set<string>();
    const preparedCalls = calls.map((entry, index) => {
      const toolName = entry.call.name;
      if (
        typeof toolName !== 'string' ||
        !ALLOWED_TOOL_NAME_SET.has(toolName)
      ) {
        throw policyError(
          `Tool '${toolName ?? ''}' is not permitted under read-only-workspace ceiling`,
        );
      }
      const rawArgs = entry.call.args;
      if (
        rawArgs !== undefined &&
        (typeof rawArgs !== 'object' ||
          rawArgs === null ||
          Array.isArray(rawArgs))
      ) {
        throw policyError(`Invalid argument payload for tool '${toolName}'`);
      }
      const rawId =
        typeof entry.call.id === 'string' && entry.call.id.trim().length > 0
          ? entry.call.id.trim()
          : `ro_${step}_${index}`;
      if (stepIds.has(rawId)) {
        throw policyError(`Duplicate tool call id '${rawId}'`);
      }
      stepIds.add(rawId);
      let callId = rawId;
      let suffix = usedCallIds.size;
      while (usedCallIds.has(callId)) {
        callId = `ro_${step}_${index}_${suffix}`;
        suffix++;
      }
      usedCallIds.add(callId);
      return {
        id: callId,
        name: toolName,
        args: (rawArgs ?? {}) as Record<string, unknown>,
        thoughtSignature: entry.thoughtSignature,
        partMetadata: entry.partMetadata,
      };
    });

    const modelParts: Part[] = [];
    const toModelCallPart = (call: (typeof preparedCalls)[number]): Part => ({
      functionCall: { id: call.id, name: call.name, args: call.args },
      ...(call.thoughtSignature !== undefined
        ? { thoughtSignature: call.thoughtSignature }
        : {}),
      ...(call.partMetadata !== undefined
        ? { partMetadata: call.partMetadata }
        : {}),
    });
    let orderedCallIndex = 0;
    for (const part of candidateParts) {
      if (part.functionCall) {
        const call = preparedCalls[orderedCallIndex++];
        if (call) modelParts.push(toModelCallPart(call));
      } else if (part.thought) {
        modelParts.push(part);
      } else if (typeof part.text === 'string') {
        modelParts.push({ text: part.text });
      }
    }
    if (orderedCallIndex === 0) {
      for (const call of preparedCalls) {
        modelParts.push(toModelCallPart(call));
      }
    }
    const responseParts: Part[] = [];
    for (const call of preparedCalls) {
      if (signal.aborted) return { stopReason: 'cancelled' };
      const output = JSON.stringify(
        restrictedToolOutput(
          roots,
          snapshot,
          call.name as RestrictedReadOnlyToolName,
          call.args,
          signal,
        ),
      );
      if (signal.aborted) return { stopReason: 'cancelled' };
      const outputBytes = Buffer.byteLength(output, 'utf8');
      cumulativeResultBytes += outputBytes;
      if (
        cumulativeResultBytes >
        RESTRICTED_READONLY_LIMITS.maxTotalToolResultBytes
      ) {
        throw policyError(
          'Restricted read-only cumulative tool result byte limit exceeded',
        );
      }
      responseParts.push({
        functionResponse: {
          id: call.id,
          name: call.name,
          response: { output },
        },
      });
    }

    workingContents.push({ role: 'model', parts: modelParts });
    workingContents.push({ role: 'user', parts: responseParts });
  }

  throw policyError('Restricted read-only tool iteration limit exceeded');
}
