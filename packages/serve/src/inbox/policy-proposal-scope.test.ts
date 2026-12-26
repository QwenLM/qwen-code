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
import {
  assertDraftPolicyNoEscalation,
  extractPositiveAction,
  proposalFingerprint,
  replayForCandidate,
} from './policy-proposal-rules.js';
import {
  candidatePolicyActionsAreEffective,
  hasDisableEscalation,
  hasEffectiveAccessEscalation,
} from './policy-proposal-scope.js';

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

const turnTarget: InboxAgentPolicy = {
  id: 'p-turn',
  name: 'Turn defer',
  enabled: false,
  workspaceIds: ['ws'],
  eventKinds: ['turn_completed'],
  instructions: '',
  mode: 'assist',
  allowedActions: ['defer'],
  allowedPlaybooks: [],
};
const turnVote: InboxEpisode = {
  ...episode,
  id: 'ep-turn-vote',
  eventKind: 'turn_completed',
  prSignals: [],
  sessionOwnership: 'developer',
  proposedAction: 'defer',
};

it('requires usable voted evidence to enable a disabled target policy', () => {
  const target = turnTarget;
  const draft = { ...target, enabled: true };
  const cur: InboxAgentSettings = { ...settings, policies: [target] };
  const run = (episodes: readonly InboxEpisode[], ids: string[]) =>
    candidatePolicyActionsAreEffective(
      'update_policy',
      cur,
      'ws',
      draft,
      target,
      undefined,
      episodes,
      { evidenceEpisodeIds: ids },
    );
  expect(run([], [turnVote.id])).toBe(false);
  expect(run([turnVote], [turnVote.id])).toBe(true);
  expect(run([turnVote], ['ep-other'])).toBe(false);
});

it('requires mode-upgrade evidence when the upgrade drops the motivating vote', () => {
  const target: InboxAgentPolicy = {
    ...turnTarget,
    enabled: true,
    mode: 'observe',
  };
  const cur: InboxAgentSettings = { ...settings, policies: [target] };
  const run = (draft: InboxAgentPolicy, episodes: readonly InboxEpisode[]) =>
    candidatePolicyActionsAreEffective(
      'update_policy',
      cur,
      'ws',
      draft,
      target,
      undefined,
      episodes,
      { evidenceEpisodeIds: [turnVote.id] },
    );
  const keepVote = { ...target, mode: 'assist' as const };
  const dropVote = {
    ...keepVote,
    allowedActions: ['escalate_human' as const],
  };
  expect(run(keepVote, [turnVote])).toBe(true);
  expect(run(dropVote, [turnVote])).toBe(false);
  expect(run(keepVote, [])).toBe(false);
});

it('rejects create_session with an execution model override on episode-backed checks', () => {
  const base: InboxAgentSettings = {
    ...settings,
    modelServiceId: 'model-1',
    session: {
      ...settings.session,
      strategy: 'new_per_case',
      allowCreate: true,
      useWorktree: false,
    },
  };
  const draft: InboxAgentPolicy = {
    id: 'p-cs',
    name: 'Create',
    enabled: true,
    workspaceIds: ['ws'],
    eventKinds: ['pr_attention'],
    prSignals: ['failingCi'],
    instructions: '',
    mode: 'assist',
    allowedActions: ['create_session'],
    allowedPlaybooks: [],
  };
  const csEpisode = { ...episode, sessionOwnership: 'none' as const };
  expect(
    candidatePolicyActionsAreEffective(
      'create_policy',
      base,
      'ws',
      draft,
      undefined,
      undefined,
      [],
    ),
  ).toBe(true);
  const overridden = { ...base, executionModelServiceId: 'exec-model-1' };
  expect(
    candidatePolicyActionsAreEffective(
      'create_policy',
      overridden,
      'ws',
      draft,
      undefined,
      undefined,
      [],
    ),
  ).toBe(false);
  expect(() =>
    assertDraftPolicyNoEscalation({
      kind: 'create_policy',
      workspaceId: 'ws',
      draftPolicy: draft,
      currentSettings: overridden,
      isWorkspaceVisible: () => true,
      requireEffectiveActions: false,
      episodes: [csEpisode],
    }),
  ).toThrowError('Draft policy action is not permitted: create_session');
});

