/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { atomicWriteJSON } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { isNodeError } from '@qwen-code/qwen-code-core/utils/errors.js';
import type { PrReviewGuide } from '@qwen-code/qwen-code-core/utils/github-pr-review-guide.js';
import { isDaemonGitHubPrReviewGuide } from '@qwen-code/sdk/daemon';

export const PR_REVIEW_GUIDE_STORE_SUBDIR = path.join(
  'serve',
  'pr-review-guides',
);
export const PR_REVIEW_GUIDE_MAX_HEADS_PER_PR = 3;
export const PR_REVIEW_GUIDE_MAX_PERSISTED_FILES = 200;

// Serialize read-modify-write cycles per PR cache file so two concurrent
// generations for different headShas cannot overwrite each other's snapshot.
const cacheWriteQueues = new Map<string, Promise<void>>();

function enqueueCacheWrite<T>(
  filePath: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = cacheWriteQueues.get(filePath) ?? Promise.resolve();
  const result = previous.catch(() => undefined).then(task);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  cacheWriteQueues.set(filePath, tail);
  void tail.then(() => {
    if (cacheWriteQueues.get(filePath) === tail) {
      cacheWriteQueues.delete(filePath);
    }
  });
  return result;
}

export interface PrReviewGuideCacheKey {
  workspaceId: string;
  host: string;
  repo: string;
  prNumber: number;
}

interface PersistedPrReviewGuideRecord {
  v: 1;
  workspaceId: string;
  host: string;
  repo: string;
  prNumber: number;
  latestHeadSha: string;
  updatedAt: number;
  guides: Record<string, PrReviewGuide>;
}

export type ReadCachedPrReviewGuideResult =
  | { status: 'ready'; stale: false; guide: PrReviewGuide }
  | { status: 'stale'; stale: true; guide: PrReviewGuide }
  | { status: 'empty'; stale: false; guide: null };

export function normalizeReviewGuideCacheKey(
  key: PrReviewGuideCacheKey,
): PrReviewGuideCacheKey {
  return {
    workspaceId: key.workspaceId,
    host: key.host.trim().toLowerCase(),
    repo: key.repo.trim().toLowerCase(),
    prNumber: key.prNumber,
  };
}

export function reviewGuideCacheFileName(key: PrReviewGuideCacheKey): string {
  const norm = normalizeReviewGuideCacheKey(key);
  const digest = createHash('sha256')
    .update(
      `${norm.workspaceId}\u0000${norm.host}\u0000${norm.repo}\u0000${norm.prNumber}`,
    )
    .digest('hex');
  return `${digest}.json`;
}

export function reviewGuideStoreDir(sessionRuntimeBaseDir: string): string {
  return path.join(sessionRuntimeBaseDir, PR_REVIEW_GUIDE_STORE_SUBDIR);
}

function isPersistedRecord(
  value: unknown,
): value is PersistedPrReviewGuideRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (
    obj['v'] !== 1 ||
    typeof obj['workspaceId'] !== 'string' ||
    typeof obj['host'] !== 'string' ||
    typeof obj['repo'] !== 'string' ||
    typeof obj['prNumber'] !== 'number' ||
    typeof obj['latestHeadSha'] !== 'string' ||
    typeof obj['updatedAt'] !== 'number' ||
    typeof obj['guides'] !== 'object' ||
    obj['guides'] === null ||
    Array.isArray(obj['guides'])
  ) {
    return false;
  }
  return true;
}

async function readRecordFile(
  filePath: string,
  expectedKey: PrReviewGuideCacheKey,
): Promise<PersistedPrReviewGuideRecord | null> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPersistedRecord(parsed)) return null;
  const norm = normalizeReviewGuideCacheKey(expectedKey);
  if (
    parsed.workspaceId !== norm.workspaceId ||
    parsed.host !== norm.host ||
    parsed.repo !== norm.repo ||
    parsed.prNumber !== norm.prNumber
  ) {
    return null;
  }
  return parsed;
}

export async function readCachedPrReviewGuide(
  sessionRuntimeBaseDir: string,
  key: PrReviewGuideCacheKey,
  currentHeadSha?: string,
): Promise<ReadCachedPrReviewGuideResult> {
  const filePath = path.join(
    reviewGuideStoreDir(sessionRuntimeBaseDir),
    reviewGuideCacheFileName(key),
  );
  const record = await readRecordFile(filePath, key);
  if (!record) {
    return { status: 'empty', stale: false, guide: null };
  }

  const normalizedHead = currentHeadSha?.trim().toLowerCase();
  if (normalizedHead) {
    // Older writers could persist multiple casings of the same commit.
    let exact: PrReviewGuide | undefined;
    for (const [sha, guide] of Object.entries(record.guides)) {
      if (
        sha.trim().toLowerCase() === normalizedHead &&
        isDaemonGitHubPrReviewGuide(guide) &&
        (!exact || guide.generatedAt > exact.generatedAt)
      ) {
        exact = guide;
      }
    }
    if (exact) {
      return { status: 'ready', stale: false, guide: exact };
    }
    const latest = record.guides[record.latestHeadSha];
    if (latest && isDaemonGitHubPrReviewGuide(latest)) {
      return { status: 'stale', stale: true, guide: latest };
    }
    return { status: 'empty', stale: false, guide: null };
  }

  const latest = record.guides[record.latestHeadSha];
  if (latest && isDaemonGitHubPrReviewGuide(latest)) {
    return { status: 'ready', stale: false, guide: latest };
  }
  return { status: 'empty', stale: false, guide: null };
}

