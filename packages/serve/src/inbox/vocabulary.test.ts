/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DEFAULT_INBOX_AGENT_LEARNING,
  INBOX_AGENT_ACTION_IDS,
  INBOX_AGENT_EVENT_KINDS,
  INBOX_AGENT_MODES,
  INBOX_AGENT_NON_DISPATCH_ACTION_IDS,
  INBOX_AGENT_PLAYBOOK_IDS,
  INBOX_AGENT_PR_SIGNALS,
  inboxAgentActionSchema,
  inboxAgentEventKindSchema,
  inboxAgentModeSchema,
  inboxAgentPlaybookSchema,
  inboxAgentPrSignalSchema,
  inboxAgentSettingsSchema,
  resolveInboxAgentLearningSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { expect, it } from 'vitest';
import { MANUAL_INBOX_PLAYBOOK_IDS, playbookIdSchema } from './plan.js';

it('keeps serve and settings inbox-agent vocabularies aligned', () => {
  expect(playbookIdSchema.options).toEqual([...INBOX_AGENT_PLAYBOOK_IDS]);
  expect([
    inboxAgentModeSchema.options,
    inboxAgentEventKindSchema.options,
    inboxAgentPrSignalSchema.options,
    inboxAgentPlaybookSchema.options,
    inboxAgentActionSchema.options,
  ]).toEqual([
    [...INBOX_AGENT_MODES],
    [...INBOX_AGENT_EVENT_KINDS],
    [...INBOX_AGENT_PR_SIGNALS],
    [...INBOX_AGENT_PLAYBOOK_IDS],
    [...INBOX_AGENT_ACTION_IDS],
  ]);
  expect(resolveInboxAgentLearningSettings()).toEqual(
    DEFAULT_INBOX_AGENT_LEARNING,
  );
  expect(MANUAL_INBOX_PLAYBOOK_IDS).not.toContain('maintain_pr');
  expect(MANUAL_INBOX_PLAYBOOK_IDS).not.toContain('diagnose_pr_readonly');
  expect(
    new Set([
      ...MANUAL_INBOX_PLAYBOOK_IDS,
      'maintain_pr',
      'diagnose_pr_readonly',
    ]),
  ).toEqual(new Set(INBOX_AGENT_PLAYBOOK_IDS));
  expect(
    new Set([...INBOX_AGENT_NON_DISPATCH_ACTION_IDS, 'dispatch_playbook']),
  ).toEqual(new Set(INBOX_AGENT_ACTION_IDS));
  expect(INBOX_AGENT_NON_DISPATCH_ACTION_IDS).not.toContain(
    'dispatch_playbook',
  );
  for (const vocabulary of [
    INBOX_AGENT_MODES,
    INBOX_AGENT_EVENT_KINDS,
    INBOX_AGENT_PR_SIGNALS,
    INBOX_AGENT_PLAYBOOK_IDS,
    INBOX_AGENT_ACTION_IDS,
    INBOX_AGENT_NON_DISPATCH_ACTION_IDS,
  ]) {
    expect(new Set(vocabulary).size).toBe(vocabulary.length);
  }
  const parsed = inboxAgentSettingsSchema.parse({
    mode: 'automatic',
    workspaceIds: ['w'],
    modelServiceId: 'm',
    instructions: '',
    session: {
      strategy: 'prefer_existing',
      allowCreate: false,
      useWorktree: true,
      archive: 'never',
      archiveDelayMinutes: 0,
    },
    limits: {
      maxConcurrentTasks: 1,
      maxTasksPerWorkspace: 1,
      maxConcurrentDecisions: 1,
      maxModelCallsPerHour: 1,
      maxNewSessionsPerDay: 1,
      maxAttemptsPerCase: 1,
    },
    knowledge: [],
    policies: [
      {
        id: 'p',
        name: 'p',
        enabled: true,
        workspaceIds: ['w'],
        eventKinds: [...INBOX_AGENT_EVENT_KINDS],
        prSignals: [...INBOX_AGENT_PR_SIGNALS],
        instructions: '',
        mode: 'automatic',
        allowedActions: [...INBOX_AGENT_ACTION_IDS],
        allowedPlaybooks: [...INBOX_AGENT_PLAYBOOK_IDS],
      },
    ],
  });
  expect(parsed.policies[0]?.allowedPlaybooks).toEqual([
    ...INBOX_AGENT_PLAYBOOK_IDS,
  ]);
});
