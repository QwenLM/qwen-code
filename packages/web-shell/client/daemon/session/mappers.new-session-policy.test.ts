/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonWorkspaceProvidersStatus } from '@qwen-code/sdk/daemon';
import { mapProviderStatus } from './mappers.js';

type PolicyPreview = NonNullable<
  DaemonWorkspaceProvidersStatus['newSessionPolicy']
>;

const model = (
  id: string,
  name: string,
  isCurrent: boolean,
  contextLimit: number,
) => ({
  modelId: id,
  baseModelId: id.split('(')[0],
  name,
  isCurrent,
  contextLimit,
});

function baseStatus(): DaemonWorkspaceProvidersStatus {
  return {
    v: 1,
    workspaceCwd: '/workspace',
    initialized: true,
    current: { modelId: 'alpha(openai)' },
    providers: [
      {
        kind: 'model_provider',
        status: 'ok',
        authType: 'openai',
        current: true,
        models: [
          model('alpha(openai)', 'Alpha', true, 128_000),
          model('beta(openai)', 'Beta', false, 256_000),
        ],
      },
    ],
  };
}

const policyOf = (overrides: Partial<PolicyPreview> = {}): PolicyPreview => ({
  modelMode: 'pinned',
  modelId: 'beta(openai)',
  modelScope: 'workspace',
  effortMode: 'default',
  ...overrides,
});

describe('mapProviderStatus newSessionPolicy', () => {
  it('omits policyModel and newSessionPolicy when status has no newSessionPolicy', () => {
    const mapped = mapProviderStatus(baseStatus());
    expect(mapped.currentModel).toBe('alpha(openai)');
    expect(mapped.contextWindow).toBe(128_000);
    expect('policyModel' in mapped).toBe(false);
    expect('newSessionPolicy' in mapped).toBe(false);
  });

  const cases: Array<[PolicyPreview, string | undefined]> = [
    [
      policyOf({
        effortMode: 'high',
        reasoningEffort: 'high',
        effortScope: 'workspace',
      }),
      'beta(openai)',
    ],
    [policyOf({ modelId: 'missing(openai)', modelScope: 'user' }), undefined],
  ];
  for (const [modelMode, modelScope] of [
    ['default', undefined],
    ['last-used', 'workspace'],
    ['inherit', 'workspace'],
    ['unavailable', 'workspace'],
  ] as const) {
    cases.push([
      {
        modelMode,
        ...(modelScope ? { modelScope } : {}),
        effortMode: 'balanced',
        effortScope: 'user',
      },
      undefined,
    ]);
  }

  it.each(cases)(
    'surfaces policyModel and newSessionPolicy without polluting currentModel (%#)',
    (policy, expectedPolicyModel) => {
      const mapped = mapProviderStatus({
        ...baseStatus(),
        newSessionPolicy: policy,
      });
      expect(mapped.currentModel).toBe('alpha(openai)');
      expect(mapped.policyModel).toBe(expectedPolicyModel);
      expect(mapped.newSessionPolicy).toEqual(policy);
    },
  );
});
