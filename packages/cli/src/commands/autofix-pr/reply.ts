/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen autofix-pr reply`: post the replies of one round and record what the
// round handled. The plan comes from the skill; this helper decides what may
// be posted. Every reply goes to a thread the PR has right now with a new
// comment from a trusted author, every body ends with the marker that keeps
// the tool from answering itself, and each posted id is recorded the moment
// it exists, so a retry after a failure never posts the same reply twice.

import type { CommandModule } from 'yargs';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import {
  ensureLocalAuth,
  gh,
  ghWithInput,
  isTransientGhError,
  setGhHost,
} from '../review/lib/gh.js';
import {
  buildSnapshot,
  fetchPrData,
  heldKeys,
  roundReplyCheck,
  isOwnReply,
  type CommentNode,
  type PrData,
  type Snapshot,
} from './snapshot.js';
import {
  MAX_NEEDS_HUMAN,
  REPLY_MARKER,
  assertWatching,
  isRegularFile,
  TASK_OPTION,
  taskArg,
  autofixPrPaths,
  resolveWatchRoot,
  requireState,
  withWatchLock,
  writeState,
  type AutofixPrPaths,
  type AutofixPrState,
  type PendingPost,
} from './state.js';
import { assertNoFixInFlight, roundSnapshotPath } from './fix.js';
import { adoptableInCheckout } from './worktree.js';
import { appendActivity } from './activity.js';
import {
  computeCommentRevision,
  isActionableTrustedBotReportComment,
  isSameCommentRevision,
  pruneCommentRevisions,
} from './bot-report-comments.js';
import {
  buildNeedsHumanPruneContext,
  mergeNeedsHuman,
  pruneNeedsHuman,
} from './needs-human-dedup.js';
import { loadWatchProfile } from './watch-profile.js';
import { AutofixPrRefusal } from './refusal.js';

/** GitHub refuses a comment body longer than this. */
const MAX_BODY_CHARS = 65_536;

/** Longest `needsHuman` line kept; a longer one is cut. */
const MAX_NEEDS_HUMAN_CHARS = 300;

export interface ReplyPlan {
  /** Replies to review threads, by the thread's first comment. Set
   * `resolve: true` only when the round verified and pushed a fix for that
   * thread; the helper resolves it fail-closed unless `--no-resolve` or
   * `--no-post`. */
  replies?: Array<{
    replyTo: number;
    body: string;
    handled: string[];
    resolve?: boolean;
  }>;
  /** The round's PR comment: what the push addressed and how it was
   * verified, or — with nothing pushed — what blocks it and needs a person. */
  summary?: { body: string; handled?: string[] } | null;
  /** Comments handled without a reply of their own. */
  handled?: string[];
  /** Failed check attempts handled without a push (their snapshot `key`). */
  handledChecks?: string[];
  /** The head's merge conflict was left for a human. */
  handledConflict?: boolean;
  /** One line per item the round left for a person, for `status`. */
  needsHuman?: string[];
}

export type ResolveSkipReason =
  | 'no_post'
  | 'disabled'
  | 'not_pushed'
  | 'recheck_failed'
  | 'pr_not_open'
  | 'head_mismatch'
  | 'thread_not_found'
  | 'already_resolved'
  | 'incomplete_history'
  | 'not_replied'
  | 'new_comment_in_thread'
  | 'graphql_error'
  | 'not_resolved'
  | 'request_failed';

export interface ReplyOutcome {
  posted: Array<{ kind: 'thread' | 'summary'; id: string; url: string }>;
  /** Replies already posted by an earlier run of the same plan. */
  skipped: number;
  /** The summary was posted already (its comments are handled, or it
   * reported this head's push). */
  summarySkipped: boolean;
  handledCommentIds: number;
  handledChecks: number;
  /** Keys of an earlier head, which the round pushed past: not recorded. */
  ignoredChecks: number;
  /** Replies found already on the PR (a POST whose answer was lost) and
   * recorded instead of posted again. */
  adopted: number;
  /** Review threads resolved on GitHub by this run (their GraphQL ids). */
  resolvedThreads: string[];
  /** Threads marked `resolve: true` that were left open (fail-closed). */
  resolveSkipped: Array<{
    replyTo: number;
    reason: ResolveSkipReason;
    /** Set when the failure was judged transient: a second pass may work. */
    transient?: true;
    /** Actionable next step when a supported recovery path exists — one this
     * checkout could actually run (e.g. adopting an externally-pushed commit
     * already synced from the remote that this checkout created). */
    hint?: string;
  }>;
}

function stringList(value: unknown, what: string): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === 'string' && item !== '')
  ) {
    throw new TypeError(`${what} must be an array of non-empty strings`);
  }
  return value as string[];
}

function bodyOf(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${what} must be a non-empty string`);
  }
  // A body that already carries the marker at its end keeps one copy.
  const trimmed = value.trimEnd();
  const text = trimmed.endsWith(REPLY_MARKER)
    ? trimmed
    : `${trimmed}\n\n${REPLY_MARKER}`;
  if (text.length > MAX_BODY_CHARS) {
    throw new TypeError(
      `${what} is ${text.length} characters with the marker; GitHub takes at most ${MAX_BODY_CHARS}`,
    );
  }
  return text;
}

