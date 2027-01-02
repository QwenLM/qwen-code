/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import type {
  BridgeSessionSummary,
  SessionPrInfo,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { INBOX_AGENT_EVENT_KINDS } from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { CANONICAL_GITHUB_PR_REPOSITORY } from '@qwen-code/settings/config/serve-settings.js';
import { z } from 'zod';
import type { DaemonStatusIssue } from '../daemon-status.js';

export const GITHUB_PR_EVENT_KINDS = [
  'pr_push',
  'pr_closed',
  'pr_reopened',
] as const;
export type GitHubPrEventKind = (typeof GITHUB_PR_EVENT_KINDS)[number];
export const GITHUB_PR_TASK_ACTIONS = ['review', 'verify-pr'] as const;
export type GitHubPrTaskAction = (typeof GITHUB_PR_TASK_ACTIONS)[number];

const identifier = z.string().regex(/^[\w.-]{1,160}$/);
export function normalizeRepositoryName(name: string) {
  const repository = name
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^(?:www\.)+/, '');
  let end = repository.length;
  while (repository[end - 1] === '/') end--;
  while (repository.endsWith('.git', end)) end -= 4;
  return repository.slice(0, end);
}
const repositoryName = z
  .string()
  .transform(normalizeRepositoryName)
  .pipe(
    z
      .string()
      .regex(
        CANONICAL_GITHUB_PR_REPOSITORY,
        'GitHub PR repository must be host/owner/repo',
      ),
  );
const githubPrPayload = z.object({
  deliveryId: z.string().trim().min(1),
  repository: repositoryName,
  prNumber: z.int().positive(),
  headSha: z.string().trim().min(1).toLowerCase(),
  workspaceId: z.string().trim().pipe(identifier),
  action: z.enum(GITHUB_PR_TASK_ACTIONS, {
    error: 'Unsupported GitHub PR task action',
  }),
});
export type GitHubPrEventPayload = z.infer<typeof githubPrPayload>;
export interface GitHubPrTask {
  kind: GitHubPrEventKind;
  payload: GitHubPrEventPayload;
  taskKey: string;
}

export function githubPrTaskKey(
  repository: string,
  prNumber: number,
  action: GitHubPrTaskAction,
): string {
  return `${repositoryName.parse(repository)}#${prNumber}:${action}`;
}

export function normalizeGitHubPrTask(
  input: GitHubPrEventPayload & { kind: GitHubPrEventKind },
): GitHubPrTask {
  const kind = z
    .enum(GITHUB_PR_EVENT_KINDS, { error: 'Unsupported GitHub PR event kind' })
    .parse(input.kind);
  const payload = githubPrPayload.parse(input);
  return {
    kind,
    payload,
    taskKey: githubPrTaskKey(
      payload.repository,
      payload.prNumber,
      payload.action,
    ),
  };
}

export interface InboxEvent {
  eventNumber?: number;
  id: string;
  version: string;
  kind: string;
  workspaceId?: string;
  sessionId?: string;
  summary: string;
  occurredAt: number;
  payload?: GitHubPrEventPayload;
  taskKey?: string;
}

const labels = {
  pr_push: 'Pull request updated',
  pr_closed: 'Pull request closed',
  pr_reopened: 'Pull request reopened',
  permission_requested: 'Permission required',
  question_asked: 'User answer required',
  turn_errored: 'Turn failed',
  sub_session_failed: 'Sub-session failed',
  turn_completed: 'Turn completed',
  sub_session_completed: 'Sub-session completed',
  pr_attention: 'Pull request needs attention',
  pr_ready_to_merge: 'Pull request ready to merge',
  pr_merged_cleanup: 'Pull request merged',
  daemon_issue: 'Daemon health issue',
} satisfies Record<
  (typeof INBOX_AGENT_EVENT_KINDS)[number] | GitHubPrEventKind,
  string
>;

