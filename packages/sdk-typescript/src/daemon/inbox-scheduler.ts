/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type Check<T> = (value: unknown) => value is T;
type Value<C> = C extends Check<infer T> ? T : never;
type Fields = Record<string, Check<unknown>>;
type Shape<F extends Fields> = {
  [K in keyof F as undefined extends Value<F[K]> ? never : K]: Value<F[K]>;
} & {
  [K in keyof F as undefined extends Value<F[K]> ? K : never]?: Value<F[K]>;
};

function object<F extends Fields>(fields: F): Check<Shape<F>> {
  const entries = Object.entries(fields);
  return (v): v is Shape<F> =>
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    Object.keys(v).every((k) => Object.hasOwn(fields, k)) &&
    entries.every(([k, check]) => check((v as Record<string, unknown>)[k]));
}
function optional<T>(check: Check<T>): Check<T | undefined> {
  return (v): v is T | undefined => v === undefined || check(v);
}
function array<T>(check: Check<T>): Check<T[]> {
  return (v): v is T[] => Array.isArray(v) && v.every(check);
}
function choice<T extends string>(...values: T[]): Check<T> {
  return (v): v is T => values.includes(v as T);
}
function parse<T>(check: Check<T>) {
  return (v: unknown): T => {
    if (!check(v)) throw new Error('Invalid Inbox Agent response');
    return v;
  };
}
function createValidators() {
  const text = (v: unknown): v is string => typeof v === 'string';
  const id = (v: unknown): v is string => text(v) && v.length > 0;
  const flag = (v: unknown): v is boolean => typeof v === 'boolean';
  const ids = array(id);
  const nonempty = (v: unknown): v is string[] => ids(v) && v.length > 0;
  const count = (v: unknown): v is number =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  const limit = (v: unknown): v is number => count(v) && v > 0;
  const mode = choice('off', 'observe', 'assist', 'automatic');
  const action = choice(
    'defer',
    'escalate_human',
    'dismiss_event',
    'complete_case',
    'dispatch_playbook',
    'resume_session',
    'archive_session',
    'create_session',
  );
  const state = choice(
    'pending',
    'analyzing',
    'ready',
    'dispatching',
    'running',
    'verifying',
    'completed',
    'awaiting_user',
    'deferred',
    'cancelled',
  );
  const policyShape = object({
    id,
    name: id,
    enabled: flag,
    workspaceIds: nonempty,
    eventKinds: nonempty,
    prSignals: optional(nonempty),
    instructions: text,
    mode,
    allowedActions: array(action),
    allowedPlaybooks: ids,
  });
  const policy = (v: unknown): v is Value<typeof policyShape> =>
    policyShape(v) && (!v.prSignals || v.eventKinds.includes('pr_attention'));
  const note = object({ workspaceId: id, text: id });
  const file = object({ workspaceId: id, path: id });
  const learning = object({
    enabled: flag,
    maxEpisodes: (v): v is number => limit(v) && v <= 10000,
    retentionDays: (v): v is number => limit(v) && v <= 365,
    minPatternSupport: (v): v is number => count(v) && v >= 3,
    minAgreementRate: (v): v is number =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0.5 && v <= 1,
  });
  const settings = object({
    mode,
    modelServiceId: optional(id),
    executionModelServiceId: optional(id),
    workspaceIds: ids,
    instructions: text,
    session: object({
      strategy: choice('prefer_existing', 'existing_only', 'new_per_case'),
      allowCreate: flag,
      useWorktree: flag,
      archive: choice('never', 'on_completion'),
      archiveDelayMinutes: count,
    }),
    limits: object({
      maxConcurrentTasks: limit,
      maxTasksPerWorkspace: limit,
      maxConcurrentDecisions: limit,
      maxModelCallsPerHour: limit,
      maxNewSessionsPerDay: limit,
      maxAttemptsPerCase: limit,
    }),
    knowledge: array(
      (v): v is Value<typeof note> | Value<typeof file> => note(v) || file(v),
    ),
    policies: array(policy),
    learning: optional(learning),
  });
  const viewCheck = object({
    revision: count,
    settings: (s): s is Value<typeof settings> =>
      settings(s) &&
      (s.mode === 'off' || !!s.modelServiceId) &&
      new Set(s.policies.map((p) => p.id)).size === s.policies.length &&
      s.knowledge.every((k) => s.workspaceIds.includes(k.workspaceId)) &&
      s.policies.every((p) =>
        p.workspaceIds.every((w) => s.workspaceIds.includes(w)),
      ),
    workspaceIds: ids,
    modelServiceIds: ids,
  });
  const view = parse(viewCheck);
  const status = parse(
    object({
      mode,
      queued: count,
      running: count,
      callsLastHour: count,
      createdLastDay: count,
      lastError: optional(text),
    }),
  );
  const decision = object({
    id,
    caseRevision: count,
    settingsRevision: count,
    action,
    reason: text,
    expectedOutcome: text,
    playbookId: optional(id),
    targetSessionId: optional(id),
  });
  const refs = array(object({ id, version: id }));
  const item = object({
    id,
    correlationKey: id,
    workspaceId: id,
    eventRefs: (v): v is Value<typeof refs> =>
      refs(v) &&
      v.length > 0 &&
      new Set(v.map((r) => JSON.stringify([r.id, r.version]))).size ===
        v.length,
    sessionId: optional(id),
    policyIds: ids,
    state,
    title: text,
    summary: text,
    revision: count,
    attempts: count,
    createdAt: count,
    updatedAt: count,
    decision: optional(decision),
  });
  const page = parse(object({ items: array(item), nextCursor: optional(id) }));
  const detail = object({
    case: item,
    history: array(
      object({ at: count, state, reason: text, decisionId: optional(id) }),
    ),
  });
  const preview = parse(
    object({ matches: array(object({ eventId: id, policyIds: ids, mode })) }),
  );
  return {
    view,
    isView: viewCheck,
    isPolicy: policy,
    status,
    page,
    preview,
    caseDetail: (caseId: string) =>
      parse(
        (v): v is Value<typeof detail> => detail(v) && v.case.id === caseId,
      ),
    updatedCase: (caseId: string) =>
      parse((v): v is Value<typeof item> => item(v) && v.id === caseId),
  };
}

