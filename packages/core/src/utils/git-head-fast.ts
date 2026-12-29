/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export type FastGitHeadCommitResult =
  | { resolved: true; commit: string | undefined }
  | { resolved: false };

const MAX_META_BYTES = 4096;
const MAX_PACKED_REFS_BYTES = 4 * 1024 * 1024;
const MAX_ANCESTOR_DEPTH = 128;
const MAX_SYMREF_DEPTH = 5;
const GIT_OVERRIDE_ENV_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
] as const;
const GIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const UTF8 = new TextDecoder('utf-8', { fatal: true });

function isNoEntry(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function hasControlChar(value: string, allowSpace: boolean): boolean {
  const floor = allowSpace ? 0x1f : 0x20;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= floor || code === 0x7f) return true;
  }
  return false;
}

function readBoundedFileNoFollowSync(
  filePath: string,
  maxBytes: number,
): Buffer | null | 'enoent' {
  const flags =
    (fs.constants.O_RDONLY ?? 0) |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err) {
    return isNoEntry(err) ? 'enoent' : null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const buf = Buffer.allocUnsafe(stat.size);
    let read = 0;
    while (read < stat.size) {
      const n = fs.readSync(fd, buf, read, stat.size - read, read);
      if (n <= 0) break;
      read += n;
    }
    return read === stat.size ? buf : null;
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

function readFirstLineSync(filePath: string): string | null {
  const buf = readBoundedFileNoFollowSync(filePath, MAX_META_BYTES);
  if (!buf || buf === 'enoent') return null;
  try {
    const nl = buf.indexOf(0x0a);
    let end = nl === -1 ? buf.length : nl;
    if (nl !== -1) {
      for (let i = nl + 1; i < buf.length; i++) {
        const b = buf[i]!;
        if (b !== 0x0a && b !== 0x0d && b !== 0x20 && b !== 0x09) return null;
      }
    }
    if (end > 0 && buf[end - 1] === 0x0d) end -= 1;
    return UTF8.decode(buf.subarray(0, end));
  } catch {
    return null;
  }
}

function isSafeRefName(refName: string): boolean {
  if (
    !refName ||
    refName.length > 1024 ||
    refName.startsWith('/') ||
    refName.endsWith('/') ||
    refName.includes('\\') ||
    refName.includes('//') ||
    refName.includes('..') ||
    hasControlChar(refName, false)
  ) {
    return false;
  }
  return refName.split('/').every((s) => s.length > 0 && s !== '.');
}

function resolveCommonDirSync(gitDir: string): string | null {
  const file = path.join(gitDir, 'commondir');
  try {
    if (!fs.lstatSync(file).isFile()) return null;
  } catch (err) {
    return isNoEntry(err) ? gitDir : null;
  }
  const raw = readFirstLineSync(file);
  if (!raw || raw !== raw.trim() || hasControlChar(raw, true)) return null;
  const dir = path.resolve(gitDir, raw);
  try {
    return fs.lstatSync(dir).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

function findGitDirsSync(
  startDir: string,
): { gitDir: string; commonDir: string } | 'none' | 'fallback' {
  let startDev: number;
  try {
    const st = fs.statSync(startDir);
    if (!st.isDirectory()) return 'fallback';
    startDev = st.dev;
  } catch {
    return 'fallback';
  }
  let dir = startDir;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
    if (depth > 0) {
      try {
        if (fs.statSync(dir).dev !== startDev) return 'none';
      } catch {
        return 'fallback';
      }
    }
    const dotGit = path.join(dir, '.git');
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(dotGit);
    } catch (err) {
      if (!isNoEntry(err)) return 'fallback';
      if (
        fs.existsSync(path.join(dir, 'HEAD')) &&
        (fs.existsSync(path.join(dir, 'objects')) ||
          fs.existsSync(path.join(dir, 'reftable')))
      ) {
        return 'fallback';
      }
      const parent = path.dirname(dir);
      if (parent === dir) return 'none';
      dir = parent;
      continue;
    }
    if (stat.isSymbolicLink()) return 'fallback';
    let gitDir: string | null = null;
    if (stat.isDirectory()) {
      gitDir = dotGit;
    } else if (stat.isFile()) {
      const line = readFirstLineSync(dotGit);
      const match =
        line && !hasControlChar(line, true)
          ? /^gitdir: (.+)$/.exec(line)
          : null;
      if (!match?.[1]) return 'fallback';
      const candidate = path.resolve(dir, match[1]);
      try {
        if (!fs.lstatSync(candidate).isDirectory()) return 'fallback';
      } catch {
        return 'fallback';
      }
      gitDir = candidate;
    }
    if (!gitDir) return 'fallback';
    const commonDir = resolveCommonDirSync(gitDir);
    return commonDir ? { gitDir, commonDir } : 'fallback';
  }
  return 'fallback';
}

function lookupPackedRefSync(
  commonDir: string,
  refName: string,
): FastGitHeadCommitResult {
  const buf = readBoundedFileNoFollowSync(
    path.join(commonDir, 'packed-refs'),
    MAX_PACKED_REFS_BYTES,
  );
  if (buf === 'enoent') return { resolved: true, commit: undefined };
  if (!buf) return { resolved: false };
  try {
    for (const raw of UTF8.decode(buf).split('\n')) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const sp = line.indexOf(' ');
      if (sp === -1) return { resolved: false };
      const oid = line.slice(0, sp);
      if (!GIT_OID_RE.test(oid)) return { resolved: false };
      if (line.slice(sp + 1) === refName) {
        return { resolved: true, commit: oid.toLowerCase() };
      }
    }
    return { resolved: true, commit: undefined };
  } catch {
    return { resolved: false };
  }
}

