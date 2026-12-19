/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export type FastGitBranchResult =
  | { resolved: true; branch: string | undefined }
  | { resolved: false };

const MAX_GIT_METADATA_BYTES = 4096;
const MAX_ANCESTOR_DEPTH = 128;
const SMALL_PACKED_REFS_BYTES = 64 * 1024;
const MAX_UNSORTED_PACKED_REFS_BYTES = 4 * 1024 * 1024;
const PACKED_REFS_LINEAR_WINDOW_BYTES = 8192;
const PACKED_REFS_CHUNK_BYTES = 4096;

const GIT_OVERRIDE_ENV_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
] as const;

// Fast path handles standard 40-hex SHA-1 object IDs only; 64-hex SHA-256
// repos (and malformed 64-hex refs in SHA-1 repos) fall back to `git`.
const GIT_SHA_RE = /^[0-9a-f]{40}$/;
const INVALID_REF_PUNCT_RE = /[~^:?*[\\]/;
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function hasInvalidGitFileChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x09) || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function hasInvalidRefChar(value: string): boolean {
  if (INVALID_REF_PUNCT_RE.test(value)) {
    return true;
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function openNoFollowReadOnlySync(filePath: string): number | null {
  const flags =
    (fs.constants.O_RDONLY ?? 0) |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  try {
    return fs.openSync(filePath, flags);
  } catch {
    return null;
  }
}

/**
 * Reads a bounded single-line git metadata file (`HEAD`, `.git` gitfile,
 * `commondir`, or loose ref) without following symlinks. Fails closed (`null`)
 * on invalid UTF-8, oversized files, or any trailing non-blank content after
 * the first line so edge cases defer to `git`.
 */
function readFirstLineNoFollowSync(filePath: string): string | null {
  const fd = openNoFollowReadOnlySync(filePath);
  if (fd === null) {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_GIT_METADATA_BYTES) {
      return null;
    }
    const buf = Buffer.allocUnsafe(MAX_GIT_METADATA_BYTES + 1);
    let totalRead = 0;
    while (totalRead <= MAX_GIT_METADATA_BYTES) {
      const n = fs.readSync(
        fd,
        buf,
        totalRead,
        buf.length - totalRead,
        totalRead,
      );
      if (n <= 0) {
        break;
      }
      totalRead += n;
    }
    if (totalRead > MAX_GIT_METADATA_BYTES) {
      return null;
    }
    const nlIndex = buf.indexOf(0x0a, 0);
    let firstLineEnd: number;
    if (nlIndex === -1 || nlIndex >= totalRead) {
      firstLineEnd = totalRead;
    } else {
      firstLineEnd = nlIndex;
      // Reject trailing non-blank content after the first line so git decides.
      for (let i = nlIndex + 1; i < totalRead; i++) {
        const b = buf[i]!;
        if (b !== 0x0a && b !== 0x0d && b !== 0x20 && b !== 0x09) {
          return null;
        }
      }
    }
    if (firstLineEnd > 0 && buf[firstLineEnd - 1] === 0x0d) {
      firstLineEnd -= 1;
    }
    return STRICT_UTF8_DECODER.decode(buf.subarray(0, firstLineEnd));
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close errors.
    }
  }
}

