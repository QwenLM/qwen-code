/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { SESSION_MODEL_SWITCH_ROUTE_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  mockConfig,
  mockSettings,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

describe('Session overview model switch', () => {
  setupSessionTests();

  it('switches a subscription session to another provider without writing settings', async () => {
    const target = {
      id: 'target',
      label: 'Target',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://target.invalid/v1',
    };
    vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue([
      {
        id: 'sub',
        label: 'Subscription',
        authType: AuthType.QWEN_SUBSCRIPTION,
        subscriptionChatModel: true,
      },
      target,
    ]);
    let switched = false;
    vi.mocked(mockConfig.getContentGeneratorConfig).mockImplementation(
      () =>
        ({
          authType: switched ? AuthType.USE_OPENAI : AuthType.QWEN_SUBSCRIPTION,
          model: switched ? 'target' : 'sub',
        }) as ReturnType<Config['getContentGeneratorConfig']>,
    );
    vi.mocked(mockConfig.switchModel).mockImplementation(async () => {
      switched = true;
    });
    await session.setModel(
      {
        sessionId: 'test-session-id',
        modelId: `${target.id}(${AuthType.USE_OPENAI})`,
      },
      { persistDefault: false },
    );
    expect(mockConfig.switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'target',
      undefined,
    );
    expect(mockSettings.setValue).not.toHaveBeenCalled();
  });

  it('refuses a guarded switch when the provider route changes before execution', async () => {
    const target = {
      id: 'target',
      label: 'Target',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://target.invalid/v1',
    };
    vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue([target]);
    const expectedRoute = {
      authType: AuthType.USE_OPENAI,
      baseModelId: 'target',
      baseUrl: target.baseUrl,
      isRuntime: false,
    };
    const request = {
      sessionId: 'test-session-id',
      modelId: `target(${AuthType.USE_OPENAI})`,
    };
    await expect(
      session.setModel(
        {
          ...request,
          _meta: {
            [SESSION_MODEL_SWITCH_ROUTE_META_KEY]: {
              ...expectedRoute,
              baseUrl: 'https://old.invalid/v1',
            },
          },
        },
        { persistDefault: false },
      ),
    ).rejects.toThrow('Model route changed');
    expect(mockConfig.switchModel).not.toHaveBeenCalled();
    await session.setModel(
      {
        ...request,
        _meta: { [SESSION_MODEL_SWITCH_ROUTE_META_KEY]: expectedRoute },
      },
      { persistDefault: false },
    );
    expect(mockConfig.switchModel).toHaveBeenCalledOnce();
    expect(mockSettings.setValue).not.toHaveBeenCalled();
  });
});
