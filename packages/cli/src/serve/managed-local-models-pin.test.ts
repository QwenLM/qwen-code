/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import type { loadCliConfig } from '@qwen-code/serve/support/config/config.js';
import {
  applyHostedModelPin,
  applyHostedPublicChildModelPin,
} from './hosted-harness-model.js';
import { HostedModelUnavailableError } from './hosted-agent-definition.js';
import { encodeManagedLocalModelId } from './managed-local-models.js';

type CliConfig = Awaited<ReturnType<typeof loadCliConfig>>;

function makeConfigDouble(
  configured: Array<{
    id: string;
    authType: string;
    baseUrl?: string;
    registryBaseUrl?: string;
    isRuntimeModel?: boolean;
  }>,
) {
  const switchModel = vi.fn(async () => undefined);
  const shutdown = vi.fn(async () => undefined);
  const config = {
    getAllConfiguredModels: () => configured,
    switchModel,
    shutdown,
    getModel: () => configured[0]?.id ?? '',
    getModelsConfig: () => ({
      getCurrentAuthType: () => configured[0]?.authType,
      getGenerationConfig: () => ({ baseUrl: configured[0]?.baseUrl ?? '' }),
    }),
  } as unknown as CliConfig;
  return { config, switchModel, shutdown };
}

describe('Hosted model pinning with disambiguated managed-local IDs', () => {
  it('switches unambiguously to the exact provider and baseUrl for a disambiguated modelId', async () => {
    const { config, switchModel } = makeConfigDouble([
      {
        id: 'shared-model',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://one/v1',
        registryBaseUrl: 'https://one/v1',
      },
      {
        id: 'shared-model',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://two/v1',
        registryBaseUrl: 'https://two/v1',
      },
      {
        id: 'shared-model',
        authType: AuthType.USE_ANTHROPIC,
      },
    ]);

    const targetId = encodeManagedLocalModelId({
      id: 'shared-model',
      authType: AuthType.USE_OPENAI,
      registryBaseUrl: 'https://two/v1',
    });

    await applyHostedModelPin(config, { id: targetId });
    expect(switchModel).toHaveBeenCalledTimes(1);
    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'shared-model',
      {
        requireCachedCredentials: true,
        baseUrl: 'https://two/v1',
      },
    );
  });

  it('keeps rejecting an ambiguous bare modelId across duplicate providers', async () => {
    const { config, switchModel, shutdown } = makeConfigDouble([
      { id: 'shared-model', authType: AuthType.USE_OPENAI },
      { id: 'shared-model', authType: AuthType.USE_ANTHROPIC },
    ]);

    await expect(
      applyHostedModelPin(config, { id: 'shared-model' }),
    ).rejects.toBeInstanceOf(HostedModelUnavailableError);
    expect(switchModel).not.toHaveBeenCalled();
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it('resolves >128-char model IDs back to the real upstream model ID', async () => {
    const longId = `provider/${'x'.repeat(140)}`;
    const { config, switchModel } = makeConfigDouble([
      { id: longId, authType: AuthType.USE_OPENAI },
    ]);
    const encoded = encodeManagedLocalModelId({
      id: longId,
      authType: AuthType.USE_OPENAI,
    });
    expect(encoded.length).toBeLessThanOrEqual(128);

    await applyHostedModelPin(config, { id: encoded });
    expect(switchModel).toHaveBeenCalledWith(AuthType.USE_OPENAI, longId, {
      requireCachedCredentials: true,
    });
  });

  it('resolves disambiguated child model pins matching authType and endpointDigest', async () => {
    const { config, switchModel } = makeConfigDouble([
      {
        id: 'shared-model',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://one/v1',
        registryBaseUrl: 'https://one/v1',
      },
      {
        id: 'shared-model',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://two/v1',
        registryBaseUrl: 'https://two/v1',
      },
    ]);
    const targetId = encodeManagedLocalModelId({
      id: 'shared-model',
      authType: AuthType.USE_OPENAI,
      registryBaseUrl: 'https://two/v1',
    });
    const endpointDigest = createHash('sha256')
      .update('https://two/v1')
      .digest('hex');

    await applyHostedPublicChildModelPin(
      config,
      { id: targetId },
      {
        authType: AuthType.USE_OPENAI,
        endpointDigest,
        providerPin: 'pin',
      },
    );
    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'shared-model',
      {
        requireCachedCredentials: true,
        baseUrl: 'https://two/v1',
      },
    );
  });
});
