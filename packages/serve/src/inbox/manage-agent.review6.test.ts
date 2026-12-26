/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_INBOX_AGENT_SETTINGS } from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import {
  cleanupApplyHarnessDirs,
  createApplyHarness,
  makePolicy,
} from './manage-agent.apply.test-helper.js';
import { replayInboxPolicies } from './policy-replay.js';

afterEach(cleanupApplyHarnessDirs);

function appendEpisode(
  h: ReturnType<typeof createApplyHarness>,
  id: string,
  overrides: Record<string, unknown>,
) {
  h.episodeStore.append({
    id,
    source: 'live',
    workspaceId: 'ws-a',
    correlationKey: `corr-${id}`,
    eventKind: 'turn_completed',
    prSignals: [],
    sessionOwnership: 'developer',
    hadActiveWatch: false,
    proposedAction: 'defer',
    humanAction: 'accept',
    outcome: 'completed',
    summary: id,
    recordedAt: h.state.nowMs - 2_000,
    ...overrides,
  });
}

function statusError(status: number) {
  return expect.objectContaining({ status });
}

describe('createInboxManageAgent - sixth review regressions', () => {
  it('blocks disabling or narrowing rules that unlock creation after behind clears', async () => {
    const behind = makePolicy({
      id: 'p-behind',
      eventKinds: ['pr_attention'],
      prSignals: ['behind'],
      instructions: '',
      mode: 'automatic',
      allowedActions: ['defer'],
      allowedPlaybooks: [],
    });
    for (const signal of [
      'failingCi',
      'changesRequested',
      'unresolvedThreads',
    ] as const) {
      const h = createApplyHarness();
      h.episodeStore.clear('ws-a');
      const overlapping = makePolicy({
        id: 'p-overlap',
        eventKinds: ['pr_attention'],
        prSignals: [signal, 'behind'],
        instructions: '',
        mode: 'automatic',
        allowedActions: ['defer', 'create_session'],
        allowedPlaybooks: [],
      });
      h.state.settings.mode = 'automatic';
      h.state.settings.instructions = '';
      h.state.settings.session = {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        strategy: 'new_per_case',
        allowCreate: true,
        useWorktree: false,
        archive: 'never',
      };
      h.state.settings.policies = [behind, overlapping];
      h.state.revision++;
      await expect(
        h.propose(
          {
            kind: 'proposal',
            operation: 'disable_policy',
            summary: 'Disable behind rule',
            payload: { policyId: 'p-behind' },
          },
          'ws-a',
        ),
      ).rejects.toMatchObject(statusError(403));
      await expect(
        h.propose(
          {
            kind: 'proposal',
            operation: 'upsert_policy',
            summary: 'Disable behind rule via upsert',
            payload: { policy: { ...behind, enabled: false } },
          },
          'ws-a',
        ),
      ).rejects.toMatchObject(statusError(403));
    }

    const hr = createApplyHarness();
    hr.episodeStore.clear('ws-a');
    hr.state.settings.mode = 'assist';
    hr.state.settings.instructions = '';
    hr.state.settings.session = {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      strategy: 'new_per_case',
      allowCreate: true,
      useWorktree: false,
      archive: 'never',
    };
    hr.state.settings.policies = [];
    hr.state.revision++;
    for (let i = 1; i <= 4; i++) {
      appendEpisode(hr, `behind-${i}`, {
        eventKind: 'pr_attention',
        prSignals: ['behind'],
      });
    }
    const mined = await hr.proposalService.mine({ workspaceIds: ['ws-a'] });
    const proposal = mined.created.find((p) => p.kind === 'create_policy');
    expect(proposal?.draftPolicy?.allowedActions).toEqual(['defer']);
    const accepted = hr.proposalService.decide(proposal!.id, {
      choice: 'accept',
      settingsRevision: hr.state.revision,
      expectedReplayId: proposal!.replaySummary.id!,
    });
    expect(accepted.proposal.status).toBe('accepted');
    hr.state.settings.policies = [
      ...hr.state.settings.policies,
      makePolicy({
        id: 'p-ci',
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        instructions: '',
        mode: 'assist',
        allowedActions: ['defer', 'create_session'],
        allowedPlaybooks: [],
      }),
    ];
    hr.state.revision++;
    await expect(
      hr.propose(
        {
          kind: 'proposal',
          operation: 'rollback_policy',
          summary: 'Roll back behind rule',
          payload: { proposalId: proposal!.id },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject(statusError(403));
    expect(() =>
      hr.proposalService.rollback(proposal!.id, {
        settingsRevision: hr.state.revision,
      }),
    ).toThrowError(statusError(403));
  });

  it('checks new overlapping rules against existing live samples', async () => {
    const policy = makePolicy({
      id: 'p-arch',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      allowedActions: ['defer', 'archive_session'],
      allowedPlaybooks: [],
    });
    const setup = (ownership: 'developer' | 'agent_private') => {
      const h = createApplyHarness();
      h.episodeStore.clear('ws-a');
      h.state.settings.instructions = '';
      h.state.settings.session = {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        archive: 'on_completion',
      };
      h.state.settings.policies = [structuredClone(policy)];
      h.state.revision++;
      for (let i = 1; i <= 4; i++) {
        appendEpisode(h, `sample-${ownership}-${i}`, {
          eventKind: 'pr_attention',
          prSignals: ['failingCi'],
          sessionOwnership: ownership,
          outcome: 'completed',
          proposedAction: 'defer',
          humanAction: 'reject',
        });
      }
      return h;
    };
    const h = setup('developer');
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Edit rule to archive only',
          payload: {
            policy: { ...policy, allowedActions: ['archive_session'] },
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject(statusError(403));
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'New overlapping archive-only rule',
          payload: {
            policy: {
              ...policy,
              id: 'p-arch-new',
              allowedActions: ['archive_session'],
            },
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject(statusError(403));

    const hPrivate = setup('agent_private');
    await expect(
      hPrivate.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'New archive-only rule loses active defer',
          payload: {
            policy: {
              ...policy,
              id: 'p-arch-new',
              allowedActions: ['archive_session'],
            },
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject(statusError(403));
    const safePreview = await hPrivate.propose(
      {
        kind: 'proposal',
        operation: 'upsert_policy',
        summary: 'New overlapping rule preserving active defer',
        payload: {
          policy: {
            ...policy,
            id: 'p-defer-new',
            allowedActions: ['defer'],
          },
        },
      },
      'ws-a',
    );
    expect(hPrivate.apply(safePreview).applied).toBe(true);
  });

  it('counts complete_case from existing rules when checking new overlap', async () => {
    const existing = makePolicy({
      id: 'p-complete',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi', 'behind'],
      instructions: '',
      allowedActions: ['complete_case', 'create_session'],
      allowedPlaybooks: [],
    });
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.instructions = '';
    h.state.settings.session = {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      allowCreate: true,
      useWorktree: false,
      strategy: 'new_per_case',
      archive: 'never',
    };
    h.state.settings.policies = [structuredClone(existing)];
    h.state.revision++;
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Remove complete_case from existing rule',
          payload: {
            policy: { ...existing, allowedActions: ['create_session'] },
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject(statusError(403));
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'New create-only overlapping rule',
          payload: {
            policy: {
              ...existing,
              id: 'p-create-only',
              allowedActions: ['create_session'],
            },
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject(statusError(403));
  });

  it('treats executionModelServiceId as blocking create_session everywhere', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.mode = 'assist';
    h.state.settings.instructions = '';
    h.state.settings.executionModelServiceId = 'model-1';
    h.state.settings.session = {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      strategy: 'new_per_case',
      allowCreate: true,
      useWorktree: false,
      archive: 'never',
    };
    h.state.settings.policies = [];
    h.state.revision++;
    for (let i = 1; i <= 4; i++) {
      appendEpisode(h, `ci-${i}`, {
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        proposedAction: 'create_session',
        humanAction: 'accept',
        outcome: 'completed',
      });
    }
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    expect(mined.created).toEqual([]);
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Create session policy with execution model',
          payload: {
            policy: makePolicy({
              id: 'p-create',
              eventKinds: ['pr_attention'],
              prSignals: ['failingCi'],
              instructions: '',
              allowedActions: ['create_session'],
              allowedPlaybooks: [],
            }),
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject(statusError(403));

    const policy = makePolicy({
      id: 'p-existing',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      allowedActions: ['create_session'],
      allowedPlaybooks: [],
    });
    const episodes = h.episodeStore.list({
      workspaceId: 'ws-a',
      limit: 100,
    }).items;
    const replay = (executionModelServiceId: string | undefined) => {
      const settings = {
        ...h.state.settings,
        policies: [policy],
        ...(executionModelServiceId !== undefined
          ? { executionModelServiceId }
          : {}),
      };
      if (executionModelServiceId === undefined) {
        delete (settings as { executionModelServiceId?: string })
          .executionModelServiceId;
      }
      return replayInboxPolicies({
        baselineSettings: settings,
        candidateSettings: settings,
        episodes,
        authorizedWorkspaceIds: ['ws-a'],
        workspaceIds: ['ws-a'],
        now: h.state.nowMs,
      });
    };
    const blocked = replay('model-1');
    expect(blocked.samples.every((s) => s.candidateAllowed === false)).toBe(
      true,
    );
    expect(blocked.eligibleCount).toBe(0);
    const allowed = replay(undefined);
    expect(allowed.samples.every((s) => s.candidateAllowed === true)).toBe(
      true,
    );
    expect(allowed.eligibleCount).toBe(4);
  });

  it('supersedes inadmissible pending proposals before planning new mining', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.mode = 'assist';
    h.state.settings.instructions = '';
    h.state.settings.session = {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      strategy: 'new_per_case',
      allowCreate: true,
      useWorktree: false,
      archive: 'never',
    };
    h.state.settings.policies = [];
    h.state.revision++;
    for (let i = 1; i <= 4; i++) {
      appendEpisode(h, `dev-create-${i}`, {
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        proposedAction: 'create_session',
        humanAction: 'accept',
        outcome: 'completed',
      });
    }
    const first = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    const old = first.created.find((p) => p.kind === 'create_policy');
    expect(old?.draftPolicy?.allowedActions).toEqual(['create_session']);
    h.state.settings.session = {
      ...h.state.settings.session,
      strategy: 'prefer_existing',
    };
    h.state.revision++;
    for (let i = 1; i <= 4; i++) {
      appendEpisode(h, `private-defer-${i}`, {
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        sessionOwnership: 'agent_private',
        proposedAction: 'defer',
        humanAction: 'accept',
        outcome: 'completed',
      });
    }
    const second = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    const next = second.created.find(
      (p) =>
        p.kind === 'create_policy' &&
        p.draftPolicy?.allowedActions.includes('defer'),
    );
    expect(next?.draftPolicy?.allowedActions).toEqual(['defer']);
    expect(h.proposalService.get(old!.id).status).toBe('superseded');
    const third = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    expect(third.created).toEqual([]);
    expect(third.skippedExisting).toBe(1);
  });

  it('rejects cleared-evidence proposals even after replay refresh', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.mode = 'assist';
    h.state.settings.instructions = '';
    h.state.settings.session = {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      strategy: 'new_per_case',
      allowCreate: true,
      useWorktree: false,
      archive: 'never',
    };
    h.state.settings.policies = [];
    h.state.revision++;
    for (let i = 1; i <= 4; i++) {
      appendEpisode(h, `dev-${i}`, {
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        proposedAction: 'create_session',
        humanAction: 'accept',
        outcome: 'completed',
      });
    }
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    const proposal = mined.created.find((p) => p.kind === 'create_policy');
    expect(proposal?.draftPolicy?.allowedActions).toEqual(['create_session']);
    h.state.settings.session = {
      ...h.state.settings.session,
      strategy: 'prefer_existing',
    };
    h.state.revision++;
    const episodes = h.episodeStore.list({
      workspaceId: 'ws-a',
      limit: 100,
    }).items;
    const fresh = replayInboxPolicies({
      baselineSettings: h.state.settings,
      candidateSettings: {
        ...h.state.settings,
        policies: [...h.state.settings.policies, proposal!.draftPolicy!],
      },
      episodes,
      authorizedWorkspaceIds: ['ws-a'],
      workspaceIds: ['ws-a'],
      now: h.state.nowMs,
    });
    expect(() =>
      h.proposalService.decide(proposal!.id, {
        choice: 'accept',
        settingsRevision: h.state.revision,
        expectedReplayId: fresh.id,
      }),
    ).toThrowError(statusError(403));
    expect(h.proposalService.get(proposal!.id).status).toBe('pending');
    const staleReplayId = h.proposalService.get(proposal!.id).replaySummary.id!;
    h.episodeStore.clear('ws-a');
    expect(() =>
      h.proposalService.decide(proposal!.id, {
        choice: 'accept',
        settingsRevision: h.state.revision,
        expectedReplayId: staleReplayId,
      }),
    ).toThrowError(statusError(409));
    const refreshed = h.proposalService.get(proposal!.id);
    expect(refreshed.status).toBe('pending');
    expect(refreshed.replaySummary.id).not.toBe(staleReplayId);
    expect(() =>
      h.proposalService.decide(proposal!.id, {
        choice: 'accept',
        settingsRevision: h.state.revision,
        expectedReplayId: refreshed.replaySummary.id,
      }),
    ).toThrowError(statusError(409));
    expect(h.proposalService.get(proposal!.id).status).toBe('pending');
    expect(h.state.settings.policies).toEqual([]);
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'apply_proposal',
          summary: 'Apply proposal with cleared evidence',
          payload: { proposalId: proposal!.id },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject(statusError(400));
  });

  it('rejects accepted tightening drafts that retain closed archive capability', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.mode = 'assist';
    h.state.settings.instructions = '';
    h.state.settings.session = {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      archive: 'on_completion',
    };
    const policy = makePolicy({
      id: 'p-arch-discard',
      eventKinds: ['turn_completed'],
      instructions: '',
      allowedActions: ['dismiss_event', 'defer', 'archive_session'],
      allowedPlaybooks: [],
    });
    h.state.settings.policies = [structuredClone(policy)];
    h.state.revision++;
    for (let i = 1; i <= 4; i++) {
      appendEpisode(h, `reject-${i}`, {
        sessionOwnership: 'developer',
        outcome: 'escalated',
        proposedAction: 'dismiss_event',
        humanAction: 'reject',
        policyIds: ['p-arch-discard'],
      });
    }
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    const proposal = mined.created.find(
      (p) =>
        p.kind === 'tighten_policy' && p.targetPolicyId === 'p-arch-discard',
    );
    expect(proposal?.draftPolicy?.allowedActions).toEqual([
      'archive_session',
      'defer',
    ]);
    h.state.settings.session = {
      ...h.state.settings.session,
      archive: 'never',
    };
    h.state.revision++;
    for (const editedPolicy of [undefined, {}, proposal!.draftPolicy!]) {
      await expect(
        h.propose(
          {
            kind: 'proposal',
            operation: 'apply_proposal',
            summary: 'Apply tighten after archive closed',
            payload: {
              proposalId: proposal!.id,
              ...(editedPolicy === undefined ? {} : { editedPolicy }),
            },
          },
          'ws-a',
        ),
      ).rejects.toMatchObject(statusError(409));
    }
    expect(h.state.settings.policies[0]).toEqual(policy);
  });
});
