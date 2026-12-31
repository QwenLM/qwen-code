/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { LoadedSettings } from './settings.js';
import { getSettingsSchema } from './settingsSchema.js';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  DEFAULT_INBOX_AGENT_SETTINGS as defaults,
  inboxAgentLearningSchema,
  inboxAgentModelPoolSchema,
  inboxAgentSettingsSchema,
  resolveInboxAgentLearningSettings,
  type InboxAgentPolicy,
} from './serve-inbox-agent-schema.js';

const policy: InboxAgentPolicy = {
  id: 'ci',
  name: 'CI',
  enabled: true,
  workspaceIds: ['a'],
  eventKinds: ['pr_attention'],
  prSignals: ['failingCi'],
  instructions: '',
  mode: 'assist',
  allowedActions: ['dispatch_playbook'],
  allowedPlaybooks: ['investigate_pr_ci'],
};
const valid = {
  ...defaults,
  mode: 'automatic',
  modelServiceId: 'm',
  workspaceIds: ['a'],
  policies: [policy],
};

it('ignores repository grants even in a trusted project', () => {
  const empty = { path: '', settings: {}, originalSettings: {} };
  const loaded = new LoadedSettings(
    empty,
    empty,
    empty,
    {
      ...empty,
      settings: {
        serve: {
          inboxAgent: inboxAgentSettingsSchema.parse(valid),
          inboxHttpModelBaseUrls: ['http://example.test/v1'],
          channels: ['test'],
        },
      },
    },
    true,
    new Set(),
  );
  expect(loaded.merged.serve?.channels).toEqual(['test']);
  expect(loaded.merged.serve?.inboxAgent).toBeUndefined();
  expect(loaded.merged.serve?.inboxHttpModelBaseUrls).toBeUndefined();
  expect(getSettingsSchema().serve.properties.inboxAgent.default).toEqual(
    defaults,
  );
});

it('allows Inbox HTTP IDs only for decisions, not session execution', () => {
  const settings = { ...valid, modelServiceId: 'inbox-http:channel' };
  expect(inboxAgentSettingsSchema.parse(settings)).toEqual(settings);
  expect(
    inboxAgentSettingsSchema.safeParse({
      ...settings,
      executionModelServiceId: settings.modelServiceId,
    }).success,
  ).toBe(false);
});

it('accepts a scoped policy and both knowledge forms', () => {
  const settings = {
    ...valid,
    policies: [{ ...policy, allowedPlaybooks: ['maintain_pr'] }],
    knowledge: [
      { workspaceId: 'a', text: 'notes' },
      { workspaceId: 'a', path: 'docs/info.md' },
    ],
  };
  expect(inboxAgentSettingsSchema.parse(settings)).toEqual(settings);
});

it('accepts an optional model pool with canonical reasoning effort', () => {
  const modelPools = [
    {
      id: 'flash',
      name: 'Flash maintenance',
      purpose: 'pr-review',
      costTier: 'flash',
      members: [
        { modelServiceId: 'deepseek-v4.1-flash-1214', enabled: true },
        {
          modelServiceId: 'kimi-k3.2-flash',
          reasoningEffort: 'medium',
          enabled: true,
        },
      ],
    },
  ] as const;
  expect(inboxAgentModelPoolSchema.parse(modelPools[0])).toEqual(modelPools[0]);
  expect(inboxAgentSettingsSchema.parse({ ...valid, modelPools })).toEqual({
    ...valid,
    modelPools,
  });
  const pool = modelPools[0];
  expect(
    inboxAgentModelPoolSchema.parse({ ...pool, allowFallback: false })
      .allowFallback,
  ).toBe(false);
  expect(
    inboxAgentModelPoolSchema.safeParse({ ...pool, allowFallback: 'false' })
      .success,
  ).toBe(false);
  expect(
    inboxAgentSettingsSchema.safeParse({ ...valid, modelPools: [pool, pool] })
      .success,
  ).toBe(false);
  const members = [
    { modelServiceId: 'm', reasoningEffort: 'max', enabled: false },
    { modelServiceId: 'm', enabled: true },
    { modelServiceId: 'm', reasoningEffort: 'low', enabled: true },
  ];
  const ordered = {
    ...defaults,
    modelPools: [
      { ...pool, members },
      { ...pool, id: 'other', members },
    ],
  };
  expect(inboxAgentSettingsSchema.parse(ordered)).toEqual(ordered);
});

it('rejects an empty model pool list in settings', () => {
  expect(
    inboxAgentSettingsSchema.safeParse({ ...valid, modelPools: [] }).success,
  ).toBe(false);
});

it('accepts multiline knowledge text and rejects malformed model pool fields', () => {
  const text = 'line one\nline two';
  expect(
    inboxAgentSettingsSchema.parse({
      ...valid,
      knowledge: [{ workspaceId: 'a', text }],
    }).knowledge,
  ).toEqual([{ workspaceId: 'a', text }]);
  const pool = {
    id: 'flash',
    name: 'Flash',
    purpose: 'maintenance',
    costTier: 'flash',
    members: [{ modelServiceId: 'm', enabled: true }],
  } as const;
  expect(
    inboxAgentSettingsSchema.safeParse({
      ...valid,
      modelPools: [{ ...pool, costTier: 'medium' }],
    }).success,
  ).toBe(false);
  expect(
    inboxAgentSettingsSchema.safeParse({
      ...valid,
      modelPools: [{ ...pool, extra: true }],
    }).success,
  ).toBe(false);
  expect(
    inboxAgentSettingsSchema.safeParse({
      ...valid,
      modelPools: [
        {
          ...pool,
          members: [{ modelServiceId: 'inbox-http:demo', enabled: true }],
        },
      ],
    }).success,
  ).toBe(false);
  const withoutMembers: Record<string, unknown> = { ...pool };
  delete withoutMembers['members'];
  expect(
    inboxAgentSettingsSchema.safeParse({
      ...valid,
      modelPools: [withoutMembers],
    }).success,
  ).toBe(false);
});

