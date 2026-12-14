/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { UiTelemetryService } from './uiTelemetry.js';
import { ToolCallDecision } from '../tool-executor/tool-call-decision.js';
import {
  ToolCallEvent,
  EVENT_TOOL_CALL,
} from '../tool-executor/tool-call-event.js';
import {
  EVENT_API_ERROR,
  type ApiErrorEvent,
} from '../model-request/api-error-event.js';
import type {
  CompletedToolCall,
  ErroredToolCall,
  SuccessfulToolCall,
} from '../tool-executor/types.js';
import { ToolErrorType } from '../tools/tool-error.js';
import { ToolConfirmationOutcome } from '../tools/tools.js';
import { MockTool } from '../test-utils/mock-tool.js';

const createFakeCompletedToolCall = (
  name: string,
  success: boolean,
  duration = 100,
  outcome?: ToolConfirmationOutcome,
  error?: Error,
): CompletedToolCall => {
  const request = {
    callId: `call_${name}_${Date.now()}`,
    name,
    args: { foo: 'bar' },
    prompt_id: 'prompt-id-1',
  };
  const tool = new MockTool({ name });

  if (success) {
    return {
      status: 'success',
      request,
      tool,
      invocation: tool.build({ param: 'test' }),
      response: {
        callId: request.callId,
        responseParts: [
          {
            functionResponse: {
              id: request.callId,
              name,
              response: { output: 'Success!' },
            },
          },
        ],
        error: undefined,
        errorType: undefined,
        resultDisplay: 'Success!',
      },
      durationMs: duration,
      outcome,
    } as SuccessfulToolCall;
  } else {
    return {
      status: 'error',
      request,
      tool,
      response: {
        callId: request.callId,
        responseParts: [
          {
            functionResponse: {
              id: request.callId,
              name,
              response: { error: 'Tool failed' },
            },
          },
        ],
        error: error || new Error('Tool failed'),
        errorType: ToolErrorType.UNKNOWN,
        resultDisplay: 'Failure!',
      },
      durationMs: duration,
      outcome,
    } as ErroredToolCall;
  }
};

const recordSuccessfulModelRequest = (service: UiTelemetryService): void => {
  service.recordModelRequest({
    model: 'gemini-2.5-pro',
    durationMs: 500,
    status: 'success',
    usage: {
      inputTokens: 100,
      outputTokens: 200,
      totalTokens: 300,
      cacheReadTokens: 50,
      thinkingTokens: 20,
    },
  });
};

