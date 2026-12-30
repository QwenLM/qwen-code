/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SubAgentTracker } from './SubAgentTracker.js';
import type { SessionContext } from './types.js';
import type {
  AgentEventEmitter,
  Config,
  ToolRegistry,
  AgentStartEvent,
  AgentToolCallEvent,
  AgentToolResultEvent,
  AgentApprovalRequestEvent,
  AgentStreamTextEvent,
  AgentUsageEvent,
  ToolEditConfirmationDetails,
  ToolInfoConfirmationDetails,
  AnyDeclarativeTool,
} from '@qwen-code/qwen-code-core';
import { BackgroundTaskRegistry } from '@qwen-code/qwen-code-core/agents/background-tasks.js';
import { AgentEventType } from '@qwen-code/qwen-code-core/agents/runtime/agent-events.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import {
  Kind,
  ToolConfirmationOutcome,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import type {
  AgentSideConnection,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import { EventEmitter } from 'node:events';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { CHILD_NOTIFICATIONS } from '@qwen-code/acp-protocol/child/methods.js';
import { SessionPermissionQueue } from './session-permission-queue.js';

// Helper to create a mock AgentToolCallEvent with required fields
function createToolCallEvent(
  overrides: Partial<AgentToolCallEvent> & { name: string; callId: string },
): AgentToolCallEvent {
  return {
    subagentId: 'test-subagent',
    round: 1,
    timestamp: Date.now(),
    description: `Calling ${overrides.name}`,
    args: {},
    ...overrides,
  };
}

// Helper to create a mock AgentToolResultEvent with required fields
function createToolResultEvent(
  overrides: Partial<AgentToolResultEvent> & {
    name: string;
    callId: string;
    success: boolean;
  },
): AgentToolResultEvent {
  return {
    subagentId: 'test-subagent',
    round: 1,
    timestamp: Date.now(),
    ...overrides,
  };
}

// Helper to create a mock AgentApprovalRequestEvent with required fields
function createApprovalEvent(
  overrides: Partial<AgentApprovalRequestEvent> & {
    name: string;
    callId: string;
    confirmationDetails: AgentApprovalRequestEvent['confirmationDetails'];
    respond: AgentApprovalRequestEvent['respond'];
  },
): AgentApprovalRequestEvent {
  return {
    subagentId: 'test-subagent',
    round: 1,
    timestamp: Date.now(),
    description: `Awaiting approval for ${overrides.name}`,
    args: {},
    ...overrides,
  };
}

// Helper to create edit confirmation details
function createEditConfirmation(
  overrides: Partial<Omit<ToolEditConfirmationDetails, 'onConfirm' | 'type'>>,
): Omit<ToolEditConfirmationDetails, 'onConfirm'> {
  return {
    type: 'edit',
    title: 'Edit file',
    fileName: '/test.ts',
    filePath: '/test.ts',
    fileDiff: '',
    originalContent: '',
    newContent: '',
    ...overrides,
  };
}

// Helper to create info confirmation details
function createInfoConfirmation(
  overrides?: Partial<Omit<ToolInfoConfirmationDetails, 'onConfirm' | 'type'>>,
): Omit<ToolInfoConfirmationDetails, 'onConfirm'> {
  return {
    type: 'info',
    title: 'Tool requires approval',
    prompt: 'Allow this action?',
    ...overrides,
  };
}

// Helper to create a mock AgentStreamTextEvent with required fields
function createStreamTextEvent(
  overrides: Partial<AgentStreamTextEvent> & { text: string },
): AgentStreamTextEvent {
  return {
    subagentId: 'test-subagent',
    round: 1,
    timestamp: Date.now(),
    ...overrides,
  };
}

describe('SubAgentTracker', () => {
  let mockContext: SessionContext;
  let mockClient: AgentSideConnection;
  let sendUpdateSpy: ReturnType<typeof vi.fn>;
  let requestPermissionSpy: ReturnType<typeof vi.fn>;
  let tracker: SubAgentTracker;
  let eventEmitter: AgentEventEmitter;
  let abortController: AbortController;
  let registry: BackgroundTaskRegistry;

  beforeEach(() => {
    registry = new BackgroundTaskRegistry();
    sendUpdateSpy = vi.fn().mockResolvedValue(undefined);
    requestPermissionSpy = vi.fn().mockResolvedValue({
      outcome: { optionId: ToolConfirmationOutcome.ProceedOnce },
    });

    const mockToolRegistry = {
      getTool: vi.fn().mockReturnValue(null),
    } as unknown as ToolRegistry;

    mockContext = {
      sessionId: 'test-session-id',
      config: {
        getToolRegistry: () => mockToolRegistry,
        getBackgroundTaskRegistry: () => registry,
      } as unknown as Config,
      sendUpdate: sendUpdateSpy,
    };

    mockClient = {
      requestPermission: requestPermissionSpy,
    } as unknown as AgentSideConnection;

    tracker = new SubAgentTracker(
      mockContext,
      mockClient,
      'parent-call-123',
      'test-subagent',
    );
    eventEmitter = new EventEmitter() as unknown as AgentEventEmitter;
    abortController = new AbortController();
  });

  it('forwards lifecycle metadata after cancellation for an admitted tool without replacing output', async () => {
    const cleanups = tracker.setup(eventEmitter, abortController.signal);
    const call = createToolCallEvent({ name: 'shell', callId: 'same' });
    eventEmitter.emit(AgentEventType.TOOL_CALL, call);
    const lifecycle = {
      v: 1 as const,
      kind: 'tool' as const,
      sessionId: 'original',
      executionId: 'execution',
      callId: 'same',
      toolName: 'shell',
      subagentId: call.subagentId,
      phase: 'started' as const,
      executionStatus: 'running' as const,
      startedAt: 100,
    };
    eventEmitter.emit(AgentEventType.TOOL_OUTPUT_UPDATE, {
      subagentId: call.subagentId,
      round: 1,
      callId: 'same',
      outputChunk: '',
      timestamp: 100,
      lifecycle,
    });
    abortController.abort();
    cleanups[0]();
    const ended = {
      ...lifecycle,
      phase: 'ended' as const,
      executionStatus: 'cancelled' as const,
      outcome: 'cancelled' as const,
      endedAt: 120,
      executionDurationMs: 20,
    };
    eventEmitter.emit(
      AgentEventType.TOOL_RESULT,
      createToolResultEvent({
        name: 'shell',
        callId: 'same',
        success: false,
        lifecycle: ended,
      }),
    );
    await Promise.resolve();
    const frames = sendUpdateSpy.mock.calls
      .map(([update]) => update)
      .filter((update) => update._meta?.toolLifecycle);
    expect(frames.map((update) => update._meta.toolLifecycle)).toEqual([
      lifecycle,
      ended,
    ]);
    expect(
      frames.every(
        (update) => update.content === undefined && update.status === undefined,
      ),
    ).toBe(true);
    cleanups[0]();
    expect(
      (eventEmitter as unknown as EventEmitter).listenerCount(
        AgentEventType.TOOL_OUTPUT_UPDATE,
      ),
    ).toBe(0);
  });

  describe('setup', () => {
    it.each([
      ['GENERAL-PURPOSE', 'general-purpose'],
      ['mixed-casereviewer', 'Mixed-CaseReviewer'],
    ])(
      'uses START definition %s → %s for stream and tool frames',
      async (raw, name) => {
        tracker = new SubAgentTracker(
          mockContext,
          mockClient,
          'parent-call-123',
          raw,
          undefined,
          undefined,
          undefined,
          { agentName: '/root/reviewer', depth: 1, kind: 'teammate' },
        );
        const cleanups = tracker.setup(eventEmitter, abortController.signal);
        const start = {
          subagentId: 'test-subagent',
          name,
          tools: ['read_file'],
          timestamp: Date.now(),
        } satisfies AgentStartEvent;
        eventEmitter.emit(AgentEventType.START, start);
        eventEmitter.emit(
          AgentEventType.STREAM_TEXT,
          createStreamTextEvent({ text: 'Resolved definition output' }),
        );
        eventEmitter.emit(
          AgentEventType.TOOL_CALL,
          createToolCallEvent({ name: 'read_file', callId: 'canonical-call' }),
        );
        eventEmitter.emit(
          AgentEventType.TOOL_RESULT,
          createToolResultEvent({
            name: 'read_file',
            callId: 'canonical-call',
            success: true,
          }),
        );

        await vi.waitFor(() => expect(sendUpdateSpy).toHaveBeenCalledTimes(4));
        const agent = {
          agentName: `/root/reviewer/${name}`,
          depth: 2,
          kind: 'subagent',
        };
        expect(tracker.agentIdentity).toEqual(agent);
        expect(
          sendUpdateSpy.mock.calls.map(([update]) => update.sessionUpdate),
        ).toEqual([
          'agent_message_chunk',
          'tool_call_update',
          'tool_call',
          'tool_call_update',
        ]);
        for (const [update] of sendUpdateSpy.mock.calls) {
          expect(update._meta).toEqual(
            expect.objectContaining({ subagentType: name, agent }),
          );
        }

        cleanups[0]();
        expect(
          (eventEmitter as unknown as EventEmitter).listenerCount(
            AgentEventType.START,
          ),
        ).toBe(0);
        eventEmitter.emit(AgentEventType.START, { ...start, name: 'detached' });
        expect(tracker.agentIdentity).toEqual(agent);
      },
    );

    it('should return cleanup function', () => {
      const cleanups = tracker.setup(eventEmitter, abortController.signal);

      expect(cleanups).toHaveLength(1);
      expect(typeof cleanups[0]).toBe('function');
    });

    it('should register event listeners', () => {
      const onSpy = vi.spyOn(eventEmitter, 'on');

      tracker.setup(eventEmitter, abortController.signal);

      expect(onSpy).toHaveBeenCalledWith(
        AgentEventType.TOOL_CALL,
        expect.any(Function),
      );
      expect(onSpy).toHaveBeenCalledWith(
        AgentEventType.TOOL_RESULT,
        expect.any(Function),
      );
      expect(onSpy).toHaveBeenCalledWith(
        AgentEventType.TOOL_WAITING_APPROVAL,
        expect.any(Function),
      );
      expect(onSpy).toHaveBeenCalledWith(
        AgentEventType.STREAM_TEXT,
        expect.any(Function),
      );
    });

    it('should remove event listeners on cleanup', () => {
      const offSpy = vi.spyOn(eventEmitter, 'off');
      const cleanups = tracker.setup(eventEmitter, abortController.signal);

      cleanups[0]();

      expect(offSpy).toHaveBeenCalledWith(
        AgentEventType.TOOL_CALL,
        expect.any(Function),
      );
      expect(offSpy).toHaveBeenCalledWith(
        AgentEventType.TOOL_RESULT,
        expect.any(Function),
      );
      expect(offSpy).toHaveBeenCalledWith(
        AgentEventType.TOOL_WAITING_APPROVAL,
        expect.any(Function),
      );
      expect(offSpy).toHaveBeenCalledWith(
        AgentEventType.STREAM_TEXT,
        expect.any(Function),
      );
    });
  });

  describe('tool call handling', () => {
    it('should emit tool_call on TOOL_CALL event', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const event = createToolCallEvent({
        name: 'read_file',
        callId: 'call-123',
        args: { path: '/test.ts' },
        description: 'Reading file',
      });

      eventEmitter.emit(AgentEventType.TOOL_CALL, event);

      // Allow async operations to complete
      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });

      // ToolCallEmitter resolves metadata from registry - uses toolName when tool not found
      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'tool_call',
          toolCallId: 'call-123',
          status: 'pending',
          title: 'read_file',
          content: [],
          locations: [],
          kind: 'other',
          rawInput: { path: '/test.ts' },
          _meta: expect.objectContaining({
            toolName: 'read_file',
            parentToolCallId: 'parent-call-123',
            subagentType: 'test-subagent',
          }),
        }),
      );
    });

    it('attributes a Skill request to the tracking Agent call', async () => {
      tracker.setup(eventEmitter, abortController.signal);
      eventEmitter.emit(
        AgentEventType.TOOL_CALL,
        createToolCallEvent({
          name: 'skill',
          callId: 'child',
          args: { skill: 'probe' },
        }),
      );
      await vi.waitFor(() =>
        expect(sendUpdateSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionUpdate: 'tool_call',
            toolCallId: 'child',
            rawInput: { skill: 'probe' },
            _meta: expect.objectContaining({
              parentToolCallId: 'parent-call-123',
              skillActivation: { trigger: 'auto' },
            }),
          }),
        ),
      );
    });

    it('should skip tool_call for TodoWriteTool', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const event = createToolCallEvent({
        name: ToolNames.TODO_WRITE,
        callId: 'call-todo',
        args: { todos: [] },
      });

      eventEmitter.emit(AgentEventType.TOOL_CALL, event);

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });

    it('should emit progress update to parent on TOOL_CALL event', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const event = createToolCallEvent({
        name: 'read_file',
        callId: 'call-123',
        args: { path: 'test.ts' },
        description: 'Reading file',
      });

      eventEmitter.emit(AgentEventType.TOOL_CALL, event);

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'parent-call-123',
          status: 'in_progress',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: expect.stringContaining('read_file'),
              },
            },
          ],
          _meta: expect.objectContaining({
            subagentType: 'test-subagent',
            subagentProgress: true,
            provenance: 'subagent',
          }),
        }),
      );
    });

    it('should not emit when aborted', async () => {
      tracker.setup(eventEmitter, abortController.signal);
      abortController.abort();

      const event = createToolCallEvent({
        name: 'read_file',
        callId: 'call-123',
        args: {},
      });

      eventEmitter.emit(AgentEventType.TOOL_CALL, event);

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });

    it('uses enriched message when tool description is available', async () => {
      tracker.setup(eventEmitter, abortController.signal);
      const mockToolRegistry =
        mockContext.config.getToolRegistry() as unknown as {
          getTool: ReturnType<typeof vi.fn>;
        };
      mockToolRegistry.getTool = vi.fn().mockReturnValue({
        displayName: 'ReadFile',
        getDescription: () => 'Reading file',
      });
      eventEmitter.emit(
        AgentEventType.TOOL_CALL,
        createToolCallEvent({
          name: 'read_file',
          callId: 'call-enriched',
          args: { path: 'test.ts' },
          description: 'Reading file',
        }),
      );
      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });
      const text = sendUpdateSpy.mock.calls[0][0].content[0].content.text;
      expect(text).toBe('ReadFile: Reading file');
    });

    it('falls back to Running tool: <name> when tool description throws', async () => {
      tracker.setup(eventEmitter, abortController.signal);
      const mockToolRegistry =
        mockContext.config.getToolRegistry() as unknown as {
          getTool: ReturnType<typeof vi.fn>;
        };
      mockToolRegistry.getTool = vi.fn().mockReturnValue({
        displayName: 'ReadFile',
        getDescription: () => {
          throw new Error('boom');
        },
      });
      eventEmitter.emit(
        AgentEventType.TOOL_CALL,
        createToolCallEvent({
          name: 'read_file',
          callId: 'call-fallback',
          args: { path: 'test.ts' },
          description: undefined, // force fallback path
        }),
      );
      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });
      const text = sendUpdateSpy.mock.calls[0][0].content[0].content.text;
      expect(text).toBe('Running tool: ReadFile');
    });
  });

  describe('tool result handling', () => {
    it('should emit tool_call_update on TOOL_RESULT event', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      // First emit tool call to store state
      eventEmitter.emit(
        AgentEventType.TOOL_CALL,
        createToolCallEvent({
          name: 'read_file',
          callId: 'call-123',
          args: { path: '/test.ts' },
        }),
      );

      // Then emit result
      const resultEvent = createToolResultEvent({
        name: 'read_file',
        callId: 'call-123',
        success: true,
        resultDisplay: 'File contents',
      });

      eventEmitter.emit(AgentEventType.TOOL_RESULT, resultEvent);

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-123',
            status: 'completed',
            _meta: expect.objectContaining({
              toolName: 'read_file',
              parentToolCallId: 'parent-call-123',
              subagentType: 'test-subagent',
            }),
          }),
        );
      });
    });

    it('should emit failed status on unsuccessful result', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const resultEvent = createToolResultEvent({
        name: 'read_file',
        callId: 'call-fail',
        success: false,
        resultDisplay: undefined,
      });

      eventEmitter.emit(AgentEventType.TOOL_RESULT, resultEvent);

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionUpdate: 'tool_call_update',
            status: 'failed',
            _meta: expect.objectContaining({
              toolName: 'read_file',
              parentToolCallId: 'parent-call-123',
              subagentType: 'test-subagent',
            }),
          }),
        );
      });
    });

    it('treats rejected nested tool updates as best-effort', async () => {
      sendUpdateSpy.mockRejectedValue(new Error('client unavailable'));
      tracker.setup(eventEmitter, abortController.signal);

      eventEmitter.emit(
        AgentEventType.TOOL_CALL,
        createToolCallEvent({
          name: 'read_file',
          callId: 'call-best-effort',
          args: { path: '/test.ts' },
        }),
      );
      eventEmitter.emit(
        AgentEventType.TOOL_RESULT,
        createToolResultEvent({
          name: 'read_file',
          callId: 'call-best-effort',
          success: true,
          resultDisplay: 'contents',
        }),
      );

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalledTimes(3);
      });
      await Promise.resolve();
    });

    // Subagent todo state is isolated from the parent session plan: a
    // subagent's TodoWrite result must not promote into a session-level
    // plan update. The guard lives in ToolCallEmitter.emitResult, keyed on
    // the subagentMeta this tracker stamps onto every emit.

    it('does not promote a subagent TodoWrite as the session plan', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      eventEmitter.emit(
        AgentEventType.TOOL_CALL,
        createToolCallEvent({
          name: ToolNames.TODO_WRITE,
          callId: 'call-todo',
          args: {
            todos: [{ id: '1', content: 'Task 1', status: 'pending' }],
          },
        }),
      );

      const resultEvent = createToolResultEvent({
        name: ToolNames.TODO_WRITE,
        callId: 'call-todo',
        success: true,
        resultDisplay: JSON.stringify({
          type: 'todo_list',
          todos: [{ id: '1', content: 'Task 1', status: 'completed' }],
        }),
      });

      eventEmitter.emit(AgentEventType.TOOL_RESULT, resultEvent);

      // emitResult is fire-and-forget; flush the microtask queue before
      // asserting so a regression that re-enables plan emission is caught.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sendUpdateSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({ sessionUpdate: 'plan' }),
      );
    });

    it('should clean up state after result', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      eventEmitter.emit(
        AgentEventType.TOOL_CALL,
        createToolCallEvent({
          name: 'test_tool',
          callId: 'call-cleanup',
          args: { test: true },
        }),
      );

      eventEmitter.emit(
        AgentEventType.TOOL_RESULT,
        createToolResultEvent({
          name: 'test_tool',
          callId: 'call-cleanup',
          success: true,
        }),
      );

      // Emit another result for same callId - should not have stored args
      sendUpdateSpy.mockClear();
      eventEmitter.emit(
        AgentEventType.TOOL_RESULT,
        createToolResultEvent({
          name: 'test_tool',
          callId: 'call-cleanup',
          success: true,
        }),
      );

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });

      // Second call should not have args from first call
      // (state was cleaned up)
    });
  });

  describe('approval handling', () => {
    it('should request permission from client', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: 'edit_file',
        callId: 'call-edit',
        description: 'Editing file',
        confirmationDetails: createEditConfirmation({
          fileName: '/test.ts',
          originalContent: 'old',
          newContent: 'new',
        }),
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(requestPermissionSpy).toHaveBeenCalled();
      });

      expect(requestPermissionSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'test-session-id',
          toolCall: expect.objectContaining({
            toolCallId: 'call-edit',
            status: 'pending',
            content: [
              {
                type: 'diff',
                path: '/test.ts',
                oldText: 'old',
                newText: 'new',
              },
            ],
            // Second producer path must mirror the tool name onto _meta so
            // consumers (e.g. the Agent prompt) get the same identity the
            // primary path in Session.ts provides.
            _meta: expect.objectContaining({ toolName: 'edit_file' }),
          }),
        }),
      );
    });

    const waitIn = (agentId: string, parentAgentId: string | null) => {
      registry.register({
        agentId,
        parentAgentId,
        description: agentId,
        isBackgrounded: false,
        status: 'running',
        startTime: 1,
        abortController: new AbortController(),
        outputFile: `/tmp/${agentId}.jsonl`,
      });
      const emitter = new EventEmitter() as unknown as AgentEventEmitter;
      registry.trackInlineApprovals(agentId, emitter);
      return (callId: string, approvalSignal?: AbortSignal) => {
        const respond = vi.fn().mockResolvedValue(undefined);
        emitter.emit(
          AgentEventType.TOOL_WAITING_APPROVAL,
          createApprovalEvent({
            subagentId: agentId,
            name: 'run_shell_command',
            callId,
            args: { command: `touch ${callId}` },
            confirmationDetails: createInfoConfirmation(),
            approvalSignal,
            respond,
          }),
        );
        return respond;
      };
    };

    it('asks for the calls of agents that its agent starts, at any depth', async () => {
      const [cleanup] = tracker.setup(eventEmitter, abortController.signal);
      eventEmitter.emit(AgentEventType.START, {
        subagentId: 'root',
        name: 'root',
        timestamp: 1,
      } as AgentStartEvent);
      const [root, child, grandchild] = [
        waitIn('root', null),
        waitIn('child', 'root'),
        waitIn('grandchild', 'child'),
      ];
      waitIn('other-root', null);
      const otherChild = waitIn('other-child', 'other-root');

      // The tracker already hears its own agent on the agent's emitter.
      const unasked = [root('root-call'), otherChild('other-call')];
      const asked = [child('child-call'), grandchild('grandchild-call')];
      for (const respond of asked) {
        await vi.waitFor(() =>
          expect(respond).toHaveBeenCalledExactlyOnceWith(
            ToolConfirmationOutcome.ProceedOnce,
            { answers: undefined },
          ),
        );
      }
      cleanup();
      unasked.push(child('late-call'));

      expect(
        requestPermissionSpy.mock.calls.map(
          ([{ toolCall }]) => [toolCall.toolCallId, toolCall.rawInput] as const,
        ),
      ).toEqual([
        ['child-call', { command: 'touch child-call' }],
        ['grandchild-call', { command: 'touch grandchild-call' }],
      ]);
      for (const respond of unasked) expect(respond).not.toHaveBeenCalled();
    });

    it.each(['the agent stops', 'its tool leaves approval'] as const)(
      'withdraws a nested permission when %s',
      async (reason) => {
        let replyToObsoleteRequest!: (
          response: RequestPermissionResponse,
        ) => void;
        requestPermissionSpy.mockReturnValueOnce(
          new Promise<RequestPermissionResponse>((resolve) => {
            replyToObsoleteRequest = resolve;
          }),
        );

        const queue = new SessionPermissionQueue();
        const extNotification = vi.fn().mockResolvedValue(undefined);
        const onPermissionCancel = vi.fn();
        tracker = new SubAgentTracker(
          mockContext,
          mockClient,
          'parent-call-123',
          'root',
          onPermissionCancel,
          (params, signal) =>
            queue.run(
              { requestPermission: requestPermissionSpy, extNotification },
              params,
              signal,
              () => {},
            ),
        );
        const [cleanup] = tracker.setup(eventEmitter, abortController.signal);
        eventEmitter.emit(AgentEventType.START, {
          subagentId: 'root',
          name: 'root',
          tools: [],
          timestamp: 1,
        });

        try {
          const firstAgent = waitIn('first', 'root');
          const approval = new AbortController();
          const obsoleteRespond = firstAgent('first-call', approval.signal);
          await vi.waitFor(() =>
            expect(requestPermissionSpy).toHaveBeenCalledOnce(),
          );
          const firstRequest = requestPermissionSpy.mock
            .calls[0][0] as RequestPermissionRequest;
          const childRequestId =
            firstRequest._meta?.[META_KEYS.childPermissionRequestId];
          expect(childRequestId).toEqual(expect.any(String));

          if (reason === 'the agent stops') {
            registry.cancel('first', { notify: false });
          } else {
            approval.abort();
          }
          const nextApproval = new AbortController();
          const nextAgent =
            reason === 'the agent stops'
              ? waitIn('second', 'root')
              : firstAgent;
          const nextRespond = nextAgent('second-call', nextApproval.signal);
          await vi.waitFor(() =>
            expect(nextRespond).toHaveBeenCalledExactlyOnceWith(
              ToolConfirmationOutcome.ProceedOnce,
              { answers: undefined },
            ),
          );
          nextApproval.abort();

          replyToObsoleteRequest({ outcome: { outcome: 'cancelled' } });
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(extNotification).toHaveBeenCalledExactlyOnceWith(
            CHILD_NOTIFICATIONS.permissionCancelled,
            { sessionId: mockContext.sessionId, childRequestId },
          );
          expect(obsoleteRespond).not.toHaveBeenCalled();
          expect(onPermissionCancel).not.toHaveBeenCalled();
        } finally {
          abortController.abort();
          replyToObsoleteRequest({ outcome: { outcome: 'cancelled' } });
          cleanup();
        }
      },
    );

    it('stamps machine-title provenance on the subagent permission frame', async () => {
      const tool = {
        displayName: 'WriteFile',
        kind: Kind.Edit,
        build: vi.fn().mockReturnValue({
          getDescription: () => 'Writing to مجلد/ملف.ts',
          toolLocations: () => [],
        }),
      } as unknown as AnyDeclarativeTool;
      vi.mocked(mockContext.config.getToolRegistry().getTool).mockReturnValue(
        tool,
      );
      tracker.setup(eventEmitter, abortController.signal);

      const args = { file_path: 'مجلد/ملف.ts', content: 'x' };
      eventEmitter.emit(
        AgentEventType.TOOL_CALL,
        createToolCallEvent({ name: 'write_file', callId: 'call-write', args }),
      );
      eventEmitter.emit(
        AgentEventType.TOOL_WAITING_APPROVAL,
        createApprovalEvent({
          name: 'write_file',
          callId: 'call-write',
          args,
          confirmationDetails: createEditConfirmation({
            fileName: 'ملف.ts',
            filePath: 'مجلد/ملف.ts',
            newContent: 'x',
          }),
          respond: vi.fn().mockResolvedValue(undefined),
        }),
      );

      await vi.waitFor(() => {
        expect(requestPermissionSpy).toHaveBeenCalled();
      });
      expect(requestPermissionSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          toolCall: expect.objectContaining({
            toolCallId: 'call-write',
            title: 'WriteFile: Writing to مجلد/ملف.ts',
            _meta: expect.objectContaining({
              toolName: 'write_file',
              titleIsMachine: true,
            }),
          }),
        }),
      );
    });

    it('should emit progress update to parent on TOOL_WAITING_APPROVAL Event', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: 'edit_file',
        callId: 'call-edit',
        description: 'Editing file',
        confirmationDetails: createEditConfirmation({
          fileName: '/test.ts',
          originalContent: 'old',
          newContent: 'new',
        }),
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'parent-call-123',
          status: 'in_progress',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: expect.stringContaining(
                  'Waiting for permission: edit_file',
                ),
              },
            },
          ],
          _meta: expect.objectContaining({
            subagentType: 'test-subagent',
            subagentProgress: true,
            provenance: 'subagent',
          }),
        }),
      );
    });

    it('should deduplicate progress updates for the same approval callId', async () => {
      tracker.setup(eventEmitter, abortController.signal);
      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: 'edit_file',
        callId: 'call-eidt-dedup',
        description: 'Editing file',
        confirmationDetails: createEditConfirmation({
          fileName: '/test.ts',
          originalContent: 'old',
          newContent: 'new',
        }),
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);
      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });

      const progressCalls = sendUpdateSpy.mock.calls.filter(
        (call) => call[0]?._meta?.subagentProgress === true,
      );
      expect(progressCalls).toHaveLength(1);
    });

    it('should respond to subagent with permission outcome', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: 'test_tool',
        callId: 'call-123',
        confirmationDetails: createInfoConfirmation(),
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(
          ToolConfirmationOutcome.ProceedOnce,
          {
            answers: undefined,
          },
        );
      });
    });

    it('should cancel on permission request failure', async () => {
      requestPermissionSpy.mockRejectedValue(new Error('Network error'));
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: 'test_tool',
        callId: 'call-123',
        confirmationDetails: createInfoConfirmation(),
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel);
      });
    });

    it('should handle cancelled outcome from client', async () => {
      requestPermissionSpy.mockResolvedValue({
        outcome: { outcome: 'cancelled' },
      });
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: 'test_tool',
        callId: 'call-123',
        confirmationDetails: createInfoConfirmation(),
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(
          ToolConfirmationOutcome.Cancel,
          {
            answers: undefined,
          },
        );
      });
    });

    it('cancels outcomes that were not offered to the ACP host', async () => {
      requestPermissionSpy.mockResolvedValue({
        outcome: {
          outcome: 'selected',
          optionId: ToolConfirmationOutcome.ProceedAlwaysProject,
        },
      });
      tracker.setup(eventEmitter, abortController.signal);
      const respondSpy = vi.fn().mockResolvedValue(undefined);
      eventEmitter.emit(
        AgentEventType.TOOL_WAITING_APPROVAL,
        createApprovalEvent({
          name: 'shell',
          callId: 'call-exact-shell',
          confirmationDetails: {
            type: 'exec',
            title: 'Confirm shell',
            command: "python -c 'print(1)'",
            rootCommand: 'python',
            hideAlwaysAllow: true,
            warnings: ['Exact one-off approval required'],
          } as AgentApprovalRequestEvent['confirmationDetails'],
          respond: respondSpy,
        }),
      );

      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel);
      });
    });

    it('hides project persistence for a standalone nested permission', async () => {
      requestPermissionSpy.mockResolvedValue({
        outcome: {
          outcome: 'selected',
          optionId: ToolConfirmationOutcome.ProceedAlwaysProject,
        },
      });
      tracker = new SubAgentTracker(
        mockContext,
        mockClient,
        'parent-call-123',
        'test-subagent',
        undefined,
        (params, signal) => requestPermissionSpy(params, signal),
        {
          allowProjectPersistence: false,
          allowUserPersistence: true,
        },
      );
      tracker.setup(eventEmitter, abortController.signal);
      const respondSpy = vi.fn().mockResolvedValue(undefined);

      eventEmitter.emit(
        AgentEventType.TOOL_WAITING_APPROVAL,
        createApprovalEvent({
          name: 'shell',
          callId: 'call-standalone-shell',
          confirmationDetails: {
            type: 'exec',
            title: 'Confirm shell',
            command: 'git status',
            rootCommand: 'git',
            permissionRules: ['Bash(git status)'],
          } as AgentApprovalRequestEvent['confirmationDetails'],
          respond: respondSpy,
        }),
      );

      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel);
      });
      const request = requestPermissionSpy.mock.calls[0]?.[0] as {
        options: Array<{ optionId: string }>;
      };
      expect(request.options.map((option) => option.optionId)).not.toContain(
        ToolConfirmationOutcome.ProceedAlwaysProject,
      );
      expect(request.options.map((option) => option.optionId)).toContain(
        ToolConfirmationOutcome.ProceedAlwaysUser,
      );
      expect(respondSpy).not.toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedAlwaysProject,
        expect.anything(),
      );
    });

    it('notifies when nested ask_user_question is cancelled', async () => {
      requestPermissionSpy.mockResolvedValue({
        outcome: { outcome: 'cancelled' },
      });
      const onPermissionCancel = vi.fn();
      tracker = new SubAgentTracker(
        mockContext,
        mockClient,
        'parent-call-123',
        'test-subagent',
        onPermissionCancel,
      );
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: ToolNames.ASK_USER_QUESTION,
        callId: 'call-ask',
        confirmationDetails: {
          type: 'ask_user_question',
          title: 'Question',
          questions: [
            {
              header: 'Continue?',
              question: 'Continue?',
              options: [
                { label: 'Yes', description: 'Continue' },
                { label: 'No', description: 'Stop' },
              ],
            },
          ],
        } as AgentApprovalRequestEvent['confirmationDetails'],
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(
          ToolConfirmationOutcome.Cancel,
          {
            answers: undefined,
          },
        );
      });
      expect(onPermissionCancel).toHaveBeenCalledOnce();
      expect(respondSpy.mock.invocationCallOrder[0]).toBeLessThan(
        onPermissionCancel.mock.invocationCallOrder[0],
      );
    });

    it('notifies when a non-question subagent tool is cancelled', async () => {
      requestPermissionSpy.mockResolvedValue({
        outcome: { outcome: 'cancelled' },
      });
      const onPermissionCancel = vi.fn();
      tracker = new SubAgentTracker(
        mockContext,
        mockClient,
        'parent-call-123',
        'test-subagent',
        onPermissionCancel,
      );
      tracker.setup(eventEmitter, abortController.signal);

      const approval = new AbortController();
      const respondSpy = vi.fn(async () => {
        approval.abort();
      });
      const event = createApprovalEvent({
        name: 'shell',
        callId: 'call-shell',
        confirmationDetails: createInfoConfirmation(),
        approvalSignal: approval.signal,
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(
          ToolConfirmationOutcome.Cancel,
          {
            answers: undefined,
          },
        );
      });
      expect(onPermissionCancel).toHaveBeenCalledOnce();
      expect(respondSpy.mock.invocationCallOrder[0]).toBeLessThan(
        onPermissionCancel.mock.invocationCallOrder[0],
      );
    });

    it('notifies when nested permission request fails', async () => {
      requestPermissionSpy.mockRejectedValue(new Error('Network error'));
      const onPermissionCancel = vi.fn();
      tracker = new SubAgentTracker(
        mockContext,
        mockClient,
        'parent-call-123',
        'test-subagent',
        onPermissionCancel,
      );
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: 'shell',
        callId: 'call-shell',
        confirmationDetails: createInfoConfirmation(),
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel);
      });
      expect(onPermissionCancel).toHaveBeenCalledOnce();
      expect(onPermissionCancel.mock.invocationCallOrder[0]).toBeLessThan(
        respondSpy.mock.invocationCallOrder[0],
      );
    });

    it('does not report parent abort as an explicit nested permission cancellation', async () => {
      requestPermissionSpy.mockReturnValue(new Promise<never>(() => {}));
      const onPermissionCancel = vi.fn();
      tracker = new SubAgentTracker(
        mockContext,
        mockClient,
        'parent-call-123',
        'test-subagent',
        onPermissionCancel,
      );
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      eventEmitter.emit(
        AgentEventType.TOOL_WAITING_APPROVAL,
        createApprovalEvent({
          name: 'shell',
          callId: 'call-shell',
          confirmationDetails: createInfoConfirmation(),
          respond: respondSpy,
        }),
      );

      await vi.waitFor(() => {
        expect(requestPermissionSpy).toHaveBeenCalledOnce();
      });
      abortController.abort();
      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel);
      });

      expect(onPermissionCancel).not.toHaveBeenCalled();
    });

    it('notifies when nested permission failure cannot respond', async () => {
      requestPermissionSpy.mockRejectedValue(new Error('Network error'));
      const onPermissionCancel = vi.fn();
      tracker = new SubAgentTracker(
        mockContext,
        mockClient,
        'parent-call-123',
        'test-subagent',
        onPermissionCancel,
      );
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockRejectedValue(new Error('Already closed'));
      const event = createApprovalEvent({
        name: 'shell',
        callId: 'call-shell',
        confirmationDetails: createInfoConfirmation(),
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(onPermissionCancel).toHaveBeenCalledOnce();
      });
      expect(respondSpy).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel);
    });

    it('should forward answers payload from ACP permission responses', async () => {
      Object.assign(mockContext, {
        clientCapabilities: { _meta: { 'qwen.structuredQuestions': true } },
      });
      requestPermissionSpy.mockResolvedValue({
        outcome: {
          outcome: 'selected',
          optionId: ToolConfirmationOutcome.ProceedOnce,
        },
        answers: {
          answer: 'yes',
        },
      });
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const confirmationDetails = {
        type: 'ask_user_question',
        title: 'Question',
        questions: [
          {
            question: 'Continue?',
            header: 'Question',
            options: [],
            multiSelect: false,
          },
        ],
      } satisfies AgentApprovalRequestEvent['confirmationDetails'];
      const event = createApprovalEvent({
        name: 'ask_user_question',
        callId: 'call-ask',
        args: { questions: confirmationDetails.questions },
        confirmationDetails,
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_CALL, createToolCallEvent(event));
      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(
          ToolConfirmationOutcome.ProceedOnce,
          {
            answers: {
              answer: 'yes',
            },
          },
        );
      });
      expect(requestPermissionSpy.mock.calls[0][0].toolCall).toMatchObject({
        rawInput: event.args,
        _meta: { qwenQuestions: confirmationDetails.questions },
      });
    });

    it('uses form elicitation for nested ask_user_question when clientCapabilities.elicitation.form is set', async () => {
      Object.assign(mockContext, {
        clientCapabilities: { elicitation: { form: {} } },
      });
      const elicitationSpy = vi.fn().mockResolvedValue({
        action: 'accept',
        content: { q0: ['Red', 'Blue'] },
      });
      tracker = new SubAgentTracker(
        mockContext,
        mockClient,
        'parent-tool-1',
        'test-subagent',
        undefined,
        requestPermissionSpy,
        undefined,
        undefined,
        elicitationSpy,
      );
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: ToolNames.ASK_USER_QUESTION,
        callId: 'call-nested-elicit',
        confirmationDetails: {
          type: 'ask_user_question',
          title: 'Choose colors',
          questions: [
            {
              question: 'Which colors?',
              header: 'Colors',
              options: [
                { label: 'Red', description: 'Warm' },
                { label: 'Blue', description: 'Cool' },
              ],
              multiSelect: true,
            },
          ],
        } as unknown as AgentApprovalRequestEvent['confirmationDetails'],
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(
          ToolConfirmationOutcome.ProceedOnce,
          { answers: { '0': 'Red, Blue' } },
        );
      });
      expect(elicitationSpy).toHaveBeenCalledOnce();
      expect(requestPermissionSpy).not.toHaveBeenCalled();
    });

    it.each([false, true])('hides raw questions (form: %s)', async (form) => {
      if (form) {
        Object.assign(mockContext, {
          clientCapabilities: { elicitation: { form: {} } },
        });
      }
      const elicitationSpy = vi
        .fn()
        .mockRejectedValue(new Error('elicitation unsupported'));
      Object.assign(mockClient, {
        unstable_createElicitation: elicitationSpy,
      });
      requestPermissionSpy.mockImplementation(
        async ({ options }: RequestPermissionRequest) => ({
          outcome: {
            outcome: 'selected',
            optionId: options.find((option) => option.name === 'Blue')!
              .optionId,
          },
        }),
      );
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const questions = [
        {
          question: 'Which color?',
          header: 'Color',
          options: [
            { label: 'Red', description: 'Warm' },
            { label: 'Blue', description: 'Cool' },
          ],
          multiSelect: false,
        },
      ];
      const event = createApprovalEvent({
        name: ToolNames.ASK_USER_QUESTION,
        callId: 'call-nested-fallback',
        args: { questions },
        confirmationDetails: {
          type: 'ask_user_question',
          title: 'Choose color',
          questions,
        },
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_CALL, createToolCallEvent(event));
      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(
          ToolConfirmationOutcome.ProceedOnce,
          { answers: { '0': 'Blue' } },
        );
      });
      expect(elicitationSpy).toHaveBeenCalledTimes(form ? 1 : 0);
      expect(requestPermissionSpy).toHaveBeenCalledOnce();
      const { toolCall, options }: RequestPermissionRequest =
        requestPermissionSpy.mock.calls[0][0];
      expect(toolCall.rawInput).toBeUndefined();
      expect(toolCall._meta?.['qwenQuestions']).toBeUndefined();
      expect(toolCall._meta?.['qwenInteractionKind']).toBe('user_question');
      expect(options).toMatchObject([
        { name: 'Red', kind: 'allow_once' },
        { name: 'Blue', kind: 'allow_once' },
        { name: 'Cancel (reply in chat)', kind: 'reject_once' },
      ]);
    });

    it('should use filePath over fileName for diff content path', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: 'edit_file',
        callId: 'call-path-test',
        description: 'Editing file',
        confirmationDetails: createEditConfirmation({
          fileName: 'test.ts',
          filePath: '/workspace/src/test.ts',
          originalContent: 'old content',
          newContent: 'new content',
        }),
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(requestPermissionSpy).toHaveBeenCalled();
      });

      expect(requestPermissionSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          toolCall: expect.objectContaining({
            content: [
              {
                type: 'diff',
                path: '/workspace/src/test.ts',
                oldText: 'old content',
                newText: 'new content',
              },
            ],
          }),
        }),
      );
    });

    it('should fall back to fileName when filePath is not available', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: 'edit_file',
        callId: 'call-fallback-test',
        description: 'Editing file',
        confirmationDetails: {
          type: 'edit' as const,
          title: 'Edit file',
          fileName: 'fallback.ts',
          fileDiff: '',
          originalContent: 'old',
          newContent: 'new',
        } as Omit<ToolEditConfirmationDetails, 'onConfirm'>,
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(requestPermissionSpy).toHaveBeenCalled();
      });

      expect(requestPermissionSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          toolCall: expect.objectContaining({
            content: [
              {
                type: 'diff',
                path: 'fallback.ts',
                oldText: 'old',
                newText: 'new',
              },
            ],
          }),
        }),
      );
    });
  });

  describe('permission options', () => {
    it('should include "Allow All Edits" for edit type', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const event = createApprovalEvent({
        name: 'edit_file',
        callId: 'call-123',
        confirmationDetails: createEditConfirmation({
          fileName: '/test.ts',
          originalContent: '',
          newContent: 'new',
        }),
        respond: vi.fn(),
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(requestPermissionSpy).toHaveBeenCalled();
      });

      const call = requestPermissionSpy.mock.calls[0][0];
      expect(call.options).toContainEqual(
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedAlways,
          name: 'Allow All Edits',
        }),
      );
    });
  });

  describe('stream text handling', () => {
    it.each([
      [
        'stream text',
        AgentEventType.STREAM_TEXT,
        () =>
          createStreamTextEvent({
            text: 'best-effort stream text',
          }),
      ],
      [
        'usage metadata',
        AgentEventType.USAGE_METADATA,
        () =>
          ({
            subagentId: 'test-subagent',
            round: 1,
            timestamp: Date.now(),
            usage: { promptTokenCount: 1 },
            durationMs: 5,
          }) satisfies AgentUsageEvent,
      ],
    ])('treats rejected %s updates as best-effort', async (_, type, event) => {
      sendUpdateSpy.mockRejectedValue(new Error('client unavailable'));
      tracker.setup(eventEmitter, abortController.signal);

      eventEmitter.emit(type, event());

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalledOnce();
      });
      await Promise.resolve();
    });

    it('should emit agent_message_chunk on STREAM_TEXT event', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const event = createStreamTextEvent({
        text: 'Hello, this is a response from the model.',
      });

      eventEmitter.emit(AgentEventType.STREAM_TEXT, event);

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Hello, this is a response from the model.',
          },
          _meta: expect.objectContaining({
            parentToolCallId: 'parent-call-123',
            subagentType: 'test-subagent',
          }),
        }),
      );
    });

    it('should emit multiple chunks for multiple STREAM_TEXT events', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      eventEmitter.emit(
        AgentEventType.STREAM_TEXT,
        createStreamTextEvent({ text: 'First chunk ' }),
      );
      eventEmitter.emit(
        AgentEventType.STREAM_TEXT,
        createStreamTextEvent({ text: 'Second chunk ' }),
      );
      eventEmitter.emit(
        AgentEventType.STREAM_TEXT,
        createStreamTextEvent({ text: 'Third chunk' }),
      );

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalledTimes(3);
      });

      expect(sendUpdateSpy).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'First chunk ' },
        }),
      );
      expect(sendUpdateSpy).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Second chunk ' },
        }),
      );
      expect(sendUpdateSpy).toHaveBeenNthCalledWith(
        3,
        expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Third chunk' },
        }),
      );
    });

    it('should not emit when aborted', async () => {
      tracker.setup(eventEmitter, abortController.signal);
      abortController.abort();

      const event = createStreamTextEvent({
        text: 'This should not be emitted',
      });

      eventEmitter.emit(AgentEventType.STREAM_TEXT, event);

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });

    it('should emit agent_thought_chunk when thought flag is true', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const event = createStreamTextEvent({
        text: 'Let me think about this...',
        thought: true,
      });

      eventEmitter.emit(AgentEventType.STREAM_TEXT, event);

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'agent_thought_chunk',
          content: {
            type: 'text',
            text: 'Let me think about this...',
          },
        }),
      );
    });

    it('should emit agent_message_chunk when thought flag is false', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const event = createStreamTextEvent({
        text: 'Here is the answer.',
        thought: false,
      });

      eventEmitter.emit(AgentEventType.STREAM_TEXT, event);

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Here is the answer.',
          },
        }),
      );
    });

    it('should emit agent_message_chunk when thought flag is undefined', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      // Event without thought flag (undefined)
      const event = createStreamTextEvent({
        text: 'Default behavior text.',
      });

      eventEmitter.emit(AgentEventType.STREAM_TEXT, event);

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Default behavior text.',
          },
        }),
      );
    });
  });
});
