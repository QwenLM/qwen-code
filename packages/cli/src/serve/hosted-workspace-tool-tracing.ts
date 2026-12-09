/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { context as otelContext, trace, type Span } from '@opentelemetry/api';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import {
  addToolArgumentsAttributes,
  addToolCallResultAttributes,
} from '@qwen-code/qwen-code-core/telemetry/detailed-span-attributes.js';
import {
  endSubagentSpan,
  endToolBlockedOnUserSpan,
  endToolExecutionSpan,
  endToolSpan,
  runInSubagentSpanContext,
  runInToolSpanContext,
  startSubagentSpan,
  startToolBlockedOnUserSpan,
  startToolExecutionSpan,
  startToolSpan,
  type SubagentStatus,
  type ToolBlockedDecision,
  type ToolSpanMetadata,
} from '@qwen-code/qwen-code-core/telemetry/session-tracing.js';

export interface HostedSubagentTraceOptions {
  childRunId: string;
  subagentName: string;
  description?: string;
  isBuiltIn: boolean;
  depth: number;
  sessionId: string;
  modelOverride?: string;
}

export class HostedToolSpanTracker {
  private readonly activeToolSpans = new Map<string, Span>();
  private blockedSpan?: Span;
  private config?: Config;

  constructor(private readonly getPromptId: () => string) {}

  setConfig(config: Config | undefined): void {
    this.config = config;
  }

  ensureToolSpan(
    call: Pick<ToolCallRequestInfo, 'name' | 'callId'> &
      Partial<Pick<ToolCallRequestInfo, 'args'>>,
  ): Span {
    let span = this.activeToolSpans.get(call.callId);
    if (!span) {
      span = startToolSpan(
        call.name,
        { 'tool.call_id': call.callId },
        undefined,
        this.getPromptId(),
      );
      this.activeToolSpans.set(call.callId, span);
      if (this.config && call.args !== undefined) {
        addToolArgumentsAttributes(this.config, span, call.args);
      }
    }
    return span;
  }

  finishToolSpan(callId: string, metadata?: ToolSpanMetadata): void {
    const span = this.activeToolSpans.get(callId);
    if (!span) return;
    this.activeToolSpans.delete(callId);
    endToolSpan(span, metadata);
  }

  closeActive(cancelled: boolean): void {
    for (const [callId, span] of [...this.activeToolSpans.entries()]) {
      this.activeToolSpans.delete(callId);
      endToolSpan(span, { success: false, cancelled });
    }
  }

  /**
   * Ends the open spans once a wait froze: its promise never settles, so no
   * `finally` would. The calls are undecided, so they carry no outcome.
   */
  parked(frozen: boolean): boolean {
    if (!frozen) return false;
    if (this.blockedSpan)
      endToolBlockedOnUserSpan(this.blockedSpan, {
        decision: 'parked',
        source: 'system',
      });
    this.blockedSpan = undefined;
    for (const callId of [...this.activeToolSpans.keys()])
      this.finishToolSpan(callId);
    return true;
  }

  async runExecution(
    call: ToolCallRequestInfo,
    signal: AbortSignal,
    fn: () => Promise<void>,
    producedParts: () => readonly Part[],
  ): Promise<void> {
    const toolSpan = this.ensureToolSpan(call);
    if (this.config && call.args !== undefined) {
      addToolArgumentsAttributes(this.config, toolSpan, call.args);
    }
    let execSpan: Span | undefined;
    let thrown: unknown;
    let hasThrown = false;
    try {
      await runInToolSpanContext(toolSpan, async () => {
        execSpan = startToolExecutionSpan({
          toolName: call.name,
          callId: call.callId,
        });
        await otelContext.with(
          trace.setSpan(otelContext.active(), execSpan),
          fn,
        );
      });
    } catch (cause) {
      thrown = cause;
      hasThrown = true;
      throw cause;
    } finally {
      const cancelled = signal.aborted;
      if (hasThrown) {
        const message =
          thrown instanceof Error ? thrown.message : String(thrown);
        if (execSpan) {
          endToolExecutionSpan(execSpan, {
            success: false,
            cancelled,
            error: message,
          });
        }
        this.finishToolSpan(call.callId, {
          success: false,
          cancelled,
          error: message,
        });
      } else {
        const parts = producedParts();
        const responseObj = parts.find((part) => part.functionResponse)
          ?.functionResponse?.response as Record<string, unknown> | undefined;
        if (this.config && responseObj !== undefined) {
          addToolCallResultAttributes(this.config, toolSpan, responseObj);
        }
        const execStatus =
          typeof responseObj?.['executionStatus'] === 'string'
            ? responseObj['executionStatus']
            : undefined;
        const errorText =
          typeof responseObj?.['error'] === 'string'
            ? responseObj['error']
            : undefined;
        const isCancelled = execStatus === 'cancelled' || cancelled;
        const success =
          execStatus !== undefined
            ? execStatus === 'success'
            : errorText === undefined && !isCancelled;
        if (execSpan) {
          endToolExecutionSpan(execSpan, {
            success,
            cancelled: isCancelled,
            ...(errorText ? { error: errorText } : {}),
            ...(execStatus === 'success' ||
            execStatus === 'error' ||
            execStatus === 'cancelled' ||
            execStatus === 'not_started'
              ? { executionStatus: execStatus }
              : {}),
          });
        }
        this.finishToolSpan(call.callId, {
          success,
          cancelled: isCancelled,
          ...(errorText ? { error: errorText } : {}),
        });
      }
    }
  }

