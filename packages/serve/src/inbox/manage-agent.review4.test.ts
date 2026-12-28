/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanupApplyHarnessDirs,
  createApplyHarness,
  makePolicy,
} from './manage-agent.apply.test-helper.js';

afterEach(cleanupApplyHarnessDirs);

function appendRejectDismiss(
  h: ReturnType<typeof createApplyHarness>,
  ids: string[],
  policyIds: string[],
) {
  for (let i = 0; i < ids.length; i++) {
    h.episodeStore.append({
      id: ids[i]!,
      source: 'live',
      workspaceId: 'ws-a',
      correlationKey: `corr-${ids[i]}`,
      eventKind: 'turn_completed',
      prSignals: [],
      sessionOwnership: 'developer',
      hadActiveWatch: false,
      proposedAction: 'dismiss_event',
      humanAction: 'reject',
      outcome: 'escalated',
      summary: `Reject ${ids[i]}`,
      recordedAt: h.state.nowMs - 5_000 + i,
      policyIds,
    });
  }
}

function appendAcceptDefer(h: ReturnType<typeof createApplyHarness>) {
  for (let i = 1; i <= 4; i++) {
    h.episodeStore.append({
      id: `defer-${i}`,
      source: 'live',
      workspaceId: 'ws-a',
      correlationKey: `corr-defer-${i}`,
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      sessionOwnership: 'none',
      hadActiveWatch: false,
      proposedAction: 'defer',
      humanAction: 'accept',
      outcome: 'completed',
      summary: `Accept defer ${i}`,
      recordedAt: h.state.nowMs - 5_000 + i,
    });
  }
}

