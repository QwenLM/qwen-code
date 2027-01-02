/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  convertToolResultToCompletedToolCall,
  createToolExecuteCallback,
  createToolPreExecutionGate,
  formatPermissionContextEvidence,
  summarizePermissionContext,
  type ToolGateOptions,
} from './pre-execution-gate.js';
import { completedToolCallToResult } from './tool-result-conversion.js';
import type { PermissionContext } from '../../permissions/manager/types.js';
import { evaluatePreToolUseHook } from '../../hooks/preToolUseEvaluation.js';
import { createPermissionManager } from '../../test-utils/config.js';
import type { ConfigService } from '../../config-service/config-service.js';
import type { PermissionPolicySnapshot } from '../../permissions/manager/policy.js';
import type { AskHandler } from '../../permissions/manager/decision/index.js';
import {
  withPermissionRequestHookHandler,
  type PermissionRequestHookBridge,
} from '../../permissions/ask-handler/ask-handler.js';
import type { ToolPermissionReason } from '../../tools/tool-checkers/checker-reasons.js';
import { PermissionTelemetry } from '../../permissions/permission-telemetry.js';
import { runToolUseLifecycle } from '../../tools/tool-execution-lifecycle.js';
import type {
  AnyToolInvocation,
  AnyDeclarativeTool,
} from '../../tools/tools.js';
import type { ToolCallRequestInfo } from '../types.js';

vi.mock('../../hooks/preToolUseEvaluation.js');

function makeRequest(
  overrides: Partial<ToolCallRequestInfo> = {},
): ToolCallRequestInfo {
  return {
    callId: 'call-1',
    name: 'test-tool',
    args: {},
    prompt_id: 'prompt-1',
    toolCallScopeId: 'root',
    ...overrides,
  };
}

function makeTool(name: string): AnyDeclarativeTool {
  return {
    name,
    build: vi.fn().mockReturnValue({}),
    isConcurrencySafe: () => true,
  } as unknown as AnyDeclarativeTool;
}

function makeGateOptions(overrides: Partial<ToolGateOptions>): ToolGateOptions {
  return {
    resolveTool: vi.fn(),
    toolExecutor: {
      execute: vi.fn().mockResolvedValue({
        result: { llmContent: 'ok', returnDisplay: 'Success' },
      }),
    } as unknown as ToolGateOptions['toolExecutor'],
    state: {
      updateStatus: vi.fn(),
      updateArgs: vi.fn(),
      finalizeCall: vi.fn(),
    } as unknown as ToolGateOptions['state'],
    config: {
      getPermissionMode: () => 'yolo',
      getSessionId: () => 'session-1',
      getHookSystem: () => undefined,
      permissionTelemetry: new PermissionTelemetry(),
    } as unknown as ToolGateOptions['config'],
    context: {} as ToolGateOptions['context'],
    toolCallScopeId: 'root',
    ...overrides,
  };
}