/** Parses and shape-checks a plan file; throws on anything malformed. */
export function parsePlan(raw: unknown): Required<ReplyPlan> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new TypeError('the reply plan must be a JSON object');
  }
  const plan = raw as Record<string, unknown>;
  const known = new Set([
    'replies',
    'summary',
    'handled',
    'handledChecks',
    'handledConflict',
    'needsHuman',
  ]);
  const unknown = Object.keys(plan).filter((key) => !known.has(key));
  if (unknown.length > 0) {
    throw new TypeError(`unknown reply plan field(s): ${unknown.join(', ')}`);
  }
  if (plan['replies'] !== undefined && !Array.isArray(plan['replies'])) {
    throw new TypeError('replies must be an array');
  }
  const knownReplyKeys = new Set(['replyTo', 'body', 'handled', 'resolve']);
  const replies = ((plan['replies'] as unknown[] | undefined) ?? []).map(
    (entry, index) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        throw new TypeError(`replies[${index}] must be a JSON object`);
      }
      const reply = entry as Record<string, unknown>;
      const unknownReplyKeys = Object.keys(reply).filter(
        (key) => !knownReplyKeys.has(key),
      );
      if (unknownReplyKeys.length > 0) {
        throw new TypeError(
          `unknown field(s) in replies[${index}]: ${unknownReplyKeys.join(', ')}`,
        );
      }
      const replyTo = reply['replyTo'];
      if (!Number.isSafeInteger(replyTo) || (replyTo as number) < 1) {
        throw new TypeError(
          `replies[${index}].replyTo must be a positive integer (the thread's \`replyTo\` from snapshot)`,
        );
      }
      const handled = stringList(reply['handled'], `replies[${index}].handled`);
      if (handled.length === 0) {
        throw new TypeError(
          `replies[${index}].handled must name the thread comments the reply answers`,
        );
      }
      const resolve = reply['resolve'];
      if (resolve !== undefined && typeof resolve !== 'boolean') {
        throw new TypeError(`replies[${index}].resolve must be a boolean`);
      }
      return {
        replyTo: replyTo as number,
        body: bodyOf(reply['body'], `replies[${index}].body`),
        handled,
        ...(resolve === true ? { resolve: true } : {}),
      };
    },
  );
  const summaryRaw = plan['summary'];
  let summary: Required<ReplyPlan>['summary'] = null;
  if (summaryRaw !== undefined && summaryRaw !== null) {
    if (typeof summaryRaw !== 'object' || Array.isArray(summaryRaw)) {
      throw new TypeError('summary must be an object or null');
    }
    const s = summaryRaw as Record<string, unknown>;
    summary = {
      body: bodyOf(s['body'], 'summary.body'),
      handled: stringList(s['handled'], 'summary.handled'),
    };
  }
  const conflict = plan['handledConflict'];
  if (conflict !== undefined && typeof conflict !== 'boolean') {
    throw new TypeError('handledConflict must be a boolean');
  }
  const handled = stringList(plan['handled'], 'handled');
  // One reply per thread and one answer per comment: a plan that names
  // either twice would post the same reply twice.
  const threads = new Set<number>();
  for (const reply of replies) {
    if (threads.has(reply.replyTo)) {
      throw new TypeError(`thread ${reply.replyTo} has more than one reply`);
    }
    threads.add(reply.replyTo);
  }
  const ids = [
    ...replies.flatMap((reply) => reply.handled),
    ...(summary?.handled ?? []),
    ...handled,
  ];
  const twice = ids.filter((id, index) => ids.indexOf(id) !== index);
  if (twice.length > 0) {
    throw new TypeError(
      `comment(s) handled more than once in the plan: ${[...new Set(twice)].join(', ')}`,
    );
  }
  return {
    replies,
    summary,
    handled,
    handledChecks: stringList(plan['handledChecks'], 'handledChecks'),
    handledConflict: conflict === true,
    // Shown in a list, one line each.
    needsHuman: stringList(plan['needsHuman'], 'needsHuman').map((text) => {
      // By code point, so a cut never splits a surrogate pair.
      const line = [
        ...text
          .replace(/\p{Cf}/gu, '')
          .replace(/[\s\p{Cc}]+/gu, ' ')
          .trim(),
      ];
      return line.length > MAX_NEEDS_HUMAN_CHARS
        ? `${line.slice(0, MAX_NEEDS_HUMAN_CHARS - 1).join('')}…`
        : line.join('');
    }),
  };
}

/** The head SHA a check attempt key names (`<check>@<head>@<attempt>`). */
function keyHead(key: string): string | null {
  return /@([0-9a-f]{40,64})@[^@]*$/.exec(key)?.[1] ?? null;
}

/**
 * The round's prepared snapshot: its failure keys (the head can move on from
 * one while the round runs — a re-run, a run a review starts — and the round's
 * answer to it still stands) and the `headSha` the round started from (so
 * thread resolution can prove this round actually pushed a new head after
 * reading the thread). `readAt` is when the round started, which is what dates
 * the checkout-authorship witness an adoption hint is offered on.
 */
function roundSnapshot(path: string): {
  checks: Set<string>;
  headSha: string | null;
  roundId: string | null;
  readAt: number | null;
  commentRevisions: Map<string, string>;
} {
  const empty = {
    checks: new Set<string>(),
    headSha: null,
    roundId: null,
    readAt: null,
    commentRevisions: new Map<string, string>(),
  };
  // A FIFO in its place would block, the lock held.
  if (!isRegularFile(path)) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return empty;
  }
  const obj = parsed as {
    events?: unknown;
    headSha?: unknown;
    roundId?: unknown;
    readAt?: unknown;
    commentRevisions?: unknown;
  } | null;
  const headSha =
    typeof obj?.headSha === 'string' && obj.headSha !== '' ? obj.headSha : null;
  const roundId =
    typeof obj?.roundId === 'string' && obj.roundId !== '' ? obj.roundId : null;
  const parsedReadAt =
    typeof obj?.readAt === 'string' ? Date.parse(obj.readAt) : NaN;
  const readAt = Number.isFinite(parsedReadAt) ? parsedReadAt : null;
  const commentRevisions = new Map<string, string>();
  if (
    obj?.commentRevisions &&
    typeof obj.commentRevisions === 'object' &&
    !Array.isArray(obj.commentRevisions)
  ) {
    for (const [id, rev] of Object.entries(obj.commentRevisions)) {
      if (typeof rev === 'string') commentRevisions.set(id, rev);
    }
  }
  const events = obj?.events;
  if (!Array.isArray(events)) {
    return { checks: new Set(), headSha, roundId, readAt, commentRevisions };
  }
  return {
    headSha,
    roundId,
    readAt,
    commentRevisions,
    checks: new Set(
      events.flatMap((event: unknown) => {
        const { type, key } = (event ?? {}) as {
          type?: unknown;
          key?: unknown;
        };
        return type === 'ci_failed' && typeof key === 'string' ? [key] : [];
      }),
    ),
  };
}