function isRegularFileSync(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectorySync(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function hasGitStoreSync(dirPath: string): boolean {
  return (
    isDirectorySync(path.join(dirPath, 'objects')) &&
    isDirectorySync(path.join(dirPath, 'refs')) &&
    !fs.existsSync(path.join(dirPath, 'reftable'))
  );
}

function resolveRealGitCommonDirSync(gitDir: string): string | null {
  const commonDirFile = path.join(gitDir, 'commondir');
  let commonStat: fs.Stats | null = null;
  try {
    commonStat = fs.lstatSync(commonDirFile);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return hasGitStoreSync(gitDir) ? gitDir : null;
    }
    return null;
  }
  if (!commonStat.isFile()) {
    return null;
  }
  const rawCommon = readFirstLineNoFollowSync(commonDirFile);
  if (
    rawCommon === null ||
    hasInvalidGitFileChar(rawCommon) ||
    rawCommon.length === 0 ||
    rawCommon !== rawCommon.trim()
  ) {
    return null;
  }
  const commonDir = path.resolve(gitDir, rawCommon);
  try {
    const targetStat = fs.lstatSync(commonDir);
    if (!targetStat.isDirectory()) {
      return null;
    }
  } catch {
    return null;
  }
  return hasGitStoreSync(commonDir) ? commonDir : null;
}

function isValidBranchRefName(branch: string): boolean {
  if (
    branch.length === 0 ||
    branch.length > 1024 ||
    branch === 'HEAD' ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.endsWith('.') ||
    branch.includes('..') ||
    branch.includes('//') ||
    branch.includes('@{') ||
    hasInvalidRefChar(branch)
  ) {
    return false;
  }
  const segments = branch.split('/');
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment.startsWith('.') ||
      segment.endsWith('.lock')
    ) {
      return false;
    }
  }
  return true;
}

function isHexDigit(byte: number): boolean {
  return (
    (byte >= 0x30 && byte <= 0x39) ||
    (byte >= 0x61 && byte <= 0x66) ||
    (byte >= 0x41 && byte <= 0x46)
  );
}

function findPackedRefNameStart(
  buf: Buffer,
  lineStart: number,
  lineEnd: number,
): number {
  const spaceIdx = buf.indexOf(0x20, lineStart);
  if (spaceIdx === -1 || spaceIdx >= lineEnd) {
    return -1;
  }
  const oidLen = spaceIdx - lineStart;
  if (oidLen !== 40) {
    return -1;
  }
  for (let i = lineStart; i < spaceIdx; i++) {
    if (!isHexDigit(buf[i]!)) {
      return -1;
    }
  }
  return spaceIdx + 1;
}

function scanPackedRefsWindow(
  buf: Buffer,
  length: number,
  targetBytes: Buffer,
): boolean | null {
  let pos = 0;
  while (pos < length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl === -1 || nl >= length) {
      // Unterminated final line -> fail closed to git.
      return null;
    }
    if (nl > pos && buf[nl - 1] === 0x0d) {
      // CRLF in packed-refs -> fail closed to git.
      return null;
    }
    const lineEnd = nl;
    const firstByte = buf[pos];
    if (firstByte !== undefined && firstByte !== 0x23 && firstByte !== 0x5e) {
      const nameStart = findPackedRefNameStart(buf, pos, lineEnd);
      if (nameStart === -1) {
        return null;
      }
      if (Buffer.compare(buf.subarray(nameStart, lineEnd), targetBytes) === 0) {
        return true;
      }
    }
    pos = lineEnd + 1;
  }
  return false;
}

function readExactBytesSync(
  fd: number,
  length: number,
  offset: number,
): Buffer | null {
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const n = fs.readSync(
      fd,
      buf,
      totalRead,
      length - totalRead,
      offset + totalRead,
    );
    if (n <= 0) {
      break;
    }
    totalRead += n;
  }
  return totalRead === length ? buf : null;
}

