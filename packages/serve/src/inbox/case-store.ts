/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
  inboxModelRoutingAuditSchema,
  type InboxModelRoutingAudit,
} from './model-pool-runtime.js';
import {
  RESTRICTED_READONLY_PLAYBOOK_ID,
  sanitizeReadOnlyDiagnosisSummary,
} from './readonly-diagnosis.js';

const id = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value === value.trim());
const revision = z.int().nonnegative();
const ref = z.strictObject({ id, version: id });
export const caseState = z.enum([
  'pending',
  'analyzing',
  'awaiting_user',
  'deferred',
  'ready',
  'dispatching',
  'running',
  'verifying',
  'completed',
  'cancelled',
]);
const decision = z.strictObject({
  id,
  caseRevision: revision,
  settingsRevision: revision,
  action: z.enum([
    'defer',
    'escalate_human',
    'dismiss_event',
    'complete_case',
    'dispatch_playbook',
    'resume_session',
    'archive_session',
    'create_session',
  ]),
  reason: z.string().max(2048),
  expectedOutcome: z.string().max(2048),
  playbookId: id.optional(),
  targetSessionId: id.optional(),
});
const item = z.strictObject({
  id,
  correlationKey: z.string(),
  workspaceId: id,
  eventRefs: z.array(ref).min(1),
  sessionId: id.optional(),
  policyIds: z.array(id),
  state: caseState,
  title: z.string().max(512),
  summary: z.string().max(2048),
  revision,
  attempts: revision,
  createdAt: revision,
  updatedAt: revision,
  decision: decision.optional(),
  modelRouting: inboxModelRoutingAuditSchema.optional(),
});
const receipt = z.strictObject({ id, sessionId: id, turnId: id.optional() });
const failure = z.strictObject({
  id,
  sessionId: id,
  terminal: z.enum(['error', 'cancelled']),
});
const evidence = z.strictObject({
  head: id,
  threads: z.array(id),
  signals: z.array(id),
});
const entry = z.strictObject({
  evidence: evidence.optional(),
  verified: z.strictObject({ head: id, at: revision }).optional(),
  proposedMode: z.enum(['assist', 'automatic']).optional(),
  diagnosedHead: id.optional(),
  diagnosedSummary: z.string().max(2048).optional(),
  diagnosedScope: z.array(id).max(32).optional(),
  failureReviewHead: id.optional(),
  eventSummary: z.string().max(2048).optional(),
  case: item,
  seen: z.array(ref).min(1),
  proposals: z
    .array(
      z.strictObject({
        id,
        action: decision.shape.action,
        targetSessionId: id.optional(),
        eventRefs: z.array(ref).min(1),
      }),
    )
    .optional(),
  legacyRefs: z.array(ref).min(1).optional(),
  history: z.array(
    z.strictObject({
      at: revision,
      state: caseState,
      reason: id,
      decisionId: id.optional(),
    }),
  ),
  feedback: z.array(
    z.strictObject({
      caseId: id,
      decisionId: id,
      feedback: id,
      outcome: id,
      at: revision,
    }),
  ),
  ready: z.strictObject({ revision, decisionId: id }).optional(),
  manual: z.boolean().optional(),
  intents: z.array(
    z.strictObject({
      key: id,
      decisionId: id,
      action: decision.shape.action,
      target: id.optional(),
      playbookId: id.optional(),
      head: id.optional(),
      signals: z.array(id).optional(),
      policyIds: z.array(id).optional(),
      proposedMode: z.enum(['assist', 'automatic']).optional(),
      title: z.string().max(512).optional(),
      worktree: z.boolean().optional(),
      threads: z.array(id).optional(),
      modelRouting: inboxModelRoutingAuditSchema.optional(),
      receipt: receipt.optional(),
      failure: failure.optional(),
    }),
  ),
  review: z.boolean(),
});
export const caseChoice = z
  .strictObject({
    revision,
    decisionId: id.optional(),
    choice: z.enum([
      'accept',
      'reject',
      'redirect',
      'defer',
      'cancel',
      'retry',
    ]),
    sessionId: id.optional(),
    expectedHead: z.string().min(1).max(512).optional(),
  })
  .refine((v) => (v.choice === 'redirect') === (v.sessionId !== undefined))
  .refine(
    (v) =>
      v.choice === 'cancel' ||
      v.choice === 'retry' ||
      v.decisionId !== undefined,
  );