/**
 * What the PR offers to handle right now, from a fresh prepared snapshot:
 * the trusted comments no round has handled, by thread for replies, and the
 * failed check attempts still reported.
 */
function actionable(snapshot: Snapshot): {
  threads: Map<number, Set<string>>;
  comments: Set<string>;
  untrusted: Set<string>;
  checks: Set<string>;
} {
  const threads = new Map<number, Set<string>>();
  const comments = new Set<string>();
  const untrusted = new Set<string>();
  const checks = new Set<string>();
  for (const event of snapshot.events) {
    switch (event.type) {
      case 'review_thread': {
        const ids = new Set(event.comments.map((comment) => comment.id));
        if (event.replyTo !== null) threads.set(event.replyTo, ids);
        for (const id of ids) comments.add(id);
        break;
      }
      case 'review':
      case 'issue_comment':
        comments.add(event.id);
        break;
      case 'untrusted_comment':
        untrusted.add(event.id);
        break;
      case 'ci_failed':
        if (event.key) checks.add(event.key);
        break;
      default:
        break;
    }
  }
  return { threads, comments, untrusted, checks };
}

/** sha256 of a body as GitHub stores it (line endings and trailing space
 * aside), to recognize a reply on the PR as the one an earlier run posted. */
function bodyHash(body: string): string {
  return createHash('sha256')
    .update(body.replace(/\r\n/g, '\n').trimEnd())
    .digest('hex');
}

function threadComments(pr: PrData, replyTo: number): CommentNode[] {
  return (
    pr.reviewThreads.nodes.find(
      (thread) => thread.root.nodes[0]?.databaseId === replyTo,
    )?.comments.nodes ?? []
  );
}

function postComment(path: string, body: string): { id: string; url: string } {
  // Not retried: a POST that reached GitHub before a proxy error would be
  // posted twice.
  const response = JSON.parse(
    ghWithInput(
      JSON.stringify({ body }),
      'api',
      '--method',
      'POST',
      path,
      '--input',
      '-',
    ),
  ) as { node_id?: string; html_url?: string };
  if (!response.node_id) {
    throw new Error(`GitHub answered ${path} without a comment id`);
  }
  return { id: response.node_id, url: response.html_url ?? '' };
}

const LIVE_THREAD_FIELDS = `
      ... on PullRequestReviewThread {
        id
        isResolved
        pullRequest {
          number
          state
          headRefOid
          author { login }
          repository { nameWithOwner }
        }
        root: comments(first: 1) {
          nodes { databaseId }
        }
        comments(last: 100) {
          pageInfo { hasPreviousPage }
          nodes {
            id
            databaseId
            author { __typename login }
            authorAssociation
            body
            url
            state
            replyTo { id }
          }
        }
      }
`;

const RECHECK_REVIEW_THREAD_QUERY = `
  query($id: ID!) {
    node(id: $id) {
      ${LIVE_THREAD_FIELDS}
    }
  }
`;

const RECHECK_REVIEW_THREADS_QUERY = `
  query($ids: [ID!]!) {
    nodes(ids: $ids) {
      ${LIVE_THREAD_FIELDS}
    }
  }
`;

/** Max thread IDs per GraphQL `nodes(ids: [...])` batch (safely under GitHub's
 * 100-node limit and keeps query cost bounded). */
export const MAX_RECHECK_BATCH_SIZE = 50;

interface LiveThreadSnapshot {
  id: string;
  isResolved: boolean;
  pullRequest: {
    number: number;
    state: string;
    headRefOid: string;
    author: { login: string } | null;
    repository?: { nameWithOwner?: string } | null;
  };
  root: { nodes: Array<{ databaseId: number }> };
  comments: {
    pageInfo: { hasPreviousPage: boolean };
    nodes: CommentNode[];
  };
}

type LiveThreadResult =
  | { ok: true; thread: LiveThreadSnapshot | null }
  | { ok: false };

function toValidLiveThread(
  node: LiveThreadSnapshot | null | undefined,
): LiveThreadSnapshot | null {
  if (!node || typeof node.id !== 'string' || !node.pullRequest) {
    return null;
  }
  return node;
}

function fetchLiveThread(threadId: string): LiveThreadResult {
  try {
    const response = JSON.parse(
      gh(
        'api',
        'graphql',
        '-f',
        `query=${RECHECK_REVIEW_THREAD_QUERY}`,
        '-f',
        `id=${threadId}`,
      ),
    ) as {
      errors?: unknown[];
      data?: { node?: LiveThreadSnapshot | null };
    };
    if (Array.isArray(response.errors) && response.errors.length > 0) {
      return { ok: false };
    }
    return { ok: true, thread: toValidLiveThread(response.data?.node) };
  } catch {
    return { ok: false };
  }
}

interface GraphQlErrorEntry {
  type?: string;
  message?: string;
  path?: unknown[];
}

const NON_ISOLATABLE_GRAPHQL_ERROR_TYPES = new Set([
  'RATE_LIMITED',
  'INTERNAL',
  'SERVICE_UNAVAILABLE',
  'MAX_NODE_LIMIT_EXCEEDED',
]);

/**
 * Only per-node lookup errors (e.g. one deleted thread returning `NOT_FOUND`
 * at `path: ["nodes", idx]`) warrant per-thread fallback isolation. Whole-field
 * errors (`path: ["nodes"]` such as SAML `FORBIDDEN`) and global/backend errors
 * (`RATE_LIMITED`, `INTERNAL`, `SERVICE_UNAVAILABLE`) must fail closed without
 * amplifying into N individual requests.
 */
function isPerNodeLookupErrors(errors: unknown[]): boolean {
  return (
    errors.length > 0 &&
    errors.every((entry) => {
      const e = (entry ?? {}) as GraphQlErrorEntry;
      if (NON_ISOLATABLE_GRAPHQL_ERROR_TYPES.has(e.type ?? '')) return false;
      return (
        e.type === 'NOT_FOUND' ||
        (Array.isArray(e.path) &&
          e.path[0] === 'nodes' &&
          typeof e.path[1] === 'number') ||
        /Could not resolve to a node/i.test(e.message ?? '')
      );
    })
  );
}

