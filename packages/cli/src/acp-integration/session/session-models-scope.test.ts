/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { SettingScope } from '../../config/settings.js';
import {
  setupSessionTests,
  mockSettings,
  session,
  switchModelSpy,
  currentModel,
} from './__tests__/session-test-fixture.js';

describe('Session model default scope', () => {
  setupSessionTests();

  it('rejects and rolls back when the default scope changes during the switch', async () => {
    expect(session.getModelDefaultScope()).toBe(SettingScope.User);
    const switchModel = switchModelSpy.getMockImplementation()!;
    switchModelSpy.mockImplementationOnce(async (authType, modelId) => {
      (mockSettings as unknown as { isTrusted: boolean }).isTrusted = true;
      mockSettings.workspace.settings = { modelProviders: {} };
      await switchModel(authType, modelId);
    });
    await expect(
      session.setModel(
        {
          sessionId: 'test-session-id',
          modelId: 'qwen3-coder-flash',
          _meta: { modelDefaultScope: 'User' },
        },
        { persistDefault: true },
      ),
    ).rejects.toThrow('scope changed');
    expect(mockSettings.setValue).not.toHaveBeenCalled();
    expect(switchModelSpy).toHaveBeenCalledTimes(2);
    expect(currentModel).toBe('qwen3-code-plus');
  });
});
