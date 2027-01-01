/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import { findGitRoot, NO_EXEC_CONFIG } from './gitUtils.js';
import { runGit } from './git-branches.js';
import { isLazyWorktree } from './lazy-worktree-paths.js';
import { openNoFollowWithParentIdentity } from './no-follow-open.js';

export const GITHUB_PR_TEMPLATE_MAX_BYTES = 16 * 1024;

export const GITHUB_PR_TEMPLATE_CANDIDATES = [
  '.github/pull_request_template.md',
  '.github/PULL_REQUEST_TEMPLATE.md',
  'pull_request_template.md',
  'PULL_REQUEST_TEMPLATE.md',
  'docs/pull_request_template.md',
  'docs/PULL_REQUEST_TEMPLATE.md',
] as const;

function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
  const end = buf.length;
  let i = end - 1;
  while (i >= 0 && end - i <= 3 && (buf[i]! & 0xc0) === 0x80) i--;
  if (i < 0) return buf;
  const lead = buf[i]!;
  const expected =
    (lead & 0x80) === 0
      ? 1
      : (lead & 0xe0) === 0xc0
        ? 2
        : (lead & 0xf0) === 0xe0
          ? 3
          : (lead & 0xf8) === 0xf0
            ? 4
            : 1;
  return end - i < expected ? buf.subarray(0, i) : buf;
}

function isWithinRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function readCommittedGitHubPullRequestTemplate(
  realRoot: string,
  candidate: string,
): Promise<string | null> {
  try {
    const inIndex = await runGit(realRoot, [
      ...NO_EXEC_CONFIG,
      'ls-files',
      '--error-unmatch',
      '--',
      candidate,
    ])
      .then(() => true)
      .catch(() => false);
    if (!inIndex) return null;
    const worktreeDeleted = await runGit(realRoot, [
      ...NO_EXEC_CONFIG,
      'ls-files',
      '--deleted',
      '--error-unmatch',
      '--',
      candidate,
    ])
      .then(() => true)
      .catch(() => false);
    if (worktreeDeleted) return null;
    const listing = await runGit(realRoot, [
      ...NO_EXEC_CONFIG,
      'ls-tree',
      '-z',
      'HEAD',
      '--',
      candidate,
    ]);
    const entry = listing.split('\0')[0];
    if (!entry) return null;
    const [mode, type] = entry.split('\t')[0]!.split(' ');
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) {
      return null;
    }
    let blob: string;
    try {
      blob = await runGit(
        realRoot,
        [...NO_EXEC_CONFIG, 'show', `HEAD:${candidate}`],
        undefined,
        GITHUB_PR_TEMPLATE_MAX_BYTES,
      );
    } catch (error) {
      const partial = (error as { stdout?: unknown }).stdout;
      if (
        (error as { code?: unknown }).code !==
          'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ||
        typeof partial !== 'string'
      ) {
        return null;
      }
      blob = partial;
    }
    const raw = Buffer.from(blob, 'utf8');
    const slice = trimIncompleteUtf8Tail(
      raw.subarray(0, GITHUB_PR_TEMPLATE_MAX_BYTES),
    );
    const text = slice.toString('utf8');
    return text.trim().length > 0 ? text.trimEnd() : null;
  } catch {
    return null;
  }
}

export async function readGitHubPullRequestTemplate(
  cwd: string,
): Promise<string | null> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return null;
  let realRoot: string;
  try {
    realRoot = await fsPromises.realpath(gitRoot);
  } catch {
    return null;
  }
  const lazy = await isLazyWorktree(realRoot);

  for (const candidate of GITHUB_PR_TEMPLATE_CANDIDATES) {
    const parts = candidate.split('/');
    let dir = realRoot;
    let dirOk = true;
    let dirMissing = false;
    for (let i = 0; i < parts.length - 1; i++) {
      dir = path.join(dir, parts[i]!);
      try {
        const st = await fsPromises.lstat(dir);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          dirOk = false;
          break;
        }
        if (!isWithinRoot(realRoot, await fsPromises.realpath(dir))) {
          dirOk = false;
          break;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          dirMissing = true;
        }
        dirOk = false;
        break;
      }
    }
    if (!dirOk) {
      if (dirMissing && lazy) {
        const committed = await readCommittedGitHubPullRequestTemplate(
          realRoot,
          candidate,
        );
        if (committed !== null) return committed;
      }
      continue;
    }

    const target = path.join(dir, parts[parts.length - 1]!);
    if (!isWithinRoot(realRoot, target)) continue;

    let fh: fsPromises.FileHandle;
    try {
      fh = await openNoFollowWithParentIdentity(target, {
        nonBlocking: true,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT' && lazy) {
        const committed = await readCommittedGitHubPullRequestTemplate(
          realRoot,
          candidate,
        );
        if (committed !== null) return committed;
      }
      continue;
    }

    let content: string | null = null;
    try {
      if ((await fh.stat()).isFile()) {
        const buf = Buffer.allocUnsafe(GITHUB_PR_TEMPLATE_MAX_BYTES + 1);
        let readTotal = 0;
        while (readTotal < buf.length) {
          const { bytesRead } = await fh.read(
            buf,
            readTotal,
            buf.length - readTotal,
            readTotal,
          );
          if (bytesRead === 0) break;
          readTotal += bytesRead;
        }
        const slice =
          readTotal > GITHUB_PR_TEMPLATE_MAX_BYTES
            ? trimIncompleteUtf8Tail(
                buf.subarray(0, GITHUB_PR_TEMPLATE_MAX_BYTES),
              )
            : buf.subarray(0, readTotal);
        const text = slice.toString('utf8');
        if (text.trim().length > 0) content = text.trimEnd();
      }
    } catch {
      content = null;
    } finally {
      await fh.close().catch(() => {});
    }
    if (content !== null) return content;
  }

  return null;
}
