/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonInboxAgentSettings as Settings,
  DaemonInboxAgentSettingsView,
} from '@qwen-code/sdk/daemon';
import { describe, expect, it } from 'vitest';
import {
  INBOX_AGENT_EVENT_KINDS,
  INBOX_AGENT_PLAYBOOK_IDS,
  INBOX_AGENT_PR_SIGNALS,
} from '@qwen-code/qwen-code-core/utils/inbox-policy-vocabulary.js';
import { inboxSettingsErrors } from './inbox-settings-errors';

const view: DaemonInboxAgentSettingsView = {
  revision: 1,
  workspaceIds: ['a', 'b'],
  modelServiceIds: ['inbox-http:x', 'm'],
  unavailableModels: { mode: 'observe', modelServiceId: 'old' },
  settings: {
    mode: 'off',
    workspaceIds: ['a'],
    instructions: '',
    session: {
      strategy: 'prefer_existing',
      allowCreate: false,
      useWorktree: true,
      archive: 'never',
      archiveDelayMinutes: 0,
    },
    limits: {
      maxConcurrentTasks: 1,
      maxTasksPerWorkspace: 1,
      maxConcurrentDecisions: 1,
      maxModelCallsPerHour: 1,
      maxNewSessionsPerDay: 1,
      maxAttemptsPerCase: 1,
    },
    policies: [],
    knowledge: [],
  },
};
const member = { modelServiceId: 'm', enabled: true };
const pool = {
  id: 'p',
  name: 'Pool',
  purpose: 'custom',
  costTier: 'flash' as const,
  members: [member],
};
const policy: Settings['policies'][number] = {
  id: 'p',
  name: 'Policy',
  enabled: false,
  mode: 'off',
  workspaceIds: ['a'],
  eventKinds: [' pr_attention '],
  prSignals: ['changesRequested'],
  instructions: '',
  allowedActions: [],
  allowedPlaybooks: [],
};
function errors(patch: Partial<Settings>) {
  return [...inboxSettingsErrors({ ...view.settings, ...patch }, view, ['m'])];
}

