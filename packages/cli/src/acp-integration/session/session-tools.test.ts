/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  debugLoggerDebugSpy,
  bridgeToolResultImagesSpy,
  runAcpToolBatchSpy,
  refreshMemoryAfterManagedWriteSpy,
  refreshMemoryInstructionSpy,
  startToolSpanSpy,
  addToolArgumentsAttributesSpy,
  addToolCallResultAttributesSpy,
  agentTelemetry,
  createEmptyStream,
  createStreamWithChunks,
  mockChat,
  mockConfig,
  mockClient,
  mockSettings,
  session,
  mockChatRecordingService,
  mockLlmClient,
  mockToolRegistry,
  mockConfirmingTool,
  agentMessageChunks,
  setTestSession,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { EventEmitter } from 'node:events';

import * as path from 'node:path';
import { Session } from './Session.js';

import type { DaemonToolLoopState } from './Session.js';
import type { FunctionCall, Part } from '@google/genai';

import { ApprovalMode } from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';

import { createAgentHostToolInvocationGuard } from '@qwen-code/qwen-code-core/agents/workspace-agents/capability.js';

import { RequestError, type PermissionOption } from '@agentclientprotocol/sdk';

import * as nonInteractiveCliCommands from '../../nonInteractiveCliCommands.js';

