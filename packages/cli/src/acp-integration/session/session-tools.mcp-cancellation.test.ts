/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  mockClient,
  mockConfig,
  mockConfirmingTool,
  mockToolRegistry,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

describe('MCP cancellation', () => {
  setupSessionTests();

  it('marks an interrupted MCP result as cancelled on the ACP failed frame', async () => {
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
    const controller = new AbortController();
    const name = 'mcp__inventory__lookup';
    const execute = vi.fn(async () => {
      controller.abort();
      return { llmContent: 'partial', returnDisplay: 'partial' };
    });
    mockToolRegistry.getTool.mockReturnValue(mockConfirmingTool(name, execute));
    vi.mocked(mockClient.requestPermission).mockResolvedValue({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
    const updates = vi.spyOn(session, 'sendUpdate');
    await session['runToolCalls'](controller.signal, 'interrupted', [
      { id: 'lookup', name, args: {} },
    ]);
    expect(execute).toHaveBeenCalledOnce();
    expect(updates).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionUpdate: 'tool_call_update',
        status: 'failed',
        _meta: expect.objectContaining({
          toolName: name,
          wasCancelled: true,
        }),
      }),
    );
  });
});
