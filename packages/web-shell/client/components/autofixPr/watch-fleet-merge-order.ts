/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  canonicalizeAuditPrKey,
  derivePrNumberFromAuditKey,
} from './watch-fleet-audit';
import type {
  BatchMergeItemResult,
  BatchMergeTarget,
} from './watch-fleet-batch-merge';
import type { ClassifiedFleetPr } from './watch-fleet-model';

export const MAX_COLLISION_SHARED_FILES_PREVIEW = 3;
export { derivePrNumberFromAuditKey as derivePrNumberFromKey };

export interface BatchMergeCollisionInfo {
  collisionGroupId: string;
  collisionSize: number;
  sharedFiles: string[];
  sharedFileCount: number;
  siblingPrKeys: string[];
}

export interface OrderedBatchMergeTarget {
  item: ClassifiedFleetPr;
  collision?: BatchMergeCollisionInfo;
}

export interface BatchMergeOrderOptions {
  collisionSafeFirst?: boolean;
}

export interface PostMergeAffectedSibling {
  prKey: string;
  prNumber: number;
  repo?: string;
  sharedFiles: string[];
  sharedFileCount: number;
}

export interface PostMergeCascadeSummary {
  affectedSiblings: PostMergeAffectedSibling[];
}

/**
 * How a merge failure's cause was determined. Structured daemon error codes
 * are authoritative; 'prose' is the fail-closed fallback for unstructured errors.
 */
export type MergeFailureSignal =
  | 'collision'
  | 'stale'
  | 'head_mismatch'
  | 'other'
  | 'prose';

export function extractBatchMergeCollisionInfo(
  item: Pick<ClassifiedFleetPr, 'prKey' | 'prUrl' | 'collisionGroup'>,
): BatchMergeCollisionInfo | undefined {
  const group = item.collisionGroup;
  if (!group) return undefined;

  const selfKey = canonicalizeAuditPrKey(item.prKey, item.prUrl);
  const members = new Set<string>();
  if (selfKey) members.add(selfKey);
  for (const rawKey of group.prKeys) {
    const normalized = canonicalizeAuditPrKey(rawKey);
    if (normalized) members.add(normalized);
  }

  const siblingPrKeys = [...members].filter((key) => key !== selfKey).sort();
  if (siblingPrKeys.length === 0) return undefined;

  const sortedMembers = [...members].sort();
  const uniqueSharedFiles = [
    ...new Set(group.sharedFiles.map((f) => f.trim()).filter(Boolean)),
  ];

  return {
    collisionGroupId: sortedMembers.join(','),
    collisionSize: sortedMembers.length,
    sharedFiles: uniqueSharedFiles.slice(0, MAX_COLLISION_SHARED_FILES_PREVIEW),
    sharedFileCount: uniqueSharedFiles.length,
    siblingPrKeys,
  };
}

function compareCollisionInfo(
  a: BatchMergeCollisionInfo | undefined,
  b: BatchMergeCollisionInfo | undefined,
  indexA: number,
  indexB: number,
): number {
  const hasDiff = (a ? 1 : 0) - (b ? 1 : 0);
  if (hasDiff !== 0) return hasDiff;
  if (a && b) {
    if (a.collisionSize !== b.collisionSize) {
      return a.collisionSize - b.collisionSize;
    }
    const fileDiff =
      (a.sharedFileCount ?? a.sharedFiles.length) -
      (b.sharedFileCount ?? b.sharedFiles.length);
    if (fileDiff !== 0) return fileDiff;
  }
  return indexA - indexB;
}

export function annotateAndOrderBatchMergeTargets(
  items: readonly ClassifiedFleetPr[],
  options: BatchMergeOrderOptions = {},
): OrderedBatchMergeTarget[] {
  const indexed = items.map((item, index) => ({
    item,
    collision: extractBatchMergeCollisionInfo(item),
    index,
  }));
  if (options.collisionSafeFirst ?? true) {
    indexed.sort((a, b) =>
      compareCollisionInfo(a.collision, b.collision, a.index, b.index),
    );
  }
  return indexed.map(({ item, collision }) =>
    collision ? { item, collision } : { item },
  );
}

export function orderBatchMergeTargets(
  targets: readonly BatchMergeTarget[],
  options: BatchMergeOrderOptions = {},
): BatchMergeTarget[] {
  if (!(options.collisionSafeFirst ?? true)) return [...targets];
  return targets
    .map((target, index) => ({ target, index }))
    .sort((a, b) =>
      compareCollisionInfo(
        a.target.collision,
        b.target.collision,
        a.index,
        b.index,
      ),
    )
    .map(({ target }) => target);
}

function sharedFileSegments(file: string): string[] {
  return file
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .split('/')
    .filter(Boolean);
}

function sharedFileLabel(
  segments: readonly string[],
  all: readonly (readonly string[])[],
): string {
  const basename = segments[segments.length - 1]!;
  const repeated =
    all.filter((other) => other[other.length - 1] === basename).length > 1;
  if (!repeated) return basename;
  for (let depth = 2; depth <= segments.length; depth += 1) {
    const candidate = segments.slice(-depth).join('/');
    const collides = all.some(
      (other) =>
        other !== segments &&
        other.slice(-Math.min(depth, other.length)).join('/') === candidate,
    );
    if (!collides) return candidate;
  }
  return segments.join('/');
}