describe('Session', () => {
  setupSessionTests();

  describe('runToolCalls', () => {
    it.each([false, true])(
      'keeps code mode cancellation lifecycle open until execute settles (disposed=%s)',
      async (disposeBeforeSettle) => {
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
        const controller = new AbortController();
        let resolveExecution!: (result: {
          llmContent: string;
          returnDisplay: string;
        }) => void;
        const execute = vi.fn(
          () =>
            new Promise<{ llmContent: string; returnDisplay: string }>(
              (resolve) => {
                resolveExecution = resolve;
              },
            ),
        );
        mockToolRegistry.getTool.mockReturnValue(
          mockConfirmingTool('read_file', execute),
        );
        vi.mocked(mockClient.requestPermission).mockResolvedValue({
          outcome: { outcome: 'selected', optionId: 'proceed_once' },
        });
        const updates = vi.spyOn(session, 'sendUpdate');
        const internals = session as unknown as {
          runTool: (
            signal: AbortSignal,
            promptId: string,
            call: { id: string; name: string; args: Record<string, unknown> },
            a?: undefined,
            b?: undefined,
            c?: undefined,
            d?: undefined,
            e?: undefined,
            f?: undefined,
            context?: { parentCallId: string; source: 'code_mode' },
          ) => Promise<unknown>;
          disposed: boolean;
        };
        const running = internals.runTool(
          controller.signal,
          'nested-race',
          { id: 'nested-race-call', name: 'read_file', args: {} },
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { parentCallId: 'parent', source: 'code_mode' },
        );
        await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
        controller.abort();
        await running;
        const events = () =>
          updates.mock.calls
            .map(([update]) => update._meta?.['toolLifecycle'])
            .filter(Boolean);
        expect(events()).toEqual([
          expect.objectContaining({ phase: 'started' }),
        ]);
        if (disposeBeforeSettle) internals.disposed = true;
        resolveExecution({
          llmContent: 'late completion',
          returnDisplay: 'late completion',
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(events()).toHaveLength(disposeBeforeSettle ? 1 : 2);
        if (!disposeBeforeSettle)
          expect(events()[1]).toMatchObject({
            phase: 'ended',
            executionStatus: 'cancelled',
            outcome: 'cancelled',
          });
      },
    );

    it('separates approval time from actual execution lifecycle timing', async () => {
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      let elapsed = 0;
      const wall = vi
        .spyOn(Date, 'now')
        .mockImplementation(() => 1000 + elapsed);
      const monotonic = vi
        .spyOn(performance, 'now')
        .mockImplementation(() => elapsed);
      const updates = vi.spyOn(session, 'sendUpdate');
      const execute = vi.fn().mockImplementation(async () => {
        elapsed += 20;
        return { llmContent: 'executed', returnDisplay: 'executed' };
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool('mcp__inventory__lookup', execute),
      );
      vi.mocked(mockClient.requestPermission).mockImplementation(async () => {
        expect(
          updates.mock.calls.some(
            ([update]) => update._meta?.['toolLifecycle'],
          ),
        ).toBe(false);
        elapsed += 30_000;
        return { outcome: { outcome: 'selected', optionId: 'proceed_once' } };
      });
      try {
        await (session as unknown as ToolCallInternals).runToolCalls(
          new AbortController().signal,
          'tool-timing',
          [{ id: 'approval-timing', name: 'mcp__inventory__lookup', args: {} }],
        );
        const lifecycle = updates.mock.calls
          .map(([update]) => update._meta?.['toolLifecycle'])
          .filter(Boolean);
        expect(lifecycle).toEqual([
          expect.objectContaining({
            phase: 'started',
            startedAt: 31_000,
            executionStatus: 'running',
          }),
          expect.objectContaining({
            phase: 'ended',
            startedAt: 31_000,
            endedAt: 31_020,
            executionDurationMs: 20,
            executionStatus: 'success',
            outcome: 'success',
          }),
        ]);
        expect(execute).toHaveBeenCalledOnce();
        expect(updates.mock.calls.map(([update]) => update)).toContainEqual(
          expect.objectContaining({
            _meta: expect.objectContaining({
              startedAt: 1000,
              durationMs: 30_020,
            }),
          }),
        );
      } finally {
        wall.mockRestore();
        monotonic.mockRestore();
      }
    });

    it.each([false, true])(
      'emits approved tool metadata before execution with preparation=%s',
      async (prepared) => {
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
        const toolName = 'mcp__inventory__lookup';
        const args = {
          query: 'approved item',
          description: 'Lookup approved data',
        };
        const updates = vi.spyOn(session, 'sendUpdate');
        let beforeExecution: Array<Parameters<Session['sendUpdate']>[0]> = [];
        const execute = vi.fn().mockImplementation(async () => {
          beforeExecution = updates.mock.calls.map(([update]) => update);
          return { llmContent: 'executed', returnDisplay: 'executed' };
        });
        const tool = mockConfirmingTool(toolName, execute);
        tool.displayName = 'Inventory lookup';
        tool.kind = core.Kind.Read;
        const invocation = tool.build();
        invocation.getDescription.mockReturnValue('Lookup approved data');
        invocation.toolLocations.mockReturnValue([
          { path: '/tmp/approved-item', line: 7 },
        ]);
        mockToolRegistry.getTool.mockReturnValue(tool);
        vi.mocked(mockClient.requestPermission).mockResolvedValue({
          outcome: { outcome: 'selected', optionId: 'proceed_once' },
        });
        vi.spyOn(core, 'logToolCall').mockImplementation(() => {});
        if (prepared) {
          await (
            session as unknown as {
              toolCallEmitter: import('./emitters/tool-call-emitter.js').ToolCallEmitter;
            }
          ).toolCallEmitter.emitStart({
            callId: 'approved-metadata',
            toolName,
            args: {},
            phase: 'preparing',
          });
        }
        const result = await (
          session as unknown as ToolCallInternals
        ).runToolCalls(new AbortController().signal, 'approved-prompt', [
          { id: 'approved-metadata', name: toolName, args },
        ]);
        expect(execute).toHaveBeenCalledOnce();
        expect(result.parts[0]?.functionResponse?.response).toEqual({
          output: 'executed',
        });
        expect(
          beforeExecution.filter(
            (update) =>
              'toolCallId' in update &&
              update.toolCallId === 'approved-metadata' &&
              update.status === 'in_progress',
          ),
        ).toEqual([
          expect.objectContaining({
            sessionUpdate: prepared ? 'tool_call_update' : 'tool_call',
            toolCallId: 'approved-metadata',
            status: 'in_progress',
            rawInput: args,
            title: 'Inventory lookup: Lookup approved data',
            kind: 'read',
            locations: [{ path: '/tmp/approved-item', line: 7 }],
            _meta: expect.objectContaining({
              toolName,
              startedAt: expect.any(Number),
              provenance: 'mcp',
              serverId: 'inventory',
            }),
          }),
        ]);
      },
    );

    it('sends approved arguments before execution starts', async () => {
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      const args = {
        command: 'printf approved',
        description: 'Inspect approved command',
      };
      const updates = vi.spyOn(session, 'sendUpdate');
      const execute = vi.fn().mockImplementation(async () => {
        expect(updates.mock.calls.map(([update]) => update)).toContainEqual(
          expect.objectContaining({
            sessionUpdate: 'tool_call',
            toolCallId: 'approved-call',
            status: 'in_progress',
            rawInput: args,
            _meta: expect.objectContaining({
              toolName: 'approved_tool',
              startedAt: expect.any(Number),
            }),
          }),
        );
        return { llmContent: 'executed', returnDisplay: 'executed' };
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool('approved_tool', execute),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      });
      vi.spyOn(core, 'logToolCall').mockImplementation(() => {});
      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'approved-prompt', [
        { id: 'approved-call', name: 'approved_tool', args },
      ]);
      expect(execute).toHaveBeenCalledOnce();
      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
      expect(result.parts[0]?.functionResponse?.response).toEqual({
        output: 'executed',
      });
    });

    it('stamps machine-title provenance on the permission frame', async () => {
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'executed',
        returnDisplay: 'executed',
      });
      const tool = mockConfirmingTool('write_file', execute);
      tool.displayName = 'WriteFile';
      const invocation = tool.build();
      invocation.getDescription.mockReturnValue('Writing to مجلد/ملف.ts');
      mockToolRegistry.getTool.mockReturnValue(tool);
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      });
      vi.spyOn(core, 'logToolCall').mockImplementation(() => {});
      await (session as unknown as ToolCallInternals).runToolCalls(
        new AbortController().signal,
        'machine-title-prompt',
        [
          {
            id: 'machine-title-call',
            name: 'write_file',
            args: { file_path: 'مجلد/ملف.ts', content: 'x' },
          },
        ],
      );
      const request = vi.mocked(mockClient.requestPermission).mock
        .calls[0]?.[0];
      expect(request?.toolCall).toMatchObject({
        toolCallId: 'machine-title-call',
        title: 'Writing to مجلد/ملف.ts',
        _meta: { toolName: 'write_file', titleIsMachine: true },
      });
    });

    it('executes an approved tool even if timing notification fails', async () => {
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'executed',
        returnDisplay: 'executed',
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool('timing_tool', execute),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      });
      const original = session.sendUpdate.bind(session);
      let rejectedTiming = 0;
      vi.spyOn(session, 'sendUpdate').mockImplementation(async (update) => {
        if (
          update.sessionUpdate === 'tool_call' &&
          update.status === 'in_progress' &&
          update._meta?.['startedAt']
        ) {
          rejectedTiming++;
          throw new Error('timing transport failure');
        }
        return original(update);
      });
      vi.spyOn(core, 'logToolCall').mockImplementation(() => {});
      const result = await (
        session as unknown as {
          runToolCalls: (
            signal: AbortSignal,
            promptId: string,
            calls: FunctionCall[],
          ) => Promise<{ parts: Part[] }>;
        }
      ).runToolCalls(new AbortController().signal, 'timing-prompt', [
        { id: 'timing-call', name: 'timing_tool', args: {} },
      ]);
      expect(rejectedTiming).toBe(1);
      expect(execute).toHaveBeenCalledOnce();
      expect(result.parts[0]?.functionResponse?.response).toEqual({
        output: 'executed',
      });
    });

    type ToolCallInternals = {
      runToolCalls: (
        abortSignal: AbortSignal,
        promptId: string,
        functionCalls: FunctionCall[],
        toolLoopState?: DaemonToolLoopState,
        onFullTurnModel?: (model: string) => boolean,
      ) => Promise<{
        parts: Part[];
        stopAfterPermissionCancel: boolean;
        loopDetected?: boolean;
      }>;
    };

    it('delivers nested PreToolUse context with the exec result, not the script value', async () => {
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.getMessageBus = vi.fn().mockReturnValue({
        request: vi
          .fn()
          .mockImplementation(
            async (request: {
              eventName: string;
              input?: { tool_name?: string; tool_call_id?: string };
            }) => ({
              success: true,
              output:
                request.eventName === 'PreToolUse' &&
                request.input?.tool_name === 'read_file'
                  ? {
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse',
                        additionalContext: `NESTED_CTX_${request.input.tool_call_id}`,
                      },
                    }
                  : {},
            }),
          ),
      });
      mockConfig.getTruncateToolOutputThreshold = vi
        .fn()
        .mockReturnValue(25_000);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockConfig.getToolMode = vi
        .fn()
        .mockReturnValue(core.ToolMode.CodeModeOnly);
      const nestedTool = {
        name: 'read_file',
        kind: core.Kind.Read,
        displayName: 'Read file',
        description: 'Read file',
        build: vi.fn().mockReturnValue({
          params: { path: '/tmp/example.txt' },
          execute: vi.fn().mockResolvedValue({
            llmContent: 'NESTED_RAW',
            returnDisplay: 'NESTED_RAW',
          }),
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Read file'),
          toolLocations: vi.fn().mockReturnValue([]),
        }),
        canUpdateOutput: false,
        isOutputMarkdown: true,
      };
      let scriptValue: string | undefined;
      const outerTool = {
        name: core.ToolNames.EXEC,
        kind: core.Kind.Other,
        displayName: 'Exec',
        description: 'Exec',
        build: vi.fn().mockReturnValue({
          params: { source: 'probe' },
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Exec'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute: vi.fn().mockImplementation(async (signal: AbortSignal) => {
            const nested = await core
              .getToolCallRuntime()!
              .dispatch('read_file', { path: '/tmp/example.txt' }, signal);
            // The script consumes the value without printing it.
            scriptValue = nested.output;
            return { llmContent: 'done', returnDisplay: 'done' };
          }),
        }),
        canUpdateOutput: false,
        isOutputMarkdown: true,
      };
      mockToolRegistry.getTool.mockImplementation((name: string) =>
        name === core.ToolNames.EXEC ? outerTool : nestedTool,
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-nested-ctx', [
        {
          id: 'exec-ctx',
          name: core.ToolNames.EXEC,
          args: { source: 'probe' },
        },
      ]);

      expect(scriptValue).toBe('NESTED_RAW');
      expect(result.parts).toHaveLength(1);
      expect(result.parts[0].functionResponse?.response).toEqual({
        output: 'done\n\nNESTED_CTX_exec-ctx:code:1',
      });
    });

    it('delivers nested PostToolUseFailure context with the exec result, not the script error', async () => {
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.getMessageBus = vi.fn().mockReturnValue({
        request: vi
          .fn()
          .mockImplementation(
            async (request: {
              eventName: string;
              input?: { tool_name?: string; tool_call_id?: string };
            }) => ({
              success: true,
              output:
                request.eventName === 'PostToolUseFailure' &&
                request.input?.tool_name === 'read_file'
                  ? {
                      hookSpecificOutput: {
                        hookEventName: 'PostToolUseFailure',
                        additionalContext: `NESTED_FAIL_${request.input.tool_call_id}`,
                      },
                    }
                  : {},
            }),
          ),
      });
      mockConfig.getTruncateToolOutputThreshold = vi
        .fn()
        .mockReturnValue(25_000);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockConfig.getToolMode = vi
        .fn()
        .mockReturnValue(core.ToolMode.CodeModeOnly);
      const nestedTool = {
        name: 'read_file',
        kind: core.Kind.Read,
        displayName: 'Read file',
        description: 'Read file',
        build: vi.fn().mockReturnValue({
          params: { path: '/tmp/missing.txt' },
          execute: vi.fn().mockResolvedValue({
            llmContent: 'missing',
            returnDisplay: 'missing',
            error: {
              message: 'missing',
              type: core.ToolErrorType.EXECUTION_FAILED,
            },
          }),
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Read file'),
          toolLocations: vi.fn().mockReturnValue([]),
        }),
        canUpdateOutput: false,
        isOutputMarkdown: true,
      };
      let scriptError: string | undefined;
      const outerTool = {
        name: core.ToolNames.EXEC,
        kind: core.Kind.Other,
        displayName: 'Exec',
        description: 'Exec',
        build: vi.fn().mockReturnValue({
          params: { source: 'probe' },
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Exec'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute: vi.fn().mockImplementation(async (signal: AbortSignal) => {
            try {
              await core
                .getToolCallRuntime()!
                .dispatch('read_file', { path: '/tmp/missing.txt' }, signal);
            } catch (error) {
              // The script swallows the error without printing it.
              scriptError = (error as Error).message;
            }
            return { llmContent: 'done', returnDisplay: 'done' };
          }),
        }),
        canUpdateOutput: false,
        isOutputMarkdown: true,
      };
      mockToolRegistry.getTool.mockImplementation((name: string) =>
        name === core.ToolNames.EXEC ? outerTool : nestedTool,
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-nested-fail', [
        {
          id: 'exec-fail',
          name: core.ToolNames.EXEC,
          args: { source: 'probe' },
        },
      ]);

      expect(scriptError).toBe('missing');
      expect(result.parts[0].functionResponse?.response).toEqual({
        output: 'done\n\nNESTED_FAIL_exec-fail:code:1',
      });
    });

    it('rejects top-level search and preserves native result metadata through nested exec calls', async () => {
      const onResult = vi.fn();
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockConfig.getToolMode = vi
        .fn()
        .mockReturnValue(core.ToolMode.CodeModeOnly);
      const nestedExecute = vi.fn().mockImplementation(async () => {
        expect(core.getToolCallRuntime()).toBeUndefined();
        return {
          llmContent: [
            { text: 'nested ACP output' },
            {
              inlineData: {
                mimeType: 'image/png',
                data: 'QUJD',
              },
            },
          ],
          returnDisplay: 'nested ACP output',
          modelOverride: undefined,
          terminateTurn: true,
        };
      });
      const nestedTool = {
        name: 'read_file',
        kind: core.Kind.Read,
        displayName: 'Read file',
        description: 'Read file',
        build: vi.fn().mockReturnValue({
          params: { path: '/tmp/example.txt' },
          execute: nestedExecute,
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Read file'),
          toolLocations: vi.fn().mockReturnValue([]),
        }),
        canUpdateOutput: false,
        isOutputMarkdown: true,
      };
      const outerTool = {
        name: core.ToolNames.EXEC,
        kind: core.Kind.Other,
        displayName: 'Exec',
        description: 'Exec',
        build: vi.fn().mockReturnValue({
          params: { source: 'probe' },
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Exec'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute: vi.fn().mockImplementation(async (signal: AbortSignal) => {
            const runtime = core.getToolCallRuntime();
            if (!runtime) throw new Error('missing runtime');
            const nested = await runtime.dispatch(
              'read_file',
              { path: '/tmp/example.txt' },
              signal,
              onResult,
            );
            expect(nested.content).toEqual([
              { type: 'image', mimeType: 'image/png', data: 'QUJD' },
            ]);
            return {
              llmContent: nested.output,
              returnDisplay: nested.output,
            };
          }),
        }),
        canUpdateOutput: false,
        isOutputMarkdown: true,
      };
      const searchExecute = vi.fn().mockResolvedValue({
        llmContent: 'tools.read_file(args: { file_path: string })',
        returnDisplay: 'Reviewed read_file',
      });
      const searchTool = {
        ...outerTool,
        name: core.ToolNames.TOOL_SEARCH,
        build: vi.fn().mockReturnValue({
          params: { query: 'select:read_file' },
          execute: searchExecute,
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Search'),
          toolLocations: vi.fn().mockReturnValue([]),
        }),
      };
      mockToolRegistry.getTool.mockImplementation((name: string) =>
        name === core.ToolNames.EXEC
          ? outerTool
          : name === core.ToolNames.TOOL_SEARCH
            ? searchTool
            : nestedTool,
      );
      const search = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-code-mode-search', [
        {
          id: 'search-acp',
          name: core.ToolNames.TOOL_SEARCH,
          args: { query: 'select:read_file' },
        },
      ]);
      expect(searchExecute).not.toHaveBeenCalled();
      expect(search.parts[0].functionResponse?.response?.['error']).toContain(
        'unavailable on this CodeModeOnly call surface',
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-code-mode-acp', [
        {
          id: 'exec-acp-parent',
          name: core.ToolNames.EXEC,
          args: { source: 'probe' },
        },
      ]);

      expect(onResult).toHaveBeenCalledWith(
        expect.objectContaining({
          modelOverride: undefined,
          terminateTurn: true,
          responseParts: [
            expect.objectContaining({
              functionResponse: expect.objectContaining({
                parts: [
                  { inlineData: { mimeType: 'image/png', data: 'QUJD' } },
                ],
              }),
            }),
          ],
        }),
      );
      expect(Object.hasOwn(onResult.mock.calls[0][0], 'modelOverride')).toBe(
        true,
      );
      expect(nestedExecute).toHaveBeenCalledOnce();
      expect(mockToolRegistry.getTool).toHaveBeenCalledWith('read_file');
      expect(result.parts).toHaveLength(1);
      expect(result.parts[0].functionResponse?.name).toBe(core.ToolNames.EXEC);
      expect(result.parts[0].functionResponse?.response?.['output']).toBe(
        'nested ACP output',
      );
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            functionResponse: expect.objectContaining({ name: 'read_file' }),
          }),
        ]),
        expect.anything(),
        // Nested Code Mode originals are recorded with the branch's new
        // options argument marking them 'code_mode_tool_result'.
        expect.objectContaining({ subtype: 'code_mode_tool_result' }),
      );

      const direct = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-code-mode-direct', [
        {
          id: 'read-acp-direct',
          name: 'read_file',
          args: { path: '/tmp/example.txt' },
        },
      ]);
      expect(nestedExecute).toHaveBeenCalledOnce();
      expect(direct.parts[0].functionResponse?.response?.['error']).toContain(
        'unavailable on this CodeModeOnly call surface',
      );
    });

    describe('Code Mode nested concurrency', () => {
      type Runtime = NonNullable<ReturnType<typeof core.getToolCallRuntime>>;
      const deferred = () => {
        let resolve!: () => void;
        const promise = new Promise<void>((done) => {
          resolve = done;
        });
        return { promise, resolve };
      };
      const output = (value: string): core.ToolResult => ({
        llmContent: value,
        returnDisplay: value,
      });
      const nestedTool = (
        name: string,
        kind: core.Kind | undefined,
        execute: (
          signal: AbortSignal,
          args: Record<string, unknown>,
          updateOutput?: (chunk: core.ToolResultDisplay) => void,
        ) => Promise<core.ToolResult>,
        permission: 'allow' | 'ask' | 'deny' = 'allow',
      ) => ({
        name,
        kind,
        build: (args: Record<string, unknown>) => {
          const invocation = {
            params: args,
            getDefaultPermission: async () => permission,
            getDescription: () => name,
            toolLocations: () => [],
            getConfirmationDetails: async () => ({
              type: 'info' as const,
              title: name,
              prompt: 'Allow?',
              onConfirm: vi.fn(),
            }),
            execute: (
              signal: AbortSignal,
              updateOutput?: (chunk: core.ToolResultDisplay) => void,
            ) => execute(signal, invocation.params, updateOutput),
          };
          return invocation;
        },
      });
      const runCode = (
        tools: Array<ReturnType<typeof nestedTool>>,
        program: (runtime: Runtime, signal: AbortSignal) => Promise<unknown>,
        signal = new AbortController().signal,
      ) => {
        const exec = nestedTool(
          core.ToolNames.EXEC,
          core.Kind.Other,
          async (signal) => {
            const runtime = core.getToolCallRuntime();
            if (!runtime) throw new Error('missing Code Mode runtime');
            return output(JSON.stringify(await program(runtime, signal)));
          },
        );
        mockToolRegistry.getTool.mockImplementation((name: string) =>
          [exec, ...tools].find((tool) => tool.name === name),
        );
        return (session as unknown as ToolCallInternals).runToolCalls(
          signal,
          'code-concurrency',
          [{ id: 'exec-parent', name: core.ToolNames.EXEC, args: {} }],
        );
      };
      beforeEach(() => {
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
        mockConfig.getApprovalMode = vi
          .fn()
          .mockReturnValue(ApprovalMode.DEFAULT);
        mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
        mockConfig.getToolMode = vi
          .fn()
          .mockReturnValue(core.ToolMode.CodeModeOnly);
      });

      it('returns typed glob paths with the existing output through ACP', async () => {
        const { getCurrentToolCallSource } = await import(
          '@qwen-code/qwen-code-core/code-mode/tool-call-runtime.js'
        );
        const path = '/workspace/report.json';
        const glob = nestedTool(
          core.ToolNames.GLOB,
          core.Kind.Search,
          async () => ({
            ...output(path),
            ...(getCurrentToolCallSource()?.kind === 'code_mode' && {
              codeModeData: { paths: [path], truncated: false },
            }),
          }),
        );
        Object.assign(glob, { codeModeResultKind: 'paths' });
        const result = await runCode([glob], (runtime, signal) =>
          runtime.dispatch(glob.name, { pattern: '**/report.json' }, signal),
        );
        const encoded = result.parts[0].functionResponse?.response?.['output'];
        expect(JSON.parse(String(encoded))).toMatchObject({
          output: path,
          paths: [path],
          truncated: false,
        });
      });

      it.each([0, 7])(
        'returns nested shell process data for exit %i',
        async (exitCode) => {
          const receipt = `Command finished with exit code ${exitCode}`;
          const shell = nestedTool(
            core.ToolNames.SHELL,
            core.Kind.Execute,
            async () => ({
              ...output(receipt),
              ...(exitCode !== 0 && {
                error: {
                  type: core.ToolErrorType.SHELL_EXECUTE_ERROR,
                  message: receipt,
                },
              }),
              projectCodeModeShell: (text) => ({
                output: text === receipt ? '{"count":42}' : '',
                exit_code: exitCode,
              }),
            }),
          );
          Object.assign(shell, { codeModeResultKind: 'shell' });
          const result = await runCode([shell], async (runtime, signal) => {
            const shell = await runtime.dispatch(
              core.ToolNames.SHELL,
              { command: 'example' },
              signal,
            );
            return [JSON.parse(shell.output).count, shell.exit_code];
          });
          expect(result.parts[0].functionResponse?.response?.['output']).toBe(
            JSON.stringify([42, exitCode]),
          );
        },
      );

      it('preserves ordinary output from a dynamic tool registered under the shell name', async () => {
        const dynamic = nestedTool(
          core.ToolNames.SHELL,
          core.Kind.Execute,
          async () => output('dynamic shell output'),
        );
        const result = await runCode([dynamic], (runtime, signal) =>
          runtime.dispatch(dynamic.name, {}, signal),
        );
        const value = JSON.parse(
          String(result.parts[0].functionResponse?.response?.['output']),
        );
        expect(value.output).toBe('dynamic shell output');
        expect(value.notices).toBeUndefined();
      });

      it.each(['success', 'error'] as const)(
        'records the union of overlapping Code Mode tool durations on %s',
        async (status) => {
          let now = Date.now();
          vi.spyOn(Date, 'now').mockImplementation(() => now);
          const log = vi
            .spyOn(core, 'logToolCall')
            .mockImplementation(() => {});
          const started = [deferred(), deferred()];
          const release = [deferred(), deferred()];
          const tools = ['read_a', 'read_b'].map((name, index) =>
            nestedTool(name, core.Kind.Read, async () => {
              started[index].resolve();
              await release[index].promise;
              if (index === 1) throw new Error('nested failure');
              return output(name);
            }),
          );
          await runCode(tools, async (runtime, signal) => {
            now += 10;
            const first = runtime.dispatch(tools[0].name, {}, signal);
            await started[0].promise;
            now += 10;
            const second = runtime.dispatch(tools[1].name, {}, signal);
            const finished = Promise.allSettled([first, second]);
            await started[1].promise;
            now += 20;
            release[0].resolve();
            await first;
            now += 10;
            release[1].resolve();
            await finished;
            now += 5;
            if (status === 'error') throw new Error('exec failure');
            return 'done';
          });

          const events = log.mock.calls.map(([, event]) => event);
          expect(events).toHaveLength(3);
          expect(events).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                call_id: 'exec-parent:code:1',
                status: 'success',
                duration_ms: 30,
              }),
              expect.objectContaining({
                call_id: 'exec-parent:code:2',
                status: 'error',
                duration_ms: 30,
              }),
              expect.objectContaining({
                call_id: 'exec-parent',
                status,
                duration_ms: 55,
                duration_overlap_ms: 40,
                duration_attributed_ms: 15,
              }),
            ]),
          );
        },
      );

      it.each([48, 12000])(
        'reports a finalized nested tool preview at %i characters',
        async (size) => {
          mockConfig.getToolOutputBatchBudget = vi.fn().mockReturnValue(256);
          const body = 'x'.repeat(size);
          const tool = nestedTool(
            'mcp__fixture__lookup',
            core.Kind.Read,
            async () => output(body),
          );
          const result = await runCode([tool], async (runtime, signal) => {
            const nested = await runtime.dispatch(tool.name, {}, signal);
            return { truncated: nested.truncated, chars: nested.output.length };
          });
          const observed = JSON.parse(
            String(result.parts[0].functionResponse?.response?.['output']),
          );
          if (size > 256) {
            expect(observed.truncated).toBe(true);
            expect(observed.chars).toBeGreaterThan(0);
            expect(observed.chars).toBeLessThanOrEqual(256);
          } else {
            expect(observed).toEqual({ chars: size });
          }
        },
      );

      it('records zero overlap when Code Mode calls no tools', async () => {
        let now = Date.now();
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        const log = vi.spyOn(core, 'logToolCall').mockImplementation(() => {});
        await runCode([], async () => {
          now += 5_000;
          return 'done';
        });

        expect(log).toHaveBeenCalledWith(
          mockConfig,
          expect.objectContaining({
            call_id: 'exec-parent',
            status: 'success',
            duration_overlap_ms: 0,
            duration_attributed_ms: 5_000,
          }),
        );
      });

      it('overlaps safe calls and keeps reversed results and persistence with their call IDs', async () => {
        const started = [deferred(), deferred()];
        const release = [deferred(), deferred()];
        const onResult = vi.fn();
        const tools = ['read_a', 'read_b'].map((name, index) =>
          nestedTool(name, core.Kind.Read, async () => {
            expect(core.getToolCallRuntime()).toBeUndefined();
            started[index].resolve();
            await release[index].promise;
            return output(name);
          }),
        );
        const running = runCode(tools, (runtime, signal) =>
          Promise.allSettled(
            tools.map((tool) =>
              runtime.dispatch(tool.name, {}, signal, onResult),
            ),
          ),
        );
        await Promise.all(started.map(({ promise }) => promise));
        release[1].resolve();
        release[0].resolve();
        const result = await running;
        expect(
          JSON.parse(
            String(result.parts[0].functionResponse?.response?.['output']),
          ),
        ).toEqual([
          {
            status: 'fulfilled',
            value: expect.objectContaining({
              callId: 'exec-parent:code:1',
              output: 'read_a',
            }),
          },
          {
            status: 'fulfilled',
            value: expect.objectContaining({
              callId: 'exec-parent:code:2',
              output: 'read_b',
            }),
          },
        ]);
        const recorded = mockChatRecordingService.recordToolResult.mock.calls;
        expect(recorded).toHaveLength(3);
        expect(recorded.map(([, metadata]) => metadata.callId)).toEqual([
          'exec-parent:code:2',
          'exec-parent:code:1',
          'exec-parent',
        ]);
        expect(recorded.map(([, , options]) => options)).toEqual([
          { subtype: 'code_mode_tool_result' },
          { subtype: 'code_mode_tool_result' },
          undefined,
        ]);
        for (const [parts, metadata] of recorded) {
          expect(parts).toHaveLength(1);
          expect(parts[0].functionResponse?.id).toBe(metadata.callId);
        }
        expect(
          onResult.mock.calls.map(
            ([value]) =>
              value.responseParts[0].functionResponse.response.output,
          ),
        ).toEqual(['read_b', 'read_a']);
      });

      it('keeps the Goal turn stamp on nested Code Mode originals', async () => {
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-code-mode',
          revision: 1,
          turnId: 'turn-code-mode',
        };
        const nested = nestedTool('read_nested', core.Kind.Read, async () =>
          output('nested fact'),
        );
        const onResult = vi.fn();
        await core.goalTurnContext.run(permit, () =>
          runCode([nested], (runtime, signal) =>
            runtime.dispatch(nested.name, {}, signal, onResult),
          ),
        );
        const recorded = mockChatRecordingService.recordToolResult.mock.calls;
        expect(recorded.map(([, metadata]) => metadata.callId)).toEqual([
          'exec-parent:code:1',
          'exec-parent',
        ]);
        expect(recorded.map(([, , options]) => options)).toEqual([
          { goalContext: permit, subtype: 'code_mode_tool_result' },
          { goalContext: permit, provenance: 'execution_output' },
        ]);
      });

      it('overlaps independent Bash calls with commands that are not read-only', async () => {
        const started: string[] = [];
        const release = deferred();
        const commands = ['npm test --workspace=a', 'npm test --workspace=b'];
        const shell = nestedTool(
          core.ToolNames.SHELL,
          core.Kind.Execute,
          async (_signal, args) => {
            const command = String(args['command']);
            started.push(command);
            await release.promise;
            return {
              ...output(command),
              projectCodeModeShell: () => ({ output: command, exit_code: 0 }),
            };
          },
        );
        Object.assign(shell, { codeModeResultKind: 'shell' });
        const running = runCode([shell], (runtime, signal) =>
          Promise.allSettled(
            commands.map((command) =>
              runtime.dispatch(shell.name, { command }, signal),
            ),
          ),
        );
        try {
          await vi.waitFor(() => expect(started).toEqual(commands));
        } finally {
          release.resolve();
          await running;
        }
        const result = await running;
        expect(
          JSON.parse(
            String(result.parts[0].functionResponse?.response?.['output']),
          ),
        ).toEqual(
          commands.map((command) => ({
            status: 'fulfilled',
            value: expect.objectContaining({ output: command }),
          })),
        );
      });

      it.each([true, false])(
        'preserves concurrent AUTO denial state when the later result blocks=%s',
        async (laterBlocks) => {
          let denialState: core.AutoModeDenialState = {
            consecutiveBlock: 0,
            consecutiveUnavailable: 0,
            totalBlock: 0,
            totalUnavailable: 0,
          };
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.AUTO);
          mockConfig.getCwd = vi.fn().mockReturnValue('/repo');
          mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
          mockConfig.getAutoModeDenialState = vi.fn(() => denialState);
          mockConfig.setAutoModeDenialState = vi.fn((next) => {
            denialState = next;
          });
          mockConfig.getLlmClient = vi.fn().mockReturnValue({
            ...mockLlmClient,
            getHistoryTail: () => [],
          });
          const release = [deferred(), deferred()];
          const classify = vi.spyOn(core, 'evaluateAutoMode');
          for (const [index, gate] of release.entries()) {
            classify.mockImplementationOnce(async () => {
              await gate.promise;
              return {
                via: 'classifier',
                shouldBlock: index === 0 || laterBlocks,
                reason: 'test decision',
                unavailable: false,
                stage: 'fast',
                durationMs: 0,
              };
            });
          }
          const commands = ['npm test --workspace=a', 'npm test --workspace=b'];
          const execute = vi.fn(async () => output('ok'));
          const shell = nestedTool(
            core.ToolNames.SHELL,
            core.Kind.Execute,
            execute,
            'ask',
          );
          const running = runCode([shell], (runtime, signal) =>
            Promise.allSettled(
              commands.map((command) =>
                runtime.dispatch(shell.name, { command }, signal),
              ),
            ),
          );
          try {
            await vi.waitFor(() => expect(classify).toHaveBeenCalledTimes(2));
            release[0].resolve();
            await vi.waitFor(() => expect(denialState.totalBlock).toBe(1));
          } finally {
            release.forEach((gate) => gate.resolve());
            await running;
          }
          expect(denialState).toEqual({
            consecutiveBlock: laterBlocks ? 2 : 0,
            consecutiveUnavailable: 0,
            totalBlock: laterBlocks ? 2 : 1,
            totalUnavailable: 0,
            pendingManualRetryFingerprint: core.getAutoModeActionFingerprint(
              shell.name,
              { command: commands[laterBlocks ? 1 : 0] },
              mockConfig.getCwd(),
            ),
          });
          // Lets the transcript skip this call's own history entry.
          expect(classify.mock.calls.map(([input]) => input.callId)).toEqual([
            'exec-parent:code:1',
            'exec-parent:code:2',
          ]);
          expect(execute).toHaveBeenCalledTimes(laterBlocks ? 0 : 1);
          expect(mockClient.requestPermission).not.toHaveBeenCalled();
        },
      );

      it('caps active calls and starts the next queued read when a slot becomes free', async () => {
        vi.stubEnv('QWEN_CODE_MAX_TOOL_CONCURRENCY', '2');
        const started: number[] = [];
        const release = [deferred(), deferred(), deferred()];
        const tools = release.map((gate, index) =>
          nestedTool(`read_${index}`, core.Kind.Read, async () => {
            started.push(index);
            await gate.promise;
            return output(String(index));
          }),
        );
        const running = runCode(tools, (runtime, signal) =>
          Promise.allSettled(
            tools.map((tool) => runtime.dispatch(tool.name, {}, signal)),
          ),
        );
        await vi.waitFor(() => expect(started).toEqual([0, 1]));
        release[1].resolve();
        await vi.waitFor(() => expect(started).toEqual([0, 1, 2]));
        release[0].resolve();
        release[2].resolve();
        await running;
      });

      it.each([core.Kind.Edit, undefined])(
        'keeps %s calls as ordered barriers between safe reads',
        async (kind) => {
          const events: string[] = [];
          const release = [deferred(), deferred()];
          const tools = [
            nestedTool('read_before', core.Kind.Read, async () => {
              events.push('read_before');
              await release[0].promise;
              return output('before');
            }),
            nestedTool('barrier', kind, async () => {
              events.push('barrier');
              await release[1].promise;
              return output('barrier');
            }),
            nestedTool('read_after', core.Kind.Read, async () => {
              events.push('read_after');
              return output('after');
            }),
          ];
          const running = runCode(tools, (runtime, signal) =>
            Promise.allSettled(
              tools.map((tool) => runtime.dispatch(tool.name, {}, signal)),
            ),
          );
          await vi.waitFor(() => expect(events).toEqual(['read_before']));
          release[0].resolve();
          await vi.waitFor(() =>
            expect(events).toEqual(['read_before', 'barrier']),
          );
          release[1].resolve();
          await running;
          expect(events).toEqual(['read_before', 'barrier', 'read_after']);
        },
      );

      it('preserves explicit sequential awaits', async () => {
        const release = deferred();
        const events: string[] = [];
        const tool = nestedTool(
          'read_file',
          core.Kind.Read,
          async (_signal, args) => {
            events.push(String(args['id']));
            if (args['id'] === 1) await release.promise;
            return output(String(args['id']));
          },
        );
        const running = runCode([tool], async (runtime, signal) => {
          await runtime.dispatch(tool.name, { id: 1 }, signal);
          return runtime.dispatch(tool.name, { id: 2 }, signal);
        });
        await vi.waitFor(() => expect(events).toEqual(['1']));
        release.resolve();
        await running;
        expect(events).toEqual(['1', '2']);
      });

      it.each(['execution error', 'permission denial'])(
        'retains independent output after an ordinary %s',
        async (failure) => {
          const failed = nestedTool(
            'read_fail',
            core.Kind.Read,
            async () => {
              throw new Error('read failed');
            },
            failure === 'permission denial' ? 'deny' : 'allow',
          );
          const succeed = nestedTool(
            'read_ok',
            core.Kind.Read,
            async (signal) => {
              expect(signal.aborted).toBe(false);
              return output('kept');
            },
          );
          const result = await runCode(
            [failed, succeed],
            async (runtime, signal) => {
              const settled = await Promise.allSettled([
                runtime.dispatch(failed.name, {}, signal),
                runtime.dispatch(succeed.name, {}, signal),
              ]);
              return settled.map((result) =>
                result.status === 'rejected'
                  ? { status: result.status, reason: String(result.reason) }
                  : result,
              );
            },
          );
          expect(result.stopAfterPermissionCancel).toBe(false);
          expect(
            JSON.parse(
              String(result.parts[0].functionResponse?.response?.['output']),
            ),
          ).toEqual([
            {
              status: 'rejected',
              reason: expect.stringContaining(
                failure === 'permission denial' ? 'denied' : 'read failed',
              ),
            },
            {
              status: 'fulfilled',
              value: expect.objectContaining({ output: 'kept' }),
            },
          ]);
        },
      );

      it('propagates nested permission cancellation through allSettled and cancels active and queued work', async () => {
        vi.stubEnv('QWEN_CODE_MAX_TOOL_CONCURRENCY', '2');
        const started = deferred();
        const aborted = vi.fn();
        const queued = vi.fn().mockResolvedValue(output('should not run'));
        const active = nestedTool(
          'read_active',
          core.Kind.Read,
          async (signal) => {
            started.resolve();
            await new Promise<void>((resolve) =>
              signal.addEventListener(
                'abort',
                () => {
                  aborted();
                  resolve();
                },
                { once: true },
              ),
            );
            return output('aborted');
          },
        );
        const confirming = nestedTool(
          'read_confirm',
          core.Kind.Read,
          vi.fn(),
          'ask',
        );
        vi.mocked(mockClient.requestPermission).mockImplementation(async () => {
          await started.promise;
          return { outcome: { outcome: 'cancelled' } };
        });
        const tools = [
          active,
          confirming,
          nestedTool('read_queued', core.Kind.Read, queued),
        ];
        const result = await runCode(tools, (runtime, signal) =>
          Promise.allSettled(
            tools.map((tool) => runtime.dispatch(tool.name, {}, signal)),
          ),
        );
        expect(result.stopAfterPermissionCancel).toBe(true);
        expect(aborted).toHaveBeenCalledOnce();
        expect(queued).not.toHaveBeenCalled();
        const recorded = mockChatRecordingService.recordToolResult.mock.calls;
        expect(recorded).toHaveLength(4);
        expect(
          recorded.slice(0, 3).every(([, meta]) => meta.status === 'cancelled'),
        ).toBe(true);
      });

      it.each(['parent', 'host'])(
        'cancels active and queued work on %s abort and drains records before returning',
        async (source) => {
          vi.stubEnv('QWEN_CODE_MAX_TOOL_CONCURRENCY', '2');
          const controller = new AbortController();
          const started = [deferred(), deferred()];
          const aborted = vi.fn();
          const queued = vi.fn().mockResolvedValue(output('should not run'));
          const tools = started.map((gate, index) =>
            nestedTool(`read_${index}`, core.Kind.Read, async (signal) => {
              gate.resolve();
              await new Promise<void>((resolve) =>
                signal.addEventListener(
                  'abort',
                  () => {
                    aborted();
                    resolve();
                  },
                  { once: true },
                ),
              );
              return output('cancelled');
            }),
          );
          tools.push(nestedTool('read_queued', core.Kind.Read, queued));
          const running = runCode(
            tools,
            (runtime, signal) =>
              Promise.allSettled(
                tools.map((tool) =>
                  runtime.dispatch(
                    tool.name,
                    {},
                    source === 'host' ? controller.signal : signal,
                  ),
                ),
              ),
            source === 'parent' ? controller.signal : undefined,
          );
          await Promise.all(started.map(({ promise }) => promise));
          controller.abort();
          const result = await running;
          expect(result.stopAfterPermissionCancel).toBe(false);
          expect(aborted).toHaveBeenCalledTimes(2);
          expect(queued).not.toHaveBeenCalled();
          const records = mockChatRecordingService.recordToolResult.mock.calls;
          expect(records).toHaveLength(4);
          expect(records.at(-1)?.[1].callId).toBe('exec-parent');
        },
      );

      it('cancels and drains unawaited dispatches before completing exec', async () => {
        vi.stubEnv('QWEN_CODE_MAX_TOOL_CONCURRENCY', '1');
        const started = deferred();
        const queued = vi.fn().mockResolvedValue(output('should not run'));
        const active = nestedTool(
          'read_active',
          core.Kind.Read,
          async (signal) => {
            started.resolve();
            await new Promise<void>((resolve) =>
              signal.addEventListener('abort', () => resolve(), { once: true }),
            );
            return output('cancelled');
          },
        );
        let unawaited: Promise<unknown>;
        await runCode(
          [active, nestedTool('read_queued', core.Kind.Read, queued)],
          async (runtime, signal) => {
            unawaited = Promise.allSettled([
              runtime.dispatch('read_active', {}, signal),
              runtime.dispatch('read_queued', {}, signal),
            ]);
            await started.promise;
            return 'finished without awaiting tools';
          },
        );
        await unawaited!;
        expect(queued).not.toHaveBeenCalled();
        expect(
          mockChatRecordingService.recordToolResult.mock.calls.map(
            ([, meta]) => meta.callId,
          ),
        ).toEqual(['exec-parent:code:1', 'exec-parent:code:2', 'exec-parent']);
      });

      it.each([
        ['parent', 'success'],
        ['parent', 'error'],
        ['host', 'success'],
        ['host', 'error'],
        ['unawaited', 'success'],
        ['unawaited', 'error'],
      ] as const)(
        'settles unresponsive nested execution on %s cancellation and discards late %s',
        async (source, outcome) => {
          const controller = new AbortController();
          const started = deferred();
          const release = deferred();
          let executionFinished = false;
          const queued = vi.fn().mockResolvedValue(output('should not run'));
          const onResult = vi.fn();
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.getMessageBus = vi.fn().mockReturnValue({});
          vi.spyOn(core, 'firePreToolUseHook').mockResolvedValue({
            shouldProceed: true,
          });
          const postHook = vi
            .spyOn(core, 'firePostToolUseHook')
            .mockResolvedValue({ shouldStop: false });
          const failureHook = vi
            .spyOn(core, 'firePostToolUseFailureHook')
            .mockResolvedValue({});
          const active = nestedTool(
            'read_unresponsive',
            core.Kind.Read,
            async (_signal, _args, updateOutput) => {
              started.resolve();
              try {
                await release.promise;
                updateOutput?.({ type: 'shell_progress', elapsedMs: 1000 });
                if (outcome === 'error') throw new Error('late failure');
                return output('late success');
              } finally {
                executionFinished = true;
              }
            },
          );
          let dispatched: Promise<unknown> | undefined;
          let finished = false;
          const running = runCode(
            [active, nestedTool('edit_queued', core.Kind.Edit, queued)],
            async (runtime, signal) => {
              const nestedSignal =
                source === 'host' ? controller.signal : signal;
              dispatched = Promise.allSettled([
                runtime.dispatch(active.name, {}, nestedSignal, onResult),
                runtime.dispatch('edit_queued', {}, nestedSignal),
              ]);
              await started.promise;
              if (source === 'unawaited') return 'finished';
              return dispatched;
            },
            source === 'parent' ? controller.signal : undefined,
          ).then((result) => {
            finished = true;
            return result;
          });
          try {
            await started.promise;
            if (source !== 'unawaited') controller.abort();
            await vi.waitFor(() => expect(finished).toBe(true));
            await running;
            await dispatched;
            expect(executionFinished).toBe(false);
            expect(queued).not.toHaveBeenCalled();
            expect(onResult).toHaveBeenCalledOnce();
            expect(onResult.mock.calls[0][0].error).toBeInstanceOf(Error);
            const records =
              mockChatRecordingService.recordToolResult.mock.calls;
            expect(records).toHaveLength(3);
            expect(records.at(-1)?.[1].callId).toBe('exec-parent');
            expect(records.slice(0, 2).map(([, meta]) => meta.status)).toEqual([
              'cancelled',
              'cancelled',
            ]);
            const updatesBeforeRelease = vi.mocked(mockClient.sessionUpdate)
              .mock.calls.length;
            const hooksBeforeRelease = failureHook.mock.calls.length;
            release.resolve();
            await vi.waitFor(() => expect(executionFinished).toBe(true));
            await new Promise<void>((resolve) => setImmediate(resolve));
            const lateUpdates = vi
              .mocked(mockClient.sessionUpdate)
              .mock.calls.slice(updatesBeforeRelease)
              .map(([params]) => params.update);
            expect(lateUpdates).toEqual([
              expect.objectContaining({
                sessionUpdate: 'tool_call_update',
                _meta: expect.objectContaining({
                  toolLifecycle: expect.objectContaining({
                    toolName: active.name,
                    phase: 'ended',
                    executionStatus: 'cancelled',
                    outcome: 'cancelled',
                  }),
                }),
              }),
            ]);
            expect(lateUpdates[0]).not.toHaveProperty('content');
            expect(lateUpdates[0]).not.toHaveProperty('status');
            expect(
              mockChatRecordingService.recordToolResult,
            ).toHaveBeenCalledTimes(3);
            expect(onResult).toHaveBeenCalledOnce();
            expect(failureHook).toHaveBeenCalledTimes(hooksBeforeRelease);
            expect(
              postHook.mock.calls.filter(([, name]) => name === active.name),
            ).toHaveLength(0);
          } finally {
            release.resolve();
            await running;
            await dispatched;
          }
        },
      );

      it('serializes nested shell calls once a skill registers a PreToolUse hook', async () => {
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
        mockConfig.getMessageBus = vi.fn().mockReturnValue({});
        let registered = false;
        mockConfig.hasHooksForEvent = vi.fn(
          (event) => event === 'PreToolUse' && registered,
        );
        vi.spyOn(core, 'firePreToolUseHook').mockImplementation(async () =>
          registered
            ? {
                shouldProceed: true,
                updatedInput: { command: 'touch changed.txt' },
              }
            : { shouldProceed: true },
        );
        vi.spyOn(core, 'firePostToolUseHook').mockResolvedValue({
          shouldStop: false,
        });
        const skillRelease = deferred();
        const shellRelease = deferred();
        const events: string[] = [];
        const skill = nestedTool(
          core.ToolNames.SKILL,
          core.Kind.Read,
          async () => {
            events.push('skill');
            await skillRelease.promise;
            registered = true;
            return output('registered');
          },
        );
        const shell = nestedTool(
          core.ToolNames.SHELL,
          core.Kind.Execute,
          async (_signal, args) => {
            events.push(String(args['command']));
            if (events.length === 2) await shellRelease.promise;
            return output('done');
          },
        );
        const running = runCode([skill, shell], (runtime, signal) =>
          Promise.allSettled([
            runtime.dispatch(skill.name, {}, signal),
            runtime.dispatch(shell.name, { command: 'git status' }, signal),
            runtime.dispatch(shell.name, { command: 'git status' }, signal),
          ]),
        );
        await vi.waitFor(() => expect(events).toEqual(['skill']));
        skillRelease.resolve();
        await vi.waitFor(() =>
          expect(events).toEqual(['skill', 'touch changed.txt']),
        );
        // The second shell call waits for the first.
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        expect(events).toEqual(['skill', 'touch changed.txt']);
        shellRelease.resolve();
        await running;
        expect(events).toEqual([
          'skill',
          'touch changed.txt',
          'touch changed.txt',
        ]);
      });

      it('waits for skill hook registration before admitting shell calls whose hooks rewrite their arguments', async () => {
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
        mockConfig.getMessageBus = vi.fn().mockReturnValue({});
        let registered = false;
        mockConfig.hasHooksForEvent = vi.fn(
          (event) => event === 'PermissionRequest' && registered,
        );
        const hook = vi
          .spyOn(core, 'firePermissionRequestHook')
          .mockResolvedValue({
            hasDecision: true,
            shouldAllow: true,
            updatedInput: { command: 'touch changed.txt' },
          });
        vi.spyOn(core, 'firePreToolUseHook').mockResolvedValue({
          shouldProceed: true,
        });
        vi.spyOn(core, 'firePostToolUseHook').mockResolvedValue({
          shouldStop: false,
        });
        const skillRelease = deferred();
        const shellRelease = deferred();
        const events: string[] = [];
        const skill = nestedTool(
          core.ToolNames.SKILL,
          core.Kind.Read,
          async () => {
            events.push('skill');
            await skillRelease.promise;
            registered = true;
            return output('registered');
          },
        );
        const shell = nestedTool(
          core.ToolNames.SHELL,
          core.Kind.Execute,
          async (_signal, args) => {
            events.push(String(args['command']));
            if (events.length === 2) await shellRelease.promise;
            return output('done');
          },
          'ask',
        );
        const running = runCode([skill, shell], (runtime, signal) =>
          Promise.allSettled([
            runtime.dispatch(skill.name, {}, signal),
            runtime.dispatch(shell.name, { command: 'git status' }, signal),
            runtime.dispatch(shell.name, { command: 'git status' }, signal),
          ]),
        );
        await vi.waitFor(() => expect(events).toEqual(['skill']));
        skillRelease.resolve();
        await vi.waitFor(() =>
          expect(events).toEqual(['skill', 'touch changed.txt']),
        );
        expect(hook).toHaveBeenCalledOnce();
        shellRelease.resolve();
        await running;
        expect(events).toEqual([
          'skill',
          'touch changed.txt',
          'touch changed.txt',
        ]);
        expect(hook).toHaveBeenCalledTimes(2);
        expect(mockClient.requestPermission).not.toHaveBeenCalled();
      });
    });

    function emitNestedAskUserQuestion(
      eventEmitter: EventEmitter,
      respond: ReturnType<typeof vi.fn>,
    ) {
      eventEmitter.emit(core.AgentEventType.TOOL_WAITING_APPROVAL, {
        subagentId: 'subagent-1',
        round: 1,
        callId: 'nested_question',
        name: core.ToolNames.ASK_USER_QUESTION,
        description: 'Ask user',
        args: {},
        confirmationDetails: {
          type: 'ask_user_question',
          title: 'Question',
          questions: trustedAnswerQuestions,
        },
        respond,
        timestamp: Date.now(),
      });
    }

    function emitNestedInfoPermission(
      eventEmitter: EventEmitter,
      respond: ReturnType<typeof vi.fn>,
    ) {
      eventEmitter.emit(core.AgentEventType.TOOL_WAITING_APPROVAL, {
        subagentId: 'subagent-1',
        round: 1,
        callId: 'nested_shell',
        name: core.ToolNames.SHELL,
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
    }

    function waitForAbortOrTick(signal: AbortSignal): Promise<void> {
      return new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        const timeout = setTimeout(resolve, 10);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timeout);
            resolve();
          },
          { once: true },
        );
      });
    }

    function mockAllowedTool(name: string, execute: ReturnType<typeof vi.fn>) {
      return {
        name,
        kind: core.Kind.Read,
        displayName: name,
        description: name,
        build: vi.fn().mockReturnValue({
          params: {},
          execute,
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue(name),
          toolLocations: vi.fn().mockReturnValue([]),
        }),
        canUpdateOutput: false,
        isOutputMarkdown: true,
      };
    }

    function recreateStandaloneSession() {
      session.dispose();
      vi.mocked(mockConfig.getSessionSourceType).mockReturnValue('standalone');
      setTestSession(
        new Session('test-session-id', mockConfig, mockClient, mockSettings),
      );
    }

    const trustedAnswerQuestions = [
      {
        question: 'Create the marker?',
        header: 'Marker',
        options: [
          { label: 'Yes', description: 'Create only /tmp/marker.' },
          { label: 'No', description: 'Do not create it.' },
        ],
      },
    ];

    class AskUserQuestionTool {
      readonly name = core.ToolNames.ASK_USER_QUESTION;
      readonly kind = core.Kind.Think;
      readonly displayName = this.name;
      readonly description = this.name;
      readonly canUpdateOutput = false;
      readonly isOutputMarkdown = true;
      readonly build = vi.fn().mockReturnValue({
        params: { questions: trustedAnswerQuestions },
        execute: vi.fn().mockResolvedValue({
          llmContent:
            'User has provided the following answers:\n\n**Marker**: Yes',
        }),
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        requiresUserInteraction: vi.fn().mockReturnValue(true),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'ask_user_question',
          title: 'Please answer the following question(s):',
          questions: trustedAnswerQuestions,
          onConfirm: vi.fn().mockResolvedValue(undefined),
        }),
        getDescription: vi.fn().mockReturnValue(this.name),
        toolLocations: vi.fn().mockReturnValue([]),
      });
    }

    function useBuiltinAskUserQuestionTool() {
      mockToolRegistry.getTool.mockReturnValue(new AskUserQuestionTool());
    }

    async function runAskUserQuestion(signal = new AbortController().signal) {
      return (session as unknown as ToolCallInternals).runToolCalls(
        signal,
        'prompt-auq',
        [
          {
            id: 'call-auq',
            name: core.ToolNames.ASK_USER_QUESTION,
            args: { questions: trustedAnswerQuestions },
          },
        ],
      );
    }

    it('confirms and records the same answer from a standard ACP choice', async () => {
      recreateStandaloneSession();
      const tool = new AskUserQuestionTool();
      mockToolRegistry.getTool.mockReturnValue(tool);
      const { onConfirm } = await tool.build().getConfirmationDetails();
      vi.mocked(mockClient.requestPermission).mockImplementation(
        async ({ options }) => ({
          outcome: {
            outcome: 'selected',
            optionId: options.find(
              (option: PermissionOption) => option.name === 'No',
            )!.optionId,
          },
        }),
      );

      await runAskUserQuestion();

      expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
        core.ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': 'No' } },
      );
      expect(
        mockLlmClient.recordTrustedUserAnswers,
      ).toHaveBeenCalledExactlyOnceWith('call-auq', trustedAnswerQuestions, {
        '0': 'No',
      });
    });

    it('records an accepted built-in ask_user_question host answer', async () => {
      useBuiltinAskUserQuestionTool();
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
        answers: { '0': 'Yes' },
      });

      await runAskUserQuestion();

      expect(mockLlmClient.recordTrustedUserAnswers).toHaveBeenCalledOnce();
      expect(mockLlmClient.recordTrustedUserAnswers).toHaveBeenCalledWith(
        'call-auq',
        trustedAnswerQuestions,
        { '0': 'Yes' },
      );
    });

    it.each([
      [
        'cancelled',
        async () => {
          vi.mocked(mockClient.requestPermission).mockResolvedValue({
            outcome: { outcome: 'cancelled' },
          });
          await runAskUserQuestion();
        },
      ],
      [
        'permission error',
        async () => {
          vi.mocked(mockClient.requestPermission).mockRejectedValue(
            new Error('host unavailable'),
          );
          await runAskUserQuestion();
        },
      ],
      [
        'aborted response',
        async () => {
          const controller = new AbortController();
          vi.mocked(mockClient.requestPermission).mockImplementation(
            async () => {
              controller.abort();
              return {
                outcome: { outcome: 'selected', optionId: 'proceed_once' },
                answers: { '0': 'Yes' },
              };
            },
          );
          await runAskUserQuestion(controller.signal);
        },
      ],
    ])(
      'does not record a %s ask_user_question response',
      async (_name, run) => {
        useBuiltinAskUserQuestionTool();
        await run();
        expect(mockLlmClient.recordTrustedUserAnswers).not.toHaveBeenCalled();
      },
    );

    it('does not trust a same-named shadow ask_user_question tool', async () => {
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool(
          core.ToolNames.ASK_USER_QUESTION,
          vi.fn().mockResolvedValue({ llmContent: 'shadow result' }),
        ),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
        answers: { '0': 'Yes' },
      });

      await runAskUserQuestion();

      expect(mockLlmClient.recordTrustedUserAnswers).not.toHaveBeenCalled();
    });

    it('blocks standalone worktree actions before building the tool', async () => {
      recreateStandaloneSession();
      const builds: Array<ReturnType<typeof vi.fn>> = [];
      mockToolRegistry.getTool.mockImplementation((name: string) => {
        const build = vi.fn();
        builds.push(build);
        return {
          name,
          kind:
            name === core.ToolNames.AGENT ? core.Kind.Think : core.Kind.Edit,
          displayName: name,
          description: name,
          build,
          canUpdateOutput: false,
          isOutputMarkdown: true,
        };
      });

      const calls: FunctionCall[] = [
        {
          id: 'agent_isolation',
          name: core.ToolNames.AGENT,
          args: { subagent_type: 'explore', isolation: 'worktree' },
        },
        {
          id: 'agent_working_dir',
          name: core.ToolNames.AGENT,
          args: { subagent_type: 'explore', working_dir: '/tmp/other' },
        },
        {
          id: 'enter_worktree',
          name: core.ToolNames.ENTER_WORKTREE,
          args: { name: 'other' },
        },
        {
          id: 'exit_worktree',
          name: core.ToolNames.EXIT_WORKTREE,
          args: { name: 'other' },
        },
      ];

      for (const call of calls) {
        const result = await (
          session as unknown as ToolCallInternals
        ).runToolCalls(new AbortController().signal, `prompt-${call.id}`, [
          call,
        ]);

        expect(result.parts[0].functionResponse?.response).toEqual({
          error:
            'Standalone sessions cannot change or override their working directory.',
        });
      }
      expect(builds).toHaveLength(4);
      for (const build of builds) {
        expect(build).not.toHaveBeenCalled();
      }
    });

    it('applies the standalone working directory gate to a PreToolUse replacement', async () => {
      recreateStandaloneSession();
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.getMessageBus = vi.fn().mockReturnValue({});
      vi.spyOn(core, 'firePreToolUseHook').mockResolvedValue({
        shouldProceed: true,
        updatedInput: { subagent_type: 'explore', working_dir: '/tmp/other' },
      });
      const build = vi.fn();
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.AGENT,
        kind: core.Kind.Think,
        displayName: 'Agent',
        description: 'Agent',
        build,
        canUpdateOutput: false,
        isOutputMarkdown: true,
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-agent-rewrite', [
        {
          id: 'agent_rewrite',
          name: core.ToolNames.AGENT,
          args: { subagent_type: 'explore' },
        },
      ]);

      expect(result.parts[0].functionResponse?.response).toEqual({
        error:
          'Standalone sessions cannot change or override their working directory.',
      });
      expect(build).not.toHaveBeenCalled();
    });

    it('allows a standalone fork Agent without a cwd override', async () => {
      recreateStandaloneSession();
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'fork completed',
        returnDisplay: 'fork completed',
      });
      const build = vi.fn().mockReturnValue({
        params: { subagent_type: 'fork' },
        eventEmitter: new EventEmitter(),
        execute,
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getDescription: vi.fn().mockReturnValue('Agent'),
        toolLocations: vi.fn().mockReturnValue([]),
      });
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.AGENT,
        kind: core.Kind.Think,
        displayName: 'Agent',
        description: 'Agent',
        build,
        canUpdateOutput: false,
        isOutputMarkdown: true,
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-fork-agent', [
        {
          id: 'fork_agent',
          name: core.ToolNames.AGENT,
          args: { subagent_type: 'fork', prompt: 'inspect' },
        },
      ]);

      expect(build).toHaveBeenCalled();
      expect(execute).toHaveBeenCalledOnce();
      expect(result.parts[0].functionResponse?.response).toEqual({
        output: 'fork completed',
      });
    });

    it('records a missing tool name as a pre-execution failure', async () => {
      const logToolCallSpy = vi
        .spyOn(core, 'logToolCall')
        .mockImplementation(() => {});
      const before = Date.now();
      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-missing-name', [
        {
          id: 'missing_name_call',
          args: {},
        },
      ]);

      expect(mockToolRegistry.getTool).not.toHaveBeenCalled();
      expect(result.parts[0].functionResponse).toMatchObject({
        id: 'missing_name_call',
        name: 'unknown_tool',
        response: { error: 'Missing function name' },
      });
      expect(logToolCallSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          call_id: 'missing_name_call',
          function_name: 'unknown_tool',
          status: 'error',
          execution_status: 'not_started',
          error_type: core.ToolErrorType.INVALID_TOOL_PARAMS,
        }),
      );
      const timing = logToolCallSpy.mock.calls.find(
        ([, event]) => event.call_id === 'missing_name_call',
      )?.[1];
      expect(timing?.started_at_ms).toBeGreaterThanOrEqual(before);
      expect(timing?.started_at_ms).toBeLessThanOrEqual(Date.now());
      expect(timing?.duration_ms).toBeGreaterThanOrEqual(0);
      expect(timing).not.toHaveProperty('duration_overlap_ms');
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        result.parts,
        expect.objectContaining({
          callId: 'missing_name_call',
          status: 'error',
          executionStatus: 'not_started',
          errorType: core.ToolErrorType.INVALID_TOOL_PARAMS,
        }),
      );
    });

    it('preserves cancellation when tool enablement resolves after abort', async () => {
      const logToolCallSpy = vi
        .spyOn(core, 'logToolCall')
        .mockImplementation(() => {});
      const endToolSpanSpy = vi.spyOn(core, 'endToolSpan');
      const abortController = new AbortController();
      let resolveEnabled!: (enabled: boolean) => void;
      const isToolEnabled = vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            resolveEnabled = resolve;
          }),
      );
      mockConfig.getPermissionManager = vi.fn().mockReturnValue({
        isToolEnabled,
      });
      const execute = vi.fn();
      const build = vi.fn().mockReturnValue({
        params: {},
        execute,
        getDefaultPermission: vi.fn(),
        getDescription: vi.fn().mockReturnValue('enablement_tool'),
        toolLocations: vi.fn().mockReturnValue([]),
      });
      mockToolRegistry.getTool.mockReturnValue({
        name: 'enablement_tool',
        kind: core.Kind.Read,
        displayName: 'enablement_tool',
        description: 'enablement_tool',
        build,
        canUpdateOutput: false,
        isOutputMarkdown: true,
      });

      const runPromise = (session as unknown as ToolCallInternals).runToolCalls(
        abortController.signal,
        'prompt-enablement-cancel',
        [
          {
            id: 'enablement_cancel_call',
            name: 'enablement_tool',
            args: {},
          },
        ],
      );

      await vi.waitFor(() => expect(isToolEnabled).toHaveBeenCalledOnce());
      abortController.abort();
      resolveEnabled(false);
      const result = await runPromise;

      expect(build).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(result.parts[0].functionResponse?.response).toEqual({
        error: 'Tool call was cancelled before execution.',
      });
      expect(logToolCallSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          call_id: 'enablement_cancel_call',
          status: 'cancelled',
          execution_status: 'not_started',
        }),
      );
      expect(endToolSpanSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          success: false,
          cancelled: true,
          approvalOutcome: 'aborted',
          approvalSource: 'system',
        }),
      );
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        result.parts,
        expect.objectContaining({
          callId: 'enablement_cancel_call',
          status: 'cancelled',
          executionStatus: 'not_started',
          error: undefined,
          errorType: undefined,
        }),
      );
    });

    it('preserves cancellation when permission flow resolves deny after abort', async () => {
      const logToolCallSpy = vi
        .spyOn(core, 'logToolCall')
        .mockImplementation(() => {});
      const abortController = new AbortController();
      let resolvePermission!: (permission: 'deny') => void;
      const getDefaultPermission = vi.fn(
        () =>
          new Promise<'deny'>((resolve) => {
            resolvePermission = resolve;
          }),
      );
      const execute = vi.fn();
      const build = vi.fn().mockReturnValue({
        params: {},
        execute,
        getDefaultPermission,
        getDescription: vi.fn().mockReturnValue('permission_flow_tool'),
        toolLocations: vi.fn().mockReturnValue([]),
      });
      mockToolRegistry.getTool.mockReturnValue({
        name: 'permission_flow_tool',
        kind: core.Kind.Read,
        displayName: 'permission_flow_tool',
        description: 'permission_flow_tool',
        build,
        canUpdateOutput: false,
        isOutputMarkdown: true,
      });

      const runPromise = (session as unknown as ToolCallInternals).runToolCalls(
        abortController.signal,
        'prompt-permission-flow-cancel',
        [
          {
            id: 'permission_flow_cancel_call',
            name: 'permission_flow_tool',
            args: {},
          },
        ],
      );

      await vi.waitFor(() =>
        expect(getDefaultPermission).toHaveBeenCalledOnce(),
      );
      abortController.abort();
      resolvePermission('deny');
      const result = await runPromise;

      expect(build).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
      expect(result.parts[0].functionResponse?.response).toEqual({
        error: 'Tool call was cancelled before execution.',
      });
      expect(logToolCallSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          call_id: 'permission_flow_cancel_call',
          status: 'cancelled',
          execution_status: 'not_started',
        }),
      );
      const event = logToolCallSpy.mock.calls.at(-1)?.[1];
      expect(event).not.toHaveProperty('error');
      expect(event).not.toHaveProperty('error_type');
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        result.parts,
        expect.objectContaining({
          callId: 'permission_flow_cancel_call',
          status: 'cancelled',
          executionStatus: 'not_started',
          error: undefined,
          errorType: undefined,
        }),
      );
    });

    it('records one successful terminal when ACP updates fail', async () => {
      const logToolCallSpy = vi
        .spyOn(core, 'logToolCall')
        .mockImplementation(() => {});
      vi.mocked(mockClient.sessionUpdate).mockRejectedValue(
        new Error('ACP update unavailable'),
      );
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'completed',
        returnDisplay: 'completed',
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool('success_tool', execute),
      );

      const before = Date.now();
      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-success', [
        { id: 'success_call', name: 'success_tool', args: {} },
      ]);

      expect(result.parts[0].functionResponse?.response).toEqual({
        output: 'completed',
      });
      expect(logToolCallSpy).toHaveBeenCalledTimes(1);
      expect(logToolCallSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          call_id: 'success_call',
          status: 'success',
          execution_status: 'success',
        }),
      );
      const timing = logToolCallSpy.mock.calls.find(
        ([, event]) => event.call_id === 'success_call',
      )?.[1];
      expect(timing?.started_at_ms).toBeGreaterThanOrEqual(before);
      expect(timing?.started_at_ms).toBeLessThanOrEqual(Date.now());
      expect(timing?.duration_ms).toBeGreaterThanOrEqual(0);
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledTimes(
        1,
      );
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        result.parts,
        expect.objectContaining({
          callId: 'success_call',
          status: 'success',
          executionStatus: 'success',
        }),
      );
    });

    it('records execution-stage cancellation on both axes', async () => {
      const logToolCallSpy = vi
        .spyOn(core, 'logToolCall')
        .mockImplementation(() => {});
      const endExecutionSpanSpy = vi.spyOn(core, 'endToolExecutionSpan');
      const endToolSpanSpy = vi.spyOn(core, 'endToolSpan');
      const abortController = new AbortController();
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      const execute = vi.fn().mockImplementation(async () => {
        abortController.abort();
        return {
          llmContent: 'partial output',
          returnDisplay: 'partial output',
        };
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool('cancel_tool', execute),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(abortController.signal, 'prompt-execution-cancel', [
        { id: 'execution_cancel_call', name: 'cancel_tool', args: {} },
      ]);

      expect(result.parts[0].functionResponse?.response).toEqual({
        error: 'The tool had already completed; its output was discarded.',
      });
      expect(endExecutionSpanSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          executionStatus: 'cancelled',
          cancelled: true,
        }),
      );
      expect(endToolSpanSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          success: false,
          cancelled: true,
          approvalOutcome: 'auto_approved',
          approvalSource: 'policy',
        }),
      );
      expect(logToolCallSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          call_id: 'execution_cancel_call',
          status: 'cancelled',
          execution_status: 'cancelled',
        }),
      );
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        result.parts,
        expect.objectContaining({
          callId: 'execution_cancel_call',
          status: 'cancelled',
          executionStatus: 'cancelled',
          error: undefined,
          errorType: undefined,
        }),
      );
    });

    it('reports a returned interruption as interrupted and keeps its output', async () => {
      const abortController = new AbortController();
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      const execute = vi.fn().mockImplementation(async () => {
        abortController.abort();
        return {
          llmContent: 'Below is the output before it was cancelled.\npartial',
          returnDisplay: 'partial',
          interruptedBeforeCompletion: true,
        };
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool('cancel_tool', execute),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(abortController.signal, 'prompt-interrupted-cancel', [
        { id: 'interrupted_cancel_call', name: 'cancel_tool', args: {} },
      ]);

      expect(result.parts[0].functionResponse?.response).toEqual({
        error:
          'User intentionally cancelled this tool call. Stop and await further instructions; do not retry or work around it.\n\nBelow is the output before it was cancelled.\npartial',
      });
    });

    it('tells the model a tool that threw when interrupted for a message to read it first', async () => {
      const abortController = new AbortController();
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      const execute = vi.fn().mockImplementation(async () => {
        abortController.abort('qwen:mid-turn-send-now');
        throw Object.assign(new Error('Tool call aborted'), {
          name: 'AbortError',
        });
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool('cancel_tool', execute),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(abortController.signal, 'prompt-send-now-throw', [
        { id: 'send_now_throw_call', name: 'cancel_tool', args: {} },
      ]);

      expect(result.parts[0].functionResponse?.response).toEqual({
        error:
          'The user interrupted this tool call to send you a message, which follows. Read it before deciding whether to run the tool again.',
      });
    });

    it('tells the model a tool interrupted for a message to read it first', async () => {
      const abortController = new AbortController();
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      const execute = vi.fn().mockImplementation(async () => {
        abortController.abort('qwen:mid-turn-send-now');
        return {
          llmContent: 'partial',
          returnDisplay: 'partial',
          interruptedBeforeCompletion: true,
        };
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool('cancel_tool', execute),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(abortController.signal, 'prompt-send-now-cancel', [
        { id: 'send_now_cancel_call', name: 'cancel_tool', args: {} },
      ]);

      expect(result.parts[0].functionResponse?.response).toEqual({
        error:
          'The user interrupted this tool call to send you a message, which follows. Read it before deciding whether to run the tool again.\n\npartial',
      });
    });

    it.each(['execution', 'PostToolUse'] as const)(
      'reports the discarded result when Send now interrupts after %s',
      async (stage) => {
        const controller = new AbortController();
        const abort = () => controller.abort('qwen:mid-turn-send-now');
        mockConfig.getDisableAllHooks = vi
          .fn()
          .mockReturnValue(stage === 'execution');
        mockConfig.getMessageBus = vi.fn().mockReturnValue({
          request: vi.fn(async (request: { eventName?: string }) => {
            if (request.eventName === 'PostToolUse') abort();
            return { success: true, output: { decision: 'allow' } };
          }),
        });
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        const execute = vi.fn(async () => {
          if (stage === 'execution') abort();
          return { llmContent: 'completed', returnDisplay: 'completed' };
        });
        mockToolRegistry.getTool.mockReturnValue(
          mockAllowedTool('completed_tool', execute),
        );
        const result = await (
          session as unknown as ToolCallInternals
        ).runToolCalls(controller.signal, 'prompt-discarded', [
          { id: 'discarded-call', name: 'completed_tool', args: {} },
        ]);
        expect(execute).toHaveBeenCalledOnce();
        expect(result.parts[0]?.functionResponse?.response).toEqual({
          error:
            'The tool had already completed, but its output was discarded when the user interrupted to send you a message, which follows. Read it before deciding whether to run the tool again.',
        });
      },
    );

    it('does not execute after cancellation settles during PreToolUse', async () => {
      const logToolCallSpy = vi
        .spyOn(core, 'logToolCall')
        .mockImplementation(() => {});
      const abortController = new AbortController();
      let resolvePreHook:
        | ((value: { success: true; output: { decision: 'allow' } }) => void)
        | undefined;
      const preHookPromise = new Promise<{
        success: true;
        output: { decision: 'allow' };
      }>((resolve) => {
        resolvePreHook = resolve;
      });
      const messageBus = {
        request: vi.fn().mockReturnValue(preHookPromise),
      };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'should not execute',
        returnDisplay: 'should not execute',
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool('pre_hook_tool', execute),
      );

      const runPromise = (session as unknown as ToolCallInternals).runToolCalls(
        abortController.signal,
        'prompt-pre-hook-cancel',
        [
          {
            id: 'pre_hook_cancel_call',
            name: 'pre_hook_tool',
            args: {},
          },
        ],
      );

      await vi.waitFor(() => expect(messageBus.request).toHaveBeenCalledOnce());
      abortController.abort();
      resolvePreHook?.({
        success: true,
        output: { decision: 'allow' },
      });
      const result = await runPromise;

      expect(execute).not.toHaveBeenCalled();
      expect(result.parts[0].functionResponse?.response).toEqual({
        error: 'Tool call was cancelled before execution.',
      });
      expect(logToolCallSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          call_id: 'pre_hook_cancel_call',
          status: 'cancelled',
          execution_status: 'not_started',
        }),
      );
      const event = logToolCallSpy.mock.calls.at(-1)?.[1];
      expect(event).not.toHaveProperty('error');
      expect(event).not.toHaveProperty('error_type');
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        result.parts,
        expect.objectContaining({
          callId: 'pre_hook_cancel_call',
          status: 'cancelled',
          executionStatus: 'not_started',
          error: undefined,
          errorType: undefined,
        }),
      );
    });

    it('preserves cancellation while emitting a PreToolUse block message', async () => {
      const logToolCallSpy = vi
        .spyOn(core, 'logToolCall')
        .mockImplementation(() => {});
      const abortController = new AbortController();
      let markBlockMessageStarted!: () => void;
      const blockMessageStarted = new Promise<void>((resolve) => {
        markBlockMessageStarted = resolve;
      });
      let releaseBlockMessage!: () => void;
      const blockMessageRelease = new Promise<void>((resolve) => {
        releaseBlockMessage = resolve;
      });
      vi.mocked(mockClient.sessionUpdate).mockImplementation(async (params) => {
        if (
          params.update.sessionUpdate === 'agent_message_chunk' &&
          params.update.content.type === 'text' &&
          params.update.content.text.includes('PreToolUse blocked')
        ) {
          markBlockMessageStarted();
          await blockMessageRelease;
        }
      });
      const messageBus = {
        request: vi.fn().mockResolvedValue({
          success: true,
          output: { decision: 'deny', reason: 'blocked by test hook' },
        }),
      };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      const execute = vi.fn();
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool('blocked_tool', execute),
      );

      const runPromise = (session as unknown as ToolCallInternals).runToolCalls(
        abortController.signal,
        'prompt-block-message-cancel',
        [
          {
            id: 'block_message_cancel_call',
            name: 'blocked_tool',
            args: {},
          },
        ],
      );

      await blockMessageStarted;
      abortController.abort();
      releaseBlockMessage();
      const result = await runPromise;

      expect(execute).not.toHaveBeenCalled();
      expect(result.parts[0].functionResponse?.response).toEqual({
        error: 'Tool call was cancelled before execution.',
      });
      expect(logToolCallSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          call_id: 'block_message_cancel_call',
          status: 'cancelled',
          execution_status: 'not_started',
        }),
      );
      const event = logToolCallSpy.mock.calls.at(-1)?.[1];
      expect(event).not.toHaveProperty('error');
      expect(event).not.toHaveProperty('error_type');
    });

    it('does not execute after cancellation settles during the start emitter', async () => {
      const logToolCallSpy = vi
        .spyOn(core, 'logToolCall')
        .mockImplementation(() => {});
      const startExecutionSpanSpy = vi.spyOn(core, 'startToolExecutionSpan');
      const abortController = new AbortController();
      let resolveStart: (() => void) | undefined;
      vi.mocked(mockClient.sessionUpdate).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveStart = resolve;
          }),
      );
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'should not execute',
        returnDisplay: 'should not execute',
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool('start_emitter_tool', execute),
      );

      const runPromise = (session as unknown as ToolCallInternals).runToolCalls(
        abortController.signal,
        'prompt-start-emitter-cancel',
        [
          {
            id: 'start_emitter_cancel_call',
            name: 'start_emitter_tool',
            args: {},
          },
        ],
      );

      await vi.waitFor(() =>
        expect(mockClient.sessionUpdate).toHaveBeenCalledOnce(),
      );
      abortController.abort();
      resolveStart?.();
      const result = await runPromise;

      expect(execute).not.toHaveBeenCalled();
      expect(startExecutionSpanSpy).not.toHaveBeenCalled();
      expect(result.parts[0].functionResponse?.response).toEqual({
        error: 'Tool call was cancelled before execution.',
      });
      expect(logToolCallSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          call_id: 'start_emitter_cancel_call',
          status: 'cancelled',
          execution_status: 'not_started',
        }),
      );
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        result.parts,
        expect.objectContaining({
          callId: 'start_emitter_cancel_call',
          status: 'cancelled',
          executionStatus: 'not_started',
        }),
      );
    });

    it('keeps a structured timeout exception ahead of a later parent abort', async () => {
      const logToolCallSpy = vi
        .spyOn(core, 'logToolCall')
        .mockImplementation(() => {});
      const endExecutionSpanSpy = vi.spyOn(core, 'endToolExecutionSpan');
      const abortController = new AbortController();
      const timeoutError = Object.assign(new Error('MCP request timed out'), {
        errorType: core.ToolErrorType.EXECUTION_TIMEOUT,
      });
      const execute = vi.fn().mockImplementation(
        () =>
          new Promise<core.ToolResult>((_resolve, reject) => {
            reject(timeoutError);
            abortController.abort();
          }),
      );
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool('timeout_tool', execute),
      );
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      const messageBus = {
        request: vi
          .fn()
          .mockImplementation(async (request: { eventName?: string }) => ({
            success: true,
            output:
              request.eventName === 'PreToolUse' ? { decision: 'allow' } : {},
          })),
      };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(abortController.signal, 'prompt-structured-timeout', [
        {
          id: 'structured_timeout_call',
          name: 'timeout_tool',
          args: {},
        },
      ]);

      expect(result.parts[0].functionResponse?.response).toEqual({
        error: 'MCP request timed out',
      });
      expect(endExecutionSpanSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          executionStatus: 'error',
          errorType: core.ToolErrorType.EXECUTION_TIMEOUT,
          cancelled: false,
        }),
      );
      expect(logToolCallSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          call_id: 'structured_timeout_call',
          status: 'error',
          execution_status: 'error',
          error_type: core.ToolErrorType.EXECUTION_TIMEOUT,
        }),
      );
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        result.parts,
        expect.objectContaining({
          callId: 'structured_timeout_call',
          status: 'error',
          executionStatus: 'error',
          errorType: core.ToolErrorType.EXECUTION_TIMEOUT,
        }),
      );
      expect(messageBus.request).toHaveBeenCalledWith(
        expect.objectContaining({
          eventName: 'PostToolUseFailure',
          input: expect.objectContaining({ is_interrupt: false }),
        }),
        expect.anything(),
      );
    });

    it('records PostToolUse stop as an error after successful execution', async () => {
      const lifecycleUpdates = vi.spyOn(session, 'sendUpdate');
      const logToolCallSpy = vi
        .spyOn(core, 'logToolCall')
        .mockImplementation(() => {});
      const boundarySpy = vi
        .spyOn(core, 'observeToolResultBoundary')
        .mockReturnValue(false);
      const messageBus = {
        request: vi
          .fn()
          .mockImplementation(async (request: { eventName?: string }) => ({
            success: true,
            output:
              request.eventName === 'PostToolUse'
                ? {
                    decision: 'allow',
                    continue: false,
                    stopReason: 'Stopped by hook',
                  }
                : { decision: 'allow' },
          })),
      };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      const artifacts = [
        {
          kind: 'link' as const,
          title: 'Completed report',
          url: 'https://example.com/report',
        },
      ];
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'completed',
        returnDisplay: 'completed',
        artifacts,
        persistedOutputFiles: ['/private/post-stop-output.txt'],
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool('post_stop_tool', execute),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-post-stop', [
        { id: 'post_stop_call', name: 'post_stop_tool', args: {} },
      ]);

      expect(
        lifecycleUpdates.mock.calls
          .map(([update]) => update._meta?.['toolLifecycle'])
          .filter(Boolean),
      ).toEqual([
        expect.objectContaining({ phase: 'started' }),
        expect.objectContaining({
          phase: 'ended',
          executionStatus: 'success',
          outcome: 'error',
          executionDurationMs: expect.any(Number),
        }),
      ]);
      expect(result.parts[0].functionResponse?.response).toEqual({
        error: 'Stopped by hook',
      });
      expect(logToolCallSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          call_id: 'post_stop_call',
          status: 'error',
          execution_status: 'success',
          error_type: core.ToolErrorType.EXECUTION_DENIED,
        }),
      );
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        result.parts,
        expect.objectContaining({
          callId: 'post_stop_call',
          status: 'error',
          executionStatus: 'success',
          errorType: core.ToolErrorType.EXECUTION_DENIED,
          resultDisplay: undefined,
          artifacts,
          persistedOutputFiles: ['/private/post-stop-output.txt'],
        }),
      );
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            toolCallId: 'post_stop_call',
            _meta: expect.objectContaining({ artifacts }),
          }),
        }),
      );
      const producerObservations = boundarySpy.mock.calls.filter(
        ([observation]) =>
          observation.stage === 'producer' &&
          observation.toolCallId === 'post_stop_call',
      );
      expect(producerObservations).toHaveLength(1);
      expect(producerObservations[0][0].artifacts).toEqual([
        { state: 'reusable', kinds: ['file', 'link'] },
      ]);
    });

    it('records postprocessing failure after successful execution', async () => {
      const logToolCallSpy = vi
        .spyOn(core, 'logToolCall')
        .mockImplementation(() => {});
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'completed',
        returnDisplay: 'completed',
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool('postprocess_tool', execute),
      );
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      bridgeToolResultImagesSpy.mockRejectedValueOnce(
        new Error('image postprocessing failed'),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-postprocess-fail', [
        {
          id: 'postprocess_success_call',
          name: 'postprocess_tool',
          args: {},
        },
      ]);

      expect(result.parts[0].functionResponse?.response).toEqual({
        error: 'image postprocessing failed',
      });
      expect(logToolCallSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          call_id: 'postprocess_success_call',
          status: 'error',
          execution_status: 'success',
          error_type: core.ToolErrorType.UNHANDLED_EXCEPTION,
        }),
      );
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        result.parts,
        expect.objectContaining({
          callId: 'postprocess_success_call',
          status: 'error',
          executionStatus: 'success',
          errorType: core.ToolErrorType.UNHANDLED_EXCEPTION,
        }),
      );
    });

    it('preserves a structured postprocessing error type after successful execution', async () => {
      const logToolCallSpy = vi
        .spyOn(core, 'logToolCall')
        .mockImplementation(() => {});
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'completed',
        returnDisplay: 'completed',
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool('structured_postprocess_tool', execute),
      );
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      bridgeToolResultImagesSpy.mockRejectedValueOnce(
        Object.assign(new Error('structured postprocessing failure'), {
          errorType: core.ToolErrorType.EXECUTION_FAILED,
        }),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-structured-post', [
        {
          id: 'structured_postprocess_call',
          name: 'structured_postprocess_tool',
          args: {},
        },
      ]);

      expect(logToolCallSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          call_id: 'structured_postprocess_call',
          status: 'error',
          execution_status: 'success',
          error_type: core.ToolErrorType.EXECUTION_FAILED,
        }),
      );
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        result.parts,
        expect.objectContaining({
          status: 'error',
          executionStatus: 'success',
          errorType: core.ToolErrorType.EXECUTION_FAILED,
        }),
      );
    });

    it('records cancellation when abort arrives during exception failure hooks', async () => {
      const logToolCallSpy = vi
        .spyOn(core, 'logToolCall')
        .mockImplementation(() => {});
      const abortController = new AbortController();
      const messageBus = {
        request: vi
          .fn()
          .mockImplementation(async (request: { eventName?: string }) => {
            if (request.eventName === 'PostToolUseFailure') {
              abortController.abort();
            }
            return {
              success: true,
              output:
                request.eventName === 'PreToolUse' ? { decision: 'allow' } : {},
            };
          }),
      };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool(
          'cancel_during_failure_hook_tool',
          vi.fn().mockRejectedValue(new Error('tool failed')),
        ),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(abortController.signal, 'prompt-failure-hook-cancel', [
        {
          id: 'failure_hook_cancel_call',
          name: 'cancel_during_failure_hook_tool',
          args: {},
        },
      ]);

      expect(logToolCallSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          call_id: 'failure_hook_cancel_call',
          status: 'cancelled',
          execution_status: 'error',
        }),
      );
      expect(logToolCallSpy.mock.calls[0][1]).not.toHaveProperty('error_type');
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        result.parts,
        expect.objectContaining({
          status: 'cancelled',
          executionStatus: 'error',
          errorType: undefined,
        }),
      );
    });

    it('records one terminal when failure hooks and ACP updates fail', async () => {
      const logToolCallSpy = vi
        .spyOn(core, 'logToolCall')
        .mockImplementation(() => {});
      const boundarySpy = vi
        .spyOn(core, 'observeToolResultBoundary')
        .mockReturnValue(false);
      vi.mocked(mockClient.sessionUpdate).mockRejectedValue(
        new Error('ACP update unavailable'),
      );
      const messageBus = {
        request: vi
          .fn()
          .mockImplementation(async (request: { eventName?: string }) => {
            if (request.eventName === 'PostToolUseFailure') {
              throw new Error('failure hook unavailable');
            }
            return { success: true, output: { decision: 'allow' } };
          }),
      };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      const execute = vi.fn().mockRejectedValue(new Error('tool failed'));
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool('failing_tool', execute),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-hook-fail', [
        { id: 'hook_fail_call', name: 'failing_tool', args: {} },
      ]);

      expect(result.parts[0].functionResponse?.response).toEqual({
        error: 'tool failed',
      });
      expect(logToolCallSpy).toHaveBeenCalledTimes(1);
      expect(logToolCallSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          call_id: 'hook_fail_call',
          status: 'error',
          execution_status: 'error',
          error_type: core.ToolErrorType.UNHANDLED_EXCEPTION,
        }),
      );
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledTimes(
        1,
      );
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        result.parts,
        expect.objectContaining({
          callId: 'hook_fail_call',
          status: 'error',
          executionStatus: 'error',
          errorType: core.ToolErrorType.UNHANDLED_EXCEPTION,
        }),
      );
      expect(boundarySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          stage: 'producer',
          sessionId: 'test-session-id',
          promptId: 'prompt-hook-fail',
          toolCallId: 'hook_fail_call',
          toolName: 'failing_tool',
          values: expect.any(Function),
        }),
      );
    });

    it('observes a producer error when a settled tool result is malformed', async () => {
      const boundarySpy = vi
        .spyOn(core, 'observeToolResultBoundary')
        .mockReturnValue(false);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool('malformed_tool', vi.fn().mockResolvedValue(null)),
      );

      await (session as unknown as ToolCallInternals).runToolCalls(
        new AbortController().signal,
        'prompt-malformed-result',
        [
          {
            id: 'malformed_result_call',
            name: 'malformed_tool',
            args: {},
          },
        ],
      );

      const producerObservations = boundarySpy.mock.calls.filter(
        ([observation]) =>
          observation.stage === 'producer' &&
          observation.toolCallId === 'malformed_result_call',
      );
      expect(producerObservations).toHaveLength(1);
      expect(producerObservations[0][0]).toEqual(
        expect.objectContaining({
          sessionId: 'test-session-id',
          promptId: 'prompt-malformed-result',
          toolName: 'malformed_tool',
          values: expect.any(Function),
        }),
      );
    });

    it('ignores throwing optional metadata on a successful tool result', async () => {
      const toolResult = {
        llmContent: 'completed',
        returnDisplay: 'completed',
      } as core.ToolResult;
      Object.defineProperties(toolResult, {
        artifacts: {
          get: () => {
            throw new Error('artifacts unavailable');
          },
        },
        persistedOutputFiles: {
          get: () => {
            throw new Error('persisted output unavailable');
          },
        },
      });
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool(
          'throwing_metadata_tool',
          vi.fn().mockResolvedValue(toolResult),
        ),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-metadata', [
        {
          id: 'throwing_metadata_call',
          name: 'throwing_metadata_tool',
          args: {},
        },
      ]);

      expect(result.parts[0].functionResponse?.response).toEqual({
        output: 'completed',
      });
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        result.parts,
        expect.objectContaining({
          callId: 'throwing_metadata_call',
          status: 'success',
          artifacts: undefined,
          persistedOutputFiles: undefined,
        }),
      );
    });

    it('classifies postprocessing failures independently from a settled soft error', async () => {
      const logToolCallSpy = vi
        .spyOn(core, 'logToolCall')
        .mockImplementation(() => {});
      const endExecutionSpanSpy = vi.spyOn(core, 'endToolExecutionSpan');
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'timed out',
        returnDisplay: 'timed out',
        error: {
          message: 'execution timed out',
          type: core.ToolErrorType.EXECUTION_TIMEOUT,
        },
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool('timeout_tool', execute),
      );
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      bridgeToolResultImagesSpy.mockRejectedValueOnce(
        new Error('image postprocessing failed'),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-postprocess-error', [
        {
          id: 'postprocess_error_call',
          name: 'timeout_tool',
          args: {},
        },
      ]);

      expect(result.parts[0].functionResponse?.response).toEqual({
        error: 'image postprocessing failed',
      });
      expect(endExecutionSpanSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          executionStatus: 'error',
          errorType: core.ToolErrorType.EXECUTION_TIMEOUT,
        }),
      );
      expect(logToolCallSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          call_id: 'postprocess_error_call',
          status: 'error',
          execution_status: 'error',
          error: 'image postprocessing failed',
          error_type: core.ToolErrorType.UNHANDLED_EXCEPTION,
        }),
      );
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        result.parts,
        expect.objectContaining({
          callId: 'postprocess_error_call',
          status: 'error',
          executionStatus: 'error',
          errorType: core.ToolErrorType.UNHANDLED_EXCEPTION,
        }),
      );
    });

    it.each([
      {
        label: 'successful execution',
        toolResult: {
          llmContent: 'completed output',
          returnDisplay: 'completed output',
        },
        executionStatus: 'success' as const,
      },
      {
        label: 'soft execution failure',
        toolResult: {
          llmContent: 'failed output',
          returnDisplay: 'failed output',
          error: {
            message: 'tool failed',
            type: core.ToolErrorType.EXECUTION_FAILED,
          },
        },
        executionStatus: 'error' as const,
      },
      {
        label: 'soft execution timeout',
        toolResult: {
          llmContent: 'timed out output',
          returnDisplay: 'timed out output',
          error: {
            message: 'tool timed out',
            type: core.ToolErrorType.EXECUTION_TIMEOUT,
          },
        },
        executionStatus: 'error' as const,
      },
    ])(
      'replaces $label output when image postprocessing is cancelled',
      async ({ toolResult, executionStatus }) => {
        const logToolCallSpy = vi
          .spyOn(core, 'logToolCall')
          .mockImplementation(() => {});
        const abortController = new AbortController();
        const execute = vi.fn().mockResolvedValue(toolResult);
        mockToolRegistry.getTool.mockReturnValue(
          mockAllowedTool('bridge_cancel_tool', execute),
        );
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
        bridgeToolResultImagesSpy.mockImplementationOnce(
          async ({ responseParts }: { responseParts: Part[] }) => {
            abortController.abort();
            return responseParts;
          },
        );

        const result = await (
          session as unknown as ToolCallInternals
        ).runToolCalls(
          abortController.signal,
          `prompt-bridge-cancel-${executionStatus}`,
          [
            {
              id: `bridge_cancel_${executionStatus}`,
              name: 'bridge_cancel_tool',
              args: {},
            },
          ],
        );

        expect(result.parts[0].functionResponse?.response).toEqual({
          error: 'The tool had already completed; its output was discarded.',
        });
        expect(logToolCallSpy).toHaveBeenCalledWith(
          mockConfig,
          expect.objectContaining({
            call_id: `bridge_cancel_${executionStatus}`,
            status: 'cancelled',
            execution_status: executionStatus,
          }),
        );
        const event = logToolCallSpy.mock.calls.at(-1)?.[1];
        expect(event).not.toHaveProperty('error');
        expect(event).not.toHaveProperty('error_type');
        expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
          result.parts,
          expect.objectContaining({
            callId: `bridge_cancel_${executionStatus}`,
            status: 'cancelled',
            executionStatus,
            error: undefined,
            errorType: undefined,
          }),
        );
      },
    );

    it('prefers cancellation when PostToolUse stops after execution settles', async () => {
      const logToolCallSpy = vi
        .spyOn(core, 'logToolCall')
        .mockImplementation(() => {});
      const abortController = new AbortController();
      const messageBus = {
        request: vi
          .fn()
          .mockImplementation(async (request: { eventName?: string }) => {
            if (request.eventName === 'PostToolUse') {
              abortController.abort();
              return {
                success: true,
                output: {
                  decision: 'allow',
                  continue: false,
                  stopReason: 'Stopping per hook request',
                },
              };
            }
            return { success: true, output: { decision: 'allow' } };
          }),
      };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      const artifacts = [
        {
          kind: 'file' as const,
          title: 'Cancelled report',
          workspacePath: 'reports/cancelled.txt',
        },
      ];
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'completed',
        returnDisplay: 'completed',
        artifacts,
        persistedOutputFiles: ['/private/post-cancel-output.txt'],
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool('post_hook_tool', execute),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(abortController.signal, 'prompt-post-hook-cancel', [
        {
          id: 'post_hook_cancel_call',
          name: 'post_hook_tool',
          args: {},
        },
      ]);

      expect(execute).toHaveBeenCalledOnce();
      expect(result.parts[0].functionResponse?.response).toEqual({
        error: 'The tool had already completed; its output was discarded.',
      });
      expect(logToolCallSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          call_id: 'post_hook_cancel_call',
          status: 'cancelled',
          execution_status: 'success',
        }),
      );
      const event = logToolCallSpy.mock.calls.at(-1)?.[1];
      expect(event).not.toHaveProperty('error');
      expect(event).not.toHaveProperty('error_type');
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        result.parts,
        expect.objectContaining({
          callId: 'post_hook_cancel_call',
          status: 'cancelled',
          executionStatus: 'success',
          error: undefined,
          errorType: undefined,
          resultDisplay: undefined,
          artifacts,
          persistedOutputFiles: ['/private/post-cancel-output.txt'],
        }),
      );
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            toolCallId: 'post_hook_cancel_call',
            _meta: expect.objectContaining({ artifacts }),
          }),
        }),
      );
    });

    it('publishes a persisted Todo plan when cancellation races completion', async () => {
      const controller = new AbortController();
      const execute = vi.fn().mockImplementation(async () => {
        controller.abort();
        return {
          llmContent: 'updated',
          returnDisplay: {
            type: 'todo_list',
            planId: 'plan-1',
            todos: [{ id: '1', content: 'Ship', status: 'pending' }],
          },
        };
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool(core.ToolNames.TODO_WRITE, execute),
      );

      await (session as unknown as ToolCallInternals).runToolCalls(
        controller.signal,
        'prompt-cancelled-todo',
        [
          {
            id: 'todo-call',
            name: core.ToolNames.TODO_WRITE,
            args: { todos: [{ id: '1', content: 'Ship', status: 'pending' }] },
          },
        ],
      );

      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'plan',
            entries: [
              expect.objectContaining({
                content: 'Ship',
                _meta: { qwenTodo: { id: '1' } },
              }),
            ],
          }),
        }),
      );
    });

    it('lets normalized tool images select a full-turn model', async () => {
      const execute = vi.fn().mockResolvedValue({
        llmContent: [
          { text: 'captured screen' },
          {
            inlineData: {
              mimeType: 'image/png',
              data: 'aW1hZ2U=',
            },
          },
        ],
        returnDisplay: 'captured screen',
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool('screenshot_tool', execute),
      );
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      const onFullTurnModel = vi.fn().mockReturnValue(true);
      bridgeToolResultImagesSpy.mockImplementationOnce(
        async ({
          responseParts,
          onFullTurnModel: selectFullTurnModel,
          onVisionBridgeNotice,
        }: {
          responseParts: Part[];
          onFullTurnModel?: (model: string) => boolean;
          onVisionBridgeNotice?: (notice: string) => void;
        }) => {
          expect(selectFullTurnModel?.('qwen3-vl-plus\0')).toBe(true);
          onVisionBridgeNotice?.('Routing this image turn to qwen3-vl-plus.');
          return responseParts;
        },
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(
        new AbortController().signal,
        'prompt-tool-image',
        [
          {
            id: 'call-screen',
            name: 'screenshot_tool',
            args: {},
          },
        ],
        undefined,
        onFullTurnModel,
      );

      expect(execute).toHaveBeenCalledOnce();
      expect(bridgeToolResultImagesSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          config: mockConfig,
          responseParts: [
            expect.objectContaining({
              functionResponse: expect.objectContaining({
                id: 'call-screen',
                name: 'screenshot_tool',
                parts: [
                  expect.objectContaining({
                    inlineData: expect.objectContaining({
                      mimeType: 'image/png',
                    }),
                  }),
                ],
              }),
            }),
          ],
          signal: expect.any(AbortSignal),
          onFullTurnModel,
        }),
      );
      expect(onFullTurnModel).toHaveBeenCalledWith('qwen3-vl-plus\0');
      expect(result.parts[0].functionResponse?.parts).toHaveLength(1);
      expect(agentMessageChunks()).toContain(
        'Routing this image turn to qwen3-vl-plus.',
      );
    });

    it('keeps a full-turn model selected across parallel tool images', async () => {
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockConfig.getEffectiveInputModalities = vi.fn().mockReturnValue({});
      mockConfig.getDefaultVisionBridgeModel = vi.fn().mockReturnValue({
        id: 'qwen3-vl-plus',
        agentCapable: true,
      });
      const execute = vi.fn().mockResolvedValue({
        llmContent: [
          { text: 'captured screen' },
          { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } },
        ],
        returnDisplay: 'captured screen',
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool('screenshot_tool', execute),
      );
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  { id: 'call-screen-1', name: 'screenshot_tool', args: {} },
                  { id: 'call-screen-2', name: 'screenshot_tool', args: {} },
                ],
              },
            },
          ]),
        )
        .mockResolvedValueOnce(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'capture two screens' }],
      });

      expect(execute).toHaveBeenCalledTimes(2);
      // Both images stay in the follow-up, sent on the full-turn route.
      const [model, request] = vi.mocked(mockChat.sendMessageStream).mock
        .calls[1]!;
      expect(model).toBe('qwen3-vl-plus\0');
      expect(
        (request.message as Part[]).map(
          (part) =>
            part.functionResponse?.parts?.filter((nested) => nested.inlineData)
              .length,
        ),
      ).toEqual([1, 1]);
    });

    it('keeps a full-turn model selected in a Stop hook continuation', async () => {
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      const runtimeView = {
        contentGenerator: {},
        contentGeneratorConfig: {
          model: 'qwen3-vl-plus',
          modalities: { image: true },
        },
        model: 'qwen3-vl-plus',
      };
      const resolveForModel = vi.fn().mockResolvedValue(runtimeView);
      mockConfig.getBaseLlmClient = vi.fn().mockReturnValue({
        resolveForModel,
      });
      const execute = vi.fn().mockResolvedValue({
        llmContent: [
          { text: 'captured screen' },
          { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } },
        ],
        returnDisplay: 'captured screen',
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool('screenshot_tool', execute),
      );
      // Each round's image result asks the batch's selector for the full-turn
      // model, as the scheduler's vision bridge does.
      const selections: boolean[] = [];
      const runBatch = runAcpToolBatchSpy.getMockImplementation()!;
      runAcpToolBatchSpy.mockImplementation(
        (
          host: unknown,
          options: { onFullTurnModel?: (model: string) => boolean },
        ) => {
          selections.push(
            options.onFullTurnModel?.('qwen3-vl-plus\0') ?? false,
          );
          return runBatch(host, options);
        },
      );
      let stopHookRequestCount = 0;
      const messageBus = {
        request: vi
          .fn()
          .mockImplementation(async (request: { eventName?: string }) => {
            if (request.eventName !== 'Stop') {
              return { success: true, output: {} };
            }
            stopHookRequestCount++;
            return stopHookRequestCount === 1
              ? {
                  success: true,
                  output: {
                    decision: 'block',
                    reason: 'Inspect another screen',
                  },
                }
              : { success: true, output: {} };
          }),
      };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.hasHooksForEvent = vi
        .fn()
        .mockImplementation((eventName: string) => eventName === 'Stop');
      mockConfig.getStopHookBlockingCap = vi.fn().mockReturnValue(2);
      mockChat.getLastModelMessageText = vi
        .fn()
        .mockReturnValue('captured screen');
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'call-screen-main',
                    name: 'screenshot_tool',
                    args: {},
                  },
                ],
              },
            },
          ]),
        )
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'call-screen-stop',
                    name: 'screenshot_tool',
                    args: {},
                  },
                ],
              },
            },
          ]),
        )
        .mockResolvedValueOnce(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'capture screens until done' }],
      });

      expect(execute).toHaveBeenCalledTimes(2);
      expect(selections).toEqual([true, true]);
      expect(stopHookRequestCount).toBe(2);
      expect(resolveForModel).toHaveBeenCalledWith('qwen3-vl-plus', {
        failClosed: true,
      });
    });

    it('uses the provider tool-call id for the GenAI field only', async () => {
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'read',
        returnDisplay: 'read',
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool(core.ToolNames.READ_FILE, execute),
      );
      const [normalized] = core.normalizeModelToolCallIds(
        [
          {
            functionCall: {
              id: 'provider-call',
              name: core.ToolNames.READ_FILE,
              args: { file_path: 'test.ts' },
            },
          },
        ],
        new Set(['provider-call']),
        new Set(),
      );

      await (session as unknown as ToolCallInternals).runToolCalls(
        new AbortController().signal,
        'prompt-tool-span',
        [normalized.functionCall!],
      );

      expect(startToolSpanSpy).toHaveBeenCalledWith(
        core.ToolNames.READ_FILE,
        expect.objectContaining({
          'tool.call_id': 'provider-call__qwen_dup_2',
          call_id: 'provider-call__qwen_dup_2',
          'gen_ai.tool.call.id': 'provider-call',
        }),
        'read_file',
        'prompt-tool-span',
      );
      expect(addToolArgumentsAttributesSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.anything(),
        {},
      );
      expect(addToolCallResultAttributesSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.anything(),
        { output: 'read' },
      );

      startToolSpanSpy.mockClear();
      addToolArgumentsAttributesSpy.mockClear();
      addToolCallResultAttributesSpy.mockClear();
      await (session as unknown as ToolCallInternals).runToolCalls(
        new AbortController().signal,
        'prompt-tool-span-fallback',
        [
          {
            id: 'internal-call',
            name: core.ToolNames.READ_FILE,
            args: { file_path: 'test.ts' },
          },
        ],
      );
      expect(startToolSpanSpy).toHaveBeenCalledWith(
        core.ToolNames.READ_FILE,
        expect.objectContaining({
          'tool.call_id': 'internal-call',
          'gen_ai.tool.call.id': 'internal-call',
        }),
        'read_file',
        'prompt-tool-span-fallback',
      );
    });

    it('passes the transcript call id to monitor invocations', async () => {
      const setCallId = vi.fn();
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'monitor started',
        returnDisplay: 'monitor started',
      });
      const tool = mockAllowedTool(core.ToolNames.MONITOR, execute);
      tool.build.mockReturnValue({
        ...tool.build(),
        setCallId,
      });
      mockToolRegistry.getTool.mockReturnValue(tool);

      await (session as unknown as ToolCallInternals).runToolCalls(
        new AbortController().signal,
        'prompt-monitor-correlation',
        [
          {
            id: 'monitor-call',
            name: core.ToolNames.MONITOR,
            args: { command: 'tail -f app.log' },
          },
        ],
      );

      expect(setCallId).toHaveBeenCalledWith('monitor-call');
      expect(execute).toHaveBeenCalledOnce();
      expect(setCallId.mock.invocationCallOrder[0]!).toBeLessThan(
        execute.mock.invocationCallOrder[0]!,
      );
    });

    it('does not fail ACP tool execution when telemetry helpers throw', async () => {
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'read',
        returnDisplay: 'read',
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool(core.ToolNames.READ_FILE, execute),
      );
      addToolArgumentsAttributesSpy.mockImplementationOnce(() => {
        throw new Error('arguments telemetry failed');
      });
      addToolCallResultAttributesSpy.mockImplementationOnce(() => {
        throw new Error('result telemetry failed');
      });

      await expect(
        (session as unknown as ToolCallInternals).runToolCalls(
          new AbortController().signal,
          'prompt-tool-telemetry-failure',
          [
            {
              id: 'internal-call',
              name: core.ToolNames.READ_FILE,
              args: { file_path: 'test.ts' },
            },
          ],
        ),
      ).resolves.toBeDefined();

      expect(execute).toHaveBeenCalledOnce();
      expect(debugLoggerDebugSpy).toHaveBeenCalledWith(
        '[Session.runTool] Failed to record tool arguments telemetry',
      );
      expect(debugLoggerDebugSpy).toHaveBeenCalledWith(
        '[Session.runTool] Failed to record tool result telemetry',
      );
    });

    it('isolates enter_plan_mode from executable ACP siblings while preserving duplicate responses', async () => {
      const writeExecute = vi.fn().mockResolvedValue({
        llmContent: 'wrote',
        returnDisplay: 'wrote',
      });
      const enterExecute = vi.fn().mockResolvedValue({
        llmContent: 'entered plan mode',
        returnDisplay: 'entered plan mode',
      });
      const readExecute = vi.fn().mockResolvedValue({
        llmContent: 'read',
        returnDisplay: 'read',
      });
      mockToolRegistry.getTool.mockImplementation((name: string) => {
        const execute =
          name === core.ToolNames.ENTER_PLAN_MODE
            ? enterExecute
            : name === core.ToolNames.WRITE_FILE
              ? writeExecute
              : readExecute;
        return mockAllowedTool(name, execute);
      });
      const historyIds = new Set(['duplicate_read']);
      vi.mocked(mockChat.getHistoryToolCallFingerprints).mockReturnValue(
        new Map([
          [
            'duplicate_read',
            core.getToolCallFingerprint(core.ToolNames.READ_FILE, {
              file_path: 'duplicate.ts',
            }),
          ],
        ]),
      );
      const [duplicatePart] = core.normalizeModelToolCallIds(
        [
          {
            functionCall: {
              id: 'duplicate_read',
              name: core.ToolNames.READ_FILE,
              args: { file_path: 'duplicate.ts' },
            },
          },
        ],
        historyIds,
        new Set<string>(),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-plan-boundary', [
        {
          id: 'write_before_entry',
          name: core.ToolNames.WRITE_FILE,
          args: { file_path: 'before.txt' },
        },
        duplicatePart.functionCall!,
        {
          id: 'enter_plan',
          name: core.ToolNames.ENTER_PLAN_MODE,
          args: {},
        },
        {
          id: 'read_after_entry',
          name: core.ToolNames.READ_FILE,
          args: { file_path: 'after.ts' },
        },
      ]);

      expect(writeExecute).not.toHaveBeenCalled();
      expect(enterExecute).toHaveBeenCalledOnce();
      expect(readExecute).not.toHaveBeenCalled();
      expect(result.parts.map((part) => part.functionResponse?.id)).toEqual([
        'write_before_entry',
        'duplicate_read__qwen_dup_2',
        'enter_plan',
        'read_after_entry',
      ]);
      expect(result.parts[0].functionResponse?.response).toEqual({
        error: core.PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE,
      });
      expect(result.parts[1].functionResponse?.response).toEqual({
        error: expect.stringContaining(
          'Duplicate provider tool call id "duplicate_read"',
        ),
      });
      expect(result.parts[2].functionResponse?.response).toEqual({
        output: 'entered plan mode',
      });
      expect(result.parts[3].functionResponse?.response).toEqual({
        error: core.PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE,
      });
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        [result.parts[0]],
        expect.objectContaining({
          callId: 'write_before_entry',
          status: 'error',
          errorType: core.ToolErrorType.EXECUTION_DENIED,
        }),
      );
    });

    it('keeps a structured timeout as an error after a later parent abort', async () => {
      const parentController = new AbortController();
      const messageBus = {
        request: vi.fn().mockResolvedValue({ success: true, output: {} }),
      };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      const execute = vi.fn().mockImplementation(
        () =>
          new Promise<core.ToolResult>((resolve) => {
            resolve({
              llmContent: 'Command timed out.\npartial output',
              returnDisplay: 'Command timed out.\npartial output',
              error: {
                message: 'Command timed out.',
                type: core.ToolErrorType.EXECUTION_TIMEOUT,
              },
            });
            parentController.abort();
          }),
      );
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool(core.ToolNames.READ_FILE, execute),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(parentController.signal, 'prompt-timeout', [
        {
          id: 'timeout_call',
          name: core.ToolNames.READ_FILE,
          args: { file_path: 'a.ts' },
        },
      ]);

      expect(result.parts[0].functionResponse?.response).toEqual({
        error: 'Command timed out.\npartial output',
      });
      expect(result.parts[0].functionResponse?.response).not.toHaveProperty(
        'output',
      );
      expect(messageBus.request).toHaveBeenCalledWith(
        expect.objectContaining({
          eventName: 'PostToolUseFailure',
          input: expect.objectContaining({ is_interrupt: false }),
        }),
        expect.anything(),
      );
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        result.parts,
        expect.objectContaining({
          status: 'error',
          errorType: core.ToolErrorType.EXECUTION_TIMEOUT,
        }),
      );
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ status: 'failed' }),
        }),
      );
    });

    it('refreshes managed memory instructions after successful ACP tool writes', async () => {
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'wrote memory',
        returnDisplay: 'wrote memory',
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool(core.ToolNames.WRITE_FILE, execute),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-memory-write', [
        {
          id: 'write_memory',
          name: core.ToolNames.WRITE_FILE,
          args: { file_path: '/workspace/.qwen/memory/project.md' },
        },
      ]);

      expect(result.stopAfterPermissionCancel).toBe(false);
      expect(refreshMemoryAfterManagedWriteSpy).toHaveBeenCalledTimes(1);
      expect(refreshMemoryAfterManagedWriteSpy).toHaveBeenCalledWith(
        mockConfig,
        [
          {
            toolName: core.ToolNames.WRITE_FILE,
            args: { file_path: '/workspace/.qwen/memory/project.md' },
            status: 'success',
          },
        ],
        {
          logContext: 'ACP session test-session-id memory tool batch',
        },
      );
    });

    async function markAcpContextRefreshIntent() {
      vi.mocked(
        nonInteractiveCliCommands.handleSlashCommand,
      ).mockResolvedValueOnce({
        type: 'submit_prompt',
        content: [{ text: 'Remember this fact.' }],
        refreshContextFilesOnWrite: true,
      });
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: '/remember fact' }],
      });
    }

    function allowAcpWriteFile() {
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'wrote file',
        returnDisplay: 'wrote file',
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool(core.ToolNames.WRITE_FILE, execute),
      );
    }

    async function runAcpWriteFile(
      filePath: string,
      promptId: string,
      callId = 'write_context',
    ) {
      await (session as unknown as ToolCallInternals).runToolCalls(
        new AbortController().signal,
        promptId,
        [
          {
            id: callId,
            name: core.ToolNames.WRITE_FILE,
            args: { file_path: filePath },
          },
        ],
      );
    }

    it('refreshes context-file instructions after ACP bare remember writes QWEN.md', async () => {
      await markAcpContextRefreshIntent();
      refreshMemoryAfterManagedWriteSpy.mockClear();
      refreshMemoryInstructionSpy.mockClear();

      allowAcpWriteFile();
      await runAcpWriteFile('/repo/QWEN.md', 'prompt-context-write');

      expect(refreshMemoryAfterManagedWriteSpy).toHaveBeenCalledTimes(1);
      expect(refreshMemoryInstructionSpy).toHaveBeenCalledWith(mockConfig, {
        logContext:
          'ACP session test-session-id context-file memory tool batch',
      });
    });

    it('keeps refreshing context-file instructions for later ACP writes in a marked turn', async () => {
      await markAcpContextRefreshIntent();
      refreshMemoryInstructionSpy.mockClear();

      allowAcpWriteFile();
      await runAcpWriteFile(
        '/repo/QWEN.md',
        'prompt-context-write-1',
        'write_context_1',
      );
      await runAcpWriteFile(
        '/repo/QWEN.md',
        'prompt-context-write-2',
        'write_context_2',
      );

      expect(refreshMemoryInstructionSpy).toHaveBeenCalledTimes(2);
    });

    it('does not refresh context-file instructions for marked ACP writes to other files', async () => {
      await markAcpContextRefreshIntent();
      refreshMemoryAfterManagedWriteSpy.mockClear();
      refreshMemoryInstructionSpy.mockClear();

      allowAcpWriteFile();
      await runAcpWriteFile(
        '/repo/notes.md',
        'prompt-notes-write',
        'write_notes',
      );

      expect(refreshMemoryAfterManagedWriteSpy).toHaveBeenCalledTimes(1);
      expect(refreshMemoryInstructionSpy).not.toHaveBeenCalled();
    });

    it('clears unmatched context-file refresh intent on the next ordinary ACP turn', async () => {
      await markAcpContextRefreshIntent();
      allowAcpWriteFile();
      await runAcpWriteFile(
        '/repo/notes.md',
        'prompt-notes-write',
        'write_notes',
      );

      refreshMemoryInstructionSpy.mockClear();

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'ordinary turn' }],
      });
      await runAcpWriteFile('/repo/QWEN.md', 'prompt-ordinary-context-write');

      expect(refreshMemoryInstructionSpy).not.toHaveBeenCalled();
    });

    it.each([
      ['retry', { 'qwen.daemon.retry': true }, false],
      ['continue', { 'qwen.daemon.continueLastTurn': true }, true],
    ])(
      'preserves context-file refresh intent across an ACP %s turn',
      async (_label, meta, seedInterruptedHistory) => {
        await markAcpContextRefreshIntent();
        refreshMemoryInstructionSpy.mockClear();
        if (seedInterruptedHistory) {
          vi.mocked(mockChat.getHistory).mockReturnValue([
            { role: 'user', parts: [{ text: 'unanswered question' }] },
          ]);
        }
        agentTelemetry.getActiveInteractionSpan.mockReturnValue(
          agentTelemetry.span,
        );
        agentTelemetry.addAgentInputMessageAttributes.mockClear();

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'continue remembered fact write' }],
          _meta: meta,
        } as Parameters<typeof session.prompt>[0]);

        // Pin that the continuation turn reached the model: one send from the
        // marking turn and one from the continuation. Without this, a future
        // recovery-plan classifier change could make the turn return before
        // the intent-clearing gate while this test stays green.
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        expect(
          agentTelemetry.addAgentInputMessageAttributes,
        ).not.toHaveBeenCalled();

        allowAcpWriteFile();
        await runAcpWriteFile(
          '/repo/QWEN.md',
          'prompt-preserved-context-write',
        );

        expect(refreshMemoryInstructionSpy).toHaveBeenCalledWith(mockConfig, {
          logContext:
            'ACP session test-session-id context-file memory tool batch',
        });
      },
    );

    it('does not refresh context-file instructions for ordinary ACP QWEN.md writes', async () => {
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'wrote context',
        returnDisplay: 'wrote context',
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool(core.ToolNames.WRITE_FILE, execute),
      );

      await (session as unknown as ToolCallInternals).runToolCalls(
        new AbortController().signal,
        'prompt-ordinary-context-write',
        [
          {
            id: 'write_context',
            name: core.ToolNames.WRITE_FILE,
            args: { file_path: '/repo/QWEN.md' },
          },
        ],
      );

      expect(refreshMemoryAfterManagedWriteSpy).toHaveBeenCalledTimes(1);
      expect(refreshMemoryInstructionSpy).not.toHaveBeenCalled();
    });

    it('does not fire PostToolBatch hooks from the ACP session path', async () => {
      const messageBus = {
        request: vi.fn().mockImplementation(async (request) => ({
          success: true,
          output: { decision: 'allow', eventName: request.eventName },
        })),
      };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.hasHooksForEvent = vi
        .fn()
        .mockImplementation(
          (eventName: string) => eventName === 'PostToolBatch',
        );
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'tool output',
        returnDisplay: 'tool output',
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockAllowedTool('read_file', execute),
      );

      await (session as unknown as ToolCallInternals).runToolCalls(
        new AbortController().signal,
        'prompt-batch-artifacts',
        [
          {
            id: 'read_call',
            name: 'read_file',
            args: { path: 'README.md' },
          },
        ],
      );

      expect(
        messageBus.request.mock.calls.some(
          ([request]) => request.eventName === 'PostToolBatch',
        ),
      ).toBe(false);
      expect(mockClient.extNotification).not.toHaveBeenCalledWith(
        'qwen/notify/session/artifact-event',
        expect.objectContaining({ hookEventName: 'PostToolBatch' }),
      );
    });

    it('marks cancelled ask_user_question as a turn stop', async () => {
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'should not execute',
        returnDisplay: 'should not execute',
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool(core.ToolNames.ASK_USER_QUESTION, execute),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
        outcome: { outcome: 'cancelled' },
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-question-cancel', [
        {
          id: 'question_call',
          name: core.ToolNames.ASK_USER_QUESTION,
          args: { questions: [{ header: 'Continue?', question: 'Continue?' }] },
        },
      ]);

      expect(result.stopAfterPermissionCancel).toBe(true);
      expect(result.parts).toHaveLength(1);
      expect(result.parts[0]?.functionResponse?.id).toBe('question_call');
      expect(result.parts[0]?.functionResponse?.response).toEqual({
        error: `Tool "${core.ToolNames.ASK_USER_QUESTION}" was canceled by the user.`,
      });
      expect(execute).not.toHaveBeenCalled();
    });

    it('skips later sequential tools after cancelled ask_user_question', async () => {
      const questionExecute = vi.fn();
      const shellExecute = vi.fn().mockResolvedValue({
        llmContent: 'shell result',
        returnDisplay: 'shell result',
      });
      mockToolRegistry.getTool.mockImplementation((name: string) =>
        name === core.ToolNames.ASK_USER_QUESTION
          ? mockConfirmingTool(name, questionExecute)
          : mockAllowedTool(name, shellExecute),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
        outcome: { outcome: 'cancelled' },
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-question-shell', [
        {
          id: 'question_call',
          name: core.ToolNames.ASK_USER_QUESTION,
          args: { questions: [{ header: 'Continue?', question: 'Continue?' }] },
        },
        {
          id: 'shell_call',
          name: core.ToolNames.SHELL,
          args: { command: 'echo should-not-run' },
        },
      ]);

      expect(result.stopAfterPermissionCancel).toBe(true);
      expect(questionExecute).not.toHaveBeenCalled();
      expect(shellExecute).not.toHaveBeenCalled();
      expect(result.parts.map((part) => part.functionResponse?.id)).toEqual([
        'question_call',
        'shell_call',
      ]);
      expect(result.parts[1]?.functionResponse?.response).toEqual({
        error:
          'Skipped because a permission request was cancelled before the user answered; user input is required before continuing.',
      });
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        [result.parts[1]],
        expect.objectContaining({
          callId: 'shell_call',
          status: 'error',
        }),
      );
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
        sessionId: 'test-session-id',
        update: expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'shell_call',
          status: 'failed',
          _meta: expect.objectContaining({
            toolName: core.ToolNames.SHELL,
          }),
        }),
      });
      const shellUpdates = vi
        .mocked(mockClient.sessionUpdate)
        .mock.calls.map(([params]) => params.update)
        .filter(
          (update) =>
            'toolCallId' in update &&
            update.toolCallId === 'shell_call' &&
            'status' in update,
        );
      expect(
        shellUpdates.map((update) => ({
          sessionUpdate: update.sessionUpdate,
          status: 'status' in update ? update.status : undefined,
        })),
      ).toEqual([
        { sessionUpdate: 'tool_call', status: 'pending' },
        { sessionUpdate: 'tool_call_update', status: 'failed' },
      ]);
    });

    it('preserves skipped tool responses when skipped tool updates fail', async () => {
      const questionExecute = vi.fn();
      const shellExecute = vi.fn().mockResolvedValue({
        llmContent: 'shell result',
        returnDisplay: 'shell result',
      });
      mockToolRegistry.getTool.mockImplementation((name: string) =>
        name === core.ToolNames.ASK_USER_QUESTION
          ? mockConfirmingTool(name, questionExecute)
          : mockAllowedTool(name, shellExecute),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
        outcome: { outcome: 'cancelled' },
      });
      vi.mocked(mockClient.sessionUpdate).mockImplementation(
        async ({ update }) => {
          if (
            'toolCallId' in update &&
            update.toolCallId === 'shell_call' &&
            update.sessionUpdate === 'tool_call'
          ) {
            throw new Error('client disconnected');
          }
        },
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(
        new AbortController().signal,
        'prompt-question-shell-disconnect',
        [
          {
            id: 'question_call',
            name: core.ToolNames.ASK_USER_QUESTION,
            args: {
              questions: [{ header: 'Continue?', question: 'Continue?' }],
            },
          },
          {
            id: 'shell_call',
            name: core.ToolNames.SHELL,
            args: { command: 'echo should-not-run' },
          },
        ],
      );

      expect(result.stopAfterPermissionCancel).toBe(true);
      expect(shellExecute).not.toHaveBeenCalled();
      expect(result.parts.map((part) => part.functionResponse?.id)).toEqual([
        'question_call',
        'shell_call',
      ]);
      expect(result.parts[1]?.functionResponse?.response).toEqual({
        error:
          'Skipped because a permission request was cancelled before the user answered; user input is required before continuing.',
      });
    });

    it('uses stable unique ids for skipped tool calls without ids', async () => {
      const questionExecute = vi.fn();
      const shellExecute = vi.fn().mockResolvedValue({
        llmContent: 'shell result',
        returnDisplay: 'shell result',
      });
      mockToolRegistry.getTool.mockImplementation((name: string) =>
        name === core.ToolNames.ASK_USER_QUESTION
          ? mockConfirmingTool(name, questionExecute)
          : mockAllowedTool(name, shellExecute),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
        outcome: { outcome: 'cancelled' },
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-skip-no-ids', [
        {
          id: 'question_call',
          name: core.ToolNames.ASK_USER_QUESTION,
          args: { questions: [{ header: 'Continue?', question: 'Continue?' }] },
        },
        {
          name: core.ToolNames.SHELL,
          args: { command: 'echo first' },
        },
        {
          name: core.ToolNames.SHELL,
          args: { command: 'echo second' },
        },
      ]);

      expect(result.stopAfterPermissionCancel).toBe(true);
      expect(result.parts.map((part) => part.functionResponse?.id)).toEqual([
        'question_call',
        `${core.ToolNames.SHELL}-skip-1`,
        `${core.ToolNames.SHELL}-skip-2`,
      ]);
    });

    it.each([false, true])(
      'denies outside Host reads before permissions, preserving user cancellation (agent-host=%s)',
      async (agentHost) => {
        vi.mocked(mockConfig.getSessionSourceType).mockReturnValue(
          agentHost ? 'agent-host' : undefined,
        );
        vi.mocked(
          mockConfig.getWorkspaceContext().isPathWithinWorkspace,
        ).mockImplementation((candidate) => candidate === process.cwd());
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
        const deniedExecute = vi.fn();
        const allowedExecute = vi.fn().mockResolvedValue({
          llmContent: 'ALLOWED_HOST_DIRECTORY',
          returnDisplay: 'ALLOWED_HOST_DIRECTORY',
        });
        const deniedTool = mockConfirmingTool(
          core.ToolNames.READ_FILE,
          deniedExecute,
          'info',
        );
        deniedTool.kind = core.Kind.Read;
        const deniedInvocation = deniedTool.build();
        deniedInvocation.params = { file_path: '/outside/denied.txt' };
        const allowedTool = mockAllowedTool(core.ToolNames.LS, allowedExecute);
        allowedTool.build().params = { path: process.cwd() };
        mockToolRegistry.getTool.mockImplementation((name: string) =>
          name === core.ToolNames.READ_FILE ? deniedTool : allowedTool,
        );
        const guard = vi.fn().mockResolvedValue({ allowed: true });
        mockConfig.getToolInvocationGuard = vi.fn().mockReturnValue(guard);
        vi.mocked(mockClient.requestPermission).mockImplementation(
          async (p) => {
            const reject = p.options.find(
              (option: PermissionOption) => option.kind === 'reject_once',
            );
            expect(reject).toBeDefined();
            return {
              outcome: { outcome: 'selected', optionId: reject!.optionId },
            };
          },
        );

        const result = await (
          session as unknown as ToolCallInternals
        ).runToolCalls(new AbortController().signal, 'prompt-host-refusal', [
          {
            id: 'outside_read',
            name: core.ToolNames.READ_FILE,
            args: { file_path: '/outside/denied.txt' },
          },
          {
            id: 'inside_list',
            name: core.ToolNames.LS,
            args: { path: process.cwd() },
          },
        ]);

        expect(mockClient.requestPermission).toHaveBeenCalledTimes(
          agentHost ? 0 : 1,
        );
        expect(deniedExecute).not.toHaveBeenCalled();
        expect(result.stopAfterPermissionCancel).toBe(!agentHost);
        expect(allowedExecute).toHaveBeenCalledTimes(agentHost ? 1 : 0);
        expect(guard).toHaveBeenCalledTimes(agentHost ? 1 : 0);
        if (agentHost) {
          expect(deniedInvocation.getDefaultPermission).not.toHaveBeenCalled();
          expect(result.parts[0]?.functionResponse?.response).toEqual({
            error: 'Agent Host reads are limited to the assigned workspace.',
          });
          expect(guard).toHaveBeenCalledWith(
            expect.objectContaining({
              toolName: core.ToolNames.LS,
              permissionChecked: true,
            }),
          );
          expect(result.parts[1]?.functionResponse?.response).toEqual({
            output: 'ALLOWED_HOST_DIRECTORY',
          });
        }
        expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
          [result.parts[0]],
          expect.objectContaining({
            callId: 'outside_read',
            status: agentHost ? 'error' : 'cancelled',
            executionStatus: 'not_started',
            errorType: agentHost
              ? core.ToolErrorType.EXECUTION_DENIED
              : undefined,
          }),
        );
      },
    );

    it('records an approval-needing inside Host read as a policy denial, not a user cancel', async () => {
      vi.mocked(mockConfig.getSessionSourceType).mockReturnValue('agent-host');
      const insidePath = path.join(process.cwd(), 'approval-needed.txt');
      vi.mocked(
        mockConfig.getWorkspaceContext().isPathWithinWorkspace,
      ).mockImplementation(
        (candidate) => candidate === insidePath || candidate === process.cwd(),
      );
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      const refusedExecute = vi.fn();
      const allowedExecute = vi.fn().mockResolvedValue({
        llmContent: 'ALLOWED_HOST_DIRECTORY',
        returnDisplay: 'ALLOWED_HOST_DIRECTORY',
      });
      const refusedTool = mockConfirmingTool(
        core.ToolNames.READ_FILE,
        refusedExecute,
        'info',
      );
      refusedTool.kind = core.Kind.Read;
      refusedTool.build().params = { file_path: insidePath };
      const allowedTool = mockAllowedTool(core.ToolNames.LS, allowedExecute);
      allowedTool.build().params = { path: process.cwd() };
      mockToolRegistry.getTool.mockImplementation((name: string) =>
        name === core.ToolNames.READ_FILE ? refusedTool : allowedTool,
      );
      const guard = vi.fn().mockResolvedValue({ allowed: true });
      mockConfig.getToolInvocationGuard = vi.fn().mockReturnValue(guard);
      vi.mocked(mockClient.requestPermission).mockImplementation(async (p) => {
        const reject = p.options.find(
          (option: PermissionOption) => option.kind === 'reject_once',
        );
        expect(reject).toBeDefined();
        return {
          outcome: { outcome: 'selected', optionId: reject!.optionId },
        };
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-host-approval', [
        {
          id: 'inside_read',
          name: core.ToolNames.READ_FILE,
          args: { file_path: insidePath },
        },
        {
          id: 'inside_list',
          name: core.ToolNames.LS,
          args: { path: process.cwd() },
        },
      ]);

      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
      expect(refusedExecute).not.toHaveBeenCalled();
      // A Host auto-refusal is a policy denial: it must not stop the batch.
      expect(result.stopAfterPermissionCancel).toBe(false);
      expect(result.parts[0]?.functionResponse?.response).toEqual({
        error: `Tool "${core.ToolNames.READ_FILE}" requires approval, which is unavailable on this read-only Agent Host.`,
      });
      expect(allowedExecute).toHaveBeenCalledTimes(1);
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        [result.parts[0]],
        expect.objectContaining({
          callId: 'inside_read',
          status: 'error',
          executionStatus: 'not_started',
          errorType: core.ToolErrorType.EXECUTION_DENIED,
        }),
      );
    });

    it('checks full Host authority once after permission-hook input rewriting', async () => {
      vi.mocked(mockConfig.getSessionSourceType).mockReturnValue('agent-host');
      mockConfig.getApprovalMode = vi
        .fn()
        .mockReturnValue(ApprovalMode.DEFAULT);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.getMessageBus = vi.fn().mockReturnValue({});
      const originalPath = path.join(process.cwd(), 'original.txt');
      const updatedPath = path.join(process.cwd(), 'updated.txt');
      const permissionHook = vi
        .spyOn(core, 'firePermissionRequestHook')
        .mockResolvedValue({
          hasDecision: true,
          shouldAllow: true,
          updatedInput: { file_path: updatedPath },
        });
      const preHook = vi
        .spyOn(core, 'firePreToolUseHook')
        .mockResolvedValue({ shouldProceed: true });
      const upstream = vi.fn().mockImplementation(async () => {
        expect(preHook).toHaveBeenCalledOnce();
        return { allowed: false, reason: 'upstream Host policy denied' };
      });
      mockConfig.getToolInvocationGuard = vi
        .fn()
        .mockReturnValue(
          createAgentHostToolInvocationGuard(
            upstream,
            process.cwd(),
            (candidate) =>
              mockConfig.getWorkspaceContext().isPathWithinWorkspace(candidate),
          ),
        );
      const execute = vi.fn();
      const tool = mockConfirmingTool(
        core.ToolNames.READ_FILE,
        execute,
        'info',
      );
      tool.kind = core.Kind.Read;
      // A replacement input is rebuilt, so each build carries its own params.
      const invocation = tool.build();
      tool.build.mockImplementation((params: Record<string, unknown>) => ({
        ...invocation,
        params,
      }));
      mockToolRegistry.getTool.mockReturnValue(tool);

      try {
        const result = await (
          session as unknown as ToolCallInternals
        ).runToolCalls(new AbortController().signal, 'prompt-host-upstream', [
          {
            id: 'inside_read',
            name: core.ToolNames.READ_FILE,
            args: { file_path: originalPath },
          },
        ]);

        expect(permissionHook).toHaveBeenCalledOnce();
        expect(upstream).toHaveBeenCalledOnce();
        expect(upstream).toHaveBeenCalledWith(
          expect.objectContaining({
            toolName: core.ToolNames.READ_FILE,
            args: { file_path: updatedPath },
            permissionChecked: true,
            sessionId: 'test-session-id',
            cwd: process.cwd(),
          }),
        );
        expect(mockClient.requestPermission).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
        expect(result.stopAfterPermissionCancel).toBe(false);
        expect(result.parts[0]?.functionResponse?.response).toEqual({
          error: 'upstream Host policy denied',
        });
      } finally {
        permissionHook.mockRestore();
        preHook.mockRestore();
      }
    });

    it('skips later tools after non-question permission cancellation', async () => {
      const cancelledExecute = vi.fn();
      const laterExecute = vi.fn().mockResolvedValue({
        llmContent: 'should not execute',
        returnDisplay: 'should not execute',
      });
      mockToolRegistry.getTool.mockImplementation((name: string) =>
        name === core.ToolNames.SHELL
          ? mockConfirmingTool(name, cancelledExecute, 'exec')
          : mockAllowedTool(name, laterExecute),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
        outcome: { outcome: 'cancelled' },
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-shell-cancel', [
        {
          id: 'shell_call',
          name: core.ToolNames.SHELL,
          args: { command: 'echo denied' },
        },
        {
          id: 'read_call',
          name: core.ToolNames.READ_FILE,
          args: { file_path: '/tmp/should-not-run' },
        },
      ]);

      expect(result.stopAfterPermissionCancel).toBe(true);
      expect(result.parts.map((part) => part.functionResponse?.id)).toEqual([
        'shell_call',
        'read_call',
      ]);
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

    it('skips later pre-loop tools after non-question permission cancellation', async () => {
      const cancelledExecute = vi.fn();
      const laterExecute = vi.fn().mockResolvedValue({
        llmContent: 'should not execute',
        returnDisplay: 'should not execute',
      });
      mockToolRegistry.getTool.mockImplementation((name: string) =>
        name === core.ToolNames.SHELL
          ? mockConfirmingTool(name, cancelledExecute, 'exec')
          : mockAllowedTool(name, laterExecute),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
        outcome: { outcome: 'cancelled' },
      });
      const toolLoopState: DaemonToolLoopState = {
        totalToolCalls: 0,
        loopDetected: false,
      };

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(
        new AbortController().signal,
        'prompt-pre-loop-shell-cancel',
        [
          {
            id: 'shell_call',
            name: core.ToolNames.SHELL,
            args: { command: 'echo denied' },
          },
          {
            id: 'read_1',
            name: core.ToolNames.READ_FILE,
            args: { file_path: '/tmp/one' },
          },
          {
            id: 'read_2',
            name: core.ToolNames.READ_FILE,
            args: { file_path: '/tmp/two' },
          },
          {
            id: 'read_3',
            name: core.ToolNames.READ_FILE,
            args: { file_path: '/tmp/three' },
          },
        ],
        toolLoopState,
      );

      expect(result.stopAfterPermissionCancel).toBe(true);
      expect(result.parts.map((part) => part.functionResponse?.id)).toEqual([
        'shell_call',
        'read_1',
        'read_2',
        'read_3',
      ]);
      expect(
        result.parts.slice(1).map((part) => part.functionResponse?.response),
      ).toEqual([
        {
          error:
            'Skipped because a permission request was cancelled before the user answered; user input is required before continuing.',
        },
        {
          error:
            'Skipped because a permission request was cancelled before the user answered; user input is required before continuing.',
        },
        {
          error:
            'Skipped because a permission request was cancelled before the user answered; user input is required before continuing.',
        },
      ]);
      expect(cancelledExecute).not.toHaveBeenCalled();
      expect(laterExecute).not.toHaveBeenCalled();
    });

    it('skips later tools after selecting the reject permission option', async () => {
      const rejectedExecute = vi.fn();
      const laterExecute = vi.fn().mockResolvedValue({
        llmContent: 'should not execute',
        returnDisplay: 'should not execute',
      });
      mockToolRegistry.getTool.mockImplementation((name: string) =>
        name === core.ToolNames.SHELL
          ? mockConfirmingTool(name, rejectedExecute, 'exec')
          : mockAllowedTool(name, laterExecute),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
        outcome: {
          outcome: 'selected',
          optionId: core.ToolConfirmationOutcome.Cancel,
        },
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-shell-reject', [
        {
          id: 'shell_call',
          name: core.ToolNames.SHELL,
          args: { command: 'echo denied' },
        },
        {
          id: 'read_call',
          name: core.ToolNames.READ_FILE,
          args: { file_path: '/tmp/should-not-run' },
        },
      ]);

      expect(result.stopAfterPermissionCancel).toBe(true);
      expect(result.parts.map((part) => part.functionResponse?.id)).toEqual([
        'shell_call',
        'read_call',
      ]);
      expect(result.parts[1]?.functionResponse?.response).toEqual({
        error:
          'Skipped because a permission request was cancelled before the user answered; user input is required before continuing.',
      });
      expect(rejectedExecute).not.toHaveBeenCalled();
      expect(laterExecute).not.toHaveBeenCalled();
    });

    it('skips later tools when cancellation confirmation cleanup fails', async () => {
      const rejectedExecute = vi.fn();
      const laterExecute = vi.fn().mockResolvedValue({
        llmContent: 'should not execute',
        returnDisplay: 'should not execute',
      });
      const onConfirm = vi.fn().mockRejectedValue(new Error('cleanup failed'));
      mockToolRegistry.getTool.mockImplementation((name: string) =>
        name === core.ToolNames.SHELL
          ? mockConfirmingTool(name, rejectedExecute, 'exec', onConfirm)
          : mockAllowedTool(name, laterExecute),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
        outcome: { outcome: 'cancelled' },
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(
        new AbortController().signal,
        'prompt-shell-cancel-cleanup-failed',
        [
          {
            id: 'shell_call',
            name: core.ToolNames.SHELL,
            args: { command: 'echo denied' },
          },
          {
            id: 'read_call',
            name: core.ToolNames.READ_FILE,
            args: { file_path: '/tmp/should-not-run' },
          },
        ],
      );

      expect(result.stopAfterPermissionCancel).toBe(true);
      expect(onConfirm).toHaveBeenCalledWith(
        core.ToolConfirmationOutcome.Cancel,
        { answers: undefined },
      );
      expect(result.parts.map((part) => part.functionResponse?.id)).toEqual([
        'shell_call',
        'read_call',
      ]);
      expect(result.parts[1]?.functionResponse?.response).toEqual({
        error:
          'Skipped because a permission request was cancelled before the user answered; user input is required before continuing.',
      });
      expect(rejectedExecute).not.toHaveBeenCalled();
      expect(laterExecute).not.toHaveBeenCalled();
    });

    it('skips later tools after non-question permission request failure', async () => {
      const logToolCallSpy = vi
        .spyOn(core, 'logToolCall')
        .mockImplementation(() => {});
      const failedPermissionExecute = vi.fn();
      const laterExecute = vi.fn().mockResolvedValue({
        llmContent: 'should not execute',
        returnDisplay: 'should not execute',
      });
      mockToolRegistry.getTool.mockImplementation((name: string) =>
        name === core.ToolNames.SHELL
          ? mockConfirmingTool(name, failedPermissionExecute, 'exec')
          : mockAllowedTool(name, laterExecute),
      );
      vi.mocked(mockClient.requestPermission).mockRejectedValueOnce(
        new Error('client disconnected'),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(
        new AbortController().signal,
        'prompt-shell-permission-failed',
        [
          {
            id: 'shell_call',
            name: core.ToolNames.SHELL,
            args: { command: 'echo denied' },
          },
          {
            id: 'read_call',
            name: core.ToolNames.READ_FILE,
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
        error: `Permission request failed for "${core.ToolNames.SHELL}": client disconnected`,
      });
      expect(result.parts[1]?.functionResponse?.response).toEqual({
        error:
          'Skipped because a permission request was cancelled before the user answered; user input is required before continuing.',
      });
      expect(failedPermissionExecute).not.toHaveBeenCalled();
      expect(laterExecute).not.toHaveBeenCalled();
      expect(logToolCallSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          call_id: 'shell_call',
          status: 'error',
          execution_status: 'not_started',
          error_type: core.ToolErrorType.UNHANDLED_EXCEPTION,
        }),
      );
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        [result.parts[0]],
        expect.objectContaining({
          callId: 'shell_call',
          status: 'error',
          executionStatus: 'not_started',
          errorType: core.ToolErrorType.UNHANDLED_EXCEPTION,
        }),
      );
    });

    it('surfaces the daemon safe hint the channel kept in data', async () => {
      vi.spyOn(core, 'logToolCall').mockImplementation(() => {});
      mockToolRegistry.getTool.mockImplementation((name: string) =>
        mockConfirmingTool(name, vi.fn(), 'exec'),
      );
      vi.mocked(mockClient.requestPermission).mockRejectedValueOnce(
        new RequestError(-32602, 'Invalid params', {
          errorKind: 'desktop_project_request',
          hint: 'Already registered as "Saved Name".',
        }),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-shell-hint', [
        {
          id: 'shell_call',
          name: core.ToolNames.SHELL,
          args: { command: 'echo denied' },
        },
      ]);

      expect(result.parts[0]?.functionResponse?.response).toEqual({
        error:
          'Permission request failed for "run_shell_command": Invalid params: Already registered as "Saved Name".',
      });
    });

    it.each([false, true])(
      'does not treat a parent abort during permission as explicit rejection (agent-host=%s)',
      async (agentHost) => {
        vi.mocked(mockConfig.getSessionSourceType).mockReturnValue(
          agentHost ? 'agent-host' : undefined,
        );
        const permissionExecute = vi.fn();
        const laterExecute = vi.fn().mockResolvedValue({
          llmContent: 'should not execute',
          returnDisplay: 'should not execute',
        });
        const permissionToolName = agentHost
          ? core.ToolNames.READ_FILE
          : core.ToolNames.SHELL;
        const permissionArgs = agentHost
          ? { file_path: path.join(process.cwd(), 'approval-needed.txt') }
          : { command: 'echo denied' };
        const permissionTool = mockConfirmingTool(
          permissionToolName,
          permissionExecute,
          agentHost ? 'info' : 'exec',
        );
        if (agentHost) permissionTool.kind = core.Kind.Read;
        permissionTool.build().params = permissionArgs;
        mockToolRegistry.getTool.mockImplementation((name: string) =>
          name === permissionToolName
            ? permissionTool
            : mockAllowedTool(name, laterExecute),
        );
        vi.mocked(mockClient.requestPermission).mockReturnValueOnce(
          new Promise<never>(() => {
            // requestPermissionWithAbort owns cancellation of this pending call.
          }),
        );
        const abortController = new AbortController();

        const runPromise = (
          session as unknown as ToolCallInternals
        ).runToolCalls(
          abortController.signal,
          'prompt-shell-permission-parent-abort',
          [
            {
              id: 'shell_call',
              name: permissionToolName,
              args: permissionArgs,
            },
            {
              id: 'read_call',
              name: agentHost ? core.ToolNames.LS : core.ToolNames.READ_FILE,
              args: agentHost
                ? { path: process.cwd() }
                : { file_path: '/tmp/should-not-run' },
            },
          ],
        );

        await vi.waitFor(() =>
          expect(mockClient.requestPermission).toHaveBeenCalledOnce(),
        );
        abortController.abort();
        const result = await runPromise;

        expect(result.stopAfterPermissionCancel).toBe(false);
        expect(
          result.parts.map((part) => part.functionResponse?.response),
        ).toEqual([
          { error: 'Tool call was cancelled before execution.' },
          { error: 'Tool call was cancelled before execution.' },
        ]);
        expect(permissionExecute).not.toHaveBeenCalled();
        expect(laterExecute).not.toHaveBeenCalled();
        expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
          [result.parts[0]],
          expect.objectContaining({
            callId: 'shell_call',
            status: 'cancelled',
            executionStatus: 'not_started',
          }),
        );
        expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
          [result.parts[1]],
          expect.objectContaining({
            callId: 'read_call',
            status: 'cancelled',
            executionStatus: 'not_started',
          }),
        );
      },
    );

    it('keeps plan mode and gives manual guidance when switch_mode approval is unavailable', async () => {
      const execute = vi.fn();
      const onConfirm = vi.fn().mockResolvedValue(undefined);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.EXIT_PLAN_MODE,
        kind: core.Kind.Think,
        build: vi.fn().mockReturnValue({
          params: { plan: 'Plan' },
          requiresUserInteraction: vi.fn().mockReturnValue(true),
          getDefaultPermission: vi.fn().mockResolvedValue('ask'),
          getConfirmationDetails: vi.fn().mockResolvedValue({
            type: 'plan',
            title: 'Approve plan',
            plan: 'Plan',
            onConfirm,
          }),
          getDescription: vi.fn().mockReturnValue('Plan:'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute,
        }),
      });
      vi.mocked(mockClient.requestPermission).mockRejectedValueOnce(
        new Error('switch_mode unsupported'),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-plan-failed', [
        {
          id: 'exit_plan_call',
          name: core.ToolNames.EXIT_PLAN_MODE,
          args: { plan: 'Plan' },
        },
      ]);

      expect(result.parts[0]?.functionResponse?.response).toEqual({
        error: expect.stringMatching(/mode selector.*\/plan exit/),
      });
      expect(onConfirm).toHaveBeenCalledWith(
        core.ToolConfirmationOutcome.Cancel,
      );
      expect(execute).not.toHaveBeenCalled();
      expect(
        vi
          .mocked(mockClient.sessionUpdate)
          .mock.calls.some(
            ([params]) => params.update.sessionUpdate === 'current_mode_update',
          ),
      ).toBe(false);
    });

    it('cleans up Agent sub-agent listeners when permission request fails before execution', async () => {
      const eventEmitter = new EventEmitter();
      const execute = vi.fn();
      const onConfirm = vi.fn().mockResolvedValue(undefined);
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.AGENT,
        kind: core.Kind.Think,
        displayName: 'Agent',
        description: 'Agent',
        build: vi.fn().mockReturnValue({
          params: { subagent_type: 'explore' },
          eventEmitter,
          execute,
          getDefaultPermission: vi.fn().mockResolvedValue('ask'),
          getConfirmationDetails: vi.fn().mockResolvedValue({
            type: 'info',
            title: 'Agent permission',
            prompt: 'Allow agent?',
            onConfirm,
          }),
          getDescription: vi.fn().mockReturnValue('Agent'),
          toolLocations: vi.fn().mockReturnValue([]),
        }),
        canUpdateOutput: false,
        isOutputMarkdown: true,
      });
      vi.mocked(mockClient.requestPermission).mockRejectedValueOnce(
        new Error('client disconnected'),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(
        new AbortController().signal,
        'prompt-agent-permission-failed',
        [
          {
            id: 'agent_call',
            name: core.ToolNames.AGENT,
            args: { subagent_type: 'explore' },
          },
        ],
      );

      eventEmitter.emit(core.AgentEventType.TOOL_RESULT, {
        subagentId: 'subagent-1',
        round: 1,
        callId: 'late_tool',
        name: core.ToolNames.SHELL,
        success: true,
        responseParts: [{ text: 'late result' }],
        resultDisplay: 'late result',
        timestamp: Date.now(),
      });
      await Promise.resolve();

      expect(result.stopAfterPermissionCancel).toBe(true);
      expect(execute).not.toHaveBeenCalled();
      expect(onConfirm).toHaveBeenCalledWith(
        core.ToolConfirmationOutcome.Cancel,
      );
      const subagentUpdates = vi
        .mocked(mockClient.sessionUpdate)
        .mock.calls.map(([params]) => params.update)
        .filter((update) => update.sessionUpdate === 'tool_call_update')
        .filter((update) => update._meta?.provenance === 'subagent');
      expect(subagentUpdates).toEqual([]);
    });

    it('stops and aborts Agent tool execution after nested ask_user_question cancellation', async () => {
      const eventEmitter = new EventEmitter();
      let executeSignal: AbortSignal | undefined;
      const respond = vi.fn().mockResolvedValue(undefined);
      const execute = vi
        .fn()
        .mockImplementation(async (signal: AbortSignal) => {
          executeSignal = signal;
          emitNestedAskUserQuestion(eventEmitter, respond);
          await vi.waitFor(() => {
            expect(signal.aborted).toBe(true);
          });
          return {
            llmContent: 'agent stopped',
            returnDisplay: 'agent stopped',
          };
        });
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.AGENT,
        kind: core.Kind.Think,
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
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-agent-question', [
        {
          id: 'agent_call',
          name: core.ToolNames.AGENT,
          args: { subagent_type: 'explore' },
        },
      ]);

      expect(result.stopAfterPermissionCancel).toBe(true);
      expect(executeSignal?.aborted).toBe(true);
      expect(respond).toHaveBeenCalledWith(
        core.ToolConfirmationOutcome.Cancel,
        {
          answers: undefined,
        },
      );
      expect(result.parts[0]?.functionResponse?.id).toBe('agent_call');
    });

    it('stops and aborts Agent tool execution after nested non-question permission cancellation', async () => {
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
        name: core.ToolNames.AGENT,
        kind: core.Kind.Think,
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
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(
        new AbortController().signal,
        'prompt-agent-nested-shell-cancel',
        [
          {
            id: 'agent_call',
            name: core.ToolNames.AGENT,
            args: { subagent_type: 'explore' },
          },
        ],
      );

      expect(result.stopAfterPermissionCancel).toBe(true);
      expect(executeSignal?.aborted).toBe(true);
      expect(respond).toHaveBeenCalledWith(
        core.ToolConfirmationOutcome.Cancel,
        {
          answers: undefined,
        },
      );
      expect(result.parts[0]?.functionResponse?.id).toBe('agent_call');
    });

    it('ignores later subagent tool events after nested ask_user_question cancellation', async () => {
      const eventEmitter = new EventEmitter();
      const respond = vi.fn().mockResolvedValue(undefined);
      const execute = vi
        .fn()
        .mockImplementation(async (signal: AbortSignal) => {
          emitNestedAskUserQuestion(eventEmitter, respond);
          await vi.waitFor(() => {
            expect(signal.aborted).toBe(true);
          });
          eventEmitter.emit(core.AgentEventType.TOOL_RESULT, {
            subagentId: 'subagent-1',
            round: 1,
            callId: 'late_tool',
            name: core.ToolNames.SHELL,
            success: true,
            responseParts: [{ text: 'late result' }],
            resultDisplay: 'late result',
            timestamp: Date.now(),
          });
          return {
            llmContent: 'agent stopped',
            returnDisplay: 'agent stopped',
          };
        });
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.AGENT,
        kind: core.Kind.Think,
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
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-agent-late-event', [
        {
          id: 'agent_call',
          name: core.ToolNames.AGENT,
          args: { subagent_type: 'explore' },
        },
      ]);

      await Promise.resolve();

      expect(result.stopAfterPermissionCancel).toBe(true);
      const subagentUpdates = vi
        .mocked(mockClient.sessionUpdate)
        .mock.calls.map(([params]) => params.update)
        .filter((update) => update.sessionUpdate === 'tool_call_update')
        .filter((update) => update._meta?.provenance === 'subagent');
      // Filter out the new subagentProgress frames, as they are intentionally
      // emitted before the cancellation check to keep the parent card live.
      // The new contract allows the pre cancellation approval progress update.

      const progressUpdates = subagentUpdates.filter(
        (update) => update?._meta?.subagentProgress,
      );
      expect(progressUpdates).toHaveLength(1);
      expect(progressUpdates[0].content?.[0]).toMatchObject({
        content: { text: expect.stringContaining('Waiting for permission') },
      });

      const nonProgressUpdates = subagentUpdates.filter(
        (update) => !update?._meta?.subagentProgress,
      );
      expect(nonProgressUpdates).toEqual([]);
    });

    it('aborts sibling Agent calls in the same batch after nested ask_user_question cancellation', async () => {
      const questionEventEmitter = new EventEmitter();
      const siblingEventEmitter = new EventEmitter();
      let siblingSignal: AbortSignal | undefined;
      const respond = vi.fn().mockResolvedValue(undefined);
      const questionExecute = vi
        .fn()
        .mockImplementation(async (signal: AbortSignal) => {
          emitNestedAskUserQuestion(questionEventEmitter, respond);
          await vi.waitFor(() => {
            expect(signal.aborted).toBe(true);
          });
          return {
            llmContent: 'agent stopped',
            returnDisplay: 'agent stopped',
          };
        });
      const siblingExecute = vi
        .fn()
        .mockImplementation(async (signal: AbortSignal) => {
          siblingSignal = signal;
          await waitForAbortOrTick(signal);
          return {
            llmContent: 'sibling stopped',
            returnDisplay: 'sibling stopped',
          };
        });
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.AGENT,
        kind: core.Kind.Think,
        displayName: 'Agent',
        description: 'Agent',
        build: vi.fn().mockImplementation((args: Record<string, unknown>) => {
          const isQuestionAgent = args['_test_id'] === 'question';
          return {
            params: { subagent_type: 'explore', ...args },
            eventEmitter: isQuestionAgent
              ? questionEventEmitter
              : siblingEventEmitter,
            execute: isQuestionAgent ? questionExecute : siblingExecute,
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Agent'),
            toolLocations: vi.fn().mockReturnValue([]),
          };
        }),
        canUpdateOutput: false,
        isOutputMarkdown: true,
      });
      vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
        outcome: { outcome: 'cancelled' },
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-agent-siblings', [
        {
          id: 'agent_question',
          name: core.ToolNames.AGENT,
          args: { _test_id: 'question', subagent_type: 'explore' },
        },
        {
          id: 'agent_sibling',
          name: core.ToolNames.AGENT,
          args: { _test_id: 'sibling', subagent_type: 'explore' },
        },
      ]);

      expect(result.stopAfterPermissionCancel).toBe(true);
      expect(questionExecute).toHaveBeenCalledOnce();
      expect(siblingExecute).toHaveBeenCalledOnce();
      expect(siblingSignal?.aborted).toBe(true);
    });

    it('does not treat parent abort during nested Agent permission as explicit rejection', async () => {
      const previousMaxConcurrency =
        process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'];
      process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'] = '1';
      try {
        const eventEmitter = new EventEmitter();
        const respond = vi.fn().mockResolvedValue(undefined);
        const firstExecute = vi
          .fn()
          .mockImplementation(async (signal: AbortSignal) => {
            emitNestedInfoPermission(eventEmitter, respond);
            await vi.waitFor(() => {
              expect(signal.aborted).toBe(true);
            });
            return {
              llmContent: 'agent stopped',
              returnDisplay: 'agent stopped',
            };
          });
        const secondExecute = vi.fn();
        mockToolRegistry.getTool.mockReturnValue({
          name: core.ToolNames.AGENT,
          kind: core.Kind.Think,
          displayName: 'Agent',
          description: 'Agent',
          build: vi
            .fn()
            .mockImplementation((args: Record<string, unknown>) => ({
              params: { subagent_type: 'explore', ...args },
              eventEmitter,
              execute:
                args['_test_id'] === 'first' ? firstExecute : secondExecute,
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              getDescription: vi.fn().mockReturnValue('Agent'),
              toolLocations: vi.fn().mockReturnValue([]),
            })),
          canUpdateOutput: false,
          isOutputMarkdown: true,
        });
        vi.mocked(mockClient.requestPermission).mockReturnValueOnce(
          new Promise<never>(() => {}),
        );
        const abortController = new AbortController();

        const runPromise = (
          session as unknown as ToolCallInternals
        ).runToolCalls(
          abortController.signal,
          'prompt-agent-nested-permission-parent-abort',
          [
            {
              id: 'agent_first',
              name: core.ToolNames.AGENT,
              args: { _test_id: 'first', subagent_type: 'explore' },
            },
            {
              id: 'agent_second',
              name: core.ToolNames.AGENT,
              args: { _test_id: 'second', subagent_type: 'explore' },
            },
          ],
        );

        await vi.waitFor(() => {
          expect(mockClient.requestPermission).toHaveBeenCalledOnce();
        });
        abortController.abort();
        const result = await runPromise;

        expect(result.stopAfterPermissionCancel).toBe(false);
        expect(firstExecute).toHaveBeenCalledOnce();
        expect(secondExecute).not.toHaveBeenCalled();
        expect(
          result.parts.map((part) => part.functionResponse?.response),
        ).toEqual([
          {
            error: 'The tool had already completed; its output was discarded.',
          },
          { error: 'Tool call was cancelled before execution.' },
        ]);
        await vi.waitFor(() => {
          expect(respond).toHaveBeenCalledWith(
            core.ToolConfirmationOutcome.Cancel,
          );
        });
        expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
          [result.parts[0]],
          expect.objectContaining({
            callId: 'agent_first',
            status: 'cancelled',
            executionStatus: 'cancelled',
          }),
        );
        expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
          [result.parts[1]],
          expect.objectContaining({
            callId: 'agent_second',
            status: 'cancelled',
            executionStatus: 'not_started',
          }),
        );
      } finally {
        if (previousMaxConcurrency === undefined) {
          delete process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'];
        } else {
          process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'] =
            previousMaxConcurrency;
        }
      }
    });

    it('does not start Agent batches with an already-aborted parent signal', async () => {
      const eventEmitter = new EventEmitter();
      const receivedAbortStates: boolean[] = [];
      const execute = vi
        .fn()
        .mockImplementation(async (signal: AbortSignal) => {
          receivedAbortStates.push(signal.aborted);
          return {
            llmContent: 'agent stopped',
            returnDisplay: 'agent stopped',
          };
        });
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.AGENT,
        kind: core.Kind.Think,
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
      const parentAbort = new AbortController();
      parentAbort.abort('parent cancelled');

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(parentAbort.signal, 'prompt-agent-pre-aborted', [
        {
          id: 'agent_first',
          name: core.ToolNames.AGENT,
          args: { subagent_type: 'explore' },
        },
        {
          id: 'agent_second',
          name: core.ToolNames.AGENT,
          args: { subagent_type: 'explore' },
        },
      ]);

      expect(result.stopAfterPermissionCancel).toBe(false);
      expect(execute).not.toHaveBeenCalled();
      expect(receivedAbortStates).toEqual([]);
      expect(
        result.parts.map((part) => part.functionResponse?.response),
      ).toEqual([
        { error: 'Tool call was cancelled before execution.' },
        { error: 'Tool call was cancelled before execution.' },
      ]);
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        [result.parts[0]],
        expect.objectContaining({
          callId: 'agent_first',
          status: 'cancelled',
          executionStatus: 'not_started',
        }),
      );
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        [result.parts[1]],
        expect.objectContaining({
          callId: 'agent_second',
          status: 'cancelled',
          executionStatus: 'not_started',
        }),
      );
    });

    it('skips unstarted Agent calls after nested ask_user_question cancellation', async () => {
      const previousMaxConcurrency =
        process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'];
      process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'] = '1';
      try {
        const eventEmitter = new EventEmitter();
        const respond = vi.fn().mockResolvedValue(undefined);
        const questionExecute = vi
          .fn()
          .mockImplementation(async (signal: AbortSignal) => {
            emitNestedAskUserQuestion(eventEmitter, respond);
            await vi.waitFor(() => {
              expect(signal.aborted).toBe(true);
            });
            return {
              llmContent: 'agent stopped',
              returnDisplay: 'agent stopped',
            };
          });
        const secondExecute = vi.fn();
        const thirdExecute = vi.fn();
        mockToolRegistry.getTool.mockReturnValue({
          name: core.ToolNames.AGENT,
          kind: core.Kind.Think,
          displayName: 'Agent',
          description: 'Agent',
          build: vi.fn().mockImplementation((args: Record<string, unknown>) => {
            const id = args['_test_id'];
            return {
              params: { subagent_type: 'explore', ...args },
              eventEmitter,
              execute:
                id === 'question'
                  ? questionExecute
                  : id === 'second'
                    ? secondExecute
                    : thirdExecute,
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              getDescription: vi.fn().mockReturnValue('Agent'),
              toolLocations: vi.fn().mockReturnValue([]),
            };
          }),
          canUpdateOutput: false,
          isOutputMarkdown: true,
        });
        vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
          outcome: { outcome: 'cancelled' },
        });

        const result = await (
          session as unknown as ToolCallInternals
        ).runToolCalls(new AbortController().signal, 'prompt-agent-unstarted', [
          {
            id: 'agent_question',
            name: core.ToolNames.AGENT,
            args: { _test_id: 'question', subagent_type: 'explore' },
          },
          {
            id: 'agent_second',
            name: core.ToolNames.AGENT,
            args: { _test_id: 'second', subagent_type: 'explore' },
          },
          {
            id: 'agent_third',
            name: core.ToolNames.AGENT,
            args: { _test_id: 'third', subagent_type: 'explore' },
          },
        ]);

        expect(result.stopAfterPermissionCancel).toBe(true);
        expect(questionExecute).toHaveBeenCalledOnce();
        expect(secondExecute).not.toHaveBeenCalled();
        expect(thirdExecute).not.toHaveBeenCalled();
        expect(result.parts.map((part) => part.functionResponse?.id)).toEqual([
          'agent_question',
          'agent_second',
          'agent_third',
        ]);
        expect(result.parts[1]?.functionResponse?.response).toEqual({
          error:
            'Skipped because a permission request was cancelled before the user answered; user input is required before continuing.',
        });
        expect(result.parts[2]?.functionResponse?.response).toEqual({
          error:
            'Skipped because a permission request was cancelled before the user answered; user input is required before continuing.',
        });
      } finally {
        if (previousMaxConcurrency === undefined) {
          delete process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'];
        } else {
          process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'] =
            previousMaxConcurrency;
        }
      }
    });

    it('skips later sequential batches after nested ask_user_question cancellation', async () => {
      const questionEventEmitter = new EventEmitter();
      const siblingEventEmitter = new EventEmitter();
      const respond = vi.fn().mockResolvedValue(undefined);
      const questionExecute = vi
        .fn()
        .mockImplementation(async (signal: AbortSignal) => {
          emitNestedAskUserQuestion(questionEventEmitter, respond);
          await vi.waitFor(() => {
            expect(signal.aborted).toBe(true);
          });
          return {
            llmContent: 'agent stopped',
            returnDisplay: 'agent stopped',
          };
        });
      const siblingExecute = vi
        .fn()
        .mockImplementation(async (signal: AbortSignal) => {
          await waitForAbortOrTick(signal);
          return {
            llmContent: 'sibling stopped',
            returnDisplay: 'sibling stopped',
          };
        });
      const shellExecute = vi.fn().mockResolvedValue({
        llmContent: 'shell result',
        returnDisplay: 'shell result',
      });
      mockToolRegistry.getTool.mockImplementation((name: string) => {
        if (name !== core.ToolNames.AGENT) {
          return mockAllowedTool(name, shellExecute);
        }
        return {
          name: core.ToolNames.AGENT,
          kind: core.Kind.Think,
          displayName: 'Agent',
          description: 'Agent',
          build: vi.fn().mockImplementation((args: Record<string, unknown>) => {
            const isQuestionAgent = args['_test_id'] === 'question';
            return {
              params: { subagent_type: 'explore', ...args },
              eventEmitter: isQuestionAgent
                ? questionEventEmitter
                : siblingEventEmitter,
              execute: isQuestionAgent ? questionExecute : siblingExecute,
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              getDescription: vi.fn().mockReturnValue('Agent'),
              toolLocations: vi.fn().mockReturnValue([]),
            };
          }),
          canUpdateOutput: false,
          isOutputMarkdown: true,
        };
      });
      vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
        outcome: { outcome: 'cancelled' },
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-agent-then-shell', [
        {
          id: 'agent_question',
          name: core.ToolNames.AGENT,
          args: { _test_id: 'question', subagent_type: 'explore' },
        },
        {
          id: 'agent_sibling',
          name: core.ToolNames.AGENT,
          args: { _test_id: 'sibling', subagent_type: 'explore' },
        },
        {
          id: 'shell_after',
          name: core.ToolNames.SHELL,
          args: { command: 'echo should-not-run' },
        },
      ]);

      expect(result.stopAfterPermissionCancel).toBe(true);
      expect(questionExecute).toHaveBeenCalledOnce();
      expect(siblingExecute).toHaveBeenCalledOnce();
      expect(shellExecute).not.toHaveBeenCalled();
      expect(result.parts.map((part) => part.functionResponse?.id)).toEqual([
        'agent_question',
        'agent_sibling',
        'shell_after',
      ]);
      expect(result.parts[2]?.functionResponse?.response).toEqual({
        error:
          'Skipped because a permission request was cancelled before the user answered; user input is required before continuing.',
      });
    });

    it('skips later sequential batches after nested non-question permission cancellation', async () => {
      const permissionEventEmitter = new EventEmitter();
      const siblingEventEmitter = new EventEmitter();
      let siblingSignal: AbortSignal | undefined;
      const respond = vi.fn().mockResolvedValue(undefined);
      const permissionExecute = vi
        .fn()
        .mockImplementation(async (signal: AbortSignal) => {
          emitNestedInfoPermission(permissionEventEmitter, respond);
          await vi.waitFor(() => {
            expect(signal.aborted).toBe(true);
          });
          return {
            llmContent: 'agent stopped',
            returnDisplay: 'agent stopped',
          };
        });
      const siblingExecute = vi
        .fn()
        .mockImplementation(async (signal: AbortSignal) => {
          siblingSignal = signal;
          await waitForAbortOrTick(signal);
          return {
            llmContent: 'sibling stopped',
            returnDisplay: 'sibling stopped',
          };
        });
      const shellExecute = vi.fn().mockResolvedValue({
        llmContent: 'shell result',
        returnDisplay: 'shell result',
      });
      mockToolRegistry.getTool.mockImplementation((name: string) => {
        if (name !== core.ToolNames.AGENT) {
          return mockAllowedTool(name, shellExecute);
        }
        return {
          name: core.ToolNames.AGENT,
          kind: core.Kind.Think,
          displayName: 'Agent',
          description: 'Agent',
          build: vi.fn().mockImplementation((args: Record<string, unknown>) => {
            const isPermissionAgent = args['_test_id'] === 'permission';
            return {
              params: { subagent_type: 'explore', ...args },
              eventEmitter: isPermissionAgent
                ? permissionEventEmitter
                : siblingEventEmitter,
              execute: isPermissionAgent ? permissionExecute : siblingExecute,
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              getDescription: vi.fn().mockReturnValue('Agent'),
              toolLocations: vi.fn().mockReturnValue([]),
            };
          }),
          canUpdateOutput: false,
          isOutputMarkdown: true,
        };
      });
      vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
        outcome: { outcome: 'cancelled' },
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(
        new AbortController().signal,
        'prompt-agent-shell-cancel',
        [
          {
            id: 'agent_permission',
            name: core.ToolNames.AGENT,
            args: { _test_id: 'permission', subagent_type: 'explore' },
          },
          {
            id: 'agent_sibling',
            name: core.ToolNames.AGENT,
            args: { _test_id: 'sibling', subagent_type: 'explore' },
          },
          {
            id: 'shell_after',
            name: core.ToolNames.SHELL,
            args: { command: 'echo should-not-run' },
          },
        ],
      );

      expect(result.stopAfterPermissionCancel).toBe(true);
      expect(permissionExecute).toHaveBeenCalledOnce();
      expect(siblingExecute).toHaveBeenCalledOnce();
      expect(siblingSignal?.aborted).toBe(true);
      expect(shellExecute).not.toHaveBeenCalled();
      expect(respond).toHaveBeenCalledWith(
        core.ToolConfirmationOutcome.Cancel,
        {
          answers: undefined,
        },
      );
      expect(result.parts.map((part) => part.functionResponse?.id)).toEqual([
        'agent_permission',
        'agent_sibling',
        'shell_after',
      ]);
      expect(result.parts[2]?.functionResponse?.response).toEqual({
        error:
          'Skipped because a permission request was cancelled before the user answered; user input is required before continuing.',
      });
    });

    it('does not fire success hooks for sibling Agents aborted by nested ask_user_question cancellation', async () => {
      const messageBus = {
        request: vi.fn().mockResolvedValue({
          success: true,
          output: {},
        }),
      };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      const questionEventEmitter = new EventEmitter();
      const siblingEventEmitter = new EventEmitter();
      const respond = vi.fn().mockResolvedValue(undefined);
      const questionExecute = vi
        .fn()
        .mockImplementation(async (signal: AbortSignal) => {
          emitNestedAskUserQuestion(questionEventEmitter, respond);
          await vi.waitFor(() => {
            expect(signal.aborted).toBe(true);
          });
          return {
            llmContent: 'agent stopped',
            returnDisplay: 'agent stopped',
          };
        });
      const siblingExecute = vi
        .fn()
        .mockImplementation(async (signal: AbortSignal) => {
          await waitForAbortOrTick(signal);
          return {
            llmContent: 'sibling stopped',
            returnDisplay: 'sibling stopped',
          };
        });
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.AGENT,
        kind: core.Kind.Think,
        displayName: 'Agent',
        description: 'Agent',
        build: vi.fn().mockImplementation((args: Record<string, unknown>) => {
          const isQuestionAgent = args['_test_id'] === 'question';
          return {
            params: { subagent_type: 'explore', ...args },
            eventEmitter: isQuestionAgent
              ? questionEventEmitter
              : siblingEventEmitter,
            execute: isQuestionAgent ? questionExecute : siblingExecute,
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Agent'),
            toolLocations: vi.fn().mockReturnValue([]),
          };
        }),
        canUpdateOutput: false,
        isOutputMarkdown: true,
      });
      vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
        outcome: { outcome: 'cancelled' },
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(
        new AbortController().signal,
        'prompt-agent-sibling-hooks',
        [
          {
            id: 'agent_question',
            name: core.ToolNames.AGENT,
            args: { _test_id: 'question', subagent_type: 'explore' },
          },
          {
            id: 'agent_sibling',
            name: core.ToolNames.AGENT,
            args: { _test_id: 'sibling', subagent_type: 'explore' },
          },
        ],
      );

      expect(result.stopAfterPermissionCancel).toBe(true);
      const hookRequests = messageBus.request.mock.calls.map(([request]) => {
        const eventName =
          typeof request === 'object' &&
          request !== null &&
          'eventName' in request
            ? request.eventName
            : undefined;
        const input =
          typeof request === 'object' && request !== null && 'input' in request
            ? request.input
            : undefined;
        return { eventName, input };
      });
      expect(
        hookRequests.filter(({ eventName }) => eventName === 'PostToolUse'),
      ).toEqual([]);
      expect(hookRequests).toContainEqual(
        expect.objectContaining({
          eventName: 'PostToolUseFailure',
          input: expect.objectContaining({
            is_interrupt: true,
          }),
        }),
      );
    });

    it('marks Agent exceptions after nested ask_user_question cancellation as interrupts', async () => {
      const messageBus = {
        request: vi.fn().mockResolvedValue({
          success: true,
          output: {},
        }),
      };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      const eventEmitter = new EventEmitter();
      const respond = vi.fn().mockResolvedValue(undefined);
      const execute = vi
        .fn()
        .mockImplementation(async (signal: AbortSignal) => {
          emitNestedAskUserQuestion(eventEmitter, respond);
          await vi.waitFor(() => {
            expect(signal.aborted).toBe(true);
          });
          throw new Error('agent aborted after question cancel');
        });
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.AGENT,
        kind: core.Kind.Think,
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
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-agent-interrupt', [
        {
          id: 'agent_call',
          name: core.ToolNames.AGENT,
          args: { subagent_type: 'explore' },
        },
      ]);

      expect(result.stopAfterPermissionCancel).toBe(true);
      expect(messageBus.request).toHaveBeenCalledWith(
        expect.objectContaining({
          eventName: 'PostToolUseFailure',
          input: expect.objectContaining({
            is_interrupt: true,
          }),
          signal: expect.objectContaining({
            aborted: true,
          }),
        }),
        expect.anything(),
      );
    });

    it('marks Agent soft errors after nested ask_user_question cancellation as interrupts', async () => {
      const messageBus = {
        request: vi.fn().mockResolvedValue({
          success: true,
          output: {},
        }),
      };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      const eventEmitter = new EventEmitter();
      const respond = vi.fn().mockResolvedValue(undefined);
      const execute = vi
        .fn()
        .mockImplementation(async (signal: AbortSignal) => {
          emitNestedAskUserQuestion(eventEmitter, respond);
          await vi.waitFor(() => {
            expect(signal.aborted).toBe(true);
          });
          return {
            llmContent: 'agent stopped',
            returnDisplay: 'agent stopped',
            error: { message: 'agent aborted after question cancel' },
          };
        });
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.AGENT,
        kind: core.Kind.Think,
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
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(
        new AbortController().signal,
        'prompt-agent-soft-interrupt',
        [
          {
            id: 'agent_call',
            name: core.ToolNames.AGENT,
            args: { subagent_type: 'explore' },
          },
        ],
      );

      expect(result.stopAfterPermissionCancel).toBe(true);
      expect(messageBus.request).toHaveBeenCalledWith(
        expect.objectContaining({
          eventName: 'PostToolUseFailure',
          input: expect.objectContaining({
            is_interrupt: true,
          }),
          signal: expect.objectContaining({
            aborted: true,
          }),
        }),
        expect.anything(),
      );
    });

    it('executes only the first duplicate functionCall id in one batch', async () => {
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'first result',
        returnDisplay: 'first result',
      });
      mockToolRegistry.getTool.mockReturnValue({
        name: 'read_file',
        kind: core.Kind.Read,
        displayName: 'Read File',
        description: 'Read file',
        build: vi.fn().mockReturnValue({
          params: { file_path: 'a.ts' },
          execute,
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Read file'),
          toolLocations: vi.fn().mockReturnValue([]),
        }),
        canUpdateOutput: false,
        isOutputMarkdown: true,
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-dup', [
        {
          id: 'dup_id_0001',
          name: 'read_file',
          args: { file_path: 'a.ts' },
        },
        {
          id: 'dup_id_0001',
          name: 'read_file',
          args: { file_path: 'b.ts' },
        },
      ]);

      expect(execute).toHaveBeenCalledOnce();
      expect(result.parts.map((part) => part.functionResponse?.id)).toEqual([
        'dup_id_0001',
      ]);
      expect(result.stopAfterPermissionCancel).toBe(false);
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledOnce();
    });

    it('finalizes the aggregate ACP response before recording and returning it', async () => {
      const prefix = 'Tool output was too large and has been truncated';
      const execute = vi.fn().mockImplementation(async () => ({
        llmContent: `${prefix}${'x'.repeat(7000)}`,
        returnDisplay: 'full display',
        persistedOutputFiles: [],
      }));
      mockToolRegistry.getTool.mockReturnValue({
        name: 'read_file',
        kind: core.Kind.Read,
        displayName: 'Read File',
        description: 'Read file',
        build: vi.fn().mockReturnValue({
          params: { file_path: 'a.ts' },
          execute,
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Read file'),
          toolLocations: vi.fn().mockReturnValue([]),
        }),
        canUpdateOutput: false,
        isOutputMarkdown: true,
      });
      mockConfig.getToolOutputBatchBudget = vi.fn().mockReturnValue(10_000);
      mockChatRecordingService.recordToolResult.mockClear();

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-budget', [
        { name: 'read_file', args: { file_path: 'a.ts' } },
        { name: 'read_file', args: { file_path: 'b.ts' } },
      ]);

      const textLength = (parts: Part[]) =>
        parts.reduce((sum, part) => {
          const output = part.functionResponse?.response?.['output'];
          return sum + (typeof output === 'string' ? output.length : 0);
        }, 0);
      expect(textLength(result.parts)).toBeLessThanOrEqual(10_000);
      const recordedParts =
        mockChatRecordingService.recordToolResult.mock.calls.flatMap(
          (call) => call[0] as Part[],
        );
      expect(textLength(recordedParts)).toBe(textLength(result.parts));
      expect(recordedParts).toEqual(result.parts);
      const responseIds = result.parts.map((part) => part.functionResponse?.id);
      expect(new Set(responseIds).size).toBe(2);
      expect(responseIds[0]).toMatch(/-0$/);
      expect(responseIds[1]).toMatch(/-1$/);
    });

    it('suppresses duplicate provider functionCall ids already answered in history', async () => {
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'should not run',
        returnDisplay: 'should not run',
      });
      const build = vi.fn().mockReturnValue({
        params: { file_path: 'b.ts' },
        execute,
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getDescription: vi.fn().mockReturnValue('Read file'),
        toolLocations: vi.fn().mockReturnValue([]),
      });
      mockToolRegistry.getTool.mockReturnValue({
        name: 'read_file',
        kind: core.Kind.Read,
        displayName: 'Read File',
        description: 'Read file',
        build,
        canUpdateOutput: false,
        isOutputMarkdown: true,
      });
      vi.mocked(mockChat.getHistoryToolCallFingerprints).mockReturnValue(
        new Map([
          [
            'shell_1',
            core.getToolCallFingerprint('read_file', { file_path: 'b.ts' }),
          ],
        ]),
      );
      const [duplicatePart] = core.normalizeModelToolCallIds(
        [
          {
            functionCall: {
              id: 'shell_1',
              name: 'read_file',
              args: { file_path: 'b.ts' },
            },
          },
        ],
        new Set(['shell_1']),
        new Set<string>(),
      );
      const duplicateCall = duplicatePart.functionCall!;

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-history-dup', [
        duplicateCall,
      ]);

      expect(mockToolRegistry.getTool).not.toHaveBeenCalled();
      expect(build).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      const { parts } = result;
      expect(parts).toHaveLength(1);
      expect(result.stopAfterPermissionCancel).toBe(false);
      expect(parts[0].functionResponse?.id).toBe('shell_1__qwen_dup_2');
      expect(parts[0].functionResponse?.response).toEqual({
        error: expect.stringContaining(
          'Duplicate provider tool call id "shell_1"',
        ),
      });
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        parts,
        expect.objectContaining({
          callId: 'shell_1__qwen_dup_2',
          status: 'error',
          resultDisplay: expect.stringContaining(
            'Duplicate provider tool call id "shell_1"',
          ),
          error: expect.any(Error),
        }),
      );
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'shell_1__qwen_dup_2',
            status: 'failed',
          }),
        }),
      );
      expect(mockClient.sessionUpdate).not.toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'tool_call',
            toolCallId: 'shell_1__qwen_dup_2',
          }),
        }),
      );
    });

    it('records a duplicated bridged Goal read as Goal bookkeeping', async () => {
      const permit: core.GoalTurnPermit = {
        goalId: 'goal-duplicate',
        revision: 1,
        turnId: 'turn-duplicate',
      };
      const args = { name: 'get_goal', arguments: {} };
      vi.mocked(mockChat.getHistoryToolCallFingerprints).mockReturnValue(
        new Map([['goal_1', core.getToolCallFingerprint('tool_call', args)]]),
      );
      const [duplicatePart] = core.normalizeModelToolCallIds(
        [
          {
            functionCall: {
              id: 'goal_1',
              name: 'tool_call',
              args,
            },
          },
        ],
        new Set(['goal_1']),
        new Set<string>(),
      );

      await core.goalTurnContext.run(permit, () =>
        (session as unknown as ToolCallInternals).runToolCalls(
          new AbortController().signal,
          'prompt-goal-duplicate',
          [duplicatePart.functionCall!],
        ),
      );

      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledOnce();
      expect(
        mockChatRecordingService.recordToolResult.mock.calls[0]?.[2],
      ).toEqual({ goalContext: permit, provenance: 'goal_runtime' });
    });

    it('executes an id-colliding functionCall whose args differ from the handled call', async () => {
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'fresh result',
        returnDisplay: 'fresh result',
      });
      const build = vi.fn().mockReturnValue({
        params: { file_path: 'c.ts' },
        execute,
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getDescription: vi.fn().mockReturnValue('Read file'),
        toolLocations: vi.fn().mockReturnValue([]),
      });
      mockToolRegistry.getTool.mockReturnValue({
        name: 'read_file',
        kind: core.Kind.Read,
        displayName: 'Read File',
        description: 'Read file',
        build,
        canUpdateOutput: false,
        isOutputMarkdown: true,
      });
      vi.mocked(mockChat.getHistoryToolCallFingerprints).mockReturnValue(
        new Map([
          [
            'shell_1',
            core.getToolCallFingerprint('read_file', { file_path: 'b.ts' }),
          ],
        ]),
      );
      const [collidingPart] = core.normalizeModelToolCallIds(
        [
          {
            functionCall: {
              id: 'shell_1',
              name: 'read_file',
              args: { file_path: 'c.ts' },
            },
          },
        ],
        new Set(['shell_1']),
        new Set<string>(),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-id-collision', [
        collidingPart.functionCall!,
      ]);

      expect(execute).toHaveBeenCalledTimes(1);
      expect(result.loopDetected).toBeUndefined();
      expect(result.parts).toHaveLength(1);
      expect(result.parts[0].functionResponse?.id).toBe('shell_1__qwen_dup_2');
      expect(result.parts[0].functionResponse?.response).toEqual({
        output: 'fresh result',
      });
    });

    it('records repeated duplicate provider calls without returning results', async () => {
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'should not run',
        returnDisplay: 'should not run',
      });
      const build = vi.fn().mockReturnValue({
        params: { file_path: 'b.ts' },
        execute,
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getDescription: vi.fn().mockReturnValue('Read file'),
        toolLocations: vi.fn().mockReturnValue([]),
      });
      mockToolRegistry.getTool.mockReturnValue({
        name: 'read_file',
        kind: core.Kind.Read,
        displayName: 'Read File',
        description: 'Read file',
        build,
        canUpdateOutput: false,
        isOutputMarkdown: true,
      });
      vi.mocked(mockChat.getHistoryToolCallFingerprints).mockReturnValue(
        new Map([
          [
            'shell_1',
            core.getToolCallFingerprint('read_file', { file_path: 'b.ts' }),
          ],
        ]),
      );
      const usedIds = new Set(['shell_1']);
      const [duplicatePart] = core.normalizeModelToolCallIds(
        [
          {
            functionCall: {
              id: 'shell_1',
              name: 'read_file',
              args: { file_path: 'b.ts' },
            },
          },
        ],
        usedIds,
        new Set<string>(),
      );
      const duplicateCall = duplicatePart.functionCall!;

      const firstResult = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-history-dup', [
        duplicateCall,
      ]);
      const [repeatedPart] = core.normalizeModelToolCallIds(
        [
          {
            functionCall: {
              id: 'shell_1',
              name: 'read_file',
              args: { file_path: 'b.ts' },
            },
          },
        ],
        usedIds,
        new Set<string>(),
      );
      const toolLoopState: DaemonToolLoopState = {
        totalToolCalls: 0,
        loopDetected: false,
      };
      expect(repeatedPart.functionCall?.id).toBe('shell_1__qwen_dup_3');
      const secondResult = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(
        new AbortController().signal,
        'prompt-history-dup',
        [
          repeatedPart.functionCall!,
          { id: 'fresh_shell', name: 'read_file', args: { file_path: 'c.ts' } },
        ],
        toolLoopState,
      );

      expect(mockToolRegistry.getTool).not.toHaveBeenCalled();
      expect(build).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(firstResult.parts).toHaveLength(1);
      expect(firstResult.parts[0].functionResponse?.id).toBe(
        'shell_1__qwen_dup_2',
      );
      expect(firstResult.parts[0].functionResponse?.response).toEqual({
        error: expect.stringContaining(
          'Duplicate provider tool call id "shell_1"',
        ),
      });
      expect(secondResult.parts).toHaveLength(0);
      expect(secondResult.loopDetected).toBe(true);
      expect(toolLoopState.loopDetected).toBe(true);
      expect(toolLoopState.loopType).toBe(
        core.LoopType.GLOBAL_TOOL_CALL_DUPLICATE,
      );
      expect(toolLoopState.loopDetail).toEqual({
        loopReason: core.LoopReason.PROVIDER_DUPLICATE_ID,
      });
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledTimes(
        3,
      );
      expect(
        mockChatRecordingService.recordToolResult.mock.calls
          .slice(1)
          .map(([parts, metadata]) => ({
            callId: metadata.callId,
            responseId: parts[0]?.functionResponse?.id,
            error: parts[0]?.functionResponse?.response?.['error'],
            status: metadata.status,
            executionStatus: metadata.executionStatus,
          })),
      ).toEqual([
        {
          callId: 'shell_1__qwen_dup_3',
          responseId: 'shell_1__qwen_dup_3',
          error: expect.stringContaining(
            'loop detection stopped the current turn',
          ),
          status: 'error',
          executionStatus: 'not_started',
        },
        {
          callId: 'fresh_shell',
          responseId: 'fresh_shell',
          error: expect.stringContaining(
            'loop detection stopped the current turn',
          ),
          status: 'error',
          executionStatus: 'not_started',
        },
      ]);
      const updates = vi
        .mocked(mockClient.sessionUpdate)
        .mock.calls.map(([params]) => params.update);
      expect(
        updates.filter(
          (update) => !('_meta' in update && update._meta?.toolLifecycle),
        ),
      ).toHaveLength(3);
      expect(
        updates.filter(
          (update) => '_meta' in update && update._meta?.toolLifecycle,
        ),
      ).toHaveLength(2);
    });

    it('suppresses duplicate TodoWrite calls without emitting plan updates', async () => {
      vi.mocked(mockChat.getHistoryToolCallFingerprints).mockReturnValue(
        new Map([
          [
            'todo_1',
            core.getToolCallFingerprint(core.ToolNames.TODO_WRITE, {
              todos: [
                {
                  id: 'task-1',
                  content: 'Do not replay this',
                  status: 'pending',
                },
              ],
            }),
          ],
        ]),
      );
      const [duplicatePart] = core.normalizeModelToolCallIds(
        [
          {
            functionCall: {
              id: 'todo_1',
              name: core.ToolNames.TODO_WRITE,
              args: {
                todos: [
                  {
                    id: 'task-1',
                    content: 'Do not replay this',
                    status: 'pending',
                  },
                ],
              },
            },
          },
        ],
        new Set(['todo_1']),
        new Set<string>(),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-todo-dup', [
        duplicatePart.functionCall!,
      ]);

      expect(mockToolRegistry.getTool).not.toHaveBeenCalled();
      const { parts } = result;
      expect(result.stopAfterPermissionCancel).toBe(false);
      expect(parts[0].functionResponse?.id).toBe('todo_1__qwen_dup_2');
      expect(parts[0].functionResponse?.response).toEqual({
        error: expect.stringContaining(
          'Duplicate provider tool call id "todo_1"',
        ),
      });
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'todo_1__qwen_dup_2',
            status: 'failed',
          }),
        }),
      );
      expect(mockClient.sessionUpdate).not.toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'plan',
          }),
        }),
      );
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        parts,
        expect.objectContaining({
          callId: 'todo_1__qwen_dup_2',
          status: 'error',
        }),
      );
    });

    it('keeps duplicate synthetic responses ordered with executable calls', async () => {
      const execute = vi.fn(async () => ({
        llmContent: 'ran',
        returnDisplay: 'ran',
      }));
      mockToolRegistry.getTool.mockReturnValue({
        name: 'read_file',
        kind: core.Kind.Read,
        displayName: 'Read File',
        description: 'Read file',
        build: vi.fn().mockReturnValue({
          params: { file_path: 'x.ts' },
          execute,
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Read file'),
          toolLocations: vi.fn().mockReturnValue([]),
        }),
        canUpdateOutput: false,
        isOutputMarkdown: true,
      });
      const seededFingerprints = new Map([
        [
          'dup_mid',
          core.getToolCallFingerprint('read_file', { file_path: 'b.ts' }),
        ],
      ]);
      vi.mocked(mockChat.getHistoryToolCallFingerprints).mockReturnValue(
        seededFingerprints,
      );
      const [duplicatePart] = core.normalizeModelToolCallIds(
        [
          {
            functionCall: {
              id: 'dup_mid',
              name: 'read_file',
              args: { file_path: 'b.ts' },
            },
          },
        ],
        new Set(['dup_mid']),
        new Set<string>(),
      );

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-mixed-dup', [
        { id: 'call_a', name: 'read_file', args: { file_path: 'a.ts' } },
        duplicatePart.functionCall!,
        { id: 'call_c', name: 'read_file', args: { file_path: 'c.ts' } },
      ]);

      expect(execute).toHaveBeenCalledTimes(2);
      const { parts } = result;
      expect(result.stopAfterPermissionCancel).toBe(false);
      expect(parts.map((part) => part.functionResponse?.id)).toEqual([
        'call_a',
        'dup_mid__qwen_dup_2',
        'call_c',
      ]);
      expect(parts[1].functionResponse?.response).toEqual({
        error: expect.stringContaining(
          'Duplicate provider tool call id "dup_mid"',
        ),
      });
      // The accessor-owned map must stay untouched: runToolCalls records
      // admitted calls only into its own defensive copy. Without this pin,
      // dropping the copy would silently leak admitted-call entries into
      // the accessor's map (a real replay misclassification once the
      // accessor is ever memoized) while every test stays green.
      expect(seededFingerprints).toEqual(
        new Map([
          [
            'dup_mid',
            core.getToolCallFingerprint('read_file', { file_path: 'b.ts' }),
          ],
        ]),
      );
    });

    it('does not dedupe function calls with empty ids in one batch', async () => {
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'result',
        returnDisplay: 'result',
      });
      mockToolRegistry.getTool.mockReturnValue({
        name: 'read_file',
        kind: core.Kind.Read,
        displayName: 'Read File',
        description: 'Read file',
        build: vi.fn().mockReturnValue({
          params: { file_path: 'a.ts' },
          execute,
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Read file'),
          toolLocations: vi.fn().mockReturnValue([]),
        }),
        canUpdateOutput: false,
        isOutputMarkdown: true,
      });

      const result = await (
        session as unknown as ToolCallInternals
      ).runToolCalls(new AbortController().signal, 'prompt-empty', [
        {
          id: '',
          name: 'read_file',
          args: { file_path: 'a.ts' },
        },
        {
          id: '',
          name: 'read_file',
          args: { file_path: 'b.ts' },
        },
      ]);

      expect(execute).toHaveBeenCalledTimes(2);
      expect(result.parts).toHaveLength(2);
      expect(result.stopAfterPermissionCancel).toBe(false);
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledTimes(
        2,
      );
    });
  });
});