it.each([
  { members: [] },
  {
    members: [{ modelServiceId: 'm', reasoningEffort: 'ultra', enabled: true }],
  },
  { members: [{ modelServiceId: 'm', enabled: false }] },
  {
    members: [{ modelServiceId: 'm', enabled: true }, { modelServiceId: 'x' }],
  },
  {
    members: [
      { modelServiceId: 'm', reasoningEffort: 'low', enabled: true },
      { modelServiceId: 'm', reasoningEffort: 'low', enabled: false },
    ],
  },
  {
    members: [
      { modelServiceId: 'm', enabled: true },
      { modelServiceId: 'm', enabled: true },
    ],
  },
])('rejects invalid model pool %j', (change) => {
  expect(
    inboxAgentModelPoolSchema.safeParse({
      id: 'flash',
      name: 'Flash',
      purpose: 'pr-review',
      costTier: 'flash',
      members: change.members,
    }).success,
  ).toBe(false);
});

it('accepts optional learning settings, resolves defaults when omitted, and enforces bounds', () => {
  expect(DEFAULT_INBOX_AGENT_LEARNING).toEqual({
    enabled: false,
    maxEpisodes: 2000,
    retentionDays: 90,
    minPatternSupport: 5,
    minAgreementRate: 0.8,
  });
  expect('learning' in defaults).toBe(false);
  expect(inboxAgentSettingsSchema.parse(valid)).toEqual(valid);
  expect(resolveInboxAgentLearningSettings(valid)).toEqual(
    DEFAULT_INBOX_AGENT_LEARNING,
  );
  const withLearning = {
    ...valid,
    learning: {
      enabled: true,
      maxEpisodes: 10_000,
      retentionDays: 365,
      minPatternSupport: 3,
      minAgreementRate: 0.5,
    },
  };
  expect(inboxAgentSettingsSchema.parse(withLearning)).toEqual(withLearning);
  expect(resolveInboxAgentLearningSettings(withLearning)).toEqual(
    withLearning.learning,
  );
  const bounds = {
    enabled: false,
    maxEpisodes: 1,
    retentionDays: 1,
    minPatternSupport: 10,
    minAgreementRate: 1.0,
  };
  expect(inboxAgentLearningSchema.parse(bounds)).toEqual(bounds);
});

it('accepts diagnose_pr_readonly in allowedPlaybooks and rejects unknown playbooks', () => {
  const settings = {
    ...valid,
    policies: [
      {
        ...policy,
        allowedPlaybooks: ['diagnose_pr_readonly', 'maintain_pr'],
      },
    ],
  };
  expect(inboxAgentSettingsSchema.parse(settings)).toEqual(settings);
  expect(
    inboxAgentSettingsSchema.safeParse({
      ...valid,
      policies: [{ ...policy, allowedPlaybooks: ['diagnose_pr_readwrite'] }],
    }).success,
  ).toBe(false);
});

it.each([
  { mode: 'auto' },
  { modelServiceId: undefined },
  {
    modelServiceId: undefined,
    modelPools: [
      {
        id: 'flash',
        name: 'Flash',
        purpose: 'pr-review',
        costTier: 'flash',
        members: [{ modelServiceId: 'm', enabled: true }],
      },
    ],
  },
  { executionModelServiceId: '' },
  { enabled: true },
  { workspaceIds: [] },
  { session: { ...defaults.session, unknown: 1 } },
  { limits: { ...defaults.limits, maxConcurrentTasks: 0 } },
  { limits: { ...defaults.limits, maxAttemptsPerCase: 1.5 } },
  { learning: {} },
  ...[
    { extra: true },
    { enabled: 'yes' },
    { maxEpisodes: 0 },
    { maxEpisodes: 10_001 },
    { maxEpisodes: 10.5 },
    { retentionDays: 0 },
    { retentionDays: 366 },
    { retentionDays: 30.5 },
    { minPatternSupport: 2 },
    { minPatternSupport: 3.5 },
    { minAgreementRate: 0.49 },
    { minAgreementRate: 1.01 },
    { minAgreementRate: Number.NaN },
    { minAgreementRate: Number.POSITIVE_INFINITY },
  ].map((change) => ({
    learning: { ...DEFAULT_INBOX_AGENT_LEARNING, ...change },
  })),
  { policies: [policy, policy] },
  ...[
    { workspaceIds: [] },
    { workspaceIds: ['b'] },
    { eventKinds: [] },
    { eventKinds: ['issue'] },
    { prSignals: ['clear'] },
    { allowedPlaybooks: ['unregistered'] },
    { allowedActions: ['merge'] },
    { extra: true },
  ].map((change) => ({ policies: [{ ...policy, ...change }] })),
  { knowledge: [{ workspaceId: 'b', text: 'x' }] },
  { knowledge: [{ workspaceId: 'a', text: 'x', path: 'y' }] },
  ...['../a', 'a\\..\\b', 'C:\\file', '/a', '\\\\server\\x'].map((path) => ({
    knowledge: [{ workspaceId: 'a', path }],
  })),
])('rejects invalid settings %j', (change) => {
  expect(
    inboxAgentSettingsSchema.safeParse({ ...valid, ...change }).success,
  ).toBe(false);
});
