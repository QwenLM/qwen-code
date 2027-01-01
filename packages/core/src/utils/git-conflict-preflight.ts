/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gitEnv } from './git-branches.js';
import { isValidGitSha, isValidRefName } from './gitDirect.js';
import { NO_EXEC_CONFIG } from './gitUtils.js';

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_FILES = 30;
const MAX_ALLOWED_FILES = 500;
const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const MAX_BASE_REF_LENGTH = 512;
const SAFE_REMOTE_NAME_RE = /^[A-Za-z0-9._-]+$/;

export type GitConflictPreflightUnavailableReason =
  | 'invalid_base_ref'
  | 'not_a_git_repo'
  | 'no_head'
  | 'base_ref_not_found'
  | 'shallow_unrelated_histories'
  | 'unrelated_histories'
  | 'git_too_old'
  | 'missing_objects'
  | 'filter_unavailable'
  | 'timeout'
  | 'aborted'
  | 'error';

export interface GitConflictPreflightOptions {
  baseRef?: string;
  maxFiles?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: Readonly<NodeJS.ProcessEnv>;
}

export interface GitConflictPreflightBase {
  baseRef?: string;
  baseRefRemoteName?: string;
  baseSha?: string;
  headRef?: string;
  headSha?: string;
  behindCount?: number;
  aheadCount?: number;
  isShallow: boolean;
  partialCloneFilter?: string;
}

export type GitConflictPreflightResult =
  | (GitConflictPreflightBase & {
      status: 'clean';
      baseRef: string;
      baseSha: string;
      headSha: string;
      behindCount: number;
      aheadCount: number;
      conflictedFiles: [];
      truncated: false;
    })
  | (GitConflictPreflightBase & {
      status: 'conflicting';
      baseRef: string;
      baseSha: string;
      headSha: string;
      behindCount: number;
      aheadCount: number;
      conflictedFiles: string[];
      totalConflictedFiles: number;
      truncated: boolean;
    })
  | (GitConflictPreflightBase & {
      status: 'unavailable';
      reason: GitConflictPreflightUnavailableReason;
      conflictedFiles: [];
      truncated: false;
    });

type GitExecOutcome =
  | { kind: 'ok'; stdout: string; stderr: string }
  | { kind: 'exit'; code: number; stdout: string; stderr: string }
  | { kind: 'timeout' }
  | { kind: 'aborted' }
  | { kind: 'spawn_error'; stderr: string };

/**
 * Validates a caller-supplied base ref before passing it to git.
 * Rejects leading dashes (option injection), special rev syntax, control
 * characters, and malformed ref names.
 */
export function isSafeGitBaseRef(ref: string): boolean {
  if (
    typeof ref !== 'string' ||
    ref.length === 0 ||
    ref.length > MAX_BASE_REF_LENGTH
  ) {
    return false;
  }
  if (ref !== ref.trim()) return false;
  if (ref.startsWith('-') || ref === '@') return false;
  return isValidRefName(ref);
}

/**
 * Parses `git merge-tree --write-tree --name-only --no-messages -z` stdout on
 * exit code 1 into a deduplicated, sorted, bounded list of conflicted files.
 */
export function parseMergeTreeConflictedFiles(
  stdout: string,
  maxFiles = DEFAULT_MAX_FILES,
): { files: string[]; total: number; truncated: boolean } {
  const sorted = collectMergeTreeConflictedFiles(
    stdout.split('\0'),
    (entry) => entry,
    (entry) => entry === '',
  );
  const limit = normalizeMaxFiles(maxFiles);
  return {
    files: sorted.slice(0, limit),
    total: sorted.length,
    truncated: sorted.length > limit,
  };
}

