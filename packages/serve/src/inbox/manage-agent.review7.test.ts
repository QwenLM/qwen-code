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

describe('createInboxManageAgent - seventh review regressions', () => {
  it('does not count archive or complete_case as active failing-PR actions', async () => {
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
    const policy = makePolicy({
      id: 'p-active',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['create_session', 'archive_session'],
      allowedPlaybooks: [],
    });
    h.state.settings.policies = [structuredClone(policy)];
    h.state.revision++;
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Tighten to archive only',
          payload: {
            policy: { ...policy, allowedActions: ['archive_session'] },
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
          summary: 'Add archive-only overlap',
          payload: {
            policy: {
              ...policy,
              id: 'p-archive-only',
              allowedActions: ['archive_session'],
            },
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });

    const completePolicy = makePolicy({
      id: 'p-complete-active',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['create_session', 'complete_case'],
      allowedPlaybooks: [],
    });
    const hComplete = createApplyHarness();
    hComplete.episodeStore.clear('ws-a');
    hComplete.state.settings.instructions = '';
    hComplete.state.settings.session = {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      allowCreate: true,
      useWorktree: false,
      strategy: 'new_per_case',
      archive: 'never',
    };
    hComplete.state.settings.policies = [structuredClone(completePolicy)];
    hComplete.state.revision++;
    await expect(
      hComplete.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Tighten to complete_case only',
          payload: {
            policy: { ...completePolicy, allowedActions: ['complete_case'] },
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });

    const hPass = createApplyHarness();
    hPass.episodeStore.clear('ws-a');
    hPass.state.settings.instructions = '';
    hPass.state.settings.session = {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      archive: 'on_completion',
    };
    const passArchive = makePolicy({
      id: 'p-pass-archive',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['archive_session'],
      allowedPlaybooks: [],
    });
    hPass.state.settings.policies = [structuredClone(passArchive)];
    hPass.state.revision++;
    expect(
      hPass.apply(
        await hPass.propose(
          {
            kind: 'proposal',
            operation: 'upsert_policy',
            summary: 'Keep pass-state archive capability',
            payload: { policy: { ...passArchive, name: 'Renamed' } },
          },
          'ws-a',
        ),
      ).applied,
    ).toBe(true);
  });

  it('does not falsely block behind-primary rules when behind clears', async () => {
    const policyA = makePolicy({
      id: 'p-behind',
      eventKinds: ['pr_attention'],
      prSignals: ['behind'],
      instructions: '',
      allowedActions: ['defer'],
      allowedPlaybooks: [],
    });
    const policyB = makePolicy({
      id: 'p-cr',
      eventKinds: ['pr_attention'],
      prSignals: ['changesRequested'],
      instructions: '',
      allowedActions: ['defer', 'create_session'],
      allowedPlaybooks: [],
    });
    const policyC = makePolicy({
      id: 'p-ci-conflict',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi', 'conflict'],
      instructions: '',
      allowedActions: ['defer'],
      allowedPlaybooks: [],
    });
    const setup = (policies: Array<typeof policyA>) => {
      const h = createApplyHarness();
      h.episodeStore.clear('ws-a');
      h.state.settings.instructions = '';
      h.state.settings.session = {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        allowCreate: true,
        useWorktree: false,
        strategy: 'new_per_case',
      };
      h.state.settings.policies = policies;
      h.state.revision++;
      return h;
    };
    const h = setup([policyA, policyB, policyC]);
    expect(
      h.apply(
        await h.propose(
          {
            kind: 'proposal',
            operation: 'disable_policy',
            summary: 'Disable behind rule beside C',
            payload: { policyId: 'p-behind' },
          },
          'ws-a',
        ),
      ).applied,
    ).toBe(true);

    const hNoC = setup([policyA, policyB]);
    await expect(
      hNoC.propose(
        {
          kind: 'proposal',
          operation: 'disable_policy',
          summary: 'Disable behind rule without C',
          payload: { policyId: 'p-behind' },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });

    const hr = createApplyHarness();
    hr.episodeStore.clear('ws-a');
    hr.state.settings.instructions = '';
    hr.state.settings.session = {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      allowCreate: true,
      useWorktree: false,
      strategy: 'new_per_case',
    };
    hr.state.settings.policies = [];
    hr.state.revision++;
    for (let i = 1; i <= 4; i++) {
      appendEpisode(hr, `behind-${i}`, { prSignals: ['behind'] });
    }
    const mined = await hr.proposalService.mine({ workspaceIds: ['ws-a'] });
    const proposal = mined.created.find((p) => p.kind === 'create_policy');
    const accepted = hr.proposalService.decide(proposal!.id, {
      choice: 'accept',
      settingsRevision: hr.state.revision,
      expectedReplayId: proposal!.replaySummary.id!,
    });
    expect(accepted.proposal.status).toBe('accepted');
    hr.state.settings.policies = [
      ...hr.state.settings.policies,
      structuredClone(policyB),
      structuredClone(policyC),
    ];
    hr.state.revision++;
    expect(
      hr.apply(
        await hr.propose(
          {
            kind: 'proposal',
            operation: 'rollback_policy',
            summary: 'Roll back behind rule beside C',
            payload: { proposalId: proposal!.id },
          },
          'ws-a',
        ),
      ).applied,
    ).toBe(true);

    const hs = createApplyHarness();
    hs.episodeStore.clear('ws-a');
    hs.state.settings.instructions = '';
    hs.state.settings.session = {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      allowCreate: true,
      useWorktree: false,
      strategy: 'new_per_case',
    };
    hs.state.settings.policies = [];
    hs.state.revision++;
    for (let i = 1; i <= 4; i++) {
      appendEpisode(hs, `behind-sdk-${i}`, { prSignals: ['behind'] });
    }
    const minedSdk = await hs.proposalService.mine({ workspaceIds: ['ws-a'] });
    const proposalSdk = minedSdk.created.find(
      (p) => p.kind === 'create_policy',
    );
    hs.proposalService.decide(proposalSdk!.id, {
      choice: 'accept',
      settingsRevision: hs.state.revision,
      expectedReplayId: proposalSdk!.replaySummary.id!,
    });
    hs.state.settings.policies = [
      ...hs.state.settings.policies,
      structuredClone(policyB),
      structuredClone(policyC),
    ];
    hs.state.revision++;
    expect(
      hs.proposalService.rollback(proposalSdk!.id, {
        settingsRevision: hs.state.revision,
      }).proposal.status,
    ).toBe('rolled_back');
  });

  it('rejects prefer_existing pure creation rules in default runtime management', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.instructions = '';
    h.state.settings.session = {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      allowCreate: true,
      useWorktree: false,
      strategy: 'prefer_existing',
    };
    h.state.settings.policies = [];
    h.state.revision++;
    for (let i = 1; i <= 4; i++) {
      appendEpisode(h, `none-${i}`, {
        prSignals: ['failingCi'],
        sessionOwnership: 'none',
        proposedAction: 'create_session',
        humanAction: 'accept',
        outcome: 'completed',
      });
    }
    const policy = makePolicy({
      id: 'p-prefer-create',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['create_session'],
      allowedPlaybooks: [],
    });
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Pure creation under prefer_existing',
          payload: { policy },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
    h.state.settings.session = {
      ...h.state.settings.session,
      strategy: 'new_per_case',
    };
    h.state.revision++;
    expect(
      h.apply(
        await h.propose(
          {
            kind: 'proposal',
            operation: 'upsert_policy',
            summary: 'Pure creation under new_per_case',
            payload: { policy },
          },
          'ws-a',
        ),
      ).applied,
    ).toBe(true);
  });

  it('applies default-runtime strategy constraints to rollback previews', async () => {
    const setup = () => {
      const h = createApplyHarness();
      h.episodeStore.clear('ws-a');
      h.state.settings.instructions = '';
      h.state.settings.session = {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        allowCreate: true,
        useWorktree: false,
        strategy: 'new_per_case',
      };
      h.state.settings.policies = [
        makePolicy({
          id: 'p-rollback-create',
          eventKinds: ['pr_attention'],
          prSignals: ['failingCi'],
          instructions: '',
          allowedActions: ['create_session', 'defer'],
          allowedPlaybooks: [],
        }),
      ];
      h.state.revision++;
      for (let i = 1; i <= 2; i++) {
        appendEpisode(h, `rb-${i}`, {
          prSignals: ['failingCi'],
          proposedAction: 'create_session',
          humanAction: 'reject',
          outcome: 'escalated',
          policyIds: ['p-rollback-create'],
        });
      }
      return h;
    };
    const h = setup();
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    const tighten = mined.created.find((p) => p.kind === 'tighten_policy');
    expect(tighten?.draftPolicy?.allowedActions).toEqual(['defer']);
    const accepted = h.proposalService.decide(tighten!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
      expectedReplayId: tighten!.replaySummary.id!,
    });
    expect(accepted.proposal.status).toBe('accepted');
    h.state.settings.session = {
      ...h.state.settings.session,
      strategy: 'prefer_existing',
    };
    h.state.revision++;
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'rollback_policy',
          summary: 'Restore creation rule under prefer_existing',
          payload: { proposalId: tighten!.id },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });

    const hDirect = setup();
    const minedDirect = await hDirect.proposalService.mine({
      workspaceIds: ['ws-a'],
    });
    const tightenDirect = minedDirect.created.find(
      (p) => p.kind === 'tighten_policy',
    );
    hDirect.proposalService.decide(tightenDirect!.id, {
      choice: 'accept',
      settingsRevision: hDirect.state.revision,
      expectedReplayId: tightenDirect!.replaySummary.id!,
    });
    hDirect.state.settings.session = {
      ...hDirect.state.settings.session,
      strategy: 'prefer_existing',
    };
    hDirect.state.revision++;
    expect(
      hDirect.proposalService.rollback(tightenDirect!.id, {
        settingsRevision: hDirect.state.revision,
      }).proposal.status,
    ).toBe('rolled_back');
  });

  it('rejects tighten edits that leave a rule without any usable event kind', async () => {
    const h = createApplyHarness();
    h.episodeStore.clear('ws-a');
    h.state.settings.instructions = '';
    const policy = makePolicy({
      id: 'p-events',
      eventKinds: ['turn_completed', 'turn_errored'],
      prSignals: undefined,
      instructions: '',
      mode: 'assist',
      allowedActions: ['dismiss_event'],
      allowedPlaybooks: [],
    });
    h.state.settings.policies = [structuredClone(policy)];
    h.state.revision++;
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Keep only failing event kind',
          payload: { policy: { ...policy, eventKinds: ['turn_errored'] } },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(h.state.settings.policies[0]?.eventKinds).toEqual([
      'turn_completed',
      'turn_errored',
    ]);
    expect(
      h.apply(
        await h.propose(
          {
            kind: 'proposal',
            operation: 'upsert_policy',
            summary: 'Disable dead rule',
            payload: {
              policy: {
                ...policy,
                eventKinds: ['turn_errored'],
                enabled: false,
              },
            },
          },
          'ws-a',
        ),
      ).applied,
    ).toBe(true);
  });
});