  async runBlockedOnUser<T>(
    call: Pick<ToolCallRequestInfo, 'name' | 'callId'> &
      Partial<Pick<ToolCallRequestInfo, 'args'>>,
    fn: (setDecision: (decision: ToolBlockedDecision) => void) => Promise<T>,
  ): Promise<T> {
    const toolSpan = this.ensureToolSpan(call);
    const blockedSpan = startToolBlockedOnUserSpan(toolSpan, {
      tool_name: call.name,
      call_id: call.callId,
    });
    this.blockedSpan = blockedSpan;
    let decision: ToolBlockedDecision = 'error';
    try {
      return await fn((next) => {
        decision = next;
      });
    } finally {
      this.blockedSpan = undefined;
      endToolBlockedOnUserSpan(blockedSpan, {
        decision,
        source: 'system',
      });
    }
  }

  async traceForegroundSubagent<T>(
    opts: HostedSubagentTraceOptions,
    signal: AbortSignal,
    prepareWait: () => Promise<unknown>,
    awaitResult: () => Promise<T>,
    getChildState: () => string | undefined,
  ): Promise<T> {
    const subagentSpan = startSubagentSpan({
      agentId: opts.childRunId,
      subagentName: opts.subagentName,
      agentDescription: opts.description,
      invocationKind: 'foreground',
      isBuiltIn: opts.isBuiltIn,
      depth: opts.depth,
      invokingRequestId: this.getPromptId(),
      sessionId: opts.sessionId,
      ...(opts.modelOverride ? { modelOverride: opts.modelOverride } : {}),
    });
    let status: SubagentStatus = 'completed';
    let error: string | undefined;
    try {
      await prepareWait();
      const result = await runInSubagentSpanContext(subagentSpan, awaitResult);
      const state = getChildState();
      if (signal.aborted) {
        status = 'aborted';
      } else if (state === 'cancelled') {
        status = 'cancelled';
      } else if (state === 'failed' || state === 'recovery_blocked') {
        status = 'failed';
      }
      return result;
    } catch (cause) {
      status = signal.aborted ? 'aborted' : 'failed';
      error = cause instanceof Error ? cause.message : String(cause);
      throw cause;
    } finally {
      endSubagentSpan(subagentSpan, {
        status,
        ...(error ? { error } : {}),
      });
    }
  }

  recordBackgroundSubagent(opts: HostedSubagentTraceOptions): void {
    const subagentSpan = startSubagentSpan({
      agentId: opts.childRunId,
      subagentName: opts.subagentName,
      agentDescription: opts.description,
      invocationKind: 'background',
      isBuiltIn: opts.isBuiltIn,
      depth: opts.depth,
      invokingRequestId: this.getPromptId(),
      sessionId: opts.sessionId,
      ...(opts.modelOverride ? { modelOverride: opts.modelOverride } : {}),
      invokerSpanContext: trace.getActiveSpan()?.spanContext(),
    });
    endSubagentSpan(subagentSpan, {
      status: 'completed',
      terminateReason: 'background_dispatched',
    });
  }
}
