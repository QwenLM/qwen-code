/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonWorkspaceProvidersStatus } from '@qwen-code/sdk/daemon';
import { mapProviderStatus } from './mappers.js';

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
          {
            modelId: 'alpha(openai)',
            baseModelId: 'alpha',
            name: 'Alpha',
            isCurrent: true,
            contextLimit: 128_000,
          },
          {
            modelId: 'beta(openai)',
            baseModelId: 'beta',
            name: 'Beta',
            isCurrent: false,
            contextLimit: 256_000,
          },
        ],
      },
    ],
  };
}

describe('mapProviderStatus newSessionPolicy', () => {
  it('omits policyModel and newSessionPolicy when status has no newSessionPolicy', () => {
    const mapped = mapProviderStatus(baseStatus());
    expect(mapped.currentModel).toBe('alpha(openai)');
    expect(mapped.contextWindow).toBe(128_000);
    expect('policyModel' in mapped).toBe(false);
    expect('newSessionPolicy' in mapped).toBe(false);
  });

  it('surfaces policyModel and newSessionPolicy for pinned policy without polluting currentModel', () => {
    const policy = {
      modelMode: 'pinned' as const,
      modelId: 'beta(openai)',
      modelScope: 'workspace' as const,
      effortMode: 'high' as const,
      reasoningEffort: 'high' as const,
      effortScope: 'workspace' as const,
    };
    const mapped = mapProviderStatus({
      ...baseStatus(),
      newSessionPolicy: policy,
    });
    expect(mapped.currentModel).toBe('alpha(openai)');
    expect(mapped.policyModel).toBe('beta(openai)');
    expect(mapped.newSessionPolicy).toEqual(policy);
  });

  it('omits policyModel when pinned modelId is absent from the available models list', () => {
    const policy = {
      modelMode: 'pinned' as const,
      modelId: 'missing(openai)',
      modelScope: 'user' as const,
      effortMode: 'default' as const,
    };
    const mapped = mapProviderStatus({
      ...baseStatus(),
      newSessionPolicy: policy,
    });
    expect(mapped.currentModel).toBe('alpha(openai)');
    expect(mapped.policyModel).toBeUndefined();
    expect(mapped.newSessionPolicy).toEqual(policy);
  });

  it('keeps policyModel undefined for default, last-used, inherit, and unavailable modes', () => {
    for (const modelMode of [
      'default',
      'last-used',
      'inherit',
      'unavailable',
    ] as const) {
      const policy = {
        modelMode,
        ...(modelMode !== 'default'
          ? { modelScope: 'workspace' as const }
          : {}),
        effortMode: 'balanced' as const,
        effortScope: 'user' as const,
      };
      const mapped = mapProviderStatus({
        ...baseStatus(),
        newSessionPolicy: policy,
      });
      expect(mapped.currentModel).toBe('alpha(openai)');
      expect(mapped.policyModel).toBeUndefined();
      expect(mapped.newSessionPolicy).toEqual(policy);
    }
  });
});