const signal = z.strictObject({
  workspaceId: id,
  event: ref,
  title: item.shape.title,
  summary: item.shape.summary,
  source: z.union([
    z.strictObject({
      repository: id.regex(/^[\w.-]+(?::\d+)?\/[\w.-]+\/[\w.-]+$/),
      pr: z.int().positive(),
    }),
    z.strictObject({ sessionId: id, turnId: id }),
  ]),
});
export type InboxCase = z.infer<typeof item>;
export type InboxDecision = z.infer<typeof decision>;
type Entry = z.infer<typeof entry>;
type State = InboxCase['state'];
type Dependencies = {
  file: string;
  visible: (workspaceId: string) => boolean;
  settingsRevision: () => number;
  canRedirect: (workspaceId: string, sessionId: string) => boolean;
};
export class CaseError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    detail?: string,
    readonly code?: string,
  ) {
    super(
      detail
        ? `Inbox case error: ${status} (${detail})`
        : `Inbox case error: ${status}`,
    );
  }
}
function check(
  condition: unknown,
  status: 400 | 403 | 404 | 409 = 409,
  detail?: string,
): asserts condition {
  if (!condition) throw new CaseError(status, detail);
}
function terminal(state: State) {
  return state === 'completed' || state === 'cancelled';
}
function clearPlan(row: Entry) {
  delete row.case.decision;
  delete row.ready;
  row.case.policyIds = [];
}
function unresolved(row: Entry) {
  return row.intents.some((i) => !i.receipt && !i.failure);
}
function manualNotice(row: Entry) {
  if (row.manual !== undefined) return row.manual;
  const reason = row.history.at(-1)?.reason;
  if (
    reason === 'pr_merged_before_verification' ||
    reason === 'pr_closed_before_verification'
  )
    return true;
  if (row.case.decision) return false;
  return (
    reason === 'human_review' ||
    reason === 'pr_ready_to_merge' ||
    reason === 'pr_merged_cleanup'
  );
}
function autoCancelHold(row: Entry) {
  return (
    !['pending', 'analyzing', 'awaiting_user', 'deferred', 'ready'].includes(
      row.case.state,
    ) ||
    unresolved(row) ||
    manualNotice(row) ||
    row.review
  );
}
function correlation(input: z.infer<typeof signal>) {
  const s = input.source;
  return JSON.stringify(
    'repository' in s
      ? [input.workspaceId, 'pr', s.repository.toLowerCase(), s.pr]
      : [input.workspaceId, 'turn', s.sessionId, s.turnId],
  );
}