type Kind = keyof typeof labels;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const record = z
  .object({
    id: digest,
    version: z.uuid(),
    fingerprint: digest,
    kind: z.enum(Object.keys(labels) as Kind[]),
    workspaceId: identifier.optional(),
    sessionId: identifier.optional(),
    occurredAt: z.int().nonnegative(),
    issue: z
      .string()
      .regex(/^[a-z_]{1,64}$/)
      .optional(),
    pr: z.int().positive().optional(),
    repository: z.string().optional(),
    headSha: z.string().optional(),
    payload: githubPrPayload.optional(),
  })
  .refine((r) => {
    if (GITHUB_PR_EVENT_KINDS.some((kind) => kind === r.kind)) {
      return (
        !!r.payload &&
        r.payload.workspaceId === r.workspaceId &&
        !r.sessionId &&
        !r.issue
      );
    }
    if (r.payload) return false;
    return r.kind === 'daemon_issue'
      ? !!r.issue && !r.workspaceId && !r.sessionId
      : !!r.workspaceId && !!r.sessionId && !r.issue;
  });
const numbered = record.safeExtend({ eventNumber: z.int().positive() });
type Row = z.infer<typeof numbered>;
const limit = 1000;
const windowRows = z.array(numbered).max(limit);
const snapshot = z.object({
  highWater: z.int().nonnegative(),
  rows: windowRows,
  history: windowRows,
});

function project(row: Row, published: number): InboxEvent {
  const {
    id,
    version,
    kind,
    workspaceId,
    sessionId,
    occurredAt,
    issue,
    pr,
    eventNumber,
  } = row;
  return {
    id,
    version,
    kind,
    workspaceId,
    sessionId,
    occurredAt,
    ...(eventNumber <= published ? { eventNumber } : {}),
    ...(row.payload && {
      payload: { ...row.payload },
      taskKey: githubPrTaskKey(
        row.payload.repository,
        row.payload.prNumber,
        row.payload.action,
      ),
    }),
    summary:
      labels[kind] +
      (issue
        ? `: ${issue}`
        : (row.payload?.prNumber ?? pr) !== undefined
          ? ` #${row.payload?.prNumber ?? pr}`
          : ''),
  };
}

const resolvedSnapshot = z.array(z.tuple([digest, z.uuid()])).max(limit);

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function prRepositoryFromUrl(url: string): string | undefined {
  const match =
    /^https:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/[1-9]\d*\/?$/i.exec(url);
  return match
    ? `${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}/${match[3]!.toLowerCase()}`
    : undefined;
}

export class InboxEvents {
  private readonly rows = new Map<string, Row>();
  private readonly running = new Map<string, string>();
  private readonly closed = new Set<string>();
  private readonly resolvedPr = new Map<string, string>();
  private readonly history = new Map<number, Row>();
  readonly restored: boolean = false;
  highWater = 0;
  revision = 0;

  constructor(saved?: unknown) {
    if (saved === undefined) return;
    let input = saved;
    if (Array.isArray(saved)) {
      if (saved.length > limit) return;
      const byId = new Map<string, z.infer<typeof record>>();
      for (const value of saved) {
        const parsed = record.safeParse(value);
        if (parsed.success) byId.set(parsed.data.id, parsed.data);
      }
      const rows: Row[] = [];
      for (const row of byId.values())
        rows.push({ ...row, eventNumber: rows.length + 1 });
      input = { highWater: rows.length, rows, history: [] };
    }
    const parsed = snapshot.safeParse(input);
    if (!parsed.success) return;
    const { highWater, rows, history } = parsed.data;
    const all = [...rows, ...history];
    if (
      all.some((row) => row.eventNumber > highWater) ||
      new Set(all.map((row) => row.eventNumber)).size !== all.length ||
      new Set(all.map((row) => `${row.id}:${row.version}`)).size !==
        all.length ||
      new Set(rows.map((row) => row.id)).size !== rows.length
    )
      return;
    for (const row of rows) this.rows.set(row.id, row);
    for (const row of history) this.history.set(row.eventNumber, row);
    this.highWater = highWater;
    this.restored = true;
    if (Array.isArray(saved)) this.revision++;
  }

  serialize(): string {
    return JSON.stringify({
      highWater: this.highWater,
      rows: [...this.rows.values()],
      history: [...this.history.values()],
    });
  }

