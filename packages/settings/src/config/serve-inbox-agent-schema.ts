/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { REASONING_EFFORT_TIERS } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { z } from 'zod';
import { isInboxHttpModelId } from '@qwen-code/qwen-code-core/utils/inbox-http-model-id.js';
import type { SettingDefinition } from './settingsSchema.js';

export const INBOX_AGENT_MODES = [
  'off',
  'observe',
  'assist',
  'automatic',
] as const;
export const INBOX_AGENT_EVENT_KINDS = [
  'permission_requested',
  'question_asked',
  'turn_errored',
  'sub_session_failed',
  'turn_completed',
  'sub_session_completed',
  'pr_attention',
  'pr_ready_to_merge',
  'pr_merged_cleanup',
  'daemon_issue',
] as const;
export const INBOX_AGENT_PR_SIGNALS = [
  'conflict',
  'failingCi',
  'changesRequested',
  'unresolvedThreads',
  'behind',
  'mergeReady',
  'merged',
] as const;
export const INBOX_AGENT_PLAYBOOK_IDS = [
  'maintain_pr',
  'diagnose_pr_readonly',
  'resolve_pr_conflict',
  'investigate_pr_ci',
  'address_pr_review',
  'post_merge_worktree_cleanup',
  'retry_transient_error',
  'summarize_sub_session',
] as const;
export const INBOX_AGENT_ACTION_IDS = [
  'defer',
  'escalate_human',
  'dismiss_event',
  'complete_case',
  'dispatch_playbook',
  'resume_session',
  'archive_session',
  'create_session',
] as const;
export const INBOX_AGENT_NON_DISPATCH_ACTION_IDS = [
  'defer',
  'escalate_human',
  'dismiss_event',
  'complete_case',
  'create_session',
  'archive_session',
  'resume_session',
] as const;
export const INBOX_AGENT_SESSION_STRATEGIES = [
  'prefer_existing',
  'existing_only',
  'new_per_case',
] as const;
export const INBOX_AGENT_ARCHIVE_MODES = ['never', 'on_completion'] as const;
export const INBOX_AGENT_MODEL_POOL_COST_TIERS = ['flash', 'high'] as const;

const inboxAgentReasoningEffortSchema = z.enum(REASONING_EFFORT_TIERS);

const id = z
  .string()
  .min(1)
  .refine((s) => s.trim().length > 0 && !/\p{Cc}/u.test(s));
export const inboxAgentModelPoolMemberSchema = z.strictObject({
  modelServiceId: id.refine((value) => !isInboxHttpModelId(value)),
  reasoningEffort: inboxAgentReasoningEffortSchema.optional(),
  enabled: z.boolean(),
});
export const inboxAgentModelPoolSchema = z
  .strictObject({
    id,
    name: id,
    purpose: id,
    costTier: z.enum(INBOX_AGENT_MODEL_POOL_COST_TIERS),
    allowFallback: z.boolean().optional(),
    members: z.array(inboxAgentModelPoolMemberSchema).min(1),
  })
  .refine((pool) => pool.members.some((member) => member.enabled))
  .refine(
    (pool) =>
      new Set(
        pool.members.map(
          (member) =>
            `${member.modelServiceId}\u0000${member.reasoningEffort ?? ''}`,
        ),
      ).size === pool.members.length,
  );
export const inboxAgentModeSchema = z.enum(INBOX_AGENT_MODES);
const mode = inboxAgentModeSchema;
export const inboxAgentEventKindSchema = z.enum(INBOX_AGENT_EVENT_KINDS);
const eventKind = inboxAgentEventKindSchema;
export const inboxAgentPrSignalSchema = z.enum(INBOX_AGENT_PR_SIGNALS);
const prSignal = inboxAgentPrSignalSchema;
export const inboxAgentPlaybookSchema = z.enum(INBOX_AGENT_PLAYBOOK_IDS);
const playbook = inboxAgentPlaybookSchema;
export const inboxAgentActionSchema = z.enum(INBOX_AGENT_ACTION_IDS);
const action = inboxAgentActionSchema;
export const inboxAgentLearningSchema = z.strictObject({
  enabled: z.boolean(),
  maxEpisodes: z.int().min(1).max(10_000),
  retentionDays: z.int().min(1).max(365),
  minPatternSupport: z.int().min(3),
  minAgreementRate: z.number().min(0.5).max(1),
});
const policy = z
  .strictObject({
    id,
    name: id,
    enabled: z.boolean(),
    workspaceIds: z.array(id).min(1),
    eventKinds: z.array(eventKind).min(1),
    prSignals: z.array(prSignal).min(1).optional(),
    instructions: z.string(),
    mode,
    allowedActions: z.array(action),
    allowedPlaybooks: z.array(playbook),
  })
  .refine((p) => !p.prSignals || p.eventKinds.includes('pr_attention'));