function lookupPackedRefWithFd(
  fd: number,
  fileSize: number,
  targetRef: string,
): boolean | null {
  const targetBytes = Buffer.from(targetRef, 'utf8');
  if (fileSize === 0) {
    return false;
  }
  if (fileSize <= SMALL_PACKED_REFS_BYTES) {
    const full = readExactBytesSync(fd, fileSize, 0);
    if (!full) {
      return null;
    }
    return scanPackedRefsWindow(full, full.length, targetBytes);
  }

  const headerLen = Math.min(256, fileSize);
  const headerBuf = readExactBytesSync(fd, headerLen, 0);
  if (!headerBuf) {
    return null;
  }
  // Reject non-LF-terminated packed-refs files before binary searching.
  const lastByteBuf = readExactBytesSync(fd, 1, fileSize - 1);
  if (!lastByteBuf || lastByteBuf[0] !== 0x0a) {
    return null;
  }
  const firstNl = headerBuf.indexOf(0x0a, 0);
  if (firstNl !== -1 && firstNl > 0 && headerBuf[firstNl - 1] === 0x0d) {
    return null;
  }
  const firstLineEnd = firstNl === -1 ? headerBuf.length : firstNl;
  const firstLine = headerBuf.subarray(0, firstLineEnd).toString('utf8');
  const isSorted =
    firstLine.startsWith('# pack-refs with:') &&
    firstLine.split(/\s+/).includes('sorted');

  if (!isSorted) {
    if (fileSize > MAX_UNSORTED_PACKED_REFS_BYTES) {
      return null;
    }
    const full = readExactBytesSync(fd, fileSize, 0);
    if (!full) {
      return null;
    }
    return scanPackedRefsWindow(full, full.length, targetBytes);
  }

  let lo = firstNl === -1 ? headerBuf.length : firstNl + 1;
  let hi = fileSize;
  const chunk = Buffer.allocUnsafe(PACKED_REFS_CHUNK_BYTES);

  while (hi - lo > PACKED_REFS_LINEAR_WINDOW_BYTES) {
    const mid = Math.floor((lo + hi) / 2);
    const toRead = Math.min(chunk.length, hi - mid);
    const bytesRead = fs.readSync(fd, chunk, 0, toRead, mid);
    if (bytesRead <= 0) {
      return null;
    }
    const firstPartialNl = chunk.indexOf(0x0a, 0);
    if (firstPartialNl === -1 || firstPartialNl >= bytesRead) {
      return null;
    }
    let pos = firstPartialNl + 1;
    let narrowed = false;
    while (pos < bytesRead) {
      const nl = chunk.indexOf(0x0a, pos);
      if (nl === -1 || nl >= bytesRead) {
        break;
      }
      if (nl > pos && chunk[nl - 1] === 0x0d) {
        return null;
      }
      const firstByte = chunk[pos];
      if (firstByte !== undefined && firstByte !== 0x23 && firstByte !== 0x5e) {
        const nameStart = findPackedRefNameStart(chunk, pos, nl);
        if (nameStart !== -1) {
          const cmp = Buffer.compare(
            chunk.subarray(nameStart, nl),
            targetBytes,
          );
          if (cmp === 0) {
            return true;
          }
          const absStart = mid + pos;
          const absEnd = mid + nl + 1;
          if (cmp < 0) {
            if (absEnd <= lo) {
              break;
            }
            lo = absEnd;
          } else {
            if (absStart >= hi) {
              break;
            }
            hi = absStart;
          }
          narrowed = true;
          break;
        }
      }
      pos = nl + 1;
    }
    if (!narrowed) {
      break;
    }
  }

  const remaining = hi - lo;
  if (remaining <= 0) {
    return false;
  }
  if (remaining > SMALL_PACKED_REFS_BYTES) {
    return null;
  }
  const windowBuf = readExactBytesSync(fd, remaining, lo);
  if (!windowBuf) {
    return null;
  }
  return scanPackedRefsWindow(windowBuf, windowBuf.length, targetBytes);
}

function queryPackedRefsSync(
  commonDir: string,
  refs: readonly string[],
):
  | { missing: true }
  | { missing: false; results: Array<boolean | null> }
  | null {
  const packedRefsPath = path.join(commonDir, 'packed-refs');
  const fd = openNoFollowReadOnlySync(packedRefsPath);
  if (fd === null) {
    try {
      fs.lstatSync(packedRefsPath);
      return null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? { missing: true } : null;
    }
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return null;
    }
    // A small packed-refs fits in one read; scanning that single buffer for
    // every target avoids re-reading the whole file once per ref.
    if (stat.size > 0 && stat.size <= SMALL_PACKED_REFS_BYTES) {
      const full = readExactBytesSync(fd, stat.size, 0);
      if (!full) {
        return null;
      }
      return {
        missing: false,
        results: refs.map((ref) =>
          scanPackedRefsWindow(full, full.length, Buffer.from(ref, 'utf8')),
        ),
      };
    }
    const results = refs.map((ref) =>
      lookupPackedRefWithFd(fd, stat.size, ref),
    );
    return { missing: false, results };
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close errors.
    }
  }
}

