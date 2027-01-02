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
  TOOL_FAILURE_KIND_NON_INTERACTIVE_DENIED,
  TOOL_FAILURE_KIND_PERMISSION_DENIED,
  TOOL_FAILURE_KIND_PERMISSION_HOOK_DENIED,
  TOOL_FAILURE_KIND_PRE_HOOK_BLOCKED,
  TOOL_FAILURE_KIND_TOOL_ERROR,
  TOOL_FAILURE_KIND_TOOL_EXCEPTION,
  type ToolFailureKind,
} from '@qwen-code/qwen-code-core/telemetry/constants.js';
import {
  endSubagentSpan,
  endToolBlockedOnUserSpan,
  endToolExecutionSpan,
  endToolSpan,
  runInSubagentSpanContext,
  runInToolSpanContext,
  setToolSpanApproval,
  startSubagentSpan,
  startToolBlockedOnUserSpan,
  startToolExecutionSpan,
  startToolSpan,
  type SubagentStatus,
  type ToolApprovalOutcome,
  type ToolApprovalSource,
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

export interface HostedToolSpanMeta {
  toolType?: 'native' | 'mcp';
  mcpServerName?: string;
  mcpToolName?: string;
}

export function extractHostedMcpSpanMeta(
  input: { serverId?: unknown; request?: unknown } | undefined,
): HostedToolSpanMeta | undefined {
  if (!input) return undefined;
  const serverId = input.serverId;
  const rawRequest = input.request as { name?: unknown } | undefined;
  const toolName = rawRequest?.name;
  return {
    toolType: 'mcp',
    ...(typeof serverId === 'string' && serverId
      ? { mcpServerName: serverId }
      : {}),
    ...(typeof toolName === 'string' && toolName
      ? { mcpToolName: toolName }
      : {}),
  };
}

export function resolveHostedToolSpanMeta(
  request:
    | {
        mcp?: boolean;
        spanMeta?: HostedToolSpanMeta;
        input?: Record<string, unknown>;
      }
    | undefined,
): HostedToolSpanMeta | undefined {
  if (!request) return undefined;
  if (request.spanMeta) return request.spanMeta;
  if (!request.mcp) return undefined;
  return extractHostedMcpSpanMeta(request.input) ?? { toolType: 'mcp' };
}

export type HostedTrackedToolCall = Pick<
  ToolCallRequestInfo,
  'name' | 'callId'
> &
  Partial<
    Pick<
      ToolCallRequestInfo,
      'args' | 'providerCallId' | 'parentCallId' | 'source' | 'prompt_id'
    >
  >;

export class HostedToolSpanTracker {
  private readonly activeToolSpans = new Map<string, Span>();
  private readonly pendingApprovals = new Map<
    string,
    {
      outcome: ToolApprovalOutcome;
      source?: ToolApprovalSource;
      failureKind?: ToolFailureKind;
    }
  >();
  private blockedSpan?: Span;
  private config?: Config;

  constructor(private readonly getPromptId: () => string) {}

  setConfig(config: Config | undefined): void {
    this.config = config;
  }

  recordApproval(
    callId: string,
    outcome: ToolApprovalOutcome,
    source?: ToolApprovalSource,
    failureKind?: ToolFailureKind,
  ): void {
    const existing = this.activeToolSpans.get(callId);
    if (existing) {
      setToolSpanApproval(existing, outcome, source);
      if (failureKind !== undefined) {
        this.pendingApprovals.set(callId, { outcome, source, failureKind });
      } else {
        this.pendingApprovals.delete(callId);
      }
      return;
    }
    this.pendingApprovals.set(callId, {
      outcome,
      source,
      ...(failureKind !== undefined ? { failureKind } : {}),
    });
  }

  recordHookBlock(
    callId: string,
    kind: 'pre' | 'permission' | 'no_policy',
  ): void {
    if (kind === 'pre') {
      this.recordApproval(
        callId,
        'denied',
        'hook',
        TOOL_FAILURE_KIND_PRE_HOOK_BLOCKED,
      );
      return;
    }
    if (kind === 'permission') {
      this.recordApproval(
        callId,
        'denied',
        'hook',
        TOOL_FAILURE_KIND_PERMISSION_HOOK_DENIED,
      );
      return;
    }
    this.recordApproval(
      callId,
      'denied',
      'policy',
      TOOL_FAILURE_KIND_NON_INTERACTIVE_DENIED,
    );
  }

  recordPermissionDeny(
    callId: string,
    source: ToolApprovalSource,
    outcome: ToolApprovalOutcome = 'denied',
  ): void {
    this.recordApproval(
      callId,
      outcome,
      source,
      TOOL_FAILURE_KIND_PERMISSION_DENIED,
    );
  }

  recordAskOutcome(
    callId: string,
    actionState: ManagedSessionAction['state'],
    allowed: boolean,
  ): void {
    if (actionState === 'decided') {
      if (!allowed) this.recordPermissionDeny(callId, 'user', 'cancel');
      return;
    }
    if (actionState === 'expired') {
      this.recordPermissionDeny(callId, 'system', 'expired');
      return;
    }
    this.recordApproval(callId, 'aborted', 'system');
  }

  ensureToolSpan(call: HostedTrackedToolCall, meta?: HostedToolSpanMeta): Span {
    let span = this.activeToolSpans.get(call.callId);
    if (!span) {
      const pending = this.pendingApprovals.get(call.callId);
      if (pending && pending.failureKind === undefined) {
        this.pendingApprovals.delete(call.callId);
      }
      const attrs: Record<string, string | number | boolean> = {
        'tool.call_id': call.callId,
        'gen_ai.tool.call.id': call.providerCallId ?? call.callId,
        'tool.type': meta?.toolType ?? 'native',
        ...(call.parentCallId
          ? { 'tool.parent_call_id': call.parentCallId }
          : {}),
        ...(call.source ? { 'tool.source': call.source } : {}),
        ...(meta?.mcpServerName
          ? { 'mcp.server.name': meta.mcpServerName }
          : {}),
        ...(meta?.mcpToolName ? { 'mcp.tool.name': meta.mcpToolName } : {}),
        ...(pending
          ? {
              'tool.approval.outcome': pending.outcome,
              ...(pending.source !== undefined
                ? { 'tool.approval.source': pending.source }
                : {}),
            }
          : {}),
      };
      span = startToolSpan(
        call.name,
        attrs,
        undefined,
        call.prompt_id || this.getPromptId(),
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
    const pending = this.pendingApprovals.get(callId);
    this.pendingApprovals.delete(callId);
    if (!span) return;
    this.activeToolSpans.delete(callId);
    const enriched = metadata
      ? {
          ...metadata,
          ...(pending && metadata.approvalOutcome === undefined
            ? {
                approvalOutcome: pending.outcome,
                ...(pending.source !== undefined
                  ? { approvalSource: pending.source }
                  : {}),
              }
            : {}),
          ...(!metadata.cancelled && metadata.success === false
            ? {
                failureKind:
                  metadata.failureKind ??
                  pending?.failureKind ??
                  TOOL_FAILURE_KIND_TOOL_ERROR,
              }
            : {}),
        }
      : metadata;
    endToolSpan(span, enriched);
  }

  finishCall(
    call: HostedTrackedToolCall,
    metadata: ToolSpanMetadata,
    meta?: HostedToolSpanMeta,
  ): void {
    this.ensureToolSpan(call, meta);
    this.finishToolSpan(call.callId, metadata);
  }

  finishRefusedRequest(
    request: {
      call: HostedTrackedToolCall;
      mcp?: boolean;
      spanMeta?: HostedToolSpanMeta;
      input?: Record<string, unknown>;
    },
    error: string | undefined,
    cancelled: boolean,
  ): void {
    this.finishCall(
      request.call,
      { success: false, cancelled, error },
      resolveHostedToolSpanMeta(request),
    );
  }

  finishRefusedBatch(
    calls: readonly HostedTrackedToolCall[],
    errors: ReadonlyArray<string | undefined>,
    admissions: ReadonlyArray<'invalid' | 'denied'>,
    cancelledReason: string,
    prepared?: ReadonlyArray<{
      mcp?: boolean;
      spanMeta?: HostedToolSpanMeta;
      input?: Record<string, unknown>;
    }>,
  ): void {
    for (const [index, call] of calls.entries()) {
      const reason = errors[index];
      const isCancelled = reason === cancelledReason;
      const admission = reason === undefined ? 'unknown' : admissions[index];
      const hasBuffered = this.pendingApprovals.has(call.callId);
      this.finishCall(
        call,
        {
          success: false,
          cancelled: isCancelled,
          error:
            reason ??
            'This tool was not executed because another call in the batch has invalid arguments. Retry the batch with corrected arguments.',
          ...(isCancelled
            ? { approvalOutcome: 'aborted', approvalSource: 'system' }
            : hasBuffered
              ? {}
              : admission === 'denied'
                ? {
                    failureKind: TOOL_FAILURE_KIND_PERMISSION_DENIED,
                    approvalOutcome: 'denied',
                    approvalSource: 'policy',
                  }
                : { failureKind: TOOL_FAILURE_KIND_TOOL_ERROR }),
        },
        resolveHostedToolSpanMeta(prepared?.[index]),
      );
    }
  }

  finishUnstartedCall(
    call: HostedTrackedToolCall,
    parts: readonly Part[],
    fallbackReason: string,
    cancelled: boolean,
    meta?: HostedToolSpanMeta,
  ): void {
    const responseObj = parts.find((part) => part.functionResponse)
      ?.functionResponse?.response as Record<string, unknown> | undefined;
    const error =
      typeof responseObj?.['error'] === 'string'
        ? responseObj['error']
        : fallbackReason;
    this.finishCall(
      call,
      {
        success: false,
        cancelled,
        error,
      },
      meta,
    );
  }

  closeActive(cancelled: boolean): void {
    this.pendingApprovals.clear();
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
    this.pendingApprovals.clear();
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
    meta?: HostedToolSpanMeta,
  ): Promise<void> {
    const toolSpan = this.ensureToolSpan(call, meta);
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
          promptId: call.prompt_id || this.getPromptId(),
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
            ...(cancelled
              ? {}
              : { errorType: TOOL_FAILURE_KIND_TOOL_EXCEPTION }),
          });
        }
        this.finishToolSpan(call.callId, {
          success: false,
          cancelled,
          error: message,
          ...(cancelled
            ? {}
            : { failureKind: TOOL_FAILURE_KIND_TOOL_EXCEPTION }),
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
        const runtimeErrorType =
          typeof (
            responseObj?.['runtimeError'] as { type?: unknown } | undefined
          )?.type === 'string'
            ? (responseObj?.['runtimeError'] as { type: string }).type
            : undefined;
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
            ...(!success && !isCancelled && runtimeErrorType
              ? { errorType: runtimeErrorType }
              : {}),
          });
        }
        this.finishToolSpan(call.callId, {
          success,
          cancelled: isCancelled,
          ...(errorText ? { error: errorText } : {}),
          ...(!success && !isCancelled && runtimeErrorType
            ? { errorType: runtimeErrorType }
            : {}),
        });
      }
    }
  }

  async runApprovalWait(params: {
    call: HostedTrackedToolCall;
    meta?: HostedToolSpanMeta;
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
    const {
      call,
      meta,
      session,
      waiters,
      requestId,
      options,
      signal,
      livePoll,
    } = params;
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
      meta,
    );
  }

  async runBlockedOnUser<T>(
    call: HostedTrackedToolCall,
    fn: (
      setDecision: (
        decision: ToolBlockedDecision,
        source?: ToolBlockedSource,
      ) => void,
    ) => Promise<T>,
    blockedToolName = call.name,
    meta?: HostedToolSpanMeta,
  ): Promise<T> {
    const toolSpan = this.ensureToolSpan(call, meta);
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
        setToolSpanApproval(toolSpan, decision, source);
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
