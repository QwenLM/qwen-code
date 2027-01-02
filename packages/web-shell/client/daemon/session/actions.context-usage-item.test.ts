/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createActionsHarness,
  createMockSession,
} from '../../test/daemon-session-actions';

describe('context inspection action', () => {
  it('tracks negotiated capabilities and blocks retained callbacks after downgrade', async () => {
    const features = ['session_context_usage'];
    const status = {
      sessionId: 's1',
      workspaceCwd: '/workspace',
      item: { content: 'first' },
    };
    const contextUsageItem = vi.fn().mockResolvedValue(status);
    const session = { ...createMockSession('s1'), contextUsageItem };
    const { actions } = createActionsHarness({
      session,
      getCapabilities: () => ({
        v: 1,
        mode: 'native',
        modelServices: [],
        features,
      }),
    });
    expect(actions.getContextUsageItem).toBeUndefined();
    features.push('session_context_usage_content');
    const inspect = actions.getContextUsageItem!;
    const opts = { category: 'systemPrompt' } as const;
    await expect(inspect(opts)).resolves.toBe(status);
    expect(contextUsageItem).toHaveBeenCalledWith(opts);
    await expect(
      inspect({ category: 'messages', itemKey: '0' }),
    ).rejects.toThrow('not supported');
    expect(contextUsageItem).toHaveBeenCalledTimes(1);
    features.pop();
    expect(actions.getContextUsageItem).toBeUndefined();
    await expect(inspect(opts)).rejects.toThrow('not supported');
    expect(contextUsageItem).toHaveBeenCalledTimes(1);
  });

  it('exposes context message reads only with negotiated capability', async () => {
    const features = ['session_context_usage'];
    const status = { sessionId: 's1', entries: [] };
    const contextUsageMessages = vi.fn().mockResolvedValue(status);
    const session = { ...createMockSession('s1'), contextUsageMessages };
    const { actions } = createActionsHarness({
      session,
      getCapabilities: () => ({
        v: 1,
        mode: 'native',
        modelServices: [],
        features,
      }),
    });
    expect(actions.getContextUsageMessages).toBeUndefined();
    features.push('session_context_usage_messages');
    const read = actions.getContextUsageMessages!;
    const opts = { offset: 0, limit: 50 } as const;
    await expect(read(opts)).resolves.toBe(status);
    expect(contextUsageMessages).toHaveBeenCalledWith(opts);
    features.pop();
    expect(actions.getContextUsageMessages).toBeUndefined();
    await expect(read(opts)).rejects.toThrow('not supported');
    expect(contextUsageMessages).toHaveBeenCalledTimes(1);
  });
});