function findGitDirsSync(
  startDir: string,
):
  | { kind: 'found'; gitDir: string; commonDir: string }
  | { kind: 'none' }
  | { kind: 'fallback' } {
  let startDev: number;
  try {
    startDev = fs.statSync(startDir).dev;
  } catch {
    return { kind: 'fallback' };
  }
  let currentDir = startDir;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
    if (depth > 0) {
      let curDev: number;
      try {
        curDev = fs.statSync(currentDir).dev;
      } catch {
        return { kind: 'fallback' };
      }
      if (curDev !== startDev) {
        // Without GIT_DISCOVERY_ACROSS_FILESYSTEM (guarded above), git stops
        // discovery at filesystem mount boundaries and treats cwd as non-git.
        return { kind: 'none' };
      }
    }
    const dotGit = path.join(currentDir, '.git');
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(dotGit);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return { kind: 'fallback' };
      }
      if (
        fs.existsSync(path.join(currentDir, 'HEAD')) &&
        (hasGitStoreSync(currentDir) ||
          fs.existsSync(path.join(currentDir, 'reftable')))
      ) {
        return { kind: 'fallback' };
      }
      const parentDir = path.dirname(currentDir);
      if (parentDir === currentDir) {
        return { kind: 'none' };
      }
      currentDir = parentDir;
      continue;
    }

    if (stat.isSymbolicLink()) {
      return { kind: 'fallback' };
    }
    if (stat.isDirectory()) {
      const commonDir = resolveRealGitCommonDirSync(dotGit);
      if (!commonDir) {
        return { kind: 'fallback' };
      }
      return { kind: 'found', gitDir: dotGit, commonDir };
    }
    if (stat.isFile()) {
      const line = readFirstLineNoFollowSync(dotGit);
      if (line === null || hasInvalidGitFileChar(line)) {
        return { kind: 'fallback' };
      }
      // git writes exactly `gitdir: <path>`; padding around the path makes
      // rev-parse fail, so accept only the canonical single-space form.
      const match = /^gitdir: (.+)$/.exec(line);
      if (!match?.[1]) {
        return { kind: 'fallback' };
      }
      const candidate = path.resolve(currentDir, match[1]);
      let targetStat: fs.Stats;
      try {
        targetStat = fs.lstatSync(candidate);
      } catch {
        return { kind: 'fallback' };
      }
      if (!targetStat.isDirectory()) {
        return { kind: 'fallback' };
      }
      const commonDir = resolveRealGitCommonDirSync(candidate);
      if (!commonDir) {
        return { kind: 'fallback' };
      }
      return { kind: 'found', gitDir: candidate, commonDir };
    }
    return { kind: 'fallback' };
  }
  return { kind: 'fallback' };
}

/**
 * Synchronous, subprocess-free fast path for `getGitBranch(cwd)` matching
 * `git rev-parse --abbrev-ref HEAD`. Returns `{ resolved: false }` for edge
 * cases (env overrides, bare repos, symlinks, non-branch symrefs, ambiguous
 * tags, reftable, or mocked/non-existent paths) so the caller falls back to
 * `git`.
 */