/**
 * Synchronous, subprocess-free fast path for resolving `HEAD`'s commit SHA.
 * Returns `{ resolved: true, commit: undefined }` for non-git directories and
 * unborn HEADs, and `{ resolved: false }` for reftable, bare, env-overridden,
 * or unreadable repositories so callers can fall back to `git`.
 */
export function readHeadCommitFast(cwd: string): FastGitHeadCommitResult {
  if (!cwd || GIT_OVERRIDE_ENV_VARS.some((k) => process.env[k] !== undefined)) {
    return { resolved: false };
  }
  let resolvedCwd: string;
  try {
    resolvedCwd = fs.realpathSync.native(cwd);
  } catch {
    return { resolved: false };
  }
  const located = findGitDirsSync(resolvedCwd);
  if (located === 'fallback') return { resolved: false };
  if (located === 'none') return { resolved: true, commit: undefined };

  const { gitDir, commonDir } = located;
  if (
    fs.existsSync(path.join(commonDir, 'reftable')) ||
    fs.existsSync(path.join(gitDir, 'reftable'))
  ) {
    return { resolved: false };
  }
  const headLine = readFirstLineSync(path.join(gitDir, 'HEAD'));
  if (headLine === null) return { resolved: false };
  let current = headLine.trimEnd();
  if (GIT_OID_RE.test(current)) {
    return { resolved: true, commit: current.toLowerCase() };
  }

  const dirs = commonDir === gitDir ? [gitDir] : [gitDir, commonDir];
  for (let depth = 0; depth < MAX_SYMREF_DEPTH; depth++) {
    if (!current.startsWith('ref:')) return { resolved: false };
    const refName = current.slice(4).trim();
    if (!isSafeRefName(refName)) return { resolved: false };
    let nextRef: string | undefined;
    for (const dir of dirs) {
      const refPath = path.join(dir, ...refName.split('/'));
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(refPath);
      } catch (err) {
        if (isNoEntry(err)) continue;
        return { resolved: false };
      }
      if (!stat.isFile()) return { resolved: false };
      const line = readFirstLineSync(refPath);
      if (line === null) return { resolved: false };
      const trimmed = line.trimEnd();
      if (GIT_OID_RE.test(trimmed)) {
        return { resolved: true, commit: trimmed.toLowerCase() };
      }
      if (trimmed.startsWith('ref:')) {
        nextRef = trimmed;
        break;
      }
      return { resolved: false };
    }
    if (nextRef !== undefined) {
      current = nextRef;
      continue;
    }
    return lookupPackedRefSync(commonDir, refName);
  }
  return { resolved: false };
}
