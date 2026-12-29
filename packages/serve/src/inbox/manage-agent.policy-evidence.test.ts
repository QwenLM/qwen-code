/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { InboxAgentPolicy } from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { InboxEpisodeInput } from './episode-store.js';
import {
  cleanupApplyHarnessDirs,
  createApplyHarness,
  makePolicy,
} from './manage-agent.apply.test-helper.js';
import { replayForCandidate } from './policy-proposal-rules.js';

afterEach(cleanupApplyHarnessDirs);

function setup(...policies: InboxAgentPolicy[]) {
  const h = createApplyHarness();
  const { settings } = h.state;
  settings.instructions = '';
  settings.policies = policies;
  settings.session = {
    ...settings.session,
    strategy: 'new_per_case',
    allowCreate: true,
    useWorktree: false,
    archive: 'on_completion',
  };
  h.state.revision++;
  h.episodeStore.clear('ws-a');
  const feedback = (
    prefix: string,
    overrides: Partial<InboxEpisodeInput> = {},
    count = 4,
  ) => {
    const ids = Array.from({ length: count }, (_, i) => prefix + i);
    for (const id of ids) {
      h.episodeStore.append({
        id,
        correlationKey: id,
        summary: id,
        workspaceId: 'ws-a',
        source: 'live',
        eventKind: 'turn_completed',
        prSignals: [],
        sessionOwnership: 'developer',
        hadActiveWatch: false,
        proposedAction: 'dismiss_event',
        humanAction: 'accept',
        outcome: 'completed',
        recordedAt: h.state.nowMs - 1000,
        ...overrides,
      });
    }
    return ids;
  };
  const mine = async () =>
    (await h.proposalService.mine({ workspaceIds: ['ws-a'] })).created;
  const preview = (proposalId: string) =>
    h.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Accept',
        payload: { proposalId },
      },
      'ws-a',
    );
  const decide = (id: string) => {
    const current = h.state.settings;
    const expectedReplayId = replayForCandidate(
      current,
      h.proposalService.get(id),
      h.episodeStore.list({ workspaceId: 'ws-a' }).items,
      h.state.nowMs,
    ).id;
    return h.proposalService.decide(id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
      expectedReplayId,
    });
  };
  return { ...h, feedback, mine, preview, decide };
}

const ci = makePolicy({
  instructions: '',
  eventKinds: ['pr_attention'],
  prSignals: ['failingCi'],
  allowedActions: ['complete_case', 'archive_session'],
});
const turnPolicy = makePolicy({ instructions: '' });
const correction: Partial<InboxEpisodeInput> = {
  policyIds: [turnPolicy.id],
  humanAction: 'reject',
  outcome: 'escalated',
};

describe('preserve actions during PR refresh without prior samples', () => {
  it.each([ci.id, 'overlap'])(
    'protects completion without an archive target (%s)',
    async (id) => {
      const h = setup(ci);
      await expect(
        h.propose(
          {
            kind: 'proposal',
            operation: 'upsert_policy',
            summary: 'Archive only',
            payload: {
              policy: { ...ci, id, allowedActions: ['archive_session'] },
            },
          },
          'ws-a',
        ),
      ).rejects.toMatchObject({ status: 403 });
    },
  );

  it('protects passive actions while checks are pending or the primary signal disappeared', async () => {
    const policy = makePolicy({
      ...ci,
      allowedActions: [
        'defer',
        'complete_case',
        'create_session',
        'resume_session',
        'dispatch_playbook',
      ],
      allowedPlaybooks: ['maintain_pr'],
    });
    const h = setup(
      policy,
      makePolicy({
        ...ci,
        id: 'behind',
        prSignals: ['behind'],
        allowedActions: ['complete_case'],
      }),
    );
    const edit = (actions: string[]) =>
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Edit PR rule',
          payload: { policy: { ...policy, allowedActions: actions } },
        },
        'ws-a',
      );
    await expect(edit(policy.allowedActions.slice(1))).rejects.toMatchObject({
      status: 403,
    });
    expect(
      h.apply(await edit(['defer', 'complete_case', 'dispatch_playbook']))
        .applied,
    ).toBe(true);
  });
});