  fingerprintOf(id: string): string | undefined {
    return this.rows.get(id)?.fingerprint;
  }

  refs(): Array<Pick<InboxEvent, 'id' | 'version'>> {
    return [...this.rows.values()].map(({ id, version }) => ({
      id,
      version,
    }));
  }

  closedIds(): string[] {
    return [...this.closed];
  }

  hasRow(id: string): boolean {
    return this.rows.has(id);
  }

  resolvedPrAttention(): ReadonlyMap<string, string> {
    return new Map(this.resolvedPr);
  }

  forgetResolvedPrAttention(ids: readonly string[]): void {
    for (const id of ids) this.resolvedPr.delete(id);
  }

  livePrAttention(): Array<{
    workspaceId: string;
    correlationKey: string;
    id: string;
    version: string;
    headSha?: string;
  }> {
    const out: Array<{
      workspaceId: string;
      correlationKey: string;
      id: string;
      version: string;
      headSha?: string;
    }> = [];
    for (const r of this.rows.values()) {
      if (r.kind !== 'pr_attention' || !r.workspaceId || !r.pr) continue;
      const bound = this.observed.get(r)?.pr;
      const repo =
        r.repository ?? (bound ? prRepositoryFromUrl(bound.url) : undefined);
      if (!repo) continue;
      const head = bound?.activity?.headSha ?? r.headSha;
      out.push({
        workspaceId: r.workspaceId,
        correlationKey: JSON.stringify([r.workspaceId, 'pr', repo, r.pr]),
        id: r.id,
        version: r.version,
        ...(head ? { headSha: head } : {}),
      });
    }
    return out;
  }

  restoreResolvedPrAttention(saved: unknown): void {
    const parsed = resolvedSnapshot.safeParse(saved);
    if (!parsed.success) return;
    for (const [id, version] of parsed.data) {
      if (!this.rows.has(id) && this.resolvedPr.size < limit) {
        this.resolvedPr.set(id, version);
      }
    }
  }

  serializeResolvedPrAttention(): string {
    return JSON.stringify([...this.resolvedPr.entries()]);
  }

  private markResolvedPrAttention(id: string, version: string): void {
    this.resolvedPr.delete(id);
    if (this.resolvedPr.size >= limit) {
      const oldest = this.resolvedPr.keys().next().value;
      if (oldest !== undefined) this.resolvedPr.delete(oldest);
    }
    this.resolvedPr.set(id, version);
    this.revision++;
  }

  private clearResolvedPrAttention(id: string): void {
    if (this.resolvedPr.delete(id)) this.revision++;
  }

  current(visible: ReadonlySet<string>, published: number): InboxEvent[] {
    return [...this.rows.values()]
      .filter((r) => !r.workspaceId || visible.has(r.workspaceId))
      .reverse()
      .map((row) => project(row, published));
  }

  lookup(
    eventNumber: number,
    visible: ReadonlySet<string>,
  ): InboxEvent | undefined {
    const row =
      this.history.get(eventNumber) ??
      [...this.rows.values()].find((r) => r.eventNumber === eventNumber);
    if (row && (!row.workspaceId || visible.has(row.workspaceId)))
      return project(row, this.highWater);
    return undefined;
  }

  private remove(id: string): void {
    const row = this.rows.get(id);
    if (!row) return;
    this.rows.delete(id);
    this.history.set(row.eventNumber, row);
    if (this.history.size > limit)
      this.history.delete(this.history.keys().next().value!);
    this.revision++;
  }

  removeSession(workspaceId: string, sessionId: string): void {
    for (const [id, row] of this.rows) {
      if (row.workspaceId === workspaceId && row.sessionId === sessionId) {
        this.remove(id);
      }
    }
    this.running.delete(hash([workspaceId, sessionId, 'turn']));
  }

  pruneCompleted(nowMs: number = Date.now(), ttlMs: number = 86_400_000): void {
    for (const [id, row] of this.rows) {
      if (
        (row.kind === 'turn_completed' ||
          row.kind === 'sub_session_completed') &&
        nowMs - row.occurredAt >= ttlMs
      ) {
        this.remove(id);
      }
    }
  }

