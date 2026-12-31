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

describe('ACP tool cancellation', () => {
  setupSessionTests();

  it('marks Skill cancellation before execution', async () => {
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
    const execute = vi.fn();
    mockToolRegistry.getTool.mockReturnValue(
      mockConfirmingTool('skill', execute),
    );
    vi.mocked(mockClient.requestPermission).mockResolvedValue({
      outcome: { outcome: 'cancelled' },
    });
    const updates = vi.spyOn(session, 'sendUpdate');
    await session['runToolCalls'](new AbortController().signal, 'stopped', [
      { id: 'lookup', name: 'skill', args: {} },
    ]);
    expect(execute).not.toHaveBeenCalled();
    expect(updates).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionUpdate: 'tool_call_update',
        status: 'failed',
        _meta: expect.objectContaining({
          toolName: 'skill',
          wasCancelled: true,
        }),
      }),
    );
  });

  it('does not mark a pre-execution run_shell_command cancellation as cancelled', async () => {
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
    const execute = vi.fn();
    mockToolRegistry.getTool.mockReturnValue(
      mockConfirmingTool('run_shell_command', execute),
    );
    vi.mocked(mockClient.requestPermission).mockResolvedValue({
      outcome: { outcome: 'cancelled' },
    });
    const updates = vi.spyOn(session, 'sendUpdate');
    await session['runToolCalls'](new AbortController().signal, 'stopped', [
      { id: 'shell', name: 'run_shell_command', args: {} },
    ]);
    expect(execute).not.toHaveBeenCalled();
    expect(updates).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionUpdate: 'tool_call_update',
        status: 'failed',
        _meta: expect.objectContaining({ toolName: 'run_shell_command' }),
      }),
    );
    expect(updates).not.toHaveBeenCalledWith(
      expect.objectContaining({
        sessionUpdate: 'tool_call_update',
        _meta: expect.objectContaining({ wasCancelled: true }),
      }),
    );
  });

  it.each(['mcp__inventory__lookup', 'skill'])(
    'marks an interrupted %s result as cancelled on the ACP failed frame',
    async (name) => {
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      const controller = new AbortController();
      const execute = vi.fn(async () => {
        controller.abort();
        return { llmContent: 'partial', returnDisplay: 'partial' };
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool(name, execute),
      );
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
    },
  );

  it('does not mark an interrupted run_shell_command result as cancelled', async () => {
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
    const controller = new AbortController();
    const execute = vi.fn(async () => {
      controller.abort();
      return { llmContent: 'partial', returnDisplay: 'partial' };
    });
    mockToolRegistry.getTool.mockReturnValue(
      mockConfirmingTool('run_shell_command', execute),
    );
    vi.mocked(mockClient.requestPermission).mockResolvedValue({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
    const updates = vi.spyOn(session, 'sendUpdate');
    await session['runToolCalls'](controller.signal, 'interrupted', [
      { id: 'shell', name: 'run_shell_command', args: {} },
    ]);
    expect(execute).toHaveBeenCalledOnce();
    expect(updates).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionUpdate: 'tool_call_update',
        status: 'failed',
        _meta: expect.objectContaining({ toolName: 'run_shell_command' }),
      }),
    );
    expect(updates).not.toHaveBeenCalledWith(
      expect.objectContaining({
        sessionUpdate: 'tool_call_update',
        _meta: expect.objectContaining({ wasCancelled: true }),
      }),
    );
  });
});