function isGraphQlPerNodeError(err: unknown): boolean {
  const stdout =
    typeof (err as { stdout?: unknown } | null)?.stdout === 'string'
      ? (err as { stdout: string }).stdout
      : '';
  if (stdout) {
    try {
      const parsed = JSON.parse(stdout) as { errors?: unknown[] };
      if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
        return isPerNodeLookupErrors(parsed.errors);
      }
    } catch {
      // Non-JSON stdout indicates a transport error.
    }
  }
  const stderr =
    typeof (err as { stderr?: unknown } | null)?.stderr === 'string'
      ? (err as { stderr: string }).stderr
      : '';
  const msg = err instanceof Error ? err.message : '';
  return (
    /Could not resolve to a node/i.test(stderr) ||
    /Could not resolve to a node/i.test(msg)
  );
}

/**
 * Batch live thread recheck via GraphQL `nodes(ids: [...])`.
 * - Single-thread batches call `fetchLiveThread` directly.
 * - Multi-thread batches are chunked at `MAX_RECHECK_BATCH_SIZE`.
 * - If a chunk hits a per-node lookup error (e.g. one deleted thread causing
 *   `NOT_FOUND`), that chunk falls back to per-thread `fetchLiveThread` so a
 *   bad ID never blocks valid sibling threads.
 * - Global GraphQL errors (`RATE_LIMITED`, `INTERNAL`) and pure transport
 *   errors fail closed for the chunk without amplifying into N failing calls.
 */
function fetchLiveThreadsBatch(
  threadIds: string[],
): Map<string, LiveThreadResult> {
  const unique = [...new Set(threadIds)];
  const results = new Map<string, LiveThreadResult>();
  if (unique.length === 0) return results;
  if (unique.length === 1) {
    results.set(unique[0], fetchLiveThread(unique[0]));
    return results;
  }
  for (let i = 0; i < unique.length; i += MAX_RECHECK_BATCH_SIZE) {
    const chunk = unique.slice(i, i + MAX_RECHECK_BATCH_SIZE);
    if (chunk.length === 1) {
      results.set(chunk[0], fetchLiveThread(chunk[0]));
      continue;
    }
    try {
      const response = JSON.parse(
        gh(
          'api',
          'graphql',
          '-f',
          `query=${RECHECK_REVIEW_THREADS_QUERY}`,
          ...chunk.flatMap((id) => ['-f', `ids[]=${id}`]),
        ),
      ) as {
        errors?: unknown[];
        data?: { nodes?: Array<LiveThreadSnapshot | null> };
      };
      if (Array.isArray(response.errors) && response.errors.length > 0) {
        if (isPerNodeLookupErrors(response.errors)) {
          for (const id of chunk) results.set(id, fetchLiveThread(id));
        } else {
          for (const id of chunk) results.set(id, { ok: false });
        }
        continue;
      }
      if (
        !Array.isArray(response.data?.nodes) ||
        response.data.nodes.length !== chunk.length
      ) {
        for (const id of chunk) results.set(id, { ok: false });
        continue;
      }
      for (let idx = 0; idx < chunk.length; idx += 1) {
        results.set(chunk[idx], {
          ok: true,
          thread: toValidLiveThread(response.data.nodes[idx]),
        });
      }
    } catch (err) {
      if (isGraphQlPerNodeError(err)) {
        for (const id of chunk) results.set(id, fetchLiveThread(id));
      } else {
        for (const id of chunk) results.set(id, { ok: false });
      }
    }
  }
  return results;
}

function evaluateLiveThreadGuards(args: {
  liveResult: LiveThreadResult;
  initialThread: PrData['reviewThreads']['nodes'][number];
  reply: Required<ReplyPlan>['replies'][number];
  pr: PrData;
  prNumber: number;
  expectedRepo: string;
  head: string;
  state: AutofixPrState;
  done: Set<string>;
}): { ok: true; threadId: string } | { ok: false; reason: ResolveSkipReason } {
  const {
    liveResult,
    initialThread,
    reply,
    pr,
    prNumber,
    expectedRepo,
    head,
    state,
    done,
  } = args;
  if (!liveResult.ok) return { ok: false, reason: 'recheck_failed' };
  const live = liveResult.thread;
  if (
    !live ||
    live.id !== initialThread.id ||
    live.pullRequest.number !== prNumber ||
    live.pullRequest.repository?.nameWithOwner?.toLowerCase() !==
      expectedRepo ||
    live.root?.nodes?.[0]?.databaseId !== reply.replyTo
  ) {
    return { ok: false, reason: 'thread_not_found' };
  }
  if (live.pullRequest.state !== 'OPEN') {
    return { ok: false, reason: 'pr_not_open' };
  }
  if (live.pullRequest.headRefOid !== head) {
    return { ok: false, reason: 'head_mismatch' };
  }
  if (live.isResolved) {
    return { ok: false, reason: 'already_resolved' };
  }
  if (live.comments.pageInfo.hasPreviousPage) {
    return { ok: false, reason: 'incomplete_history' };
  }
  const replyBodyHash = bodyHash(reply.body);
  const replied = live.comments.nodes.some(
    (node) =>
      isOwnReply(node, state.viewer) && bodyHash(node.body) === replyBodyHash,
  );
  if (!replied || !reply.handled.every((id) => done.has(id))) {
    return { ok: false, reason: 'not_replied' };
  }
  const liveThreadNode: PrData['reviewThreads']['nodes'][number] = {
    id: live.id,
    isResolved: live.isResolved,
    isOutdated: initialThread.isOutdated,
    path: initialThread.path,
    line: initialThread.line,
    root: live.root,
    comments: live.comments,
  };
  const singleThreadPr: PrData = {
    ...pr,
    state: live.pullRequest.state,
    headRefOid: live.pullRequest.headRefOid,
    author: live.pullRequest.author,
    reviewThreads: {
      pageInfo: { hasNextPage: false },
      nodes: [liveThreadNode],
    },
    reviews: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
  };
  const freshOffer = actionable(buildSnapshot(singleThreadPr, state));
  const threadOpen = freshOffer.threads.get(reply.replyTo);
  if (threadOpen && [...threadOpen].some((id) => !done.has(id))) {
    return { ok: false, reason: 'new_comment_in_thread' };
  }
  return { ok: true, threadId: live.id };
}

