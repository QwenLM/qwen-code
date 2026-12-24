/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  computeInboxReplayCorpusDigest,
  INBOX_REPLAY_READONLY_PLAYBOOK_ID,
  replayInboxPolicies,
  type InboxReplayEpisode,
  type InboxReplaySettings,
} from './policy-replay.js';

function makeEpisode(
  overrides: Partial<InboxReplayEpisode> = {},
): InboxReplayEpisode {
  return {
    id: 'ep-1',
    workspaceId: 'ws-a',
    eventKind: 'pr_attention',
    prSignals: ['failingCi'],
    sessionOwnership: 'agent_private',
    hadActiveWatch: false,
    proposedAction: 'dispatch_playbook',
    proposedPlaybook: INBOX_REPLAY_READONLY_PLAYBOOK_ID,
    proposedMode: 'assist',
    humanAction: 'accept',
    outcome: 'readonly_diagnosis_ready',
    recordedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeSettings(
  overrides: Partial<InboxReplaySettings> = {},
): InboxReplaySettings {
  return {
    mode: 'automatic',
    workspaceIds: ['ws-a'],
    instructions: '',
    session: {
      strategy: 'prefer_existing',
      allowCreate: false,
      useWorktree: true,
      archive: 'never',
    },
    policies: [
      {
        id: 'p-ci',
        enabled: true,
        workspaceIds: ['ws-a'],
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        instructions: '',
        mode: 'assist',
        allowedActions: ['dispatch_playbook'],
        allowedPlaybooks: ['diagnose_pr_readonly'],
      },
    ],
    ...overrides,
  };
}

describe('policy-replay guards', () => {
  it('counts transitions to off when the candidate removes policies or disables the agent', () => {
    const baseline = makeSettings();
    const episode = makeEpisode();

    const removed = replayInboxPolicies({
      baselineSettings: baseline,
      candidateSettings: makeSettings({ policies: [] }),
      episodes: [episode],
      authorizedWorkspaceIds: ['ws-a'],
      now: 100,
    });
    expect(removed.samples[0]?.candidateMode).toBe('off');
    expect(removed.modeShiftCounts).toEqual({
      toOff: 1,
      toObserve: 0,
      toAssist: 0,
      toAutomatic: 0,
      unchanged: 0,
    });

    const disabled = replayInboxPolicies({
      baselineSettings: baseline,
      candidateSettings: makeSettings({ mode: 'off' }),
      episodes: [episode, makeEpisode({ id: 'ep-2' })],
      authorizedWorkspaceIds: ['ws-a'],
      now: 100,
    });
    expect(disabled.samples.map((s) => s.candidateMode)).toEqual([
      'off',
      'off',
    ]);
    expect(disabled.modeShiftCounts).toEqual({
      toOff: 2,
      toObserve: 0,
      toAssist: 0,
      toAutomatic: 0,
      unchanged: 0,
    });
  });

  it('restricts dismiss_event to turn_completed and sub_session_completed', () => {
    const candidate = makeSettings({
      policies: [
        {
          id: 'p-dismiss',
          enabled: true,
          workspaceIds: ['ws-a'],
          eventKinds: [
            'pr_attention',
            'turn_completed',
            'sub_session_completed',
          ],
          instructions: '',
          mode: 'assist',
          allowedActions: ['dismiss_event'],
          allowedPlaybooks: [],
        },
      ],
    });
    const report = replayInboxPolicies({
      baselineSettings: makeSettings({ policies: [] }),
      candidateSettings: candidate,
      episodes: [
        makeEpisode({
          proposedAction: 'dismiss_event',
          proposedPlaybook: undefined,
        }),
        makeEpisode({
          id: 'ep-turn',
          eventKind: 'turn_completed',
          prSignals: [],
          proposedAction: 'dismiss_event',
          proposedPlaybook: undefined,
        }),
        makeEpisode({
          id: 'ep-sub-session',
          eventKind: 'sub_session_completed',
          prSignals: [],
          proposedAction: 'dismiss_event',
          proposedPlaybook: undefined,
        }),
      ],
      authorizedWorkspaceIds: ['ws-a'],
      now: 100,
    });
    const byId = new Map(report.samples.map((s) => [s.episodeId, s]));
    expect(byId.get('ep-1')?.candidateAllowed).toBe(false);
    expect(byId.get('ep-1')?.verdict).toBe('disagree');
    expect(byId.get('ep-turn')?.candidateAllowed).toBe(true);
    expect(byId.get('ep-turn')?.verdict).toBe('agree');
    expect(byId.get('ep-sub-session')?.candidateAllowed).toBe(true);
    expect(byId.get('ep-sub-session')?.verdict).toBe('agree');
  });

  it('requires a completed outcome for complete_case', () => {
    const candidate = makeSettings({
      policies: [
        {
          id: 'p-complete',
          enabled: true,
          workspaceIds: ['ws-a'],
          eventKinds: ['turn_completed'],
          instructions: '',
          mode: 'assist',
          allowedActions: ['complete_case'],
          allowedPlaybooks: [],
        },
      ],
    });
    const report = replayInboxPolicies({
      baselineSettings: makeSettings({ policies: [] }),
      candidateSettings: candidate,
      episodes: [
        makeEpisode({
          id: 'ep-completed',
          eventKind: 'turn_completed',
          prSignals: [],
          proposedAction: 'complete_case',
          proposedPlaybook: undefined,
          outcome: 'completed',
        }),
        makeEpisode({
          id: 'ep-escalated',
          eventKind: 'turn_completed',
          prSignals: [],
          proposedAction: 'complete_case',
          proposedPlaybook: undefined,
          outcome: 'escalated',
        }),
      ],
      authorizedWorkspaceIds: ['ws-a'],
      now: 100,
    });
    const byId = new Map(report.samples.map((s) => [s.episodeId, s]));
    expect(byId.get('ep-completed')?.candidateAllowed).toBe(true);
    expect(byId.get('ep-completed')?.verdict).toBe('agree');
    expect(byId.get('ep-escalated')?.candidateAllowed).toBe(false);
    expect(byId.get('ep-escalated')?.verdict).toBe('disagree');
  });

  it('requires agent_private ownership for archive_session', () => {
    const candidate = makeSettings({
      session: {
        strategy: 'prefer_existing',
        allowCreate: false,
        useWorktree: true,
        archive: 'on_completion',
      },
      policies: [
        {
          id: 'p-archive',
          enabled: true,
          workspaceIds: ['ws-a'],
          eventKinds: ['pr_merged_cleanup'],
          instructions: '',
          mode: 'assist',
          allowedActions: ['archive_session'],
          allowedPlaybooks: [],
        },
      ],
    });
    const report = replayInboxPolicies({
      baselineSettings: makeSettings({ policies: [] }),
      candidateSettings: candidate,
      episodes: [
        makeEpisode({
          id: 'ep-private',
          eventKind: 'pr_merged_cleanup',
          prSignals: ['merged'],
          sessionOwnership: 'agent_private',
          proposedAction: 'archive_session',
          proposedPlaybook: undefined,
          outcome: 'completed',
        }),
        makeEpisode({
          id: 'ep-developer',
          eventKind: 'pr_merged_cleanup',
          prSignals: ['merged'],
          sessionOwnership: 'developer',
          proposedAction: 'archive_session',
          proposedPlaybook: undefined,
          outcome: 'completed',
        }),
      ],
      authorizedWorkspaceIds: ['ws-a'],
      now: 100,
    });
    const byId = new Map(report.samples.map((s) => [s.episodeId, s]));
    expect(byId.get('ep-private')?.candidateAllowed).toBe(true);
    expect(byId.get('ep-private')?.verdict).toBe('agree');
    expect(byId.get('ep-developer')?.candidateAllowed).toBe(false);
    expect(byId.get('ep-developer')?.verdict).toBe('disagree');
  });

  it('keeps redirect to a new session as agreement without an exact match when creation is blocked', () => {
    const candidate = makeSettings({
      session: {
        strategy: 'prefer_existing',
        allowCreate: true,
        useWorktree: false,
        archive: 'never',
      },
      policies: [
        {
          id: 'p-create',
          enabled: true,
          workspaceIds: ['ws-a'],
          eventKinds: ['pr_attention'],
          prSignals: ['failingCi'],
          instructions: '',
          mode: 'automatic',
          allowedActions: ['create_session'],
          allowedPlaybooks: [],
        },
      ],
    });
    const episode = makeEpisode({
      id: 'ep-redirect',
      sessionOwnership: 'none',
      humanAction: 'redirect',
      selectedTargetKind: 'new_session',
      proposedAction: 'create_session',
      proposedPlaybook: undefined,
    });
    const input = {
      baselineSettings: makeSettings({ policies: [] }),
      episodes: [episode],
      authorizedWorkspaceIds: ['ws-a'],
      now: 100,
    };
    const allowed = replayInboxPolicies({
      ...input,
      candidateSettings: candidate,
    });
    expect(allowed.eligibleCount).toBe(1);
    expect(allowed.exactActionMatchCount).toBe(1);
    expect(allowed.agreementRate).toBe(1);
    expect(allowed.samples[0]?.verdict).toBe('agree');

    const blocked = replayInboxPolicies({
      ...input,
      candidateSettings: {
        ...candidate,
        session: { ...candidate.session, allowCreate: false },
      },
    });
    expect(blocked.eligibleCount).toBe(0);
    expect(blocked.exactActionMatchCount).toBe(0);
    expect(blocked.agreementRate).toBe(1);
    expect(blocked.samples[0]).toMatchObject({
      candidateAllowed: false,
      verdict: 'agree',
    });
  });

  it('excludes historical policyIds from the corpus digest', () => {
    const oldEpisode = makeEpisode({ id: 'ep-same', policyIds: ['p-old'] });
    const newEpisode = makeEpisode({ id: 'ep-same', policyIds: ['p-new'] });
    expect(computeInboxReplayCorpusDigest([oldEpisode])).toBe(
      computeInboxReplayCorpusDigest([newEpisode]),
    );
  });
});
