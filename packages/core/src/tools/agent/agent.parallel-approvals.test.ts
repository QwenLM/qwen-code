/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentEventType,
  type AgentApprovalRequestEvent,
  type AgentEventEmitter,
  type AgentToolOutputUpdateEvent,
} from '../../agents/runtime/agent-events.js';
import type { AgentHeadless } from '../../agents/runtime/agent-headless.js';
import { AgentTerminateMode } from '../../agents/runtime/agent-types.js';
import { SubagentManager } from '../../subagents/subagent-manager.js';
import { makeFakeConfig } from '../../test-utils/config.js';
import { ToolRegistry } from '../tool-registry.js';
import {
  ToolConfirmationOutcome,
  type AgentResultDisplay,
  type ToolCallConfirmationDetails,
} from '../tools.js';
import { AgentTool } from './agent.js';

describe('approvals of one parallel batch in a foreground subagent', () => {
  let emitter: AgentEventEmitter;
  /** The titles of the prompts, in the order the user sees them. */
  let shown: Array<string | undefined>;
  let display: AgentResultDisplay;
  let finishAgent: () => Promise<unknown>;

  const event = (callId: string) => ({
    subagentId: 'sub-1',
    round: 1,
    callId,
    name: 'run_shell_command',
    timestamp: 1,
  });
  const ask = (callId: string, respond = vi.fn()) => {
    emitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, {
      ...event(callId),
      description: 'true',
      confirmationDetails: { type: 'exec', title: callId },
      respond,
    } as unknown as AgentApprovalRequestEvent);
    return respond;
  };
  const finish = (callId: string) =>
    emitter.emit(AgentEventType.TOOL_RESULT, {
      ...event(callId),
      success: true,
    });
  const resolve = (callId: string) =>
    emitter.emit(AgentEventType.TOOL_APPROVAL_RESOLVED, event(callId));
  const nestedOutput = (
    output: Partial<AgentResultDisplay> = {},
    parentCallId = 'agent',
  ) =>
    emitter.emit(AgentEventType.TOOL_OUTPUT_UPDATE, {
      ...event(parentCallId),
      outputChunk: {
        type: 'task_execution',
        subagentName: 'nested',
        ...output,
      },
    } as AgentToolOutputUpdateEvent);
  const nestedPrompt = (
    title: string,
    callId = title,
    onConfirm = vi.fn(),
  ) => ({
    pendingConfirmation: {
      type: 'exec',
      title,
      command: 'preview',
      rootCommand: 'preview',
      onConfirm,
    } satisfies ToolCallConfirmationDetails,
    pendingConfirmationCallId: callId,
  });
  const answer = (outcome = ToolConfirmationOutcome.ProceedOnce) =>
    display.pendingConfirmation!.onConfirm(outcome);
  /** An answer that the scheduler takes only when `settle` is called. */
  const slowAnswer = () => {
    let settle!: (error?: Error) => void;
    const respond = vi.fn(
      () =>
        new Promise<void>((done, fail) => {
          settle = (error) => (error ? fail(error) : done());
        }),
    );
    return { respond, settle: (error?: Error) => settle(error) };
  };

  beforeEach(async () => {
    const config = makeFakeConfig({ interactive: true });
    let stop!: () => void;
    const execute = vi.fn(() => new Promise<void>((done) => (stop = done)));
    const manager = new SubagentManager(config);
    vi.spyOn(manager, 'loadSubagent').mockResolvedValue({
      name: 'helper',
      description: 'Helps with the task',
      systemPrompt: 'Do the task',
      level: 'project',
    });
    vi.spyOn(manager, 'createAgentHeadless').mockResolvedValue({
      subagent: {
        execute,
        getCore: () => ({ modelConfig: { model: 'fake-model' } }),
        getFinalText: () => 'Done',
        getExecutionSummary: () => ({}),
        getTerminateMode: () => AgentTerminateMode.GOAL,
        getLastError: () => undefined,
      } as unknown as AgentHeadless,
      dispose: async () => {},
    });
    config.getSubagentManager = () => manager;
    const registry = new ToolRegistry(config);
    config.getToolRegistry = () => registry;
    config.getContentGeneratorConfig = () => ({ model: 'fake-model' });
    const invocation = new AgentTool(config).build({
      description: 'delegate',
      prompt: 'Do the task',
      subagent_type: 'helper',
      run_in_background: false,
    }) as ReturnType<AgentTool['build']> & { eventEmitter: AgentEventEmitter };
    shown = [];
    const run = invocation.execute(new AbortController().signal, (output) => {
      display = output as AgentResultDisplay;
      const title = display.pendingConfirmation?.title;
      if (title !== shown.at(-1)) shown.push(title);
    });
    finishAgent = () => {
      stop();
      return run;
    };
    await vi.waitFor(() => expect(execute).toHaveBeenCalled());
    emitter = invocation.eventEmitter;
  });

  afterEach(() => finishAgent());

  it.each<[string, (callId: string) => unknown, number]>([
    ['is answered', () => answer(), 1],
    ['has a result', finish, 0],
    ['no longer waits', resolve, 0],
  ])('shows the next prompt when a call %s', async (_, settle, answers) => {
    const responds = [ask('a'), ask('b')];
    for (const callId of ['a', 'b']) {
      expect(display.pendingConfirmation?.title).toBe(callId);
      expect(display.pendingConfirmationCallId).toBe(callId);
      expect(display.pendingConfirmationKey).toEqual(expect.any(String));
      await settle(callId);
    }
    expect(display.pendingConfirmation).toBeUndefined();
    expect(display.pendingConfirmationCallId).toBeUndefined();
    expect(display.pendingConfirmationKey).toBeUndefined();
    for (const respond of responds) {
      expect(respond).toHaveBeenCalledTimes(answers);
    }
  });

  it.each([undefined, new Error('boom')])(
    'shows nothing new while an answer settles (%s)',
    async (error) => {
      const { respond, settle } = slowAnswer();
      ask('a', respond);
      ask('b');
      emitter.emit(AgentEventType.TOOL_CALL, {
        ...event('unrelated'),
        args: {},
        description: 'true',
      });
      const answered = answer(ToolConfirmationOutcome.ProceedAlways);
      finish('unrelated');
      ask('c');
      expect(shown).toEqual(['a', undefined]);
      expect(display.toolCalls).toMatchObject([
        { callId: 'a', status: 'executing' },
        { callId: 'b', status: 'awaiting_approval' },
        { callId: 'unrelated', status: 'success' },
        { callId: 'c', status: 'awaiting_approval' },
      ]);

      settle(error);
      await (error
        ? expect(answered).rejects.toBe(error)
        : expect(answered).resolves.toBeUndefined());
      expect(shown).toEqual(['a', undefined, 'b']);
    },
  );

  it('skips a call that the answer to another one approves', async () => {
    const { respond, settle } = slowAnswer();
    ask('a', respond);
    ask('b');
    ask('c');
    const answered = answer(ToolConfirmationOutcome.ProceedAlways);
    resolve('b');
    expect(shown).toEqual(['a', undefined]);
    settle();
    await answered;
    expect(shown).toEqual(['a', undefined, 'c']);
  });

  it('shows the approval of a call that the answered call makes', async () => {
    const { respond, settle } = slowAnswer();
    ask('a', respond);
    const answered = answer();
    resolve('a');
    ask('a:code:1');
    ask('a:code:2');
    expect(shown).toEqual(['a', undefined, 'a:code:1']);
    settle();
    await answered;
    expect(shown).toEqual(['a', undefined, 'a:code:1']);
  });

  it('keeps the other prompts when one is declined', async () => {
    const respondA = ask('a');
    const respondB = ask('b');
    await answer(ToolConfirmationOutcome.Cancel);
    expect(respondA).toHaveBeenCalledExactlyOnceWith(
      ToolConfirmationOutcome.Cancel,
      undefined,
    );
    expect(display.pendingConfirmation?.title).toBe('b');
    expect(respondB).not.toHaveBeenCalled();
  });

  it('shows the prompts of an agent that this one started', async () => {
    emitter.emit(AgentEventType.TOOL_CALL, {
      ...event('agent'),
      args: {},
      description: 'nested',
    });
    ask('a');
    const first = nestedPrompt('n1');
    nestedOutput(first);
    expect(display).toMatchObject({
      pendingConfirmationCallId: 'a',
      pendingConfirmationAgent: undefined,
    });
    await answer();
    expect(display).toMatchObject({
      ...first,
      pendingConfirmationAgent: 'nested',
    });

    nestedOutput();
    nestedOutput({
      ...nestedPrompt('n2'),
      pendingConfirmationAgent: 'deeper',
      pendingConfirmationKey: 'deep-request',
    });
    expect(display).toMatchObject({
      pendingConfirmationCallId: 'n2',
      pendingConfirmationAgent: 'deeper',
      pendingConfirmationKey: 'deep-request',
    });
    finish('agent');
    expect(shown).toEqual(['a', undefined, 'n1', undefined, 'n2', undefined]);
  });

  it('keeps approvals with the same call ID separate across nested agents', async () => {
    const firstResponse = vi.fn(async () => {
      nestedOutput({}, 'first-agent');
    });
    const secondResponse = vi.fn(async () => {
      nestedOutput({}, 'second-agent');
    });
    const first = nestedPrompt('first', 'shared-call', firstResponse);
    nestedOutput(first, 'first-agent');
    const firstKey = display.pendingConfirmationKey;
    nestedOutput(
      nestedPrompt('second', 'shared-call', secondResponse),
      'second-agent',
    );
    nestedOutput(first, 'first-agent');
    expect(display.pendingConfirmationKey).toBe(firstKey);

    await answer(ToolConfirmationOutcome.Cancel);
    expect(firstResponse).toHaveBeenCalledOnce();
    expect(secondResponse).not.toHaveBeenCalled();
    expect(display.pendingConfirmationCallId).toBe('shared-call');
    expect(display.pendingConfirmationKey).toEqual(expect.any(String));
    expect(display.pendingConfirmationKey).not.toBe(firstKey);

    await answer(ToolConfirmationOutcome.Cancel);
    expect(secondResponse).toHaveBeenCalledOnce();
    expect(display.pendingConfirmationKey).toBeUndefined();
  });
});
