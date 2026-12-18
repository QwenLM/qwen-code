/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  AUTO_MEMORY_ARCHIVE_DIRNAME,
  AUTO_MEMORY_PINNED_DIRNAME,
  type ProjectMemoryOwner,
} from './paths.js';
import { buildManagedAutoMemoryIndexDetailed } from './indexer.js';
import {
  scanAutoMemoryIndexDocumentsFromRoot,
  type ScannedAutoMemoryDocument,
} from './scan.js';
import type { AutoMemoryScope } from './types.js';

const debugLogger = createDebugLogger('AUTO_MEMORY_DREAM_COMPACTION');

export const DREAM_OVERSIZED_SOFT_BODY_CHARS = 1_200;
export const DREAM_OVERSIZED_HARD_BODY_CHARS = 2_400;
export const DREAM_PRIORITY_BATCH_LIMIT = 12;
export const DREAM_SOFT_OVERSIZED_TRIGGER_COUNT = 3;
export const DREAM_TOPIC_GROWTH_THRESHOLD = 10;
export const DREAM_PROJECT_FAILURE_BACKOFF_HOURS = 1;
export const DREAM_MAX_CONSECUTIVE_FAILURES = 3;

export type DreamPriorityReason =
  | 'hard_oversized'
  | 'oversized'
  | 'omitted_from_index';

export type DreamCompactionSchedulingReason =
  | 'index_omissions'
  | 'oversized_bodies'
  | 'topic_growth';

export interface DreamLibraryMetrics {
  activeTopics: number;
  totalBodyChars: number;
  indexChars: number;
  omittedTopics: number;
  oversizedTopics: number;
  hardOversizedTopics: number;
}

export interface DreamPriorityCandidate {
  relativePath: string;
  bodyChars: number;
  reasons: DreamPriorityReason[];
}

export interface DreamCompactionPlan {
  metrics: DreamLibraryMetrics;
  fingerprint: string;
  candidates: DreamPriorityCandidate[];
  totalCandidates: number;
  deferredCandidateCount: number;
}

export interface DreamCompactionReport {
  before: DreamLibraryMetrics;
  after: DreamLibraryMetrics;
  shortenedEntries: number;
  mergedEntries: number;
  archivedEntries: number;
  deferredEntries: number;
}

export function isProtectedDreamRelativePath(relativePath: string): boolean {
  const normalized = path.posix
    .normalize(relativePath.replaceAll('\\', '/'))
    .toLowerCase();
  const topLevelDir = normalized.split('/')[0];
  return (
    topLevelDir === AUTO_MEMORY_PINNED_DIRNAME.toLowerCase() ||
    topLevelDir === AUTO_MEMORY_ARCHIVE_DIRNAME.toLowerCase()
  );
}

export function emptyCompactionPlan(): DreamCompactionPlan {
  return {
    metrics: {
      activeTopics: 0,
      totalBodyChars: 0,
      indexChars: 0,
      omittedTopics: 0,
      oversizedTopics: 0,
      hardOversizedTopics: 0,
    },
    fingerprint: createHash('sha256').update('empty').digest('hex'),
    candidates: [],
    totalCandidates: 0,
    deferredCandidateCount: 0,
  };
}

function priorityRank(reasons: readonly DreamPriorityReason[]): number {
  const hasHard = reasons.includes('hard_oversized');
  const hasSoft = reasons.includes('oversized');
  const hasOmitted = reasons.includes('omitted_from_index');
  if (hasHard && hasOmitted) return 5;
  if (hasHard) return 4;
  if (hasSoft && hasOmitted) return 3;
  if (hasSoft) return 2;
  return 1;
}

function computeLibraryFingerprint(
  docs: readonly ScannedAutoMemoryDocument[],
  omittedPaths: ReadonlySet<string>,
): string {
  const hash = createHash('sha256');
  const sorted = [...docs].sort((a, b) =>
    a.relativePath < b.relativePath
      ? -1
      : a.relativePath > b.relativePath
        ? 1
        : 0,
  );
  for (const doc of sorted) {
    hash.update(doc.relativePath);
    hash.update('\0');
    hash.update(doc.title);
    hash.update('\0');
    hash.update(doc.description);
    hash.update('\0');
    hash.update(doc.body);
    hash.update('\0');
    hash.update(omittedPaths.has(doc.relativePath) ? '1' : '0');
    hash.update('\n');
  }
  return hash.digest('hex');
}

