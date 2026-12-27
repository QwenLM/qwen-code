/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  batch,
  read,
  write,
  invocation,
  editDetails,
  response,
  deferred,
  log,
  host,
  requestPermission,
  recordToolResult,
  runOnKernel,
} from './__tests__/acp-tool-batch.fixture.js';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { AgentEventType } from '@qwen-code/qwen-code-core/agents/runtime/agent-events.js';
import { makeFakeConfig } from '@qwen-code/qwen-code-core/test-utils/config.js';
import { MockTool } from '@qwen-code/qwen-code-core/test-utils/mock-tool.js';
import { ToolRegistry } from '@qwen-code/qwen-code-core/tools/tool-registry.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import { CANCEL_SETTLEMENT_CAP_MS } from '@qwen-code/qwen-code-core/event-bus/conversation.js';

describe('ACP batch rejection reasons', () => {
  const decisions = [
    {
      outcome: { outcome: 'cancelled' },
      cause: undefined,
      expected: undefined,
    },
    {
      outcome: {
        outcome: 'selected',
        optionId: ToolConfirmationOutcome.Cancel,
      },
      cause: undefined,
      expected: undefined,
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
    ].map((row) => ({ ...row, outcome: { outcome: 'cancelled' } })),
  ] as const;
  it.each(
    decisions.flatMap((row) =>
      (['ungated', 'gated', 'deferred'] as const).map((sibling) => ({
        ...row,
        sibling,
      })),
    ),
  )(
    'preserves the rejection reason in the model result from the real scheduler ($outcome, $cause, sibling: $sibling)',
    async ({ outcome, cause, expected, sibling }) => {
      const gated = sibling !== 'ungated';
      const bridged = sibling === 'deferred';
      batch.useRealExecutor = true;
      const config = makeFakeConfig({
        approvalMode: ApprovalMode.DEFAULT,
        chatRecording: false,
        interactive: true,
        cwd: process.cwd(),
        targetDir: process.cwd(),
      });
      const registry = new ToolRegistry(config);
      vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
      Object.assign(host.ctx, { config });
      const rejected = { ...write, name: 'write_probe', args: {} };
      const remaining = { ...read, name: 'read_probe', args: {} };
      const executeRejected = vi.fn();
      const executeRemaining = vi.fn();
      registry.registerTool(
        new MockTool({
          name: rejected.name,
          getDefaultPermission: async () => 'ask',
          getConfirmationDetails: async () => editDetails(),
          execute: executeRejected,
        }),
      );
      const target = new MockTool({
        name: remaining.name,
        shouldDefer: bridged,
        execute: executeRemaining,
        ...(gated
          ? {
              getDefaultPermission: async () => 'ask' as const,
              getConfirmationDetails: async () => editDetails(),
            }
          : {}),
      });
      registry.registerTool(target);
      if (bridged) {
        registry.registerTool(new MockTool({ name: ToolNames.TOOL_CALL }));
        registry.registerTool(new MockTool({ name: ToolNames.TOOL_SEARCH }));
        registry.recordReviewedDeclaration(target);
      }
      const rejectionReason = 'Use a read-only operation.';
      requestPermission.mockImplementation(async () => {
        // Let an ungated sibling finish validation before cancelling the batch.
        if (!gated) await new Promise<void>((resolve) => setImmediate(resolve));
        return {
          outcome,
          _meta: cause
            ? { 'qwen.daemon.permissionCancelReason': cause }
            : { 'qwen-code/rejectionReason': rejectionReason },
        };
      });
      const turn = new AbortController();
      const result = await runOnKernel(
        [
          rejected,
          bridged
            ? {
                ...remaining,
                name: ToolNames.TOOL_CALL,
                args: { name: target.name, arguments: {} },
              }
            : remaining,
        ],
        turn.signal,
      );

      expect(
        result.parts.find((p) => p.functionResponse?.id === remaining.callId)
          ?.functionResponse?.response,
      ).toEqual({
        error: gated
          ? (bridged ? '[tool_call bridge cancelled] ' : '') +
            '[Operation Cancelled] Reason: ' +
            (expected ?? 'Tool call cancelled by user.')
          : '[Operation Cancelled] Reason: Tool call cancelled before execution.',
      });
      const notice =
        expected ??
        `Tool "${rejected.name}" was canceled by the user. Reason: ${rejectionReason}`;
      expect(
        result.parts.find(
          (part) => part.functionResponse?.id === rejected.callId,
        )?.functionResponse?.response,
      ).toEqual({ error: `[Operation Cancelled] Reason: ${notice}` });
      expect(log).toContainEqual([
        'error',
        [rejected.callId, rejected.name, new Error(notice)],
      ]);
      expect(requestPermission).toHaveBeenCalledOnce();
      expect(executeRejected).not.toHaveBeenCalled();
      expect(executeRemaining).not.toHaveBeenCalled();
      expect(turn.signal.aborted).toBe(false);
      expect(result.stopAfterPermissionCancel).toBe(true);
    },
  );

  it.each([
    [undefined, undefined],
    ['Leave the workspace as is.', undefined],
    [undefined, 'timeout'],
    [undefined, 'session_closed'],
  ] as const)(
    'shares the nested cancellation result across Agent card, model and recording (reason: %s, cause: %s)',
    async (rejectionReason, cause) => {
      batch.useRealExecutor = true;
      const config = makeFakeConfig({
        approvalMode: ApprovalMode.DEFAULT,
        chatRecording: false,
        interactive: true,
        cwd: process.cwd(),
        targetDir: process.cwd(),
      });
      const registry = new ToolRegistry(config);
      vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
      vi.spyOn(config, 'getChatRecordingService').mockReturnValue(
        host.ctx.config.getChatRecordingService(),
      );
      Object.assign(host.ctx, { config });

      const agent = {
        ...read,
        name: ToolNames.AGENT,
        args: { subagent_type: 'explore' },
      };
      const eventEmitter = new EventEmitter();
      const respond = vi.fn().mockResolvedValue(undefined);
      const execute = vi.fn(async (signal: AbortSignal) => {
        eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, {
          subagentId: 'child',
          round: 1,
          callId: 'nested_call',
          name: ToolNames.SHELL,
          description: 'Shell permission',
          args: {},
          confirmationDetails: {
            type: 'info',
            title: 'Shell permission',
            prompt: 'Allow shell?',
          },
          respond,
          timestamp: Date.now(),
        });
        await vi.waitFor(() => expect(signal.aborted).toBe(true));
        return {
          llmContent: 'Agent stopped.',
          returnDisplay: 'Agent stopped.',
        };
      });
      const agentTool = new MockTool({ name: agent.name });
      const build = agentTool.build.bind(agentTool);
      vi.spyOn(agentTool, 'build').mockImplementation((args) =>
        Object.assign(build(args), { eventEmitter, execute }),
      );
      registry.registerTool(agentTool);
      const sibling = { ...write, name: 'sibling_probe', args: {} };
      const executeSibling = vi.fn();
      registry.registerTool(
        new MockTool({ name: sibling.name, execute: executeSibling }),
      );

      requestPermission.mockResolvedValue({
        outcome: { outcome: 'cancelled' },
        ...(cause
          ? { _meta: { 'qwen.daemon.permissionCancelReason': cause } }
          : {}),
        ...(rejectionReason === undefined
          ? {}
          : { _meta: { 'qwen-code/rejectionReason': rejectionReason } }),
      });
      const turn = new AbortController();
      const result = await runOnKernel(
        rejectionReason ? [agent, sibling] : [agent],
        turn.signal,
      );
      if (rejectionReason) {
        expect(
          result.parts.find((p) => p.functionResponse?.id === sibling.callId)
            ?.functionResponse?.response,
        ).toEqual({
          error: '[Operation Cancelled] Reason: Tool call cancelled by user.',
        });
        expect(executeSibling).not.toHaveBeenCalled();
      }

      expect(result.stopAfterPermissionCancel).toBe(true);
      expect(turn.signal.aborted).toBe(false);
      expect(execute).toHaveBeenCalledOnce();

      expect(respond).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel, {
        answers: undefined,
        cancelMessage:
          cause === 'timeout'
            ? 'Permission request timed out. Stop and await further instructions; do not retry.'
            : cause === 'session_closed'
              ? 'The session closed during permission approval. Stop and do not retry.'
              : rejectionReason,
      });
      const parentResult = result.parts.find(
        (part) => part.functionResponse?.id === agent.callId,
      );
      expect(parentResult?.functionResponse?.response).toEqual({
        error:
          cause === 'timeout'
            ? '[Operation Cancelled] Reason: Permission request timed out. Stop and await further instructions; do not retry.'
            : cause === 'session_closed'
              ? '[Operation Cancelled] Reason: The session closed during permission approval. Stop and do not retry.'
              : '[Operation Cancelled] Reason: User intentionally cancelled this tool call. Stop and await further instructions; do not retry or work around it.' +
                (rejectionReason === undefined
                  ? ''
                  : '\nRejection reason: ' + rejectionReason),
      });
      const parentCards = log.filter(
        ([kind, payload]) =>
          kind === 'result' &&
          (payload as { callId: string }).callId === agent.callId,
      );
      expect(parentCards).toEqual([
        [
          'result',
          expect.objectContaining({
            callId: agent.callId,
            message: [parentResult],
          }),
        ],
      ]);
      expect(
        recordToolResult.mock.calls.map(([parts]) => parts).flat(),
      ).toContainEqual(parentResult);
    },
  );

  it.each([
    'terminal update',
    'already annotated',
    'managed fallback',
    'timeout',
  ])(
    'keeps the same nested rejection reason in the deadline result and card (%s)',
    async (source) => {
      vi.useFakeTimers();
      if (source === 'managed fallback') {
        host.ctx.config.getSessionExecutionEngine = () => 'managed';
      }
      const turn = new AbortController();
      const rejected = deferred<void>();
      const stalled = deferred<[]>();
      const agent = {
        ...read,
        name: ToolNames.AGENT,
        args: { subagent_type: 'explore' },
      };
      const eventEmitter = new EventEmitter();
      const reason =
        source === 'already annotated'
          ? 'The tool had already completed; its output was discarded. User intentionally cancelled. Stop and await further instructions; do not retry.'
          : 'Leave the workspace as is.';
      requestPermission.mockResolvedValue({
        outcome: { outcome: 'cancelled' },
        _meta:
          source === 'timeout'
            ? { 'qwen.daemon.permissionCancelReason': 'timeout' }
            : { 'qwen-code/rejectionReason': reason },
      });
      batch.execute = async (_requests, signal, hooks) => {
        hooks.beforeLaunch(agent, []);
        hooks.beforeLaunch(write, []);
        batch.options.onToolCallsUpdate([
          {
            status: 'executing',
            request: agent,
            invocation: { ...invocation, eventEmitter },
          },
        ]);
        const cancelled = new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
        eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, {
          subagentId: 'child',
          round: 1,
          callId: 'nested_call',
          name: ToolNames.SHELL,
          description: 'Shell permission',
          args: {},
          confirmationDetails: {
            type: 'info',
            title: 'Shell permission',
            prompt: 'Allow shell?',
          },
          respond: vi.fn().mockResolvedValue(undefined),
          timestamp: Date.now(),
        });
        await cancelled;
        batch.options.onToolCallsUpdate([
          {
            status: 'cancelled',
            request: write,
            response: response(write, {
              responseParts: [
                {
                  functionResponse: {
                    id: write.callId,
                    name: write.name,
                    response: {
                      error:
                        source === 'timeout'
                          ? '[Operation Cancelled] Reason: User intentionally cancelled this tool call. Stop and await further instructions; do not retry or work around it.'
                          : 'Sibling cancelled.',
                    },
                  },
                },
              ],
            }),
          },
        ]);
        if (source === 'managed fallback') {
          batch.options.onToolExecutionSettled(agent.callId, 'success', 10);
          batch.options.onManagedToolExecutionSettled!(agent.callId);
        } else {
          batch.options.onToolCallsUpdate([
            {
              status: 'cancelled',
              request: agent,
              response: response(agent, {
                responseParts: [
                  {
                    functionResponse: {
                      id: agent.callId,
                      name: agent.name,
                      response: {
                        error:
                          '[Operation Cancelled] Reason: The tool had already completed; its output was discarded. User intentionally cancelled. Stop and await further instructions; do not retry.\n\nFailure hook context.' +
                          (source === 'already annotated'
                            ? '\nRejection reason: ' + reason
                            : ''),
                      },
                    },
                  },
                ],
              }),
            },
          ]);
        }
        rejected.resolve();
        return stalled.promise;
      };

      const running = runOnKernel([agent, write], turn.signal);
      try {
        await Promise.race([
          rejected.promise,
          running.then(() => {
            throw new Error(
              'Batch returned before the nested rejection settled',
            );
          }),
        ]);
        turn.abort();
        await vi.advanceTimersByTimeAsync(CANCEL_SETTLEMENT_CAP_MS);
        const result = await running;
        expect(result.stop).toBe('cancelled');
        expect(
          result.parts.find(
            (part) => part.functionResponse?.id === write.callId,
          )?.functionResponse?.response,
        ).toEqual({
          error:
            source === 'timeout'
              ? '[Operation Cancelled] Reason: Permission request timed out. Stop and await further instructions; do not retry.'
              : 'Sibling cancelled.',
        });
        const notice =
          source === 'managed fallback'
            ? 'The turn was cancelled before the tool output was ready. Stop and await further instructions; do not retry.'
            : 'User intentionally cancelled this tool call. Stop and await further instructions; do not retry or work around it.\n\nFailure hook context.';
        const parent = result.parts.find(
          (part) => part.functionResponse?.id === agent.callId,
        );
        expect(parent?.functionResponse?.response).toEqual({
          error:
            source === 'timeout'
              ? '[Operation Cancelled] Reason: Permission request timed out. Stop and await further instructions; do not retry.\n\nFailure hook context.'
              : `[Operation Cancelled] Reason: ${notice}\nRejection reason: ${reason}`,
        });
        expect(
          log.filter(
            ([kind, payload]) =>
              kind === 'result' &&
              (payload as { callId: string }).callId === agent.callId,
          ),
        ).toEqual([
          [
            'result',
            expect.objectContaining({
              callId: agent.callId,
              message: [parent],
            }),
          ],
        ]);
        expect(
          recordToolResult.mock.calls.map(([parts]) => parts).flat(),
        ).toContainEqual(parent);
      } finally {
        turn.abort();
        stalled.resolve([]);
        await running;
        vi.useRealTimers();
      }
    },
  );
});