async function ensurePrivateDir(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true, mode: 0o700 });
  try {
    await fs.chmod(dirPath, 0o700);
  } catch (err) {
    if (
      !isNodeError(err) ||
      (err.code !== 'ENOSYS' && err.code !== 'ENOTSUP')
    ) {
      throw err;
    }
  }
}

async function pruneOldGuideFiles(
  dirPath: string,
  maxFiles: number,
  keepFileName: string,
): Promise<void> {
  let entries: string[];
  try {
    entries = (await fs.readdir(dirPath)).filter((name) =>
      name.endsWith('.json'),
    );
  } catch {
    return;
  }
  if (entries.length <= maxFiles) return;

  const stats = await Promise.all(
    entries.map(async (name) => {
      try {
        const st = await fs.stat(path.join(dirPath, name));
        return { name, mtimeMs: st.mtimeMs };
      } catch {
        return { name, mtimeMs: 0 };
      }
    }),
  );
  stats.sort((a, b) => a.mtimeMs - b.mtimeMs);

  let toDelete = stats.length - maxFiles;
  for (const item of stats) {
    if (toDelete <= 0) break;
    if (item.name === keepFileName) continue;
    try {
      await fs.unlink(path.join(dirPath, item.name));
      toDelete -= 1;
    } catch {
      // Ignore concurrent cleanup races.
    }
  }
}

export function writeCachedPrReviewGuide(
  sessionRuntimeBaseDir: string,
  key: PrReviewGuideCacheKey,
  guide: PrReviewGuide,
  options?: {
    assertCanCommit?: () => void;
    maxHeadsPerPr?: number;
    maxFiles?: number;
    now?: () => number;
  },
): Promise<void> {
  const dirPath = reviewGuideStoreDir(sessionRuntimeBaseDir);
  const norm = normalizeReviewGuideCacheKey(key);
  const fileName = reviewGuideCacheFileName(norm);
  const filePath = path.join(dirPath, fileName);

  return enqueueCacheWrite(filePath, async () => {
    await ensurePrivateDir(dirPath);
    const existing = await readRecordFile(filePath, norm);

    const nextGuides: Record<string, PrReviewGuide> = {};
    if (existing) {
      const normalizedIncoming = guide.headSha.trim().toLowerCase();
      for (const [sha, entry] of Object.entries(existing.guides)) {
        if (
          sha.trim().toLowerCase() !== normalizedIncoming &&
          isDaemonGitHubPrReviewGuide(entry)
        ) {
          nextGuides[sha] = entry;
        }
      }
    }
    nextGuides[guide.headSha] = guide;

    const maxHeads = Math.max(
      1,
      options?.maxHeadsPerPr ?? PR_REVIEW_GUIDE_MAX_HEADS_PER_PR,
    );
    const sortedEntries = Object.entries(nextGuides).sort(([, a], [, b]) => {
      if (a.headSha === guide.headSha) return 1;
      if (b.headSha === guide.headSha) return -1;
      return a.generatedAt.localeCompare(b.generatedAt);
    });
    const boundedGuides: Record<string, PrReviewGuide> = {};
    for (const [sha, entry] of sortedEntries.slice(-maxHeads)) {
      boundedGuides[sha] = entry;
    }

    // Choose the newest generatedAt as latestHeadSha so an out-of-order write
    // from an older-head generation finishing late cannot regress the pointer.
    let latestHeadSha = guide.headSha;
    let latestGeneratedAt = guide.generatedAt;
    for (const [sha, entry] of Object.entries(boundedGuides)) {
      if (entry.generatedAt > latestGeneratedAt) {
        latestGeneratedAt = entry.generatedAt;
        latestHeadSha = sha;
      }
    }

    const record: PersistedPrReviewGuideRecord = {
      v: 1,
      workspaceId: norm.workspaceId,
      host: norm.host,
      repo: norm.repo,
      prNumber: norm.prNumber,
      latestHeadSha,
      updatedAt: (options?.now ?? Date.now)(),
      guides: boundedGuides,
    };

    await atomicWriteJSON(filePath, record, {
      mode: 0o600,
      forceMode: true,
      noFollow: true,
      ...(options?.assertCanCommit
        ? { assertCanCommit: options.assertCanCommit }
        : {}),
    });

    await pruneOldGuideFiles(
      dirPath,
      Math.max(1, options?.maxFiles ?? PR_REVIEW_GUIDE_MAX_PERSISTED_FILES),
      fileName,
    );
  });
}