describe('managed approval handoff from gate to execution', () => {
  it('still prompts for an outside-workspace redirect after a hook allows Bash', async () => {
    const { initializeShellParsers } = await import(
      '../../utils/shell-utils.js'
    );
    await initializeShellParsers();
    const askHandler = vi.fn<AskHandler<ToolPermissionReason>>(async () => ({
      kind: 'rejected',
    }));
    const permission = createPermissionManager({
      cwd: '/repo',
      permissionMode: 'default',
      askHandler,
      checkerDeps: {
        skill: {
          isAllowedForMainSession: () => true,
          isDisabled: () => false,
          hasOnlySafeProperties: () => true,
        },
        mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
      },
    });
    const options = makeGateOptions({
      context: { permission } as ToolGateOptions['context'],
    });
    const request = makeRequest({
      name: 'Bash',
      args: { command: 'echo hi > /elsewhere/out.txt' },
    });
    vi.mocked(evaluatePreToolUseHook).mockResolvedValue({
      status: 'continue',
      hookDecision: 'allow',
    });
    const result = await createToolPreExecutionGate(options)(
      { params: request.args } as AnyToolInvocation,
      request,
      makeTool('Bash'),
      new AbortController().signal,
    );
    expect(askHandler).toHaveBeenCalledOnce();
    expect(result.status).toBe('denied');
    expect(options.toolExecutor.execute).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.mocked(evaluatePreToolUseHook).mockResolvedValue({
      status: 'continue',
    } as Awaited<ReturnType<typeof evaluatePreToolUseHook>>);
  });
  function setup(
    initial: PermissionPolicySnapshot['rules'],
    handler?: AskHandler<ToolPermissionReason>,
    permissionContext?: ToolGateOptions['context']['permissionContext'],
  ) {
    let rules = initial;
    const source: ConfigService = {
      start: async () => {},
      stop: async () => {},
      getValue: <T>() => ({ disabledModes: [], rules }) as T,
      onValueChange: () => () => {},
      onError: () => () => {},
    };
    const permission = createPermissionManager({
      cwd: '/repo',
      permissionMode: 'yolo',
      organizationPolicy: source,
      askHandler: handler,
      checkerDeps: {
        skill: {
          isAllowedForMainSession: () => true,
          isDisabled: () => false,
          hasOnlySafeProperties: () => true,
        },
        mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
      },
    });
    const options = makeGateOptions({
      context: {
        permission,
        permissionContext,
      } as ToolGateOptions['context'],
    });
    const request = makeRequest({
      name: 'Agent',
      args: { subagent_type: 'explore' },
    });
    const invocation = { params: request.args } as AnyToolInvocation;
    const tool = makeTool('Agent');
    const signal = new AbortController().signal;
    const gate = createToolPreExecutionGate(options);
    const execute = createToolExecuteCallback(options);
    return {
      permission,
      request,
      options,
      invocation,
      tool,
      signal,
      gate: () => gate(invocation, request, tool, signal),
      execute: () => execute(invocation, request, tool, signal),
      update(next: PermissionPolicySnapshot['rules']) {
        rules = next;
      },
    };
  }

  it('blocks execution when managed deny arrives during approval', async () => {
    const handler = vi.fn<AskHandler<ToolPermissionReason>>(async () => {
      s.update({ deny: ['Agent(Explore)'], ask: [] });
      return { kind: 'approved' };
    });
    const s = setup({ deny: [], ask: ['Agent(Explore)'] }, handler);
    const result = await runToolUseLifecycle({
      invocation: s.invocation,
      request: s.request,
      tool: s.tool,
      signal: s.signal,
      preExecutionGate: createToolPreExecutionGate(s.options),
      execute: (invocation, signal) =>
        createToolExecuteCallback(s.options)(
          invocation,
          s.request,
          s.tool,
          signal,
        ),
    });
    expect(result.stage).toBe('pre-gate');
    expect(result.preExecutionStatus).toBe('denied');
    expect(handler).toHaveBeenCalledOnce();
    expect(s.options.toolExecutor.execute).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'checks approved args before rebuilding and executing (denied=%s)',
    async (denied) => {
      const input = { subagent_type: 'build' };
      const handler = vi.fn<AskHandler<ToolPermissionReason>>(async () => ({
        kind: 'approved',
        input,
      }));
      const s = setup(
        { deny: denied ? ['Agent(Build)'] : [], ask: ['Agent(Explore)'] },
        handler,
      );
      vi.mocked(s.tool.build).mockReturnValue({
        params: input,
      } as AnyToolInvocation);
      const result = await runToolUseLifecycle({
        invocation: s.invocation,
        request: s.request,
        tool: s.tool,
        signal: s.signal,
        preExecutionGate: createToolPreExecutionGate(s.options),
        execute: (invocation, signal) =>
          createToolExecuteCallback(s.options)(
            invocation,
            s.request,
            s.tool,
            signal,
          ),
      });
      expect(handler).toHaveBeenCalledOnce();
      expect(s.options.toolExecutor.execute).toHaveBeenCalledTimes(
        denied ? 0 : 1,
      );
      if (denied) {
        expect(result.preExecutionStatus).toBe('denied');
        expect(s.tool.build).not.toHaveBeenCalled();
      } else {
        expect(s.request.args).toEqual(input);
        expect(s.tool.build).toHaveBeenCalledWith(input, undefined);
        expect(
          vi.mocked(s.options.toolExecutor.execute).mock.calls[0][0].call,
        ).toMatchObject({ invocation: { params: input } });
      }
    },
  );

  it('does not duplicate an unchanged managed approval', async () => {
    const handler = vi.fn<AskHandler<ToolPermissionReason>>(async () => ({
      kind: 'approved',
    }));
    const s = setup({ deny: [], ask: ['Agent(Explore)'] }, handler);
    expect((await s.gate()).status).toBe('proceed');
    expect((await s.execute()).error).toBeUndefined();
    expect(handler).toHaveBeenCalledOnce();
  });

  it('keeps parallel calls with the same external call id separate', async () => {
    const s = setup({ deny: ['Agent(Build)'], ask: [] });
    const second = { ...s.request, args: { subagent_type: 'explore' } };
    const invocation = { params: second.args } as AnyToolInvocation;
    expect((await s.gate()).status).toBe('proceed');
    expect(
      (
        await createToolPreExecutionGate(s.options)(
          invocation,
          second,
          s.tool,
          s.signal,
        )
      ).status,
    ).toBe('proceed');
    await s.execute();
    expect(
      (
        await createToolExecuteCallback(s.options)(
          invocation,
          second,
          s.tool,
          s.signal,
        )
      ).error,
    ).toBeUndefined();
    expect(s.options.toolExecutor.execute).toHaveBeenCalledTimes(2);
  });
  it('preserves ordinary execution without command rules', async () => {
    const s = setup(undefined);
    await s.gate();
    expect((await s.execute()).error).toBeUndefined();
    expect(s.options.toolExecutor.execute).toHaveBeenCalledOnce();
  });

  it('carries the host fallback denial to the model and blocks execution', async () => {
    const bridge = {
      getVerdict: async () => undefined,
    } as unknown as PermissionRequestHookBridge;
    const handler = withPermissionRequestHookHandler(
      undefined,
      bridge,
      undefined,
      { kind: 'rejected', reason: 'non-interactive: not executed' },
    ) as unknown as AskHandler<ToolPermissionReason>;
    const s = setup({ deny: [], ask: ['Agent(Explore)'] }, handler);
    const result = await runToolUseLifecycle({
      invocation: s.invocation,
      request: s.request,
      tool: s.tool,
      signal: s.signal,
      preExecutionGate: createToolPreExecutionGate(s.options),
      execute: (invocation, signal) =>
        createToolExecuteCallback(s.options)(
          invocation,
          s.request,
          s.tool,
          signal,
        ),
    });
    expect(result.stage).toBe('pre-gate');
    expect(result.preExecutionStatus).toBe('denied');
    expect(result.error?.message).toBe('non-interactive: not executed');
    expect(s.options.toolExecutor.execute).not.toHaveBeenCalled();
  });

  it('explains a non-prompting context denial without invoking the session handler', async () => {
    const handler = vi.fn<AskHandler<ToolPermissionReason>>(async () => ({
      kind: 'approved',
    }));
    const s = setup({ deny: [], ask: ['Agent(Explore)'] }, handler, () => ({
      canPrompt: false,
    }));
    const result = await runToolUseLifecycle({
      invocation: s.invocation,
      request: s.request,
      tool: s.tool,
      signal: s.signal,
      preExecutionGate: createToolPreExecutionGate(s.options),
      execute: (invocation, signal) =>
        createToolExecuteCallback(s.options)(
          invocation,
          s.request,
          s.tool,
          signal,
        ),
    });
    const completed = convertToolResultToCompletedToolCall(
      {
        request: s.request,
        tool: s.tool,
        invocation: s.invocation,
        result: undefined,
        error: result.error,
        cancelled: false,
        durationMs: 0,
      },
      'root',
      undefined,
    );
    const modelResult = completedToolCallToResult(completed);

    expect(result.preExecutionStatus).toBe('denied');
    expect(modelResult).toMatchObject({
      is_error: true,
      content: expect.stringContaining(
        'approval requests are disabled in this execution context',
      ),
    });
    expect(modelResult.content).toContain('The action was NOT performed');
    expect(handler).not.toHaveBeenCalled();
    expect(s.options.toolExecutor.execute).not.toHaveBeenCalled();
  });

  it('allows execution after managed command rules are cleared', async () => {
    const s = setup({ deny: ['Agent(Build)'], ask: [] });
    await s.gate();
    s.update({ deny: [], ask: [] });
    expect((await s.execute()).error).toBeUndefined();
    expect(s.options.toolExecutor.execute).toHaveBeenCalledOnce();
  });
});

describe('classifier cancellation through gate and lifecycle', () => {
  it.each(['toolCheck', 'recheck', 'prompt_race'] as const)(
    'keeps %s classifier abort cancelled without PermissionDenied or user rejection',
    async (source) => {
      vi.mocked(evaluatePreToolUseHook).mockResolvedValue({
        status: 'continue',
      });
      const first = {
        kind: 'deny' as const,
        extra: {
          autoClassifier: { outcome: 'aborted' as const },
          denialReason: {
            message: 'stale classifier block',
            denialKind: 'automode-blocked' as const,
            attribution: {
              type: 'classifier' as const,
              classifier: 'auto-mode',
              reason: 'stale',
            },
          },
        },
      };
      const decision = {
        kind: 'deny' as const,
        decidedBy:
          source === 'toolCheck' ? ('toolCheck' as const) : ('ask' as const),
        toolName: 'Bash',
        input: { command: 'chmod +x script.sh' },
        toolCheck:
          source === 'toolCheck'
            ? first
            : { kind: 'ask' as const, reason: first.extra.denialReason },
        history: source === 'toolCheck' ? [] : [first],
        stages: [],
        ...(source === 'recheck' ? { settlement: 'aborted' as const } : {}),
        ...(source === 'prompt_race'
          ? {
              settlement: 'rejected' as const,
              denialMessage: 'User rejected tool use.',
            }
          : {}),
      };
      const check = vi.fn().mockResolvedValue(decision);
      const hook = vi.fn().mockResolvedValue({});
      const options = makeGateOptions({
        context: {
          permission: { check },
        } as unknown as ToolGateOptions['context'],
        config: {
          getPermissionMode: () => 'auto',
          getSessionId: () => 'session-1',
          getHookSystem: () => ({ firePermissionDeniedEvent: hook }),
          permissionTelemetry: new PermissionTelemetry(),
        } as unknown as ToolGateOptions['config'],
      });
      if (source === 'prompt_race')
        options.config.permissionTelemetry.askMetrics.record('call-1', {
          winnerParty: 'prompt',
        });
      const request = makeRequest({ name: 'Bash', args: decision.input });
      const execute = vi.fn();
      const result = await runToolUseLifecycle({
        invocation: { params: request.args } as AnyToolInvocation,
        request,
        tool: makeTool('Bash'),
        signal: new AbortController().signal,
        preExecutionGate: createToolPreExecutionGate(options),
        execute,
      });
      expect(result).toMatchObject({
        cancelled: true,
        stage: 'pre-gate',
        preExecutionStatus: 'cancelled',
        toolDenialKind: 'cancelled',
      });
      expect(result.userFeedback).toBeUndefined();
      expect(result.error?.message).not.toContain('User rejected');
      expect(hook).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(decision.settlement).toBe(
        source === 'recheck'
          ? 'aborted'
          : source === 'prompt_race'
            ? 'rejected'
            : undefined,
      );
    },
  );
});

describe('permission-check context 日志', () => {
  const originalFile = 'x'.repeat(16_384);

  function subagentContext(messageCount: number): PermissionContext {
    const messages = Array.from({ length: messageCount }, (_, index) => ({
      role: 'user',
      content: `edit ${index}`,
      toolUseResult: {
        filePath: '/repo/large.ts',
        originalFile,
      },
    }));
    return {
      agentId: 'ageneral-purpose-1',
      scene: 'fork:custom-agent',
      mode: 'auto',
      canPrompt: true,
      messages,
      rules: {
        allow: { session: ['Bash(ls)', 'Edit(/repo/**)'] },
        deny: {},
        ask: {},
      },
      additionalRules: { allow: {}, deny: {}, ask: {} },
      additionalDirectories: ['/repo'],
      skillRules: {
        grants: ['g1'],
        disabled: new Set(['d1']),
        safeProperties: new Set(),
      },
    } as unknown as PermissionContext;
  }

  function evidenceLine(context: PermissionContext): string {
    return formatPermissionContextEvidence({
      toolName: 'Edit',
      callId: 'call-1',
      agentId: context.agentId,
      context,
    });
  }

  it('只记录结构性摘要，不输出消息正文、原文件或规则原文', () => {
    const line = evidenceLine(subagentContext(80));

    expect(line).toContain('"messages":80');
    expect(line).toContain('"allow":2');
    expect(line).toContain('"grants":1');
    expect(line).toContain('"additionalDirectories":1');
    expect(line).not.toContain(originalFile);
    expect(line).not.toContain('Edit(/repo/**)');
    expect(line.length).toBeLessThan(1_000);
  });

  it('连续编辑时日志体积随调用次数线性增长，而不是平方', () => {
    let total20 = 0;
    let total80 = 0;
    for (let count = 1; count <= 80; count += 1) {
      const length = evidenceLine(subagentContext(count)).length;
      if (count <= 20) total20 += length;
      total80 += length;
    }

    // 同一份 16KB 原始文件累积到 80 次编辑：全量序列化约 1.3MB 且每次检查重写，
    // 摘要后每行长度几乎不变，总量按次数线性增长（80/20 次约 4 倍，不是 16 倍）。
    expect(total80).toBeLessThan(40_000);
    expect(total80 / total20).toBeLessThan(6);
  });

  it('主会话空上下文保持最小摘要', () => {
    expect(summarizePermissionContext({ scene: 'main' })).toEqual({
      scene: 'main',
      messages: 0,
      additionalDirectories: 0,
    });
  });
});
