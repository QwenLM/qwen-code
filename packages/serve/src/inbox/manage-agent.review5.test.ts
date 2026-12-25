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
import { replayInboxPolicies } from './policy-replay.js';

afterEach(cleanupApplyHarnessDirs);

const DAY_MS = 24 * 60 * 60 * 1000;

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
    humanAction: 'reject',
    outcome: 'escalated',
    summary: id,
    recordedAt: h.state.nowMs - 2_000,
    ...overrides,
  });
}

describe('createInboxManageAgent - fifth review regressions', () => {
  it('rejects direct edits that no live sample can execute', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.instructions = '';
    h.state.settings.session = {
      ...h.state.settings.session,
      archive: 'on_completion',
    };
    const policy = makePolicy({
      id: 'p-arch',
      eventKinds: ['turn_completed'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['defer', 'archive_session'],
    });
    h.state.settings.policies = [structuredClone(policy)];
    h.state.revision++;
    for (let i = 1; i <= 4; i++) {
      appendEpisode(h, `dev-${i}`, { policyIds: ['p-arch'] });
    }
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    const proposal = mined.created.find(
      (p) => p.kind === 'tighten_policy' && p.targetPolicyId === 'p-arch',
    );
    expect(proposal?.draftPolicy?.allowedActions).toEqual([
      'archive_session',
      'defer',
    ]);
    const archiveOnly = {
      ...proposal!.draftPolicy!,
      allowedActions: ['archive_session'],
    };
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'apply_proposal',
          summary: 'Keep only archive',
          payload: {
            proposalId: proposal!.id,
            editedPolicy: { allowedActions: ['archive_session'] },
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
          summary: 'Direct edit to archive only',
          payload: { policy: archiveOnly },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });

    const h2 = createApplyHarness();
    h2.episodeStore.clear('ws-a');
    h2.state.settings.instructions = '';
    h2.state.settings.session = {
      ...h2.state.settings.session,
      archive: 'on_completion',
    };
    h2.state.settings.policies = [structuredClone(policy)];
    h2.state.revision++;
    for (let i = 1; i <= 4; i++) {
      appendEpisode(h2, `priv-${i}`, {
        sessionOwnership: 'agent_private',
        outcome: 'completed',
        proposedAction: 'defer',
        humanAction: 'reject',
        policyIds: ['p-arch'],
      });
    }
    const privateMined = await h2.proposalService.mine({
      workspaceIds: ['ws-a'],
    });
    const privateProposal = privateMined.created.find(
      (p) => p.kind === 'tighten_policy' && p.targetPolicyId === 'p-arch',
    );
    expect(privateProposal?.draftPolicy).toBeTruthy();
    const editPreview = await h2.propose(
      {
        kind: 'proposal',
        operation: 'upsert_policy',
        summary: 'Archive only for private sessions',
        payload: {
          policy: {
            ...policy,
            allowedActions: ['archive_session'],
            mode: privateProposal!.draftPolicy!.mode,
          },
        },
      },
      'ws-a',
    );
    expect(h2.apply(editPreview).applied).toBe(true);

    const h3 = createApplyHarness();
    h3.episodeStore.clear('ws-a');
    h3.state.settings.instructions = '';
    h3.state.settings.session = {
      ...h3.state.settings.session,
      archive: 'on_completion',
    };
    h3.state.settings.policies = [structuredClone(policy)];
    h3.state.revision++;
    for (let i = 1; i <= 4; i++) {
      appendEpisode(h3, `priv-preview-${i}`, {
        sessionOwnership: 'agent_private',
        outcome: 'completed',
        proposedAction: 'defer',
        humanAction: 'reject',
        policyIds: ['p-arch'],
      });
    }
    const freshMined = await h3.proposalService.mine({
      workspaceIds: ['ws-a'],
    });
    const freshProposal = freshMined.created.find(
      (p) => p.kind === 'tighten_policy' && p.targetPolicyId === 'p-arch',
    );
    expect(freshProposal?.draftPolicy).toBeTruthy();
    const proposalPreview = await h3.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Preview archive-only tighten',
        payload: { proposalId: freshProposal!.id },
      },
      'ws-a',
    );
    expect(h3.apply(proposalPreview).applied).toBe(true);
  });

  it('rejects unedited proposals that no longer apply to any live sample', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.instructions = '';
    h.state.settings.policies = [];
    h.state.settings.session = {
      ...h.state.settings.session,
      allowCreate: true,
      useWorktree: false,
      strategy: 'new_per_case',
    };
    h.state.revision++;
    for (let i = 1; i <= 4; i++) {
      appendEpisode(h, `create-${i}`, {
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        sessionOwnership: 'developer',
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
    const episodes = h.episodeStore.list({ workspaceId: 'ws-a', limit: 100 });
    const candidateSettings = {
      ...h.state.settings,
      policies: [...h.state.settings.policies, proposal!.draftPolicy!],
    };
    const freshReplay = replayInboxPolicies({
      baselineSettings: h.state.settings,
      candidateSettings,
      episodes: episodes.items,
      authorizedWorkspaceIds: ['ws-a'],
      workspaceIds: ['ws-a'],
      now: h.state.nowMs,
    });
    expect(() =>
      h.proposalService.decide(proposal!.id, {
        choice: 'accept',
        settingsRevision: h.state.revision,
        expectedReplayId: freshReplay.id,
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    expect(() =>
      h.proposalService.decide(proposal!.id, {
        choice: 'accept',
        settingsRevision: h.state.revision,
        expectedReplayId: freshReplay.id,
        editedPolicy: structuredClone(proposal!.draftPolicy!),
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'apply_proposal',
          summary: 'Apply stale create policy',
          payload: { proposalId: proposal!.id },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('invalidates previews on replay mismatch before sample checks', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.instructions = '';
    h.state.settings.session = {
      ...h.state.settings.session,
      archive: 'on_completion',
    };
    const policy = makePolicy({
      id: 'p-arch-discard',
      eventKinds: ['turn_completed'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['dismiss_event', 'archive_session'],
    });
    h.state.settings.policies = [structuredClone(policy)];
    h.state.revision++;
    for (let i = 1; i <= 4; i++) {
      appendEpisode(h, `priv-reject-${i}`, {
        sessionOwnership: 'agent_private',
        outcome: 'completed',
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
    expect(proposal?.draftPolicy?.allowedActions).toEqual(['archive_session']);
    const applyPreview = await h.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Confirm archive tighten',
        payload: { proposalId: proposal!.id },
      },
      'ws-a',
    );
    const editPreview = await h.propose(
      {
        kind: 'proposal',
        operation: 'upsert_policy',
        summary: 'Direct archive tighten',
        payload: { policy: proposal!.draftPolicy! },
      },
      'ws-a',
    );
    const retentionDays = h.state.settings.learning!.retentionDays;
    appendEpisode(h, 'dev-expiring', {
      sessionOwnership: 'developer',
      outcome: 'completed',
      proposedAction: 'archive_session',
      humanAction: 'accept',
      recordedAt: h.state.nowMs - retentionDays * DAY_MS + 1_000,
    });
    expect(() => h.apply(applyPreview)).toThrowError(
      expect.objectContaining({ status: 409 }),
    );
    expect(() => h.apply(editPreview)).toThrowError(
      expect.objectContaining({ status: 409 }),
    );
    h.state.nowMs += 2_000;
    expect(() => h.apply(applyPreview)).toThrowError(
      expect.objectContaining({ status: 409 }),
    );
    expect(() => h.apply(editPreview)).toThrowError(
      expect.objectContaining({ status: 409 }),
    );
    expect(h.state.settings.policies[0]).toEqual(policy);
  });

  it('rejects overlapping rules that remove the last action for a behind scope', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.instructions = '';
    h.state.settings.policies = [];
    h.state.settings.session = {
      ...h.state.settings.session,
      allowCreate: true,
      useWorktree: false,
      strategy: 'new_per_case',
    };
    h.state.revision++;
    const b = makePolicy({
      id: 'p-b',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['defer', 'create_session'],
    });
    expect(
      h.apply(
        await h.propose(
          {
            kind: 'proposal',
            operation: 'upsert_policy',
            summary: 'Add scoped defer/create rule',
            payload: { policy: b },
          },
          'ws-a',
        ),
      ).applied,
    ).toBe(true);
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Add create-only overlapping rule',
          payload: {
            policy: makePolicy({
              id: 'p-a',
              eventKinds: ['pr_attention'],
              prSignals: ['failingCi'],
              instructions: '',
              mode: 'assist',
              allowedActions: ['create_session'],
            }),
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('counts retained complete_case for tightening and allows clearing its conflict', async () => {
    const base = makePolicy({
      id: 'p-complete',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['complete_case'],
    });
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.instructions = 'Ask';
    h.state.settings.policies = [structuredClone(base)];
    h.state.revision++;
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Introduce conflict on complete_case rule',
          payload: { policy: { ...base, instructions: 'Conflict' } },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });

    const h2 = createApplyHarness();
    h2.episodeStore.clear('ws-a');
    h2.state.settings.instructions = 'Ask';
    h2.state.settings.policies = [{ ...base, instructions: 'Conflict' }];
    h2.state.revision++;
    expect(
      h2.apply(
        await h2.propose(
          {
            kind: 'proposal',
            operation: 'upsert_policy',
            summary: 'Clear conflicting instruction',
            payload: { policy: { ...base, instructions: '' } },
          },
          'ws-a',
        ),
      ).applied,
    ).toBe(true);
    expect(h2.state.settings.policies[0]?.instructions).toBe('');

    const h3 = createApplyHarness();
    h3.episodeStore.clear('ws-a');
    h3.state.settings.instructions = '';
    h3.state.settings.policies = [
      { ...base, allowedActions: ['defer', 'complete_case'] },
    ];
    h3.state.revision++;
    await expect(
      h3.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Tighten to retained complete_case on an active PR',
          payload: { policy: { ...base } },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });

    const hPass = createApplyHarness();
    hPass.episodeStore.clear('ws-a');
    hPass.state.settings.instructions = '';
    const turnBase = makePolicy({
      id: 'p-complete-turn',
      eventKinds: ['turn_completed'],
      prSignals: undefined,
      instructions: '',
      mode: 'assist',
      allowedActions: ['complete_case'],
      allowedPlaybooks: [],
    });
    hPass.state.settings.policies = [
      { ...turnBase, allowedActions: ['defer', 'complete_case'] },
    ];
    hPass.state.revision++;
    expect(
      hPass.apply(
        await hPass.propose(
          {
            kind: 'proposal',
            operation: 'upsert_policy',
            summary: 'Tighten to retained complete_case in pass state',
            payload: { policy: turnBase },
          },
          'ws-a',
        ),
      ).applied,
    ).toBe(true);
    expect(hPass.state.settings.policies[0]?.allowedActions).toEqual([
      'complete_case',
    ]);

    const h4 = createApplyHarness();
    h4.episodeStore.clear('ws-a');
    h4.state.settings.instructions = '';
    h4.state.settings.policies = [];
    h4.state.revision++;
    await expect(
      h4.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Grant new complete_case rule',
          payload: { policy: { ...base, id: 'p-new-complete' } },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('applies specialized PR playbooks only to single-signal scopes', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.instructions = '';
    h.state.settings.policies = [];
    h.state.revision++;
    const a = makePolicy({
      id: 'p-a',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['defer'],
    });
    const b = makePolicy({
      id: 'p-b',
      eventKinds: ['pr_attention'],
      prSignals: ['conflict'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['defer', 'dispatch_playbook'],
      allowedPlaybooks: ['resolve_pr_conflict'],
    });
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
    h.state.settings.policies.push(structuredClone(b));
    h.state.revision++;
    expect(
      h.apply(
        await h.propose(
          {
            kind: 'proposal',
            operation: 'disable_policy',
            summary: 'Disable A',
            payload: { policyId: 'p-a' },
          },
          'ws-a',
        ),
      ).applied,
    ).toBe(true);

    const hControl = createApplyHarness();
    hControl.episodeStore.clear('ws-a');
    hControl.state.settings.instructions = '';
    hControl.state.settings.policies = [];
    hControl.state.revision++;
    hControl.state.settings.policies = [
      structuredClone(a),
      {
        ...b,
        id: 'p-broad',
        allowedPlaybooks: ['maintain_pr'],
      },
    ];
    hControl.state.revision++;
    await expect(
      hControl.propose(
        {
          kind: 'proposal',
          operation: 'disable_policy',
          summary: 'Disable A beside maintain_pr',
          payload: { policyId: 'p-a' },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });

    const pDispatch = makePolicy({
      id: 'p-dispatch',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi', 'conflict'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['dispatch_playbook'],
      allowedPlaybooks: ['maintain_pr', 'investigate_pr_ci'],
    });
    const hTighten = createApplyHarness();
    hTighten.episodeStore.clear('ws-a');
    hTighten.state.settings.instructions = '';
    hTighten.state.settings.policies = [structuredClone(pDispatch)];
    hTighten.state.revision++;
    await expect(
      hTighten.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Keep only specialized playbook on dual-signal rule',
          payload: {
            policy: {
              ...pDispatch,
              allowedPlaybooks: ['investigate_pr_ci'],
            },
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});
