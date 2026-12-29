/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, expect, it, vi } from 'vitest';
import * as model from './conversation-model.js';
import {
  planInboxCase,
  recommendInboxMaintenanceModel as recommend,
  type InboxCasePlanInput,
} from './case-plan.js';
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
  const runObserve = vi
    .spyOn(model, 'completeInboxDecisionWithUsage')
    .mockResolvedValue({
      text: JSON.stringify(reply),
      metadata: {
        configuredModel: 'm',
        responseModel: 'served-v2',
        inputTokens: 20,
        outputTokens: 7,
        cacheReadTokens: 8,
        reason: 'SECRET',
      } as model.InboxDecisionUsageMetadata,
    });
  const input = fixture();
  input.settings.mode = 'observe';
  const simulated = await planInboxCase(input);
  expect(simulated).toMatchObject({
    state: 'simulated',
    mode: 'observe',
    decision: dispatch,
    usage: {
      configuredModel: 'm',
      responseModel: 'served-v2',
      inputTokens: 20,
      outputTokens: 7,
      cacheReadTokens: 8,
    },
  });
  expect(runObserve).toHaveBeenCalledTimes(1);
  expect(run).not.toHaveBeenCalled();
  if ('usage' in simulated) {
    expect(simulated.usage).not.toHaveProperty('reason');
  }
  runObserve.mockResolvedValueOnce({
    text: JSON.stringify(reply),
    metadata: {},
  });
  const noUsage = await planInboxCase(input);
  expect(noUsage).toMatchObject({ state: 'simulated', decision: dispatch });
  expect(noUsage).not.toHaveProperty('usage');
  input.settings.mode = 'automatic';
  input.settings.policies = [];
  run.mockClear();
  runObserve.mockClear();
  expect(await planInboxCase(input)).toEqual({
    state: 'awaiting_user',
    policyIds: [],
  });
  expect(run).not.toHaveBeenCalled();
  expect(runObserve).not.toHaveBeenCalled();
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

const ciPreference = {
  workspaceId: 'w',
  eventKind: 'pr_attention',
  routine: 'maintenance',
  prSignal: 'failingCi',
  preference: 'flash',
} as const;
const primary = {
  modelServiceId: 'high-by-name',
  reasoningEffort: 'low',
  enabled: true,
} as const;
const backup = {
  ...primary,
  modelServiceId: 'backup',
  reasoningEffort: 'medium',
} as const;
const pool = {
  id: 'p',
  name: 'Private channel',
  purpose: 'maintenance',
  costTier: 'flash' as const,
  members: [primary, backup],
};
const grant = {
  taskCategory: 'maintenance',
  authorizedPoolId: 'p',
  authorizedModelServiceIds: ['high-by-name', 'backup', 'outside'],
  allowFallback: false,
  compatibility: {
    modelServiceIds: ['high-by-name', 'backup', 'outside'],
    reasoningEfforts: ['low', 'medium'],
  },
} as const;
const replay = {
  mode: 'observe',
  workspaceId: 'w',
  prSignals: ['failingCi', 'conflict'],
  confirmed: [ciPreference],
  pools: [pool],
  grant,
} as const;

it('replays only the declared tier, service and effort without channel metadata', () => {
  const expected = {
    poolId: 'p',
    modelServiceId: 'high-by-name',
    reasoningEffort: 'low',
  };
  expect(recommend(replay)).toEqual(expected);
  expect(recommend(structuredClone(replay))).toEqual(expected);
  expect(
    recommend({
      ...replay,
      confirmed: [{ ...ciPreference, preference: 'low_cost' }],
    }),
  ).toEqual(expected);
  const high = { ...pool, costTier: 'high' as const };
  expect(recommend({ ...replay, pools: [high] })).toBeUndefined();
  expect(
    recommend({
      ...replay,
      pools: [high],
      confirmed: [{ ...ciPreference, preference: 'high_capability' }],
    }),
  ).toEqual(expected);
});

it('requires independent authorization and explicit availability and effort compatibility', () => {
  expect(recommend({ ...replay, grant: undefined })).toBeUndefined();
  for (const change of [
    { authorizedPoolId: '' },
    { authorizedPoolId: 'other' },
    { authorizedModelServiceIds: ['outside'] },
    { taskCategory: 'development' },
    { compatibility: undefined },
    { compatibility: { modelServiceIds: ['high-by-name'] } },
    { compatibility: { reasoningEfforts: ['low'] as const } },
    {
      compatibility: {
        ...grant.compatibility,
        reasoningEfforts: ['medium'] as const,
      },
    },
    { compatibility: { ...grant.compatibility, modelServiceIds: ['backup'] } },
  ])
    expect(
      recommend({ ...replay, grant: { ...grant, ...change } }),
    ).toBeUndefined();
  expect(
    recommend({ ...replay, pools: [{ ...pool, purpose: 'development' }] }),
  ).toBeUndefined();
  expect(recommend({ ...replay, pools: [pool, pool] })).toBeUndefined();
});

it('withholds advice outside observe scope, after revocation or on conflicting signals', () => {
  expect(recommend({ ...replay, mode: 'automatic' })).toBeUndefined();
  expect(recommend({ ...replay, workspaceId: 'other' })).toBeUndefined();
  expect(recommend({ ...replay, prSignals: ['unknown'] })).toBeUndefined();
  expect(
    recommend({ ...replay, prSignals: ['failingCi', 'unknown'] }),
  ).toBeUndefined();
  expect(recommend({ ...replay, confirmed: [] })).toBeUndefined();
  expect(
    recommend({
      ...replay,
      confirmed: [
        ciPreference,
        {
          ...ciPreference,
          prSignal: 'conflict',
          preference: 'high_capability',
        },
      ],
    }),
  ).toBeUndefined();
});

