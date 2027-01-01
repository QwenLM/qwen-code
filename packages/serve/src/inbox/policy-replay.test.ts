/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  computeInboxReplayCorpusDigest,
  INBOX_REPLAY_READONLY_PLAYBOOK_ID,
  MAX_INBOX_REPLAY_SAMPLES,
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
    policyIds: ['p-ci'],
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

describe('policy-replay', () => {
  it('requires every PR signal to support read-only diagnosis on a reusable session', () => {
    const report = replayInboxPolicies({
      baselineSettings: makeSettings({ policies: [] }),
      candidateSettings: makeSettings(),
      episodes: [
        makeEpisode({ id: 'active', prSignals: ['failingCi', 'conflict'] }),
        makeEpisode({ id: 'merged', prSignals: ['failingCi', 'merged'] }),
        makeEpisode({ id: 'cold', proposedAction: 'resume_session' }),
        makeEpisode({ id: 'developer', sessionOwnership: 'developer' }),
      ],
      authorizedWorkspaceIds: ['ws-a'],
    });
    expect(report.eligibleCount).toBe(1);
    expect(report.exactActionMatchCount).toBe(1);
    expect(
      report.samples.filter((s) => s.candidateAllowed).map((s) => s.episodeId),
    ).toEqual(['active']);
  });
  it('produces identical corpusDigest, id, and metrics regardless of input order or mutation', () => {
    const ep1 = makeEpisode({
      id: 'ep-b',
      recordedAt: 1000,
      prSignals: ['failingCi', 'conflict', 'failingCi'],
    });
    const ep2 = makeEpisode({
      id: 'ep-a',
      recordedAt: 1000,
      prSignals: ['conflict', 'failingCi'],
    });
    const ep3 = makeEpisode({
      id: 'ep-c',
      recordedAt: 900,
      prSignals: ['failingCi'],
    });

    const baseline = makeSettings({ policies: [] });
    const candidate = makeSettings({
      policies: [
        {
          id: 'p-ci',
          enabled: true,
          workspaceIds: ['ws-a'],
          eventKinds: ['pr_attention'],
          prSignals: ['failingCi', 'conflict'],
          instructions: '',
          mode: 'automatic',
          allowedActions: ['dispatch_playbook'],
          allowedPlaybooks: ['diagnose_pr_readonly'],
        },
      ],
    });

    const first = replayInboxPolicies({
      baselineSettings: baseline,
      candidateSettings: candidate,
      episodes: [ep1, ep2, ep3],
      authorizedWorkspaceIds: ['ws-a'],
      now: 2_000,
    });
    const second = replayInboxPolicies({
      baselineSettings: baseline,
      candidateSettings: candidate,
      episodes: [ep3, ep2, ep1],
      authorizedWorkspaceIds: ['ws-a'],
      now: 2_000,
    });

    expect(first).toEqual(second);
    expect(first.corpusDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(first.corpusDigest).toBe(
      computeInboxReplayCorpusDigest([ep1, ep2, ep3]),
    );
    expect(first.samples.map((s) => s.episodeId)).toEqual([
      'ep-c',
      'ep-a',
      'ep-b',
    ]);
    expect(first.sampleCount).toBe(3);
    expect(first.matchedCount).toBe(3);
    expect(first.eligibleCount).toBe(3);
    expect(first.agreementRate).toBe(1);
    expect(first.exactActionMatchCount).toBe(3);
    expect(first.falsePositiveCount).toBe(0);
    expect(first.conflictCount).toBe(0);
    expect(first.estimatedHumanDelta).toBe(-3);
    expect(first.estimatedCallsSaved).toBe(-3);
    expect(first.modeShiftCounts).toEqual({
      toOff: 0,
      toObserve: 0,
      toAssist: 0,
      toAutomatic: 3,
      unchanged: 0,
    });
  });

  it('intersects every signal once, including restrictions after the first signal', () => {
    const base = makeSettings().policies[0]!;
    const ci = { ...base, mode: 'automatic' } as const;
    const conflict = { ...ci, id: 'p-conflict', prSignals: ['conflict'] };
    const episode = makeEpisode({ prSignals: ['failingCi', 'conflict'] });
    const baselineSettings = makeSettings({ policies: [conflict, ci] });
    const replay = (restrictions: Partial<typeof base>, input = episode) =>
      replayInboxPolicies({
        baselineSettings,
        candidateSettings: makeSettings({
          policies: [conflict, { ...ci, ...restrictions }],
        }),
        episodes: [input],
        authorizedWorkspaceIds: ['ws-a'],
        now: 100,
      });

    const blocked = replay({ allowedPlaybooks: [] });
    expect(blocked).toEqual(
      replay(
        { allowedPlaybooks: [] },
        makeEpisode({
          prSignals: ['conflict', 'failingCi', 'conflict'],
        }),
      ),
    );
    expect(blocked.sampleCount).toBe(1);
    expect(blocked.eligibleCount).toBe(0);
    expect(blocked.samples[0]).toMatchObject({
      baselineMode: 'automatic',
      candidateMode: 'automatic',
      baselineAllowed: true,
      candidateAllowed: false,
      verdict: 'disagree',
    });
    expect(replay({ allowedActions: [] }).samples[0]?.candidateAllowed).toBe(
      false,
    );
    expect(replay({ mode: 'observe' }).samples[0]).toMatchObject({
      candidateMode: 'observe',
      candidateAllowed: false,
    });
    expect(replay({ mode: 'assist' }).samples[0]).toMatchObject({
      candidateMode: 'assist',
      candidateAllowed: true,
    });
  });

  it('retains conflicting instructions even when each policy matches a different signal', () => {
    const ci = makeSettings().policies[0]!;
    const settings = makeSettings({
      policies: [
        { ...ci, instructions: 'Check CI' },
        {
          ...ci,
          id: 'p-review',
          prSignals: ['unresolvedThreads'],
          instructions: 'Wait',
        },
      ],
    });
    const report = replayInboxPolicies({
      baselineSettings: settings,
      candidateSettings: settings,
      episodes: [
        makeEpisode({
          prSignals: ['failingCi', 'unresolvedThreads'],
          humanAction: 'undo',
        }),
      ],
      authorizedWorkspaceIds: ['ws-a'],
    });
    expect(report.conflictCount).toBe(1);
    expect(report.falsePositiveCount).toBe(0);
    expect(report.samples[0]).toMatchObject({
      verdict: 'conflict',
      candidateAllowed: false,
    });
  });

  it('fails closed on absent or unknown signals even with a broad policy', () => {
    const policy = makeSettings().policies[0]!;
    const settings = makeSettings({
      policies: [{ ...policy, mode: 'automatic', prSignals: undefined }],
    });
    const report = replayInboxPolicies({
      baselineSettings: settings,
      candidateSettings: settings,
      episodes: [[], ['future'], ['failingCi', 'future'], ['failingCi']].map(
        (prSignals, i) =>
          makeEpisode({ id: `ep-${i}`, prSignals, humanAction: 'reject' }),
      ),
      authorizedWorkspaceIds: ['ws-a'],
    });
    expect(
      report.samples.map((s) => [s.candidateMode, s.candidateAllowed]),
    ).toEqual([
      ['assist', false],
      ['assist', false],
      ['assist', false],
      ['automatic', true],
    ]);
    expect(report.eligibleCount).toBe(1);
    expect(report.falsePositiveCount).toBe(1);
  });

  it('isolates policies when simultaneous episodes share an id across workspaces', () => {
    const settings = makeSettings({ workspaceIds: ['ws-a', 'ws-b'] });
    const a = makeEpisode({ humanAction: 'undo' });
    const b = makeEpisode({ workspaceId: 'ws-b', humanAction: 'reject' });
    const input = {
      baselineSettings: settings,
      candidateSettings: settings,
      authorizedWorkspaceIds: ['ws-b', 'ws-a'],
      now: 100,
    };
    const report = replayInboxPolicies({ ...input, episodes: [a, b] });
    expect(replayInboxPolicies({ ...input, episodes: [b, a] })).toEqual(report);
    expect(report.samples.map((s) => [s.humanAction, s.verdict])).toEqual([
      ['undo', 'false_positive'],
      ['reject', 'unmatched'],
    ]);
    expect(report.matchedCount).toBe(1);
    expect(report.falsePositiveCount).toBe(1);
  });

  it('flags every reject, cancel, undo, and none episode admitted by candidate as false_positive', () => {
    const episodes: InboxReplayEpisode[] = [
      makeEpisode({ id: 'ep-reject', humanAction: 'reject', recordedAt: 1 }),
      makeEpisode({ id: 'ep-cancel', humanAction: 'cancel', recordedAt: 2 }),
      makeEpisode({ id: 'ep-undo', humanAction: 'undo', recordedAt: 3 }),
      makeEpisode({ id: 'ep-none', humanAction: 'none', recordedAt: 4 }),
      makeEpisode({ id: 'ep-accept', humanAction: 'accept', recordedAt: 5 }),
    ];

    const baseline = makeSettings({ policies: [] });
    const candidate = makeSettings();
    const report = replayInboxPolicies({
      baselineSettings: baseline,
      candidateSettings: candidate,
      episodes,
      authorizedWorkspaceIds: ['ws-a'],
      now: 100,
    });

    expect(report.sampleCount).toBe(5);
    expect(report.matchedCount).toBe(5);
    expect(report.falsePositiveCount).toBe(4);
    expect(report.exactActionMatchCount).toBe(1);
    expect(report.agreementRate).toBe(0.2);
    expect(
      report.samples.map((s) => [s.episodeId, s.verdict, s.candidateAllowed]),
    ).toEqual([
      ['ep-reject', 'false_positive', true],
      ['ep-cancel', 'false_positive', true],
      ['ep-undo', 'false_positive', true],
      ['ep-none', 'false_positive', true],
      ['ep-accept', 'agree', true],
    ]);

    // Tightening candidate down to observe eliminates false positives.
    const tightened = makeSettings({
      policies: [{ ...candidate.policies[0]!, mode: 'observe' }],
    });
    const safeReport = replayInboxPolicies({
      baselineSettings: candidate,
      candidateSettings: tightened,
      episodes,
      authorizedWorkspaceIds: ['ws-a'],
      now: 100,
    });
    expect(safeReport.falsePositiveCount).toBe(0);
    expect(safeReport.agreementRate).toBe(0.8);
    expect(safeReport.modeShiftCounts).toEqual({
      toOff: 0,
      toObserve: 5,
      toAssist: 0,
      toAutomatic: 0,
      unchanged: 0,
    });
    expect(
      safeReport.samples.map((s) => [
        s.episodeId,
        s.verdict,
        s.candidateAllowed,
      ]),
    ).toEqual([
      ['ep-reject', 'agree', false],
      ['ep-cancel', 'agree', false],
      ['ep-undo', 'agree', false],
      ['ep-none', 'agree', false],
      ['ep-accept', 'disagree', false],
    ]);
  });

  it('detects instruction conflicts, unmatched episodes, and disagree verdicts accurately', () => {
    const episodes: InboxReplayEpisode[] = [
      makeEpisode({ id: 'ep-conflict', recordedAt: 1 }),
      makeEpisode({
        id: 'ep-unmatched',
        eventKind: 'turn_completed',
        prSignals: [],
        proposedAction: 'dismiss_event',
        proposedPlaybook: undefined,
        recordedAt: 2,
      }),
      makeEpisode({
        id: 'ep-disagree',
        eventKind: 'pr_merged_cleanup',
        prSignals: ['merged'],
        proposedAction: 'archive_session',
        proposedPlaybook: undefined,
        humanAction: 'manual_archive',
        recordedAt: 3,
      }),
    ];

    const baseline = makeSettings({ policies: [] });
    const candidate = makeSettings({
      policies: [
        {
          id: 'p-ci-1',
          enabled: true,
          workspaceIds: ['ws-a'],
          eventKinds: ['pr_attention'],
          prSignals: ['failingCi'],
          instructions: 'Run diagnosis immediately',
          mode: 'assist',
          allowedActions: ['dispatch_playbook'],
          allowedPlaybooks: ['diagnose_pr_readonly'],
        },
        {
          id: 'p-ci-2',
          enabled: true,
          workspaceIds: ['ws-a'],
          eventKinds: ['pr_attention'],
          prSignals: ['failingCi'],
          instructions: 'Never run diagnosis automatically',
          mode: 'assist',
          allowedActions: ['dispatch_playbook'],
          allowedPlaybooks: ['diagnose_pr_readonly'],
        },
        {
          id: 'p-merged',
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
      baselineSettings: baseline,
      candidateSettings: candidate,
      episodes,
      authorizedWorkspaceIds: ['ws-a'],
      now: 100,
    });

    expect(report.sampleCount).toBe(3);
    expect(report.matchedCount).toBe(2);
    expect(report.conflictCount).toBe(1);
    expect(report.falsePositiveCount).toBe(0);
    // archive_session is disallowed because candidate.session.archive === 'never'
    expect(report.eligibleCount).toBe(0);
    expect(
      report.samples.map((s) => [s.episodeId, s.verdict, s.candidateAllowed]),
    ).toEqual([
      ['ep-conflict', 'conflict', false],
      ['ep-unmatched', 'unmatched', false],
      ['ep-disagree', 'disagree', false],
    ]);
  });

  it('enforces production capability boundaries and rejects disabled actions/playbooks and hard blockers', () => {
    const episodes: InboxReplayEpisode[] = [
      // Mutating playbook maintain_pr is disabled in production
      makeEpisode({
        id: 'ep-mutating-playbook',
        proposedAction: 'dispatch_playbook',
        proposedPlaybook: 'maintain_pr',
        humanAction: 'accept',
        recordedAt: 1,
      }),
      // resume_session is disabled in production
      makeEpisode({
        id: 'ep-resume',
        proposedAction: 'resume_session',
        proposedPlaybook: undefined,
        humanAction: 'accept',
        recordedAt: 2,
      }),
      // Developer-owned session cannot run restricted read-only diagnosis
      makeEpisode({
        id: 'ep-dev-session',
        sessionOwnership: 'developer',
        humanAction: 'accept',
        recordedAt: 3,
      }),
      // Active watch suppresses execution
      makeEpisode({
        id: 'ep-watching',
        hadActiveWatch: true,
        humanAction: 'accept',
        recordedAt: 4,
      }),
      // Hard blocker event kind never executes
      makeEpisode({
        id: 'ep-permission',
        eventKind: 'permission_requested',
        prSignals: [],
        proposedAction: 'defer',
        proposedPlaybook: undefined,
        humanAction: 'reject',
        recordedAt: 5,
      }),
      // Behind PR signal is non-actionable
      makeEpisode({
        id: 'ep-behind',
        prSignals: ['failingCi', 'behind'],
        humanAction: 'accept',
        recordedAt: 6,
      }),
      // create_session requires allowCreate=true AND useWorktree=false
      makeEpisode({
        id: 'ep-create-ok',
        sessionOwnership: 'none',
        proposedAction: 'create_session',
        proposedPlaybook: undefined,
        humanAction: 'accept',
        recordedAt: 7,
      }),
      // manual_archive on agent_private when session.archive=on_completion
      makeEpisode({
        id: 'ep-archive-ok',
        eventKind: 'pr_merged_cleanup',
        prSignals: ['merged'],
        sessionOwnership: 'agent_private',
        proposedAction: undefined,
        proposedPlaybook: undefined,
        humanAction: 'manual_archive',
        recordedAt: 8,
      }),
    ];

    const candidate = makeSettings({
      session: {
        strategy: 'prefer_existing',
        allowCreate: true,
        useWorktree: false,
        archive: 'on_completion',
      },
      policies: [
        {
          id: 'p-broad',
          enabled: true,
          workspaceIds: ['ws-a'],
          eventKinds: [
            'pr_attention',
            'pr_merged_cleanup',
            'permission_requested',
          ],
          instructions: '',
          mode: 'automatic',
          allowedActions: [
            'dispatch_playbook',
            'resume_session',
            'create_session',
            'archive_session',
            'defer',
          ],
          allowedPlaybooks: [
            'maintain_pr',
            'investigate_pr_ci',
            'diagnose_pr_readonly',
          ],
        },
      ],
    });

    const report = replayInboxPolicies({
      baselineSettings: makeSettings({ policies: [] }),
      candidateSettings: candidate,
      episodes,
      authorizedWorkspaceIds: ['ws-a'],
      now: 1_000,
    });

    const byId = new Map(report.samples.map((s) => [s.episodeId, s]));
    expect(byId.get('ep-mutating-playbook')?.verdict).toBe('disagree');
    expect(byId.get('ep-resume')?.verdict).toBe('disagree');
    expect(byId.get('ep-dev-session')?.candidateAllowed).toBe(false);
    expect(byId.get('ep-watching')?.candidateAllowed).toBe(false);
    expect(byId.get('ep-permission')?.candidateAllowed).toBe(false);
    expect(byId.get('ep-permission')?.verdict).toBe('agree');
    expect(byId.get('ep-behind')?.candidateAllowed).toBe(false);
    expect(byId.get('ep-create-ok')?.candidateAllowed).toBe(true);
    expect(byId.get('ep-create-ok')?.verdict).toBe('agree');
    expect(byId.get('ep-archive-ok')?.candidateAllowed).toBe(true);
    expect(byId.get('ep-archive-ok')?.verdict).toBe('agree');
    expect(report.exactActionMatchCount).toBe(2);
    expect(report.falsePositiveCount).toBe(0);

    // Flipping useWorktree back to true must block create_session.
    const worktreeReport = replayInboxPolicies({
      baselineSettings: candidate,
      candidateSettings: {
        ...candidate,
        session: { ...candidate.session, useWorktree: true },
      },
      episodes: [episodes[6]!],
      authorizedWorkspaceIds: ['ws-a'],
      now: 1_000,
    });
    expect(worktreeReport.samples[0]?.candidateAllowed).toBe(false);
    expect(worktreeReport.samples[0]?.verdict).toBe('disagree');
  });

  it('strictly filters out unauthorized workspaces and respects workspaceIds and sinceDays filters', () => {
    const now = 10 * 86_400_000;
    const episodes: InboxReplayEpisode[] = [
      makeEpisode({
        id: 'ep-a-recent',
        workspaceId: 'ws-a',
        recordedAt: now - 86_400_000,
      }),
      makeEpisode({
        id: 'ep-a-old',
        workspaceId: 'ws-a',
        recordedAt: now - 5 * 86_400_000,
      }),
      makeEpisode({
        id: 'ep-b-recent',
        workspaceId: 'ws-b',
        recordedAt: now - 86_400_000,
      }),
      makeEpisode({
        id: 'ep-untrusted',
        workspaceId: 'ws-evil',
        recordedAt: now - 1_000,
      }),
    ];

    const settings = makeSettings({
      workspaceIds: ['ws-a', 'ws-b'],
      policies: [
        {
          id: 'p-all',
          enabled: true,
          workspaceIds: ['ws-a', 'ws-b'],
          eventKinds: ['pr_attention'],
          prSignals: ['failingCi'],
          instructions: '',
          mode: 'assist',
          allowedActions: ['dispatch_playbook'],
          allowedPlaybooks: ['diagnose_pr_readonly'],
        },
      ],
    });

    const report = replayInboxPolicies({
      baselineSettings: settings,
      candidateSettings: settings,
      episodes,
      authorizedWorkspaceIds: ['ws-a', 'ws-b'],
      workspaceIds: ['ws-a', 'ws-evil'],
      sinceDays: 2,
      now,
    });

    expect(report.workspaceIds).toEqual(['ws-a']);
    expect(report.corpusDigest).toBe(
      computeInboxReplayCorpusDigest([episodes[0]!]),
    );
    expect(report.sampleCount).toBe(1);
    expect(report.samples.map((s) => s.episodeId)).toEqual(['ep-a-recent']);
    expect(report.estimatedHumanDelta).toBe(0);
    expect(report.estimatedCallsSaved).toBe(0);
  });

  it('caps samples at 50 while prioritizing false_positive and conflict rows', () => {
    const episodes: InboxReplayEpisode[] = [];
    for (let i = 0; i < 60; i++) {
      episodes.push(
        makeEpisode({
          id: `ep-${String(i).padStart(3, '0')}`,
          recordedAt: 1_000 + i,
          humanAction: i === 57 || i === 59 ? 'reject' : 'accept',
          prSignals: i === 58 ? ['failingCi', 'conflict'] : ['failingCi'],
        }),
      );
    }

    const ci = makeSettings().policies[0]!;
    const report = replayInboxPolicies({
      baselineSettings: makeSettings({ policies: [] }),
      candidateSettings: makeSettings({
        policies: [
          { ...ci, instructions: 'Check CI' },
          {
            ...ci,
            id: 'p-conflict',
            prSignals: ['conflict'],
            instructions: 'Wait',
          },
        ],
      }),
      episodes,
      authorizedWorkspaceIds: ['ws-a'],
      maxSamples: 100,
      now: 10_000,
    });

    expect(report.sampleCount).toBe(60);
    expect(report.falsePositiveCount).toBe(2);
    expect(report.samples).toHaveLength(MAX_INBOX_REPLAY_SAMPLES);
    expect(report.samples[0]?.episodeId).toBe('ep-057');
    expect(report.samples[0]?.verdict).toBe('false_positive');
    expect(report.samples[1]?.episodeId).toBe('ep-059');
    expect(report.samples[1]?.verdict).toBe('false_positive');
    expect(MAX_INBOX_REPLAY_SAMPLES).toBe(50);
    expect(report.conflictCount).toBe(1);
    expect(report.samples[2]).toMatchObject({
      episodeId: 'ep-058',
      verdict: 'conflict',
    });
    expect(report.samples[3]?.episodeId).toBe('ep-000');
  });

  it('handles redirect, defer, and empty corpus without NaN or crashes', () => {
    const empty = replayInboxPolicies({
      baselineSettings: makeSettings(),
      candidateSettings: makeSettings(),
      episodes: [],
      authorizedWorkspaceIds: ['ws-a'],
      now: 500,
    });
    expect(empty.sampleCount).toBe(0);
    expect(empty.matchedCount).toBe(0);
    expect(empty.agreementRate).toBe(0);
    expect(empty.samples).toEqual([]);

    const episodes: InboxReplayEpisode[] = [
      makeEpisode({
        id: 'ep-defer',
        humanAction: 'defer',
        proposedAction: 'defer',
        proposedPlaybook: undefined,
        recordedAt: 1,
      }),
      makeEpisode({
        id: 'ep-redirect-new',
        sessionOwnership: 'none',
        humanAction: 'redirect',
        selectedTargetKind: 'new_session',
        proposedAction: 'dispatch_playbook',
        proposedPlaybook: 'diagnose_pr_readonly',
        recordedAt: 2,
      }),
      makeEpisode({
        id: 'ep-redirect-dev',
        sessionOwnership: 'agent_private',
        humanAction: 'redirect',
        selectedTargetKind: 'existing_developer',
        proposedAction: 'dispatch_playbook',
        proposedPlaybook: 'diagnose_pr_readonly',
        recordedAt: 3,
      }),
    ];

    const candidate = makeSettings({
      session: {
        strategy: 'prefer_existing',
        allowCreate: true,
        useWorktree: false,
        archive: 'never',
      },
      policies: [
        {
          id: 'p-defer',
          enabled: true,
          workspaceIds: ['ws-a'],
          eventKinds: ['pr_attention'],
          prSignals: ['failingCi'],
          instructions: '',
          mode: 'assist',
          allowedActions: ['defer', 'create_session'],
          allowedPlaybooks: [],
        },
      ],
    });

    const report = replayInboxPolicies({
      baselineSettings: makeSettings(),
      candidateSettings: candidate,
      episodes,
      authorizedWorkspaceIds: ['ws-a'],
      now: 500,
    });

    const byId = new Map(report.samples.map((s) => [s.episodeId, s]));
    expect(byId.get('ep-defer')?.verdict).toBe('agree');
    expect(byId.get('ep-redirect-new')?.verdict).toBe('agree');
    expect(byId.get('ep-redirect-dev')?.verdict).toBe('agree');
    expect(report.exactActionMatchCount).toBe(2);
  });

  it('caps partial PR signal coverage at assist, supports full S0 InboxEpisode shape, and tracks mode shifts', () => {
    // Structurally matches the complete S0 InboxEpisode record including extra metadata fields.
    const fullS0Episode = {
      id: 'ep-full-s0',
      source: 'live' as const,
      workspaceId: 'ws-a',
      correlationKey: '["ws-a","pr","github.com/org/repo",42]',
      eventKind: 'pr_attention',
      prSignals: ['failingCi', 'conflict'],
      sessionOwnership: 'agent_private' as const,
      hadActiveWatch: false,
      proposedAction: 'dispatch_playbook',
      proposedPlaybook: 'diagnose_pr_readonly',
      proposedMode: 'assist' as const,
      policyIds: ['p-ci'],
      humanAction: 'accept' as const,
      outcome: 'readonly_diagnosis_ready' as const,
      caseId: 'case-1',
      decisionId: 'dec-1',
      summary: 'PR #42 CI failed with merge conflict',
      recordedAt: 100,
    };
    const dismissEpisode = makeEpisode({
      id: 'ep-dismiss',
      eventKind: 'turn_completed',
      prSignals: [],
      proposedAction: 'dismiss_event',
      proposedPlaybook: undefined,
      humanAction: 'accept',
      recordedAt: 200,
    });
    const newPerCaseEpisode = makeEpisode({
      id: 'ep-new-per-case',
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      sessionOwnership: 'developer',
      proposedAction: 'create_session',
      proposedPlaybook: undefined,
      humanAction: 'accept',
      recordedAt: 300,
    });

    const baseline = makeSettings({
      policies: [
        {
          id: 'p-dismiss-old',
          enabled: true,
          workspaceIds: ['ws-a'],
          eventKinds: ['turn_completed'],
          instructions: '',
          mode: 'assist',
          allowedActions: ['dismiss_event'],
          allowedPlaybooks: [],
        },
      ],
    });
    const candidate = makeSettings({
      session: {
        strategy: 'new_per_case',
        allowCreate: true,
        useWorktree: false,
        archive: 'never',
      },
      policies: [
        {
          id: 'p-ci-only',
          enabled: true,
          workspaceIds: ['ws-a'],
          eventKinds: ['pr_attention'],
          prSignals: ['failingCi'],
          instructions: '',
          mode: 'automatic',
          allowedActions: ['dispatch_playbook', 'create_session'],
          allowedPlaybooks: ['diagnose_pr_readonly'],
        },
        {
          id: 'p-dismiss-keep',
          enabled: true,
          workspaceIds: ['ws-a'],
          eventKinds: ['turn_completed'],
          instructions: '',
          mode: 'assist',
          allowedActions: ['dismiss_event'],
          allowedPlaybooks: [],
        },
      ],
    });

    const report = replayInboxPolicies({
      baselineSettings: baseline,
      candidateSettings: candidate,
      episodes: [fullS0Episode, dismissEpisode, newPerCaseEpisode],
      authorizedWorkspaceIds: ['ws-a'],
      now: 1_000,
      maxSamples: Number.NaN,
    });

    const byId = new Map(report.samples.map((s) => [s.episodeId, s]));
    // Partial PR signal coverage (missing conflict) caps automatic down to assist.
    expect(byId.get('ep-full-s0')?.candidateMode).toBe('assist');
    expect(byId.get('ep-full-s0')?.candidateAllowed).toBe(true);
    expect(byId.get('ep-full-s0')?.verdict).toBe('agree');
    // dismiss_event on turn_completed stays assist -> unchanged.
    expect(byId.get('ep-dismiss')?.candidateMode).toBe('assist');
    expect(byId.get('ep-dismiss')?.candidateAllowed).toBe(true);
    expect(byId.get('ep-dismiss')?.verdict).toBe('agree');
    // new_per_case permits create_session even with developer ownership.
    expect(byId.get('ep-new-per-case')?.candidateMode).toBe('automatic');
    expect(byId.get('ep-new-per-case')?.candidateAllowed).toBe(true);
    expect(byId.get('ep-new-per-case')?.verdict).toBe('agree');
    expect(report.modeShiftCounts).toEqual({
      toOff: 0,
      toObserve: 0,
      toAssist: 1,
      toAutomatic: 1,
      unchanged: 1,
    });
    expect(report.samples).toHaveLength(3);

    // Extra non-replay fields do not change corpusDigest.
    const {
      source: _s,
      correlationKey: _ck,
      caseId: _cid,
      decisionId: _did,
      summary: _sum,
      ...narrowEpisode
    } = fullS0Episode;
    expect(computeInboxReplayCorpusDigest([fullS0Episode])).toBe(
      computeInboxReplayCorpusDigest([narrowEpisode]),
    );

    // existing_only strategy blocks create_session.
    const existingOnly = replayInboxPolicies({
      baselineSettings: candidate,
      candidateSettings: {
        ...candidate,
        session: { ...candidate.session, strategy: 'existing_only' },
      },
      episodes: [newPerCaseEpisode],
      authorizedWorkspaceIds: ['ws-a'],
      now: 1_000,
    });
    expect(existingOnly.samples[0]?.candidateAllowed).toBe(false);
    expect(existingOnly.samples[0]?.verdict).toBe('disagree');
  });

  it('counts one human choice when a matching outcome milestone shares case and decision', () => {
    const decision = makeEpisode({
      id: 'ep-decision',
      humanAction: 'accept',
      outcome: 'completed',
      caseId: 'case-1',
      decisionId: 'dec-1',
      recordedAt: 1,
    });
    const milestone = makeEpisode({
      id: 'ep-outcome',
      humanAction: 'none',
      outcome: 'readonly_diagnosis_ready',
      caseId: 'case-1',
      decisionId: 'dec-1',
      recordedAt: 2,
    });
    const standalone = makeEpisode({
      id: 'ep-none',
      humanAction: 'none',
      recordedAt: 3,
    });
    const input = {
      baselineSettings: makeSettings({ policies: [] }),
      candidateSettings: makeSettings(),
      authorizedWorkspaceIds: ['ws-a'],
      now: 100,
    };
    const decisionOnly = replayInboxPolicies({
      ...input,
      episodes: [decision],
    });
    const report = replayInboxPolicies({
      ...input,
      episodes: [milestone, decision],
    });
    expect(report.sampleCount).toBe(1);
    expect(report.falsePositiveCount).toBe(0);
    expect(report.agreementRate).toBe(1);
    expect(report.corpusDigest).toBe(decisionOnly.corpusDigest);
    expect(computeInboxReplayCorpusDigest([milestone, decision])).toBe(
      report.corpusDigest,
    );
    expect(report.samples.map((s) => [s.episodeId, s.verdict])).toEqual([
      ['ep-decision', 'agree'],
    ]);

    const mixed = replayInboxPolicies({
      ...input,
      episodes: [decision, milestone, standalone],
    });
    expect(mixed.sampleCount).toBe(2);
    expect(mixed.falsePositiveCount).toBe(1);
    expect(mixed.samples.map((s) => s.episodeId)).toEqual([
      'ep-decision',
      'ep-none',
    ]);

    const windowed = replayInboxPolicies({
      ...input,
      episodes: [milestone, decision, standalone],
      sinceDays: 1,
      now: 86_400_000 + milestone.recordedAt,
    });
    expect(windowed.sampleCount).toBe(1);
    expect(windowed.falsePositiveCount).toBe(1);
    expect(windowed.samples.map((s) => s.episodeId)).toEqual(['ep-none']);
    expect(windowed.corpusDigest).toBe(
      computeInboxReplayCorpusDigest([standalone]),
    );
  });
});
