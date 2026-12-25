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
    eventKind: 'pr_attention',
    prSignals: ['failingCi'],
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

describe('createInboxManageAgent - eighth review regressions', () => {
  it('does not let a retained playbook mask losing create on a new PR', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.instructions = '';
    h.state.settings.session = {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      allowCreate: true,
      useWorktree: false,
      strategy: 'new_per_case',
    };
    const policy = makePolicy({
      id: 'p-dispatch',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['create_session', 'dispatch_playbook'],
      allowedPlaybooks: ['maintain_pr'],
    });
    h.state.settings.policies = [structuredClone(policy)];
    h.state.revision++;
    const dropCreate = {
      ...policy,
      allowedActions: ['dispatch_playbook'],
    };
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Drop create keep dispatch',
          payload: { policy: dropCreate },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
    for (let i = 1; i <= 4; i++) {
      appendEpisode(h, `create-${i}`, {
        sessionOwnership: 'developer',
        proposedAction: 'create_session',
        humanAction: 'accept',
      });
    }
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Drop create keep dispatch with samples',
          payload: { policy: dropCreate },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(h.state.settings.policies[0]?.allowedActions).toEqual([
      'create_session',
      'dispatch_playbook',
    ]);
  });

  it('preserves the only private-session playbook during edits and mining', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    const settings = h.state.settings;
    settings.session = {
      ...settings.session,
      strategy: 'new_per_case',
      allowCreate: true,
      useWorktree: false,
    };
    const policy = makePolicy({
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      allowedActions: ['create_session', 'dispatch_playbook'],
      allowedPlaybooks: ['diagnose_pr_readonly', 'maintain_pr'],
    });
    settings.policies = [policy];
    const dropDiagnosis = { ...policy, allowedPlaybooks: ['maintain_pr'] };
    await expect(
      h.propose({
        kind: 'proposal',
        operation: 'upsert_policy',
        summary: 'Drop diagnosis',
        payload: { policy: dropDiagnosis },
      }),
    ).rejects.toMatchObject({ status: 403 });
    for (let i = 0; i < 4; i++) {
      appendEpisode(h, `rejected-${i}`, {
        sessionOwnership: 'agent_private',
        policyIds: [policy.id],
        proposedAction: 'dispatch_playbook',
        proposedPlaybook: 'diagnose_pr_readonly',
        humanAction: 'reject',
        outcome: 'readonly_diagnosis_ready',
      });
    }
    const [proposal] = (
      await h.proposalService.mine({ workspaceIds: ['ws-a'] })
    ).created;
    expect(proposal?.draftPolicy?.allowedPlaybooks).toContain(
      'diagnose_pr_readonly',
    );
    expect(() =>
      h.proposalService.decide(proposal!.id, {
        settingsRevision: h.state.revision,
        choice: 'accept',
        expectedReplayId: proposal!.replaySummary.id,
        editedPolicy: dropDiagnosis,
      }),
    ).toThrow(/not effective/);
  });

  it.each(['worktree', 'model override'])(
    'checks diagnosis settings on creation and rollback with %s',
    async (limit) => {
      const h = createApplyHarness();
      h.episodeStore.clear('ws-a');
      const settings = h.state.settings;
      const policy = makePolicy({
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        instructions: '',
        allowedActions: ['dispatch_playbook'],
        allowedPlaybooks: ['diagnose_pr_readonly'],
      });
      settings.policies = [];
      const restrict = () => {
        const live = h.state.settings;
        live.session = { ...live.session, useWorktree: limit === 'worktree' };
        if (limit === 'model override')
          live.executionModelServiceId = 'model-1';
        h.state.revision++;
      };
      restrict();
      await expect(
        h.propose({
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Only diagnose',
          payload: { policy },
        }),
      ).rejects.toMatchObject({ status: 403 });
      settings.policies = [policy];
      settings.session.useWorktree = false;
      delete settings.executionModelServiceId;
      for (let i = 0; i < 4; i++) {
        appendEpisode(h, `defer-${i}`, {
          sessionOwnership: 'agent_private',
          policyIds: [policy.id],
          humanAction: 'defer',
        });
      }
      const [proposal] = (
        await h.proposalService.mine({ workspaceIds: ['ws-a'] })
      ).created;
      expect(proposal?.kind).toBe('update_policy');
      const payload = { proposalId: proposal!.id };
      h.apply(
        await h.propose({
          kind: 'proposal',
          operation: 'apply_proposal',
          summary: 'Add defer',
          payload,
        }),
      );
      restrict();
      await expect(
        h.propose({
          kind: 'proposal',
          operation: 'rollback_policy',
          summary: 'Restore diagnosis only',
          payload,
        }),
      ).rejects.toMatchObject({ status: 403 });
      expect(h.state.settings.policies[0]?.allowedActions).toContain('defer');
    },
  );

  it('keeps preview and confirmation aligned for archive-only edits', async () => {
    const setup = () => {
      const h = createApplyHarness();
      h.episodeStore.clear('ws-a');
      h.state.settings.instructions = '';
      h.state.settings.session = {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        allowCreate: true,
        useWorktree: false,
        strategy: 'new_per_case',
        archive: 'on_completion',
      };
      h.state.settings.policies = [
        makePolicy({
          id: 'p-archive-edit',
          eventKinds: ['pr_attention'],
          prSignals: ['failingCi'],
          instructions: '',
          allowedActions: ['create_session', 'archive_session'],
          allowedPlaybooks: [],
        }),
      ];
      h.state.revision++;
      for (let i = 1; i <= 4; i++) {
        appendEpisode(h, `reject-${i}`, {
          sessionOwnership: 'developer',
          proposedAction: 'create_session',
          humanAction: 'reject',
          outcome: 'escalated',
          policyIds: ['p-archive-edit'],
        });
      }
      return h;
    };
    const h = setup();
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    const proposal = mined.created.find(
      (p) =>
        p.kind === 'tighten_policy' && p.targetPolicyId === 'p-archive-edit',
    );
    expect(proposal?.draftPolicy?.mode).toBe('observe');
    expect(proposal?.draftPolicy?.allowedActions).toEqual([
      'archive_session',
      'create_session',
    ]);
    h.state.settings.session = {
      ...h.state.settings.session,
      strategy: 'prefer_existing',
    };
    h.state.revision++;
    const preview = await h.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Archive only edit',
        payload: {
          proposalId: proposal!.id,
          editedPolicy: { allowedActions: ['archive_session'] },
        },
      },
      'ws-a',
    );
    expect(h.apply(preview).applied).toBe(true);
    expect(h.state.settings.policies[0]?.allowedActions).toEqual([
      'archive_session',
    ]);

    const hUpsert = setup();
    await hUpsert.proposalService.mine({ workspaceIds: ['ws-a'] });
    hUpsert.state.settings.session = {
      ...hUpsert.state.settings.session,
      strategy: 'prefer_existing',
    };
    hUpsert.state.revision++;
    const upsertPreview = await hUpsert.propose(
      {
        kind: 'proposal',
        operation: 'upsert_policy',
        summary: 'Same edit through upsert',
        payload: {
          policy: {
            ...hUpsert.state.settings.policies[0]!,
            mode: 'observe',
            allowedActions: ['archive_session'],
          },
        },
      },
      'ws-a',
    );
    expect(hUpsert.apply(upsertPreview).applied).toBe(true);
  });

  it('uses default-runtime strategy for disable, edit-disable and rollback checks', async () => {
    const setup = async (
      strategy: 'prefer_existing' | 'existing_only' | 'new_per_case',
      withAccepted = false,
    ) => {
      const h = createApplyHarness();
      h.episodeStore.clear('ws-a');
      h.state.settings.instructions = '';
      h.state.settings.session = {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        allowCreate: true,
        useWorktree: false,
        strategy: 'new_per_case',
      };
      h.state.settings.policies = [];
      h.state.revision++;
      let proposalId: string | undefined;
      if (withAccepted) {
        for (let i = 1; i <= 4; i++) {
          appendEpisode(h, `a-${i}`, {
            sessionOwnership: 'developer',
            proposedAction: 'defer',
            humanAction: 'accept',
          });
        }
        const mined = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
        const proposal = mined.created.find((p) => p.kind === 'create_policy');
        proposalId = proposal!.id;
        h.proposalService.decide(proposal!.id, {
          choice: 'accept',
          settingsRevision: h.state.revision,
          expectedReplayId: proposal!.replaySummary.id!,
        });
      } else {
        h.state.settings.policies = [
          makePolicy({
            id: 'p-a',
            eventKinds: ['pr_attention'],
            prSignals: ['failingCi'],
            instructions: '',
            allowedActions: ['defer'],
            allowedPlaybooks: [],
          }),
        ];
        h.state.revision++;
      }
      h.state.settings.policies.push(
        makePolicy({
          id: 'p-b',
          eventKinds: ['pr_attention'],
          prSignals: ['failingCi'],
          instructions: '',
          allowedActions: ['defer', 'create_session'],
          allowedPlaybooks: [],
        }),
      );
      h.state.settings.session = {
        ...h.state.settings.session,
        strategy,
      };
      h.state.revision++;
      return { h, proposalId };
    };
    for (const strategy of ['prefer_existing', 'existing_only'] as const) {
      const { h } = await setup(strategy);
      const disable = await h.propose(
        {
          kind: 'proposal',
          operation: 'disable_policy',
          summary: 'Disable A',
          payload: { policyId: 'p-a' },
        },
        'ws-a',
      );
      expect(h.apply(disable).applied).toBe(true);
    }
    const { h: hEdit } = await setup('prefer_existing');
    expect(
      hEdit.apply(
        await hEdit.propose(
          {
            kind: 'proposal',
            operation: 'upsert_policy',
            summary: 'Edit disable A',
            payload: {
              policy: {
                ...hEdit.state.settings.policies[0]!,
                enabled: false,
              },
            },
          },
          'ws-a',
        ),
      ).applied,
    ).toBe(true);
    const { h: hRollback, proposalId } = await setup('prefer_existing', true);
    expect(
      hRollback.apply(
        await hRollback.propose(
          {
            kind: 'proposal',
            operation: 'rollback_policy',
            summary: 'Rollback A',
            payload: { proposalId },
          },
          'ws-a',
        ),
      ).applied,
    ).toBe(true);
    const { h: hNew } = await setup('new_per_case');
    await expect(
      hNew.propose(
        {
          kind: 'proposal',
          operation: 'disable_policy',
          summary: 'Disable A under new_per_case',
          payload: { policyId: 'p-a' },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('rejects direct rollback restoring create under existing_only', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.instructions = '';
    h.state.settings.session = {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      allowCreate: true,
      useWorktree: false,
      strategy: 'new_per_case',
    };
    const policy = makePolicy({
      id: 'p-create-rollback',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      allowedActions: ['create_session'],
      allowedPlaybooks: [],
    });
    h.state.settings.policies = [structuredClone(policy)];
    h.state.revision++;
    for (let i = 1; i <= 4; i++) {
      appendEpisode(h, `defer-${i}`, {
        proposedAction: 'defer',
        humanAction: 'accept',
      });
    }
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    const update = mined.created.find(
      (p) =>
        p.kind === 'update_policy' && p.targetPolicyId === 'p-create-rollback',
    );
    expect(update?.draftPolicy?.allowedActions).toEqual([
      'create_session',
      'defer',
    ]);
    const accepted = h.proposalService.decide(update!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
      expectedReplayId: update!.replaySummary.id!,
    });
    expect(accepted.proposal.status).toBe('accepted');
    h.state.settings.session = {
      ...h.state.settings.session,
      strategy: 'existing_only',
    };
    h.state.revision++;
    expect(() =>
      h.proposalService.rollback(update!.id, {
        settingsRevision: h.state.revision,
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    expect(h.state.settings.policies[0]?.allowedActions).toEqual([
      'create_session',
      'defer',
    ]);
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'rollback_policy',
          summary: 'Manage rollback under existing_only',
          payload: { proposalId: update!.id },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('rejects tightening into an event kind whose effective intersection is empty', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.instructions = '';
    const a = makePolicy({
      id: 'p-a-events',
      eventKinds: ['turn_completed', 'sub_session_completed'],
      prSignals: undefined,
      instructions: '',
      allowedActions: ['defer'],
      allowedPlaybooks: [],
    });
    const b = makePolicy({
      id: 'p-b-events',
      eventKinds: ['sub_session_completed', 'turn_errored'],
      prSignals: undefined,
      instructions: '',
      allowedActions: ['escalate_human'],
      allowedPlaybooks: [],
    });
    h.state.settings.policies = [structuredClone(a), structuredClone(b)];
    h.state.revision++;
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Keep dead shared event',
          payload: {
            policy: { ...a, eventKinds: ['sub_session_completed'] },
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'New dead shared event rule',
          payload: {
            policy: {
              ...a,
              id: 'p-new-events',
              eventKinds: ['sub_session_completed'],
            },
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(h.state.settings.policies[0]?.eventKinds).toEqual([
      'turn_completed',
      'sub_session_completed',
    ]);
  });

  it('rejects existing_only active create_session in tighten and rollback', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.instructions = '';
    h.state.settings.session = {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      allowCreate: true,
      useWorktree: false,
      strategy: 'new_per_case',
    };
    const policy = makePolicy({
      id: 'p-existing-only-tighten',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      allowedActions: ['defer', 'create_session'],
      allowedPlaybooks: [],
    });
    h.state.settings.policies = [structuredClone(policy)];
    h.state.revision++;
    for (let i = 1; i <= 2; i++) {
      appendEpisode(h, `reject-defer-${i}`, {
        proposedAction: 'defer',
        humanAction: 'reject',
        outcome: 'escalated',
        policyIds: ['p-existing-only-tighten'],
      });
    }
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    const proposal = mined.created.find((p) => p.kind === 'tighten_policy');
    expect(proposal?.draftPolicy?.mode).toBe('observe');
    h.state.settings.session = {
      ...h.state.settings.session,
      strategy: 'existing_only',
    };
    h.state.revision++;
    expect(() =>
      h.proposalService.decide(proposal!.id, {
        choice: 'accept',
        settingsRevision: h.state.revision,
        expectedReplayId: proposal!.replaySummary.id!,
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    expect(h.proposalService.get(proposal!.id).status).toBe('pending');
  });

  it('keeps already-dead targets tighten-editable when disjoint rules are usable', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.instructions = '';
    const target = makePolicy({
      id: 'p-target-dead',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      allowedActions: ['defer'],
      allowedPlaybooks: [],
    });
    const disjointConflict = makePolicy({
      id: 'p-conflict-dead',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      allowedActions: ['escalate_human'],
      allowedPlaybooks: [],
    });
    const disjointOtherSignal = makePolicy({
      id: 'p-other-dead',
      eventKinds: ['pr_attention'],
      prSignals: ['conflict'],
      instructions: '',
      allowedActions: ['defer'],
      allowedPlaybooks: [],
    });
    h.state.settings.policies = [
      structuredClone(target),
      structuredClone(disjointConflict),
      structuredClone(disjointOtherSignal),
    ];
    h.state.revision++;
    expect(
      h.apply(
        await h.propose(
          {
            kind: 'proposal',
            operation: 'upsert_policy',
            summary: 'Rename already-dead target',
            payload: { policy: { ...target, name: 'Renamed dead' } },
          },
          'ws-a',
        ),
      ).applied,
    ).toBe(true);
    expect(h.state.settings.policies[0]?.name).toBe('Renamed dead');
  });

  it('keeps a pending mode-upgrade proposal unchanged across repeated mining', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.mode = 'assist';
    h.state.settings.instructions = '';
    h.state.settings.policies = [
      makePolicy({
        id: 'p-mode-upgrade',
        eventKinds: ['turn_completed'],
        mode: 'observe',
        instructions: '',
        allowedActions: ['defer'],
        allowedPlaybooks: [],
      }),
    ];
    h.state.revision++;
    for (let i = 1; i <= 3; i++) {
      appendEpisode(h, `mode-${i}`, {
        eventKind: 'turn_completed',
        prSignals: [],
        proposedAction: 'defer',
        humanAction: 'accept',
        outcome: 'completed',
      });
    }
    const first = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    const proposal = first.created.find(
      (p) =>
        p.kind === 'update_policy' && p.targetPolicyId === 'p-mode-upgrade',
    );
    expect(proposal?.draftPolicy?.mode).toBe('assist');
    expect(proposal?.evidenceEpisodeIds).toHaveLength(3);
    const second = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    expect(second.created).toEqual([]);
    expect(second.skippedExisting).toBe(1);
    expect(h.proposalService.get(proposal!.id).status).toBe('pending');
  });

  it('allows new live episodes to replace policy proposal evidence', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.mode = 'assist';
    h.state.settings.instructions = '';
    h.state.settings.policies = [];
    h.state.revision++;
    const appendAcceptedDefer = (id: string) => {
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
      });
    };
    for (let i = 1; i <= 4; i++) appendAcceptedDefer(`old-${i}`);
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    const proposal = mined.created.find((p) => p.kind === 'create_policy');
    expect(proposal?.draftPolicy?.allowedActions).toEqual(['defer']);
    h.episodeStore.clear('ws-a');
    for (let i = 1; i <= 4; i++) appendAcceptedDefer(`new-${i}`);
    const preview = await h.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Apply with rotated evidence',
        payload: { proposalId: proposal!.id },
      },
      'ws-a',
    );
    expect(h.apply(preview).applied).toBe(true);
    expect(
      h.state.settings.policies.some(
        (policy) => policy.id === proposal!.draftPolicy!.id,
      ),
    ).toBe(true);
  });

  it('accepts a full editedPolicy equal to the bound draft', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.mode = 'assist';
    h.state.settings.instructions = '';
    h.state.settings.policies = [];
    h.state.revision++;
    for (let i = 1; i <= 4; i++) {
      appendEpisode(h, `full-${i}`, {
        eventKind: 'turn_completed',
        prSignals: [],
        proposedAction: 'defer',
        humanAction: 'accept',
        outcome: 'completed',
      });
    }
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    const proposal = mined.created.find((p) => p.kind === 'create_policy');
    expect(proposal?.draftPolicy).toBeDefined();
    const preview = await h.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Apply identical draft edit',
        payload: {
          proposalId: proposal!.id,
          editedPolicy: structuredClone(proposal!.draftPolicy!),
        },
      },
      'ws-a',
    );
    expect(h.apply(preview).applied).toBe(true);
    expect(
      h.state.settings.policies.some(
        (policy) => policy.id === proposal!.draftPolicy!.id,
      ),
    ).toBe(true);
  });

  it('rejects disabling a ready guard that would unlock archive_review execution', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.instructions = '';
    h.state.settings.mode = 'automatic';
    h.state.settings.session = {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      archive: 'on_completion',
      strategy: 'new_per_case',
      allowCreate: true,
      useWorktree: false,
    };
    h.state.settings.policies = [
      makePolicy({
        id: 'p_guard',
        eventKinds: ['pr_ready_to_merge'],
        instructions: '',
        mode: 'automatic',
        allowedActions: ['defer', 'escalate_human'],
      }),
      makePolicy({
        id: 'p_auto',
        eventKinds: ['pr_ready_to_merge'],
        instructions: '',
        mode: 'automatic',
        allowedActions: [
          'archive_session',
          'complete_case',
          'defer',
          'escalate_human',
        ],
      }),
    ];
    h.state.revision++;
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'disable_policy',
          summary: 'Disable ready guard',
          payload: { policyId: 'p_guard' },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
    // With archive off there is no archive_review execution to unlock.
    h.state.settings.session = {
      ...h.state.settings.session,
      archive: 'never',
    };
    h.state.revision++;
    const preview = await h.propose(
      {
        kind: 'proposal',
        operation: 'disable_policy',
        summary: 'Disable ready guard with archive off',
        payload: { policyId: 'p_guard' },
      },
      'ws-a',
    );
    expect(h.apply(preview).applied).toBe(true);
  });
});