export async function analyzeDreamCompaction(
  memoryRoot: string,
  scope: Extract<AutoMemoryScope, 'project' | 'user'>,
  options: {
    owner?: ProjectMemoryOwner;
    batchLimit?: number;
  } = {},
): Promise<DreamCompactionPlan> {
  const { docs, omitted, skipped } = await scanAutoMemoryIndexDocumentsFromRoot(
    memoryRoot,
    scope,
    false,
    options.owner,
  );
  const indexBuild = buildManagedAutoMemoryIndexDetailed(
    docs,
    omitted,
    scope === 'project',
    skipped,
  );
  const allDocs = [...docs, ...omitted];
  const omittedSet = new Set(indexBuild.omittedPaths);

  let totalBodyChars = 0;
  let oversizedTopics = 0;
  let hardOversizedTopics = 0;
  const allCandidates: DreamPriorityCandidate[] = [];

  for (const doc of allDocs) {
    const bodyChars = doc.body.length;
    totalBodyChars += bodyChars;

    if (isProtectedDreamRelativePath(doc.relativePath)) {
      continue;
    }

    const reasons: DreamPriorityReason[] = [];
    if (bodyChars > DREAM_OVERSIZED_HARD_BODY_CHARS) {
      hardOversizedTopics += 1;
      oversizedTopics += 1;
      reasons.push('hard_oversized');
    } else if (bodyChars > DREAM_OVERSIZED_SOFT_BODY_CHARS) {
      oversizedTopics += 1;
      reasons.push('oversized');
    }
    if (omittedSet.has(doc.relativePath)) {
      reasons.push('omitted_from_index');
    }
    if (reasons.length > 0) {
      allCandidates.push({
        relativePath: doc.relativePath,
        bodyChars,
        reasons,
      });
    }
  }

  allCandidates.sort((a, b) => {
    const rankDiff = priorityRank(b.reasons) - priorityRank(a.reasons);
    if (rankDiff !== 0) return rankDiff;
    const sizeDiff = b.bodyChars - a.bodyChars;
    if (sizeDiff !== 0) return sizeDiff;
    return a.relativePath < b.relativePath
      ? -1
      : a.relativePath > b.relativePath
        ? 1
        : 0;
  });

  const batchLimit = Math.max(
    1,
    options.batchLimit ?? DREAM_PRIORITY_BATCH_LIMIT,
  );
  const candidates = allCandidates.slice(0, batchLimit);

  return {
    metrics: {
      activeTopics: allDocs.length,
      totalBodyChars,
      indexChars: indexBuild.indexChars,
      omittedTopics: omittedSet.size,
      oversizedTopics,
      hardOversizedTopics,
    },
    fingerprint: computeLibraryFingerprint(allDocs, omittedSet),
    candidates,
    totalCandidates: allCandidates.length,
    deferredCandidateCount: Math.max(
      0,
      allCandidates.length - candidates.length,
    ),
  };
}

/**
 * Measure the library, reporting an unavailable measurement as `undefined`.
 * Callers that report or persist the numbers use this so a failed scan is
 * never mistaken for a genuine zero-topic library.
 */
export async function measureDreamCompaction(
  memoryRoot: string,
  scope: Extract<AutoMemoryScope, 'project' | 'user'>,
  options: {
    owner?: ProjectMemoryOwner;
    batchLimit?: number;
  } = {},
): Promise<DreamCompactionPlan | undefined> {
  try {
    return await analyzeDreamCompaction(memoryRoot, scope, options);
  } catch (error) {
    debugLogger.warn('Dream compaction analysis failed:', error);
    return undefined;
  }
}

export async function analyzeDreamCompactionSafe(
  memoryRoot: string,
  scope: Extract<AutoMemoryScope, 'project' | 'user'>,
  options: {
    owner?: ProjectMemoryOwner;
    batchLimit?: number;
  } = {},
): Promise<DreamCompactionPlan> {
  return (
    (await measureDreamCompaction(memoryRoot, scope, options)) ??
    emptyCompactionPlan()
  );
}