  sessionIdsForWorkspace(workspaceId: string): string[] {
    const ids = new Set<string>();
    for (const row of this.rows.values()) {
      if (row.workspaceId === workspaceId && row.sessionId) {
        ids.add(row.sessionId);
      }
    }
    return [...ids];
  }

  private put(
    id: string,
    kind: Kind,
    signal: unknown,
    fields: Pick<Row, 'workspaceId' | 'sessionId' | 'issue' | 'pr'>,
  ): void {
    const fingerprint = hash([kind, signal]);
    if (this.rows.get(id)?.fingerprint === fingerprint) return;
    if (this.highWater === Number.MAX_SAFE_INTEGER) {
      this.remove(id);
      return;
    }
    // Replaying more than a full window in scan order must not churn every version.
    if (this.rows.size === limit && !this.rows.has(id)) {
      const oldest = this.rows.values().next().value!;
      if (Date.now() - oldest.occurredAt < 86_400_000) return;
      this.remove(oldest.id);
    }
    this.remove(id);
    this.rows.set(id, {
      eventNumber: ++this.highWater,
      id,
      kind,
      ...fields,
      fingerprint,
      version: randomUUID(),
      occurredAt: Date.now(),
    });
    this.revision++;
  }

  issues(issues: readonly DaemonStatusIssue[]): void {
    const codes = new Map<string, DaemonStatusIssue['severity']>();
    for (const { code, severity } of issues)
      if (codes.get(code) !== 'error') codes.set(code, severity);
    for (const row of this.rows.values())
      if (row.issue && !codes.has(row.issue)) this.remove(row.id);
    for (const [issue, severity] of codes)
      this.put(hash(['daemon', issue]), 'daemon_issue', severity, { issue });
  }

  session(workspaceId: string, session: BridgeSessionSummary): void {
    const { sessionId, parentSessionId, updatedAt, pendingInteractions } =
      session;
    if (
      !identifier.safeParse(sessionId).success ||
      !identifier.safeParse(workspaceId).success
    )
      return;
    const fields = { workspaceId, sessionId };
    const key = (slot: string) => hash([workspaceId, sessionId, slot]);
    const blocking =
      session.isWaitingForPermission ||
      session.isWaitingForUserQuestion ||
      !!session.pendingInteractionCount;
    for (const [kind, waiting, interaction] of [
      ['permission_requested', session.isWaitingForPermission, 'permission'],
      ['question_asked', session.isWaitingForUserQuestion, 'user_question'],
    ] as const) {
      if (waiting)
        this.put(
          key(kind),
          kind,
          pendingInteractions
            ?.filter((p) => p.kind === interaction)
            .map((p) => p.requestId)
            .sort(),
          fields,
        );
      else if (waiting === false) this.remove(key(kind));
    }
    const turn = key('turn');
    if (session.hasTurnError) {
      this.running.delete(turn);
      this.put(
        turn,
        parentSessionId ? 'sub_session_failed' : 'turn_errored',
        updatedAt,
        fields,
      );
    } else if (
      session.hasActivePrompt ||
      blocking ||
      session.pendingPromptCount
    ) {
      this.remove(turn);
      this.running.set(turn, session.createdAt);
      if (this.running.size > limit)
        this.running.delete(this.running.keys().next().value!);
    } else if (session.hasTurnError === false) {
      const sameInstance = this.running.get(turn) === session.createdAt;
      if (this.running.delete(turn) && sameInstance)
        this.put(
          turn,
          parentSessionId ? 'sub_session_completed' : 'turn_completed',
          updatedAt,
          fields,
        );
      else if (
        this.rows.get(turn)?.kind.endsWith('failed') ||
        this.rows.get(turn)?.kind === 'turn_errored'
      )
        this.remove(turn);
    }
  }

  private readonly observed = new WeakMap<
    Row,
    { owner: object; pr: SessionPrInfo }
  >();

