/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';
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

const id = z
  .string()
  .min(1)
  .refine((s) => s.trim().length > 0 && !/\p{Cc}/u.test(s));
const mode = z.enum(INBOX_AGENT_MODES);
const eventKind = z.enum(INBOX_AGENT_EVENT_KINDS);
const prSignal = z.enum(INBOX_AGENT_PR_SIGNALS);
const playbook = z.enum(INBOX_AGENT_PLAYBOOK_IDS);
const action = z.enum(INBOX_AGENT_ACTION_IDS);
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
    executionModelServiceId: id.optional(),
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
  });

export type InboxAgentSettings = z.infer<typeof inboxAgentSettingsSchema>;
export type InboxAgentPolicy = z.infer<typeof policy>;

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