it('rejects non-PR static dispatch_playbook while allowing actionable PR scope', () => {
  const run = (draft: InboxAgentPolicy) =>
    candidatePolicyActionsAreEffective('create_policy', settings, 'ws', draft);
  const nonPr: InboxAgentPolicy = {
    id: 'p-nonpr',
    name: 'Non PR',
    enabled: true,
    workspaceIds: ['ws'],
    eventKinds: ['turn_completed'],
    instructions: '',
    mode: 'assist',
    allowedActions: ['dispatch_playbook'],
    allowedPlaybooks: ['diagnose_pr_readonly'],
  };
  expect(run(nonPr)).toBe(false);
  const prDraft: InboxAgentPolicy = {
    ...nonPr,
    id: 'p-pr',
    eventKinds: ['pr_attention'],
    prSignals: ['failingCi'],
  };
  expect(run(prDraft)).toBe(true);
});

it('accepts read-only diagnosis playbook evidence only from agent-private non-resume episodes', () => {
  const draft: InboxAgentPolicy = {
    id: 'p-diag',
    name: 'Diagnose',
    enabled: true,
    workspaceIds: ['ws'],
    eventKinds: ['pr_attention'],
    prSignals: ['failingCi'],
    instructions: '',
    mode: 'assist',
    allowedActions: ['dispatch_playbook'],
    allowedPlaybooks: ['diagnose_pr_readonly'],
  };
  const run = (overrides: Partial<InboxEpisode>) => {
    const ep = { ...episode, ...overrides };
    return candidatePolicyActionsAreEffective(
      'create_policy',
      settings,
      'ws',
      draft,
      undefined,
      { actions: ['dispatch_playbook'], playbooks: ['diagnose_pr_readonly'] },
      [ep],
      { evidenceEpisodeIds: [ep.id] },
    );
  };
  expect(
    run({
      sessionOwnership: 'developer',
      proposedAction: 'dispatch_playbook',
      proposedPlaybook: 'diagnose_pr_readonly',
    }),
  ).toBe(false);
  expect(run({ sessionOwnership: 'agent_private' })).toBe(true);
  expect(
    run({
      sessionOwnership: 'agent_private',
      proposedAction: 'resume_session',
    }),
  ).toBe(false);
});

it('computes distinct replay report ids for drafts that share a proposal fingerprint', () => {
  const draftPolicy: InboxAgentPolicy = {
    id: 'learned-base',
    name: 'Learned',
    enabled: true,
    workspaceIds: ['ws'],
    eventKinds: ['pr_attention'],
    prSignals: ['failingCi'],
    instructions: '',
    mode: 'assist',
    allowedActions: ['defer'],
    allowedPlaybooks: [],
  };
  const a = { kind: 'create_policy' as const, workspaceId: 'ws', draftPolicy };
  const b = {
    ...a,
    draftPolicy: { ...draftPolicy, id: 'learned-base-2' },
  };
  expect(proposalFingerprint(a)).toBe(proposalFingerprint(b));
  const reportA = replayForCandidate(settings, a, [episode], 10);
  const reportB = replayForCandidate(settings, b, [episode], 10);
  expect(reportA.id).not.toBe(reportB.id);
  expect(reportA.corpusDigest).toBe(reportB.corpusDigest);
});

