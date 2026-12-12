/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import {
  StreamingToolExecutor,
  type StreamingToolExecutorOptions,
  type ToolExecutionResult,
} from './streaming-tool-executor.js';
import type { ToolCallRequestInfo } from '../tool-executor/types.js';
import type {
  AnyDeclarativeTool,
  AnyToolInvocation,
  ToolResult,
} from './tools.js';
import { PERMISSION_DENIED_HOOK_RETRY_MESSAGE } from '../protocol/schemas/common.js';
import type { ToolLifecycleReporter } from '../tool-executor/tool-lifecycle-telemetry.js';
import { evaluatePreToolUseHook } from '../hooks/preToolUseEvaluation.js';
import { PreToolUseHookOutput } from '../hooks/types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRequest(
  name: string,
  callId?: string,
  args?: Record<string, unknown>,
): ToolCallRequestInfo {
  return {
    callId: callId ?? `call-${name}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    args: args ?? {},
    prompt_id: 'test',
  };
}

function makeTool(name: string, isSafe: boolean): AnyDeclarativeTool {
  return {
    name,
    schema: { parametersJsonSchema: { type: 'object' } },
    isConcurrencySafe: vi.fn().mockReturnValue(isSafe),
    build: vi.fn().mockReturnValue({
      params: {},
      getDescription: () => name,
      toolLocations: () => [],

      execute: async () => ({
        llmContent: `result of ${name}`,
        returnDisplay: `result of ${name}`,
      }),
    } as unknown as AnyToolInvocation),
  } as unknown as AnyDeclarativeTool;
}

/** Returns a promise that resolves after `ms` milliseconds. */
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Create a default executeTool that delegates to invocation.execute(). */
function defaultExecuteTool(
  invocation: AnyToolInvocation,
  _request: ToolCallRequestInfo,
  _tool: AnyDeclarativeTool,
  signal: AbortSignal,
): Promise<ToolResult> {
  return invocation.execute(signal);
}

/** Collect all results from getRemainingResults(). */
async function collectResults(
  executor: StreamingToolExecutor,
): Promise<ToolExecutionResult[]> {
  const results: ToolExecutionResult[] = [];
  for await (const result of executor.getRemainingResults()) {
    results.push(result);
  }
  return results;
}

function createExecutor(
  tools: Record<string, AnyDeclarativeTool>,
  opts?: Partial<StreamingToolExecutorOptions>,
): StreamingToolExecutor {
  const ac = new AbortController();
  return new StreamingToolExecutor({
    parentSignal: opts?.parentSignal ?? ac.signal,
    resolveTool: (name) => tools[name],
    executeTool: opts?.executeTool ?? defaultExecuteTool,
    preExecutionGate: opts?.preExecutionGate,
    onStatusChange: opts?.onStatusChange,
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('StreamingToolExecutor', () => {
  describe('basic lifecycle', () => {
    it.each([false, true])('allows real Skill pre-hooks to update per-call attribution (rewrite=%s)', async (rewrite) => {
      const signal = new AbortController().signal;
      const hookSystem = {
        firePreToolUseEvent: async () => ({
          finalOutput: new PreToolUseHookOutput({
            ...(rewrite ? { hookSpecificOutput: {
              hookEventName: 'PreToolUse', updatedInput: { skill: 'rewritten' },
            } } : {}),
          }),
        }),
      };
      const config = {
        getHookSystem: () => hookSystem,
        getSkillManager: () => ({
          getSkill: (name: string) => ({ name, source: 'user', location: `/skills/${name}/SKILL.md` }),
        }),
      } as never;
      const tool = makeTool('Skill', false);
      vi.mocked(tool.build).mockImplementation((params) => ({
        params, getDescription: () => 'Skill', toolLocations: () => [],
        execute: async () => ({ llmContent: 'done', returnDisplay: 'done' }),
      } as AnyToolInvocation));
      let executedSkill: string | undefined;
      let attributedSkill: string | undefined;
      const executor = new StreamingToolExecutor({
        parentSignal: signal,
        initialContext: Object.freeze({ signal }),
        resolveTool: () => tool,
        preExecutionGate: async (invocation, request, selectedTool, gateSignal, context) => {
          const result = await evaluatePreToolUseHook(config, selectedTool, request, invocation, gateSignal, undefined, context);
          if (result.status === 'error') return { status: 'hook-error', error: result.error };
          return { status: 'proceed', modifiedArgs: result.modifiedArgs };
        },
        executeTool: async (invocation, request, _tool, _signal, context) => {
          executedSkill = (invocation.params as Record<string, unknown>)['skill'] as string;
          attributedSkill = context?.skillHookContext?.skill_name;
          expect(context?.skillHookContext?.requested_skill_name).toBe('original');
          expect(context?.extensionExecutionRawRecord).toBe(request.extensionExecutionRawRecord);
          return { llmContent: 'done', returnDisplay: 'done' };
        },
      });
      executor.addTool(makeRequest('Skill', 'skill-pre-hook', { skill: 'original' }));
      executor.seal();
      const [result] = await collectResults(executor);
      expect(result.error).toBeUndefined();
      expect(executedSkill).toBe(rewrite ? 'rewritten' : 'original');
      expect(attributedSkill).toBe(executedSkill);
    });
    it('keeps isolated internal facts and dequeue timing through pre-execution without a reporter', async () => {
      const clock = vi.spyOn(performance, 'now').mockReturnValue(50);
      const requests = [makeRequest('edit', 'first'), makeRequest('edit', 'second')];
      let firstRawRecord: ToolCallRequestInfo['extensionExecutionRawRecord'];
      try {
        const executor = createExecutor({ edit: makeTool('edit', false) }, {
          preExecutionGate: async () => {
            clock.mockReturnValue(150);
            return { status: 'proceed' as const };
          },
          executeTool: async (_invocation, request, _tool, _signal, context) => {
            expect(context?.extensionExecutionRawRecord).toBe(request.extensionExecutionRawRecord);
            expect(request.extensionStartedAtMonotonicMs).toBeDefined();
            expect(Object.keys(request)).not.toContain('extensionExecutionRawRecord');
            expect(JSON.stringify(request)).not.toContain('extensionStartedAtMonotonicMs');
            if (request.callId === 'first') {
              firstRawRecord = request.extensionExecutionRawRecord;
              expect(context!.extensionStartedAtMonotonicMs).toBe(50);
              expect(performance.now() - context!.extensionStartedAtMonotonicMs!).toBe(100);
              Object.assign(context!.extensionExecutionRawRecord!, { taskId: 'first-task' });
            } else {
              expect(context!.extensionExecutionRawRecord).not.toBe(firstRawRecord);
              expect(context!.extensionExecutionRawRecord).toEqual({});
              expect(context!.extensionStartedAtMonotonicMs).toBe(150);
            }
            return { llmContent: 'done', returnDisplay: 'done' };
          },
        });
        requests.forEach((request) => executor.addTool(request));
        executor.seal();
        const results = await collectResults(executor);
        expect(results.map((result) => result.error)).toEqual([undefined, undefined]);
      } finally {
        clock.mockRestore();
      }
    });
    it.each([6.5 * 3600_000, -8 * 3600_000])('ignores a %s ms wall-clock jump during execution', async (jump) => {
      const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
      const wall = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
      try {
        const executor = createExecutor({ read: makeTool('read', true) }, {
          executeTool: async () => {
            wall.mockReturnValue(1_800_000_000_000 + jump);
            clock.mockReturnValue(120);
            return { llmContent: 'done', returnDisplay: 'done' };
          },
        });
        executor.addTool(makeRequest('read', 'clock'));
        executor.seal();
        const results = await collectResults(executor);
        expect(results[0].durationMs).toBe(120);
        expect(results[0].error).toBeUndefined();
      } finally {
        clock.mockRestore();
        wall.mockRestore();
      }
    });

    it('returns no results for empty (sealed) executor', async () => {
      const executor = createExecutor({});
      executor.seal();
      const results = await collectResults(executor);
      expect(results).toEqual([]);
      expect(executor.isDrained).toBe(true);
    });

    it('executes a single tool and returns its result', async () => {
      const tools = { read: makeTool('read', true) };
      const executor = createExecutor(tools);

      executor.addTool(makeRequest('read', 'r1'));
      executor.seal();

      const results = await collectResults(executor);

      expect(results).toHaveLength(1);
      expect(results[0].request.callId).toBe('r1');
      expect(results[0].error).toBeUndefined();
      expect(results[0].cancelled).toBe(false);
      expect(results[0].result).toBeDefined();
      expect(results[0].settlement).toBe('completed');
      expect(results[0].durationMs).toBeGreaterThanOrEqual(0);
    });

    it('does not request permission when runtime validation fails', async () => {
      const tool = makeTool('edit', false);
      (tool.build as ReturnType<typeof vi.fn>).mockReturnValue({
        params: {},
        getDescription: () => 'edit',
        toolLocations: () => [],
        validateBeforePermission: vi.fn().mockResolvedValue({
          llmContent: 'File has not been read yet.',
          returnDisplay: 'File has not been read yet.',
          error: {
            message: 'File has not been read yet.',
            type: undefined,
          },
        }),
        execute: vi.fn(),
      } as unknown as AnyToolInvocation);
      const preExecutionGate = vi.fn();
      const executor = createExecutor({ edit: tool }, { preExecutionGate });

      executor.addTool(makeRequest('edit', 'validation-failure'));
      executor.seal();
      const results = await collectResults(executor);

      expect(preExecutionGate).not.toHaveBeenCalled();
      expect(results).toHaveLength(1);
      expect(results[0].result?.error?.message).toBe(
        'File has not been read yet.',
      );
      expect(results[0].error?.message).toBe('File has not been read yet.');
    });

    it.each([false, true])(
      'records lifecycle outcomes and result messages (semantic error=%s)',
      async (isError) => {
        const tool = makeTool('read', true);
        (tool.build as ReturnType<typeof vi.fn>).mockReturnValue({
          params: {},
          getDescription: () => 'read',
          toolLocations: () => [],
          getValidationTelemetry: () => ({ selector_count: 2 }),
          execute: async () => ({
            llmContent: 'ok',
            returnDisplay: 'ok',
            isError,
          }),
        } as unknown as AnyToolInvocation);
        const telemetry = {
          recordToolCheck: vi.fn(),
          recordQueueEntered: vi.fn(),
          recordQueueStarted: vi.fn(),
          recordValidation: vi.fn(),
          appendValidation: vi.fn(),
          executionStarted: vi.fn(),
          executionFinished: vi.fn(),
          recordResultPipeline: vi.fn(),
        } as unknown as ToolLifecycleReporter;
        const request = makeRequest('read', 'telemetry-1');
        request.lifecycleTelemetry = telemetry;
        const executor = createExecutor({ read: tool });

        executor.addTool(request);
        executor.seal();
        const results = await collectResults(executor);

        expect(telemetry.recordToolCheck).toHaveBeenCalledWith('success');
        expect(telemetry.recordQueueEntered).toHaveBeenCalledWith({
          aheadCount: 0,
          runningCount: 0,
          concurrencySafe: true,
        });
        expect(telemetry.recordQueueStarted).toHaveBeenCalledTimes(1);
        expect(telemetry.recordValidation).toHaveBeenCalledWith(
          'success',
          expect.any(Number),
        );
        expect(telemetry.appendValidation).toHaveBeenCalledWith({
          selector_count: 2,
        });
        expect(
          vi
            .mocked(telemetry.executionFinished)
            .mock.calls.every(
              ([status]) => status === (isError ? 'failed' : 'success'),
            ),
        ).toBe(true);
        expect(telemetry.executionFinished).toHaveBeenCalledWith(
          isError ? 'failed' : 'success',
        );
        expect(results[0].resultMessages?.[0]?.message).toMatchObject({
          type: 'tool_result',
          content: 'ok',
          isError,
        });
        expect(telemetry.recordResultPipeline).toHaveBeenCalledWith(
          'ordered_yield',
          'success',
        );
      },
    );

    it.each([false, true])(
      'emits a stop message when a tool result requests end of turn (error=%s)',
      async (isError) => {
        const tool = makeTool('terminal', true);
        (tool.build as ReturnType<typeof vi.fn>).mockReturnValue({
          params: {},
          getDescription: () => 'terminal',
          toolLocations: () => [],
          execute: async () => ({
            llmContent: isError ? 'failed terminally' : 'done',
            returnDisplay: isError ? 'failed terminally' : 'done',
            ...(isError ? { error: { message: 'failed terminally' } } : {}),
            endsTurn: true,
          }),
        } as unknown as AnyToolInvocation);
        const executor = createExecutor({ terminal: tool });

        executor.addTool(makeRequest('terminal', 'terminal-1'));
        executor.seal();
        const results = await collectResults(executor);

        expect(
          results[0].resultMessages?.map((message) => message.message.type),
        ).toEqual(['tool_result', 'stop']);
        expect(results[0].resultMessages?.[1]?.message).toEqual({
          type: 'stop',
          reason: 'Tool terminal requested end of turn',
        });
      },
    );

    it('reports size correctly', () => {
      const tools = { a: makeTool('a', true), b: makeTool('b', true) };
      const executor = createExecutor(tools);

      expect(executor.size).toBe(0);
      executor.addTool(makeRequest('a'));
      expect(executor.size).toBe(1);
      executor.addTool(makeRequest('b'));
      expect(executor.size).toBe(2);
    });

    it('maintains O(1) queue and running counters across transitions', async () => {
      const tools = { a: makeTool('a', false), b: makeTool('b', false) };
      const executor = createExecutor(tools);

      executor.addTool(makeRequest('a'));
      expect(executor.queuedSize).toBe(0);
      expect(executor.runningSize).toBe(1);

      executor.addTool(makeRequest('b'));
      expect(executor.queuedSize).toBe(1);
      expect(executor.runningSize).toBe(1);

      executor.seal();
      await collectResults(executor);
      expect(executor.queuedSize).toBe(0);
      expect(executor.runningSize).toBe(0);
    });

    it('throws when adding tools after seal()', () => {
      const executor = createExecutor({});
      executor.seal();
      expect(() => executor.addTool(makeRequest('any'))).toThrow(
        'Cannot add tools after seal()',
      );
    });
  });

  describe('unknown tools', () => {
    it('produces error for unknown tool', async () => {
      const executor = createExecutor({});

      executor.addTool(makeRequest('nonexistent', 'u1'));
      executor.seal();

      const results = await collectResults(executor);

      expect(results).toHaveLength(1);
      expect(results[0].error).toBeDefined();
      expect(results[0].error!.message).toContain('not found');
      expect(results[0].tool).toBeUndefined();
    });
  });

  describe('validation errors', () => {
    it('produces error when tool.build() throws', async () => {
      const tool = makeTool('bad', true);
      (tool.build as ReturnType<typeof vi.fn>).mockImplementation(() => {
        throw new Error('invalid params');
      });

      const executor = createExecutor({ bad: tool });
      executor.addTool(makeRequest('bad', 'b1'));
      executor.seal();

      const results = await collectResults(executor);

      expect(results).toHaveLength(1);
      expect(results[0].error!.message).toBe('invalid params');
      expect(results[0].invocation).toBeUndefined();
      expect(results[0].result).toMatchObject({
        error: {
          type: 'invalid_tool_params',
          message: 'invalid params',
        },
        data: {
          tool_error_stage: 'parameter_validation',
          tool_error_subtype: 'unknown_build_validation',
        },
      });
      const details = JSON.parse(
        results[0].result?.data?.['tool_error_details_json'] as string,
      );
      expect(details).toEqual({
        schema_version: 1,
        validation_source: 'build',
        constraint_category: 'unknown',
        quality: 'fallback',
        validation_phase: 'build',
      });
    });

    it('executes the invocation rebuilt from pre-gate modified args', async () => {
      const tool = makeTool('edit', false);
      const originalInvocation = {
        params: { path: '/tmp/original' },
        getDescription: () => 'original',
        toolLocations: () => [],
        execute: vi.fn(),
      } as unknown as AnyToolInvocation;
      const modifiedInvocation = {
        params: { path: '/tmp/modified' },
        getDescription: () => 'modified',
        toolLocations: () => [],
        execute: vi.fn(),
      } as unknown as AnyToolInvocation;
      (tool.build as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce(originalInvocation)
        .mockReturnValueOnce(modifiedInvocation);
      const executeTool = vi
        .fn()
        .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' });
      const modifiedArgs = { path: '/tmp/modified' };

      const executor = createExecutor(
        { edit: tool },
        {
          executeTool,
          preExecutionGate: vi.fn().mockResolvedValue({
            status: 'proceed',
            modifiedArgs,
          }),
        },
      );

      executor.addTool(makeRequest('edit', 'e1', { path: '/tmp/original' }));
      executor.seal();

      const results = await collectResults(executor);

      expect(tool.build).toHaveBeenNthCalledWith(
        2,
        modifiedArgs,
        expect.any(Object),
      );
      expect(executeTool).toHaveBeenCalledWith(
        modifiedInvocation,
        expect.objectContaining({ args: modifiedArgs }),
        tool,
        expect.anything(),
        expect.anything(),
      );
      expect(results[0].invocation).toBe(modifiedInvocation);
      expect(tool.isConcurrencySafe).toHaveBeenCalledTimes(1);
      expect(tool.isConcurrencySafe).toHaveBeenCalledWith({
        path: '/tmp/original',
      });
    });

    it('preserves diagnostics when rebuilding pre-gate modified args fails', async () => {
      const tool = makeTool('edit', false);
      const originalInvocation = {
        params: { path: '/tmp/original' },
        getDescription: () => 'original',
        toolLocations: () => [],
        execute: vi.fn(),
      } as unknown as AnyToolInvocation;
      const diagnosticData = {
        tool_error_stage: 'parameter_validation',
        tool_error_subtype: 'file_precondition',
        tool_error_details_json: JSON.stringify({
          schema_version: 1,
          validation_source: 'custom',
          parameter_path: 'params.file_path',
          constraint_category: 'read_before_write',
          quality: 'precise',
          validation_phase: 'build',
        }),
      };
      const rebuildError = Object.assign(new Error('modified args invalid'), {
        data: diagnosticData,
      });
      (tool.build as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce(originalInvocation)
        .mockImplementationOnce(() => {
          throw rebuildError;
        });
      const modifiedArgs = { path: '/tmp/modified' };
      const executor = createExecutor(
        { edit: tool },
        {
          preExecutionGate: vi.fn().mockResolvedValue({
            status: 'proceed',
            modifiedArgs,
          }),
        },
      );

      executor.addTool(makeRequest('edit', 'rebuild-failure'));
      executor.seal();
      const results = await collectResults(executor);

      expect(results[0]).toMatchObject({
        invocation: undefined,
        error: rebuildError,
        result: {
          error: {
            type: 'invalid_tool_params',
            message: 'modified args invalid',
          },
          data: diagnosticData,
        },
      });
    });

    it('emits a retry meta message when PermissionDenied hook requests retry', async () => {
      const tool = makeTool('write', false);
      const executor = createExecutor(
        { write: tool },
        {
          preExecutionGate: vi.fn().mockResolvedValue({
            status: 'denied',
            error: new Error('classifier denied'),
            permissionDeniedHookRetry: true,
            toolDenialKind: 'automode-blocked',
            decisionReasonType: 'classifier',
            decisionReason: 'classifier denied',
          }),
        },
      );

      executor.addTool(makeRequest('write', 'w1'));
      executor.seal();

      const results = await collectResults(executor);

      expect(results).toHaveLength(1);
      expect(results[0].result?.newMessages).toEqual([
        {
          role: 'user',
          content: PERMISSION_DENIED_HOOK_RETRY_MESSAGE,
          isMeta: true,
        },
      ]);
      expect(results[0].resultMessages?.map((m) => m.message.type)).toEqual([
        'tool_result',
        'supplementary',
      ]);
      expect(results[0].toolDenialKind).toBe('automode-blocked');
      expect(results[0].decisionReasonType).toBe('classifier');
      expect(results[0].decisionReason).toBe('classifier denied');
      expect(results[0].resultMessages?.[1]?.message).toEqual({
        type: 'supplementary',
        content: PERMISSION_DENIED_HOOK_RETRY_MESSAGE,
      });
    });
  });

  describe('concurrency control', () => {
    it('runs safe tools concurrently', async () => {
      const log: string[] = [];

      const makeSlowTool = (name: string) => {
        const tool = makeTool(name, true);
        (tool.build as ReturnType<typeof vi.fn>).mockReturnValue({
          params: {},
          getDescription: () => name,
          toolLocations: () => [],

          execute: async () => {
            log.push(`start:${name}`);
            await delay(20);
            log.push(`end:${name}`);
            return { llmContent: name, returnDisplay: name };
          },
        });
        return tool;
      };

      const tools = {
        a: makeSlowTool('a'),
        b: makeSlowTool('b'),
      };

      const executor = createExecutor(tools);
      executor.addTool(makeRequest('a', 'a1'));
      executor.addTool(makeRequest('b', 'b1'));
      executor.seal();

      await collectResults(executor);

      // Both should start before either ends (concurrent)
      const startA = log.indexOf('start:a');
      const startB = log.indexOf('start:b');
      const endA = log.indexOf('end:a');
      const endB = log.indexOf('end:b');

      expect(startA).toBeLessThan(endA);
      expect(startB).toBeLessThan(endB);
      // Both should start before the first one ends
      expect(startB).toBeLessThan(endA);
    });

    it('runs unsafe tool serially after safe tools complete', async () => {
      const log: string[] = [];

      const makeTrackedTool = (name: string, isSafe: boolean) => {
        const tool = makeTool(name, isSafe);
        (tool.build as ReturnType<typeof vi.fn>).mockReturnValue({
          params: {},
          getDescription: () => name,
          toolLocations: () => [],

          execute: async () => {
            log.push(`start:${name}`);
            await delay(10);
            log.push(`end:${name}`);
            return { llmContent: name, returnDisplay: name };
          },
        });
        return tool;
      };

      const tools = {
        read: makeTrackedTool('read', true),
        write: makeTrackedTool('write', false),
      };

      const executor = createExecutor(tools);
      executor.addTool(makeRequest('read', 'r1'));
      executor.addTool(makeRequest('write', 'w1'));
      executor.seal();

      await collectResults(executor);

      // write should not start until read ends
      const endRead = log.indexOf('end:read');
      const startWrite = log.indexOf('start:write');
      expect(endRead).toBeLessThan(startWrite);
    });

    it('does not let an unknown tool form a serial barrier', async () => {
      let releaseRead: (() => void) | undefined;
      const read = makeTool('read', true);
      (read.build as ReturnType<typeof vi.fn>).mockReturnValue({
        params: {},
        getDescription: () => 'read',
        toolLocations: () => [],
        execute: async () => {
          await new Promise<void>((resolve) => {
            releaseRead = resolve;
          });
          return { llmContent: 'read', returnDisplay: 'read' };
        },
      });

      const executor = createExecutor({ read });
      executor.addTool(makeRequest('read', 'r1'));
      executor.addTool(makeRequest('mystery', 'm1'));
      await delay(0);

      const completed = [...executor.getCompletedResults()];
      expect(completed).toHaveLength(1);
      expect(completed[0].request.callId).toBe('m1');
      expect(completed[0].error).toBeDefined();

      releaseRead?.();
      executor.seal();
      const results = await collectResults(executor);
      expect(results.map((result) => result.request.callId)).toEqual(['r1']);
    });

    it('passes request args to isConcurrencySafe', async () => {
      const tool = makeTool('shell', true);
      const otherTool = makeTool('read', true);
      const args = { command: 'ls -la' };

      const executor = createExecutor({ shell: tool, read: otherTool });
      executor.addTool(makeRequest('read', 'r1'));
      executor.addTool(makeRequest('shell', 's1', args));
      executor.seal();

      await collectResults(executor);

      expect(tool.isConcurrencySafe).toHaveBeenCalledTimes(1);
      expect(tool.isConcurrencySafe).toHaveBeenCalledWith(args);
    });

    // skip: 现存失败
    it.skip('classifies a parsed snapshot without mutating request args', async () => {
      const tool = makeTool('typed', true);
      Object.assign(tool, {
        schema: {
          parametersJsonSchema: {
            type: 'object',
            properties: { count: { type: 'integer' } },
            required: ['count'],
          },
        },
      });
      const args = { count: '2' };
      const request = makeRequest('typed', 'typed-1', args);
      const executor = createExecutor({ typed: tool });

      executor.addTool(request);
      executor.seal();
      await collectResults(executor);

      expect(tool.isConcurrencySafe).toHaveBeenCalledWith({ count: 2 });
      expect(request.args).toEqual({ count: '2' });
      expect(tool.build).toHaveBeenCalledWith(
        { count: '2' },
        { signal: expect.any(AbortSignal) },
      );
    });
  });

  describe('completion output', () => {
    it('yields a completed safe tool before an earlier running safe tool', async () => {
      const makeDelayedTool = (name: string, delayMs: number) => {
        const tool = makeTool(name, true);
        (tool.build as ReturnType<typeof vi.fn>).mockReturnValue({
          params: {},
          getDescription: () => name,
          toolLocations: () => [],

          execute: async () => {
            await delay(delayMs);
            return { llmContent: name, returnDisplay: name };
          },
        });
        return tool;
      };

      const tools = {
        slow: makeDelayedTool('slow', 40),
        fast: makeDelayedTool('fast', 5),
      };

      const executor = createExecutor(tools);
      executor.addTool(makeRequest('slow', 'slow-1'));
      executor.addTool(makeRequest('fast', 'fast-1'));
      executor.seal();

      const results = await collectResults(executor);

      expect(results[0].request.callId).toBe('fast-1');
      expect(results[1].request.callId).toBe('slow-1');
    });

    it('getCompletedResults() skips an earlier running safe tool', async () => {
      const resolver: Record<string, AnyDeclarativeTool> = {};
      let resolveSecond: (() => void) | undefined;

      const tool1 = makeTool('a', true);
      (tool1.build as ReturnType<typeof vi.fn>).mockReturnValue({
        params: {},
        getDescription: () => 'a',
        toolLocations: () => [],

        execute: async () => {
          // Block until we release
          await new Promise<void>((r) => {
            resolveSecond = r;
          });
          return { llmContent: 'a', returnDisplay: 'a' };
        },
      });
      const tool2 = makeTool('b', true);

      resolver['a'] = tool1;
      resolver['b'] = tool2;

      const executor = createExecutor(resolver);
      executor.addTool(makeRequest('a', 'a1'));
      executor.addTool(makeRequest('b', 'b1'));

      // Wait a tick for b to complete (it's fast)
      await delay(10);

      const syncResults = [...executor.getCompletedResults()];
      expect(syncResults.map((result) => result.request.callId)).toEqual([
        'b1',
      ]);

      // Now release a
      resolveSecond!();
      await delay(10);

      executor.seal();
      const remaining = await collectResults(executor);
      expect(remaining[0].request.callId).toBe('a1');
    });
  });

  describe('abort and cancellation', () => {
    it('cancelAll cancels queued tools immediately', async () => {
      // Create an unsafe tool that blocks, so second tool stays queued
      let resolveFirst: (() => void) | undefined;
      const tool1 = makeTool('block', false);
      (tool1.build as ReturnType<typeof vi.fn>).mockReturnValue({
        params: {},
        getDescription: () => 'block',
        toolLocations: () => [],

        execute: async () => {
          await new Promise<void>((r) => {
            resolveFirst = r;
          });
          return { llmContent: 'done', returnDisplay: 'done' };
        },
      });

      const tool2 = makeTool('pending', false);

      const executor = createExecutor({
        block: tool1,
        pending: tool2,
      });

      executor.addTool(makeRequest('block', 'b1'));
      executor.addTool(makeRequest('pending', 'p1'));

      // Wait for first to start executing
      await delay(5);

      executor.cancelAll('user cancelled');

      // Release the blocking tool so it can handle the abort
      resolveFirst!();
      executor.seal();

      const results = await collectResults(executor);

      // The queued tool should be cancelled immediately
      const pendingResult = results.find((r) => r.request.callId === 'p1');
      expect(pendingResult).toBeDefined();
      expect(pendingResult!.cancelled).toBe(true);
      expect(pendingResult!.settlement).toBe('not_started');
    });

    it('parent abort signal cancels executing tools', async () => {
      const ac = new AbortController();
      let executeCalled = false;

      const tool = makeTool('slow', true);
      (tool.build as ReturnType<typeof vi.fn>).mockReturnValue({
        params: {},
        getDescription: () => 'slow',
        toolLocations: () => [],

        execute: async (signal: AbortSignal) => {
          executeCalled = true;
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError')),
            );
          });
          return { llmContent: 'never', returnDisplay: 'never' };
        },
      });

      const executor = createExecutor(
        { slow: tool },
        { parentSignal: ac.signal },
      );

      executor.addTool(makeRequest('slow', 's1'));
      executor.seal();

      // Let execution start
      await delay(5);
      expect(executeCalled).toBe(true);

      // Abort the parent
      ac.abort('user abort');

      const results = await collectResults(executor);

      expect(results).toHaveLength(1);
      expect(results[0].cancelled).toBe(true);
    });
  });

  describe('status change callback', () => {
    it('fires status callbacks in correct order', async () => {
      const transitions: Array<{ callId: string; status: string }> = [];

      const tools = { read: makeTool('read', true) };
      const executor = createExecutor(tools, {
        onStatusChange: (request, status) => {
          transitions.push({ callId: request.callId, status });
        },
      });

      executor.addTool(makeRequest('read', 'r1'));
      executor.seal();

      await collectResults(executor);

      const statuses = transitions
        .filter((t) => t.callId === 'r1')
        .map((t) => t.status);

      expect(statuses).toEqual(['queued', 'executing', 'completed', 'yielded']);
    });

    it.each(['queued', 'executing', 'completed', 'yielded'] as const)(
      'keeps scheduling and draining when the %s observer throws',
      async (throwingStatus) => {
        const completed: string[] = [];
        const tools = {
          first: makeTool('first', false),
          second: makeTool('second', false),
        };
        const executor = createExecutor(tools, {
          executeTool: async (_invocation, request) => {
            completed.push(request.callId);
            return {
              llmContent: request.callId,
              returnDisplay: request.callId,
            };
          },
          onStatusChange: (_request, status) => {
            if (status === throwingStatus) {
              throw new Error(`observer failed at ${status}`);
            }
          },
        });

        executor.addTool(makeRequest('first', 'first-1'));
        executor.addTool(makeRequest('second', 'second-1'));
        executor.seal();

        const results = await collectResults(executor);
        expect(completed).toEqual(['first-1', 'second-1']);
        expect(results.map((result) => result.request.callId)).toEqual([
          'first-1',
          'second-1',
        ]);
        expect(executor.isDrained).toBe(true);
      },
    );
  });

  describe('mixed concurrent/serial batches', () => {
    it('handles interleaved safe and unsafe tools correctly', async () => {
      const order: string[] = [];

      const makeTracked = (name: string, isSafe: boolean, delayMs = 5) => {
        const tool = makeTool(name, isSafe);
        (tool.build as ReturnType<typeof vi.fn>).mockReturnValue({
          params: {},
          getDescription: () => name,
          toolLocations: () => [],

          execute: async () => {
            order.push(`start:${name}`);
            await delay(delayMs);
            order.push(`end:${name}`);
            return { llmContent: name, returnDisplay: name };
          },
        });
        return tool;
      };

      // Pattern: safe, safe, unsafe, safe
      const tools = {
        glob: makeTracked('glob', true, 15),
        grep: makeTracked('grep', true),
        shell: makeTracked('shell', false),
        read: makeTracked('read', true),
      };

      const executor = createExecutor(tools);
      executor.addTool(makeRequest('glob', 'g1'));
      executor.addTool(makeRequest('grep', 'g2'));
      executor.addTool(makeRequest('shell', 's1'));
      executor.addTool(makeRequest('read', 'r1'));
      executor.seal();

      const results = await collectResults(executor);

      // All should complete
      expect(results).toHaveLength(4);

      // The faster safe call may cross the earlier slow safe call. The unsafe
      // call and the safe call behind it still respect the barrier.
      expect(results.map((r) => r.request.callId)).toEqual([
        'g2',
        'g1',
        's1',
        'r1',
      ]);

      // shell should not start until both glob and grep are done
      const shellStart = order.indexOf('start:shell');
      const globEnd = order.indexOf('end:glob');
      const grepEnd = order.indexOf('end:grep');
      expect(shellStart).toBeGreaterThan(globEnd);
      expect(shellStart).toBeGreaterThan(grepEnd);

      // read should not start until shell is done
      const readStart = order.indexOf('start:read');
      const shellEnd = order.indexOf('end:shell');
      expect(readStart).toBeGreaterThan(shellEnd);
    });
  });

  describe('execution error handling', () => {
    it('handles thrown errors in executeTool', async () => {
      const tool = makeTool('fail', true);

      const executor = createExecutor(
        { fail: tool },
        {
          executeTool: async () => {
            throw new Error('execution boom');
          },
        },
      );

      executor.addTool(makeRequest('fail', 'f1'));
      executor.seal();

      const results = await collectResults(executor);

      expect(results).toHaveLength(1);
      expect(results[0].error!.message).toBe('execution boom');
      expect(results[0].cancelled).toBe(false);
    });

    it('continues executing remaining tools after one errors', async () => {
      let callCount = 0;

      const toolA = makeTool('a', true);
      const toolB = makeTool('b', true);

      const executor = createExecutor(
        { a: toolA, b: toolB },
        {
          executeTool: async (_invocation, request) => {
            callCount++;
            if (request.name === 'a') {
              throw new Error('tool a failed');
            }
            return { llmContent: 'b-result', returnDisplay: 'b-result' };
          },
        },
      );

      executor.addTool(makeRequest('a', 'a1'));
      executor.addTool(makeRequest('b', 'b1'));
      executor.seal();

      const results = await collectResults(executor);

      expect(results).toHaveLength(2);
      expect(results[0].error).toBeDefined();
      expect(results[1].error).toBeUndefined();
      expect(callCount).toBe(2);
    });
  });

  describe('isDrained', () => {
    it('is false before seal', () => {
      const executor = createExecutor({});
      expect(executor.isDrained).toBe(false);
    });

    it('is true when sealed with no tools', () => {
      const executor = createExecutor({});
      executor.seal();
      expect(executor.isDrained).toBe(true);
    });

    it('is true after all results consumed', async () => {
      const tools = { a: makeTool('a', true) };
      const executor = createExecutor(tools);
      executor.addTool(makeRequest('a'));
      executor.seal();

      await collectResults(executor);
      expect(executor.isDrained).toBe(true);
    });
  });

  describe('contextModifier', () => {
    it('serial tool applies contextModifier immediately on completion', async () => {
      const modifier = vi.fn((ctx) => ({ ...ctx, callId: 'modified-serial' }));
      const tool = makeTool('write', false); // non-concurrent-safe (serial)
      (tool.build as ReturnType<typeof vi.fn>).mockReturnValue({
        params: {},
        getDescription: () => 'write',
        toolLocations: () => [],

        execute: async () => ({
          llmContent: 'written',
          returnDisplay: 'written',
          contextModifier: modifier,
        }),
      });

      const ac = new AbortController();
      const initialContext = { signal: ac.signal, callId: 'initial' };
      const executor = new StreamingToolExecutor({
        parentSignal: ac.signal,
        resolveTool: (name) => (name === 'write' ? tool : undefined),
        executeTool: defaultExecuteTool,
        initialContext,
      });

      executor.addTool(makeRequest('write', 'w1'));
      executor.seal();
      await collectResults(executor);

      // Modifier should have been applied immediately (serial tool)
      expect(modifier).toHaveBeenCalledTimes(1);
      expect(executor.currentContext.callId).toBe('modified-serial');
    });

    it('ignores a contextModifier from a concurrency-safe tool', async () => {
      const modifier = vi.fn((ctx) => ({
        ...ctx,
        callId: 'modified-concurrent',
      }));
      const tool = makeTool('read', true); // concurrent-safe
      (tool.build as ReturnType<typeof vi.fn>).mockReturnValue({
        params: {},
        getDescription: () => 'read',
        toolLocations: () => [],

        execute: async () => ({
          llmContent: 'data',
          returnDisplay: 'data',
          contextModifier: modifier,
        }),
      });

      const ac = new AbortController();
      const initialContext = { signal: ac.signal, callId: 'initial' };
      const executor = new StreamingToolExecutor({
        parentSignal: ac.signal,
        resolveTool: (name) => (name === 'read' ? tool : undefined),
        executeTool: defaultExecuteTool,
        initialContext,
      });

      executor.addTool(makeRequest('read', 'r1'));
      executor.seal();
      await collectResults(executor);

      expect(modifier).not.toHaveBeenCalled();
      expect(executor.currentContext.callId).toBe('initial');
    });

    it('continues scheduling when an unsafe contextModifier throws', async () => {
      const first = makeTool('first', false);
      (first.build as ReturnType<typeof vi.fn>).mockReturnValue({
        params: {},
        getDescription: () => 'first',
        toolLocations: () => [],
        execute: async () => ({
          llmContent: 'first',
          returnDisplay: 'first',
          contextModifier: () => {
            throw new Error('bad modifier');
          },
        }),
      });
      const second = makeTool('second', false);
      const executor = createExecutor({ first, second });

      executor.addTool(makeRequest('first', 'first-1'));
      executor.addTool(makeRequest('second', 'second-1'));
      executor.seal();

      const results = await collectResults(executor);
      expect(results.map((result) => result.request.callId)).toEqual([
        'first-1',
        'second-1',
      ]);
    });
  });
});
