/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DEFAULT_INBOX_AGENT_SETTINGS,
  INBOX_AGENT_PLAYBOOK_IDS,
  type InboxAgentPolicy,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { expect, it } from 'vitest';
import type { InboxEpisode } from './episode-store.js';
import { extractPositiveAction } from './policy-proposal-rules.js';
import { candidatePolicyActionsAreEffective } from './policy-proposal-scope.js';

const settings: InboxAgentSettings = {
  ...DEFAULT_INBOX_AGENT_SETTINGS,
  workspaceIds: ['ws'],
  mode: 'assist',
  policies: [],
};
const episode: InboxEpisode = {
  id: 'ep',
  source: 'live',
  workspaceId: 'ws',
  correlationKey: 'pr',
  eventKind: 'pr_attention',
  prSignals: ['failingCi'],
  sessionOwnership: 'agent_private',
  hadActiveWatch: false,
  proposedAction: 'dispatch_playbook',
  policyIds: [],
  humanAction: 'accept',
  outcome: 'completed',
  summary: 'PR feedback',
  recordedAt: 1,
};

it.each([
  ['address_pr_review', 'changesRequested', 'failingCi'],
  ['resolve_pr_conflict', 'conflict', 'failingCi'],
  ['maintain_pr', 'failingCi', 'merged'],
] as const)(
  'requires %s to handle the whole PR signal set',
  (playbook, signal, extra) => {
    const policy: InboxAgentPolicy = {
      id: 'p',
      name: 'PR',
      enabled: true,
      workspaceIds: ['ws'],
      eventKinds: ['pr_attention'],
      prSignals: [signal],
      instructions: '',
      mode: 'assist',
      allowedActions: ['dispatch_playbook'],
      allowedPlaybooks: [playbook],
    };
    const effective = (prSignals: InboxEpisode['prSignals']) =>
      candidatePolicyActionsAreEffective(
        'create_policy',
        settings,
        'ws',
        policy,
        undefined,
        undefined,
        [{ ...episode, proposedPlaybook: playbook, prSignals }],
      );
    expect(effective([signal])).toBe(true);
    expect(effective([signal, extra])).toBe(false);
  },
);

it('counts registered read-only diagnosis votes only on private sessions with actionable signals', () => {
  const proposedPlaybook = INBOX_AGENT_PLAYBOOK_IDS.find(
    (id: string) => id === 'diagnose_pr_readonly',
  );
  const vote = (overrides: Partial<InboxEpisode>) =>
    extractPositiveAction(
      { ...episode, proposedPlaybook, ...overrides },
      settings,
    );
  expect(vote({ sessionOwnership: 'developer' })).toBeUndefined();
  expect(vote({ prSignals: ['failingCi', 'merged'] })).toBeUndefined();
  expect(vote({})).toEqual(
    proposedPlaybook
      ? { action: 'dispatch_playbook', playbook: proposedPlaybook }
      : undefined,
  );
});