export function createInboxCaseStore(deps: Dependencies) {
  const rows = new Map<string, Entry>();
  let raw: string | undefined;
  try {
    const stat = lstatSync(deps.file);
    if (
      !stat.isFile() ||
      (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077))
    )
      throw new Error('Unsafe inbox case journal');
    raw = readFileSync(deps.file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (raw !== undefined) {
    for (const row of z.array(entry).parse(JSON.parse(raw))) {
      check(!rows.has(row.case.id));
      rows.set(row.case.id, row);
    }
  }
  function lookup(caseId: string) {
    const row = rows.get(caseId);
    check(row && deps.visible(row.case.workspaceId), 404);
    return row;
  }
  function createVisibilityCache() {
    const seen = new Map<string, boolean>();
    return (workspaceId: string) => {
      let allowed = seen.get(workspaceId);
      if (allowed === undefined) {
        allowed = deps.visible(workspaceId);
        seen.set(workspaceId, allowed);
      }
      return allowed;
    };
  }
  function edit(caseId: string, expected: number, states: State[]) {
    const row = lookup(caseId);
    check(row.case.revision === expected && states.includes(row.case.state));
    return structuredClone(row);
  }
  function writeRows(next: Map<string, Entry>) {
    mkdirSync(dirname(deps.file), { recursive: true, mode: 0o700 });
    const tmp = `${deps.file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify([...next.values()]), {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      });
      renameSync(tmp, deps.file);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }
  function transition(
    row: Entry,
    state: State,
    reason: string,
    decisionId = row.case.decision?.id,
  ) {
    const c = row.case;
    const at = Date.now();
    c.state = state;
    c.updatedAt = at;
    c.revision++;
    row.history.push({ at, state, reason, decisionId });
    if (state !== 'ready') delete row.ready;
    return entry.parse(row);
  }
  function save(
    row: Entry,
    state: State,
    reason: string,
    decisionId = row.case.decision?.id,
  ) {
    const validated = transition(row, state, reason, decisionId);
    const next = new Map(rows).set(validated.case.id, validated);
    writeRows(next);
    rows.set(validated.case.id, validated);
    return structuredClone(validated.case);
  }
  function record(row: Entry, feedback: string, outcome: string) {
    const decisionId = row.case.decision?.id;
    if (decisionId)
      row.feedback.push({
        caseId: row.case.id,
        decisionId,
        feedback,
        outcome,
        at: Date.now(),
      });
  }
  function interruption(original: Entry) {
    return original.case.state === 'dispatching'
      ? (['awaiting_user', 'receipt_unknown'] as const)
      : original.case.state === 'analyzing'
        ? (['pending', 'analysis_interrupted'] as const)
        : undefined;
  }
  let recovered: Map<string, Entry> | undefined;
  for (const original of rows.values()) {
    const next = interruption(original);
    if (!next) continue;
    const validated = transition(structuredClone(original), next[0], next[1]);
    (recovered ??= new Map(rows)).set(validated.case.id, validated);
  }
  if (recovered) {
    writeRows(recovered);
    for (const [id, row] of recovered) rows.set(id, row);
  }
  function settleUndelivered(
    row: Entry,
    key: string,
    reason = 'not_delivered',
    modelRouting?: InboxModelRoutingAudit,
  ) {
    const intent = row.intents.at(-1);
    check(intent && intent.key === key && !intent.receipt && !intent.failure);
    // Only a proven negative can release the slot. Never fabricate a receipt.
    row.intents.pop();
    if (modelRouting !== undefined) {
      row.case.modelRouting = inboxModelRoutingAuditSchema.parse(
        structuredClone(modelRouting),
      );
    } else {
      delete row.case.modelRouting;
    }
    record(row, 'result', reason);
    return save(
      row,
      row.case.state === 'cancelled' ? 'cancelled' : 'awaiting_user',
      reason,
    );
  }
  return {
    recoverInterrupted(id: string) {
      const original = lookup(id);
      const next = interruption(original);
      if (!next) return;
      const validated = transition(structuredClone(original), next[0], next[1]);
      writeRows(new Map(rows).set(id, validated));
      rows.set(id, validated);
    },
    recoverRef(id: string, from: string, to: string) {
      if (from === to) return;
      const next = new Map(rows);
      let changed = false;
      for (const original of rows.values()) {
        const row = structuredClone(original);
        let touched = false;
        const seenHasFrom = row.seen.some(
          (r) => r.id === id && r.version === from,
        );
        const singleSeen = seenHasFrom && row.seen.length === 1;
        if (
          seenHasFrom &&
          !row.seen.some((r) => r.id === id && r.version === to)
        ) {
          row.seen.push({ id, version: to });
          touched = true;
        }
        if (
          !terminal(row.case.state) &&
          row.case.eventRefs.some((r) => r.id === id && r.version === from)
        ) {
          row.case.eventRefs = row.case.eventRefs.map((r) =>
            r.id === id && r.version === from ? { id, version: to } : r,
          );
          if (!row.seen.some((r) => r.id === id && r.version === to)) {
            row.seen.push({ id, version: to });
          }
          touched = true;
        }
        for (const proposal of row.proposals ?? []) {
          if (
            proposal.eventRefs.some((r) => r.id === id && r.version === from) &&
            !proposal.eventRefs.some((r) => r.id === id && r.version === to)
          ) {
            proposal.eventRefs.push({ id, version: to });
            if (!row.seen.some((r) => r.id === id && r.version === to)) {
              row.seen.push({ id, version: to });
            }
            touched = true;
          }
        }
        if (singleSeen) {
          // `seen` is append-only, so a single-ref legacy reset can only run
          // before an alias chain exists; later recoveries extend it.
          row.legacyRefs = [
            { id, version: from },
            { id, version: to },
          ];
          touched = true;
        } else if (
          row.legacyRefs?.some((r) => r.id === id && r.version === from) &&
          !row.legacyRefs.some((r) => r.id === id && r.version === to)
        ) {
          row.legacyRefs.push({ id, version: to });
          touched = true;
        }
        if (!touched) continue;
        next.set(row.case.id, entry.parse(row));
        changed = true;
      }
      if (!changed) return;
      writeRows(next);
      for (const [caseId, row] of next) rows.set(caseId, row);
    },
    ingest(
      value: z.input<typeof signal>,
      humanReview: boolean | string = false,
    ) {
      const parsed = signal.safeParse(value);
      check(parsed.success, 400);
      const input = parsed.data;
      const notice = typeof humanReview === 'string' ? humanReview : undefined;
      check(deps.visible(input.workspaceId), 403);
      const source = input.source;
      const origin =
        'turnId' in source
          ? [...rows.values()].find(
              (row) =>
                row.case.workspaceId === input.workspaceId &&
                row.intents.some(
                  ({ receipt }) =>
                    receipt?.sessionId === source.sessionId &&
                    receipt.turnId === source.turnId,
                ),
            )
          : undefined;
      if (!origin && 'turnId' in source) {
        // A turn can reach the collector before its dispatch receipt is durable.
        const blocked = [...rows.values()].find(
          (row) =>
            row.case.workspaceId === input.workspaceId &&
            row.intents.some(
              (intent) =>
                !intent.receipt &&
                !intent.failure &&
                (intent.target ?? row.case.decision?.targetSessionId) ===
                  source.sessionId,
            ),
        );
        check(
          !blocked,
          409,
          blocked
            ? `ambiguous turn for pending intent on session ${source.sessionId} (case ${blocked.case.id})`
            : undefined,
        );
      }
      // Worker notifications must not invalidate a proposal or become PR evidence.
      if (origin)
        return { accepted: false, case: structuredClone(origin.case) };
      const key = correlation(input);
      const event = input.event;
      let active: Entry | undefined;
      for (const row of rows.values()) {
        if (row.case.workspaceId !== input.workspaceId) continue;
        if (
          row.seen.some((r) => r.id === event.id && r.version === event.version)
        ) {
          check(row.case.correlationKey === key);
          return { accepted: false, case: structuredClone(row.case) };
        }
        if (row.case.correlationKey === key && !terminal(row.case.state))
          active = row;
      }
      const row: Entry = active
        ? structuredClone(active)
        : {
            case: {
              id: randomUUID(),
              correlationKey: key,
              workspaceId: input.workspaceId,
              eventRefs: [],
              policyIds: [],
              state: 'pending',
              title: input.title,
              summary: input.summary,
              revision: 0,
              attempts: 0,
              createdAt: Date.now(),
              updatedAt: Date.now(),
              ...('sessionId' in input.source
                ? { sessionId: input.source.sessionId }
                : {}),
            },
            seen: [],
            history: [],
            feedback: [],
            intents: [],
            review: false,
          };
      const c = row.case;
      row.seen.push(event);
      c.eventRefs = c.eventRefs.filter((r) => r.id !== event.id).concat(event);
      c.title = input.title;
      c.summary = input.summary;
      row.eventSummary = input.summary;
      if (
        row.diagnosedHead &&
        row.diagnosedSummary &&
        (!row.evidence?.head || row.evidence.head === row.diagnosedHead)
      ) {
        const scope = row.diagnosedScope?.length
          ? row.diagnosedScope.join(', ')
          : 'no actionable signals';
        c.summary =
          `Previous read-only diagnosis for head ${row.diagnosedHead.slice(0, 12)} ` +
          `(scope: ${scope}): ${row.diagnosedSummary}`.slice(0, 2048);
      }
      const tracking =
        c.state === 'verifying' ||
        c.state === 'dispatching' ||
        c.state === 'running' ||
        unresolved(row);
      delete row.verified;
      if (humanReview) row.manual = true;
      else delete row.manual;
      if (tracking) row.review = true;
      else clearPlan(row);
      if (!tracking && humanReview)
        return {
          accepted: true,
          case: save(row, 'awaiting_user', notice ?? 'human_review'),
        };
      return {
        accepted: true,
        case: save(
          row,
          tracking ? c.state : 'pending',
          tracking
            ? humanReview
              ? (notice ?? 'human_review')
              : 'review_required'
            : 'evidence',
        ),
      };
    },
    *reconciling() {
      const isVisible = createVisibilityCache();
      for (const { case: c, intents, feedback } of rows.values()) {
        const last = intents.at(-1);
        if (
          last &&
          !last.failure &&
          c.state !== 'dispatching' &&
          (!last.receipt ||
            c.state === 'running' ||
            c.state === 'verifying' ||
            (last.action === 'archive_session' &&
              !feedback.some(
                (f) =>
                  f.feedback === 'undo' && f.decisionId === last.decisionId,
              ))) &&
          isVisible(c.workspaceId)
        )
          yield structuredClone(c);
      }
    },
    *scheduling() {
      const isVisible = createVisibilityCache();
      for (const row of rows.values()) {
        const c = row.case;
        const uncertain = unresolved(row);
        if (
          !terminal(c.state) &&
          (uncertain ||
            [
              'pending',
              'analyzing',
              'ready',
              'dispatching',
              'running',
            ].includes(c.state)) &&
          isVisible(c.workspaceId)
        )
          yield structuredClone(c);
      }
    },
    list({
      state,
      workspaceId,
      correlationKey,
      decisionId,
      cursor,
      limit = 25,
      order = 'insertion',
    }: {
      state?: State;
      workspaceId?: string;
      correlationKey?: string;
      decisionId?: string;
      cursor?: string;
      limit?: number;
      order?: 'insertion' | 'recent';
    } = {}) {
      const isVisible = createVisibilityCache();
      const visible = [...rows.values()].filter(
        (r) =>
          (!state || r.case.state === state) &&
          (workspaceId === undefined || r.case.workspaceId === workspaceId) &&
          (!correlationKey || r.case.correlationKey === correlationKey) &&
          (decisionId === undefined || r.case.decision?.id === decisionId) &&
          isVisible(r.case.workspaceId),
      );
      if (order === 'recent') {
        visible.sort(
          (a, b) =>
            b.case.updatedAt - a.case.updatedAt ||
            (a.case.id < b.case.id ? -1 : a.case.id > b.case.id ? 1 : 0),
        );
      }
      const start = cursor
        ? visible.findIndex((r) => r.case.id === cursor) + 1
        : 0;
      check(!cursor || start > 0, 400);
      const items = visible
        .slice(start, start + limit)
        .map((r) => structuredClone(r.case));
      return {
        items,
        ...(start + limit < visible.length
          ? { nextCursor: items.at(-1)?.id }
          : {}),
      };
    },
    trace(workspaceId: string, event: z.infer<typeof ref>) {
      if (!deps.visible(workspaceId)) return [];
      const matches = (r: z.infer<typeof ref>) =>
        r.id === event.id && r.version === event.version;
      return [...rows.values()].flatMap((row) => {
        const c = row.case;
        if (c.workspaceId !== workspaceId || !row.seen.some(matches)) return [];
        const snapshots = row.proposals ?? [];
        const plans = new Map(
          snapshots
            .filter((p) => p.eventRefs.some(matches))
            .map((p) => [p.id, p]),
        );
        const ids = new Set(plans.keys());
        // Legacy aliases fail closed unless they cover every seen ref; see
        // docs/design/inbox-number-s3.md for the recovery invariant.
        const legacyUnambiguous =
          row.seen.length === 1 ||
          (row.legacyRefs !== undefined &&
            row.seen.length === row.legacyRefs.length &&
            row.seen.every((r) =>
              row.legacyRefs!.some(
                (l) => l.id === r.id && l.version === r.version,
              ),
            ));
        if (legacyUnambiguous) {
          const snapshotted = new Set(snapshots.map((p) => p.id));
          if (c.decision && !snapshotted.has(c.decision.id))
            ids.add(c.decision.id);
          for (const h of row.history)
            if (h.decisionId && !snapshotted.has(h.decisionId))
              ids.add(h.decisionId);
        }
        const decisions = [...ids].map((id) => {
          const plan =
            plans.get(id) ?? (c.decision?.id === id ? c.decision : undefined);
          return {
            id,
            action: plan?.action,
            targetSessionId: plan?.targetSessionId,
          };
        });
        const history = row.history.filter(
          (h) => h.decisionId && ids.has(h.decisionId),
        );
        const executions = row.intents
          .filter((i) => ids.has(i.decisionId))
          .map((i) => ({
            decisionId: i.decisionId,
            action: i.action,
            sessionId: i.receipt?.sessionId ?? i.failure?.sessionId ?? i.target,
            acknowledged: !!i.receipt,
            failure: i.failure?.terminal,
          }));
        return [
          {
            caseId: c.id,
            decisions,
            history: structuredClone(history),
            executions,
          },
        ];
      });
    },
    get(caseId: string) {
      const { case: c, history } = lookup(caseId);
      return structuredClone({ case: c, history });
    },
    canAutoCancel(caseId: string): boolean {
      const row = rows.get(caseId);
      return (
        !!row && deps.visible(row.case.workspaceId) && !autoCancelHold(row)
      );
    },
    journal(caseId: string) {
      const {
        feedback,
        intents,
        review,
        evidence,
        verified,
        proposedMode,
        diagnosedHead,
        diagnosedSummary,
        diagnosedScope,
        failureReviewHead,
      } = lookup(caseId);
      return structuredClone({
        feedback,
        intents,
        review,
        evidence,
        failureReviewHead,
        verified,
        proposedMode,
        diagnosedHead,
        diagnosedSummary,
        diagnosedScope,
      });
    },
    analyze(caseId: string, expected: number, observedHead?: string) {
      const row = edit(caseId, expected, ['pending']);
      delete row.failureReviewHead;
      const superseded =
        !!row.diagnosedHead &&
        !!observedHead &&
        row.diagnosedHead !== observedHead;
      if (superseded) {
        delete row.diagnosedHead;
        delete row.diagnosedSummary;
        delete row.diagnosedScope;
        row.case.summary = row.eventSummary ?? row.case.title;
        row.review = false;
      }
      return save(
        row,
        'analyzing',
        superseded ? 'diagnosis_superseded' : 'analysis',
      );
    },
    propose(
      caseId: string,
      expected: number,
      plan: Omit<InboxDecision, 'id' | 'caseRevision'>,
      policyIds: string[],
      mode: 'assist' | 'automatic',
      snapshot?: z.input<typeof evidence>,
    ) {
      const row = edit(caseId, expected, ['analyzing']);
      check(plan.settingsRevision === deps.settingsRevision());
      const d = decision.parse({
        ...plan,
        id: randomUUID(),
        caseRevision: expected + 1,
      });
      check(mode === 'assist' || mode === 'automatic', 400);
      if (d.action === 'create_session') {
        check(!d.targetSessionId, 400);
        check(!row.intents.some((i) => i.action === 'create_session'));
      }
      if (
        ['resume_session', 'archive_session', 'dispatch_playbook'].includes(
          d.action,
        )
      )
        check(d.targetSessionId, 400);
      if (d.action === 'dispatch_playbook') check(d.playbookId, 400);
      row.evidence = snapshot;
      row.case.decision = d;
      (row.proposals ??= []).push({
        id: d.id,
        action: d.action,
        targetSessionId: d.targetSessionId,
        eventRefs: row.case.eventRefs,
      });
      row.case.policyIds = policyIds;
      row.review = false;
      row.proposedMode = mode;
      if (d.action === 'defer') return save(row, 'deferred', 'defer');
      if (mode === 'assist' || d.action === 'escalate_human')
        return save(row, 'awaiting_user', 'proposed');
      row.ready = { revision: d.caseRevision, decisionId: d.id };
      return save(row, 'ready', 'automatic');
    },
    decide(caseId: string, input: z.input<typeof caseChoice>) {
      const parsed = caseChoice.safeParse(input);
      check(parsed.success, 400);
      const { revision, choice, decisionId, sessionId, expectedHead } =
        parsed.data;
      const row = edit(
        caseId,
        revision,
        choice === 'cancel'
          ? [
              'pending',
              'analyzing',
              'awaiting_user',
              'ready',
              'dispatching',
              'running',
              'verifying',
              'deferred',
            ]
          : [
              'awaiting_user',
              'ready',
              'dispatching',
              'running',
              'verifying',
              'deferred',
            ],
      );
      const d = row.case.decision;
      if (choice === 'cancel') {
        check(!decisionId || d?.id === decisionId);
        if (expectedHead === undefined) record(row, choice, 'cancelled');
        return save(row, 'cancelled', choice, d?.id);
      }
      if (choice === 'retry') {
        check(!decisionId || d?.id === decisionId);
        check(!manualNotice(row));
        check(['awaiting_user', 'deferred', 'ready'].includes(row.case.state));
        check(!unresolved(row));
        record(row, 'retry', 'pending');
        clearPlan(row);
        row.review = false;
        return save(row, 'pending', 'retry', d?.id);
      }
      check(d && d.id === decisionId);
      if (choice === 'accept') {
        check(d.settingsRevision === deps.settingsRevision());
        check(
          row.case.state === 'awaiting_user' &&
            d.caseRevision === revision &&
            d.action !== 'escalate_human',
        );
        row.ready = { revision: revision + 1, decisionId: d.id };
        record(row, choice, 'ready');
        return save(row, 'ready', choice);
      }
      const proposed =
        row.case.state === 'awaiting_user' && d.caseRevision === revision;
      const correction =
        choice === 'redirect' &&
        ['awaiting_user', 'deferred'].includes(row.case.state) &&
        !unresolved(row);
      check(proposed || correction);
      if (sessionId) {
        check(deps.canRedirect(row.case.workspaceId, sessionId), 403);
        row.case.sessionId = sessionId;
      }
      const state =
        choice === 'redirect'
          ? 'pending'
          : choice === 'defer'
            ? 'deferred'
            : 'awaiting_user';
      record(row, choice, state);
      if (choice === 'redirect') clearPlan(row);
      return save(row, state, choice, decisionId);
    },
    hold(
      caseId: string,
      expected: number,
      reason: string,
      manual = false,
      modelRouting?: InboxModelRoutingAudit,
    ) {
      const row = edit(caseId, expected, [
        'ready',
        'analyzing',
        'running',
        'verifying',
        'pending',
      ]);
      const decisionId = row.case.decision?.id;
      record(row, 'result', reason);
      delete row.failureReviewHead;
      row.review = false;
      if (modelRouting !== undefined) {
        row.case.modelRouting = inboxModelRoutingAuditSchema.parse(
          structuredClone(modelRouting),
        );
      } else {
        delete row.case.modelRouting;
      }
      if (manual) {
        row.manual = true;
        clearPlan(row);
      }
      return save(row, 'awaiting_user', reason, decisionId);
    },
    replan(caseId: string, expected: number) {
      const row = edit(caseId, expected, ['verifying']);
      const reason = row.verified ? 'archive_review' : 'retry';
      record(row, 'result', reason);
      const decisionId = row.case.decision?.id;
      clearPlan(row);
      return save(row, 'pending', reason, decisionId);
    },
    reserve(
      caseId: string,
      expected: number,
      decisionId: string,
      target?: string,
      worktree?: boolean,
      modelRouting?: InboxModelRoutingAudit,
    ) {
      const current = lookup(caseId);
      const previous = current.intents.find((i) => i.decisionId === decisionId);
      if (previous) return { fresh: false, key: previous.key };
      const row = edit(caseId, expected, ['ready']);
      const d = row.case.decision;
      check(
        d &&
          d.id === decisionId &&
          d.settingsRevision === deps.settingsRevision() &&
          row.ready?.revision === expected &&
          row.ready.decisionId === decisionId,
      );
      check(
        [
          'create_session',
          'dispatch_playbook',
          'resume_session',
          'archive_session',
        ].includes(d.action),
      );
      const key = randomUUID();
      check(!target || !d.targetSessionId || target === d.targetSessionId);
      const parsedRouting =
        modelRouting !== undefined
          ? inboxModelRoutingAuditSchema.parse(structuredClone(modelRouting))
          : undefined;
      row.review = false;
      if (d.action !== 'archive_session') delete row.verified;
      if (parsedRouting !== undefined) {
        row.case.modelRouting = parsedRouting;
      } else {
        delete row.case.modelRouting;
      }
      row.intents.push({
        key,
        decisionId,
        action: d.action,
        target,
        ...(d.playbookId ? { playbookId: d.playbookId } : {}),
        ...(row.evidence?.head ? { head: row.evidence.head } : {}),
        signals: [...(row.evidence?.signals ?? [])],
        policyIds: [...row.case.policyIds],
        proposedMode: row.proposedMode,
        title: row.case.title,
        worktree,
        threads: row.evidence?.threads,
        ...(parsedRouting !== undefined ? { modelRouting: parsedRouting } : {}),
      });
      row.case.attempts++;
      save(row, 'dispatching', 'intent');
      return { fresh: true, key };
    },
    recordModelRouting(
      caseId: string,
      key: string,
      modelRouting: InboxModelRoutingAudit,
    ) {
      const row = structuredClone(lookup(caseId));
      const intent = row.intents.find((i) => i.key === key);
      check(intent);
      const parsedRouting = inboxModelRoutingAuditSchema.parse(
        structuredClone(modelRouting),
      );
      intent.modelRouting = parsedRouting;
      row.case.modelRouting = parsedRouting;
      row.case.updatedAt = Date.now();
      const next = new Map(rows).set(caseId, row);
      writeRows(next);
      rows.set(caseId, row);
      return structuredClone(row.case);
    },
    notDelivered(caseId: string, key: string) {
      return settleUndelivered(structuredClone(lookup(caseId)), key);
    },
    notDeliveredInternal(
      caseId: string,
      key: string,
      reason?: string,
      modelRouting?: InboxModelRoutingAudit,
    ) {
      const row = rows.get(caseId);
      check(row);
      return settleUndelivered(structuredClone(row), key, reason, modelRouting);
    },
    recordFailure(caseId: string, key: string, value: z.input<typeof failure>) {
      const row = structuredClone(lookup(caseId));
      const intent = row.intents.find((i) => i.key === key);
      check(
        intent &&
          !intent.receipt &&
          !intent.failure &&
          ['dispatching', 'awaiting_user', 'cancelled'].includes(
            row.case.state,
          ),
      );
      intent.failure = failure.parse(value);
      if (
        row.case.state !== 'cancelled' &&
        row.manual !== true &&
        row.review &&
        intent.head
      ) {
        clearPlan(row);
        row.failureReviewHead = intent.head;
        return save(row, 'pending', 'dispatch_failed', intent.decisionId);
      }
      delete row.failureReviewHead;
      if (row.case.state !== 'cancelled' && row.manual === true) clearPlan(row);
      return save(
        row,
        row.case.state === 'cancelled' ? 'cancelled' : 'awaiting_user',
        'dispatch_failed',
        intent.decisionId,
      );
    },
    staleReadOnlyDiagnosis(caseId: string, expected: number, head: string) {
      const row = edit(caseId, expected, ['running', 'verifying']);
      const latest = row.intents.at(-1);
      check(
        latest &&
          latest.action === 'dispatch_playbook' &&
          latest.playbookId === RESTRICTED_READONLY_PLAYBOOK_ID &&
          latest.receipt?.turnId &&
          latest.head === head,
      );
      record(row, 'result', 'readonly_diagnosis_stale');
      clearPlan(row);
      return save(
        row,
        'pending',
        'readonly_diagnosis_stale',
        latest.decisionId,
      );
    },
    uncertain(caseId: string, key: string) {
      const row = structuredClone(lookup(caseId));
      check(
        row.case.state === 'dispatching' &&
          row.intents.some((i) => i.key === key && !i.receipt && !i.failure),
      );
      return save(row, 'awaiting_user', 'receipt_unknown');
    },
    acknowledge(caseId: string, key: string, value: z.input<typeof receipt>) {
      const row = structuredClone(lookup(caseId));
      const intent = row.intents.find((i) => i.key === key);
      check(intent);
      const result = receipt.parse(value);
      if (intent.receipt) {
        check(JSON.stringify(intent.receipt) === JSON.stringify(result));
        return row.case;
      }
      check(!intent.failure);
      if (
        intent.action === 'resume_session' ||
        intent.action === 'dispatch_playbook'
      )
        check(result.turnId, 400);
      if (result.turnId) {
        check(
          ![...rows.values()].some(
            (other) =>
              other.case.workspaceId === row.case.workspaceId &&
              other.intents.some(
                ({ receipt }) =>
                  receipt?.sessionId === result.sessionId &&
                  receipt.turnId === result.turnId,
              ),
          ),
        );
      }
      const target = intent.target ?? row.case.decision?.targetSessionId;
      check(!target || target === result.sessionId);
      intent.receipt = result;
      row.case.sessionId = result.sessionId;
      record(row, 'receipt', 'accepted');
      if (row.case.state === 'cancelled')
        return save(row, 'cancelled', 'late_receipt');
      if (intent.action === 'create_session') {
        clearPlan(row);
        row.review = false;
        return save(row, 'pending', 'bound', intent.decisionId);
      }
      return save(row, 'running', 'receipt');
    },
    verified(caseId: string, expected: number, head: string) {
      const row = edit(caseId, expected, ['verifying']);
      row.review = false;
      row.verified = { head, at: Date.now() };
      record(row, 'result', 'verified');
      return save(row, 'verifying', 'archive_cooldown');
    },
    verify(caseId: string, expected: number) {
      const row = edit(caseId, expected, ['running']);
      row.review = false;
      return save(row, 'verifying', 'verify');
    },
    recordReadOnlyDiagnosis(
      caseId: string,
      expected: number,
      head: string,
      summary: string,
    ) {
      const row = edit(caseId, expected, ['verifying']);
      check(
        typeof head === 'string' &&
          head.trim().length > 0 &&
          head === head.trim(),
        400,
      );
      const latest = row.intents.at(-1);
      check(
        latest &&
          latest.action === 'dispatch_playbook' &&
          latest.playbookId === RESTRICTED_READONLY_PLAYBOOK_ID &&
          latest.receipt?.turnId &&
          (!latest.head || latest.head === head),
      );
      const clean = sanitizeReadOnlyDiagnosisSummary(summary);
      row.diagnosedHead = head;
      row.diagnosedSummary = clean;
      row.diagnosedScope = [
        ...new Set(
          (row.evidence?.signals ?? []).filter(
            (signal): signal is string =>
              typeof signal === 'string' &&
              signal.length > 0 &&
              signal.length <= 512,
          ),
        ),
      ].slice(0, 32);
      row.review = false;
      row.case.summary = clean;
      clearPlan(row);
      return save(
        row,
        'awaiting_user',
        'readonly_diagnosis_ready',
        latest.decisionId,
      );
    },
    finish(
      caseId: string,
      expected: number,
      outcome: 'completed' | 'deferred' | 'awaiting_user',
    ) {
      const row = edit(caseId, expected, ['verifying', 'ready', 'analyzing']);
      if (row.case.state === 'ready') {
        const d = row.case.decision;
        check(
          d &&
            d.settingsRevision === deps.settingsRevision() &&
            row.ready?.revision === expected &&
            row.ready.decisionId === d.id &&
            ['dismiss_event', 'complete_case'].includes(d.action),
        );
      } else if (row.case.state === 'analyzing') check(outcome !== 'completed');
      record(row, 'result', outcome);
      if (outcome !== 'completed') row.review = false;
      return save(row, outcome, outcome);
    },
    recordUndo(caseId: string, expected: number, decisionId: string) {
      const row = structuredClone(lookup(caseId));
      check(
        row.case.revision === expected &&
          row.intents.some(
            (i) =>
              i.decisionId === decisionId &&
              i.action === 'archive_session' &&
              i.receipt,
          ),
      );
      check(
        !row.feedback.some(
          (f) => f.decisionId === decisionId && f.feedback === 'undo',
        ),
      );
      row.feedback.push({
        caseId,
        decisionId,
        feedback: 'undo',
        outcome: 'restored',
        at: Date.now(),
      });
      const replan =
        !terminal(row.case.state) &&
        !['running', 'dispatching'].includes(row.case.state) &&
        !unresolved(row);
      if (replan) clearPlan(row);
      return save(row, replan ? 'pending' : row.case.state, 'undo', decisionId);
    },
    retry(caseId: string, expected: number) {
      const row = edit(caseId, expected, [
        'deferred',
        'awaiting_user',
        'ready',
      ]);
      const d = row.case.decision;
      check(!unresolved(row));
      record(row, 'retry', 'pending');
      clearPlan(row);
      row.review = false;
      return save(row, 'pending', 'retry', d?.id);
    },
    openEventIds() {
      const ids = new Set<string>();
      for (const row of rows.values()) {
        if (!terminal(row.case.state)) {
          for (const ref of row.case.eventRefs) ids.add(ref.id);
        }
      }
      return ids;
    },
    resolveByEventRefs(
      resolved: ReadonlyMap<string, string>,
      reason: string,
      livePrKeys?: ReadonlySet<string>,
    ) {
      if (resolved.size === 0) return [] as InboxCase[];
      const isVisible = createVisibilityCache();
      let next: Map<string, Entry> | undefined;
      const settled: InboxCase[] = [];
      for (const original of rows.values()) {
        const c = original.case;
        if (livePrKeys?.has(c.correlationKey) || autoCancelHold(original))
          continue;
        if (
          c.eventRefs.length === 0 ||
          !c.eventRefs.every((ref) => resolved.has(ref.id)) ||
          !isVisible(c.workspaceId)
        )
          continue;
        const validated = transition(
          structuredClone(original),
          'completed',
          reason,
          c.decision?.id,
        );
        (next ??= new Map(rows)).set(validated.case.id, validated);
        settled.push(structuredClone(validated.case));
      }
      if (!next) return settled;
      writeRows(next);
      for (const [id, row] of next) rows.set(id, row);
      return settled;
    },
  };
}
export type InboxCaseStore = ReturnType<typeof createInboxCaseStore>;