const knowledge = z.union([
  z.strictObject({ workspaceId: id, text: z.string().min(1) }),
  z.strictObject({
    workspaceId: id,
    path: id.refine(
      (path) =>
        !/^(?:[a-z]:|[/\\])/i.test(path) && !path.split(/[/\\]/).includes('..'),
    ),
  }),
]);
const limit = z.int().positive();
export const inboxAgentSettingsSchema = z
  .strictObject({
    mode,
    workspaceIds: z.array(id),
    modelServiceId: id.optional(),
    executionModelServiceId: id
      .refine((value) => !isInboxHttpModelId(value))
      .optional(),
    modelPools: z.array(inboxAgentModelPoolSchema).min(1).optional(),
    instructions: z.string(),
    session: z.strictObject({
      strategy: z.enum(INBOX_AGENT_SESSION_STRATEGIES),
      allowCreate: z.boolean(),
      useWorktree: z.boolean(),
      archive: z.enum(INBOX_AGENT_ARCHIVE_MODES),
      archiveDelayMinutes: z.int().nonnegative(),
    }),
    limits: z.strictObject({
      maxConcurrentTasks: limit,
      maxTasksPerWorkspace: limit,
      maxConcurrentDecisions: limit,
      maxModelCallsPerHour: limit,
      maxNewSessionsPerDay: limit,
      maxAttemptsPerCase: limit,
    }),
    knowledge: z.array(knowledge),
    policies: z.array(policy),
    learning: inboxAgentLearningSchema.optional(),
  })
  .refine((s) => s.mode === 'off' || s.modelServiceId !== undefined)
  .refine(
    (s) => new Set(s.policies.map((p) => p.id)).size === s.policies.length,
  )
  .refine((s) => {
    const allowed = new Set(s.workspaceIds);
    return (
      s.knowledge.every((k) => allowed.has(k.workspaceId)) &&
      s.policies.every((p) => p.workspaceIds.every((w) => allowed.has(w)))
    );
  })
  .refine(
    (s) =>
      !s.modelPools ||
      new Set(s.modelPools.map((pool) => pool.id)).size === s.modelPools.length,
  );

export type InboxAgentMode = z.infer<typeof inboxAgentModeSchema>;
export type InboxAgentEventKind = z.infer<typeof inboxAgentEventKindSchema>;
export type InboxAgentPrSignal = z.infer<typeof inboxAgentPrSignalSchema>;
export type InboxAgentPlaybook = z.infer<typeof inboxAgentPlaybookSchema>;
export type InboxAgentAction = z.infer<typeof inboxAgentActionSchema>;
export type InboxAgentLearningSettings = z.infer<
  typeof inboxAgentLearningSchema
>;
export type InboxAgentModelPoolMember = z.infer<
  typeof inboxAgentModelPoolMemberSchema
>;
export type InboxAgentModelPool = z.infer<typeof inboxAgentModelPoolSchema>;
export type InboxAgentModelPoolCostTier =
  (typeof INBOX_AGENT_MODEL_POOL_COST_TIERS)[number];
export type InboxAgentSettings = z.infer<typeof inboxAgentSettingsSchema>;
export type InboxAgentPolicy = z.infer<typeof policy>;

export const DEFAULT_INBOX_AGENT_LEARNING: InboxAgentLearningSettings = {
  enabled: false,
  maxEpisodes: 2000,
  retentionDays: 90,
  minPatternSupport: 5,
  minAgreementRate: 0.8,
};

export function resolveInboxAgentLearningSettings(
  settings?: Pick<InboxAgentSettings, 'learning'>,
): InboxAgentLearningSettings {
  return settings?.learning
    ? { ...settings.learning }
    : { ...DEFAULT_INBOX_AGENT_LEARNING };
}

export const DEFAULT_INBOX_AGENT_SETTINGS: InboxAgentSettings = {
  mode: 'off',
  workspaceIds: [],
  instructions: '',
  session: {
    strategy: 'prefer_existing',
    allowCreate: false,
    useWorktree: true,
    archive: 'never',
    archiveDelayMinutes: 30,
  },
  limits: {
    maxConcurrentTasks: 3,
    maxTasksPerWorkspace: 2,
    maxConcurrentDecisions: 2,
    maxModelCallsPerHour: 60,
    maxNewSessionsPerDay: 10,
    maxAttemptsPerCase: 2,
  },
  knowledge: [],
  policies: [],
};

export const SERVE_INBOX_AGENT_SETTING = {
  type: 'object',
  label: 'Inbox Agent',
  category: 'Advanced',
  requiresRestart: false,
  showInDialog: false,
  default: DEFAULT_INBOX_AGENT_SETTINGS,
  description:
    'User-only Inbox Agent configuration. Off by default; independent of Inbox Autopilot.',
  validate: (value: unknown) =>
    inboxAgentSettingsSchema.safeParse(value).success
      ? undefined
      : 'Invalid Inbox Agent settings',
  get jsonSchemaOverride(): Record<string, unknown> {
    return z.toJSONSchema(inboxAgentSettingsSchema, { target: 'draft-7' });
  },
} satisfies SettingDefinition;