export function formatCollisionSharedFilesPreview(
  sharedFiles: readonly string[],
  totalCount?: number,
): string {
  const selected = sharedFiles
    .slice(0, MAX_COLLISION_SHARED_FILES_PREVIEW)
    .map(sharedFileSegments)
    .filter((segments) => segments.length > 0);
  if (selected.length === 0) return '';
  const labels = selected.map((segments) =>
    sharedFileLabel(segments, selected),
  );
  const extra = Math.max(0, (totalCount ?? sharedFiles.length) - labels.length);
  return extra > 0 ? `${labels.join(', ')} (+${extra})` : labels.join(', ');
}

// Head-mismatch rejections also carry HTTP 409, so they must be excluded here
// rather than by omitting them from the collision phrases below.
const NON_COLLISION_FAILURE_RE =
  /draft|no longer open|not allowed|head sha changed|expected head sha is missing|head branch was modified|head commit changed|verification|protected branch|required status check|required review|approving review/i;
// Only unambiguous multi-word phrases: bare tokens like `409`, `dirty`, or
// `behind` appear in unrelated failures and repository names.
const COLLISION_FAILURE_RE =
  /merge conflict|not mergeable|cannot be cleanly|base branch was modified|out[ -]of[ -]date/i;

function failureIndicatesSiblingConflict(
  failureReason: string,
  failureSignal: MergeFailureSignal | undefined,
): boolean {
  switch (failureSignal) {
    case 'collision':
    case 'stale':
      return true;
    case 'head_mismatch':
    case 'other':
      return false;
    case 'prose':
    case undefined:
      return (
        !NON_COLLISION_FAILURE_RE.test(failureReason) &&
        COLLISION_FAILURE_RE.test(failureReason)
      );
  }
}

function areCollisionsLinked(
  keyA: string | null,
  collisionA: BatchMergeCollisionInfo | undefined,
  keyB: string | null,
  collisionB: BatchMergeCollisionInfo | undefined,
): boolean {
  if (keyA && keyB && keyA === keyB) return false;
  return Boolean(
    (collisionA?.collisionGroupId &&
      collisionA.collisionGroupId === collisionB?.collisionGroupId) ||
      (keyB && collisionA?.siblingPrKeys.includes(keyB)) ||
      (keyA && collisionB?.siblingPrKeys.includes(keyA)),
  );
}

export function findMergedCollisionCause(
  target: BatchMergeTarget,
  mergedTargets: readonly BatchMergeTarget[],
  failureReason: string,
  failureSignal?: MergeFailureSignal,
): string | undefined {
  if (mergedTargets.length === 0) return undefined;
  if (!failureIndicatesSiblingConflict(failureReason, failureSignal)) {
    return undefined;
  }
  const targetKey = canonicalizeAuditPrKey(target.prKey, target.prUrl);
  for (let i = mergedTargets.length - 1; i >= 0; i -= 1) {
    const merged = mergedTargets[i]!;
    const mergedKey = canonicalizeAuditPrKey(merged.prKey, merged.prUrl);
    if (
      areCollisionsLinked(
        targetKey,
        target.collision,
        mergedKey,
        merged.collision,
      )
    ) {
      return merged.prKey;
    }
  }
  return undefined;
}

interface AffectedAccumulator {
  prKey: string;
  prNumber: number;
  repo?: string;
  sharedFiles: Set<string>;
  sharedFileTotal: number;
}

function resolveSharedFiles(
  groupFiles: readonly string[] | undefined,
  collision: BatchMergeCollisionInfo | undefined,
): { files: readonly string[]; total: number } {
  if (groupFiles) {
    const unique = [
      ...new Set(groupFiles.map((file) => file.trim()).filter(Boolean)),
    ];
    if (unique.length > 0) return { files: unique, total: unique.length };
  }
  const files = collision?.sharedFiles ?? [];
  return {
    files,
    total: Math.max(collision?.sharedFileCount ?? 0, files.length),
  };
}