type Validators = ReturnType<typeof createValidators>;
// Eager schema construction survives tree shaking in standalone transcript exports.
let cached: Validators | undefined;
export function validators() {
  return (cached ??= createValidators());
}
export type DaemonInboxAgentSettingsView = ReturnType<Validators['view']>;
export type DaemonInboxAgentSettings = DaemonInboxAgentSettingsView['settings'];
export type DaemonInboxLearningSettings = NonNullable<
  DaemonInboxAgentSettings['learning']
>;
export type DaemonInboxAgentPolicy =
  DaemonInboxAgentSettings['policies'][number];
export type DaemonInboxAgentStatus = ReturnType<Validators['status']>;
export type DaemonInboxCasePage = ReturnType<Validators['page']>;
export type DaemonInboxCase = DaemonInboxCasePage['items'][number];
export type DaemonInboxDecision = NonNullable<DaemonInboxCase['decision']>;
export type DaemonInboxCaseDetail = ReturnType<
  ReturnType<Validators['caseDetail']>
>;
export type DaemonInboxAgentPreview = ReturnType<Validators['preview']>;
export type DaemonInboxCaseChoice = { revision: number } & (
  | {
      choice: 'accept' | 'reject' | 'defer';
      decisionId: string;
      sessionId?: never;
    }
  | { choice: 'redirect'; decisionId: string; sessionId: string }
  | { choice: 'cancel' | 'retry'; decisionId?: string; sessionId?: never }
);

export function casePath(caseId: string) {
  if (!caseId || caseId === '.' || caseId === '..')
    throw new Error('Invalid inbox case ID');
  return `cases/${encodeURIComponent(caseId)}`;
}
