/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Trusted structured bot `issue_comment` detection and in-place edit revision
// tracking for `/autofix-pr` and `qwen serve`. Enables `/verify-pr` and
// structured review bot reports edited in place to wake a watch once per
// distinct revision while keeping patrol/coverage/CLA/lifecycle bots and
// running placeholders silent.

import { createHash } from 'node:crypto';

export const MAX_TRUSTED_BOT_REPORT_MARKERS = 32;
export const MIN_TRUSTED_BOT_REPORT_MARKER_CHARS = 4;
export const MAX_TRUSTED_BOT_REPORT_MARKER_CHARS = 200;

export const DEFAULT_TRUSTED_BOT_REPORT_MARKERS = [
  '<!-- qwen-verify-pr',
  '<!-- qwen-triage:verify',
  '<!-- qwen-review',
] as const;

export const MAX_GONE_COMMENT_REVISIONS = 200;

export type BotReportClassification = 'actionable' | 'placeholder' | 'ignore';

export interface RevisionedCommentNode {
  id: string;
  body: string;
  updatedAt?: string;
}

export function sanitizeTrustedBotReportMarkers(value: unknown): string[] {
  let rawItems: unknown[];
  if (Array.isArray(value)) {
    rawItems = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        rawItems = Array.isArray(parsed) ? parsed : [];
      } catch {
        rawItems = trimmed.split(/[\n,]+/);
      }
    } else {
      rawItems = trimmed.split(/[\n,]+/);
    }
  } else {
    return [];
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawItems) {
    if (typeof item !== 'string') continue;
    const marker = item.replace(/[\r\n\p{Cc}\p{Cf}]+/gu, '').trim();
    if (
      marker.length < MIN_TRUSTED_BOT_REPORT_MARKER_CHARS ||
      marker.length > MAX_TRUSTED_BOT_REPORT_MARKER_CHARS
    ) {
      continue;
    }
    const lower = marker.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(marker);
    if (out.length >= MAX_TRUSTED_BOT_REPORT_MARKERS) break;
  }
  return out;
}

const IGNORED_BOT_MARKER_PATTERNS: readonly RegExp[] = [
  /^\s*<!--\s*td-patrol-ci-fail\b/im,
  /^\s*<!--\s*qwen-triage\s+lifecycle\b/im,
  /^\s*<!--\s*qwen-review-ack\b/im,
  /^\s*<!--\s*qwen-review-fixed-ruling\b/im,
  /^\s*<!--\s*qwen-review-suggestion-summary\b/im,
  /^\s*<!--\s*qwen-review-salvaged\b/im,
  /^\s*<!--\s*qwen-review-deferred\b/im,
  /^\s*<!--\s*qwen-review\s+docs-only-medium\b/im,
  /^\s*<!--\s*autofix-(?:eval|rearm|base-updated|milestone)\b/im,
  /^\s*<!--\s*pr-force-push-reminder\b/im,
];

const HEADER_COMMENT_LINE_RE = /^\s*<!--[\s\S]*?-->\s*$/;

const RUNNING_HEADER_RE =
  /<!--\s*(?:qwen-triage:verify-state=running|qwen-verify-pr(?:[-:]state)?=running|qwen-verify-pr:running|qwen-review(?:[-:]state)?=running)\b/i;

const CLEAN_TERMINAL_VERDICT_RE =
  /<!--\s*qwen-triage:verify-verdict=(?:passed:merge_ready|incomplete:skipped|incomplete:cancelled)\s*-->/i;

const SUBSTANTIVE_HEADER_RE =
  /<!--\s*qwen-triage:verify-(?:substantive|flaky)\s*-->|<!--\s*qwen-triage:verify-verdict=(?!passed:merge_ready\s*-->|incomplete:skipped\s*-->|incomplete:cancelled\s*-->)[a-z_]+:[a-z_]+\s*-->/i;

const SUBSTANTIVE_BODY_RE =
  /\b(?:findings?|fail(?:ed|ure)?|critical|errors?|regressions?|corrections?|must\s+fix|action\s+required|changes\s+requested|verdict|blocked|inconclusive|flaky)\b|(?:发现|失败|阻塞|需修复|严重问题|回归)/i;

const RUNNING_PLACEHOLDER_BODY_RE =
  /\b(?:verification|verify|review|check|analysis|report)\b[^\n.!?]{0,40}\b(?:is\s+)?(?:running|in\s+progress|queued|pending|starting|started)\b|(?:⏳|🔬)\s*(?:sandboxed\s+verification\s+is\s+running|running|in\s+progress|queued)|(?:正在运行|运行中|排队中|报告会发布在这里|稍后更新|\bplaceholder\b)/i;

const FENCE_OPENER_RE = /^[ \t]*(?:`{3,}|~{3,})/;
const FENCE_CLOSER_RE = /^[ \t]*(?:`{3,}|~{3,})[ \t]*$/;

