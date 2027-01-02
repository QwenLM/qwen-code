/**
 * Unit tests for Query class
 * Tests message routing, lifecycle, and orchestration
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { Query } from '../../src/query/Query.js';
import type { Transport } from '../../src/transport/Transport.js';
import type {
  SDKMessage,
  SDKUserMessage,
  SDKAssistantMessage,
  SDKSystemMessage,
  SDKResultMessage,
  SDKPartialAssistantMessage,
  CLIControlRequest,
  CLIControlResponse,
  ControlCancelRequest,
  CLIControlInitializeRequest,
} from '../../src/types/protocol.js';
import { ControlRequestType } from '../../src/types/protocol.js';
import { AbortError } from '../../src/types/errors.js';
import { Stream } from '../../src/utils/Stream.js';
import { SdkLogger } from '../../src/utils/logger.js';
import { createSdkMcpServer } from '../../src/daemon-mcp/createSdkMcpServer.js';
import { tool } from '../../src/daemon-mcp/tool.js';

// Mock Transport implementation
class MockTransport implements Transport {
  private messageStream = new Stream<unknown>();
  public writtenMessages: string[] = [];
  public closed = false;
  public endInputCalled = false;
  public isReady = true;
  public exitError: Error | null = null;

  write(data: string): void {
    this.writtenMessages.push(data);
  }

  async *readMessages(): AsyncGenerator<unknown, void, unknown> {
    for await (const message of this.messageStream) {
      yield message;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.messageStream.done();
  }

  async waitForExit(): Promise<void> {
    // Mock implementation - do nothing
  }

  endInput(): void {
    this.endInputCalled = true;
  }

  // Test helper methods
  simulateMessage(message: unknown): void {
    this.messageStream.enqueue(message);
  }

  simulateError(error: Error): void {
    this.messageStream.error(error);
  }

  simulateClose(): void {
    this.messageStream.done();
  }

  getLastWrittenMessage(): unknown {
    if (this.writtenMessages.length === 0) return null;
    return JSON.parse(this.writtenMessages[this.writtenMessages.length - 1]);
  }

  getAllWrittenMessages(): unknown[] {
    return this.writtenMessages.map((msg) => JSON.parse(msg));
  }
}

// Helper function to find control response by request_id
function findControlResponse(
  messages: unknown[],
  requestId: string,
): CLIControlResponse | undefined {
  return messages.find(
    (msg: unknown) =>
      typeof msg === 'object' &&
      msg !== null &&
      'type' in msg &&
      msg.type === 'control_response' &&
      'response' in msg &&
      typeof msg.response === 'object' &&
      msg.response !== null &&
      'request_id' in msg.response &&
      msg.response.request_id === requestId,
  ) as CLIControlResponse | undefined;
}

// Helper function to find control request by subtype
function findControlRequest(
  messages: unknown[],
  subtype: string,
): CLIControlRequest | undefined {
  return messages.find(
    (msg: unknown) =>
      typeof msg === 'object' &&
      msg !== null &&
      'type' in msg &&
      msg.type === 'control_request' &&
      'request' in msg &&
      typeof msg.request === 'object' &&
      msg.request !== null &&
      'subtype' in msg.request &&
      msg.request.subtype === subtype,
  ) as CLIControlRequest | undefined;
}

// Helper function to create test messages
function createUserMessage(
  content: string,
  sessionId = 'test-session',
): SDKUserMessage {
  return {
    type: 'user',
    session_id: sessionId,
    message: {
      role: 'user',
      content,
    },
    parent_tool_use_id: null,
  };
}

function createAssistantMessage(
  content: string,
  sessionId = 'test-session',
): SDKAssistantMessage {
  return {
    type: 'assistant',
    uuid: 'msg-123',
    session_id: sessionId,
    message: {
      id: 'msg-123',
      type: 'message',
      role: 'assistant',
      model: 'test-model',
      content: [{ type: 'text', text: content }],
      usage: { input_tokens: 10, output_tokens: 20 },
    },
    parent_tool_use_id: null,
  };
}

function createSystemMessage(
  subtype: string,
  sessionId = 'test-session',
): SDKSystemMessage {
  return {
    type: 'system',
    subtype,
    uuid: 'sys-123',
    session_id: sessionId,
    cwd: '/test/path',
    tools: ['read_file', 'write_file'],
    model: 'test-model',
  };
}

function createResultMessage(
  success: boolean,
  sessionId = 'test-session',
): SDKResultMessage {
  if (success) {
    return {
      type: 'result',
      subtype: 'success',
      uuid: 'result-123',
      session_id: sessionId,
      is_error: false,
      duration_ms: 1000,
      duration_api_ms: 800,
      num_turns: 1,
      result: 'Success',
      usage: { input_tokens: 10, output_tokens: 20 },
      permission_denials: [],
    };
  } else {
    return {
      type: 'result',
      subtype: 'error_during_execution',
      uuid: 'result-123',
      session_id: sessionId,
      is_error: true,
      duration_ms: 1000,
      duration_api_ms: 800,
      num_turns: 1,
      usage: { input_tokens: 10, output_tokens: 20 },
      permission_denials: [],
      error: { message: 'Test error' },
    };
  }
}

function createPartialMessage(
  sessionId = 'test-session',
): SDKPartialAssistantMessage {
  return {
    type: 'stream_event',
    uuid: 'stream-123',
    session_id: sessionId,
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'Hello' },
    },
    parent_tool_use_id: null,
  };
}

function createControlRequest(
  subtype: string,
  requestId = 'req-123',
): CLIControlRequest {
  return {
    type: 'control_request',
    request_id: requestId,
    request: {
      subtype,
      tool_name: 'test_tool',
      input: { arg: 'value' },
      permission_suggestions: null,
      blocked_path: null,
    } as CLIControlRequest['request'],
  };
}

function createControlResponse(
  requestId: string,
  success: boolean,
  data?: unknown,
): CLIControlResponse {
  return {
    type: 'control_response',
    response: success
      ? {
          subtype: 'success',
          request_id: requestId,
          response: data ?? null,
        }
      : {
          subtype: 'error',
          request_id: requestId,
          error: 'Test error',
        },
  };
}

function createControlCancel(requestId: string): ControlCancelRequest {
  return {
    type: 'control_cancel_request',
    request_id: requestId,
  };
}

async function respondToInitialize(
  transport: MockTransport,
  query: Query,
  response: Record<string, unknown> = {},
): Promise<void> {
  await vi.waitFor(() => {
    expect(transport.writtenMessages.length).toBeGreaterThan(0);
  });
  const initRequest = transport.getLastWrittenMessage() as CLIControlRequest;
  transport.simulateMessage(
    createControlResponse(initRequest.request_id, true, response),
  );
  await query.initialized;
}

describe('Query', () => {
  let transport: MockTransport;

  beforeEach(() => {
    transport = new MockTransport();
    vi.clearAllMocks();
  });

  afterEach(async () => {
    if (!transport.closed) {
      await transport.close();
    }
  });

  describe('session Workflow mode', () => {
    async function initializeMode(query: Query, expected: boolean) {
      await vi.waitFor(() =>
        expect(transport.writtenMessages.length).toBeGreaterThan(0),
      );
      const request = transport.getLastWrittenMessage() as CLIControlRequest;
      expect(request.request).toMatchObject({
        subtype: 'initialize',
        workflowMode: expected,
      });
      transport.simulateMessage(
        createControlResponse(request.request_id, true, {
          capabilities: { can_set_workflow_mode: true },
        }),
      );
      await query.initialized;
    }

    it.each([true, false])(
      'stages explicit %s over a custom transport without sending a setter',
      async (enabled) => {
        const query = new Query(transport, { workflowMode: enabled });
        await initializeMode(query, enabled);
        expect(transport.getAllWrittenMessages()).toHaveLength(1);
        const get = query.getWorkflowMode();
        await vi.waitFor(() =>
          expect(transport.writtenMessages).toHaveLength(2),
        );
        const request = transport.getLastWrittenMessage() as CLIControlRequest;
        expect(request.request.subtype).toBe('get_workflow_mode');
        let settled = false;
        void get.then(() => {
          settled = true;
        });
        await Promise.resolve();
        expect(settled).toBe(false);
        const state = {
          requested: enabled,
          available: true,
          effective: enabled,
        };
        transport.simulateMessage(
          createControlResponse(request.request_id, true, state),
        );
        await expect(get).resolves.toEqual(state);
        await query.close();
      },
    );

    it.each([true, false])(
      'closes after rejecting an ignored initial choice (%s)',
      async (workflowMode) => {
        const query = new Query(transport, { workflowMode });
        const output = query.next().catch((error: unknown) => error);
        const input = query.streamInput(
          (async function* () {
            yield createUserMessage('ordinary prompt');
          })(),
        );
        const result = input.catch((error: unknown) => error);
        await vi.waitFor(() =>
          expect(transport.writtenMessages).toHaveLength(1),
        );
        const request = transport.getLastWrittenMessage() as CLIControlRequest;
        transport.simulateMessage(
          createControlResponse(request.request_id, true, {}),
        );
        expect(await result).toEqual(
          expect.objectContaining({
            message: expect.stringContaining('does not support'),
          }),
        );
        expect(transport.getAllWrittenMessages()).toHaveLength(1);
        expect(await output).toEqual(await result);
        expect(query.isClosed()).toBe(true);
        expect(transport.closed).toBe(true);
      },
    );

    it('sends strict Boolean setters and rejects malformed status instead of assuming off', async () => {
      const query = new Query(transport, { workflowMode: false });
      await initializeMode(query, false);
      const set = query.setWorkflowMode(true);
      const result = set.catch((error: unknown) => error);
      await vi.waitFor(() => expect(transport.writtenMessages).toHaveLength(2));
      const request = transport.getLastWrittenMessage() as CLIControlRequest;
      expect(request.request).toEqual({
        subtype: 'set_workflow_mode',
        enabled: true,
      });
      transport.simulateMessage(
        createControlResponse(request.request_id, true, {
          requested: true,
          available: false,
          effective: true,
        }),
      );
      expect(await result).toEqual(
        expect.objectContaining({
          message: expect.stringContaining('Invalid Workflow mode response'),
        }),
      );
      await expect(
        query.setWorkflowMode('on' as unknown as boolean),
      ).rejects.toThrow('boolean');
      expect(transport.writtenMessages).toHaveLength(2);
      await query.close();
    });
  });

  describe('Construction and Initialization', () => {
    it('should create Query with transport and options', async () => {
      const query = new Query(transport, {
        cwd: '/test',
      });

      expect(query).toBeDefined();
      expect(query.getSessionId()).toBeTruthy();
      expect(query.isClosed()).toBe(false);

      // Should send initialize control request
      await vi.waitFor(() => {
        expect(transport.writtenMessages.length).toBeGreaterThan(0);
      });

      const initRequest =
        transport.getLastWrittenMessage() as CLIControlRequest;
      expect(initRequest.type).toBe('control_request');
      expect(initRequest.request.subtype).toBe('initialize');

      await respondToInitialize(transport, query);
      await query.close();
    });

    it('should include canUseTool timeout in initialize request', async () => {
      const query = new Query(transport, {
        cwd: '/test',
        timeout: {
          canUseTool: 120_000,
        },
      });

      await vi.waitFor(() => {
        expect(transport.writtenMessages.length).toBeGreaterThan(0);
      });

      const initRequest =
        transport.getLastWrittenMessage() as CLIControlRequest;
      expect(initRequest.request.subtype).toBe('initialize');
      expect(
        (initRequest.request as CLIControlInitializeRequest).timeout,
      ).toEqual({ canUseTool: 120_000 });

      await respondToInitialize(transport, query);
      await query.close();
    });

    it('should expose a shadowed initial effort status', async () => {
      const query = new Query(transport, {
        cwd: '/test',
        effort: 'high',
      });

      await vi.waitFor(() => {
        expect(transport.writtenMessages.length).toBeGreaterThan(0);
      });
      const initRequest =
        transport.getLastWrittenMessage() as CLIControlRequest;
      transport.simulateMessage(
        createControlResponse(initRequest.request_id, true, {
          effort_status: {
            effort: 'high',
            applied: false,
            override: {
              source: 'extra_body',
              field: 'thinking_budget',
            },
          },
        }),
      );

      await query.initialized;
      expect(query.getInitialEffortStatus()).toEqual({
        applied: false,
        override: {
          source: 'extra_body',
          field: 'thinking_budget',
        },
      });
      await query.close();
    });

    it('should expose the CLI reason on a shadowed initial effort status', async () => {
      const query = new Query(transport, {
        cwd: '/test',
        effort: 'high',
      });

      await vi.waitFor(() => {
        expect(transport.writtenMessages.length).toBeGreaterThan(0);
      });
      const initRequest =
        transport.getLastWrittenMessage() as CLIControlRequest;
      transport.simulateMessage(
        createControlResponse(initRequest.request_id, true, {
          effort_status: {
            effort: 'high',
            applied: false,
            override: {
              source: 'extra_body',
              field: 'thinking_budget',
            },
            reason:
              'thinking may be disabled; extra_body.thinking_budget takes precedence',
          },
        }),
      );

      await query.initialized;
      expect(query.getInitialEffortStatus()).toEqual({
        applied: false,
        override: {
          source: 'extra_body',
          field: 'thinking_budget',
        },
        reason:
          'thinking may be disabled; extra_body.thinking_budget takes precedence',
      });
      await query.close();
    });

    it('should warn with the CLI-assembled reason when the effort is not applied', async () => {
      const logged: string[] = [];
      SdkLogger.configure({
        logLevel: 'warn',
        stderr: (message) => logged.push(message),
      });
      try {
        const query = new Query(transport, { cwd: '/test', effort: 'high' });

        await vi.waitFor(() => {
          expect(transport.writtenMessages.length).toBeGreaterThan(0);
        });
        const initRequest =
          transport.getLastWrittenMessage() as CLIControlRequest;
        transport.simulateMessage(
          createControlResponse(initRequest.request_id, true, {
            effort_status: {
              effort: 'high',
              applied: false,
              override: {
                source: 'extra_body',
                field: 'thinking_budget',
              },
              reason:
                'thinking may be disabled; extra_body.thinking_budget takes precedence',
            },
          }),
        );

        await query.initialized;
        expect(
          logged.some((line) =>
            line.includes(
              'Initial reasoning effort was not applied (thinking may be disabled; extra_body.thinking_budget takes precedence)',
            ),
          ),
        ).toBe(true);
        await query.close();
      } finally {
        SdkLogger.configure({});
      }
    });

    it('should fall back to a derived reason when the CLI sends none', async () => {
      const logged: string[] = [];
      SdkLogger.configure({
        logLevel: 'warn',
        stderr: (message) => logged.push(message),
      });
      try {
        const query = new Query(transport, { cwd: '/test', effort: 'high' });

        await vi.waitFor(() => {
          expect(transport.writtenMessages.length).toBeGreaterThan(0);
        });
        const initRequest =
          transport.getLastWrittenMessage() as CLIControlRequest;
        transport.simulateMessage(
          createControlResponse(initRequest.request_id, true, {
            effort_status: {
              effort: 'high',
              applied: false,
              override: {
                source: 'extra_body',
                field: 'thinking_budget',
              },
            },
          }),
        );

        await query.initialized;
        expect(
          logged.some((line) =>
            line.includes(
              'Initial reasoning effort was not applied (extra_body.thinking_budget takes precedence)',
            ),
          ),
        ).toBe(true);
        await query.close();
      } finally {
        SdkLogger.configure({});
      }
    });

    it('should generate unique session ID', async () => {
      const transport2 = new MockTransport();
      const query1 = new Query(transport, { cwd: '/test' });
      const query2 = new Query(transport2, {
        cwd: '/test',
      });

      expect(query1.getSessionId()).not.toBe(query2.getSessionId());

      await respondToInitialize(transport, query1);
      await respondToInitialize(transport2, query2);
      await query1.close();
      await query2.close();
      await transport2.close();
    });

    it('should use resume parameter as session ID if provided', async () => {
      const resumeId = '123e4567-e89b-12d3-a456-426614174000';
      const query = new Query(transport, {
        cwd: '/test',
        resume: resumeId,
      });

      expect(query.getSessionId()).toBe(resumeId);

      await respondToInitialize(transport, query, {
        session_id: '234e5678-e89b-42d3-a456-426614174001',
      });
      expect(query.getSessionId()).toBe(resumeId);
      await query.close();
    });

    it('should use the CLI session ID after initializing a fork', async () => {
      const resumeId = '123e4567-e89b-12d3-a456-426614174000';
      const query = new Query(transport, {
        cwd: '/test',
        forkSession: true,
        resume: resumeId,
      });

      expect(query.getSessionId()).not.toBe(resumeId);
      expect(query.getSessionId()).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );

      const forkId = '234e5678-e89b-42d3-a456-426614174001';
      await respondToInitialize(transport, query, { session_id: forkId });
      expect(query.getSessionId()).toBe(forkId);
      await query.close();
    });

    it('should keep the provisional fork ID when the CLI ID is invalid', async () => {
      const query = new Query(transport, {
        forkSession: true,
        resume: '123e4567-e89b-12d3-a456-426614174000',
      });
      const provisionalId = query.getSessionId();

      await respondToInitialize(transport, query, { session_id: 'not-a-uuid' });
      expect(query.getSessionId()).toBe(provisionalId);
      await query.close();
    });

    it('should use an explicit fork ID until the CLI returns its ID', async () => {
      const resumeId = '123e4567-e89b-12d3-a456-426614174000';
      const forkId = '234e5678-e89b-12d3-a456-426614174001';
      const query = new Query(transport, {
        cwd: '/test',
        forkSession: true,
        resume: resumeId,
        sessionId: forkId,
      });

      expect(query.getSessionId()).toBe(forkId);
      expect(query.getSessionId()).not.toBe(resumeId);

      const cliId = '345e6789-e89b-42d3-a456-426614174002';
      await respondToInitialize(transport, query, { session_id: cliId });
      expect(query.getSessionId()).toBe(cliId);
      await query.close();
    });

    it('should handle initialization errors', async () => {
      const query = new Query(transport, {
        cwd: '/test',
      });

      // Simulate initialization failure
      await vi.waitFor(() => {
        expect(transport.writtenMessages.length).toBeGreaterThan(0);
      });

      const initRequest =
        transport.getLastWrittenMessage() as CLIControlRequest;
      transport.simulateMessage(
        createControlResponse(initRequest.request_id, false),
      );

      await expect(query.initialized).rejects.toThrow();
      expect(query.isClosed()).toBe(true);
      expect(transport.closed).toBe(true);
    });

    it('preserves the initialization error when cleanup rejects', async () => {
      vi.spyOn(transport, 'close').mockRejectedValueOnce(
        new Error('cleanup failed'),
      );
      const query = new Query(transport, {});
      const output = query.next().catch((error: unknown) => error);
      await vi.waitFor(() => expect(transport.writtenMessages).toHaveLength(1));
      const request = transport.getLastWrittenMessage() as CLIControlRequest;
      transport.simulateMessage(
        createControlResponse(request.request_id, false),
      );

      const error = await query.initialized.catch((error: unknown) => error);
      expect(await output).toBe(error);
      expect(transport.close).toHaveBeenCalledOnce();
      expect(query.isClosed()).toBe(true);
    });
  });

  describe('Message Routing', () => {
    it('should route user messages to output stream', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const userMsg = createUserMessage('Hello');
      transport.simulateMessage(userMsg);

      const result = await query.next();
      expect(result.done).toBe(false);
      expect(result.value).toEqual(userMsg);

      await query.close();
    });

    it('should route assistant messages to output stream', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const assistantMsg = createAssistantMessage('Response');
      transport.simulateMessage(assistantMsg);

      const result = await query.next();
      expect(result.done).toBe(false);
      expect(result.value).toEqual(assistantMsg);

      await query.close();
    });

    it('should route system messages to output stream', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const systemMsg = createSystemMessage('session_start');
      transport.simulateMessage(systemMsg);

      const result = await query.next();
      expect(result.done).toBe(false);
      expect(result.value).toEqual(systemMsg);

      await query.close();
    });

    it('should route result messages to output stream', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const resultMsg = createResultMessage(true);
      transport.simulateMessage(resultMsg);

      const result = await query.next();
      expect(result.done).toBe(false);
      expect(result.value).toEqual(resultMsg);

      await query.close();
    });

    it('should route partial assistant messages to output stream', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const partialMsg = createPartialMessage();
      transport.simulateMessage(partialMsg);

      const result = await query.next();
      expect(result.done).toBe(false);
      expect(result.value).toEqual(partialMsg);

      await query.close();
    });

    it('should handle unknown message types', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const unknownMsg = { type: 'unknown', data: 'test' };
      transport.simulateMessage(unknownMsg);

      const result = await query.next();
      expect(result.done).toBe(false);
      expect(result.value).toEqual(unknownMsg);

      await query.close();
    });

    it('should yield messages in order', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const msg1 = createUserMessage('First');
      const msg2 = createAssistantMessage('Second');
      const msg3 = createResultMessage(true);

      transport.simulateMessage(msg1);
      transport.simulateMessage(msg2);
      transport.simulateMessage(msg3);

      const result1 = await query.next();
      expect(result1.value).toEqual(msg1);

      const result2 = await query.next();
      expect(result2.value).toEqual(msg2);

      const result3 = await query.next();
      expect(result3.value).toEqual(msg3);

      await query.close();
    });
  });

  describe('Control Plane - Permission Control', () => {
    it('should handle can_use_tool control requests', async () => {
      const canUseTool = vi.fn().mockResolvedValue({ behavior: 'allow' });
      const query = new Query(transport, {
        cwd: '/test',
        canUseTool,
      });

      await respondToInitialize(transport, query);

      const controlReq = createControlRequest('can_use_tool');
      transport.simulateMessage(controlReq);

      await vi.waitFor(() => {
        expect(canUseTool).toHaveBeenCalledWith(
          'test_tool',
          { arg: 'value' },
          expect.objectContaining({
            signal: expect.any(AbortSignal),
            suggestions: null,
          }),
        );
      });

      await query.close();
    });

    it('should send control response with permission result - allow', async () => {
      const canUseTool = vi.fn().mockResolvedValue({ behavior: 'allow' });
      const query = new Query(transport, {
        cwd: '/test',
        canUseTool,
      });

      await respondToInitialize(transport, query);

      const controlReq = createControlRequest('can_use_tool', 'perm-req-1');
      transport.simulateMessage(controlReq);

      await vi.waitFor(() => {
        const responses = transport.getAllWrittenMessages();
        const response = findControlResponse(responses, 'perm-req-1');

        expect(response).toBeDefined();
        expect(response?.response.subtype).toBe('success');
        if (response?.response.subtype === 'success') {
          expect(response.response.response).toMatchObject({
            behavior: 'allow',
          });
        }
      });

      await query.close();
    });

    it('should send control response with permission result - deny', async () => {
      const canUseTool = vi.fn().mockResolvedValue({ behavior: 'deny' });
      const query = new Query(transport, {
        cwd: '/test',
        canUseTool,
      });

      await respondToInitialize(transport, query);

      const controlReq = createControlRequest('can_use_tool', 'perm-req-2');
      transport.simulateMessage(controlReq);

      await vi.waitFor(() => {
        const responses = transport.getAllWrittenMessages();
        const response = findControlResponse(responses, 'perm-req-2');

        expect(response).toBeDefined();
        expect(response?.response.subtype).toBe('success');
        if (response?.response.subtype === 'success') {
          expect(response.response.response).toMatchObject({
            behavior: 'deny',
          });
        }
      });

      await query.close();
    });

    it('should default to denying tools if no callback', async () => {
      const query = new Query(transport, {
        cwd: '/test',
      });

      await respondToInitialize(transport, query);

      const controlReq = createControlRequest('can_use_tool', 'perm-req-3');
      transport.simulateMessage(controlReq);

      await vi.waitFor(() => {
        const responses = transport.getAllWrittenMessages();
        const response = findControlResponse(responses, 'perm-req-3');

        expect(response).toBeDefined();
        expect(response?.response.subtype).toBe('success');
        if (response?.response.subtype === 'success') {
          expect(response.response.response).toMatchObject({
            behavior: 'deny',
          });
        }
      });

      await query.close();
    });

    it('should handle permission callback timeout', async () => {
      const canUseTool = vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ behavior: 'allow' }), 15000);
          }),
      );

      const query = new Query(transport, {
        cwd: '/test',
        canUseTool,
        timeout: {
          canUseTool: 10000,
        },
      });

      await respondToInitialize(transport, query);

      const controlReq = createControlRequest('can_use_tool', 'perm-req-4');
      transport.simulateMessage(controlReq);

      await vi.waitFor(
        () => {
          const responses = transport.getAllWrittenMessages();
          const response = findControlResponse(responses, 'perm-req-4');

          expect(response).toBeDefined();
          expect(response?.response.subtype).toBe('success');
          if (response?.response.subtype === 'success') {
            expect(response.response.response).toMatchObject({
              behavior: 'deny',
            });
          }
        },
        { timeout: 15000 },
      );

      await query.close();
    });

    it('should handle permission callback errors', async () => {
      const canUseTool = vi.fn().mockRejectedValue(new Error('Callback error'));
      const query = new Query(transport, {
        cwd: '/test',
        canUseTool,
      });

      await respondToInitialize(transport, query);

      const controlReq = createControlRequest('can_use_tool', 'perm-req-5');
      transport.simulateMessage(controlReq);

      await vi.waitFor(() => {
        const responses = transport.getAllWrittenMessages();
        const response = findControlResponse(responses, 'perm-req-5');

        expect(response).toBeDefined();
        expect(response?.response.subtype).toBe('success');
        if (response?.response.subtype === 'success') {
          expect(response.response.response).toMatchObject({
            behavior: 'deny',
          });
        }
      });

      await query.close();
    });

    it.each([
      {
        label: 'allow',
        run: async () => ({ behavior: 'allow' as const, updatedInput: {} }),
        response: { behavior: 'allow', updatedInput: {} },
      },
      {
        label: 'deny',
        run: async () => ({ behavior: 'deny' as const, message: 'Denied' }),
        response: { behavior: 'deny', message: 'Denied' },
      },
      {
        label: 'throw',
        run: () => {
          throw new Error('Callback error');
        },
        response: {
          behavior: 'deny',
          message: 'Permission check failed: Callback error',
        },
      },
      {
        label: 'reject',
        run: () => Promise.reject(new Error('Callback error')),
        response: {
          behavior: 'deny',
          message: 'Permission check failed: Callback error',
        },
      },
    ])(
      'arms and clears the default permission deadline on $label',
      async ({ run, response: expectedResponse }) => {
        const query = new Query(transport, {
          cwd: '/test',
          canUseTool: run,
        });
        await respondToInitialize(transport, query);
        vi.useFakeTimers();
        const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
        try {
          transport.simulateMessage(
            createControlRequest('can_use_tool', 'deadline-permission'),
          );
          await vi.waitFor(() => {
            const response = findControlResponse(
              transport.getAllWrittenMessages(),
              'deadline-permission',
            );
            expect(response?.response).toMatchObject({
              subtype: 'success',
              response: expectedResponse,
            });
          });
          expect(timeoutSpy).toHaveBeenCalledWith(expect.any(Function), 60_000);
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          await query.close();
          vi.clearAllTimers();
          timeoutSpy.mockRestore();
          vi.useRealTimers();
        }
      },
    );

    it('should handle PermissionResult format with updatedInput', async () => {
      const canUseTool = vi.fn().mockResolvedValue({
        behavior: 'allow',
        updatedInput: { arg: 'modified' },
      });

      const query = new Query(transport, {
        cwd: '/test',
        canUseTool,
      });

      await respondToInitialize(transport, query);

      const controlReq = createControlRequest('can_use_tool', 'perm-req-6');
      transport.simulateMessage(controlReq);

      await vi.waitFor(() => {
        const responses = transport.getAllWrittenMessages();
        const response = findControlResponse(responses, 'perm-req-6');

        expect(response).toBeDefined();
        if (response?.response.subtype === 'success') {
          expect(response.response.response).toMatchObject({
            behavior: 'allow',
            updatedInput: { arg: 'modified' },
          });
        }
      });

      await query.close();
    });

    it('should handle permission denial with interrupt flag', async () => {
      const canUseTool = vi.fn().mockResolvedValue({
        behavior: 'deny',
        message: 'Denied by user',
        interrupt: true,
      });

      const query = new Query(transport, {
        cwd: '/test',
        canUseTool,
      });

      await respondToInitialize(transport, query);

      const controlReq = createControlRequest('can_use_tool', 'perm-req-7');
      transport.simulateMessage(controlReq);

      await vi.waitFor(() => {
        const responses = transport.getAllWrittenMessages();
        const response = findControlResponse(responses, 'perm-req-7');

        expect(response).toBeDefined();
        if (response?.response.subtype === 'success') {
          expect(response.response.response).toMatchObject({
            behavior: 'deny',
            message: 'Denied by user',
            interrupt: true,
          });
        }
      });

      await query.close();
    });
  });

  describe('Control Plane - Control Cancel', () => {
    it('should handle control cancel requests', async () => {
      const canUseTool = vi.fn().mockImplementation(
        (
          _toolName: string,
          _toolInput: unknown,
          { signal }: { signal: AbortSignal },
        ) =>
          new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(new AbortError()));
            setTimeout(() => resolve({ behavior: 'allow' }), 5000);
          }),
      );

      const query = new Query(transport, {
        cwd: '/test',
        canUseTool,
      });

      await respondToInitialize(transport, query);

      const controlReq = createControlRequest('can_use_tool', 'cancel-req-1');
      transport.simulateMessage(controlReq);

      // Wait a bit then send cancel
      await new Promise((resolve) => setTimeout(resolve, 100));
      transport.simulateMessage(createControlCancel('cancel-req-1'));

      await vi.waitFor(() => {
        expect(canUseTool).toHaveBeenCalled();
      });

      await query.close();
    });

    it('should ignore cancel for unknown request_id', async () => {
      const query = new Query(transport, {
        cwd: '/test',
      });

      await respondToInitialize(transport, query);

      // Send cancel for non-existent request
      transport.simulateMessage(createControlCancel('unknown-req'));

      // Should not throw or cause issues
      await new Promise((resolve) => setTimeout(resolve, 100));

      await query.close();
    });
  });

  describe('Multi-Turn Conversation', () => {
    it('serializes human origin only on the explicitly declared message', async () => {
      const query = new Query(transport, { cwd: '/test' });
      await respondToInitialize(transport, query);
      const human = createUserMessage('ultracode declared');
      human.origin = { kind: 'human' };

      async function* messages() {
        yield createUserMessage('ultracode unknown before');
        yield human;
        yield createUserMessage('ultracode unknown after');
      }

      const stream = query.streamInput(messages());
      transport.simulateMessage(createResultMessage(true));
      await stream;

      const userMessages = transport
        .getAllWrittenMessages()
        .filter(
          (message): message is SDKUserMessage =>
            typeof message === 'object' &&
            message !== null &&
            'type' in message &&
            message.type === 'user',
        );
      expect(userMessages.map((message) => message.origin)).toEqual([
        undefined,
        { kind: 'human' },
        undefined,
      ]);
      await query.close();
    });

    it('should support streamInput() for follow-up messages', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      async function* messageGenerator() {
        yield createUserMessage('Follow-up 1');
        yield createUserMessage('Follow-up 2');
      }

      const streamPromise = query.streamInput(messageGenerator());
      transport.simulateMessage(createResultMessage(true));
      await streamPromise;

      const messages = transport.getAllWrittenMessages();
      const userMessages = messages.filter(
        (msg: unknown) =>
          typeof msg === 'object' &&
          msg !== null &&
          'type' in msg &&
          msg.type === 'user',
      );
      expect(userMessages.length).toBeGreaterThanOrEqual(2);

      await query.close();
    });

    it('should maintain session context across turns', async () => {
      const query = new Query(transport, { cwd: '/test' });
      const sessionId = query.getSessionId();

      await respondToInitialize(transport, query);

      async function* messageGenerator() {
        yield createUserMessage('Turn 1', sessionId);
        yield createUserMessage('Turn 2', sessionId);
      }

      const streamPromise = query.streamInput(messageGenerator());
      transport.simulateMessage(createResultMessage(true));
      await streamPromise;

      const messages = transport.getAllWrittenMessages();
      const userMessages = messages.filter(
        (msg: unknown) =>
          typeof msg === 'object' &&
          msg !== null &&
          'type' in msg &&
          msg.type === 'user',
      ) as SDKUserMessage[];

      userMessages.forEach((msg) => {
        expect(msg.session_id).toBe(sessionId);
      });

      await query.close();
    });

    it('should throw if streamInput() called on closed query', async () => {
      const query = new Query(transport, { cwd: '/test' });
      await respondToInitialize(transport, query);
      await query.close();

      async function* messageGenerator() {
        yield createUserMessage('Test');
      }

      await expect(query.streamInput(messageGenerator())).rejects.toThrow(
        'Query is closed',
      );
    });

    it('should handle abort during streamInput', async () => {
      const abortController = new AbortController();
      const query = new Query(transport, {
        cwd: '/test',
        abortController,
      });

      await respondToInitialize(transport, query);

      async function* messageGenerator() {
        yield createUserMessage('Message 1');
        abortController.abort();
        yield createUserMessage('Message 2'); // Should not be sent
      }

      const streamPromise = query.streamInput(messageGenerator());
      transport.simulateMessage(createResultMessage(true));
      await streamPromise;

      await query.close();
    });
  });

  describe('Lifecycle Management', () => {
    it.each(['throw', 'reject'])(
      'cleans pending requests when transport close fails by %s',
      async (failure) => {
        const query = new Query(transport, { cwd: '/test' });
        await respondToInitialize(transport, query);
        const pending = query.continueLastTurn().catch((error: Error) => error);
        await vi.waitFor(() => {
          expect(
            findControlRequest(
              transport.getAllWrittenMessages(),
              ControlRequestType.CONTINUE_LAST_TURN,
            ),
          ).toBeDefined();
        });
        const closeError = new Error('transport teardown failed');
        vi.spyOn(transport, 'close').mockImplementationOnce(() => {
          if (failure === 'throw') throw closeError;
          return Promise.reject(closeError);
        });

        await expect(query.close()).rejects.toBe(closeError);
        expect(await pending).toEqual(new Error('Query is closed'));
      },
    );

    it('passes the close-time exit snapshot to pending control requests', async () => {
      const query = new Query(transport, { cwd: '/test' });
      await respondToInitialize(transport, query);
      const pending = query.continueLastTurn().catch((error: Error) => error);
      await vi.waitFor(() => {
        expect(
          findControlRequest(
            transport.getAllWrittenMessages(),
            ControlRequestType.CONTINUE_LAST_TURN,
          ),
        ).toBeDefined();
      });

      const exitError = new Error('CLI process exited with code 1');
      const originalClose = transport.close.bind(transport);
      vi.spyOn(transport, 'close').mockImplementation(async () => {
        transport.exitError = exitError;
        await originalClose();
      });

      await query.close();
      expect(await pending).toBe(exitError);
    });

    it('passes the close-time exit snapshot to pending SDK MCP requests', async () => {
      let releaseTool = () => {};
      const toolRelease = new Promise<void>((resolve) => {
        releaseTool = resolve;
      });
      let toolStarted = false;
      const server = createSdkMcpServer({
        name: 'held-server',
        tools: [
          tool('held', 'Wait for shutdown', {}, async () => {
            toolStarted = true;
            await toolRelease;
            return { content: [] };
          }),
        ],
      });
      const query = new Query(transport, {
        cwd: '/test',
        mcpServers: { 'held-server': server },
      });
      try {
        await respondToInitialize(transport, query);
        transport.simulateMessage({
          type: 'control_request',
          request_id: 'pending-mcp',
          request: {
            subtype: 'mcp_message',
            server_name: 'held-server',
            message: {
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'held', arguments: {} },
            },
          },
        });
        await vi.waitFor(() => expect(toolStarted).toBe(true));

        const exitError = new Error('CLI process exited with code 1');
        const originalClose = transport.close.bind(transport);
        vi.spyOn(transport, 'close').mockImplementation(async () => {
          transport.exitError = exitError;
          await originalClose();
        });
        await query.close();
        await vi.waitFor(() => {
          expect(
            findControlResponse(
              transport.getAllWrittenMessages(),
              'pending-mcp',
            )?.response,
          ).toEqual({
            subtype: 'error',
            request_id: 'pending-mcp',
            error: exitError.message,
          });
        });
      } finally {
        releaseTool();
        await query.close();
      }
    });

    it('still awaits transport teardown after rejecting pending requests', async () => {
      const query = new Query(transport, { cwd: '/test' });
      await respondToInitialize(transport, query);
      let releaseClose = () => {};
      const closeRelease = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      const originalClose = transport.close.bind(transport);
      vi.spyOn(transport, 'close').mockImplementation(async () => {
        await closeRelease;
        await originalClose();
      });
      let settled = false;
      const closing = query.close().then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(transport.closed).toBe(false);
      releaseClose();
      await closing;
      expect(transport.closed).toBe(true);
    });

    it('should close transport on close()', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);
      await query.close();

      expect(transport.closed).toBe(true);
    });

    it('should mark query as closed', async () => {
      const query = new Query(transport, { cwd: '/test' });
      await respondToInitialize(transport, query);
      expect(query.isClosed()).toBe(false);

      await query.close();
      expect(query.isClosed()).toBe(true);
    });

    it('should complete output stream on close()', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const iterationPromise = (async () => {
        const messages: SDKMessage[] = [];
        for await (const msg of query) {
          messages.push(msg);
        }
        return messages;
      })();

      await query.close();
      transport.simulateClose();

      const messages = await iterationPromise;
      expect(Array.isArray(messages)).toBe(true);
    });

    it('should be idempotent when closing multiple times', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      await query.close();
      await query.close();
      await query.close();

      expect(query.isClosed()).toBe(true);
    });

    it('should handle abort signal cancellation', async () => {
      const abortController = new AbortController();
      const query = new Query(transport, {
        cwd: '/test',
        abortController,
      });

      await respondToInitialize(transport, query);

      abortController.abort();

      await vi.waitFor(() => {
        expect(query.isClosed()).toBe(true);
      });
    });

    it('should handle pre-aborted signal', async () => {
      const abortController = new AbortController();
      abortController.abort();

      const query = new Query(transport, {
        cwd: '/test',
        abortController,
      });

      await vi.waitFor(() => {
        expect(query.isClosed()).toBe(true);
      });
    });
  });

  describe('Async Iteration', () => {
    it('should support for await loop', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const messages: SDKMessage[] = [];
      const iterationPromise = (async () => {
        for await (const msg of query) {
          messages.push(msg);
          if (messages.length >= 2) break;
        }
      })();

      transport.simulateMessage(createUserMessage('First'));
      transport.simulateMessage(createAssistantMessage('Second'));

      await iterationPromise;

      expect(messages).toHaveLength(2);
      expect((messages[0] as SDKUserMessage).message.content).toBe('First');

      await query.close();
    });

    it('should complete iteration when query closes', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const messages: SDKMessage[] = [];
      const iterationPromise = (async () => {
        for await (const msg of query) {
          messages.push(msg);
        }
      })();

      transport.simulateMessage(createUserMessage('Test'));

      // Give time for message to be processed
      await new Promise((resolve) => setTimeout(resolve, 10));

      await query.close();
      transport.simulateClose();

      await iterationPromise;
      expect(messages.length).toBeGreaterThanOrEqual(1);
    });

    it('should propagate transport errors', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const iterationPromise = (async () => {
        for await (const msg of query) {
          void msg;
        }
      })();

      transport.simulateError(new Error('Transport error'));

      await expect(iterationPromise).rejects.toThrow('Transport error');

      await query.close();
    });
  });

  describe('Public API Methods', () => {
    it('should provide interrupt() method', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const interruptPromise = query.interrupt();

      await vi.waitFor(() => {
        const messages = transport.getAllWrittenMessages();
        const interruptMsg = findControlRequest(
          messages,
          ControlRequestType.INTERRUPT,
        );
        expect(interruptMsg).toBeDefined();
      });

      // Respond to interrupt
      const messages = transport.getAllWrittenMessages();
      const interruptMsg = findControlRequest(
        messages,
        ControlRequestType.INTERRUPT,
      )!;
      transport.simulateMessage(
        createControlResponse(interruptMsg.request_id, true, {}),
      );

      await interruptPromise;
      await query.close();
    });

    it('should provide setPermissionMode() method', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const setModePromise = query.setPermissionMode('yolo');

      await vi.waitFor(() => {
        const messages = transport.getAllWrittenMessages();
        const setModeMsg = findControlRequest(
          messages,
          ControlRequestType.SET_PERMISSION_MODE,
        );
        expect(setModeMsg).toBeDefined();
      });

      // Respond to set permission mode
      const messages = transport.getAllWrittenMessages();
      const setModeMsg = findControlRequest(
        messages,
        ControlRequestType.SET_PERMISSION_MODE,
      )!;
      transport.simulateMessage(
        createControlResponse(setModeMsg.request_id, true, {}),
      );

      await setModePromise;
      await query.close();
    });

    it('should provide setModel() method', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const setModelPromise = query.setModel('new-model');

      await vi.waitFor(() => {
        const messages = transport.getAllWrittenMessages();
        const setModelMsg = findControlRequest(
          messages,
          ControlRequestType.SET_MODEL,
        );
        expect(setModelMsg).toBeDefined();
      });

      // Respond to set model
      const messages = transport.getAllWrittenMessages();
      const setModelMsg = findControlRequest(
        messages,
        ControlRequestType.SET_MODEL,
      )!;
      transport.simulateMessage(
        createControlResponse(setModelMsg.request_id, true, {}),
      );

      await setModelPromise;
      await query.close();
    });

    it('should provide supportedCommands() method', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const commandsPromise = query.supportedCommands();

      await vi.waitFor(() => {
        const messages = transport.getAllWrittenMessages();
        const commandsMsg = findControlRequest(
          messages,
          ControlRequestType.SUPPORTED_COMMANDS,
        );
        expect(commandsMsg).toBeDefined();
      });

      // Respond with commands
      const messages = transport.getAllWrittenMessages();
      const commandsMsg = findControlRequest(
        messages,
        ControlRequestType.SUPPORTED_COMMANDS,
      )!;
      transport.simulateMessage(
        createControlResponse(commandsMsg.request_id, true, {
          commands: ['interrupt', 'set_model'],
        }),
      );

      const result = await commandsPromise;
      expect(result).toMatchObject({ commands: ['interrupt', 'set_model'] });

      await query.close();
    });

    it('should provide mcpServerStatus() method', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const statusPromise = query.mcpServerStatus();

      await vi.waitFor(() => {
        const messages = transport.getAllWrittenMessages();
        const statusMsg = findControlRequest(
          messages,
          ControlRequestType.MCP_SERVER_STATUS,
        );
        expect(statusMsg).toBeDefined();
      });

      // Respond with status
      const messages = transport.getAllWrittenMessages();
      const statusMsg = findControlRequest(
        messages,
        ControlRequestType.MCP_SERVER_STATUS,
      )!;
      transport.simulateMessage(
        createControlResponse(statusMsg.request_id, true, {
          servers: [{ name: 'test', status: 'connected' }],
        }),
      );

      const result = await statusPromise;
      expect(result).toMatchObject({
        servers: [{ name: 'test', status: 'connected' }],
      });

      await query.close();
    });

    it('should provide getContextUsage() method', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const usagePromise = query.getContextUsage(true);

      await vi.waitFor(() => {
        const messages = transport.getAllWrittenMessages();
        const usageMsg = findControlRequest(
          messages,
          ControlRequestType.GET_CONTEXT_USAGE,
        );
        expect(usageMsg).toBeDefined();
      });

      // Respond with context usage data
      const messages = transport.getAllWrittenMessages();
      const usageMsg = findControlRequest(
        messages,
        ControlRequestType.GET_CONTEXT_USAGE,
      )!;

      expect((usageMsg.request as Record<string, unknown>).show_details).toBe(
        true,
      );

      transport.simulateMessage(
        createControlResponse(usageMsg.request_id, true, {
          subtype: 'get_context_usage',
          modelName: 'test-model',
          totalTokens: 50000,
          contextWindowSize: 200000,
          breakdown: {
            systemPrompt: 5000,
            builtinTools: 10000,
            mcpTools: 0,
            memoryFiles: 2000,
            skills: 3000,
            messages: 25000,
            freeSpace: 145000,
            autocompactBuffer: 10000,
          },
          builtinTools: [{ name: 'Read', tokens: 500 }],
          mcpTools: [],
          memoryFiles: [],
          skills: [],
          showDetails: true,
        }),
      );

      const result = await usagePromise;
      expect(result).toMatchObject({
        modelName: 'test-model',
        totalTokens: 50000,
        contextWindowSize: 200000,
        showDetails: true,
      });

      await query.close();
    });

    it('should provide setEffort() method', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const setEffortPromise = query.setEffort('high');

      await vi.waitFor(() => {
        const messages = transport.getAllWrittenMessages();
        const setEffortMsg = findControlRequest(
          messages,
          ControlRequestType.SET_EFFORT,
        );
        expect(setEffortMsg).toBeDefined();
      });

      const messages = transport.getAllWrittenMessages();
      const setEffortMsg = findControlRequest(
        messages,
        ControlRequestType.SET_EFFORT,
      )!;

      expect((setEffortMsg.request as Record<string, unknown>).effort).toBe(
        'high',
      );

      transport.simulateMessage(
        createControlResponse(setEffortMsg.request_id, true, {
          subtype: 'set_effort',
          effort: 'high',
          applied: true,
        }),
      );

      const result = await setEffortPromise;
      expect(result).toBe(true);

      await query.close();
    });

    it('should expose the setEffort override status', async () => {
      const query = new Query(transport, { cwd: '/test' });
      await respondToInitialize(transport, query);

      const statusPromise = query.setEffortStatus('max');
      await vi.waitFor(() => {
        expect(
          findControlRequest(
            transport.getAllWrittenMessages(),
            ControlRequestType.SET_EFFORT,
          ),
        ).toBeDefined();
      });
      const request = findControlRequest(
        transport.getAllWrittenMessages(),
        ControlRequestType.SET_EFFORT,
      )!;
      transport.simulateMessage(
        createControlResponse(request.request_id, true, {
          subtype: 'set_effort',
          effort: 'max',
          applied: false,
          override: {
            source: 'extra_body',
            field: 'thinking_budget',
          },
        }),
      );

      await expect(statusPromise).resolves.toEqual({
        applied: false,
        override: {
          source: 'extra_body',
          field: 'thinking_budget',
        },
      });
      await query.close();
    });

    it('should provide getAvailableModels() method', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const modelsPromise = query.getAvailableModels();

      await vi.waitFor(() => {
        const messages = transport.getAllWrittenMessages();
        const modelsMsg = findControlRequest(
          messages,
          ControlRequestType.GET_AVAILABLE_MODELS,
        );
        expect(modelsMsg).toBeDefined();
      });

      const messages = transport.getAllWrittenMessages();
      const modelsMsg = findControlRequest(
        messages,
        ControlRequestType.GET_AVAILABLE_MODELS,
      )!;

      transport.simulateMessage(
        createControlResponse(modelsMsg.request_id, true, {
          subtype: 'get_available_models',
          models: [{ id: 'qwen-max', label: 'Qwen Max' }],
        }),
      );

      const result = await modelsPromise;
      expect(result).toMatchObject({
        subtype: 'get_available_models',
        models: [{ id: 'qwen-max', label: 'Qwen Max' }],
      });

      await query.close();
    });

    it('should provide getUsageInfo() method', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const usagePromise = query.getUsageInfo('week');

      await vi.waitFor(() => {
        const messages = transport.getAllWrittenMessages();
        const usageMsg = findControlRequest(
          messages,
          ControlRequestType.GET_USAGE_INFO,
        );
        expect(usageMsg).toBeDefined();
      });

      const messages = transport.getAllWrittenMessages();
      const usageMsg = findControlRequest(
        messages,
        ControlRequestType.GET_USAGE_INFO,
      )!;

      expect((usageMsg.request as Record<string, unknown>).range).toBe('week');

      transport.simulateMessage(
        createControlResponse(usageMsg.request_id, true, {
          range: 'week',
          summary: { totalTokens: 50000 },
        }),
      );

      const result = await usagePromise;
      expect(result).toMatchObject({
        range: 'week',
        summary: { totalTokens: 50000 },
      });

      await query.close();
    });

    it('should throw if methods called on closed query', async () => {
      const query = new Query(transport, { cwd: '/test' });
      await respondToInitialize(transport, query);
      await query.close();

      await expect(query.interrupt()).rejects.toThrow('Query is closed');
      await expect(query.setPermissionMode('yolo')).rejects.toThrow(
        'Query is closed',
      );
      await expect(query.setModel('model')).rejects.toThrow('Query is closed');
      await expect(query.supportedCommands()).rejects.toThrow(
        'Query is closed',
      );
      await expect(query.mcpServerStatus()).rejects.toThrow('Query is closed');
      await expect(query.getContextUsage()).rejects.toThrow('Query is closed');
      await expect(query.setEffort('high')).rejects.toThrow('Query is closed');
      await expect(query.getAvailableModels()).rejects.toThrow(
        'Query is closed',
      );
      await expect(query.getUsageInfo()).rejects.toThrow('Query is closed');
    });

    it('should send effort in initialize payload when provided in options', async () => {
      const query = new Query(transport, { cwd: '/test', effort: 'high' });

      await respondToInitialize(transport, query);

      const messages = transport.getAllWrittenMessages();
      const initMsg = findControlRequest(
        messages,
        ControlRequestType.INITIALIZE,
      );
      expect(initMsg).toBeDefined();
      expect((initMsg!.request as Record<string, unknown>).effort).toBe('high');

      await query.close();
    });
  });

  describe('Error Handling', () => {
    it('should propagate transport errors to stream', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const error = new Error('Transport failure');
      transport.simulateError(error);

      await expect(query.next()).rejects.toThrow('Transport failure');

      await query.close();
    });

    it('should handle control request timeout', async () => {
      const query = new Query(transport, {
        cwd: '/test',
        timeout: {
          controlRequest: 10000,
        },
      });

      await respondToInitialize(transport, query);

      // Call interrupt but don't respond - should timeout
      const interruptPromise = query.interrupt();

      await expect(interruptPromise).rejects.toThrow(/timeout/i);

      await query.close();
    }, 15000);

    it('should handle malformed control responses', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const interruptPromise = query.interrupt();

      await vi.waitFor(() => {
        const messages = transport.getAllWrittenMessages();
        const interruptMsg = findControlRequest(
          messages,
          ControlRequestType.INTERRUPT,
        );
        expect(interruptMsg).toBeDefined();
      });

      // Send malformed response
      const messages = transport.getAllWrittenMessages();
      const interruptMsg = findControlRequest(
        messages,
        ControlRequestType.INTERRUPT,
      )!;

      transport.simulateMessage({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: interruptMsg.request_id,
          error: { message: 'Malformed error' },
        },
      });

      await expect(interruptPromise).rejects.toThrow('Malformed error');

      await query.close();
    });

    it('should handle CLI sending error result message', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const errorResult = createResultMessage(false);
      transport.simulateMessage(errorResult);

      const result = await query.next();
      expect(result.done).toBe(false);
      expect((result.value as SDKResultMessage).is_error).toBe(true);

      await query.close();
    });
  });

  describe('Single-Turn Mode', () => {
    it('keeps input open after sending one prompt until its result arrives', async () => {
      const query = new Query(
        transport,
        { cwd: '/test', timeout: { streamClose: 5 } },
        true,
      );
      const endInput = vi.spyOn(transport, 'endInput');
      await respondToInitialize(transport, query);
      const message = createUserMessage('hello');
      async function* prompts() {
        yield message;
      }

      try {
        await query.streamInput(prompts());
        expect(
          transport
            .getAllWrittenMessages()
            .filter(
              (written) =>
                typeof written === 'object' &&
                written !== null &&
                'type' in written &&
                written.type === 'user',
            ),
        ).toEqual([message]);
        expect(endInput).not.toHaveBeenCalled();

        transport.simulateMessage(createResultMessage(true));
        await query.next();
        expect(endInput).toHaveBeenCalledTimes(1);
      } finally {
        await query.close();
      }
    });

    it('should auto-close input after result in single-turn mode', async () => {
      const query = new Query(
        transport,
        { cwd: '/test' },
        true, // singleTurn = true
      );

      await respondToInitialize(transport, query);

      const resultMsg = createResultMessage(true);
      transport.simulateMessage(resultMsg);

      await query.next();

      expect(transport.endInputCalled).toBe(true);

      await query.close();
    });

    it('should not auto-close input in multi-turn mode', async () => {
      const query = new Query(
        transport,
        { cwd: '/test' },
        false, // singleTurn = false
      );

      await respondToInitialize(transport, query);

      const resultMsg = createResultMessage(true);
      transport.simulateMessage(resultMsg);

      await query.next();

      expect(transport.endInputCalled).toBe(false);

      await query.close();
    });
  });

  describe('State Management', () => {
    it('should track session ID', async () => {
      const query = new Query(transport, { cwd: '/test' });
      const sessionId = query.getSessionId();

      expect(sessionId).toBeTruthy();
      expect(typeof sessionId).toBe('string');
      expect(sessionId.length).toBeGreaterThan(0);

      await respondToInitialize(transport, query);
      await query.close();
    });

    it('should track closed state', async () => {
      const query = new Query(transport, { cwd: '/test' });

      expect(query.isClosed()).toBe(false);
      await respondToInitialize(transport, query);
      await query.close();
      expect(query.isClosed()).toBe(true);
    });

    it('should provide endInput() method', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      query.endInput();
      expect(transport.endInputCalled).toBe(true);

      await query.close();
    });

    it('should throw if endInput() called on closed query', async () => {
      const query = new Query(transport, { cwd: '/test' });
      await respondToInitialize(transport, query);
      await query.close();

      expect(() => query.endInput()).toThrow('Query is closed');
    });
  });

  describe('Edge Cases', () => {
    it('should handle empty message stream', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      transport.simulateClose();

      const result = await query.next();
      expect(result.done).toBe(true);

      await query.close();
    });

    it('should handle rapid message flow', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      // Simulate rapid messages
      for (let i = 0; i < 100; i++) {
        transport.simulateMessage(createUserMessage(`Message ${i}`));
      }

      const messages: SDKMessage[] = [];
      for (let i = 0; i < 100; i++) {
        const result = await query.next();
        if (!result.done) {
          messages.push(result.value);
        }
      }

      expect(messages.length).toBe(100);

      await query.close();
    });

    it('should handle close during message iteration', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const iterationPromise = (async () => {
        const messages: SDKMessage[] = [];
        for await (const msg of query) {
          messages.push(msg);
          if (messages.length === 2) {
            await query.close();
          }
        }
        return messages;
      })();

      transport.simulateMessage(createUserMessage('First'));
      transport.simulateMessage(createUserMessage('Second'));
      transport.simulateMessage(createUserMessage('Third'));
      transport.simulateClose();

      const messages = await iterationPromise;
      expect(messages.length).toBeGreaterThanOrEqual(2);
    });
  });
});