  prBinding(event: InboxEvent, owner: object) {
    const row = this.rows.get(event.id);
    if (
      !row ||
      row.version !== event.version ||
      row.kind !== event.kind ||
      row.workspaceId !== event.workspaceId ||
      row.sessionId !== event.sessionId
    )
      return;
    const match = this.observed.get(row);
    return match?.owner === owner ? structuredClone(match.pr) : undefined;
  }

  prs(
    workspaceId: string,
    sessionId: string,
    prs: readonly SessionPrInfo[],
    owner?: object,
  ): void {
    if (
      !identifier.safeParse(sessionId).success ||
      !identifier.safeParse(workspaceId).success
    )
      return;
    for (const pr of prs) {
      const { url, number, state, activity: a, source } = pr;
      if (!Number.isSafeInteger(number) || number <= 0) continue;
      const id = hash([workspaceId, sessionId, 'pr', url]);
      const previous = this.rows.get(id);
      if (previous) this.observed.delete(previous);
      const repo = prRepositoryFromUrl(url);
      const fields = {
        workspaceId,
        sessionId,
        pr: number,
        ...(repo ? { repository: repo } : {}),
        ...(pr.activity?.headSha ? { headSha: pr.activity.headSha } : {}),
      };
      if (source === 'review' || state === 'closed') {
        const had = this.rows.has(id);
        if (previous?.kind === 'pr_attention') {
          this.markResolvedPrAttention(id, previous.version);
        }
        this.remove(id);
        if (!this.closed.has(id)) {
          if (this.closed.size >= limit)
            this.closed.delete(this.closed.values().next().value!);
          this.closed.add(id);
          if (!had) this.revision++;
        }
        continue;
      }
      if (this.closed.delete(id)) this.revision++;
      if (state === 'merged') {
        this.clearResolvedPrAttention(id);
        this.put(id, 'pr_merged_cleanup', number, fields);
      } else if (state === 'open' && a) {
        const threads = a.unresolvedReviewThreads ?? 0;
        const fresh =
          a.commentsObservedAt &&
          Date.parse(a.commentsObservedAt) >= Date.parse(a.observedAt);
        const awaitingReview =
          a.inboxAttention?.complete &&
          a.inboxAttention.headSha === a.headSha &&
          Date.parse(a.inboxAttention.validUntil) > Date.now() &&
          a.inboxAttention.reasons.some(
            (reason) => reason.kind === 'review' && reason.state === 'waiting',
          );
        if (
          a.checks === 'failing' ||
          a.mergeable === 'conflicting' ||
          (a.reviewDecision === 'changes_requested' && !awaitingReview) ||
          threads > 0 ||
          a.mergeStateStatus === 'behind'
        ) {
          this.clearResolvedPrAttention(id);
          this.put(
            id,
            'pr_attention',
            [
              a.headSha,
              ...(a.inboxAttention?.reasons
                .filter((reason) => reason.state === 'action')
                .map((reason) => `${reason.kind}:${reason.key}`)
                .sort() ?? []),
              a.checks,
              a.failingChecksTotal,
              a.failingChecks,
              a.mergeable,
              a.reviewDecision,
              threads,
              a.mergeStateStatus,
            ],
            fields,
          );
        } else if (
          fresh &&
          !awaitingReview &&
          !a.isDraft &&
          a.checks !== 'pending' &&
          a.reviewDecision !== 'review_required' &&
          (a.mergeStateStatus === 'clean' || a.mergeStateStatus === 'has_hooks')
        ) {
          this.clearResolvedPrAttention(id);
          this.put(id, 'pr_ready_to_merge', a.headSha, fields);
        } else {
          if (
            fresh ||
            awaitingReview ||
            previous?.kind === 'pr_ready_to_merge'
          ) {
            if (previous?.kind === 'pr_attention') {
              this.markResolvedPrAttention(id, previous.version);
            }
            this.remove(id);
          }
          continue;
        }
      } else continue;
      const row = this.rows.get(id);
      if (
        owner &&
        row?.pr === number &&
        prs.filter((p) => p.url === url).length === 1
      )
        this.observed.set(row, { owner, pr: structuredClone(pr) });
    }
  }
}