export function findPostMergeAffectedSiblings(
  results: readonly BatchMergeItemResult[],
  allOpenItems: readonly ClassifiedFleetPr[],
): PostMergeCascadeSummary {
  const mergedResults = results.filter((item) => item.status === 'merged');
  if (mergedResults.length === 0) {
    return { affectedSiblings: [] };
  }

  const openByKey = new Map<string, ClassifiedFleetPr>();
  const openCollisionByKey = new Map<string, BatchMergeCollisionInfo>();
  for (const item of allOpenItems) {
    const phase = item.watchEntry?.phase;
    if (phase === 'merged' || phase === 'closed') continue;
    const key = canonicalizeAuditPrKey(item.prKey, item.prUrl);
    if (!key) continue;
    if (!openByKey.has(key)) openByKey.set(key, item);
    const collision = extractBatchMergeCollisionInfo(item);
    if (collision && !openCollisionByKey.has(key)) {
      openCollisionByKey.set(key, collision);
    }
  }

  const resultByKey = new Map<string, BatchMergeItemResult>();
  for (const result of results) {
    const key = canonicalizeAuditPrKey(
      result.target.prKey,
      result.target.prUrl,
    );
    if (key) resultByKey.set(key, result);
  }

  const mergedKeySet = new Set<string>();
  const mergedEntries: Array<{
    key: string;
    collision?: BatchMergeCollisionInfo;
  }> = [];

  for (const result of mergedResults) {
    const key = canonicalizeAuditPrKey(
      result.target.prKey,
      result.target.prUrl,
    );
    if (!key) continue;
    mergedKeySet.add(key);
    const collision = result.target.collision ?? openCollisionByKey.get(key);
    mergedEntries.push({
      key,
      ...(collision ? { collision } : {}),
    });
  }

  const resolveAffectedFiles = (
    siblingKey: string,
    fallbackCollision: BatchMergeCollisionInfo | undefined,
    mergedKey: string,
    mergedCollision: BatchMergeCollisionInfo | undefined,
  ): { files: readonly string[]; total: number } => {
    const openCollision = openCollisionByKey.get(siblingKey);
    const openItem = openByKey.get(siblingKey);
    const openIncludesMerged = Boolean(
      openCollision &&
        (openCollision.siblingPrKeys.includes(mergedKey) ||
          (mergedCollision &&
            openCollision.collisionGroupId ===
              mergedCollision.collisionGroupId)),
    );
    if (openIncludesMerged) {
      return resolveSharedFiles(
        openItem?.collisionGroup?.sharedFiles,
        fallbackCollision ?? openCollision,
      );
    }
    return resolveSharedFiles(undefined, fallbackCollision ?? openCollision);
  };

  const affectedMap = new Map<string, AffectedAccumulator>();
  const record = (
    siblingKey: string,
    files: readonly string[],
    total: number,
  ) => {
    if (mergedKeySet.has(siblingKey)) return;
    const openItem = openByKey.get(siblingKey);
    const batchResult = resultByKey.get(siblingKey);
    if (
      batchResult?.status === 'failed' &&
      batchResult.failureKind === 'pr_closed'
    ) {
      return;
    }
    if (!openItem && !batchResult) return;

    const prNumber =
      openItem?.prNumber ??
      batchResult?.target.prNumber ??
      derivePrNumberFromAuditKey(siblingKey);
    if (!prNumber || !Number.isSafeInteger(prNumber) || prNumber <= 0) return;

    let acc = affectedMap.get(siblingKey);
    if (!acc) {
      const repo = openItem?.repo ?? batchResult?.target.repo;
      acc = {
        prKey: openItem?.prKey ?? batchResult!.target.prKey,
        prNumber,
        ...(repo ? { repo } : {}),
        sharedFiles: new Set<string>(),
        sharedFileTotal: 0,
      };
      affectedMap.set(siblingKey, acc);
    }
    acc.sharedFileTotal = Math.max(acc.sharedFileTotal, total);
    for (const file of files) {
      const trimmed = file.trim();
      if (trimmed) acc.sharedFiles.add(trimmed);
    }
  };

  for (const merged of mergedEntries) {
    for (const sibKey of merged.collision?.siblingPrKeys ?? []) {
      const { files, total } = resolveAffectedFiles(
        sibKey,
        merged.collision,
        merged.key,
        merged.collision,
      );
      record(sibKey, files, total);
    }
    for (const [openKey, openCollision] of openCollisionByKey) {
      if (
        areCollisionsLinked(
          openKey,
          openCollision,
          merged.key,
          merged.collision,
        )
      ) {
        const { files, total } = resolveAffectedFiles(
          openKey,
          merged.collision ?? openCollision,
          merged.key,
          merged.collision,
        );
        record(openKey, files, total);
      }
    }
    for (const [resultKey, result] of resultByKey) {
      if (result.status === 'merged') continue;
      const causeKey = result.affectedByMergedPrKey
        ? canonicalizeAuditPrKey(result.affectedByMergedPrKey)
        : null;
      if (
        causeKey === merged.key ||
        areCollisionsLinked(
          resultKey,
          result.target.collision,
          merged.key,
          merged.collision,
        )
      ) {
        const { files, total } = resolveAffectedFiles(
          resultKey,
          result.target.collision ?? merged.collision,
          merged.key,
          merged.collision,
        );
        record(resultKey, files, total);
      }
    }
  }

  const affectedSiblings: PostMergeAffectedSibling[] = [...affectedMap.values()]
    .map((entry) => ({
      prKey: entry.prKey,
      prNumber: entry.prNumber,
      ...(entry.repo ? { repo: entry.repo } : {}),
      sharedFiles: [...entry.sharedFiles],
      sharedFileCount: Math.max(entry.sharedFileTotal, entry.sharedFiles.size),
    }))
    .sort((a, b) => a.prNumber - b.prNumber || a.prKey.localeCompare(b.prKey));

  return { affectedSiblings };
}
