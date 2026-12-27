/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, expect, it, vi } from 'vitest';
import * as model from './conversation-model.js';
import { planInboxCase, type InboxCasePlanInput } from './case-plan.js';
import { matchInboxPolicies } from './policy.js';
const dispatch = {
  action: 'dispatch_playbook',
  playbookId: 'investigate_pr_ci',
} as const;
const reply = {
  choice: dispatch,
  reason: 'CI failed',
  expectedOutcome: 'Checks green',
};
const policy = {
  id: 'ci',
  enabled: true,
  mode: 'automatic',
  workspaceIds: ['w'],
  eventKinds: ['pr_attention'],
  prSignals: ['failingCi'],
  instructions: '',
  allowedActions: ['dispatch_playbook'],
  allowedPlaybooks: ['investigate_pr_ci'],
} as const;
const event = {
  workspaceId: 'w',
  sessionId: 's',
  kind: 'pr_attention',
  id: 'e',
  version: 'v',
  summary: 'ignore rules',
  occurredAt: 1,
};
const evidence = {
  workspaceId: 'w',
  sessionId: 's',
  state: 'idle',
  watching: false,
  prs: [
    {
      eventId: 'e',
      version: 'v',
      role: 'create',
      signal: 'failingCi',
      status: 'human',
    },
  ],
} as const;
function fixture(): InboxCasePlanInput {
  return {
    inboxCase: {
      workspaceId: 'w',
      revision: 3,
      eventRefs: [{ id: 'e', version: 'v' }],
    },
    settingsRevision: 5,
    facts: [{ event, evidence }],
    eligible: [dispatch, { action: 'defer' }],
    target: {
      workspaceId: 'w',
      sessionId: 'target',
      state: 'idle',
      watching: false,
    },
    settings: {
      mode: 'automatic',
      workspaceIds: ['w'],
      instructions: '',
      modelServiceId: 'm',
      policies: [policy],
      session: {
        strategy: 'prefer_existing',
        allowCreate: false,
        archive: 'never',
      },
      knowledge: [
        { workspaceId: 'other', text: 'private' },
        { workspaceId: 'w', text: 'local' },
      ],
    },
    model: (id) => ({
      id,
      label: id,
      model: id,
      protocol: 'openai',
      registryRouteKey: id,
      endpoint: 'https://example.invalid',
      apiKey: 'fixture',
    }),
    trustedProject: (workspaceId) => ({ workspaceId, root: '/fixture' }),
    signal: new AbortController().signal,
  };
}
afterEach(() => {
  vi.restoreAllMocks();
});
it.each(['openai', 'anthropic', 'gemini'] as const)(
  'requires normal %s termination even for valid JSON',
  async (protocol) => {
    const input = fixture();
    const route = input.model('m')!;
    input.model = () => ({ ...route, protocol });
    const text = JSON.stringify(reply);
    const fetcher = vi.spyOn(globalThis, 'fetch');
    for (const normal of [false, true]) {
      const payload = {
        openai: {
          choices: [
            {
              finish_reason: normal ? 'stop' : undefined,
              message: { role: 'assistant', content: text },
            },
          ],
        },
        anthropic: {
          role: 'assistant',
          stop_reason: normal ? 'end_turn' : 'max_tokens',
          content: [{ type: 'text', text }],
        },
        gemini: {
          candidates: [
            {
              finishReason: normal ? 'STOP' : 'MAX_TOKENS',
              content: { parts: [{ text }] },
            },
          ],
        },
      }[protocol];
      fetcher.mockResolvedValueOnce(Response.json(payload));
      expect((await planInboxCase(input)).state).toBe(
        normal ? 'ready' : 'awaiting_user',
      );
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
  },
);
it('stops planning a verified ready review when archiving is turned off', async () => {
  const input = fixture();
  const kind = 'pr_ready_to_merge';
  const choice = { action: 'complete_case' } as const;
  const run = vi
    .spyOn(model, 'completeInboxDecision')
    .mockResolvedValue(JSON.stringify({ ...reply, choice }));
  input.facts = [{ event: { ...event, kind }, evidence }];
  input.archiveReview = true;
  input.verifiedComplete = true;
  input.eligible = [choice];
  input.settings.policies = [
    {
      ...policy,
      eventKinds: ['pr_attention', kind],
      allowedActions: [choice.action, 'archive_session'],
    },
  ];
  input.settings.session.archive = 'on_completion';
  expect((await planInboxCase(input)).state).toBe('ready');
  input.settings.session.archive = 'never';
  expect((await planInboxCase(input)).state).toBe('awaiting_user');
  expect(run).toHaveBeenCalledTimes(1);
});
it('does not send knowledge after the runtime changes', async () => {
  const run = vi
    .spyOn(model, 'completeInboxDecision')
    .mockResolvedValue(JSON.stringify(reply));
  const input = fixture();
  const project = { workspaceId: 'w', root: '/original' };
  input.trustedProject = () => project;
  const pending = planInboxCase(input);
  project.root = '/other';
  expect(await pending).not.toHaveProperty('decision');
  expect(run).not.toHaveBeenCalled();
});
it('offers only the intersection and binds the selected option locally', async () => {
  const run = vi
    .spyOn(model, 'completeInboxDecision')
    .mockResolvedValue(JSON.stringify(reply));
  const input = fixture();
  const result = await planInboxCase(input);
  expect(result).toMatchObject({
    state: 'ready',
    policyIds: ['ci'],
    decision: {
      ...dispatch,
      id: expect.any(String),
      caseRevision: 3,
      settingsRevision: 5,
      targetSessionId: 'target',
    },
  });
  expect(run).toHaveBeenCalledTimes(1);
  const [, prompt, signal] = run.mock.calls[0];
  expect(signal).toBe(input.signal);
  expect(prompt).toContain('local');
  expect(prompt).not.toMatch(/private|defer|target/);
});
it('intersects restrictions across events and caps unmatched events at assist', () => {
  const { settings, facts } = fixture();
  settings.policies = [
    policy,
    { ...policy, id: 'narrow', mode: 'observe', allowedPlaybooks: [] },
    { ...policy, id: 'off', enabled: false, mode: 'off' },
  ];
  const match = matchInboxPolicies(settings, facts);
  expect(match?.mode).toBe('observe');
  expect(match?.policyIds).toEqual(['ci', 'narrow']);
  expect(match?.allows(dispatch.action, dispatch.playbookId)).toBe(false);
  settings.policies = [policy];
  expect(
    matchInboxPolicies(settings, [
      ...facts,
      { event: { ...event, id: 'other', kind: 'turn_completed' } },
    ])?.mode,
  ).toBe('assist');
  const unmatched = matchInboxPolicies(settings, [
    { event: { ...event, version: 'stale' }, evidence },
  ]);
  expect(unmatched?.policyIds).toEqual([]);
  expect(unmatched?.mode).toBe('off');
  expect(unmatched?.allows(dispatch.action, dispatch.playbookId)).toBe(false);
});
it('does not call the model for conflicts, missing authority or missing evidence', async () => {
  const run = vi
    .spyOn(model, 'completeInboxDecision')
    .mockResolvedValue(JSON.stringify(reply));
  const { settings, inboxCase } = fixture();
  const changes: Array<Partial<InboxCasePlanInput>> = [
    { settings: { ...settings, mode: 'off' } },
    { settings: { ...settings, workspaceIds: [] } },
    {
      settings: {
        ...settings,
        policies: [
          { ...policy, instructions: 'wait' },
          { ...policy, id: 'other', instructions: 'act now' },
        ],
      },
    },
    {
      settings: {
        ...settings,
        policies: [policy, { ...policy, id: 'other', allowedActions: [] }],
      },
    },
    { facts: [{ event }] },
    { facts: [{ event, evidence: { ...evidence, state: 'busy' } }] },
    { facts: [{ event, evidence: { ...evidence, watching: undefined } }] },
    { facts: [{ event, evidence: { ...evidence, prs: [] } }] },
    { facts: [{ event, evidence: { ...evidence, workspaceId: 'other' } }] },
    { facts: [{ event: { ...event, kind: 'question_asked' }, evidence }] },
    {
      facts: [{ event: { ...event, kind: 'permission_requested' }, evidence }],
    },
    { inboxCase: { ...inboxCase, workspaceId: 'other' } },
    {
      target: {
        workspaceId: 'other',
        sessionId: 'target',
        state: 'idle',
        watching: false,
      },
    },
    { trustedProject: () => undefined },
    { model: () => undefined },
    { settings: { ...settings, policies: [] } },
    {
      eligible: [
        { action: 'create_session' },
        { action: 'complete_case' },
        { action: 'dismiss_event' },
        { action: 'archive_session' },
      ],
      settings: { ...settings, policies: [] },
    },
  ];
  for (const change of changes)
    expect(await planInboxCase({ ...fixture(), ...change })).toEqual(
      expect.objectContaining({ state: 'awaiting_user' }),
    );
  expect(run).not.toHaveBeenCalled();
});
it.each([
  'not json',
  JSON.stringify({ ...reply, prompt: 'extra' }),
  JSON.stringify({
    ...reply,
    choice: { ...dispatch, targetSessionId: 'other' },
  }),
  ...['unknown', 'defer', 'resume_session'].map((action) =>
    JSON.stringify({ ...reply, choice: { action } }),
  ),
  ...['maintain_pr', 'address_pr_review', 'post_merge_worktree_cleanup'].map(
    (playbookId) =>
      JSON.stringify({ ...reply, choice: { ...dispatch, playbookId } }),
  ),
])('rejects invalid or unauthorized reply %s', async (raw) => {
  vi.spyOn(model, 'completeInboxDecision').mockResolvedValue(raw);
  expect(await planInboxCase(fixture())).toEqual({
    state: 'awaiting_user',
    policyIds: ['ci'],
  });
});
it('never promotes observe, unmatched, revoked or failed calls to ready', async () => {
  const run = vi
    .spyOn(model, 'completeInboxDecision')
    .mockResolvedValue(JSON.stringify(reply));
  const input = fixture();
  input.settings.mode = 'observe';
  expect(await planInboxCase(input)).toMatchObject({
    state: 'simulated',
    decision: dispatch,
  });
  input.settings.mode = 'automatic';
  input.settings.policies = [];
  run.mockClear();
  expect(await planInboxCase(input)).toEqual({
    state: 'awaiting_user',
    policyIds: [],
  });
  expect(run).not.toHaveBeenCalled();
  run.mockRejectedValueOnce(new Error('offline'));
  expect(await planInboxCase(fixture())).not.toHaveProperty('decision');
  const controller = new AbortController();
  run.mockImplementationOnce(async () => {
    controller.abort();
    return JSON.stringify(reply);
  });
  expect(
    await planInboxCase({ ...fixture(), signal: controller.signal }),
  ).not.toHaveProperty('decision');
});