export function evaluateDreamCompactionPressure(
  plan: DreamCompactionPlan,
  state: {
    lastDreamLibraryFingerprint?: string;
    lastDreamActiveTopicCount?: number;
  },
): DreamCompactionSchedulingReason | undefined {
  if (
    state.lastDreamLibraryFingerprint !== undefined &&
    plan.fingerprint === state.lastDreamLibraryFingerprint
  ) {
    return undefined;
  }
  if (plan.metrics.omittedTopics > 0) {
    return 'index_omissions';
  }
  if (
    plan.metrics.hardOversizedTopics > 0 ||
    plan.metrics.oversizedTopics >= DREAM_SOFT_OVERSIZED_TRIGGER_COUNT
  ) {
    return 'oversized_bodies';
  }
  if (
    state.lastDreamActiveTopicCount !== undefined &&
    plan.metrics.activeTopics - state.lastDreamActiveTopicCount >=
      DREAM_TOPIC_GROWTH_THRESHOLD
  ) {
    return 'topic_growth';
  }
  return undefined;
}

function formatPriorityReason(reason: DreamPriorityReason): string {
  switch (reason) {
    case 'hard_oversized':
      return `>${DREAM_OVERSIZED_HARD_BODY_CHARS} chars`;
    case 'oversized':
      return `>${DREAM_OVERSIZED_SOFT_BODY_CHARS} chars`;
    case 'omitted_from_index':
    default:
      return 'omitted from index';
  }
}

export function renderDreamPriorityPromptSection(
  plan: DreamCompactionPlan,
): string {
  if (plan.candidates.length === 0) {
    return '';
  }
  const { metrics } = plan;
  const lines = [
    '## Priority compaction targets (bounded batch)',
    '',
    `Current active library: ${metrics.activeTopics} topics, ${metrics.totalBodyChars} body chars, index ${metrics.indexChars} chars, ${metrics.omittedTopics} omitted from index.`,
    `Handle these highest-priority writable files first (showing ${plan.candidates.length} of ${plan.totalCandidates} attention candidates${plan.deferredCandidateCount > 0 ? `; ${plan.deferredCandidateCount} deferred for later runs` : ''}):`,
    '',
    ...plan.candidates.map(
      (candidate) =>
        `- \`${candidate.relativePath}\` (${candidate.bodyChars} body chars; ${candidate.reasons.map(formatPriorityReason).join(', ')})`,
    ),
    '',
    '- Condense oversized bodies by removing repeated explanations and incidental investigation logs while keeping the current conclusion, applicability, exceptions, supporting evidence, and unresolved conflicts awaiting verification.',
    '- Never discard a durable fact solely because of age or length.',
    '- Merge duplicate topics within the same scope and shorten verbose descriptions when topics are omitted from the index.',
    '- Split a topic only when its parts are useful independently.',
    '- Leave already-concise, unchanged files untouched.',
  ];
  return lines.join('\n');
}

export function countShortenedDreamEntries(
  before: ReadonlyMap<string, { readonly bodyChars: number }>,
  after: ReadonlyMap<string, { readonly bodyChars: number }>,
  includedPaths?: ReadonlySet<string>,
): number {
  let shortened = 0;
  for (const [relativePath, entry] of after) {
    if (includedPaths && !includedPaths.has(relativePath)) continue;
    const previous = before.get(relativePath);
    if (previous && entry.bodyChars < previous.bodyChars) {
      shortened += 1;
    }
  }
  return shortened;
}

export function buildDreamCompactionReport(params: {
  beforePlan: DreamCompactionPlan;
  afterPlan: DreamCompactionPlan;
  shortenedEntries: number;
  mergedEntries: number;
  archivedEntries: number;
}): DreamCompactionReport {
  return {
    before: params.beforePlan.metrics,
    after: params.afterPlan.metrics,
    shortenedEntries: params.shortenedEntries,
    mergedEntries: params.mergedEntries,
    archivedEntries: params.archivedEntries,
    deferredEntries: params.afterPlan.totalCandidates,
  };
}

export function formatDreamCompactionSummary(
  prefix: string,
  report: DreamCompactionReport,
): string {
  const { before, after } = report;
  return (
    `${prefix}: ` +
    `topics ${before.activeTopics}->${after.activeTopics}, ` +
    `body ${before.totalBodyChars}->${after.totalBodyChars} chars, ` +
    `index ${before.indexChars}->${after.indexChars} chars, ` +
    `omitted ${before.omittedTopics}->${after.omittedTopics} ` +
    `(shortened ${report.shortenedEntries}, merged ${report.mergedEntries}, ` +
    `archived ${report.archivedEntries}, deferred ${report.deferredEntries}).`
  );
}