it('only falls back explicitly within the granted pool, even with an available peer pool', () => {
  const outside = {
    ...pool,
    id: 'peer',
    members: [{ ...primary, modelServiceId: 'outside' }],
  };
  const modelStates = new Map<string, { failure: 'quota' }>([
    [primary.modelServiceId, { failure: 'quota' }],
  ]);
  const input = {
    ...replay,
    pools: [outside, pool],
    grant: { ...grant, modelStates },
  };
  expect(recommend(input)).toBeUndefined();
  const fallback = { ...input, grant: { ...input.grant, allowFallback: true } };
  expect(recommend(fallback)).toEqual({
    poolId: 'p',
    modelServiceId: 'backup',
    reasoningEffort: 'medium',
  });
  modelStates.set('backup', { failure: 'quota' });
  expect(recommend(fallback)).toBeUndefined();
});

it.each([
  { ...grant.compatibility, modelServiceIds: ['backup'] },
  { ...grant.compatibility, reasoningEfforts: ['medium'] as const },
])(
  'stops on a configuration failure even when the primary is incompatible',
  (compatibility) => {
    const input = { ...grant, allowFallback: true, compatibility };
    expect(recommend({ ...replay, grant: input })?.modelServiceId).toBe(
      'backup',
    );
    expect(
      recommend({
        ...replay,
        grant: {
          ...input,
          modelStates: new Map([
            [primary.modelServiceId, { failure: 'config-invalid' }],
          ]),
        },
      }),
    ).toBeUndefined();
  },
);

it('keeps the existing observe action, route and prompt independent of replay', async () => {
  const run = vi
    .spyOn(model, 'completeInboxDecisionWithUsage')
    .mockResolvedValue({ text: JSON.stringify(reply), metadata: {} });
  const input = fixture();
  input.settings.mode = 'observe';
  input.learningEnabled = true;
  input.prSignals = replay.prSignals;
  input.readPreferences = () => [ciPreference];
  expect(recommend(replay)).toBeDefined();
  expect(await planInboxCase(input)).toMatchObject({
    state: 'simulated',
    decision: dispatch,
  });
  const [route, prompt] = run.mock.calls[0]!;
  expect(route.id).toBe('m');
  expect(prompt).toContain('modelPreference');
  expect(prompt).not.toMatch(
    /Private channel|high-by-name|backup|reasoningEffort/,
  );
});

it('attaches sanitized usage only to observe plans across protocols and keeps non-observe plans unchanged', async () => {
  const text = JSON.stringify(reply);
  const fetcher = vi.spyOn(globalThis, 'fetch');
  const cases = [
    [
      'openai',
      {
        model: 'gpt-served',
        choices: [
          {
            finish_reason: 'stop',
            message: { role: 'assistant', content: text },
          },
        ],
        usage: {
          prompt_tokens: 20,
          completion_tokens: 7,
          prompt_tokens_details: { cached_tokens: 8 },
          completion_tokens_details: { reasoning_tokens: 11 },
        },
      },
      {
        configuredModel: 'm',
        responseModel: 'gpt-served',
        inputTokens: 20,
        outputTokens: 7,
        cacheReadTokens: 8,
      },
    ],
    [
      'anthropic',
      {
        role: 'assistant',
        stop_reason: 'end_turn',
        model: 'kimi-k2-thinking',
        content: [
          { type: 'thinking', thinking: 'SECRET_THOUGHT' },
          { type: 'text', text },
        ],
        usage: {
          input_tokens: 9,
          output_tokens: 7,
          cache_read_input_tokens: 8,
          cache_creation_input_tokens: 3,
        },
      },
      {
        configuredModel: 'm',
        responseModel: 'kimi-k2-thinking',
        inputTokens: 20,
        outputTokens: 7,
        cacheReadTokens: 8,
        cacheCreationTokens: 3,
      },
    ],
    [
      'gemini',
      {
        modelVersion: 'gemini-served',
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }],
        usageMetadata: {
          promptTokenCount: 20,
          candidatesTokenCount: 7,
          cachedContentTokenCount: 8,
          thoughtsTokenCount: 15,
        },
      },
      {
        configuredModel: 'm',
        responseModel: 'gemini-served',
        inputTokens: 20,
        outputTokens: 22,
        cacheReadTokens: 8,
      },
    ],
  ] as const;
  for (const [protocol, payload, expectedUsage] of cases) {
    const observeInput = fixture();
    const route = observeInput.model('m')!;
    observeInput.model = () => ({ ...route, protocol });
    observeInput.settings.mode = 'observe';
    fetcher.mockResolvedValueOnce(Response.json(payload));
    const observed = await planInboxCase(observeInput);
    expect(observed).toMatchObject({
      state: 'simulated',
      mode: 'observe',
      decision: dispatch,
      usage: expectedUsage,
    });
    expect(JSON.stringify(observed)).not.toContain('SECRET_THOUGHT');

    const autoInput = fixture();
    autoInput.model = () => ({ ...route, protocol });
    fetcher.mockResolvedValueOnce(Response.json(payload));
    const automatic = await planInboxCase(autoInput);
    expect(automatic).toMatchObject({
      state: 'ready',
      mode: 'automatic',
      decision: dispatch,
    });
    expect(automatic).not.toHaveProperty('usage');
    if ('decision' in automatic) {
      expect(automatic.decision).not.toHaveProperty('usage');
    }
  }
});
