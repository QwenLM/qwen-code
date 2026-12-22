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
  title?: string;
  workspaceCwd?: string;
  triggeredByPrNumbers: number[];
  sharedFiles: string[];
  batchStatus?: 'pending' | 'failed' | 'auto_merged';
}

export interface PostMergeCascadeSummary {
  mergedPrNumbers: number[];
  affectedSiblings: PostMergeAffectedSibling[];
}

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

export function formatCollisionSharedFilesPreview(
  sharedFiles: readonly string[],
  totalCount?: number,
): string {
  const labels = sharedFiles
    .slice(0, MAX_COLLISION_SHARED_FILES_PREVIEW)
    .map((p) => p.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop()!)
    .filter(Boolean);
  if (labels.length === 0) return '';
  const extra = Math.max(0, (totalCount ?? sharedFiles.length) - labels.length);
  return extra > 0 ? `${labels.join(', ')} (+${extra})` : labels.join(', ');
}

// Head-mismatch rejections also carry HTTP 409, so they must be excluded here
// rather than by omitting them from the collision phrases below.
const NON_COLLISION_FAILURE_RE =
  /draft|no longer open|not allowed|head sha changed|expected head sha is missing|head branch was modified|head commit changed|verification|protected branch|required status check|required review|approving review/i;
const COLLISION_FAILURE_RE =
  /conflict|dirty|behind|out of date|out-of-date|not mergeable|cannot be cleanly|base branch was modified|\b409\b/i;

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
  isKnownConflictOrStale = false,
): string | undefined {
  if (mergedTargets.length === 0) return undefined;
  if (
    !isKnownConflictOrStale &&
    (NON_COLLISION_FAILURE_RE.test(failureReason) ||
      !COLLISION_FAILURE_RE.test(failureReason))
  ) {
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
  title?: string;
  workspaceCwd?: string;
  triggeredBy: Set<number>;
  sharedFiles: Set<string>;
  batchStatus?: 'pending' | 'failed' | 'auto_merged';
}

export function findPostMergeAffectedSiblings(
  results: readonly BatchMergeItemResult[],
  allOpenItems: readonly ClassifiedFleetPr[],
): PostMergeCascadeSummary {
  const mergedResults = results.filter((item) => item.status === 'merged');
  if (mergedResults.length === 0) {
    return { mergedPrNumbers: [], affectedSiblings: [] };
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
  const mergedPrNumbers: number[] = [];
  const mergedEntries: Array<{
    key: string;
    prNumber: number;
    collision?: BatchMergeCollisionInfo;
  }> = [];

  for (const result of mergedResults) {
    const key = canonicalizeAuditPrKey(
      result.target.prKey,
      result.target.prUrl,
    );
    if (!key) continue;
    mergedKeySet.add(key);
    if (!mergedPrNumbers.includes(result.target.prNumber)) {
      mergedPrNumbers.push(result.target.prNumber);
    }
    const collision = result.target.collision ?? openCollisionByKey.get(key);
    mergedEntries.push({
      key,
      prNumber: result.target.prNumber,
      ...(collision ? { collision } : {}),
    });
  }

  const affectedMap = new Map<string, AffectedAccumulator>();
  const record = (
    siblingKey: string,
    triggerPr: number,
    files: readonly string[],
  ) => {
    if (mergedKeySet.has(siblingKey)) return;
    const openItem = openByKey.get(siblingKey);
    const batchResult = resultByKey.get(siblingKey);
    if (
      batchResult?.status === 'failed' &&
      batchResult.reason?.startsWith('PR is no longer open')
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
      const title = openItem?.title ?? batchResult?.target.title;
      const workspaceCwd =
        openItem?.workspaceCwd ?? batchResult?.target.workspaceCwd;
      const batchStatus =
        batchResult &&
        batchResult.status !== 'merged' &&
        batchResult.status !== 'running'
          ? batchResult.status
          : undefined;
      acc = {
        prKey: openItem?.prKey ?? batchResult!.target.prKey,
        prNumber,
        ...(repo ? { repo } : {}),
        ...(title ? { title } : {}),
        ...(workspaceCwd ? { workspaceCwd } : {}),
        triggeredBy: new Set<number>(),
        sharedFiles: new Set<string>(),
        ...(batchStatus ? { batchStatus } : {}),
      };
      affectedMap.set(siblingKey, acc);
    }
    acc.triggeredBy.add(triggerPr);
    for (const file of files) {
      const trimmed = file.trim();
      if (trimmed) acc.sharedFiles.add(trimmed);
    }
  };

  for (const merged of mergedEntries) {
    for (const sibKey of merged.collision?.siblingPrKeys ?? []) {
      record(
        sibKey,
        merged.prNumber,
        openByKey.get(sibKey)?.collisionGroup?.sharedFiles ??
          merged.collision!.sharedFiles,
      );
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
        record(
          openKey,
          merged.prNumber,
          openByKey.get(openKey)?.collisionGroup?.sharedFiles ??
            openCollision.sharedFiles,
        );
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
        record(
          resultKey,
          merged.prNumber,
          openByKey.get(resultKey)?.collisionGroup?.sharedFiles ??
            result.target.collision?.sharedFiles ??
            merged.collision?.sharedFiles ??
            [],
        );
      }
    }
  }

  const affectedSiblings: PostMergeAffectedSibling[] = [...affectedMap.values()]
    .map((entry) => ({
      prKey: entry.prKey,
      prNumber: entry.prNumber,
      ...(entry.repo ? { repo: entry.repo } : {}),
      ...(entry.title ? { title: entry.title } : {}),
      ...(entry.workspaceCwd ? { workspaceCwd: entry.workspaceCwd } : {}),
      triggeredByPrNumbers: [...entry.triggeredBy].sort((a, b) => a - b),
      sharedFiles: [...entry.sharedFiles],
      ...(entry.batchStatus ? { batchStatus: entry.batchStatus } : {}),
    }))
    .sort((a, b) => a.prNumber - b.prNumber || a.prKey.localeCompare(b.prKey));

  return { mergedPrNumbers, affectedSiblings };
}