const RESOLVE_REVIEW_THREAD_MUTATION = `
  mutation($threadId: ID!) {
    resolveReviewThread(input: { threadId: $threadId }) {
      thread {
        id
        isResolved
      }
    }
  }
`;

function resolveReviewThread(threadId: string):
  | { resolved: true }
  | {
      resolved: false;
      reason: 'graphql_error' | 'not_resolved' | 'request_failed';
      transient?: boolean;
    } {
  try {
    // Single-attempt write: any transient retry happens in the caller AFTER
    // re-running `fetchLiveThread` and every live guard, so a head move or
    // collaborator follow-up arriving during backoff cannot be closed past.
    const response = JSON.parse(
      ghWithInput(
        JSON.stringify({
          query: RESOLVE_REVIEW_THREAD_MUTATION,
          variables: { threadId },
        }),
        'api',
        '--method',
        'POST',
        'graphql',
        '--input',
        '-',
      ),
    ) as {
      errors?: unknown[];
      data?: {
        resolveReviewThread?: {
          thread?: { id?: string; isResolved?: boolean };
        };
      };
    };
    if (Array.isArray(response.errors) && response.errors.length > 0) {
      return { resolved: false, reason: 'graphql_error' };
    }
    if (response.data?.resolveReviewThread?.thread?.isResolved === true) {
      return { resolved: true };
    }
    return { resolved: false, reason: 'not_resolved' };
  } catch (err) {
    return {
      resolved: false,
      reason: 'request_failed',
      transient: isTransientGhError(err),
    };
  }
}

export interface ReplyArgs {
  pr: number;
  planPath: string;
  /** `--no-post`: record what was handled, post nothing (`--no-reply`). */
  post: boolean;
  /** `--no-resolve`: leave fixed review threads open instead of resolving them. */
  resolve?: boolean;
  /** The scheduled task that woke the round. */
  task?: string;
  /** The absolute time this reply must finish by, when a composite helper
   * shares one call with other stages. */
  deadlineMs?: number;
}

/** The plan at `path`: one that cannot be read, is no JSON, or is not
 * shaped as a plan is the plan's to fix (`plan_invalid`). */
function readPlan(path: string): Required<ReplyPlan> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    // Not there, or not a file: the write of the plan failed.
    throw new AutofixPrRefusal(
      'plan_invalid',
      `the reply plan cannot be read: ${(err as Error).message}`,
    );
  }
  try {
    return parsePlan(JSON.parse(text));
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new AutofixPrRefusal(
        'plan_invalid',
        `the reply plan is not JSON: ${err.message}`,
      );
    }
    if (err instanceof TypeError) {
      throw new AutofixPrRefusal('plan_invalid', err.message);
    }
    throw err;
  }
}

export function runReply(args: ReplyArgs): ReplyOutcome {
  const plan = readPlan(args.planPath);
  const paths = autofixPrPaths(resolveWatchRoot(args.pr), args.pr);
  return withWatchLock(paths, args.pr, () => replyLocked(args, plan, paths));
}