describe('live policy evidence', () => {
  it('rejects unrelated replacements on both acceptance paths and releases the target on mining', async () => {
    const h = setup(turnPolicy);
    h.feedback('old', correction);
    const [p] = await h.mine();
    expect(p!.kind).toBe('tighten_policy');
    h.episodeStore.clear('ws-a');
    h.feedback(
      'other',
      { eventKind: 'turn_errored', proposedAction: 'defer' },
      1,
    );
    await expect(h.preview(p!.id)).rejects.toMatchObject({ status: 403 });
    expect(() => h.decide(p!.id)).toThrowError(
      expect.objectContaining({ status: 403 }),
    );
    await h.mine();
    expect(h.proposalService.get(p!.id).status).toBe('superseded');
    expect(h.state.settings.policies[0]!.allowedActions).toContain(
      'dismiss_event',
    );
  });

  it.each(['empty', 'defer', 'reject'])(
    'drops an obsolete creation before planning with %s feedback',
    async (replacement) => {
      const h = setup();
      h.feedback('old');
      const [p] = await h.mine();
      h.episodeStore.clear('ws-a');
      if (replacement === 'defer')
        h.feedback('fresh', { proposedAction: 'defer' });
      if (replacement === 'reject')
        h.feedback('fresh', { humanAction: 'reject', outcome: 'escalated' });
      if (replacement !== 'empty')
        await expect(h.preview(p!.id)).rejects.toMatchObject({ status: 403 });
      const fresh = await h.mine();
      expect(h.proposalService.get(p!.id).status).toBe('superseded');
      if (replacement === 'defer')
        expect(fresh[0]?.draftPolicy?.allowedActions).toEqual(['defer']);
    },
  );

  it('does not let one vote from another group suppress the supported replacement', async () => {
    const h = setup();
    h.feedback('old');
    const [p] = await h.mine();
    h.episodeStore.clear('ws-a');
    h.feedback('minority', { sessionOwnership: 'agent_private' }, 1);
    h.feedback('fresh', { proposedAction: 'defer' });
    const next = await h.mine();
    expect(h.proposalService.get(p!.id).status).toBe('superseded');
    expect(next[0]?.draftPolicy?.allowedActions).toEqual(['defer']);
  });

  it('consumes the replacement corrections on acceptance but allows independent corrections after rollback', async () => {
    const h = setup(turnPolicy);
    h.feedback('old', correction);
    const [p] = await h.mine();
    h.episodeStore.clear('ws-a');
    const ids = h.feedback('replacement', correction);
    expect(await h.mine()).toEqual([]);
    const before = h.state.revision;
    const stale = await h.preview(p!.id);
    h.episodeStore.clear('ws-a');
    h.feedback('changed', { proposedAction: 'defer' });
    expect(() => h.apply(stale)).toThrowError(
      expect.objectContaining({ status: 409 }),
    );
    expect(h.state.revision).toBe(before);
    h.episodeStore.clear('ws-a');
    h.feedback('replacement', correction);
    h.apply(await h.preview(p!.id));
    expect(h.proposalService.get(p!.id).evidenceEpisodeIds).toEqual(ids);
    h.proposalService.rollback(p!.id, { settingsRevision: h.state.revision });
    expect(await h.mine()).toEqual([]);
    const more = h.feedback('later', correction);
    expect((await h.mine())[0]?.evidenceEpisodeIds).toEqual(more);
  });

  it.each(['preview', 'direct'])(
    'allows a rotated vote for a mixed action and mode update via %s',
    async (entry) => {
      const h = setup(
        makePolicy({
          mode: 'observe',
          instructions: '',
          allowedActions: ['defer'],
        }),
      );
      h.feedback('old');
      const [p] = await h.mine();
      expect(p!.draftPolicy).toMatchObject({
        mode: 'assist',
        allowedActions: ['defer', 'dismiss_event'],
      });
      h.episodeStore.clear('ws-a');
      const ids = h.feedback('fresh');
      expect(await h.mine()).toEqual([]);
      if (entry === 'preview') h.apply(await h.preview(p!.id));
      else h.decide(p!.id);
      expect(h.proposalService.get(p!.id)).toMatchObject({
        status: 'accepted',
        evidenceEpisodeIds: ids,
      });
    },
  );

  it('recognizes corrections on the removed signal and excludes those for another policy', async () => {
    const policy = makePolicy({
      ...ci,
      prSignals: ['conflict', 'failingCi'],
      allowedActions: ['defer'],
    });
    const h = setup(policy);
    const rejected: Partial<InboxEpisodeInput> = {
      ...correction,
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      proposedAction: 'defer',
      policyIds: [policy.id],
    };
    h.feedback('old', rejected);
    const [p] = await h.mine();
    expect(p!.draftPolicy?.prSignals).toEqual(['conflict']);
    h.episodeStore.clear('ws-a');
    h.feedback('other', { ...rejected, policyIds: ['other'] });
    await expect(h.preview(p!.id)).rejects.toMatchObject({ status: 403 });
    const ids = h.feedback('replacement', rejected, 3);
    const accepted = h.decide(p!.id);
    expect(accepted.proposal).toMatchObject({
      status: 'accepted',
      supportCount: 3,
      evidenceEpisodeIds: ids,
    });
  });

  it('retains the original vote requirement for a pure mode upgrade', async () => {
    const h = setup(
      makePolicy({
        mode: 'observe',
        instructions: '',
        allowedActions: ['defer'],
      }),
    );
    h.feedback('old', { proposedAction: 'defer' });
    const [p] = await h.mine();
    h.episodeStore.clear('ws-a');
    h.feedback('fresh', { proposedAction: 'defer' });
    await expect(h.preview(p!.id)).rejects.toMatchObject({ status: 403 });
    expect(() => h.decide(p!.id)).toThrowError(
      expect.objectContaining({ status: 403 }),
    );
  });
});
