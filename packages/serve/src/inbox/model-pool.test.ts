/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { inboxRoutes } from './conversation-model.js';
import {
  resolveInboxModelPoolCandidate,
  type InboxModelPoolModelState,
} from './model-pool.js';
import type { InboxAgentModelPool } from '@qwen-code/settings/config/serve-inbox-agent-schema.js';

const flashPool: InboxAgentModelPool = {
  id: 'flash',
  name: 'Flash maintenance',
  purpose: 'pr-review',
  costTier: 'flash',
  members: [
    {
      modelServiceId: 'deepseek-v4.1-flash-1214',
      reasoningEffort: 'medium',
      enabled: true,
    },
    {
      modelServiceId: 'kimi-k3.2-flash',
      reasoningEffort: 'low',
      enabled: true,
    },
  ],
};

function resolve(
  overrides: Partial<Parameters<typeof resolveInboxModelPoolCandidate>[1]> = {},
  states?: ReadonlyMap<string, InboxModelPoolModelState>,
) {
  return resolveInboxModelPoolCandidate([flashPool], {
    taskCategory: 'pr-review',
    authorizedPoolId: 'flash',
    authorizedModelServiceIds: flashPool.members.map(
      (member) => member.modelServiceId,
    ),
    allowFallback: true,
    modelStates: states,
    ...overrides,
  });
}