function replyLocked(
  args: ReplyArgs,
  plan: Required<ReplyPlan>,
  paths: AutofixPrPaths,
): ReplyOutcome {
  let state = requireState(paths.statePath, args.pr);
  assertWatching(state, args.task);
  assertNoFixInFlight(paths, args.pr);
  // The option the watch was started with holds for its rounds, whatever
  // a round's turn remembers of it; a `--once` round has options of its own.
  if (args.post && args.task !== undefined && state.watch?.reply === false) {
    throw new AutofixPrRefusal(
      'plan_invalid',
      `PR #${args.pr}'s watch was started with --no-reply: run reply with --no-post.`,
    );
  }
  const allowResolve = args.resolve !== false;
  if (
    allowResolve &&
    args.task !== undefined &&
    state.watch?.resolve === false
  ) {
    throw new AutofixPrRefusal(
      'plan_invalid',
      `PR #${args.pr}'s watch was started with --no-resolve: run reply with --no-resolve.`,
    );
  }
  setGhHost(state.host);
  ensureLocalAuth();
  // The head the watch knows — `sync` and `push` read it from the branch —
  // rather than the API's, which can lag a push by some seconds.
  const head = state.lastKnownHeadSha;
  const knownChecks = new Set(state.handledChecks ?? []);
  // Only fetch `statusCheckRollup` and `checkSuites` (and paginate them) when
  // the plan actually asks to mark a live check on the current head handled.
  const needsChecks = plan.handledChecks.some(
    (key) => keyHead(key) === head && !knownChecks.has(key),
  );
  // Every bot thread the plan may name was asked about by the round's
  // snapshot; one opened since is not the plan's, so it waits for the gate
  // rather than fail the replies to the rest.
  const { pr } = fetchPrData(
    state,
    roundReplyCheck(state, false, args.deadlineMs),
    Number.POSITIVE_INFINITY,
    { includeChecks: needsChecks },
  );
  if (pr.state !== 'OPEN') {
    throw new AutofixPrRefusal(
      'pr_closed',
      `PR #${args.pr} is ${pr.state.toLowerCase()}; nothing is posted on it.`,
    );
  }
  const record = (patch: Partial<AutofixPrState>) => {
    state = { ...state, ...patch };
    writeState(paths.statePath, state);
  };

  const trustedBotReportMarkers = loadWatchProfile().trustedBotReportMarkers;
  const roundSnap = roundSnapshot(roundSnapshotPath(paths, args.pr));
  const liveReportRevisions = new Map<string, string>();
  for (const node of pr.comments.nodes) {
    if (
      isActionableTrustedBotReportComment(node.body, trustedBotReportMarkers)
    ) {
      liveReportRevisions.set(node.id, computeCommentRevision(node));
    }
  }
  const onPageCommentIds = new Set(pr.comments.nodes.map((n) => n.id));
  const revisionPatch = (ids: readonly string[]): Partial<AutofixPrState> => {
    let changed = false;
    const next: Record<string, string> = { ...(state.commentRevisions ?? {}) };
    for (const id of ids) {
      // The watermark is the revision the round actually read; if the bot
      // edited again mid-round, recording the live revision would swallow it.
      const rev =
        roundSnap.commentRevisions.get(id) ?? liveReportRevisions.get(id);
      if (rev !== undefined && !isSameCommentRevision(next[id], rev)) {
        next[id] = rev;
        changed = true;
      }
    }
    if (!changed) return {};
    return {
      commentRevisions: pruneCommentRevisions(next, onPageCommentIds),
    };
  };

  // Replies an earlier run was posting when it stopped: each one on the PR
  // was posted although its answer was lost, and is recorded with exactly
  // the comments it answered; one that is not on the PR never was posted.
  let adopted = 0;
  if ((state.pendingPosts ?? []).length > 0) {
    const posted = new Set(state.postedCommentIds);
    const postedIds: string[] = [];
    const handledIds: string[] = [];
    let summarized: string | null = null;
    let summarizedBlocked: string[] | null = null;
    for (const intent of state.pendingPosts ?? []) {
      const nodes =
        intent.where === 'summary'
          ? pr.comments.nodes
          : threadComments(pr, intent.where);
      const node = nodes.find(
        (n) =>
          isOwnReply(n, state.viewer) &&
          !posted.has(n.id) &&
          bodyHash(n.body) === intent.bodyHash,
      );
      if (!node) continue;
      posted.add(node.id);
      postedIds.push(node.id);
      handledIds.push(...intent.handled);
      // The head the summary reported, not the current one: a later push
      // still needs a summary of its own.
      if (intent.where === 'summary') {
        summarized = intent.sha;
        // What that summary reported, from its own intent: a later plan's
        // items are not covered by it.
        summarizedBlocked = intent.needsHuman ?? [];
      }
      adopted += 1;
    }
    record({
      postedCommentIds: [...state.postedCommentIds, ...postedIds],
      handledCommentIds: [
        ...new Set([...state.handledCommentIds, ...handledIds]),
      ],
      ...revisionPatch(handledIds),
      pendingPosts: [],
      ...(summarized ? { summarizedSha: summarized } : {}),
      ...(summarized !== null && summarizedBlocked !== null
        ? {
            reportedNeedsHuman: {
              sha: summarized,
              // A union, not a replacement: an earlier round may already have
              // reported other items on this head, and adopting this summary
              // must not make those reportable again. Another head's record
              // is not merged — it is superseded.
              texts: [
                ...new Set([
                  ...(state.reportedNeedsHuman?.sha === summarized
                    ? state.reportedNeedsHuman.texts
                    : []),
                  ...summarizedBlocked,
                ]),
              ],
            },
          }
        : {}),
    });
  }

  const offer = actionable(
    buildSnapshot(pr, state, undefined, trustedBotReportMarkers),
  );
  // Comments currently offered as actionable (including trusted bot reports
  // edited in place to a newer revision) are not treated as already done.
  const done = new Set(
    state.handledCommentIds.filter((id) => !offer.comments.has(id)),
  );

  // Everything is checked before anything is posted.
  const pending: typeof plan.replies = [];
  let skipped = 0;
  for (const reply of plan.replies) {
    // A comment answered already — by an earlier run of this plan, or by a
    // reply the step above found — is not answered again; the rest are.
    const open = reply.handled.filter((id) => !done.has(id));
    if (open.length === 0) {
      skipped += 1;
      continue;
    }
    const thread = offer.threads.get(reply.replyTo);
    if (!thread) {
      throw new AutofixPrRefusal(
        'plan_invalid',
        `thread ${reply.replyTo} has no new comment from a trusted author on PR #${args.pr}; ` +
          `autofix replies only to the threads snapshot reports.`,
      );
    }
    const foreign = open.filter((id) => !thread.has(id));
    if (foreign.length > 0) {
      throw new AutofixPrRefusal(
        'plan_invalid',
        `replies to thread ${reply.replyTo} name comments outside it or not actionable: ${foreign.join(', ')}`,
      );
    }
    pending.push({ ...reply, handled: open });
  }
  const otherHandled = [...(plan.summary?.handled ?? []), ...plan.handled];
  for (const id of otherHandled) {
    if (done.has(id) || offer.comments.has(id)) continue;
    throw new AutofixPrRefusal(
      'plan_invalid',
      offer.untrusted.has(id)
        ? `${id} is from an author autofix does not act on; it is listed, never handled.`
        : `${id} is not a new comment from a trusted author on PR #${args.pr}.`,
    );
  }
  // A failure of another head — the round pushed past it, or someone else
  // pushed while it ran — is history: prepared snapshots read only the
  // current head, so it is not recorded.
  // The round of a background fix claimed its snapshot under another
  // name, and no round prepared one since.
  const roundChecks = roundSnap.checks;
  const held = needsChecks ? heldKeys(pr, state) : new Set<string>();
  const currentChecks: string[] = [];
  let ignoredChecks = 0;
  for (const key of new Set(plan.handledChecks)) {
    // Not a key at all — a gate key, a check name — would otherwise pass for
    // one of another head and be dropped while the round counts it handled.
    if (keyHead(key) === null) {
      throw new AutofixPrRefusal(
        'plan_invalid',
        `${key} is not the \`key\` of a ci_failed event (<check>@<head>@<attempt>).`,
      );
    }
    if (keyHead(key) !== head || keyHead(key) !== pr.headRefOid) {
      ignoredChecks += 1;
      continue;
    }
    if (knownChecks.has(key)) continue;
    if (!offer.checks.has(key)) {
      if (!roundChecks.has(key)) {
        throw new AutofixPrRefusal(
          'plan_invalid',
          `${key} is not a failure snapshot reports on the PR head; pass the \`key\` of a ci_failed event.`,
        );
      }
      // A failure a deferral holds while its run goes is reported again
      // once the run has ended, and answered then: recorded now, it would
      // be hidden. Any other the round saw is not reported again: the
      // round's answer stands.
      if (held.has(key)) {
        ignoredChecks += 1;
        continue;
      }
    }
    currentChecks.push(key);
  }

  // Deduplicated by stable key, newest last, and auto-pruned once linked
  // threads are resolved, checks turn green, or a newer head fixes them.
  const now = new Date().toISOString();
  const prunedNeedsHuman = pruneNeedsHuman(
    state.needsHuman ?? [],
    buildNeedsHumanPruneContext(pr, state),
  );
  const mergedNeedsHuman = mergeNeedsHuman(
    prunedNeedsHuman,
    plan.needsHuman,
    head,
    now,
    MAX_NEEDS_HUMAN,
  );
  if (
    mergedNeedsHuman.changed ||
    JSON.stringify(mergedNeedsHuman.items) !==
      JSON.stringify(state.needsHuman ?? [])
  ) {
    record({
      needsHuman: mergedNeedsHuman.items,
      ...(mergedNeedsHuman.added > 0
        ? { activity: appendActivity(state.activity, 'needsHuman') }
        : {}),
    });
  }

  // What this plan asks to report, against what a summary that reached the PR
  // already reported on this head. Deliberately not `freshNeedsHuman`: the
  // record above consumes that before any POST, so a run whose summary never
  // arrived would find nothing left to report when it is run again.
  const planNeedsHuman = [...new Set(plan.needsHuman)].filter(
    (text) => text !== '',
  );
  const reportedBlocked = new Set(
    state.reportedNeedsHuman?.sha === head
      ? state.reportedNeedsHuman.texts
      : [],
  );
  const unreportedNeedsHuman = planNeedsHuman.filter(
    (text) => !reportedBlocked.has(text),
  );

  const outcome: ReplyOutcome = {
    posted: [],
    skipped,
    summarySkipped: false,
    handledCommentIds: 0,
    handledChecks: 0,
    ignoredChecks,
    adopted,
    resolvedThreads: [],
    resolveSkipped: [],
  };
  const addHandled = (ids: string[]) => {
    const fresh = [...new Set(ids)].filter((id) => !done.has(id));
    for (const id of fresh) done.add(id);
    outcome.handledCommentIds += fresh.length;
    return fresh;
  };
  const base = `repos/${state.owner}/${state.repo}`;
  // Each POST is announced in the state file first, so that a POST whose
  // answer is lost is recognized on the PR by the next run.
  const post = (
    where: number | 'summary',
    handled: string[],
    path: string,
    body: string,
    needsHuman?: string[],
  ) => {
    const intent: PendingPost = {
      where,
      handled,
      bodyHash: bodyHash(body),
      sha: head,
      // What a summary reports, so a run that finds it on the PR after losing
      // its answer marks exactly these as reported.
      ...(needsHuman && needsHuman.length > 0 ? { needsHuman } : {}),
    };
    record({ pendingPosts: [...(state.pendingPosts ?? []), intent] });
    const posted = postComment(path, body);
    return {
      posted,
      settled: (state.pendingPosts ?? []).filter((p) => p !== intent),
    };
  };

  for (const reply of pending) {
    if (!args.post) {
      record({
        handledCommentIds: [
          ...state.handledCommentIds,
          ...addHandled(reply.handled),
        ],
      });
      continue;
    }
    const { posted, settled } = post(
      reply.replyTo,
      reply.handled,
      `${base}/pulls/${args.pr}/comments/${reply.replyTo}/replies`,
      reply.body,
    );
    // Recorded at once: a later failure must not leave this reply unknown,
    // or the next round would answer the same comments again.
    record({
      postedCommentIds: [...state.postedCommentIds, posted.id],
      handledCommentIds: [
        ...state.handledCommentIds,
        ...addHandled(reply.handled),
      ],
      pendingPosts: settled,
    });
    outcome.posted.push({ kind: 'thread', ...posted });
  }

  // A summary is posted once: one that handles comments, while any of them
  // is still open; one that answers none, once per head. A round that leaves
  // something for a person which no delivered summary has reported gets one
  // whatever was posted on this head before, so a blocked round is not silent
  // where an earlier one already reported — and a report that never reached
  // the PR is still due when the plan is run again.
  const summary = plan.summary;
  const summaryHandled = (summary?.handled ?? []).filter((id) => !done.has(id));
  // A head this watch pushed and has not summarized needs its summary even
  // when the comments it names were answered meanwhile.
  const pushUnsummarized =
    state.pushedShas.includes(head) && state.summarizedSha !== head;
  const summaryDue =
    summary !== null &&
    (unreportedNeedsHuman.length > 0 ||
      ((summary.handled ?? []).length > 0
        ? summaryHandled.length > 0 || pushUnsummarized
        : state.summarizedSha !== head));
  if (summary && summaryDue) {
    // Its comments are recorded with it. `--no-post` records the same,
    // posting nothing.
    const result = args.post
      ? post(
          'summary',
          summaryHandled,
          `${base}/issues/${args.pr}/comments`,
          summary.body,
          planNeedsHuman,
        )
      : null;
    record({
      postedCommentIds: result
        ? [...state.postedCommentIds, result.posted.id]
        : state.postedCommentIds,
      handledCommentIds: [
        ...new Set([...state.handledCommentIds, ...addHandled(summaryHandled)]),
      ],
      ...revisionPatch(summaryHandled),
      summarizedSha: head,
      // Only now, with the summary posted (or recorded for a watch that posts
      // nothing), are its items reported: a failed POST above leaves this
      // untouched, so the next run still owes the PR its report.
      ...(planNeedsHuman.length > 0
        ? {
            reportedNeedsHuman: {
              sha: head,
              texts: [...new Set([...reportedBlocked, ...planNeedsHuman])],
            },
          }
        : {}),
      ...(result ? { pendingPosts: result.settled } : {}),
    });
    if (result) outcome.posted.push({ kind: 'summary', ...result.posted });
  } else if (summary) {
    outcome.summarySkipped = true;
  }

  outcome.handledChecks = currentChecks.length;
  record({
    handledCommentIds: [
      ...new Set([...state.handledCommentIds, ...addHandled(otherHandled)]),
    ],
    ...revisionPatch(otherHandled),
    handledChecks: [...(state.handledChecks ?? []), ...currentChecks],
    // A conflict is recorded only while there is one: GitHub reports it,
    // or — right after this watch pushed the head, when GitHub answers
    // `UNKNOWN` until it has recomputed the merge — may still report it.
    ...(plan.handledConflict &&
    (pr.mergeable === 'CONFLICTING' ||
      (pr.mergeable === 'UNKNOWN' && state.pushedShas.includes(head)))
      ? { handledConflictSha: head }
      : {}),
  });

  // Fail-closed thread resolution: only after replies and handled state are
  // persisted, only when this round actually pushed the current head (tied to
  // the round's snapshot `roundId` and invalidated on external `sync`), and
  // only after re-reading the candidate thread and its parent PR state/head
  // in one atomic GraphQL response immediately before resolving. Never calls
  // unresolve.
  const resolveCandidates = plan.replies.filter(
    (reply) => reply.resolve === true,
  );
  if (resolveCandidates.length > 0) {
    const pushedThisRound =
      state.pushedShas.includes(head) &&
      roundSnap.headSha !== null &&
      roundSnap.headSha !== head &&
      roundSnap.roundId !== null &&
      state.lastPush?.sha === head &&
      state.lastPush?.snapshotRoundId === roundSnap.roundId;
    const globalSkip: ResolveSkipReason | null = !args.post
      ? 'no_post'
      : !allowResolve
        ? 'disabled'
        : !pushedThisRound
          ? 'not_pushed'
          : null;
    if (globalSkip) {
      const adoptHint =
        globalSkip === 'not_pushed' &&
        state.alreadyOnRemoteSha === head &&
        roundSnap.headSha !== null &&
        roundSnap.headSha !== head &&
        roundSnap.roundId !== null &&
        // Presence is not origin: name the recovery command only when this
        // checkout could actually run it.
        adoptableInCheckout(
          paths,
          state,
          roundSnap.headSha,
          head,
          roundSnap.readAt,
        )
          ? `commit ${head.slice(0, 12)} was pushed outside autofix-pr; run \`qwen autofix-pr push ${args.pr} --adopt --snapshot-round ${roundSnap.roundId}\` and re-run reply to resolve`
          : undefined;
      for (const reply of resolveCandidates) {
        outcome.resolveSkipped.push({
          replyTo: reply.replyTo,
          reason: globalSkip,
          ...(adoptHint ? { hint: adoptHint } : {}),
        });
      }
    } else {
      const expectedRepo = `${state.owner}/${state.repo}`.toLowerCase();
      const matched: Array<{
        reply: Required<ReplyPlan>['replies'][number];
        initialThread: PrData['reviewThreads']['nodes'][number] | undefined;
      }> = resolveCandidates.map((reply) => ({
        reply,
        initialThread: pr.reviewThreads.nodes.find(
          (t) => t.root.nodes[0]?.databaseId === reply.replyTo,
        ),
      }));
      const batchLive = fetchLiveThreadsBatch(
        matched
          .map((item) => item.initialThread?.id)
          .filter((id): id is string => typeof id === 'string' && id !== ''),
      );
      for (const { reply, initialThread } of matched) {
        if (!initialThread || !initialThread.id) {
          outcome.resolveSkipped.push({
            replyTo: reply.replyTo,
            reason: 'thread_not_found',
          });
          continue;
        }
        // Retry at most once on a transient mutation transport error, always
        // re-running single-thread `fetchLiveThread` and every live guard
        // before attempting the mutation again.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const liveResult =
            attempt === 0
              ? (batchLive.get(initialThread.id) ?? { ok: false })
              : fetchLiveThread(initialThread.id);
          const guard = evaluateLiveThreadGuards({
            liveResult,
            initialThread,
            reply,
            pr,
            prNumber: args.pr,
            expectedRepo,
            head,
            state,
            done,
          });
          if (!guard.ok) {
            outcome.resolveSkipped.push({
              replyTo: reply.replyTo,
              reason: guard.reason,
            });
            break;
          }
          const resolved = resolveReviewThread(guard.threadId);
          if (resolved.resolved) {
            outcome.resolvedThreads.push(guard.threadId);
            break;
          }
          if (
            resolved.reason === 'request_failed' &&
            resolved.transient === true &&
            attempt === 0
          ) {
            continue;
          }
          outcome.resolveSkipped.push({
            replyTo: reply.replyTo,
            reason: resolved.reason,
            ...(resolved.transient === true
              ? { transient: true as const }
              : {}),
          });
          break;
        }
      }
    }
  }
  if (
    outcome.resolvedThreads.length > 0 &&
    (state.needsHuman?.length ?? 0) > 0
  ) {
    const afterResolve = pruneNeedsHuman(
      state.needsHuman ?? [],
      buildNeedsHumanPruneContext(pr, state, outcome.resolvedThreads),
    );
    if (afterResolve.length !== (state.needsHuman ?? []).length) {
      record({ needsHuman: afterResolve });
    }
  }
  return outcome;
}

export const replyCommand: CommandModule = {
  command: 'reply <pr> <plan>',
  describe:
    "Post a round's replies from a plan file and record the comments, failed checks and conflict it handled",
  builder: (yargs) =>
    yargs
      .positional('pr', {
        type: 'number',
        demandOption: true,
        describe: 'PR number',
      })
      .positional('plan', {
        type: 'string',
        demandOption: true,
        describe: 'Path of the reply plan (JSON)',
      })
      .option('post', {
        type: 'boolean',
        default: true,
        describe:
          'Post the replies and the summary; --no-post only records what was handled',
      })
      .option('resolve', {
        type: 'boolean',
        default: true,
        describe:
          'Resolve review threads marked fixed in the plan; --no-resolve leaves them open',
      })
      .option('task', TASK_OPTION),
  handler: (argv) => {
    writeStdoutLine(
      JSON.stringify(
        runReply({
          pr: Number(argv['pr']),
          planPath: String(argv['plan']),
          post: Boolean(argv['post']),
          resolve: Boolean(argv['resolve']),
          task: taskArg(argv),
        }),
      ),
    );
  },
};
