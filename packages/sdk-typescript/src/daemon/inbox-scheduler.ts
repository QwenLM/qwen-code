/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  array,
  choice,
  object,
  optional,
  parse,
  type Value,
} from './inbox-validators.js';
function createValidators() {
  const text = (v: unknown): v is string => typeof v === 'string';
  const noteText = (v: unknown): v is string => text(v) && v.length > 0;
  const id = (v: unknown): v is string =>
    text(v) && v.length > 0 && v.trim().length > 0 && !/\p{Cc}/u.test(v);
  const flag = (v: unknown): v is boolean => typeof v === 'boolean';
  const ids = array(id);
  const reasoningEffort = choice('low', 'medium', 'high', 'xhigh', 'max');
  const routingId = (v: unknown): v is string =>
    text(v) && v.length > 0 && v.length <= 256;
  const failure = choice(
    'quota',
    'rate-limit',
    'service-unavailable',
    'context-incompatible',
    'config-invalid',
  );
  const skipped = array(
    object({
      modelServiceId: routingId,
      reasoningEffort: optional(reasoningEffort),
      reason: failure,
    }),
  );
  const modelRouting = object({
    outcome: choice('selected', 'paused'),
    poolId: optional(routingId),
    modelServiceId: optional(routingId),
    reasoningEffort: optional(reasoningEffort),
    fallbackReason: optional(failure),
    pauseReason: optional(
      choice(
        'config-invalid',
        'task-category-mismatch',
        'no-available-candidate',
        'settings-unreadable',
        'preferences-unreadable',
      ),
    ),
    pauseCause: optional(
      choice(
        'conflicting-preferences',
        'missing-preferred-tier-pool',
        'multiple-preferred-tier-pools',
        'multiple-flash-pools',
        'multiple-high-pools',
        'multiple-purpose-pools',
      ),
    ),
    skipped: optional(
      (v: unknown): v is Value<typeof skipped> => skipped(v) && v.length <= 16,
    ),
  });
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
  const note = object({ workspaceId: id, text: noteText });
  const file = object({ workspaceId: id, path: id });
  const learning = object({
    enabled: flag,
    maxEpisodes: (v): v is number => limit(v) && v <= 10000,
    retentionDays: (v): v is number => limit(v) && v <= 365,
    minPatternSupport: (v): v is number => count(v) && v >= 3,
    minAgreementRate: (v): v is number =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0.5 && v <= 1,
  });
  const sessionModelId = (v: unknown): v is string =>
    id(v) && !v.trim().startsWith('inbox-http:');
  const modelPoolMember = object({
    modelServiceId: sessionModelId,
    reasoningEffort: optional(reasoningEffort),
    enabled: flag,
  });
  const modelPoolShape = object({
    id,
    name: id,
    purpose: id,
    costTier: choice('flash', 'high'),
    allowFallback: optional(flag),
    members: array(modelPoolMember),
  });
  const modelPool = (v: unknown): v is Value<typeof modelPoolShape> => {
    if (!modelPoolShape(v) || v.members.length === 0) return false;
    if (!v.members.some((member) => member.enabled)) return false;
    return (
      new Set(
        v.members.map(
          (member) =>
            `${member.modelServiceId}\u0000${member.reasoningEffort ?? ''}`,
        ),
      ).size === v.members.length
    );
  };
  const modelPools = (v: unknown): v is Array<Value<typeof modelPoolShape>> => {
    if (!Array.isArray(v) || v.length === 0 || !v.every(modelPool)) {
      return false;
    }
    return new Set(v.map((pool) => pool.id)).size === v.length;
  };
  const settings = object({
    mode,
    modelServiceId: optional(id),
    executionModelServiceId: optional(sessionModelId),
    modelPools: optional(modelPools),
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
    unavailableModels: optional(
      object({
        mode,
        modelServiceId: optional(id),
        executionModelServiceId: optional(sessionModelId),
      }),
    ),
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
  const isView = (v: unknown): v is Value<typeof viewCheck> => {
    if (!viewCheck(v)) return false;
    const allowed = new Set(v.modelServiceIds);
    const { modelServiceId, executionModelServiceId } = v.settings;
    const missing = v.unavailableModels;
    if (missing) {
      if (
        v.settings.mode !== 'off' ||
        (!missing.modelServiceId && !missing.executionModelServiceId) ||
        (missing.mode !== 'off' && !modelServiceId && !missing.modelServiceId)
      )
        return false;
      for (const key of [
        'modelServiceId',
        'executionModelServiceId',
      ] as const) {
        const value = missing[key];
        if (value && (v.settings[key] || allowed.has(value))) return false;
      }
    }
    return (
      (modelServiceId === undefined || allowed.has(modelServiceId)) &&
      (executionModelServiceId === undefined ||
        allowed.has(executionModelServiceId))
    );
  };
  const strictViewCheck = (v: unknown): v is Value<typeof viewCheck> => {
    if (!isView(v)) return false;
    if (v.settings.mode === 'off')
      return !v.unavailableModels || v.unavailableModels.mode === 'off';
    const allowed = new Set(v.modelServiceIds);
    return (
      !v.settings.modelPools ||
      v.settings.modelPools.every((pool) =>
        pool.members.every((member) => allowed.has(member.modelServiceId)),
      )
    );
  };
  const view = parse(isView);
  const strictView = parse(strictViewCheck);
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
    modelRouting: optional(modelRouting),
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
    strictView,
    isView,
    isStrictView: strictViewCheck,
    isPolicy: policy,
    isModelRouting: modelRouting,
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
export type DaemonInboxModelRouting = NonNullable<
  DaemonInboxCase['modelRouting']
>;
export type DaemonInboxDecision = NonNullable<DaemonInboxCase['decision']>;
export type DaemonInboxCaseDetail = ReturnType<
  ReturnType<Validators['caseDetail']>
>;
export type DaemonInboxAgentPreview = ReturnType<Validators['preview']>;
export type DaemonInboxCaseChoice = {
  revision: number;
  expectedHead?: string;
} & (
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