/**
 * Strip fenced code blocks and inline code spans so quoted markers inside prose
 * cannot spoof or suppress real bot markers. Scans line-by-line in linear time
 * (a lazy regex rescans to EOF for every unterminated opener).
 */
function stripCodeForMarkerScan(body: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const nextClose = new Array<number>(lines.length).fill(-1);
  let closest = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    nextClose[i] = closest;
    if (FENCE_CLOSER_RE.test(lines[i]!)) closest = i;
  }
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (FENCE_OPENER_RE.test(lines[i]!) && nextClose[i] !== -1) {
      i = nextClose[i]!;
      continue;
    }
    kept.push(lines[i]!);
  }
  return kept.join('\n').replace(/`[^`\n]+`/g, '');
}

/**
 * Leading contiguous HTML comment header lines (before the first visible text
 * line). Matches the header-only marker contract of `publish-verify`.
 */
function extractLeadingHtmlHeader(body: string): string[] {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const header: string[] = [];
  for (const line of lines) {
    if (line.trim() === '') {
      if (header.length > 0) break;
      continue;
    }
    if (HEADER_COMMENT_LINE_RE.test(line)) {
      header.push(line.trim());
      continue;
    }
    break;
  }
  return header;
}

function effectiveTrustedMarkers(extra?: readonly string[]): string[] {
  const seen = new Set<string>();
  const markers: string[] = [];
  for (const m of [
    ...DEFAULT_TRUSTED_BOT_REPORT_MARKERS,
    ...sanitizeTrustedBotReportMarkers(extra ?? []),
  ]) {
    const lower = m.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    markers.push(lower);
  }
  return markers;
}

export function classifyBotIssueComment(
  body: string,
  extraTrustedMarkers?: readonly string[],
): BotReportClassification {
  const cleaned = stripCodeForMarkerScan(body);
  if (IGNORED_BOT_MARKER_PATTERNS.some((pattern) => pattern.test(cleaned))) {
    return 'ignore';
  }

  const lowerCleaned = cleaned.toLowerCase();
  const markers = effectiveTrustedMarkers(extraTrustedMarkers);
  if (!markers.some((marker) => lowerCleaned.includes(marker))) {
    return 'ignore';
  }

  const headerLines = extractLeadingHtmlHeader(body);
  if (headerLines.some((line) => RUNNING_HEADER_RE.test(line))) {
    return 'placeholder';
  }
  if (headerLines.some((line) => CLEAN_TERMINAL_VERDICT_RE.test(line))) {
    return 'ignore';
  }
  if (headerLines.some((line) => SUBSTANTIVE_HEADER_RE.test(line))) {
    return 'actionable';
  }

  const visible = cleaned.replace(/<!--[\s\S]*?-->/g, '').trim();
  if (visible === '') {
    return 'placeholder';
  }
  if (
    RUNNING_PLACEHOLDER_BODY_RE.test(visible) &&
    !SUBSTANTIVE_BODY_RE.test(visible)
  ) {
    return 'placeholder';
  }

  return 'actionable';
}

export function hasKnownBotCommentMarker(
  body: string,
  extraTrustedMarkers?: readonly string[],
): boolean {
  const cleaned = stripCodeForMarkerScan(body);
  if (IGNORED_BOT_MARKER_PATTERNS.some((pattern) => pattern.test(cleaned))) {
    return true;
  }
  const lowerCleaned = cleaned.toLowerCase();
  return effectiveTrustedMarkers(extraTrustedMarkers).some((marker) =>
    lowerCleaned.includes(marker),
  );
}

/**
 * Classifies an `issue_comment` carrying a known automated bot marker
 * (outside fenced/inline code), or returns `null` when no known bot marker is
 * present so ordinary human comments keep their original trust untouched.
 */
export function classifyMarkedIssueComment(
  body: string,
  extraTrustedMarkers?: readonly string[],
): BotReportClassification | null {
  if (!hasKnownBotCommentMarker(body, extraTrustedMarkers)) {
    return null;
  }
  return classifyBotIssueComment(body, extraTrustedMarkers);
}

export function isActionableTrustedBotReportComment(
  body: string,
  extraTrustedMarkers?: readonly string[],
): boolean {
  return classifyBotIssueComment(body, extraTrustedMarkers) === 'actionable';
}

export function isTrackedReportComment(
  body: string,
  trust: string,
  extraTrustedMarkers?: readonly string[],
): boolean {
  return (
    trust !== 'untrusted' &&
    trust !== 'ignore' &&
    (trust === 'bot' ||
      isActionableTrustedBotReportComment(body, extraTrustedMarkers))
  );
}

/**
 * Deterministic revision token combining `updatedAt` (when present) and a
 * 16-hex SHA-256 prefix of the normalized comment body.
 */
export function computeCommentRevision(
  node: Pick<RevisionedCommentNode, 'body' | 'updatedAt'>,
): string {
  const normalized = node.body.replace(/\r\n/g, '\n');
  const hash = createHash('sha256')
    .update(normalized)
    .digest('hex')
    .slice(0, 16);
  const ts = typeof node.updatedAt === 'string' ? node.updatedAt.trim() : '';
  return `${ts}:${hash}`;
}

function splitRevision(revision: string): { ts: string; hash: string } {
  const idx = revision.lastIndexOf(':');
  if (idx === -1) return { ts: '', hash: revision };
  return { ts: revision.slice(0, idx), hash: revision.slice(idx + 1) };
}

/**
 * Compare two revision watermarks. Equal when body hashes match and either
 * timestamps match or one side omitted `updatedAt` (legacy GHES / minimal
 * fixture compatibility). When both sides have timestamps and the timestamp
 * advanced (e.g., a fresh verification re-run with identical findings text),
 * returns `false` so the updated report wakes once.
 */
export function isSameCommentRevision(
  recorded: string | undefined,
  current: string,
): boolean {
  if (!recorded) return false;
  if (recorded === current) return true;
  const a = splitRevision(recorded);
  const b = splitRevision(current);
  if (a.hash !== b.hash) return false;
  if (a.ts === '' || b.ts === '') return true;
  return a.ts === b.ts;
}

/**
 * Whether a recognized actionable report comment has an unseen revision against
 * one or more recorded revision maps (e.g., gate cursor + watch state).
 */
export function hasUnseenBotReportRevision(
  node: RevisionedCommentNode,
  ...revisionMaps: ReadonlyArray<Readonly<Record<string, string>> | undefined>
): boolean {
  const current = computeCommentRevision(node);
  let hasRecorded = false;
  for (const map of revisionMaps) {
    const recorded = map?.[node.id];
    if (typeof recorded !== 'string') continue;
    hasRecorded = true;
    if (isSameCommentRevision(recorded, current)) return false;
  }
  return hasRecorded;
}

/**
 * Keep every comment revision currently on the page plus the newest off-page
 * entries up to `maxGone`, preventing unbounded state/cursor growth while never
 * evicting an active on-page comment.
 */
export function pruneCommentRevisions(
  revisions: Readonly<Record<string, string>>,
  onPageIds: ReadonlySet<string>,
  maxGone = MAX_GONE_COMMENT_REVISIONS,
): Record<string, string> {
  const kept: Array<[string, string]> = [];
  const gone: Array<[string, string]> = [];
  for (const [id, rev] of Object.entries(revisions)) {
    if (onPageIds.has(id)) kept.push([id, rev]);
    else gone.push([id, rev]);
  }
  const result: Record<string, string> = {};
  for (const [id, rev] of [...kept, ...gone.slice(-maxGone)]) {
    result[id] = rev;
  }
  return result;
}

/**
 * Whether an `issue_comment` should be admitted as new: any unseen id, or a
 * tracked trusted report whose revision watermark changed in place.
 */
export function isNewOrUpdatedComment(
  node: RevisionedCommentNode,
  seenIds: ReadonlySet<string>,
  isTrackedReport: boolean,
  ...revisionMaps: ReadonlyArray<Readonly<Record<string, string>> | undefined>
): boolean {
  if (!seenIds.has(node.id)) return true;
  return isTrackedReport && hasUnseenBotReportRevision(node, ...revisionMaps);
}

/**
 * Update a gate cursor's `commentRevisions` map after `fitGateOutput`:
 * - Adopts live-matching watch revisions so cleanup preserves them;
 * - Advances revisions only for bot report comments that fit in `printedIds`;
 * - Prunes off-page entries beyond `MAX_GONE_COMMENT_REVISIONS`.
 */
export function mergeGateCommentRevisions(args: {
  cursorRevisions?: Readonly<Record<string, string>>;
  watchRevisions?: Readonly<Record<string, string>>;
  liveComments: readonly RevisionedCommentNode[];
  printedIds: readonly string[];
  reportRevisions: ReadonlyMap<string, string>;
  onPageIds: ReadonlySet<string>;
}): Record<string, string> | undefined {
  const merged: Record<string, string> =
    args.cursorRevisions &&
    typeof args.cursorRevisions === 'object' &&
    !Array.isArray(args.cursorRevisions)
      ? { ...args.cursorRevisions }
      : {};
  if (args.watchRevisions) {
    const liveById = new Map(args.liveComments.map((c) => [c.id, c]));
    for (const [id, rev] of Object.entries(args.watchRevisions)) {
      const live = liveById.get(id);
      if (live && isSameCommentRevision(rev, computeCommentRevision(live))) {
        merged[id] = rev;
      }
    }
  }
  for (const id of args.printedIds) {
    const rev = args.reportRevisions.get(id);
    if (rev !== undefined) merged[id] = rev;
  }
  const pruned = pruneCommentRevisions(merged, args.onPageIds);
  return Object.keys(pruned).length > 0 ? pruned : undefined;
}