describe('UiTelemetryService', () => {
  let service: UiTelemetryService;

  beforeEach(() => {
    service = new UiTelemetryService();
  });

  it('should have correct initial metrics', () => {
    const metrics = service.getMetrics();
    expect(metrics).toEqual({
      models: {},
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        totalDecisions: {
          [ToolCallDecision.ACCEPT]: 0,
          [ToolCallDecision.REJECT]: 0,
          [ToolCallDecision.MODIFY]: 0,
          [ToolCallDecision.AUTO_ACCEPT]: 0,
        },
        byName: {},
      },
      files: {
        totalLinesAdded: 0,
        totalLinesRemoved: 0,
      },
    });
    expect(service.getLastPromptTokenCount()).toBe(0);
  });

  it('should emit an update event when a model request is recorded', () => {
    const spy = vi.fn();
    service.on('update', spy);

    recordSuccessfulModelRequest(service);

    expect(spy).toHaveBeenCalledOnce();
    const { metrics, lastPromptTokenCount } = spy.mock.calls[0][0];
    expect(metrics).toBeDefined();
    expect(lastPromptTokenCount).toBe(0);
  });

  describe('API Error Event Processing', () => {
    it('should process a single ApiErrorEvent', () => {
      const event = {
        'event.name': EVENT_API_ERROR,
        model: 'gemini-2.5-pro',
        duration_ms: 300,
        error: 'Something went wrong',
      } as ApiErrorEvent & { 'event.name': typeof EVENT_API_ERROR };

      service.addEvent(event);

      const metrics = service.getMetrics();
      expect(metrics.models['gemini-2.5-pro']).toEqual({
        api: {
          totalRequests: 1,
          totalErrors: 1,
          totalLatencyMs: 300,
        },
        tokens: {
          input: 0,
          prompt: 0,
          candidates: 0,
          total: 0,
          cached: 0,
          thoughts: 0,
          tool: 0,
        },
        roles: {},
      });
    });

    it('should update role metrics when processing an ApiErrorEvent with a role', () => {
      const event = {
        'event.name': EVENT_API_ERROR,
        model: 'gemini-2.5-pro',
        duration_ms: 300,
        error: 'Something went wrong',
        role: 'utility_tool',
      } as unknown as ApiErrorEvent & { 'event.name': typeof EVENT_API_ERROR };

      service.addEvent(event);

      const metrics = service.getMetrics();
      expect(metrics.models['gemini-2.5-pro'].roles['utility_tool']).toEqual({
        totalRequests: 1,
        totalErrors: 1,
        totalLatencyMs: 300,
        tokens: {
          input: 0,
          prompt: 0,
          candidates: 0,
          total: 0,
          cached: 0,
          thoughts: 0,
          tool: 0,
        },
      });
    });
  });

  describe('Model Request Result Processing', () => {
    it('does not propagate update listener failures', () => {
      service.on('update', () => {
        throw new Error('render failed');
      });

      expect(() =>
        service.recordModelRequest({
          model: 'qwen-model',
          durationMs: 1234,
          status: 'success',
        }),
      ).not.toThrow();
      expect(service.getMetrics().models['qwen-model'].api.totalRequests).toBe(
        1,
      );
    });

    it('notifies healthy update listeners after an earlier listener fails', () => {
      const healthyListener = vi.fn();
      service.on('update', () => {
        throw new Error('render failed');
      });
      service.on('update', healthyListener);

      service.recordModelRequest({
        model: 'qwen-model',
        durationMs: 1234,
        status: 'success',
      });

      expect(healthyListener).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          metrics: expect.objectContaining({
            models: expect.objectContaining({
              'qwen-model': expect.any(Object),
            }),
          }),
        }),
      );
    });

    it('preserves once update listener semantics', () => {
      const listener = vi.fn();
      service.once('update', listener);

      service.recordModelRequest({
        model: 'qwen-model',
        durationMs: 1234,
        status: 'success',
      });
      service.recordModelRequest({
        model: 'qwen-model',
        durationMs: 1234,
        status: 'success',
      });

      expect(listener).toHaveBeenCalledOnce();
    });

    it.each(['constructor', 'toString', '__proto__'])(
      'records a reserved model key safely: %s',
      (model) => {
        service.recordModelRequest({
          model,
          durationMs: 1234,
          status: 'success',
        });

        expect(service.getMetrics().models[model].api).toEqual({
          totalRequests: 1,
          totalErrors: 0,
          totalLatencyMs: 1234,
        });
      },
    );

    it('should record a successful model request for session stats', () => {
      service.recordModelRequest({
        model: 'qwen-model',
        durationMs: 1234,
        status: 'success',
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 25,
          thinkingTokens: 5,
          totalTokens: 125,
        },
      });

      expect(service.getMetrics().models['qwen-model']).toEqual({
        api: {
          totalRequests: 1,
          totalErrors: 0,
          totalLatencyMs: 1234,
        },
        tokens: {
          input: 75,
          prompt: 100,
          candidates: 20,
          total: 125,
          cached: 25,
          thoughts: 5,
          tool: 0,
        },
        roles: {},
      });
    });

    it('should record a failed model request without token usage', () => {
      service.recordModelRequest({
        model: 'qwen-model',
        durationMs: 300,
        status: 'error',
      });

      expect(service.getMetrics().models['qwen-model']).toEqual({
        api: {
          totalRequests: 1,
          totalErrors: 1,
          totalLatencyMs: 300,
        },
        tokens: {
          input: 0,
          prompt: 0,
          candidates: 0,
          total: 0,
          cached: 0,
          thoughts: 0,
          tool: 0,
        },
        roles: {},
      });
    });

    it('should record latency for an aborted model request without errors or tokens', () => {
      const spy = vi.fn();
      service.on('update', spy);

      service.recordModelRequest({
        model: 'qwen-model',
        durationMs: 200,
        status: 'abort',
      });

      expect(service.getMetrics().models['qwen-model']).toEqual({
        api: {
          totalRequests: 1,
          totalErrors: 0,
          totalLatencyMs: 200,
        },
        tokens: {
          input: 0,
          prompt: 0,
          candidates: 0,
          total: 0,
          cached: 0,
          thoughts: 0,
          tool: 0,
        },
        roles: {},
      });
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  describe('Tool Call Event Processing', () => {
    it('should process a single successful ToolCallEvent', () => {
      const toolCall = createFakeCompletedToolCall(
        'test_tool',
        true,
        150,
        ToolConfirmationOutcome.ProceedOnce,
      );
      service.addEvent({
        // eslint-disable-next-line @typescript-eslint/no-misused-spread
        ...structuredClone(new ToolCallEvent(toolCall)),
        'event.name': EVENT_TOOL_CALL,
      } as ToolCallEvent & { 'event.name': typeof EVENT_TOOL_CALL });

      const metrics = service.getMetrics();
      const { tools } = metrics;

      expect(tools.totalCalls).toBe(1);
      expect(tools.totalSuccess).toBe(1);
      expect(tools.totalFail).toBe(0);
      expect(tools.totalDurationMs).toBe(150);
      expect(tools.totalDecisions[ToolCallDecision.ACCEPT]).toBe(1);
      expect(tools.byName['test_tool']).toEqual({
        count: 1,
        success: 1,
        fail: 0,
        durationMs: 150,
        decisions: {
          [ToolCallDecision.ACCEPT]: 1,
          [ToolCallDecision.REJECT]: 0,
          [ToolCallDecision.MODIFY]: 0,
          [ToolCallDecision.AUTO_ACCEPT]: 0,
        },
      });
    });

    it('should process a single failed ToolCallEvent', () => {
      const toolCall = createFakeCompletedToolCall(
        'test_tool',
        false,
        200,
        ToolConfirmationOutcome.Cancel,
      );
      service.addEvent({
        // eslint-disable-next-line @typescript-eslint/no-misused-spread
        ...structuredClone(new ToolCallEvent(toolCall)),
        'event.name': EVENT_TOOL_CALL,
      } as ToolCallEvent & { 'event.name': typeof EVENT_TOOL_CALL });

      const metrics = service.getMetrics();
      const { tools } = metrics;

      expect(tools.totalCalls).toBe(1);
      expect(tools.totalSuccess).toBe(0);
      expect(tools.totalFail).toBe(1);
      expect(tools.totalDurationMs).toBe(200);
      expect(tools.totalDecisions[ToolCallDecision.REJECT]).toBe(1);
      expect(tools.byName['test_tool']).toEqual({
        count: 1,
        success: 0,
        fail: 1,
        durationMs: 200,
        decisions: {
          [ToolCallDecision.ACCEPT]: 0,
          [ToolCallDecision.REJECT]: 1,
          [ToolCallDecision.MODIFY]: 0,
          [ToolCallDecision.AUTO_ACCEPT]: 0,
        },
      });
    });

    it('should process a ToolCallEvent with modify decision', () => {
      const toolCall = createFakeCompletedToolCall(
        'test_tool',
        true,
        250,
        ToolConfirmationOutcome.ModifyWithEditor,
      );
      service.addEvent({
        // eslint-disable-next-line @typescript-eslint/no-misused-spread
        ...structuredClone(new ToolCallEvent(toolCall)),
        'event.name': EVENT_TOOL_CALL,
      } as ToolCallEvent & { 'event.name': typeof EVENT_TOOL_CALL });

      const metrics = service.getMetrics();
      const { tools } = metrics;

      expect(tools.totalDecisions[ToolCallDecision.MODIFY]).toBe(1);
      expect(tools.byName['test_tool'].decisions[ToolCallDecision.MODIFY]).toBe(
        1,
      );
    });

    it('should process a ToolCallEvent without a decision', () => {
      const toolCall = createFakeCompletedToolCall('test_tool', true, 100);
      service.addEvent({
        // eslint-disable-next-line @typescript-eslint/no-misused-spread
        ...structuredClone(new ToolCallEvent(toolCall)),
        'event.name': EVENT_TOOL_CALL,
      } as ToolCallEvent & { 'event.name': typeof EVENT_TOOL_CALL });

      const metrics = service.getMetrics();
      const { tools } = metrics;

      expect(tools.totalDecisions).toEqual({
        [ToolCallDecision.ACCEPT]: 0,
        [ToolCallDecision.REJECT]: 0,
        [ToolCallDecision.MODIFY]: 0,
        [ToolCallDecision.AUTO_ACCEPT]: 0,
      });
      expect(tools.byName['test_tool'].decisions).toEqual({
        [ToolCallDecision.ACCEPT]: 0,
        [ToolCallDecision.REJECT]: 0,
        [ToolCallDecision.MODIFY]: 0,
        [ToolCallDecision.AUTO_ACCEPT]: 0,
      });
    });

    it('should aggregate multiple ToolCallEvents for the same tool', () => {
      const toolCall1 = createFakeCompletedToolCall(
        'test_tool',
        true,
        100,
        ToolConfirmationOutcome.ProceedOnce,
      );
      const toolCall2 = createFakeCompletedToolCall(
        'test_tool',
        false,
        150,
        ToolConfirmationOutcome.Cancel,
      );

      service.addEvent({
        // eslint-disable-next-line @typescript-eslint/no-misused-spread
        ...structuredClone(new ToolCallEvent(toolCall1)),
        'event.name': EVENT_TOOL_CALL,
      } as ToolCallEvent & { 'event.name': typeof EVENT_TOOL_CALL });
      service.addEvent({
        // eslint-disable-next-line @typescript-eslint/no-misused-spread
        ...structuredClone(new ToolCallEvent(toolCall2)),
        'event.name': EVENT_TOOL_CALL,
      } as ToolCallEvent & { 'event.name': typeof EVENT_TOOL_CALL });

      const metrics = service.getMetrics();
      const { tools } = metrics;

      expect(tools.totalCalls).toBe(2);
      expect(tools.totalSuccess).toBe(1);
      expect(tools.totalFail).toBe(1);
      expect(tools.totalDurationMs).toBe(250);
      expect(tools.totalDecisions[ToolCallDecision.ACCEPT]).toBe(1);
      expect(tools.totalDecisions[ToolCallDecision.REJECT]).toBe(1);
      expect(tools.byName['test_tool']).toEqual({
        count: 2,
        success: 1,
        fail: 1,
        durationMs: 250,
        decisions: {
          [ToolCallDecision.ACCEPT]: 1,
          [ToolCallDecision.REJECT]: 1,
          [ToolCallDecision.MODIFY]: 0,
          [ToolCallDecision.AUTO_ACCEPT]: 0,
        },
      });
    });

    it('should handle ToolCallEvents for different tools', () => {
      const toolCall1 = createFakeCompletedToolCall('tool_A', true, 100);
      const toolCall2 = createFakeCompletedToolCall('tool_B', false, 200);
      service.addEvent({
        // eslint-disable-next-line @typescript-eslint/no-misused-spread
        ...structuredClone(new ToolCallEvent(toolCall1)),
        'event.name': EVENT_TOOL_CALL,
      } as ToolCallEvent & { 'event.name': typeof EVENT_TOOL_CALL });
      service.addEvent({
        // eslint-disable-next-line @typescript-eslint/no-misused-spread
        ...structuredClone(new ToolCallEvent(toolCall2)),
        'event.name': EVENT_TOOL_CALL,
      } as ToolCallEvent & { 'event.name': typeof EVENT_TOOL_CALL });

      const metrics = service.getMetrics();
      const { tools } = metrics;

      expect(tools.totalCalls).toBe(2);
      expect(tools.totalSuccess).toBe(1);
      expect(tools.totalFail).toBe(1);
      expect(tools.byName['tool_A']).toBeDefined();
      expect(tools.byName['tool_B']).toBeDefined();
      expect(tools.byName['tool_A'].count).toBe(1);
      expect(tools.byName['tool_B'].count).toBe(1);
    });
  });

  describe('resetLastPromptTokenCount', () => {
    it('should reset the last prompt token count to 0', () => {
      // First, set up some initial token count
      recordSuccessfulModelRequest(service);
      service.setLastPromptTokenCount(100);
      expect(service.getLastPromptTokenCount()).toBe(100);

      // Now reset the token count
      service.setLastPromptTokenCount(0);
      expect(service.getLastPromptTokenCount()).toBe(0);
    });

    it('should emit an update event when resetLastPromptTokenCount is called', () => {
      const spy = vi.fn();
      service.on('update', spy);

      // Set up initial token count
      recordSuccessfulModelRequest(service);
      spy.mockClear(); // Clear the spy to focus on the reset call

      service.setLastPromptTokenCount(0);

      expect(spy).toHaveBeenCalledOnce();
      const { metrics, lastPromptTokenCount } = spy.mock.calls[0][0];
      expect(metrics).toBeDefined();
      expect(lastPromptTokenCount).toBe(0);
    });

    it('should not affect other metrics when resetLastPromptTokenCount is called', () => {
      // Set up initial state with some metrics
      recordSuccessfulModelRequest(service);

      const metricsBefore = service.getMetrics();

      service.setLastPromptTokenCount(0);

      const metricsAfter = service.getMetrics();

      // Metrics should be unchanged
      expect(metricsAfter).toEqual(metricsBefore);

      // Only the last prompt token count should be reset
      expect(service.getLastPromptTokenCount()).toBe(0);
    });

    it('should work correctly when called multiple times', () => {
      const spy = vi.fn();
      service.on('update', spy);

      // Set up initial token count
      recordSuccessfulModelRequest(service);
      service.setLastPromptTokenCount(100);
      expect(service.getLastPromptTokenCount()).toBe(100);

      // Reset once
      service.setLastPromptTokenCount(0);
      expect(service.getLastPromptTokenCount()).toBe(0);

      // Reset again - should still be 0 and still emit event
      spy.mockClear();
      service.setLastPromptTokenCount(0);
      expect(service.getLastPromptTokenCount()).toBe(0);
      expect(spy).toHaveBeenCalledOnce();
    });
  });

  describe('clear', () => {
    it('should reset metrics and last prompt token count', () => {
      // Set up initial state with some metrics
      recordSuccessfulModelRequest(service);
      service.setLastPromptTokenCount(123);

      expect(service.getMetrics().models['gemini-2.5-pro']).toBeDefined();
      expect(service.getLastPromptTokenCount()).toBe(123);

      service.clear();

      expect(service.getMetrics().models).toEqual({});
      expect(service.getLastPromptTokenCount()).toBe(0);
    });

    it('should emit clear and update events', () => {
      const clearSpy = vi.fn();
      const updateSpy = vi.fn();
      service.on('clear', clearSpy);
      service.on('update', updateSpy);

      const newSessionId = 'new-session-id';
      service.clear(newSessionId);

      expect(clearSpy).toHaveBeenCalledWith(newSessionId);
      expect(updateSpy).toHaveBeenCalledOnce();
      const { metrics, lastPromptTokenCount } = updateSpy.mock.calls[0][0];
      expect(metrics.models).toEqual({});
      expect(lastPromptTokenCount).toBe(0);
    });
  });

  describe('Tool Call Event with Line Count Metadata', () => {
    it('should aggregate valid line count metadata', () => {
      const toolCall = createFakeCompletedToolCall('test_tool', true, 100);
      const event = {
        // eslint-disable-next-line @typescript-eslint/no-misused-spread
        ...structuredClone(new ToolCallEvent(toolCall)),
        'event.name': EVENT_TOOL_CALL,
        metadata: {
          model_added_lines: 10,
          model_removed_lines: 5,
        },
      } as ToolCallEvent & { 'event.name': typeof EVENT_TOOL_CALL };

      service.addEvent(event);

      const metrics = service.getMetrics();
      expect(metrics.files.totalLinesAdded).toBe(10);
      expect(metrics.files.totalLinesRemoved).toBe(5);
    });

    it('should ignore null/undefined values in line count metadata', () => {
      const toolCall = createFakeCompletedToolCall('test_tool', true, 100);
      const event = {
        // eslint-disable-next-line @typescript-eslint/no-misused-spread
        ...structuredClone(new ToolCallEvent(toolCall)),
        'event.name': EVENT_TOOL_CALL,
        metadata: {
          model_added_lines: null,
          model_removed_lines: undefined,
        },
      } as ToolCallEvent & { 'event.name': typeof EVENT_TOOL_CALL };

      service.addEvent(event);

      const metrics = service.getMetrics();
      expect(metrics.files.totalLinesAdded).toBe(0);
      expect(metrics.files.totalLinesRemoved).toBe(0);
    });
  });
});
