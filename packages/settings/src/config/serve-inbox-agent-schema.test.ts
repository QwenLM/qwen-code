/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { LoadedSettings } from './settings.js';
import { getSettingsSchema } from './settingsSchema.js';
import {
  DEFAULT_INBOX_AGENT_SETTINGS as defaults,
  inboxAgentSettingsSchema,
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
          channels: ['test'],
        },
      },
    },
    true,
    new Set(),
  );
  expect(loaded.merged.serve?.channels).toEqual(['test']);
  expect(loaded.merged.serve?.inboxAgent).toBeUndefined();
  expect(getSettingsSchema().serve.properties.inboxAgent.default).toEqual(
    defaults,
  );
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
  { executionModelServiceId: '' },
  { enabled: true },
  { workspaceIds: [] },
  { session: { ...defaults.session, unknown: 1 } },
  { limits: { ...defaults.limits, maxConcurrentTasks: 0 } },
  { limits: { ...defaults.limits, maxAttemptsPerCase: 1.5 } },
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
