/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  session,
  mockClient,
  mockChatRecordingService,
  mockToolRegistry,
  mockConfirmingTool,
  mockAllowedTool,
  emitNestedInfoPermission,
  type ToolCallInternals,
} from './__tests__/session-test-fixture.js';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import {
  Kind,
  ToolConfirmationOutcome,
} from '@qwen-code/qwen-code-core/tools/tools.js';

describe('Session tool permission rejection reasons', () => {
  setupSessionTests();

  it.each([
    ...[
      {
        cause: 'timeout',
        expected:
          'Permission request timed out. Stop and await further instructions; do not retry.',
      },
      {
        cause: 'session_closed',
        expected:
          'The session closed during permission approval. Stop and do not retry.',
      },
    ].map(({ cause, expected }) => ({
      label: cause,
      meta: { 'qwen.daemon.permissionCancelReason': cause },
      reason: undefined,
      expected,
    })),
    { label: 'without a reason', meta: undefined, reason: undefined },
    {
      label: 'with a reason',
      meta: { rejectionReason: '  Use a read-only command instead.  ' },
      reason: 'Use a read-only command instead.',
    },
    {
      label: 'with a blank reason',
      meta: { rejectionReason: '  ' },
      reason: undefined,
    },
    {
      label: 'with a non-string reason',
      meta: { rejectionReason: 42 },
      reason: undefined,
    },
  ])('skips later tools after permission cancellation $label', async (row) => {
    const { meta, reason } = row;
    const cancelledExecute = vi.fn();
    const laterExecute = vi.fn().mockResolvedValue({
      llmContent: 'should not execute',
      returnDisplay: 'should not execute',
    });
    mockToolRegistry.getTool.mockImplementation((name: string) =>
      name === ToolNames.SHELL
        ? mockConfirmingTool(name, cancelledExecute, 'exec')
        : mockAllowedTool(name, laterExecute),
    );
    vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
      outcome: { outcome: 'cancelled' },
      ...(meta ? { _meta: meta } : {}),
    });

    const result = await (session as unknown as ToolCallInternals).runToolCalls(
      new AbortController().signal,
      'prompt-shell-cancel',
      [
        {
          id: 'shell_call',
          name: ToolNames.SHELL,
          args: { command: 'echo denied' },
        },
        {
          id: 'read_call',
          name: ToolNames.READ_FILE,
          args: { file_path: '/tmp/should-not-run' },
        },
      ],
    );

    expect(result.stopAfterPermissionCancel).toBe(true);
    expect(result.parts.map((part) => part.functionResponse?.id)).toEqual([
      'shell_call',
      'read_call',
    ]);
    expect(result.parts[0]?.functionResponse?.response).toEqual({
      error:
        'expected' in row
          ? row.expected
          : `Tool "${ToolNames.SHELL}" was canceled by the user.` +
            (reason ? ` Reason: ${reason}` : ''),
    });
    expect(result.parts[1]?.functionResponse?.response).toEqual({
      error:
        'Skipped because a permission request was cancelled before the user answered; user input is required before continuing.',
    });
    expect(cancelledExecute).not.toHaveBeenCalled();
    expect(laterExecute).not.toHaveBeenCalled();
    expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
      [result.parts[0]],
      expect.objectContaining({
        callId: 'shell_call',
        status: 'cancelled',
        executionStatus: 'not_started',
        error: undefined,
        errorType: undefined,
      }),
    );
    expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
      [result.parts[1]],
      expect.objectContaining({
        callId: 'read_call',
        executionStatus: 'not_started',
      }),
    );
  });

  it.each([
    { cause: undefined, expected: undefined, rejectionReason: undefined },
    {
      cause: undefined,
      expected: undefined,
      rejectionReason: 'Leave the workspace as is.',
    },
    ...[
      {
        cause: 'timeout',
        expected:
          'Permission request timed out. Stop and await further instructions; do not retry.',
      },
      {
        cause: 'session_closed',
        expected:
          'The session closed during permission approval. Stop and do not retry.',
      },
    ].map((row) => ({ ...row, rejectionReason: undefined })),
  ])(
    'stops and aborts Agent tool execution after nested non-question permission cancellation ($cause, $rejectionReason)',
    async ({ cause, expected, rejectionReason }) => {
      const eventEmitter = new EventEmitter();
      let executeSignal: AbortSignal | undefined;
      const respond = vi.fn().mockResolvedValue(undefined);
      const execute = vi
        .fn()
        .mockImplementation(async (signal: AbortSignal) => {
          executeSignal = signal;
          emitNestedInfoPermission(eventEmitter, respond);
          await vi.waitFor(() => {
            expect(signal.aborted).toBe(true);
          });
          return {
            llmContent: 'agent stopped',
            returnDisplay: 'agent stopped',
          };
        });
      mockToolRegistry.getTool.mockReturnValue({
        name: ToolNames.AGENT,
        kind: Kind.Think,
        displayName: 'Agent',
        description: 'Agent',
        build: vi.fn().mockReturnValue({
          params: { subagent_type: 'explore' },
          eventEmitter,
          execute,
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Agent'),
          toolLocations: vi.fn().mockReturnValue([]),
        }),
        canUpdateOutput: false,
        isOutputMarkdown: true,
      });
      vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
        outcome: { outcome: 'cancelled' },
        ...(cause
          ? { _meta: { 'qwen.daemon.permissionCancelReason': cause } }
          : {}),
        ...(rejectionReason === undefined
          ? {}
          : { _meta: { 'qwen-code/rejectionReason': rejectionReason } }),
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(
        new AbortController().signal,
        'prompt-agent-nested-shell-cancel',
        [
          {
            id: 'agent_call',
            name: ToolNames.AGENT,
            args: { subagent_type: 'explore' },
          },
        ],
      );

      expect(result.stopAfterPermissionCancel).toBe(true);
      expect(executeSignal?.aborted).toBe(true);
      expect(respond).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel, {
        answers: undefined,
        cancelMessage: expected ?? rejectionReason,
      });
      expect(result.parts[0]?.functionResponse).toMatchObject({
        id: 'agent_call',
        response: {
          error:
            expected ??
            'User intentionally cancelled this tool call. Stop and await further instructions; do not retry or work around it.' +
              (rejectionReason === undefined
                ? ''
                : '\nRejection reason: ' + rejectionReason),
        },
      });
      expect(
        mockChatRecordingService.recordToolResult.mock.calls
          .map(([parts]) => parts)
          .flat(),
      ).toContainEqual(result.parts[0]);
    },
  );
});
