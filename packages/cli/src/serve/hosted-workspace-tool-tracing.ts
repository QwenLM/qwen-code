/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { context as otelContext, trace, type Span } from '@opentelemetry/api';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import type { ManagedSessionAction } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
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
  type ToolBlockedSource,
  type ToolSpanMetadata,
} from '@qwen-code/qwen-code-core/telemetry/session-tracing.js';
import {
  hostedActionAllowed,
  hostedLiveApprovalPoll,
  type HostedActionOptions,
  type HostedApprovalSettings,
  type HostedApprovalWaiters,
} from './hosted-tool-approval.js';

export function classifyHostedActionOutcome(
  action: ManagedSessionAction | undefined,
  policyRevision: string,
  isQuestion: boolean,
  autoApproved: boolean,
): readonly [ToolBlockedDecision, ToolBlockedSource] {
  if (action?.state !== 'decided') return ['aborted', 'system'];
  if (isQuestion) return ['proceed_once', 'user'];
  if (autoApproved) return ['auto_approved', 'auto'];
  return [
    hostedActionAllowed(action, policyRevision) ? 'proceed_once' : 'cancel',
    'user',
  ];
}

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

  finishUnstartedCall(
    callId: string,
    parts: readonly Part[],
    fallbackReason: string,
    cancelled: boolean,
  ): void {
    const responseObj = parts.find((part) => part.functionResponse)
      ?.functionResponse?.response as Record<string, unknown> | undefined;
    const error =
      typeof responseObj?.['error'] === 'string'
        ? responseObj['error']
        : fallbackReason;
    this.finishToolSpan(callId, { success: false, cancelled, error });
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

  async runApprovalWait(params: {
    call: Pick<ToolCallRequestInfo, 'name' | 'callId'> &
      Partial<Pick<ToolCallRequestInfo, 'args'>>;
    blockedToolName?: string;
    session: ManagedSession;
    waiters: HostedApprovalWaiters;
    requestId: string;
    options: HostedActionOptions;
    signal: AbortSignal;
    livePoll?: {
      readSettings: () => Promise<HostedApprovalSettings>;
      globProfile: boolean;
      isBlocked?: () => boolean;
    };
    customWait?: () => Promise<void>;
    onFinally: () => void;
  }): Promise<void> {
    const { call, session, waiters, requestId, options, signal, livePoll } =
      params;
    const authority = session.authority;
    await this.runBlockedOnUser(
      call,
      async (setDecision) => {
        let autoApproved = false;
        try {
          if (params.customWait) {
            await params.customWait();
          } else {
            await waiters.wait(
              requestId,
              options.expiresAt,
              signal,
              () =>
                authority.action(requestId)?.state !== 'requested' ||
                authority.writesStopped,
              livePoll
                ? hostedLiveApprovalPoll(
                    session,
                    waiters,
                    options,
                    livePoll.readSettings,
                    signal,
                    livePoll.globProfile,
                    livePoll.isBlocked,
                    () => {
                      autoApproved = true;
                    },
                  )
                : undefined,
            );
          }
        } finally {
          params.onFinally();
        }
        setDecision(
          ...classifyHostedActionOutcome(
            authority.action(requestId),
            options.policyRevision,
            options.v === 4,
            autoApproved,
          ),
        );
      },
      params.blockedToolName,
    );
  }

  async runBlockedOnUser<T>(
    call: Pick<ToolCallRequestInfo, 'name' | 'callId'> &
      Partial<Pick<ToolCallRequestInfo, 'args'>>,
    fn: (
      setDecision: (
        decision: ToolBlockedDecision,
        source?: ToolBlockedSource,
      ) => void,
    ) => Promise<T>,
    blockedToolName = call.name,
  ): Promise<T> {
    const toolSpan = this.ensureToolSpan(call);
    const blockedSpan = startToolBlockedOnUserSpan(toolSpan, {
      tool_name: blockedToolName,
      call_id: call.callId,
    });
    this.blockedSpan = blockedSpan;
    let decision: ToolBlockedDecision = 'error';
    let source: ToolBlockedSource = 'system';
    try {
      return await fn((nextDecision, nextSource) => {
        decision = nextDecision;
        if (nextSource !== undefined) source = nextSource;
      });
    } finally {
      if (this.blockedSpan === blockedSpan) {
        this.blockedSpan = undefined;
        endToolBlockedOnUserSpan(blockedSpan, { decision, source });
      }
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
      const result = await runInSubagentSpanContext(subagentSpan, async () => {
        await prepareWait();
        return await awaitResult();
      });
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

  async traceBackgroundSubagent<T>(
    opts: HostedSubagentTraceOptions,
    signal: AbortSignal,
    dispatch: () => Promise<T>,
  ): Promise<T> {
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
    let status: SubagentStatus = 'completed';
    let error: string | undefined;
    let terminateReason: string | undefined = 'background_dispatched';
    try {
      return await runInSubagentSpanContext(subagentSpan, dispatch);
    } catch (cause) {
      status = signal.aborted ? 'aborted' : 'failed';
      error = cause instanceof Error ? cause.message : String(cause);
      terminateReason = undefined;
      throw cause;
    } finally {
      endSubagentSpan(subagentSpan, {
        status,
        ...(terminateReason ? { terminateReason } : {}),
        ...(error ? { error } : {}),
      });
    }
  }
}