export function readGitBranchFast(cwd: string): FastGitBranchResult {
  for (const key of GIT_OVERRIDE_ENV_VARS) {
    if (process.env[key] !== undefined) {
      return { resolved: false };
    }
  }
  if (!cwd) {
    return { resolved: false };
  }
  let resolvedCwd: string;
  try {
    resolvedCwd = fs.realpathSync.native(cwd);
  } catch {
    resolvedCwd = path.resolve(cwd);
  }
  if (typeof resolvedCwd !== 'string' || resolvedCwd.length === 0) {
    return { resolved: false };
  }
  if (!isDirectorySync(resolvedCwd)) {
    return { resolved: false };
  }

  const located = findGitDirsSync(resolvedCwd);
  if (located.kind === 'fallback') {
    return { resolved: false };
  }
  if (located.kind === 'none') {
    return { resolved: true, branch: undefined };
  }

  const { gitDir, commonDir } = located;
  const headLine = readFirstLineNoFollowSync(path.join(gitDir, 'HEAD'));
  if (headLine === null) {
    return { resolved: false };
  }
  const trimmed = headLine.trimEnd();
  if (GIT_SHA_RE.test(trimmed)) {
    return { resolved: true, branch: 'HEAD' };
  }
  if (!trimmed.startsWith('ref:')) {
    return { resolved: false };
  }
  const target = trimmed.slice(4).trim();
  const headsPrefix = 'refs/heads/';
  if (!target.startsWith(headsPrefix)) {
    return { resolved: false };
  }
  const branch = target.slice(headsPrefix.length);
  if (!isValidBranchRefName(branch)) {
    return { resolved: false };
  }

  // Defer to `git` when a colliding ref file in a higher-precedence or
  // rev-parse DWIM namespace could make `--abbrev-ref` emit `heads/<branch>`.
  // Use regular-file checks so a namespace directory like `refs/tags/release/`
  // (from tag `release/v1`) does not falsely force a subprocess fallback on
  // branch `release`.
  if (
    isRegularFileSync(path.join(commonDir, 'refs', 'tags', branch)) ||
    isRegularFileSync(path.join(commonDir, 'refs', 'remotes', branch)) ||
    isRegularFileSync(
      path.join(commonDir, 'refs', 'remotes', branch, 'HEAD'),
    ) ||
    isRegularFileSync(path.join(commonDir, 'refs', branch)) ||
    isRegularFileSync(path.join(gitDir, branch)) ||
    // Per-worktree refs (refs/worktree/*, refs/bisect/*, refs/rewritten/*) are
    // always loose under the worktree gitdir and never packed. In the main
    // worktree gitDir === commonDir, so this repeats the check above.
    isRegularFileSync(path.join(gitDir, 'refs', branch))
  ) {
    return { resolved: false };
  }

  const tagRef = `refs/tags/${branch}`;
  const remoteRef = `refs/remotes/${branch}`;
  const remoteHeadRef = `refs/remotes/${branch}/HEAD`;
  const directRef = `refs/${branch}`;
  const looseBranchPath = path.join(commonDir, 'refs', 'heads', branch);
  let looseBranchState: 'missing' | 'valid' | 'fallback' = 'fallback';
  let looseBranchStat: fs.Stats | null = null;
  try {
    looseBranchStat = fs.lstatSync(looseBranchPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    looseBranchState =
      code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'fallback';
  }
  if (looseBranchStat !== null) {
    if (!looseBranchStat.isFile()) {
      looseBranchState = 'fallback';
    } else {
      const looseLine = readFirstLineNoFollowSync(looseBranchPath);
      looseBranchState =
        looseLine !== null && GIT_SHA_RE.test(looseLine.trimEnd())
          ? 'valid'
          : 'fallback';
    }
  }
  if (looseBranchState === 'fallback') {
    return { resolved: false };
  }
  if (looseBranchState === 'valid') {
    const packed = queryPackedRefsSync(commonDir, [
      tagRef,
      remoteRef,
      remoteHeadRef,
      directRef,
    ]);
    if (!packed) {
      return { resolved: false };
    }
    if (packed.missing || packed.results.every((hit) => hit === false)) {
      return { resolved: true, branch };
    }
    return { resolved: false };
  }

  const packed = queryPackedRefsSync(commonDir, [
    target,
    tagRef,
    remoteRef,
    remoteHeadRef,
    directRef,
  ]);
  if (!packed) {
    return { resolved: false };
  }
  if (packed.missing) {
    // Unborn branch: `git rev-parse --abbrev-ref HEAD` exits 128 -> undefined.
    return { resolved: true, branch: undefined };
  }
  const [
    hasPackedBranch,
    hasPackedTag,
    hasPackedRemote,
    hasPackedRemoteHead,
    hasPackedDirect,
  ] = packed.results;
  if (hasPackedBranch === false) {
    return { resolved: true, branch: undefined };
  }
  if (
    hasPackedBranch === true &&
    hasPackedTag === false &&
    hasPackedRemote === false &&
    hasPackedRemoteHead === false &&
    hasPackedDirect === false
  ) {
    return { resolved: true, branch };
  }
  return { resolved: false };
}