describe('resolveInboxModelPoolCandidate', () => {
  it('selects the first enabled complete model-effort pair deterministically', () => {
    expect(resolve()).toMatchObject({
      outcome: 'selected',
      poolId: 'flash',
      costTier: 'flash',
      modelServiceId: 'deepseek-v4.1-flash-1214',
      reasoningEffort: 'medium',
      candidateIndex: 0,
    });
  });

  it('falls back in member order for quota and records the reason', () => {
    const result = resolve(
      {},
      new Map([['deepseek-v4.1-flash-1214', { failure: 'quota' }]]),
    );
    expect(result).toMatchObject({
      outcome: 'selected',
      modelServiceId: 'kimi-k3.2-flash',
      reasoningEffort: 'low',
      candidateIndex: 1,
      fallbackReason: 'quota',
    });
  });

  it.each(['quota', 'rate-limit'] as const)(
    'isolates %s by route across efforts and restores configured order after recovery',
    (failure) => {
      const [primary, backup] = inboxRoutes({
        modelProviders: {
          openai: ['a', 'b'].map((host) => ({
            id: 'shared',
            name: 'shared',
            baseUrl: `https://${host}.example/v1`,
            envKey: 'TEST_KEY',
          })),
        },
        env: { TEST_KEY: 'fixture' },
      });
      const pool: InboxAgentModelPool = {
        ...flashPool,
        members: [
          {
            modelServiceId: primary.id,
            reasoningEffort: 'medium',
            enabled: true,
          },
          { modelServiceId: primary.id, reasoningEffort: 'low', enabled: true },
          { modelServiceId: backup.id, reasoningEffort: 'low', enabled: true },
        ],
      };
      const select = (state: InboxModelPoolModelState) =>
        resolveInboxModelPoolCandidate([pool], {
          taskCategory: pool.purpose,
          authorizedPoolId: pool.id,
          authorizedModelServiceIds: [primary.id, backup.id],
          allowFallback: true,
          modelStates: new Map([[primary.id, state]]),
        });

      expect(select({ failure, health: 'healthy' })).toMatchObject({
        outcome: 'selected',
        modelServiceId: backup.id,
        candidateIndex: 2,
        fallbackReason: failure,
        skipped: [
          {
            modelServiceId: primary.id,
            reasoningEffort: 'medium',
            reason: failure,
          },
          {
            modelServiceId: primary.id,
            reasoningEffort: 'low',
            reason: failure,
          },
        ],
      });
      expect(select({ failure, health: 'unhealthy' })).toMatchObject({
        outcome: 'selected',
        modelServiceId: backup.id,
        fallbackReason: failure,
      });
      expect(select({ health: 'unhealthy' })).toMatchObject({
        outcome: 'selected',
        modelServiceId: backup.id,
        fallbackReason: 'service-unavailable',
      });
      expect(select({ health: 'healthy' })).toMatchObject({
        outcome: 'selected',
        modelServiceId: primary.id,
        reasoningEffort: 'medium',
        candidateIndex: 0,
        skipped: [],
      });
    },
  );

  it('pauses when the only backup is unauthorized during throttling', () => {
    const [primary, backup] = flashPool.members;
    expect(
      resolve(
        { authorizedModelServiceIds: [primary.modelServiceId] },
        new Map([[primary.modelServiceId, { failure: 'rate-limit' }]]),
      ),
    ).toMatchObject({
      outcome: 'pause',
      reason: 'no-available-candidate',
      skipped: [
        { modelServiceId: primary.modelServiceId, reason: 'rate-limit' },
        { modelServiceId: backup.modelServiceId, reason: 'config-invalid' },
      ],
    });
  });

  it('does not fallback when the task disallows fallback', () => {
    expect(
      resolve(
        { allowFallback: false },
        new Map([['deepseek-v4.1-flash-1214', { failure: 'rate-limit' }]]),
      ),
    ).toMatchObject({
      outcome: 'pause',
      reason: 'no-available-candidate',
      skipped: [
        {
          modelServiceId: 'deepseek-v4.1-flash-1214',
          reason: 'rate-limit',
        },
      ],
    });
  });

  it('pauses instead of crossing to another or more expensive pool', () => {
    const highPool: InboxAgentModelPool = {
      id: 'high',
      name: 'High capability',
      purpose: 'pr-review',
      costTier: 'high',
      members: [
        {
          modelServiceId: 'gpt-6.3-astra',
          reasoningEffort: 'high',
          enabled: true,
        },
      ],
    };
    expect(
      resolveInboxModelPoolCandidate([flashPool, highPool], {
        taskCategory: 'pr-review',
        authorizedPoolId: 'flash',
        authorizedModelServiceIds: [
          ...flashPool.members.map((member) => member.modelServiceId),
          'gpt-6.3-astra',
        ],
        allowFallback: true,
        modelStates: new Map([
          ['deepseek-v4.1-flash-1214', { failure: 'service-unavailable' }],
          ['kimi-k3.2-flash', { failure: 'quota' }],
        ]),
      }),
    ).toMatchObject({
      outcome: 'pause',
      poolId: 'flash',
      reason: 'no-available-candidate',
    });
  });

  it('rejects incompatible members in stable member order', () => {
    expect(
      resolve({
        compatibility: {
          modelServiceIds: ['deepseek-v4.1-flash-1214', 'kimi-k3.2-flash'],
          reasoningEfforts: ['high'],
        },
      }),
    ).toMatchObject({
      outcome: 'pause',
      skipped: [
        {
          modelServiceId: 'deepseek-v4.1-flash-1214',
          reason: 'context-incompatible',
        },
        {
          modelServiceId: 'kimi-k3.2-flash',
          reason: 'context-incompatible',
        },
      ],
    });
  });

  it('uses health state as a same-pool fallback signal', () => {
    expect(
      resolve(
        {},
        new Map([['deepseek-v4.1-flash-1214', { health: 'unhealthy' }]]),
      ),
    ).toMatchObject({
      outcome: 'selected',
      modelServiceId: 'kimi-k3.2-flash',
      fallbackReason: 'service-unavailable',
    });
  });

  it('pauses on configuration-invalid members instead of hiding the error with fallback', () => {
    expect(
      resolve({
        authorizedModelServiceIds: ['kimi-k3.2-flash'],
        modelStates: new Map([
          [
            'deepseek-v4.1-flash-1214',
            { failure: 'quota', health: 'unhealthy' },
          ],
        ]),
      }),
    ).toMatchObject({
      outcome: 'pause',
      reason: 'no-available-candidate',
      skipped: [
        {
          modelServiceId: 'deepseek-v4.1-flash-1214',
          reason: 'config-invalid',
        },
      ],
    });
  });

  it('skips disabled members without reporting them and selects the next enabled member', () => {
    const pool: InboxAgentModelPool = {
      ...flashPool,
      members: [
        { modelServiceId: 'm1', reasoningEffort: 'high', enabled: false },
        { modelServiceId: 'm2', reasoningEffort: 'low', enabled: true },
      ],
    };
    expect(
      resolveInboxModelPoolCandidate([pool], {
        taskCategory: 'pr-review',
        authorizedPoolId: 'flash',
        authorizedModelServiceIds: ['m1', 'm2'],
        allowFallback: true,
      }),
    ).toMatchObject({
      outcome: 'selected',
      modelServiceId: 'm2',
      reasoningEffort: 'low',
      candidateIndex: 1,
      skipped: [],
    });
  });

  it('treats an omitted effort as incompatible without adding an effort key', () => {
    const pool: InboxAgentModelPool = {
      ...flashPool,
      members: [
        { modelServiceId: 'm1', enabled: true },
        { modelServiceId: 'm2', reasoningEffort: 'high', enabled: true },
      ],
    };
    const result = resolveInboxModelPoolCandidate([pool], {
      taskCategory: 'pr-review',
      authorizedPoolId: 'flash',
      authorizedModelServiceIds: ['m1', 'm2'],
      compatibility: {
        modelServiceIds: ['m1', 'm2'],
        reasoningEfforts: ['high'],
      },
      allowFallback: true,
    });
    expect(result).toStrictEqual({
      outcome: 'selected',
      poolId: 'flash',
      poolName: 'Flash maintenance',
      costTier: 'flash',
      modelServiceId: 'm2',
      reasoningEffort: 'high',
      candidateIndex: 1,
      fallbackReason: 'context-incompatible',
      skipped: [{ modelServiceId: 'm1', reason: 'context-incompatible' }],
    });
    if (result.outcome === 'selected') {
      expect(result.skipped[0]).not.toHaveProperty('reasoningEffort');
    }
  });

  it('selects a default-effort member without adding a reasoningEffort key', () => {
    const pool: InboxAgentModelPool = {
      ...flashPool,
      members: [
        { modelServiceId: 'm1', enabled: true },
        { modelServiceId: 'm2', reasoningEffort: 'high', enabled: true },
      ],
    };
    const result = resolveInboxModelPoolCandidate([pool], {
      taskCategory: 'pr-review',
      authorizedPoolId: 'flash',
      authorizedModelServiceIds: ['m1', 'm2'],
      allowFallback: true,
    });
    expect(result).toMatchObject({
      outcome: 'selected',
      modelServiceId: 'm1',
      candidateIndex: 0,
    });
    if (result.outcome === 'selected') {
      expect(result).not.toHaveProperty('reasoningEffort');
    }
  });

  it('selects the pool named by authorizedPoolId rather than the first pool', () => {
    const highPool: InboxAgentModelPool = {
      id: 'high',
      name: 'High capability',
      purpose: 'pr-review',
      costTier: 'high',
      members: [
        {
          modelServiceId: 'gpt-6.3-astra',
          reasoningEffort: 'high',
          enabled: true,
        },
      ],
    };
    const authorizedModelServiceIds = [
      'deepseek-v4.1-flash-1214',
      'kimi-k3.2-flash',
      'gpt-6.3-astra',
    ];
    expect(
      resolveInboxModelPoolCandidate([flashPool, highPool], {
        taskCategory: 'pr-review',
        authorizedPoolId: 'high',
        authorizedModelServiceIds,
        allowFallback: true,
      }),
    ).toMatchObject({
      outcome: 'selected',
      poolId: 'high',
      costTier: 'high',
      modelServiceId: 'gpt-6.3-astra',
    });
    expect(
      resolveInboxModelPoolCandidate([flashPool], {
        taskCategory: 'pr-review',
        authorizedPoolId: 'high',
        authorizedModelServiceIds,
        allowFallback: true,
      }),
    ).toEqual({ outcome: 'pause', reason: 'config-invalid', skipped: [] });
  });

  it('pauses for missing pool, category mismatch and malformed pool', () => {
    expect(
      resolveInboxModelPoolCandidate([], {
        taskCategory: 'pr-review',
        authorizedPoolId: 'flash',
        authorizedModelServiceIds: [],
        allowFallback: true,
      }),
    ).toEqual({ outcome: 'pause', reason: 'config-invalid', skipped: [] });
    expect(resolve({ taskCategory: 'merge-conflict' })).toMatchObject({
      outcome: 'pause',
      reason: 'task-category-mismatch',
    });
    expect(
      resolveInboxModelPoolCandidate([{ ...flashPool, members: [] }], {
        taskCategory: 'pr-review',
        authorizedPoolId: 'flash',
        authorizedModelServiceIds: [],
        allowFallback: true,
      }),
    ).toMatchObject({ outcome: 'pause', reason: 'config-invalid' });
  });
});