function collectMergeTreeConflictedFiles<T>(
  segments: readonly T[],
  decode: (entry: T) => string | undefined,
  isEmpty: (entry: T) => boolean,
): string[] {
  const unique = new Set<string>();
  // Segment 0 is the merged tree OID; conflict paths follow until the
  // empty-record separator before any informational messages.
  for (let i = 1; i < segments.length; i++) {
    const entry = segments[i]!;
    if (isEmpty(entry)) break;
    const decoded = decode(entry);
    if (decoded === undefined) throw new Error('non-UTF-8 conflict path');
    unique.add(decoded);
  }
  return [...unique].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function decodeMergeTreeConflictedFiles(stdout: Buffer): string[] | undefined {
  const segments: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < stdout.length; i += 1) {
    if (stdout[i] === 0) {
      segments.push(stdout.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < stdout.length) segments.push(stdout.subarray(start));
  try {
    return collectMergeTreeConflictedFiles(
      segments,
      (segment) => {
        const decoded = segment.toString('utf8');
        return Buffer.from(decoded, 'utf8').equals(segment)
          ? decoded
          : undefined;
      },
      (segment) => segment.length === 0,
    );
  } catch {
    return undefined;
  }
}

/**
 * Classifies non-clean, non-conflict `git merge-tree` failures into structured
 * preflight unavailability reasons.
 */
function isMissingPromisorObjectFailure(stderr: string | undefined): boolean {
  return (
    typeof stderr === 'string' &&
    /lazy fetching disabled|could not fetch .*from promisor remote|promisor remote/i.test(
      stderr,
    )
  );
}

export function classifyMergeTreeFailure(
  exitCode: number | undefined,
  stderr: string,
  isShallow: boolean,
):
  | 'shallow_unrelated_histories'
  | 'unrelated_histories'
  | 'git_too_old'
  | 'missing_objects'
  | 'filter_unavailable'
  | 'error' {
  if (/(?:smudge|clean) filter .* failed/i.test(stderr)) {
    return 'filter_unavailable';
  }
  if (/unrelated histories/i.test(stderr)) {
    return isShallow ? 'shallow_unrelated_histories' : 'unrelated_histories';
  }
  if (isMissingPromisorObjectFailure(stderr)) {
    return 'missing_objects';
  }
  if (
    exitCode === 129 ||
    /unknown option|unrecognized option|usage:\s*git merge-tree|requires\s+3\s+arguments/i.test(
      stderr,
    )
  ) {
    return 'git_too_old';
  }
  return 'error';
}

function normalizeMaxFiles(maxFiles: number | undefined): number {
  if (
    typeof maxFiles !== 'number' ||
    !Number.isFinite(maxFiles) ||
    maxFiles < 1
  ) {
    return DEFAULT_MAX_FILES;
  }
  return Math.min(Math.floor(maxFiles), MAX_ALLOWED_FILES);
}

function normalizeTimeoutMs(timeoutMs: number | undefined): number {
  if (
    typeof timeoutMs !== 'number' ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  ) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.max(
    MIN_TIMEOUT_MS,
    Math.min(Math.floor(timeoutMs), MAX_TIMEOUT_MS),
  );
}

type GitContext = { cwd: string; env: NodeJS.ProcessEnv };

async function runGit(
  { cwd, env }: GitContext,
  args: readonly string[],
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<GitExecOutcome> {
  if (signal?.aborted) {
    return { kind: 'aborted' };
  }
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    return { kind: 'timeout' };
  }
  try {
    const { stdout, stderr } = await execFileAsync(
      'git',
      ['--no-optional-locks', ...NO_EXEC_CONFIG, ...args],
      {
        cwd,
        encoding: 'utf8',
        maxBuffer: GIT_MAX_BUFFER,
        timeout: remainingMs,
        signal,
        env,
        windowsHide: true,
      },
    );
    return { kind: 'ok', stdout, stderr };
  } catch (error) {
    const err = error as {
      code?: unknown;
      name?: unknown;
      killed?: unknown;
      signal?: unknown;
      stdout?: unknown;
      stderr?: unknown;
      message?: unknown;
    };
    if (
      signal?.aborted ||
      err.code === 'ABORT_ERR' ||
      err.name === 'AbortError'
    ) {
      return { kind: 'aborted' };
    }
    if (
      err.code === 'ETIMEDOUT' ||
      (err.killed === true &&
        (err.signal === 'SIGTERM' || err.signal === 'SIGKILL'))
    ) {
      return { kind: 'timeout' };
    }
    if (typeof err.code === 'number') {
      return {
        kind: 'exit',
        code: err.code,
        stdout: typeof err.stdout === 'string' ? err.stdout : '',
        stderr: typeof err.stderr === 'string' ? err.stderr : '',
      };
    }
    return {
      kind: 'spawn_error',
      stderr: typeof err.message === 'string' ? err.message : String(error),
    };
  }
}

type GitRawExecOutcome =
  | { kind: 'ok'; stdout: Buffer; stderr: Buffer }
  | { kind: 'exit'; code: number; stdout: Buffer; stderr: Buffer }
  | { kind: 'timeout' }
  | { kind: 'aborted' }
  | { kind: 'spawn_error'; stderr: string };

async function runGitRaw(
  { cwd, env }: GitContext,
  args: readonly string[],
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<GitRawExecOutcome> {
  if (signal?.aborted) {
    return { kind: 'aborted' };
  }
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    return { kind: 'timeout' };
  }
  try {
    const { stdout, stderr } = (await execFileAsync(
      'git',
      ['--no-optional-locks', ...NO_EXEC_CONFIG, ...args],
      {
        cwd,
        encoding: 'buffer',
        maxBuffer: GIT_MAX_BUFFER,
        timeout: remainingMs,
        signal,
        env,
        windowsHide: true,
      },
    )) as unknown as { stdout: Buffer; stderr: Buffer };
    return { kind: 'ok', stdout, stderr };
  } catch (error) {
    const err = error as {
      code?: unknown;
      name?: unknown;
      killed?: unknown;
      signal?: unknown;
      stdout?: unknown;
      stderr?: unknown;
      message?: unknown;
    };
    if (
      signal?.aborted ||
      err.code === 'ABORT_ERR' ||
      err.name === 'AbortError'
    ) {
      return { kind: 'aborted' };
    }
    if (
      err.code === 'ETIMEDOUT' ||
      (err.killed === true &&
        (err.signal === 'SIGTERM' || err.signal === 'SIGKILL'))
    ) {
      return { kind: 'timeout' };
    }
    const toBuffer = (value: unknown): Buffer =>
      Buffer.isBuffer(value)
        ? value
        : typeof value === 'string'
          ? Buffer.from(value)
          : Buffer.alloc(0);
    if (typeof err.code === 'number') {
      return {
        kind: 'exit',
        code: err.code,
        stdout: toBuffer(err.stdout),
        stderr: toBuffer(err.stderr),
      };
    }
    return {
      kind: 'spawn_error',
      stderr: typeof err.message === 'string' ? err.message : String(error),
    };
  }
}

const MAX_CONFIG_SAFETY_OVERRIDES = 256;

async function readMergeConfigRaw(
  context: GitContext,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<
  | { kind: 'ok'; stdout: Buffer }
  | { kind: 'timeout' | 'aborted' | 'no_matches' | 'error' }
> {
  if (signal?.aborted) return { kind: 'aborted' };
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) return { kind: 'timeout' };
  try {
    const result = (await execFileAsync(
      'git',
      [
        '--no-optional-locks',
        ...NO_EXEC_CONFIG,
        'config',
        '--null',
        '--get-regexp',
        '^(merge|filter)\\.',
      ],
      {
        cwd: context.cwd,
        encoding: 'buffer',
        maxBuffer: GIT_MAX_BUFFER,
        timeout: remainingMs,
        signal,
        env: context.env,
        windowsHide: true,
      },
    )) as unknown as { stdout: Buffer };
    return { kind: 'ok', stdout: result.stdout };
  } catch (error) {
    const err = error as {
      code?: unknown;
      name?: unknown;
      killed?: unknown;
      signal?: unknown;
    };
    if (
      signal?.aborted ||
      err.code === 'ABORT_ERR' ||
      err.name === 'AbortError'
    ) {
      return { kind: 'aborted' };
    }
    if (
      err.code === 'ETIMEDOUT' ||
      (err.killed === true &&
        (err.signal === 'SIGTERM' || err.signal === 'SIGKILL'))
    ) {
      return { kind: 'timeout' };
    }
    if (err.code === 1) return { kind: 'no_matches' };
    return { kind: 'error' };
  }
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function matchesAsciiPrefix(raw: Buffer, prefix: Buffer): boolean {
  if (raw.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    const byte = raw[i]!;
    const lowered = byte >= 0x41 && byte <= 0x5a ? byte + 0x20 : byte;
    if (lowered !== prefix[i]!) return false;
  }
  return true;
}

function matchesAsciiSuffix(raw: Buffer, suffix: Buffer): boolean {
  if (raw.length < suffix.length) return false;
  const offset = raw.length - suffix.length;
  for (let i = 0; i < suffix.length; i += 1) {
    const byte = raw[offset + i]!;
    const lowered = byte >= 0x41 && byte <= 0x5a ? byte + 0x20 : byte;
    if (lowered !== suffix[i]!) return false;
  }
  return true;
}

function isMergeDriverKeyBytes(rawKey: Buffer): boolean {
  const prefix = Buffer.from('merge.');
  const suffix = Buffer.from('.driver');
  return (
    rawKey.length >= prefix.length + suffix.length &&
    matchesAsciiPrefix(rawKey, prefix) &&
    matchesAsciiSuffix(rawKey, suffix)
  );
}

function isMergeDefaultKey(rawKey: Buffer): boolean {
  const expected = Buffer.from('merge.default');
  return (
    rawKey.length === expected.length && matchesAsciiPrefix(rawKey, expected)
  );
}

function isFilterCommandKey(rawKey: Buffer): boolean {
  return (
    matchesAsciiPrefix(rawKey, Buffer.from('filter.')) &&
    ['.clean', '.smudge', '.process'].some((suffix) =>
      matchesAsciiSuffix(rawKey, Buffer.from(suffix)),
    )
  );
}

function parseMergeConfigEntries(
  stdout: Buffer,
): Array<{ keyBytes: Buffer; valueBytes?: Buffer }> {
  const entries: Array<{ keyBytes: Buffer; valueBytes?: Buffer }> = [];
  const pushRecord = (record: Buffer) => {
    if (record.length === 0) return;
    const newline = record.indexOf(0x0a);
    entries.push(
      newline < 0
        ? { keyBytes: record }
        : {
            keyBytes: record.subarray(0, newline),
            valueBytes: record.subarray(newline + 1),
          },
    );
  };
  let start = 0;
  for (let i = 0; i < stdout.length; i += 1) {
    if (stdout[i] === 0) {
      pushRecord(stdout.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < stdout.length) pushRecord(stdout.subarray(start));
  return entries;
}

async function collectMergeSafetyEnv(
  context: GitContext,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<
  | {
      kind: 'ok';
      env: NodeJS.ProcessEnv;
      neutralizedMergeDrivers: ReadonlySet<string>;
      mergeDefaultDriver?: string;
    }
  | { kind: 'timeout' | 'aborted' | 'error' }
> {
  const res = await readMergeConfigRaw(context, deadlineMs, signal);
  if (res.kind === 'timeout' || res.kind === 'aborted') {
    return { kind: res.kind };
  }
  if (res.kind === 'error') {
    return { kind: 'error' };
  }
  const overrides: Array<[string, string]> = [];
  const neutralizedMergeDrivers = new Set<string>();
  let mergeDefaultDriver: string | undefined;
  if (res.kind === 'ok') {
    const requiredFilters = new Set<string>();
    for (const { keyBytes, valueBytes } of parseMergeConfigEntries(
      res.stdout,
    )) {
      const isFilter = isFilterCommandKey(keyBytes);
      const isMergeDriver = !isFilter && isMergeDriverKeyBytes(keyBytes);
      const isMergeDefault =
        !isFilter && !isMergeDriver && isMergeDefaultKey(keyBytes);
      if (!isFilter && !isMergeDriver && !isMergeDefault) continue;
      const decoded = keyBytes.toString('utf8');
      if (
        !Buffer.from(decoded, 'utf8').equals(keyBytes) ||
        hasAsciiControlChar(decoded)
      ) {
        return { kind: 'error' };
      }
      if (isMergeDefault) {
        if (valueBytes !== undefined) {
          const defaultDriver = valueBytes.toString('utf8');
          if (Buffer.from(defaultDriver, 'utf8').equals(valueBytes)) {
            mergeDefaultDriver = defaultDriver;
          }
        }
        continue;
      }
      if (isMergeDriver) {
        neutralizedMergeDrivers.add(
          decoded.slice('merge.'.length, decoded.length - '.driver'.length),
        );
      }
      overrides.push([decoded, isFilter ? '' : 'false']);
      if (isFilter) {
        requiredFilters.add(
          decoded.slice(0, decoded.lastIndexOf('.')) + '.required',
        );
      }
    }
    // Let Git decide which paths need renormalization. A disabled but optional
    // filter would silently merge raw bytes and could miss a real conflict.
    for (const key of requiredFilters) {
      overrides.push([key, 'true']);
    }
  }
  // Custom merge drivers and filter commands are user code; preflight must
  // not execute them. `-c key=value` splits at the first `=`, so override all
  // keys through Git's config environment instead (handles `=` and empty
  // subsections). Keep merge.renormalize intact so EOL normalization matches
  // a normal merge; emptying filter commands disables only custom filters.
  if (overrides.length > MAX_CONFIG_SAFETY_OVERRIDES) {
    return { kind: 'error' };
  }
  const env: NodeJS.ProcessEnv = { ...context.env };
  delete env['GIT_CONFIG_PARAMETERS'];
  env['GIT_CONFIG_COUNT'] = String(overrides.length);
  overrides.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return {
    kind: 'ok',
    env,
    neutralizedMergeDrivers,
    ...(mergeDefaultDriver !== undefined ? { mergeDefaultDriver } : {}),
  };
}

async function conflictedFilesUseNeutralizedMergeDriver(
  context: GitContext,
  files: readonly string[],
  neutralizedDrivers: ReadonlySet<string>,
  mergeDefaultDriver: string | undefined,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<
  | { kind: 'ok'; affected: boolean }
  | { kind: 'timeout' }
  | { kind: 'aborted' }
  | { kind: 'error' }
> {
  const chunkSize = 50;
  const defaultAffected =
    mergeDefaultDriver !== undefined &&
    neutralizedDrivers.has(mergeDefaultDriver);
  for (let offset = 0; offset < files.length; offset += chunkSize) {
    const outcome = await runGitRaw(
      context,
      [
        'check-attr',
        '-z',
        'merge',
        '--',
        ...files.slice(offset, offset + chunkSize),
      ],
      deadlineMs,
      signal,
    );
    if (outcome.kind === 'timeout' || outcome.kind === 'aborted') {
      return { kind: outcome.kind };
    }
    if (outcome.kind !== 'ok') return { kind: 'error' };
    const fields: Buffer[] = [];
    let start = 0;
    for (let i = 0; i < outcome.stdout.length; i += 1) {
      if (outcome.stdout[i] === 0) {
        fields.push(outcome.stdout.subarray(start, i));
        start = i + 1;
      }
    }
    if (start < outcome.stdout.length) {
      fields.push(outcome.stdout.subarray(start));
    }
    if (fields.length % 3 !== 0) return { kind: 'error' };
    for (let i = 0; i < fields.length; i += 3) {
      if (fields[i + 1]!.toString('utf8') !== 'merge') {
        return { kind: 'error' };
      }
      const value = fields[i + 2]!.toString('utf8');
      if (neutralizedDrivers.has(value)) {
        return { kind: 'ok', affected: true };
      }
      if (value === 'unspecified' && defaultAffected) {
        return { kind: 'ok', affected: true };
      }
    }
  }
  return { kind: 'ok', affected: false };
}

function formatRefLabel(ref: string): string {
  if (ref.startsWith('refs/remotes/')) {
    return ref.slice('refs/remotes/'.length);
  }
  if (ref.startsWith('refs/heads/')) {
    return ref.slice('refs/heads/'.length);
  }
  return ref;
}

function inferRemoteName(rev: string): string | undefined {
  if (!rev.startsWith('refs/remotes/')) return undefined;
  const rest = rev.slice('refs/remotes/'.length);
  const slash = rest.indexOf('/');
  const remote = slash > 0 ? rest.slice(0, slash) : undefined;
  return remote && SAFE_REMOTE_NAME_RE.test(remote) ? remote : undefined;
}

interface BaseRefCandidate {
  rev: string;
  label: string;
  remoteName?: string;
}

async function resolveBaseRef(
  context: GitContext,
  requestedBaseRef: string | undefined,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<
  | { kind: 'ok'; baseRef: string; baseSha: string; remoteName?: string }
  | { kind: 'invalid' }
  | { kind: 'not_found' }
  | { kind: 'timeout' }
  | { kind: 'aborted' }
> {
  const candidates: BaseRefCandidate[] = [];

  if (requestedBaseRef !== undefined) {
    if (!isSafeGitBaseRef(requestedBaseRef)) {
      return { kind: 'invalid' };
    }
    if (requestedBaseRef.startsWith('refs/')) {
      candidates.push({
        rev: requestedBaseRef,
        label: formatRefLabel(requestedBaseRef),
        remoteName: inferRemoteName(requestedBaseRef),
      });
    } else if (requestedBaseRef.startsWith('origin/')) {
      candidates.push(
        {
          rev: `refs/remotes/${requestedBaseRef}`,
          label: requestedBaseRef,
          remoteName: 'origin',
        },
        {
          rev: requestedBaseRef,
          label: requestedBaseRef,
        },
      );
    } else {
      candidates.push(
        {
          rev: `refs/remotes/origin/${requestedBaseRef}`,
          label: `origin/${requestedBaseRef}`,
          remoteName: 'origin',
        },
        {
          rev: `refs/remotes/${requestedBaseRef}`,
          label: requestedBaseRef,
          remoteName: inferRemoteName(`refs/remotes/${requestedBaseRef}`),
        },
        {
          rev: `refs/heads/${requestedBaseRef}`,
          label: requestedBaseRef,
        },
        {
          rev: requestedBaseRef,
          label: requestedBaseRef,
        },
      );
    }
  } else {
    const sym = await runGit(
      context,
      ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'],
      deadlineMs,
      signal,
    );
    if (sym.kind === 'timeout' || sym.kind === 'aborted') {
      return sym;
    }
    if (sym.kind === 'ok') {
      const target = sym.stdout.trim();
      if (isSafeGitBaseRef(target)) {
        candidates.push({
          rev: target,
          label: formatRefLabel(target),
          remoteName: inferRemoteName(target) ?? 'origin',
        });
      }
    }
    candidates.push(
      {
        rev: 'refs/remotes/origin/HEAD',
        label: 'origin/HEAD',
        remoteName: 'origin',
      },
      {
        rev: 'refs/remotes/origin/main',
        label: 'origin/main',
        remoteName: 'origin',
      },
      {
        rev: 'refs/remotes/origin/master',
        label: 'origin/master',
        remoteName: 'origin',
      },
      { rev: 'refs/heads/main', label: 'main' },
      { rev: 'refs/heads/master', label: 'master' },
    );
  }

  const seenRevs = new Set<string>();
  for (const candidate of candidates) {
    if (seenRevs.has(candidate.rev)) continue;
    seenRevs.add(candidate.rev);
    const verified = await runGit(
      context,
      ['rev-parse', '--verify', '--quiet', `${candidate.rev}^{commit}`],
      deadlineMs,
      signal,
    );
    if (verified.kind === 'timeout' || verified.kind === 'aborted') {
      return verified;
    }
    if (verified.kind === 'ok') {
      const sha = verified.stdout.trim();
      if (isValidGitSha(sha)) {
        return {
          kind: 'ok',
          baseRef: candidate.label,
          baseSha: sha,
          remoteName: candidate.remoteName,
        };
      }
    }
  }

  return { kind: 'not_found' };
}

async function readPartialCloneFilter(
  context: GitContext,
  remoteName: string | undefined,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<
  | { kind: 'ok'; value?: string; isPartialClone: boolean }
  | { kind: 'timeout' }
  | { kind: 'aborted' }
> {
  let isPartialClone = false;
  let filterValue: string | undefined;

  const parseNullConfigEntries = (
    output: string,
  ): Array<{ key: string; value: string }> => {
    const entries: Array<{ key: string; value: string }> = [];
    for (const record of output.split('\0')) {
      if (!record) continue;
      const newline = record.indexOf('\n');
      if (newline < 0) continue;
      entries.push({
        key: record.slice(0, newline),
        value: record.slice(newline + 1),
      });
    }
    return entries;
  };

  // Use --get-regexp so every configured remote and every multi-valued
  // promisor entry is considered: Git treats any `promisor = true` as active.
  const filtersRes = await runGit(
    context,
    ['config', '--null', '--get-regexp', '^remote\\..*\\.partialclonefilter$'],
    deadlineMs,
    signal,
  );
  if (filtersRes.kind === 'timeout' || filtersRes.kind === 'aborted') {
    return filtersRes;
  }
  if (filtersRes.kind === 'ok' && filtersRes.stdout) {
    const filters = new Map<string, string>();
    for (const { key, value } of parseNullConfigEntries(filtersRes.stdout)) {
      const match = /^remote\.(.*)\.partialclonefilter$/.exec(key);
      const cleanValue = value.trim();
      if (match?.[1] && cleanValue) {
        filters.set(match[1], cleanValue);
      }
    }
    const preferred =
      (remoteName && filters.get(remoteName) ? remoteName : undefined) ??
      (filters.has('origin') ? 'origin' : filters.keys().next().value);
    if (preferred) {
      filterValue = filters.get(preferred);
      if (filterValue) isPartialClone = true;
    }
  }

  const promisorsRes = await runGit(
    context,
    ['config', '--null', '--bool', '--get-regexp', '^remote\\..*\\.promisor$'],
    deadlineMs,
    signal,
  );
  if (promisorsRes.kind === 'timeout' || promisorsRes.kind === 'aborted') {
    return promisorsRes;
  }
  if (promisorsRes.kind === 'ok' && promisorsRes.stdout) {
    for (const { key, value } of parseNullConfigEntries(promisorsRes.stdout)) {
      if (
        /^remote\.(.*)\.promisor$/.test(key) &&
        value.trim().toLowerCase() === 'true'
      ) {
        isPartialClone = true;
        break;
      }
    }
  }

  const extension = await runGit(
    context,
    ['config', '--get', 'extensions.partialclone'],
    deadlineMs,
    signal,
  );
  if (extension.kind === 'timeout' || extension.kind === 'aborted') {
    return extension;
  }
  if (extension.kind === 'ok' && extension.stdout.trim()) {
    isPartialClone = true;
  }
  return { kind: 'ok', value: filterValue, isPartialClone };
}

export function gitVersionSupportsNoLazyFetch(versionOutput: string): boolean {
  const match = /^git version (\d+)\.(\d+)/.exec(versionOutput.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 2 || (major === 2 && minor >= 45);
}

async function supportsNoLazyFetch(
  context: GitContext,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<
  { kind: 'ok'; supported: boolean } | { kind: 'timeout' } | { kind: 'aborted' }
> {
  const versionRes = await runGit(context, ['--version'], deadlineMs, signal);
  if (versionRes.kind === 'timeout' || versionRes.kind === 'aborted') {
    return versionRes;
  }
  if (versionRes.kind !== 'ok') return { kind: 'ok', supported: false };
  return {
    kind: 'ok',
    supported: gitVersionSupportsNoLazyFetch(versionRes.stdout),
  };
}

function unavailable(
  reason: GitConflictPreflightUnavailableReason,
  base: GitConflictPreflightBase,
): GitConflictPreflightResult {
  return {
    ...base,
    status: 'unavailable',
    reason,
    conflictedFiles: [],
    truncated: false,
  };
}

/**
 * Runs a zero-API, working-tree-safe merge conflict and shallow-history
 * preflight against `baseRef` (defaulting to `origin/HEAD` → `origin/main` →
 * `origin/master` → `main` → `master`).
 */
export async function preflightMergeConflicts(
  cwd: string,
  options?: GitConflictPreflightOptions,
): Promise<GitConflictPreflightResult> {
  const context = {
    cwd,
    env: { ...gitEnv(options?.env), GIT_NO_LAZY_FETCH: '1' },
  };
  const maxFiles = normalizeMaxFiles(options?.maxFiles);
  const timeoutMs = normalizeTimeoutMs(options?.timeoutMs);
  const signal = options?.signal;
  const deadlineMs = Date.now() + timeoutMs;

  if (options?.baseRef !== undefined && !isSafeGitBaseRef(options.baseRef)) {
    return unavailable('invalid_base_ref', { isShallow: false });
  }
  if (signal?.aborted) {
    return unavailable('aborted', { isShallow: false });
  }

  const headRes = await runGit(
    context,
    ['rev-parse', '--verify', 'HEAD^{commit}'],
    deadlineMs,
    signal,
  );
  if (headRes.kind === 'timeout' || headRes.kind === 'aborted') {
    return unavailable(headRes.kind, { isShallow: false });
  }
  if (headRes.kind !== 'ok') {
    if (headRes.kind !== 'exit') {
      return unavailable('error', { isShallow: false });
    }
    if (/not a git repository/i.test(headRes.stderr)) {
      return unavailable('not_a_git_repo', { isShallow: false });
    }
    const symbolicHead = await runGit(
      context,
      ['symbolic-ref', '--quiet', 'HEAD'],
      deadlineMs,
      signal,
    );
    if (symbolicHead.kind === 'timeout' || symbolicHead.kind === 'aborted') {
      return unavailable(symbolicHead.kind, { isShallow: false });
    }
    return unavailable(symbolicHead.kind === 'ok' ? 'no_head' : 'error', {
      isShallow: false,
    });
  }
  const headSha = headRes.stdout.trim();
  if (!isValidGitSha(headSha)) {
    return unavailable('no_head', { isShallow: false });
  }

  const [headRefRes, shallowRes] = await Promise.all([
    runGit(
      context,
      ['symbolic-ref', '--quiet', '--short', 'HEAD'],
      deadlineMs,
      signal,
    ),
    runGit(
      context,
      ['rev-parse', '--is-shallow-repository'],
      deadlineMs,
      signal,
    ),
  ]);
  if (headRefRes.kind === 'timeout' || shallowRes.kind === 'timeout') {
    return unavailable('timeout', { headSha, isShallow: false });
  }
  if (headRefRes.kind === 'aborted' || shallowRes.kind === 'aborted') {
    return unavailable('aborted', { headSha, isShallow: false });
  }
  const headRef =
    headRefRes.kind === 'ok' && headRefRes.stdout.trim()
      ? headRefRes.stdout.trim()
      : undefined;
  const isShallow =
    shallowRes.kind === 'ok' && shallowRes.stdout.trim() === 'true';

  const baseResolved = await resolveBaseRef(
    context,
    options?.baseRef,
    deadlineMs,
    signal,
  );
  if (baseResolved.kind === 'timeout' || baseResolved.kind === 'aborted') {
    return unavailable(baseResolved.kind, {
      ...(headRef ? { headRef } : {}),
      headSha,
      isShallow,
    });
  }
  if (baseResolved.kind === 'invalid') {
    return unavailable('invalid_base_ref', {
      ...(headRef ? { headRef } : {}),
      headSha,
      isShallow,
    });
  }

  const filterRes = await readPartialCloneFilter(
    context,
    baseResolved.kind === 'ok' ? baseResolved.remoteName : 'origin',
    deadlineMs,
    signal,
  );
  if (filterRes.kind === 'timeout' || filterRes.kind === 'aborted') {
    return unavailable(filterRes.kind, {
      ...(headRef ? { headRef } : {}),
      headSha,
      isShallow,
    });
  }
  const partialCloneFilter = filterRes.value;

  const baseMeta: GitConflictPreflightBase = {
    ...(headRef ? { headRef } : {}),
    headSha,
    isShallow,
    ...(partialCloneFilter ? { partialCloneFilter } : {}),
  };

  if (baseResolved.kind === 'not_found') {
    return unavailable('base_ref_not_found', baseMeta);
  }

  const { baseRef, baseSha, remoteName } = baseResolved;
  const resolvedMeta: GitConflictPreflightBase = {
    ...baseMeta,
    baseRef,
    ...(remoteName ? { baseRefRemoteName: remoteName } : {}),
    baseSha,
  };

  if (filterRes.isPartialClone) {
    const support = await supportsNoLazyFetch(context, deadlineMs, signal);
    if (support.kind === 'timeout' || support.kind === 'aborted') {
      return unavailable(support.kind, resolvedMeta);
    }
    if (!support.supported) {
      return unavailable('git_too_old', resolvedMeta);
    }
  }

  const mergeBaseRes = await runGit(
    context,
    ['merge-base', baseSha, headSha],
    deadlineMs,
    signal,
  );
  if (mergeBaseRes.kind === 'timeout' || mergeBaseRes.kind === 'aborted') {
    return unavailable(mergeBaseRes.kind, resolvedMeta);
  }
  if (mergeBaseRes.kind !== 'ok') {
    if (
      (mergeBaseRes.kind === 'exit' && mergeBaseRes.code === 1) ||
      /unrelated histories/i.test(mergeBaseRes.stderr)
    ) {
      return unavailable(
        isShallow ? 'shallow_unrelated_histories' : 'unrelated_histories',
        resolvedMeta,
      );
    }
    if (
      mergeBaseRes.kind === 'exit' &&
      isMissingPromisorObjectFailure(mergeBaseRes.stderr)
    ) {
      return unavailable('missing_objects', resolvedMeta);
    }
    return unavailable('error', resolvedMeta);
  }

  const countRes = await runGit(
    context,
    ['rev-list', '--left-right', '--count', `${baseSha}...${headSha}`],
    deadlineMs,
    signal,
  );
  if (countRes.kind === 'timeout' || countRes.kind === 'aborted') {
    return unavailable(countRes.kind, resolvedMeta);
  }
  if (countRes.kind !== 'ok') {
    if (
      countRes.kind === 'exit' &&
      isMissingPromisorObjectFailure(countRes.stderr)
    ) {
      return unavailable('missing_objects', resolvedMeta);
    }
    return unavailable('error', resolvedMeta);
  }
  const countMatch = /^(\d+)\s+(\d+)$/.exec(countRes.stdout.trim());
  if (!countMatch) {
    return unavailable('error', resolvedMeta);
  }
  const behindCount = Number(countMatch[1]);
  const aheadCount = Number(countMatch[2]);

  const mergeSafety = await collectMergeSafetyEnv(context, deadlineMs, signal);
  if (mergeSafety.kind !== 'ok') {
    return unavailable(mergeSafety.kind, {
      ...resolvedMeta,
      behindCount,
      aheadCount,
    });
  }
  const mergeTreeRes = await runGitRaw(
    { ...context, env: mergeSafety.env },
    [
      'merge-tree',
      '--write-tree',
      '--name-only',
      '--no-messages',
      '-z',
      baseSha,
      headSha,
    ],
    deadlineMs,
    signal,
  );
  if (mergeTreeRes.kind === 'timeout' || mergeTreeRes.kind === 'aborted') {
    return unavailable(mergeTreeRes.kind, {
      ...resolvedMeta,
      behindCount,
      aheadCount,
    });
  }
  if (mergeTreeRes.kind === 'ok') {
    return {
      ...resolvedMeta,
      status: 'clean',
      baseRef,
      baseSha,
      headSha,
      behindCount,
      aheadCount,
      conflictedFiles: [],
      truncated: false,
    };
  }
  if (mergeTreeRes.kind === 'exit' && mergeTreeRes.code === 1) {
    const conflictedFiles = decodeMergeTreeConflictedFiles(mergeTreeRes.stdout);
    const conflictMeta = {
      ...resolvedMeta,
      behindCount,
      aheadCount,
    };
    if (!conflictedFiles) {
      return unavailable('error', conflictMeta);
    }
    if (mergeSafety.neutralizedMergeDrivers.size > 0) {
      const attributeCheck = await conflictedFilesUseNeutralizedMergeDriver(
        { ...context, env: mergeSafety.env },
        conflictedFiles,
        mergeSafety.neutralizedMergeDrivers,
        mergeSafety.mergeDefaultDriver,
        deadlineMs,
        signal,
      );
      if (attributeCheck.kind !== 'ok') {
        return unavailable(attributeCheck.kind, conflictMeta);
      }
      if (attributeCheck.affected) {
        return unavailable('error', conflictMeta);
      }
    }
    return {
      ...conflictMeta,
      status: 'conflicting',
      baseRef,
      baseSha,
      headSha,
      conflictedFiles: conflictedFiles.slice(0, maxFiles),
      totalConflictedFiles: conflictedFiles.length,
      truncated: conflictedFiles.length > maxFiles,
    };
  }

  const reason = classifyMergeTreeFailure(
    mergeTreeRes.kind === 'exit' ? mergeTreeRes.code : undefined,
    mergeTreeRes.kind === 'spawn_error'
      ? mergeTreeRes.stderr
      : mergeTreeRes.stderr.toString('utf8'),
    isShallow,
  );
  return unavailable(reason, {
    ...resolvedMeta,
    behindCount,
    aheadCount,
  });
}