it('blocks disabling a ready guard that unlocks archive_review execution', () => {
  const ready = (over: Partial<InboxAgentPolicy>): InboxAgentPolicy => ({
    id: 'p',
    name: 'P',
    enabled: true,
    workspaceIds: ['ws'],
    eventKinds: ['pr_ready_to_merge'],
    instructions: '',
    mode: 'automatic',
    allowedActions: [],
    allowedPlaybooks: [],
    ...over,
  });
  const guard = ready({
    id: 'p_guard',
    allowedActions: ['defer', 'escalate_human'],
  });
  const auto = ready({
    id: 'p_auto',
    allowedActions: [
      'archive_session',
      'complete_case',
      'defer',
      'escalate_human',
    ],
  });
  const cur: InboxAgentSettings = {
    ...settings,
    mode: 'automatic',
    modelServiceId: 'm',
    session: { ...settings.session, archive: 'on_completion' },
    policies: [guard, auto],
  };
  // Disabling the guard reveals p_auto's archive_session through the
  // intersection, unlocking archive_review auto-execution.
  expect(hasDisableEscalation(cur, 'ws', guard, true)).toBe(true);
  expect(
    hasEffectiveAccessEscalation(
      'update_policy',
      cur,
      'ws',
      guard,
      { ...guard, enabled: false },
      true,
    ),
  ).toBe(true);
  // With archive off the ready scope has no runtime execution to unlock.
  const archiveOff: InboxAgentSettings = {
    ...cur,
    session: { ...cur.session, archive: 'never' },
  };
  expect(hasDisableEscalation(archiveOff, 'ws', guard, true)).toBe(false);
  // Disabling the archive policy itself removes (not unlocks) archive access.
  expect(hasDisableEscalation(cur, 'ws', auto, true)).toBe(false);
  // Mode upgrade: a ready observe guard blocking automatic archive execution.
  const observeGuard = ready({
    id: 'p_observe',
    allowedActions: auto.allowedActions,
    mode: 'observe',
  });
  expect(
    hasDisableEscalation(
      { ...cur, policies: [observeGuard, auto] },
      'ws',
      observeGuard,
      true,
    ),
  ).toBe(true);
  const archiveOnly = ready({ allowedActions: ['archive_session'] });
  for (const action of ['defer', 'escalate_human'] as const) {
    const other = ready({
      id: 'other',
      allowedActions: ['archive_session', action],
    });
    const overlap = { ...cur, policies: [archiveOnly, other] };
    expect(hasDisableEscalation(overlap, 'ws', archiveOnly, true)).toBe(true);
    expect(
      hasEffectiveAccessEscalation(
        'tighten_policy',
        overlap,
        'ws',
        archiveOnly,
        { ...archiveOnly, enabled: false },
        true,
      ),
    ).toBe(true);
  }
  const active = ready({
    allowedActions: ['complete_case', 'archive_session'],
  });
  const canTighten = (draft: InboxAgentPolicy) =>
    candidatePolicyActionsAreEffective(
      'tighten_policy',
      { ...cur, policies: [active] },
      'ws',
      draft,
      active,
    );
  expect(canTighten(archiveOnly)).toBe(false);
  expect(canTighten(ready({ allowedActions: ['complete_case'] }))).toBe(true);
  // Conflict resolution: a conflicting ready guard blocking archive execution.
  const conflictGuard = ready({
    id: 'p_conflict',
    instructions: 'GUARD',
    allowedActions: ['defer', 'archive_session'],
  });
  const conflictAuto = ready({
    id: 'p_conflict_auto',
    instructions: 'AUTO',
    allowedActions: ['archive_session'],
  });
  expect(
    hasDisableEscalation(
      { ...cur, policies: [conflictGuard, conflictAuto] },
      'ws',
      conflictGuard,
      true,
    ),
  ).toBe(true);
  // A guard that does not restrict archive, mode or conflict is not an escalation.
  const permissiveGuard = ready({
    id: 'p_permissive',
    allowedActions: [
      'archive_session',
      'complete_case',
      'defer',
      'escalate_human',
    ],
  });
  const permissiveAuto = ready({
    id: 'p_permissive_auto',
    allowedActions: [
      'archive_session',
      'complete_case',
      'defer',
      'escalate_human',
    ],
  });
  expect(
    hasDisableEscalation(
      { ...cur, policies: [permissiveGuard, permissiveAuto] },
      'ws',
      permissiveGuard,
      true,
    ),
  ).toBe(false);
  // A ready-only bystander must not block disabling an unrelated PR rule.
  const prTarget = ready({
    id: 'p_pr',
    eventKinds: ['pr_attention'],
    prSignals: ['failingCi'],
    allowedActions: ['defer'],
  });
  const bystanderCur: InboxAgentSettings = {
    ...cur,
    policies: [
      prTarget,
      ready({ id: 'p_ready', allowedActions: ['escalate_human'] }),
    ],
  };
  expect(hasDisableEscalation(bystanderCur, 'ws', prTarget, true)).toBe(false);
});
