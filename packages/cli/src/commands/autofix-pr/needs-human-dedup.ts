/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Stable-key deduplication and lifecycle auto-pruning for `state.needsHuman`.
// Prevents multi-round duplicate accumulation (e.g. the same `PRRT_` review
// thread repeated across 6 head SHAs) and removes entries once their thread is
// resolved, their check turns green, or a newer pushed head fixes them.

import { MAX_NEEDS_HUMAN, type NeedsHumanItem } from './state.js';

const THREAD_ID_RE = /\b(PRRT_[A-Za-z0-9_-]+)\b/;
const REVIEW_COMMENT_ID_RE = /\b(PRRC_[A-Za-z0-9_-]+)\b/;
const ISSUE_COMMENT_ID_RE = /\b(IC_[A-Za-z0-9_-]+)\b/;
const REVIEW_ID_RE = /\b(PRR_[A-Za-z0-9_-]+)\b/;
const DISCUSSION_ID_RE = /#discussion_r(\d+)\b/;
const ATTEMPT_AT_SHA_RE = /@([0-9a-f]{40,64})@([^\s:;,)`"']+)/i;
const CHECK_ATTEMPT_KEY_RE =
  /(?:^|[\s`(["'])([^@\r\n`"'[\]:]+?)@([0-9a-f]{40,64})@([^\s:;,)`"']+)/i;
const CONFLICT_RE = /(?:^|\b)(?:merge[\s-]+)?conflict\b/i;

export interface NeedsHumanPruneContext {
  headSha: string;
  pushedShas: readonly string[];
  mergeable?: string;
  /** False when reviewThreads page 1 did not contain every thread. */
  threadsLoaded: boolean;
  resolvedThreadIds: ReadonlySet<string>;
  unresolvedThreadIds: ReadonlySet<string>;
  resolvedCommentIds: ReadonlySet<string>;
  unresolvedCommentIds: ReadonlySet<string>;
  resolvedDiscussionIds: ReadonlySet<string>;
  unresolvedDiscussionIds: ReadonlySet<string>;
  /** Populated only when live checks were fetched for the current head. */
  checksLoaded: boolean;
  greenCheckNames: ReadonlySet<string>;
  activeCheckNames: ReadonlySet<string>;
}

export interface MergeNeedsHumanResult {
  items: NeedsHumanItem[];
  changed: boolean;
  added: number;
  updated: number;
}

export interface PrLikeForNeedsHuman {
  headRefOid: string;
  mergeable?: string;
  commits?: {
    nodes: Array<{
      commit: {
        oid: string;
        statusCheckRollup?: {
          contexts: {
            pageInfo?: { hasNextPage?: boolean };
            nodes: Array<{
              __typename: 'CheckRun' | 'StatusContext';
              name?: string;
              status?: string;
              conclusion?: string | null;
              databaseId?: number;
              checkSuite?: {
                app?: { databaseId?: number } | null;
                workflowRun?: {
                  event?: string;
                  workflow?: { databaseId?: number } | null;
                } | null;
              } | null;
              context?: string;
              state?: string;
              createdAt?: string | null;
            }>;
          };
        } | null;
        status?: {
          contexts: Array<{
            context: string;
            state: string;
            createdAt?: string | null;
          }>;
        } | null;
      };
    }>;
  };
  reviewThreads?: {
    pageInfo?: { hasNextPage?: boolean };
    nodes: Array<{
      id: string;
      isResolved: boolean;
      comments: {
        nodes: Array<{ id: string; databaseId?: number }>;
      };
    }>;
  };
}

function normalizeCheckName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

function normalizeFallbackText(text: string): string {
  return text
    .toLowerCase()
    .replace(/\b[0-9a-f]{40,64}\b/g, '<sha>')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchCheckAttemptKey(text: string): RegExpExecArray | null {
  return CHECK_ATTEMPT_KEY_RE.exec(text);
}

function isCheckBoundaryBefore(text: string, idx: number): boolean {
  if (idx === 0) return true;
  const prev = text[idx - 1];
  return prev !== undefined && /[\s`(["']/.test(prev);
}

/**
 * Extract a check name referenced by a `needsHuman` item when present:
 * either an explicit `<check>@<sha>@<attempt>` key (preferring the longest
 * known check name ending at the `@<sha>@` boundary so colon-bearing names
 * like `lint: eslint` match cleanly) or a `<CheckName>:` prefix matching a
 * known check name on the PR.
 */
export function extractNeedsHumanCheckName(
  text: string,
  knownCheckNames?: ReadonlySet<string>,
): string | null {
  const shaMatch = ATTEMPT_AT_SHA_RE.exec(text);
  if (shaMatch && knownCheckNames && knownCheckNames.size > 0) {
    const normalizedBefore = text
      .slice(0, shaMatch.index)
      .replace(/\s+/g, ' ')
      .toLowerCase();
    let best: string | null = null;
    for (const name of knownCheckNames) {
      const startIdx = normalizedBefore.length - name.length;
      if (
        startIdx >= 0 &&
        normalizedBefore.endsWith(name) &&
        isCheckBoundaryBefore(normalizedBefore, startIdx) &&
        (best === null || name.length > best.length)
      ) {
        best = name;
      }
    }
    if (best !== null) return best;
  }

  const attemptMatch = matchCheckAttemptKey(text);
  if (attemptMatch) {
    return normalizeCheckName(attemptMatch[1]);
  }
  if (!knownCheckNames || knownCheckNames.size === 0) return null;

  const normalizedLeading = text
    .replace(/^\s*`?/, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
  let bestPrefix: string | null = null;
  for (const name of knownCheckNames) {
    if (
      (normalizedLeading.startsWith(`${name}:`) ||
        normalizedLeading.startsWith(`${name}\`:`)) &&
      (bestPrefix === null || name.length > bestPrefix.length)
    ) {
      bestPrefix = name;
    }
  }
  if (bestPrefix !== null) return bestPrefix;

  for (const match of text.matchAll(/`([^`]{2,120})`/g)) {
    const candidate = normalizeCheckName(match[1]);
    if (knownCheckNames.has(candidate)) return candidate;
  }
  return null;
}

/**
 * Compute a stable deduplication key for a `needsHuman` line.
 * - `PRRT_...` review threads collapse to `thread:<id>` across heads & phrasings.
 * - `PRRC_...`, `IC_...`, `PRR_...`, `#discussion_r<n>` collapse to their stable ID.
 * - Full check attempt keys `<check>@<sha>@<attempt>` keep `<attempt>` distinct
 *   on the same head while normalizing `<sha>`.
 * - Generic lines fall back to whitespace/SHA-normalized text.
 */
export function needsHumanKey(text: string): string {
  const threadMatch = THREAD_ID_RE.exec(text);
  if (threadMatch) return `thread:${threadMatch[1]}`;

  const rcMatch = REVIEW_COMMENT_ID_RE.exec(text);
  if (rcMatch) return `comment:${rcMatch[1]}`;

  const icMatch = ISSUE_COMMENT_ID_RE.exec(text);
  if (icMatch) return `comment:${icMatch[1]}`;

  const reviewMatch = REVIEW_ID_RE.exec(text);
  if (reviewMatch) return `review:${reviewMatch[1]}`;

  const discMatch = DISCUSSION_ID_RE.exec(text);
  if (discMatch) return `discussion:${discMatch[1]}`;

  const attemptMatch = matchCheckAttemptKey(text);
  if (attemptMatch) {
    return `check-attempt:${normalizeCheckName(attemptMatch[1])}@${attemptMatch[3]}`;
  }

  return `text:${normalizeFallbackText(text)}`;
}

/**
 * Deduplicate an existing `needsHuman` array by stable key, keeping the
 * latest entry for each key (newest last).
 */
export function deduplicateNeedsHuman(
  items: readonly NeedsHumanItem[],
): NeedsHumanItem[] {
  const deduped: NeedsHumanItem[] = [];
  const indexByKey = new Map<string, number>();
  for (const item of items) {
    const key = needsHumanKey(item.text);
    const prevIdx = indexByKey.get(key);
    if (prevIdx !== undefined) {
      deduped.splice(prevIdx, 1);
      for (const [k, idx] of indexByKey) {
        if (idx > prevIdx) indexByKey.set(k, idx - 1);
      }
    }
    indexByKey.set(key, deduped.length);
    deduped.push(item);
  }
  return deduped;
}

/**
 * Upsert incoming `needsHuman` strings into existing state items:
 * - Self-heals pre-existing duplicates in `existing`.
 * - Exact `(sha, text)` matches are preserved untouched (preserving `at`).
 * - Same stable key with a newer `sha` or updated `text` replaces the prior
 *   entry instead of appending a duplicate.
 */
export function mergeNeedsHuman(
  existing: readonly NeedsHumanItem[],
  incomingTexts: readonly string[],
  head: string,
  now: string,
  maxItems = MAX_NEEDS_HUMAN,
): MergeNeedsHumanResult {
  const dedupedExisting = deduplicateNeedsHuman(existing);
  const items = [...dedupedExisting];
  let changed = dedupedExisting.length !== existing.length;
  let added = 0;
  let updated = 0;

  for (const rawText of incomingTexts) {
    const text = rawText.trim();
    if (text === '') continue;
    const key = needsHumanKey(text);
    const existingIdx = items.findIndex(
      (entry) => needsHumanKey(entry.text) === key,
    );
    if (existingIdx !== -1) {
      const prev = items[existingIdx];
      if (prev.sha === head && prev.text === text) {
        continue;
      }
      items.splice(existingIdx, 1);
      items.push({ sha: head, at: now, text });
      updated += 1;
      changed = true;
    } else {
      items.push({ sha: head, at: now, text });
      added += 1;
      changed = true;
    }
  }

  const bounded = items.slice(-maxItems);
  return { items: bounded, changed, added, updated };
}

const GREEN_CHECK_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL']);
const FAILED_CHECK_CONCLUSIONS = new Set([
  'FAILURE',
  'TIMED_OUT',
  'STARTUP_FAILURE',
]);
const PENDING_STATUS_STATES = new Set(['PENDING', 'EXPECTED']);
const FAILED_STATUS_STATES = new Set(['FAILURE', 'ERROR']);

export function buildNeedsHumanPruneContext(
  pr: PrLikeForNeedsHuman,
  state: { lastKnownHeadSha: string; pushedShas: readonly string[] },
  extraResolvedThreadIds: readonly string[] = [],
  options?: { lagging?: boolean },
): NeedsHumanPruneContext {
  const resolvedThreadIds = new Set<string>(extraResolvedThreadIds);
  const unresolvedThreadIds = new Set<string>();
  const resolvedCommentIds = new Set<string>();
  const unresolvedCommentIds = new Set<string>();
  const resolvedDiscussionIds = new Set<string>();
  const unresolvedDiscussionIds = new Set<string>();

  for (const thread of pr.reviewThreads?.nodes ?? []) {
    const resolved = thread.isResolved || resolvedThreadIds.has(thread.id);
    if (resolved) {
      resolvedThreadIds.add(thread.id);
    } else {
      unresolvedThreadIds.add(thread.id);
    }
    for (const comment of thread.comments.nodes) {
      if (resolved) {
        resolvedCommentIds.add(comment.id);
        if (comment.databaseId !== undefined) {
          resolvedDiscussionIds.add(String(comment.databaseId));
        }
      } else {
        unresolvedCommentIds.add(comment.id);
        if (comment.databaseId !== undefined) {
          unresolvedDiscussionIds.add(String(comment.databaseId));
        }
      }
    }
  }

  const greenCheckNames = new Set<string>();
  const activeCheckNames = new Set<string>();
  const commit = pr.commits?.nodes[0]?.commit;
  const rollup = commit?.statusCheckRollup;
  const checksLoaded =
    !options?.lagging &&
    commit !== undefined &&
    commit.oid === pr.headRefOid &&
    pr.headRefOid === state.lastKnownHeadSha &&
    rollup?.contexts.pageInfo?.hasNextPage !== true;

  if (checksLoaded) {
    // Keep only the latest non-skipped attempt per check identity (matching
    // `latestContexts` in `snapshot.ts`), so a re-run that turned green on the
    // same head overrides an earlier failed attempt in `rollup.contexts.nodes`.
    type RollupNode = NonNullable<
      NonNullable<typeof rollup>['contexts']['nodes']
    >[number];
    const latestRollup = new Map<string, { node: RollupNode; order: number }>();
    const rollupNodes = rollup?.contexts.nodes ?? [];
    for (let i = 0; i < rollupNodes.length; i += 1) {
      const node = rollupNodes[i];
      if (node.__typename === 'CheckRun' && node.name) {
        const suite = node.checkSuite;
        const run = suite?.workflowRun;
        const identity = [
          'run',
          suite?.app?.databaseId ?? '',
          run?.workflow?.databaseId ?? '',
          run?.event ?? '',
          normalizeCheckName(node.name),
        ].join(':');
        const order = node.databaseId ?? i;
        const isSkipped = node.conclusion === 'SKIPPED';
        const prev = latestRollup.get(identity);
        const prevSkipped = prev?.node.conclusion === 'SKIPPED';
        if (
          !prev ||
          (prevSkipped && !isSkipped) ||
          (prevSkipped === isSkipped && order >= prev.order)
        ) {
          latestRollup.set(identity, { node, order });
        }
      } else if (node.__typename === 'StatusContext' && node.context) {
        const identity = `status:${normalizeCheckName(node.context)}`;
        const ts = node.createdAt ? Date.parse(node.createdAt) : Number.NaN;
        const order = Number.isFinite(ts) ? ts : i;
        const prev = latestRollup.get(identity);
        if (!prev || order >= prev.order) {
          latestRollup.set(identity, { node, order });
        }
      }
    }

    for (const { node } of latestRollup.values()) {
      if (node.__typename === 'CheckRun' && node.name) {
        const norm = normalizeCheckName(node.name);
        const conclusion = node.conclusion ?? '';
        if (
          node.status === 'COMPLETED' &&
          GREEN_CHECK_CONCLUSIONS.has(conclusion)
        ) {
          greenCheckNames.add(norm);
        } else if (
          node.status !== 'COMPLETED' ||
          FAILED_CHECK_CONCLUSIONS.has(conclusion)
        ) {
          activeCheckNames.add(norm);
        }
      } else if (node.__typename === 'StatusContext' && node.context) {
        const norm = normalizeCheckName(node.context);
        const state = node.state ?? '';
        if (state === 'SUCCESS') greenCheckNames.add(norm);
        else if (
          PENDING_STATUS_STATES.has(state) ||
          FAILED_STATUS_STATES.has(state)
        ) {
          activeCheckNames.add(norm);
        }
      }
    }

    const latestCommitStatus = new Map<
      string,
      { state: string; order: number }
    >();
    const commitContexts = commit.status?.contexts ?? [];
    for (let i = 0; i < commitContexts.length; i += 1) {
      const ctx = commitContexts[i];
      const norm = normalizeCheckName(ctx.context);
      const ts = ctx.createdAt ? Date.parse(ctx.createdAt) : Number.NaN;
      const order = Number.isFinite(ts) ? ts : i;
      const prev = latestCommitStatus.get(norm);
      if (!prev || order >= prev.order) {
        latestCommitStatus.set(norm, { state: ctx.state, order });
      }
    }
    for (const [norm, entry] of latestCommitStatus) {
      if (entry.state === 'SUCCESS') greenCheckNames.add(norm);
      else if (
        PENDING_STATUS_STATES.has(entry.state) ||
        FAILED_STATUS_STATES.has(entry.state)
      ) {
        activeCheckNames.add(norm);
      }
    }

    for (const active of activeCheckNames) {
      greenCheckNames.delete(active);
    }
  }

  return {
    headSha: state.lastKnownHeadSha,
    pushedShas: state.pushedShas,
    mergeable: options?.lagging ? undefined : pr.mergeable,
    threadsLoaded: pr.reviewThreads?.pageInfo?.hasNextPage !== true,
    resolvedThreadIds,
    unresolvedThreadIds,
    resolvedCommentIds,
    unresolvedCommentIds,
    resolvedDiscussionIds,
    unresolvedDiscussionIds,
    checksLoaded,
    greenCheckNames,
    activeCheckNames,
  };
}

/**
 * Prune stale `needsHuman` items whose linked thread is resolved, whose linked
 * check has turned green, whose merge conflict is resolved, or whose head SHA
 * has been superseded by a newer pushed fix head (unless still pinned to an
 * open review thread or an active failing/pending check).
 */
export function pruneNeedsHuman(
  items: readonly NeedsHumanItem[],
  ctx: NeedsHumanPruneContext,
): NeedsHumanItem[] {
  const deduped = deduplicateNeedsHuman(items);
  const knownChecks = new Set<string>([
    ...ctx.greenCheckNames,
    ...ctx.activeCheckNames,
  ]);
  const pushedCurrentHead = ctx.pushedShas.includes(ctx.headSha);

  return deduped.filter((item) => {
    const threadMatch = THREAD_ID_RE.exec(item.text);
    const rcMatch = REVIEW_COMMENT_ID_RE.exec(item.text);
    const discMatch = DISCUSSION_ID_RE.exec(item.text);

    // 1. Thread-linked entry: prune immediately when resolved; keep while open.
    if (threadMatch) {
      if (ctx.resolvedThreadIds.has(threadMatch[1])) return false;
      if (ctx.unresolvedThreadIds.has(threadMatch[1])) return true;
    }
    if (rcMatch) {
      if (ctx.resolvedCommentIds.has(rcMatch[1])) return false;
      if (ctx.unresolvedCommentIds.has(rcMatch[1])) return true;
    }
    if (discMatch) {
      if (ctx.resolvedDiscussionIds.has(discMatch[1])) return false;
      if (ctx.unresolvedDiscussionIds.has(discMatch[1])) return true;
    }
    if (!ctx.threadsLoaded && (threadMatch || rcMatch || discMatch)) {
      return true;
    }

    // 2. Check-linked entry: prune once green; keep while actively failing/pending.
    const checkName = extractNeedsHumanCheckName(item.text, knownChecks);
    if (checkName !== null && ctx.checksLoaded) {
      if (ctx.greenCheckNames.has(checkName)) return false;
      if (ctx.activeCheckNames.has(checkName)) return true;
    }

    // 3. Merge conflict entry: prune once PR is mergeable again.
    if (
      !threadMatch &&
      !rcMatch &&
      !discMatch &&
      CONFLICT_RE.test(item.text) &&
      ctx.mergeable === 'MERGEABLE'
    ) {
      return false;
    }

    // 4. Superseded by a newer pushed fix head (not pinned to an open thread or
    //    active check above). Without check data a check-linked entry is kept:
    //    its failure is not disproved.
    const checkLinked = checkName !== null || ATTEMPT_AT_SHA_RE.test(item.text);
    if (
      item.sha !== ctx.headSha &&
      pushedCurrentHead &&
      (!checkLinked || ctx.checksLoaded)
    ) {
      return false;
    }

    return true;
  });
}

/**
 * Returns the pruned `needsHuman` list when live PR state resolves or
 * supersedes at least one entry (or removes pre-existing duplicates), or
 * `null` when `watch.needsHuman` is unchanged.
 */
export function pruneNeedsHumanIfChanged(
  pr: PrLikeForNeedsHuman & { state?: string },
  watch: {
    needsHuman?: NeedsHumanItem[];
    lastKnownHeadSha: string;
    pushedShas: readonly string[];
  },
  branchHead?: string | null,
): NeedsHumanItem[] | null {
  const existing = watch.needsHuman;
  if (!existing || existing.length === 0) return null;
  const lagging =
    pr.state === 'OPEN' &&
    pr.headRefOid !== watch.lastKnownHeadSha &&
    branchHead === watch.lastKnownHeadSha;
  const next = pruneNeedsHuman(
    existing,
    buildNeedsHumanPruneContext(pr, watch, [], { lagging }),
  );
  if (
    next.length === existing.length &&
    next.every(
      (item, i) =>
        item.sha === existing[i].sha &&
        item.at === existing[i].at &&
        item.text === existing[i].text,
    )
  ) {
    return null;
  }
  return next;
}
