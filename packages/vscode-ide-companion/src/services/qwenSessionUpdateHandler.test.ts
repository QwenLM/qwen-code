/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { QwenSessionUpdateHandler } from './qwenSessionUpdateHandler.js';
import type { SessionNotification } from '@agentclientprotocol/sdk';
import type { ApprovalModeValue } from '../types/approvalModeValueTypes.js';
import type { QwenAgentCallbacks } from '../types/chatTypes.js';

describe('QwenSessionUpdateHandler', () => {
  let handler: QwenSessionUpdateHandler;
  let mockCallbacks: QwenAgentCallbacks;

  beforeEach(() => {
    mockCallbacks = {
      onStreamChunk: vi.fn(),
      onThoughtChunk: vi.fn(),
      onToolCall: vi.fn(),
      onPlan: vi.fn(),
      onMessage: vi.fn(),
      onModeChanged: vi.fn(),
      onModelChanged: vi.fn(),
      onUsageUpdate: vi.fn(),
      onAvailableCommands: vi.fn(),
    };
    handler = new QwenSessionUpdateHandler(mockCallbacks);
  });

  it.each(['started', 'ended', 'unknown'])(
    'ignores lifecycle-only %s metadata without empty usage updates',
    (phase) => {
      handler.handleSessionUpdate({
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: {
            executionLifecycle: { v: phase === 'unknown' ? 99 : 1, phase },
          },
        },
      } as unknown as SessionNotification);
      expect(mockCallbacks.onUsageUpdate).not.toHaveBeenCalled();
      expect(mockCallbacks.onStreamChunk).not.toHaveBeenCalled();
      expect(mockCallbacks.onMessage).not.toHaveBeenCalled();
    },
  );

  it.each(['started', 'ended', 'unknown'])(
    'ignores metadata-only tool lifecycle %s without callbacks',
    (phase) => {
      handler.handleSessionUpdate({
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call',
          _meta: {
            toolLifecycle: {
              v: phase === 'unknown' ? 99 : 1,
              phase,
              kind: 'tool',
            },
          },
        },
      } as unknown as SessionNotification);
      for (const callback of Object.values(mockCallbacks)) {
        expect(callback).not.toHaveBeenCalled();
      }
    },
  );

  it('ignores metadata-only autoApproval frames without callbacks', () => {
    handler.handleSessionUpdate({
      sessionId: 'test-session',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call',
        _meta: {
          toolName: 'Bash',
          autoApproval: {
            id: '2f000000-0000-4000-8000-000000000006',
            source: 'classifier',
            result: 'approved',
            stages: [],
          },
        },
      },
    } as unknown as SessionNotification);
    for (const callback of Object.values(mockCallbacks)) {
      expect(callback).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['title', 'Read config.yaml'],
    ['kind', 'fetch'],
    ['rawInput', { path: '/repo/a.ts' }],
    ['rawOutput', 'ok'],
    ['locations', [{ path: '/repo/src/index.ts', line: 12 }]],
  ])(
    'forwards status-less tool_call_update frames carrying %s',
    (field, value) => {
      const toolCallId = `call-${field}`;
      handler.handleSessionUpdate({
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          [field]: value,
        },
      } as unknown as SessionNotification);
      expect(mockCallbacks.onToolCall).toHaveBeenCalledWith(
        expect.objectContaining({
          toolCallId,
          [field]: value,
        }),
      );
    },
  );

  it('preserves normal text and duration-only usage metadata', () => {
    handler.handleSessionUpdate({
      sessionId: 'test-session',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'answer' },
        _meta: { durationMs: 0 },
      },
    } as SessionNotification);
    expect(mockCallbacks.onStreamChunk).toHaveBeenCalledWith('answer');
    expect(mockCallbacks.onUsageUpdate).toHaveBeenCalledWith({
      usage: undefined,
      durationMs: 0,
    });
  });

  it('delivers a Stop hook reason separately from the assistant stream', () => {
    handler.handleSessionUpdate({
      sessionId: 'test-session',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          source: 'stop_hook_notice',
          qwenDiscreteMessage: true,
          stopReason: 'Build is red.',
        },
      },
    });

    expect(mockCallbacks.onMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content: 'Build is red.',
        source: 'stop_hook_notice',
        sessionId: 'test-session',
      }),
    );
    expect(mockCallbacks.onStreamChunk).not.toHaveBeenCalled();
  });

  describe('current_mode_update handling', () => {
    it('calls onModeChanged callback with mode id', () => {
      const modeUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'current_mode_update',
          currentModeId: 'auto-edit' as ApprovalModeValue,
        },
      } as SessionNotification;

      handler.handleSessionUpdate(modeUpdate);

      expect(mockCallbacks.onModeChanged).toHaveBeenCalledWith('auto-edit');
    });
  });

  describe('agent_message_chunk handling', () => {
    it('calls onStreamChunk callback with text content', () => {
      const messageUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Hello, world!',
          },
        },
      };

      handler.handleSessionUpdate(messageUpdate);

      expect(mockCallbacks.onStreamChunk).toHaveBeenCalledWith('Hello, world!');
    });

    it('routes background notification chunks as discrete assistant messages', () => {
      const messageUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Background agent "worker" completed.',
          },
          _meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            timestamp: 1234,
          },
        },
      };

      handler.handleSessionUpdate(messageUpdate);

      expect(mockCallbacks.onMessage).toHaveBeenCalledWith({
        role: 'assistant',
        content: 'Background agent "worker" completed.',
        timestamp: 1234,
        source: 'background_notification',
        sessionId: 'test-session',
      });
      expect(mockCallbacks.onStreamChunk).not.toHaveBeenCalled();
    });

    it('forwards the originating sessionId on discrete messages so the receiver can attribute notifications to the owning conversation', () => {
      const messageUpdate: SessionNotification = {
        sessionId: 'session-A',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Task done.' },
          _meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            timestamp: 5000,
          },
        },
      };

      handler.handleSessionUpdate(messageUpdate);

      expect(mockCallbacks.onMessage).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'session-A' }),
      );
    });

    it('omits sessionId on the emitted message when the notification has no sessionId', () => {
      const messageUpdate: SessionNotification = {
        // Cast: SessionNotification.sessionId is required by the SDK type but
        // we want to verify defensive handling if a malformed update arrives.
        sessionId: undefined as unknown as string,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'No session id.' },
          _meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            timestamp: 7000,
          },
        },
      };

      handler.handleSessionUpdate(messageUpdate);

      const onMessage = vi.mocked(mockCallbacks.onMessage!);
      const call = onMessage.mock.calls[0]?.[0];
      expect(call).toBeDefined();
      expect(call).not.toHaveProperty('sessionId');
    });

    it('emits usage metadata when present', () => {
      const messageUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Response',
          },
          _meta: {
            usage: {
              promptTokens: 100,
              completionTokens: 50,
              totalTokens: 150,
            },
            durationMs: 1234,
          },
        },
      };

      handler.handleSessionUpdate(messageUpdate);

      expect(mockCallbacks.onUsageUpdate).toHaveBeenCalledWith({
        usage: {
          inputTokens: 100,
          outputTokens: 50,
          thoughtTokens: undefined,
          totalTokens: 150,
          cachedReadTokens: undefined,
          cachedWriteTokens: undefined,
          promptTokens: 100,
          completionTokens: 50,
          thoughtsTokens: undefined,
          cachedTokens: undefined,
        },
        durationMs: 1234,
      });
    });

    it('maps SDK usage field names to both SDK and legacy fields', () => {
      const messageUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Response',
          },
          _meta: {
            usage: {
              inputTokens: 200,
              outputTokens: 80,
              thoughtTokens: 30,
              totalTokens: 310,
              cachedReadTokens: 10,
            } as never,
            durationMs: 500,
          },
        },
      };

      handler.handleSessionUpdate(messageUpdate);

      expect(mockCallbacks.onUsageUpdate).toHaveBeenCalledWith({
        usage: {
          inputTokens: 200,
          outputTokens: 80,
          thoughtTokens: 30,
          totalTokens: 310,
          cachedReadTokens: 10,
          cachedWriteTokens: undefined,
          promptTokens: 200,
          completionTokens: 80,
          thoughtsTokens: 30,
          cachedTokens: 10,
        },
        durationMs: 500,
      });
    });
  });

  describe('tool_call handling', () => {
    it('calls onToolCall callback with tool call data', () => {
      const toolCallUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-123',
          kind: 'read',
          title: 'Read file',
          status: 'pending',
          rawInput: { path: '/test/file.ts' },
        },
      };

      handler.handleSessionUpdate(toolCallUpdate);

      expect(mockCallbacks.onToolCall).toHaveBeenCalledWith({
        toolCallId: 'call-123',
        kind: 'read',
        title: 'Read file',
        status: 'pending',
        rawInput: { path: '/test/file.ts' },
        content: undefined,
        locations: undefined,
      });
    });

    it('forwards rawOutput for structured agent execution updates', () => {
      const rawOutput = {
        type: 'task_execution',
        subagentName: 'Explore',
        taskDescription: 'Explore auth logic',
        taskPrompt: 'Inspect auth flow implementation',
        status: 'running',
        toolCalls: [
          {
            callId: 'child-1',
            name: 'read',
            status: 'executing',
          },
        ],
      };

      const toolCallUpdate = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-agent',
          kind: 'other',
          title: 'Launch agent',
          status: 'in_progress',
          rawOutput,
        },
      } as SessionNotification;

      handler.handleSessionUpdate(toolCallUpdate);

      expect(mockCallbacks.onToolCall).toHaveBeenCalledWith({
        toolCallId: 'call-agent',
        kind: 'other',
        title: 'Launch agent',
        status: 'in_progress',
        rawInput: undefined,
        rawOutput,
        content: undefined,
        locations: undefined,
      });
    });
  });

  describe('plan handling', () => {
    it('calls onPlan callback with plan entries', () => {
      const planUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'plan',
          entries: [
            { content: 'Step 1', priority: 'high', status: 'pending' },
            { content: 'Step 2', priority: 'medium', status: 'pending' },
          ],
        },
      };

      handler.handleSessionUpdate(planUpdate);

      expect(mockCallbacks.onPlan).toHaveBeenCalledWith([
        { content: 'Step 1', priority: 'high', status: 'pending' },
        { content: 'Step 2', priority: 'medium', status: 'pending' },
      ]);
    });

    it('falls back to stream chunk when onPlan is not set', () => {
      const handlerWithStream = new QwenSessionUpdateHandler({
        onStreamChunk: vi.fn(),
      });

      const planUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'plan',
          entries: [{ content: 'Task 1', priority: 'high', status: 'pending' }],
        },
      };

      handlerWithStream.handleSessionUpdate(planUpdate);

      expect(handlerWithStream['callbacks'].onStreamChunk).toHaveBeenCalled();
    });
  });

  describe('available_commands_update handling', () => {
    it('calls onAvailableCommands callback with commands', () => {
      const commandsUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            {
              name: 'compress',
              description: 'Compress the context',
              input: null,
            },
            {
              name: 'init',
              description: 'Initialize the project',
              input: null,
            },
            {
              name: 'summary',
              description: 'Generate project summary',
              input: null,
            },
          ],
        },
      } as SessionNotification;

      handler.handleSessionUpdate(commandsUpdate);

      expect(mockCallbacks.onAvailableCommands).toHaveBeenCalledWith([
        { name: 'compress', description: 'Compress the context', input: null },
        { name: 'init', description: 'Initialize the project', input: null },
        {
          name: 'summary',
          description: 'Generate project summary',
          input: null,
        },
      ]);
    });

    it('handles commands with input hint', () => {
      const commandsUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            {
              name: 'search',
              description: 'Search for files',
              input: { hint: 'Enter search query' },
            },
          ],
        },
      } as SessionNotification;

      handler.handleSessionUpdate(commandsUpdate);

      expect(mockCallbacks.onAvailableCommands).toHaveBeenCalledWith([
        {
          name: 'search',
          description: 'Search for files',
          input: { hint: 'Enter search query' },
        },
      ]);
    });

    it('does not call callback when onAvailableCommands is not set', () => {
      const handlerWithoutCallback = new QwenSessionUpdateHandler({});

      const commandsUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'compress', description: 'Compress', input: null },
          ],
        },
      } as SessionNotification;

      // Should not throw
      expect(() =>
        handlerWithoutCallback.handleSessionUpdate(commandsUpdate),
      ).not.toThrow();
    });

    it('handles empty commands list', () => {
      const commandsUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [],
        },
      } as SessionNotification;

      handler.handleSessionUpdate(commandsUpdate);

      expect(mockCallbacks.onAvailableCommands).toHaveBeenCalledWith([]);
    });
  });

  describe('available skills handling', () => {
    it('reads available skills from available_commands_update metadata', () => {
      mockCallbacks.onAvailableSkills = vi.fn();

      const commandsUpdate = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [],
          _meta: {
            availableSkills: ['code-review-expert', 'verification-pack'],
          },
        },
      } as unknown as SessionNotification;

      handler.handleSessionUpdate(commandsUpdate);

      expect(mockCallbacks.onAvailableSkills).toHaveBeenCalledWith([
        'code-review-expert',
        'verification-pack',
      ]);
    });

    it('clears available skills when metadata is absent', () => {
      mockCallbacks.onAvailableSkills = vi.fn();

      const commandsUpdate = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [],
        },
      } as unknown as SessionNotification;

      handler.handleSessionUpdate(commandsUpdate);

      expect(mockCallbacks.onAvailableSkills).toHaveBeenCalledWith([]);
    });
  });

  describe('updateCallbacks', () => {
    it('updates mode callback and uses new one', () => {
      const newOnModeChanged = vi.fn();
      handler.updateCallbacks({
        ...mockCallbacks,
        onModeChanged: newOnModeChanged,
      });

      const modeUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'current_mode_update',
          currentModeId: 'yolo' as ApprovalModeValue,
        },
      } as SessionNotification;

      handler.handleSessionUpdate(modeUpdate);

      expect(newOnModeChanged).toHaveBeenCalled();
      expect(mockCallbacks.onModeChanged).not.toHaveBeenCalled();
    });

    it('updates onAvailableCommands callback', () => {
      const newOnAvailableCommands = vi.fn();
      handler.updateCallbacks({
        ...mockCallbacks,
        onAvailableCommands: newOnAvailableCommands,
      });

      const commandsUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'test', description: 'Test command', input: null },
          ],
        },
      } as SessionNotification;

      handler.handleSessionUpdate(commandsUpdate);

      expect(newOnAvailableCommands).toHaveBeenCalled();
      expect(mockCallbacks.onAvailableCommands).not.toHaveBeenCalled();
    });
  });
});