describe('inboxSettingsErrors', () => {
  it('restricts session models even for disabled members and preserves only saved missing model selections when off', () => {
    const modelPools = [
      {
        ...pool,
        members: [member, { enabled: false, modelServiceId: 'inbox-http:x' }],
      },
    ];
    expect(errors({ modelServiceId: 'old', modelPools })).toEqual([]);
    expect(errors({ executionModelServiceId: 'old' })).toEqual([
      ['executionModelServiceId', 'unavailable'],
    ]);
    expect(
      errors({ mode: 'assist', modelServiceId: 'inbox-http:x', modelPools }),
    ).toEqual([['pool:0:member:1', 'unavailable']]);
    expect(errors({ mode: 'assist', modelServiceId: 'old' })).toEqual([
      ['modelServiceId', 'unavailable'],
    ]);
  });

  it('reports one error per field in page order, including disabled learning settings', () => {
    expect(
      errors({
        mode: 'observe',
        executionModelServiceId: 'inbox-http:x',
        modelPools: [
          pool,
          {
            ...pool,
            name: ' ',
            purpose: 'x\n',
            costTier: 'bad' as 'high',
            members: [{ enabled: false, modelServiceId: '' }],
          },
        ],
        workspaceIds: ['gone'],
        session: { ...view.settings.session, archiveDelayMinutes: -1 },
        limits: {
          ...view.settings.limits,
          maxConcurrentTasks: 0,
          maxAttemptsPerCase: 1.5,
        },
        learning: {
          enabled: false,
          maxEpisodes: 10001,
          retentionDays: 366,
          minPatternSupport: 2,
          minAgreementRate: NaN,
        },
        knowledge: [{ workspaceId: 'a', text: '' }],
        policies: [
          { ...policy, id: ' ', name: '', workspaceIds: [], eventKinds: [' '] },
        ],
      }),
    ).toEqual([
      ['modelServiceId', 'requiredField'],
      ['executionModelServiceId', 'unavailable'],
      ['pool:1:poolId', 'duplicateField'],
      ['pool:1:poolName', 'requiredField'],
      ['pool:1:purpose', 'invalidField'],
      ['pool:1:costTier', 'invalidField'],
      ['pool:1:enabled', 'enableMember'],
      ['pool:1:member:0', 'requiredField'],
      ['workspaceIds', 'unavailable'],
      ['archiveDelayMinutes', 'invalidField'],
      ['maxConcurrentTasks', 'invalidField'],
      ['maxAttemptsPerCase', 'invalidField'],
      ['maxEpisodes', 'invalidField'],
      ['retentionDays', 'invalidField'],
      ['minPatternSupport', 'invalidField'],
      ['minAgreementRate', 'invalidField'],
      ['knowledge:0:workspaceId', 'unavailable'],
      ['policy:0:id', 'requiredField'],
      ['policy:0:name', 'requiredField'],
      ['policy:0:workspaceIds', 'requiredField'],
      ['policy:0:eventKinds', 'requiredField'],
      ['policy:0:prSignals', 'invalidField'],
    ]);
  });

  it('checks shape and exact model/effort pairs within each pool even when off', () => {
    const high = { ...member, reasoningEffort: 'high' as const };
    expect(
      errors({
        modelPools: [
          pool,
          {
            ...pool,
            id: ' p',
            members: [
              member,
              high,
              { ...high, enabled: false },
              { ...member, modelServiceId: 'm\n' },
              { ...member, reasoningEffort: 'bad' as 'low' },
            ],
          },
        ],
      }),
    ).toEqual([
      ['pool:1:member:2', 'duplicateMember'],
      ['pool:1:member:3', 'invalidField'],
      ['pool:1:member:4:effort', 'invalidField'],
    ]);
  });

  it('checks knowledge against draft scope and rejects absolute paths and parent segments', () => {
    expect(
      errors({
        knowledge: [
          { workspaceId: 'b', path: '' },
          { workspaceId: 'a', text: ' ' },
          ...[
            ' ',
            '/tmp',
            'C:notes',
            '\\share',
            'a/../b',
            'a\\..\\b',
            'docs/a..b',
          ].map((path) => ({ workspaceId: 'a', path })),
        ],
      }),
    ).toEqual([
      ['knowledge:0:workspaceId', 'unavailable'],
      ['knowledge:1:text', 'requiredField'],
      ['knowledge:2:path', 'requiredField'],
      ...[3, 4, 5, 6, 7].map((i) => [`knowledge:${i}:path`, 'invalidField']),
    ]);
  });

  it('compares raw policy IDs but trims event kinds and ignores blank signals', () => {
    expect(
      errors({
        policies: [
          policy,
          { ...policy, workspaceIds: ['b'] },
          {
            ...policy,
            id: ' p',
            eventKinds: [' pr_ready_to_merge '],
            prSignals: [' '],
          },
        ],
      }),
    ).toEqual([
      ['policy:1:id', 'duplicateField'],
      ['policy:1:workspaceIds', 'unavailable'],
    ]);
  });

  it('rejects unknown policy vocabularies and control characters like the daemon schema', () => {
    expect(
      errors({
        knowledge: [{ workspaceId: 'a', path: 'notes/\u0007x' }],
        policies: [
          {
            ...policy,
            eventKinds: ['pr_attention', 'turn_error'],
            prSignals: ['review'],
            allowedPlaybooks: ['maintain_pr', 'nope'],
          },
          { ...policy, id: 'p\u0007', name: 'n\u0007' },
        ],
      }),
    ).toEqual([
      ['knowledge:0:path', 'invalidField'],
      ['policy:0:eventKinds', 'invalidField'],
      ['policy:0:prSignals', 'invalidField'],
      ['policy:0:allowedPlaybooks', 'invalidField'],
      ['policy:1:id', 'invalidField'],
      ['policy:1:name', 'invalidField'],
    ]);
  });

  it('flags duplicate maintenance tiers and multiple development pools as routing conflicts', () => {
    const maintenance = {
      ...pool,
      purpose: 'maintenance',
      costTier: 'flash' as const,
    };
    expect(
      errors({
        modelPools: [
          maintenance,
          { ...maintenance, id: 'other', name: 'Other' },
        ],
      }),
    ).toEqual([
      ['pool:0:routing', 'routingConflict'],
      ['pool:1:routing', 'routingConflict'],
    ]);
    expect(
      errors({
        modelPools: [
          maintenance,
          {
            ...maintenance,
            id: 'other',
            name: 'Other',
            costTier: 'high',
          },
        ],
      }),
    ).toEqual([]);
    const development = { ...maintenance, purpose: 'development' };
    expect(
      errors({
        modelPools: [
          development,
          {
            ...development,
            id: 'other',
            name: 'Other',
            costTier: 'high',
          },
        ],
      }),
    ).toEqual([
      ['pool:0:routing', 'routingConflict'],
      ['pool:1:routing', 'routingConflict'],
    ]);
  });

  it('reports an invalid reasoning effort under the effort field', () => {
    expect(
      errors({
        modelPools: [
          {
            ...pool,
            members: [{ ...member, reasoningEffort: 'ultra' as never }],
          },
        ],
      }),
    ).toEqual([['pool:0:member:0:effort', 'invalidField']]);
  });

  it('accepts every event kind, PR signal and playbook from the shared vocabulary', () => {
    expect(
      errors({
        policies: [
          {
            id: 'p',
            name: 'Policy',
            enabled: true,
            workspaceIds: ['a'],
            eventKinds: [...INBOX_AGENT_EVENT_KINDS],
            instructions: '',
            mode: 'observe',
            allowedActions: [],
            allowedPlaybooks: [...INBOX_AGENT_PLAYBOOK_IDS],
            prSignals: [...INBOX_AGENT_PR_SIGNALS],
          },
        ],
      }),
    ).toEqual([]);
  });

  it('accepts inclusive learning bounds, zero delay and empty top-level scope', () => {
    for (const minAgreementRate of [0.5, 0.731, 1]) {
      expect(
        errors({
          workspaceIds: [],
          learning: {
            enabled: true,
            maxEpisodes: 10000,
            retentionDays: 365,
            minPatternSupport: 3,
            minAgreementRate,
          },
        }),
      ).toEqual([]);
    }
  });
});