describe('createInboxManageAgent - fourth review regressions', () => {
  it('rejects edited tighten proposals that introduce instruction conflicts', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.instructions = 'Ask the reviewer';
    const policy = makePolicy({
      id: 'p-conflict',
      eventKinds: ['turn_completed'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['defer', 'dismiss_event'],
    });
    h.state.settings.policies = [structuredClone(policy)];
    h.state.revision++;
    appendRejectDismiss(h, ['r1', 'r2', 'r3', 'r4'], ['p-conflict']);
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    const proposal = mined.created.find(
      (p) => p.kind === 'tighten_policy' && p.targetPolicyId === 'p-conflict',
    );
    expect(proposal?.draftPolicy).toBeTruthy();
    const editedPolicy = {
      ...proposal!.draftPolicy!,
      instructions: 'Leave a note',
    };
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'apply_proposal',
          summary: 'Introduce conflicting instructions',
          payload: { proposalId: proposal!.id, editedPolicy },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(() =>
      h.proposalService.decide(proposal!.id, {
        choice: 'accept',
        settingsRevision: h.state.revision,
        expectedReplayId: proposal!.replaySummary.id,
        editedPolicy,
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    expect(h.state.settings.policies[0]?.instructions).toBe('');
  });

  it('mines archive_session for completed PR private sessions and allows rename', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.policies = [];
    h.state.settings.session = {
      ...h.state.settings.session,
      archive: 'on_completion',
    };
    h.state.revision++;
    for (let i = 1; i <= 4; i++) {
      h.episodeStore.append({
        id: `archive-${i}`,
        source: 'live',
        workspaceId: 'ws-a',
        correlationKey: `corr-archive-${i}`,
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        sessionOwnership: 'agent_private',
        hadActiveWatch: false,
        proposedAction: 'archive_session',
        humanAction: 'accept',
        outcome: 'completed',
        summary: `Archive PR session ${i}`,
        recordedAt: h.state.nowMs - 5_000 + i,
      });
    }
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    const archiveProposal = mined.created.find(
      (p) => p.kind === 'create_policy',
    );
    expect(archiveProposal?.draftPolicy?.allowedActions).toContain(
      'archive_session',
    );

    const h2 = createApplyHarness();
    const existing = makePolicy({
      id: 'p-archive-pr',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['archive_session'],
    });
    h2.state.settings.policies = [structuredClone(existing)];
    h2.state.settings.session = {
      ...h2.state.settings.session,
      archive: 'on_completion',
    };
    h2.state.revision++;
    const rename = await h2.propose(
      {
        kind: 'proposal',
        operation: 'upsert_policy',
        summary: 'Rename archive rule',
        payload: { policy: { ...existing, name: 'Renamed archive rule' } },
      },
      'ws-a',
    );
    expect(h2.apply(rename).applied).toBe(true);
    expect(h2.state.settings.policies[0]?.name).toBe('Renamed archive rule');
  });

  it('rejects pending create_session proposals when sessions forbid creating', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.policies = [];
    h.state.settings.session = {
      ...h.state.settings.session,
      allowCreate: true,
      useWorktree: false,
      strategy: 'prefer_existing',
    };
    h.state.revision++;
    for (let i = 1; i <= 4; i++) {
      h.episodeStore.append({
        id: `create-${i}`,
        source: 'live',
        workspaceId: 'ws-a',
        correlationKey: `corr-create-${i}`,
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        sessionOwnership: 'none',
        hadActiveWatch: false,
        proposedAction: 'create_session',
        humanAction: 'accept',
        outcome: 'completed',
        summary: `Create session ${i}`,
        recordedAt: h.state.nowMs - 5_000 + i,
      });
    }
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    const proposal = mined.created.find((p) => p.kind === 'create_policy');
    expect(proposal?.draftPolicy?.allowedActions).toEqual(['create_session']);
    h.state.settings.session = {
      ...h.state.settings.session,
      strategy: 'existing_only',
    };
    h.state.revision++;
    expect(() =>
      h.proposalService.decide(proposal!.id, {
        choice: 'accept',
        settingsRevision: h.state.revision,
        expectedReplayId: proposal!.replaySummary.id,
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    expect(h.proposalService.get(proposal!.id).status).toBe('pending');
    expect(h.state.settings.policies).toEqual([]);
  });

  it('rejects mixed-event or human-only policies without a usable action scope', async () => {
    const h = createApplyHarness();
    const b = makePolicy({
      id: 'p-b',
      eventKinds: ['turn_completed', 'pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['defer', 'dismiss_event'],
    });
    h.state.settings.policies = [structuredClone(b)];
    h.state.revision++;
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Break CI actions with dismiss-only rule',
          payload: {
            policy: makePolicy({
              id: 'p-a',
              eventKinds: ['turn_completed', 'pr_attention'],
              prSignals: ['failingCi'],
              instructions: '',
              mode: 'assist',
              allowedActions: ['dismiss_event'],
            }),
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
    const usable = await h.propose(
      {
        kind: 'proposal',
        operation: 'upsert_policy',
        summary: 'Keep defer on mixed events',
        payload: {
          policy: makePolicy({
            id: 'p-a',
            eventKinds: ['turn_completed', 'pr_attention'],
            prSignals: ['failingCi'],
            instructions: '',
            mode: 'assist',
            allowedActions: ['defer'],
          }),
        },
      },
      'ws-a',
    );
    expect(usable.operation).toBe('upsert_policy');

    for (const eventKind of [
      'question_asked',
      'permission_requested',
      'daemon_issue',
      'pr_ready_to_merge',
    ] as const) {
      const hx = createApplyHarness();
      hx.state.settings.policies = [];
      hx.state.revision++;
      await expect(
        hx.propose(
          {
            kind: 'proposal',
            operation: 'upsert_policy',
            summary: 'Human-only defer rule',
            payload: {
              policy: makePolicy({
                id: 'p-human',
                eventKinds: [eventKind],
                instructions: '',
                mode: 'assist',
                allowedActions: ['defer'],
              }),
            },
          },
          'ws-a',
        ),
      ).rejects.toMatchObject({ status: 403 });
    }
  });

  it('allows disabling and rolling back policies whose extra actions cannot apply', async () => {
    const h = createApplyHarness();
    h.state.settings.policies = [];
    h.state.revision++;
    const b = makePolicy({
      id: 'p-b',
      eventKinds: ['turn_completed', 'pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['defer', 'dismiss_event'],
    });
    const a = makePolicy({
      id: 'p-a',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['defer'],
    });
    expect(
      h.apply(
        await h.propose(
          {
            kind: 'proposal',
            operation: 'upsert_policy',
            summary: 'Add B',
            payload: { policy: b },
          },
          'ws-a',
        ),
      ).applied,
    ).toBe(true);
    expect(
      h.apply(
        await h.propose(
          {
            kind: 'proposal',
            operation: 'upsert_policy',
            summary: 'Add A',
            payload: { policy: a },
          },
          'ws-a',
        ),
      ).applied,
    ).toBe(true);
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
    expect(h.state.settings.policies.find((p) => p.id === 'p-a')?.enabled).toBe(
      false,
    );

    const hControl = createApplyHarness();
    hControl.state.settings.policies = [];
    hControl.state.revision++;
    const wider = makePolicy({
      id: 'p-b',
      eventKinds: ['turn_completed', 'pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['defer', 'escalate_human'],
    });
    expect(
      hControl.apply(
        await hControl.propose(
          {
            kind: 'proposal',
            operation: 'upsert_policy',
            summary: 'Add wider B',
            payload: { policy: wider },
          },
          'ws-a',
        ),
      ).applied,
    ).toBe(true);
    expect(
      hControl.apply(
        await hControl.propose(
          {
            kind: 'proposal',
            operation: 'upsert_policy',
            summary: 'Add A',
            payload: { policy: { ...a } },
          },
          'ws-a',
        ),
      ).applied,
    ).toBe(true);
    await expect(
      hControl.propose(
        {
          kind: 'proposal',
          operation: 'disable_policy',
          summary: 'Disable A',
          payload: { policyId: 'p-a' },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });

    const setupRollback = async () => {
      const hr = createApplyHarness();
      hr.episodeStore.clear('ws-a');
      hr.state.settings.policies = [];
      hr.state.revision++;
      appendAcceptDefer(hr);
      const mined = await hr.proposalService.mine({ workspaceIds: ['ws-a'] });
      const proposal = mined.created.find((p) => p.kind === 'create_policy');
      expect(proposal?.draftPolicy?.allowedActions).toEqual(['defer']);
      hr.proposalService.decide(proposal!.id, {
        choice: 'accept',
        settingsRevision: hr.state.revision,
        expectedReplayId: proposal!.replaySummary.id,
      });
      hr.state.settings.policies.push(structuredClone(b));
      hr.state.revision++;
      return { hr, proposal: proposal! };
    };
    const managed = await setupRollback();
    const rollback = await managed.hr.propose(
      {
        kind: 'proposal',
        operation: 'rollback_policy',
        summary: 'Roll back A',
        payload: { proposalId: managed.proposal.id },
      },
      'ws-a',
    );
    expect(managed.hr.apply(rollback).applied).toBe(true);
    expect(managed.hr.state.settings.policies.some((p) => p.id === 'p-a')).toBe(
      false,
    );

    const direct = await setupRollback();
    const rolled = direct.hr.proposalService.rollback(direct.proposal.id, {
      settingsRevision: direct.hr.state.revision,
    });
    expect(rolled.proposal.status).toBe('rolled_back');
    expect(direct.hr.state.settings.policies.some((p) => p.id === 'p-a')).toBe(
      false,
    );
  });

  it('allows disabling legacy merged-only filters while rejecting active edits', async () => {
    const legacy = makePolicy({
      id: 'p-legacy-merged',
      eventKinds: ['pr_attention'],
      prSignals: ['merged'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['defer'],
    });
    const h = createApplyHarness();
    h.state.settings.policies = [structuredClone(legacy)];
    h.state.revision++;
    const disable = await h.propose(
      {
        kind: 'proposal',
        operation: 'upsert_policy',
        summary: 'Disable legacy merged rule',
        payload: { policy: { ...legacy, enabled: false } },
      },
      'ws-a',
    );
    expect(h.apply(disable).applied).toBe(true);
    expect(h.state.settings.policies[0]).toMatchObject({
      enabled: false,
      prSignals: ['merged'],
    });

    const h2 = createApplyHarness();
    h2.state.settings.policies = [structuredClone(legacy)];
    h2.state.revision++;
    const off = await h2.propose(
      {
        kind: 'proposal',
        operation: 'upsert_policy',
        summary: 'Turn off legacy merged rule',
        payload: { policy: { ...legacy, mode: 'off' } },
      },
      'ws-a',
    );
    expect(h2.apply(off).applied).toBe(true);
    expect(h2.state.settings.policies[0]).toMatchObject({
      mode: 'off',
      prSignals: ['merged'],
    });

    const h3 = createApplyHarness();
    h3.state.settings.policies = [structuredClone(legacy)];
    h3.state.revision++;
    await expect(
      h3.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Rename active legacy merged rule',
          payload: { policy: { ...legacy, name: 'Renamed merged rule' } },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('blocks disabling policies that unlock runtime complete_case or resume_session', async () => {
    for (const action of ['complete_case', 'resume_session'] as const) {
      const h = createApplyHarness();
      const restrict = makePolicy({
        id: 'p-restrict',
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        instructions: '',
        mode: 'assist',
        allowedActions: ['defer'],
      });
      const wider = makePolicy({
        id: 'p-wider',
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        instructions: '',
        mode: 'assist',
        allowedActions: ['defer', action],
      });
      h.state.settings.policies = [
        structuredClone(restrict),
        structuredClone(wider),
      ];
      h.state.revision++;
      await expect(
        h.propose(
          {
            kind: 'proposal',
            operation: 'disable_policy',
            summary: 'Disable restricting policy',
            payload: { policyId: 'p-restrict' },
          },
          'ws-a',
        ),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        h.propose(
          {
            kind: 'proposal',
            operation: 'upsert_policy',
            summary: 'Disable restricting policy via edit',
            payload: { policy: { ...restrict, enabled: false } },
          },
          'ws-a',
        ),
      ).rejects.toMatchObject({ status: 403 });
    }
  });
});
