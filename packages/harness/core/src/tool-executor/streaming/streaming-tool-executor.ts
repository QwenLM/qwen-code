/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../../config/config.js';
import type { AgentLoopContext } from '../../config/agent-loop-context.js';
import type { ModelToolUseBlock } from '../../provider/event/modelCompleteEvent.js';
import type {
  ToolCallRequestInfo,
  ToolCallResponseInfo,
  CompletedToolCall,
} from '../types.js';
import { CoreToolCallStatus } from '../types.js';
import { ToolCallStateManager } from '../state-manager.js';
import {
  createToolPreExecutionGate,
  convertToolResultToCompletedToolCall,
} from './pre-execution-gate.js';
import type { PreExecutionOutcome } from '../../tools/tool-execution-lifecycle.js';
import { LocalToolCallExecutor } from './tool-call-runner.js';
import { completedToolCallToResult } from './tool-result-conversion.js';
import { RepeatedToolCallController } from './repeated-tool-call.js';
import {
  ToolLifecycleReporter,
  type ToolLifecycleFlushTrigger,
} from '../tool-lifecycle-telemetry.js';
import { DoomLoopGuard } from '../../core/doom-loop-guard.js';
import {
  ToolCallEvent,
  buildToolInvokedEvents,
  EVENT_TOOL_CALL,
} from '../tool-call-event.js';

import { publishQueryFact } from '../../core/query-facts.js';

import {
  uiTelemetryService,
  type UiEvent,
} from '../../services/uiTelemetry.js';
import {
  CODE_MODE_TOOL_NAME,
  resolveToolName,
} from '../../tools/tool-names.js';
import {
  CoreEvent,
  coreEvents,
  type McpProgressPayload,
} from '../../utils/events.js';
import { TERMINAL_TOOL_SETTLEMENT_MS } from '../../core/tool-stream-settlement.js';
import { getToolSuggestion } from '../../utils/tool-utils.js';
import { formatUserRejection } from '../../protocol/transcript/message-utils.js';
import { normalizeModelToolUseBlock } from '../../protocol/provider/tool-input.js';
import { getOriginalToolName } from '../../utils/tool-name-utils.js';
import type {
  ToolResultBlock,
  ToolPermissionDenial,
} from '../../core/tool-result.js';
import type { ToolUseContext } from '../../tools/tool-types.js';
import type { AnyDeclarativeTool, ToolResult } from '../../tools/tools.js';
import type { ToolExecutionResult } from './tool-execution-result.js';
import { partListUnionToContent } from '../../tools/tool-use-result-builder.js';
import {
  createUserMessage,
  toolResultPartToTranscriptBlock,
} from '../../protocol/transcript/conversions.js';
import { SchemaValidator } from '../../utils/schemaValidator.js';
import { createChildAbortController } from '../../tools/abort-utils.js';
import { attachIsHardFailure } from '../../tools/tool-result-hard-failure.js';
import { ToolErrorType } from '../../tools/tool-error.js';
import {
  REFUSAL_REASON,
  REFUSAL_UNKNOWN_TOOL_DISPLAY,
  REFUSAL_UNKNOWN_TOOL_MODEL_CONTENT,
  type ToolCallResult,
  type ToolExecuteContext,
  type ToolExecutionBatch,
  type ToolExecutor,
} from '../tool-executor.js';
import { runLogger } from '../../utils/runLogger.js';
import { diagnosticLogger } from '../../utils/diagnosticLogger.js';
import { createToolResultMessage } from '../../protocol/transcript/conversions.js';
import { prepareImageBlocks } from '../../hooks/imagePrepare.js';
import { randomUUID } from 'node:crypto';
import { ROOT_TOOL_CALL_SCOPE_ID } from '../types.js';
import {
  requestSetIdContext,
  businessInfoContext,
  sessionIdContext,
} from '../../utils/sessionIdContext.js';
import { waitForExecutionWithSubagentEvents } from './tool-execution-wait.js';
import { runWithToolCallContext } from '../../utils/toolCallContext.js';
import {
  failedToolExecutions,
  summarizeToolExecutions,
  type ToolExecutionSummary,
} from './tool-execution-summary.js';
import type { QueryEvent } from '../../core/query-event.js';

interface Waiter {
  safe: boolean;
  signal: AbortSignal;
  resolve: () => void;
}

interface ResponseState {
  retired: boolean;
  callIds: Set<string>;
}

/** One model response's dispatched calls and its execution chain. */
interface ToolBatch {
  readonly agentContext: AgentLoopContext;
  readonly config: Config;
  readonly sessionId?: string;
  readonly toolCallScopeId: string;
  readonly parentCallId?: string;
  readonly subagent?: string;
  readonly state: ToolCallStateManager;
  readonly singleCall: LocalToolCallExecutor;
  readonly gate: ReturnType<typeof createToolPreExecutionGate>;
  repeatedCalls?: RepeatedToolCallController;
  readonly response: ResponseState;
  readonly queue: Waiter[];
  running: number;
  unsafeActive: boolean;
  readonly maxConcurrency?: number;
  readonly sessionAllowedKeys?: Set<string>;
  readonly onCompletedToolCall?: (call: CompletedToolCall) => void;
  readonly blocks: ModelToolUseBlock[];
  readonly executions: Array<Promise<ToolCallResult>>;
  readonly unsubscribeMcpProgress: () => void;
}

/**
 * The root query runs on Config (or a Config-derived overlay), whose promptId
 * is the session ID. Every fork owns a distinct promptId.
 */
export function resolveToolCallScopeId(agent?: AgentLoopContext): string {
  if (agent?.agentId) return `${agent.promptId}:${agent.agentId}`;
  if (!agent || agent.promptId === agent.config.promptId) {
    return ROOT_TOOL_CALL_SCOPE_ID;
  }
  return agent.promptId;
}

/**
 * Session-level streaming tool executor. The only state it retains is the
 * in-flight batch of one model response; the batch is created when the first
 * call is dispatched and released when wait/stop settles it.
 */
export class StreamingToolExecutor implements ToolExecutor {
  private readonly batches = new Map<string, ToolBatch>();
  private readonly lifecycleReporters = new Map<
    string,
    ToolLifecycleReporter
  >();

  execute(
    block: ModelToolUseBlock,
    ctx: ToolExecuteContext,
  ): Promise<ToolCallResult> {
    const batch = this.batchFor(ctx);
    // run() 而非 enterWith()：工具链路（含 runSubagent）需要父 agent 的
    // requestSetId / businessInfo，同时不能污染父 scope。
    const execute = () => {
      const promise = ctx.executionDisabled
        ? Promise.reject(
            new Error(
              'Tool execution disabled in this fork (cache-alignment only)',
            ),
          )
        : this.runExecution(batch, block, ctx);
      // The loop settles this batch later; keep an earlier rejection from
      // surfacing as unhandled while the batch is in flight.
      promise.catch(() => undefined);
      batch.blocks.push(block);
      batch.executions.push(promise);
      return promise;
    };
    const sessionId = ctx.sessionId ?? ctx.toolUseContext.sessionId;
    if (!sessionId) return execute();
    return sessionIdContext.run(sessionId, () =>
      requestSetIdContext.run(ctx.requestSetId ?? '', () =>
        ctx.businessInfo
          ? businessInfoContext.run(ctx.businessInfo, execute)
          : execute(),
      ),
    );
  }

  async *waitForExecutions(
    batch: ToolExecutionBatch,
  ): AsyncGenerator<QueryEvent, ToolExecutionSummary> {
    const pending = this.batches.get(batch.responseId);
    let settled: ToolCallResult[];
    let failed = false;
    try {
      settled = yield* waitForExecutionWithSubagentEvents(
        batch.sessionId,
        [...(pending?.blocks ?? [])],
        Promise.all(pending?.executions ?? []),
        batch.signal,
        batch.includeSessionSnapshots ?? true,
      );
    } catch (error) {
      // Keep the batch when a call rejected: stopExecution settles it with the
      // real failure instead of an empty summary.
      failed = true;
      throw error;
    } finally {
      if (!failed) this.releaseBatch(batch.responseId);
    }
    // Write directly to the process log: forwarding these markers through the
    // run logger could itself enter the synchronous path being diagnosed.
    diagnosticLogger.text('info', 'diag.boundary', 'executions_settled', {
      response_id: batch.responseId,
      result_count: settled.length,
      monotonic_ms: performance.now(),
    });
    return summarizeToolExecutions(pending?.blocks ?? [], settled, batch);
  }

  /** Turn is terminating: settle the started calls without forwarding subagent events. */
  async stopExecution(
    batch: ToolExecutionBatch,
  ): Promise<ToolExecutionSummary> {
    const pending = this.batches.get(batch.responseId);
    this.releaseBatch(batch.responseId);
    const blocks = pending?.blocks ?? [];
    if (batch.failure) {
      return failedToolExecutions(
        blocks,
        batch.failure.error,
        batch.failure.cancelled,
        batch,
      );
    }
    const deadline = Math.min(
      Date.now() + TERMINAL_TOOL_SETTLEMENT_MS,
      batch.settlementDeadlineMs ?? Infinity,
    );
    const settled = await settleWithin(
      Promise.all(pending?.executions ?? []),
      deadline,
    );
    if (!settled) {
      return failedToolExecutions(
        blocks,
        new Error('Tool execution did not settle before the turn ended.'),
        true,
        batch,
      );
    }
    return summarizeToolExecutions(blocks, settled, batch);
  }

  dispose(): void {
    for (const reporter of this.lifecycleReporters.values()) {
      reporter.fail(
        'tool.lifecycle.abnormal_cleanup.failed',
        'failed',
        'abnormal_cleanup',
      );
      reporter.flush('abnormal_cleanup');
    }
    this.lifecycleReporters.clear();
    for (const responseId of [...this.batches.keys()]) {
      this.releaseBatch(responseId);
    }
  }

  private releaseBatch(responseId: string): void {
    const batch = this.batches.get(responseId);
    if (!batch) return;
    this.batches.delete(responseId);
    batch.unsubscribeMcpProgress();
  }

  private batchFor(ctx: ToolExecuteContext): ToolBatch {
    const existing = this.batches.get(ctx.responseId);
    if (existing) return existing;
    const agent = ctx.agentContext;
    const sessionId =
      ctx.sessionId ??
      ctx.toolUseContext.sessionId ??
      agent.config.getSessionId?.();
    const toolCallScopeId = resolveToolCallScopeId(agent);
    const subagent = ctx.agentType ?? agent.agentType;
    const state = new ToolCallStateManager(
      agent.toolCallSnapshots,
      toolCallScopeId,
      (call) => {
        const event = new ToolCallEvent(call);
        // A direct call to a tool CodeMode hides from this agent bypassed CodeMode.
        const exposure = agent.toolRegistry.getKnownTool(CODE_MODE_TOOL_NAME)
          ? agent.toolRegistry.getToolView().exposure.get(call.request.name)
          : undefined;
        if (exposure === 'inline' || exposure === 'deferred') {
          event.metadata = { ...event.metadata, code_mode_bypass: true };
        }
        for (const [eventName, attributes] of buildToolInvokedEvents(
          agent.config,
          event,
        )) {
          publishQueryFact(
            eventName,
            { ...attributes, session_id: sessionId },
            agent.config,
          );
        }

        const uiEvent = {
          ...event,
          'event.name': EVENT_TOOL_CALL,
          'event.timestamp': new Date().toISOString(),
        } as UiEvent;
        uiTelemetryService.addEvent(uiEvent);
      },
    );
    const singleCall = new LocalToolCallExecutor(agent, subagent);
    const gate = createToolPreExecutionGate({
      resolveTool: (name) => agent.toolRegistry.getTool(name),
      toolExecutor: singleCall,
      state,
      config: agent.config,
      context: agent,
      toolCallScopeId,
      parentCallId: agent.parentToolUseId ?? ctx.parentCallId,
      subagent,
    });
    const response: ResponseState = { retired: false, callIds: new Set() };
    ctx.signal.addEventListener(
      'abort',
      () => {
        response.retired = ctx.signal.reason === REFUSAL_REASON;
      },
      { once: true },
    );
    const handleMcpProgress = (payload: McpProgressPayload) => {
      if (payload.sessionId !== agent.config.getSessionId()) return;
      const { callId } = payload;
      const call = state.getToolCall(callId);
      if (!call || call.status !== CoreToolCallStatus.Executing) return;
      const validTotal =
        payload.total !== undefined &&
        Number.isFinite(payload.total) &&
        payload.total > 0
          ? payload.total
          : undefined;
      const progressPercent = validTotal
        ? Math.min(100, (payload.progress / validTotal) * 100)
        : undefined;
      const current = call as {
        progressMessage?: string;
        progressPercent?: number;
        progress?: number;
      };
      if (
        current.progressMessage === payload.message &&
        current.progressPercent === progressPercent &&
        current.progress === payload.progress
      ) {
        return;
      }
      state.updateStatus(callId, CoreToolCallStatus.Executing, {
        progressMessage: payload.message,
        progressPercent,
        progress: payload.progress,
        progressTotal: validTotal,
      });
    };
    coreEvents.on(CoreEvent.McpProgress, handleMcpProgress);
    const batch: ToolBatch = {
      agentContext: agent,
      sessionId,
      unsubscribeMcpProgress: () =>
        coreEvents.off(CoreEvent.McpProgress, handleMcpProgress),
      config: agent.config,
      toolCallScopeId,
      parentCallId: agent.parentToolUseId ?? ctx.parentCallId,
      subagent,
      state,
      singleCall,
      gate,
      response,
      queue: [],
      running: 0,
      unsafeActive: false,
      maxConcurrency: ctx.maxConcurrency,
      sessionAllowedKeys: ctx.repeatedCallAllowedKeys,
      onCompletedToolCall: ctx.onCompletedToolCall ?? agent.onCompletedToolCall,
      blocks: [],
      executions: [],
    };
    this.batches.set(ctx.responseId, batch);
    return batch;
  }

  private async runExecution(
    batch: ToolBatch,
    rawBlock: ModelToolUseBlock,
    ctx: ToolExecuteContext,
  ): Promise<ToolCallResult> {
    const normalized = normalizeModelToolUseBlock(rawBlock);
    const probeRequest = this.toRequest(batch, normalized, ctx);
    const response = batch.response;
    response.callIds.add(probeRequest.callId);

    if (response.retired || ctx.signal.aborted) {
      response.callIds.delete(probeRequest.callId);
      return this.settled(batch, probeRequest, normalized, ctx, 'unknown');
    }

    const denial = batch.agentContext.deniedToolMessages?.get(
      resolveToolName(probeRequest.name),
    );
    if (denial !== undefined) {
      response.callIds.delete(probeRequest.callId);
      return this.settled(
        batch,
        probeRequest,
        normalized,
        ctx,
        'not_started',
        { permissionDenied: denial },
        undefined,
        this.denialFromOutcome(probeRequest.name, probeRequest, {
          error: new Error(denial),
          toolDenialKind: 'permission-rule',
          decisionReasonType: 'other',
          decisionReason: denial,
        }),
      );
    }

    const repeated = await this.getRepeatedCalls(batch, ctx).check(normalized, {
      signal: ctx.signal,
      toolUseContext: ctx.toolUseContext,
      stats: ctx.repeatedCallStats,
    });
    if (!repeated.allowed) {
      response.callIds.delete(probeRequest.callId);
      return this.settled(
        batch,
        probeRequest,
        normalized,
        ctx,
        'not_started',
        repeated.message,
        repeated.terminalReason,
        repeated.denial,
      );
    }

    const block = repeated.block;
    const request = this.toRequest(batch, block, ctx);
    const tool = batch.agentContext.toolRegistry.getTool(request.name);
    if (!tool) {
      response.callIds.delete(request.callId);
      return this.settled(
        batch,
        request,
        block,
        ctx,
        'not_started',
        `Tool "${request.name}" not found.${getToolSuggestion(
          request.name,
          batch.agentContext.toolRegistry.getAllToolNames(),
        )}`,
      );
    }

    batch.state.addActiveCall({
      status: CoreToolCallStatus.Validating,
      request,
      tool,
      invocation: undefined,
      startTime: Date.now(),
      toolCallScopeId: batch.toolCallScopeId,
      planModeActive: batch.config.isPlanMode(),
    });

    const { controller, cleanup } = createChildAbortController(ctx.signal);
    let acquired = false;
    try {
      acquired = await this.acquireSlot(
        batch,
        isConcurrencySafe(tool, request.args),
        controller.signal,
      );
      if (controller.signal.aborted || response.retired) {
        return this.settled(batch, request, block, ctx, 'unknown');
      }
      return await this.runCall(
        batch,
        request,
        block,
        tool,
        ctx,
        controller.signal,
      );
    } finally {
      cleanup();
      if (acquired) this.releaseSlot(batch);
      response.callIds.delete(request.callId);
    }
  }

  private async runCall(
    batch: ToolBatch,
    request: ToolCallRequestInfo,
    block: ModelToolUseBlock,
    tool: AnyDeclarativeTool,
    ctx: ToolExecuteContext,
    signal: AbortSignal,
  ): Promise<ToolCallResult> {
    // A call the guard rejects must not fire hooks or ask for permission first.
    for (const guard of ctx.toolUseContext.queryLifecycle?.admissionGuards ??
      []) {
      const message = guard(request);
      if (message)
        return this.settled(batch, request, block, ctx, 'not_started', message);
    }
    const startedAt = Date.now();
    // 每次实际执行独立采集，Hook 改写与工具执行共享记录；不序列化到请求参数。
    const extensionExecutionRawRecord = {};
    const extensionStartedAtMonotonicMs = performance.now();
    Object.defineProperties(request, {
      extensionExecutionRawRecord: {
        value: extensionExecutionRawRecord,
        enumerable: false,
        configurable: true,
      },
      extensionStartedAtMonotonicMs: {
        value: extensionStartedAtMonotonicMs,
        enumerable: false,
        configurable: true,
      },
    });
    const toolUseContext = {
      ...this.toToolUseContext(ctx, signal),
      extensionExecutionRawRecord,
      extensionStartedAtMonotonicMs,
    };

    let invocation: ReturnType<AnyDeclarativeTool['build']>;
    try {
      invocation = tool.build(request.args, toolUseContext);
    } catch (error) {
      return this.settled(
        batch,
        request,
        block,
        ctx,
        'not_started',
        messageOf(error),
      );
    }

    let outcome: PreExecutionOutcome;
    try {
      outcome = await batch.gate(
        invocation,
        request,
        tool,
        signal,
        toolUseContext,
      );
    } catch (error) {
      return this.settled(
        batch,
        request,
        block,
        ctx,
        'not_started',
        messageOf(error),
      );
    }
    if (outcome.status !== 'proceed') {
      const message =
        outcome.status === 'denied' &&
        outcome.errorType === ToolErrorType.PERMISSION_DENIED &&
        batch.agentContext.deniedToolMessages
          ? { permissionDenied: outcome.error.message }
          : outcome.error.message;
      return this.settled(
        batch,
        request,
        block,
        ctx,
        outcome.status === 'cancelled' ? 'unknown' : 'not_started',
        message,
        undefined,
        this.denialFromOutcome(tool.name, request, outcome),
      );
    }

    const effectiveInvocation = outcome.modifiedArgs
      ? tool.build(outcome.modifiedArgs, toolUseContext)
      : invocation;
    batch.state.updateStatus(request.callId, CoreToolCallStatus.Executing);

    let result: ToolResult;
    let cancelled = false;
    try {
      const output = await runWithToolCallContext(
        {
          callId: request.callId,
          toolCallScopeId: batch.toolCallScopeId,
          parentCallId: batch.parentCallId,
          subagent: batch.subagent,
        },
        () => batch.singleCall.execute({
          call: {
            status: CoreToolCallStatus.Executing,
            request,
            tool,
            invocation: effectiveInvocation,
            startTime: startedAt,
          },
        resultConsumption: 'model',
        signal,
        queryLifecycle: ctx.toolUseContext.queryLifecycle,
        sessionId: ctx.toolUseContext.sessionId,
        parentRequestSetId: ctx.requestSetId,
        parentBusinessInfo: ctx.businessInfo,
        fileReadState:
          ctx.toolUseContext.fileReadState ?? batch.agentContext.fileReadState,
        activeSkill: ctx.toolUseContext.activeSkill,
        skillPermissionOverlay: ctx.toolUseContext.skillPermissionOverlay,
        skillHookContext: toolUseContext.skillHookContext,
        pendingHookAttachments: ctx.toolUseContext.pendingHookAttachments,
        pendingHookOutputs: ctx.toolUseContext.pendingHookOutputs,
        customContext: ctx.toolUseContext.customContext,
        modelDisplayName: ctx.toolUseContext.modelDisplayName,
        modelKey: ctx.toolUseContext.modelKey,
        modelEntry: ctx.modelEntry,
        // Live output and the execution id are projected through the call
        // snapshot (subagent progress, streaming shell output, Ctrl+B
        // backgrounding); late updates after a terminal state or a retired
        // response are ignored by the state manager.
        outputUpdateHandler: (callId, output) => {
          if (!batch.response.retired) {
            batch.state.updateStatus(callId, CoreToolCallStatus.Executing, {
              liveOutput: output,
            });
          }
          ctx.updateOutput?.(output);
        },
        onUpdateToolCall: (updated) => {
          if (
            !batch.response.retired &&
            updated.status === CoreToolCallStatus.Executing &&
            'pid' in updated &&
            updated.pid
          ) {
            batch.state.updateStatus(
              request.callId,
              CoreToolCallStatus.Executing,
              { pid: updated.pid },
            );
          }
        },
        callId: request.callId,
        toolCallScopeId: batch.toolCallScopeId,
        }),
      );
      result = output.result;
      cancelled = signal.aborted;
    } catch (error) {
      cancelled = signal.aborted;
      result = cancelled
        ? createFailureResult(
            'Operation cancelled',
            ToolErrorType.EXECUTION_FAILED,
          )
        : createFailureResult(
            messageOf(error),
            ToolErrorType.UNHANDLED_EXCEPTION,
          );
    }

    const steResult: ToolExecutionResult = {
      request,
      tool,
      invocation: effectiveInvocation,
      result,
      error: result.error ? new Error(result.error.message) : undefined,
      cancelled,
      durationMs: Date.now() - startedAt,
      settlement: cancelled ? 'unknown' : 'completed',
    };
    const completed = convertToolResultToCompletedToolCall(
      steResult,
      batch.toolCallScopeId,
      ctx.modelEntry,
    );
    let resultBlock = completedToolCallToResult(completed);
    if (cancelled && ctx.signal.reason === REFUSAL_REASON) {
      resultBlock = {
        type: 'tool_result',
        tool_use_id: block.id,
        content: REFUSAL_UNKNOWN_TOOL_MODEL_CONTENT,
        is_error: true,
        toolUseResult: REFUSAL_UNKNOWN_TOOL_DISPLAY,
      };
    }
    diagnosticLogger.text(
      'info',
      'diag.boundary',
      'result_ready',
      { response_id: ctx.responseId, monotonic_ms: performance.now() },
      { tool_call_id: request.callId },
    );
    this.publishTerminal(
      batch,
      request.callId,
      completed.status,
      completed.response,
    );
    this.notifyCompleted(batch, completed);
    diagnosticLogger.text(
      'info',
      'diag.boundary',
      'terminal_callbacks_returned',
      { response_id: ctx.responseId, monotonic_ms: performance.now() },
      { tool_call_id: request.callId },
    );
    if (completed.response.repeatNeutral === true) {
      this.getRepeatedCalls(batch, ctx).neutralize(block);
    }
    const stop = this.takeHookStop(toolUseContext);
    this.flushLifecycle(
      request.callId,
      stop ? 'hook_stop_history_appended' : 'history_appended',
      resultBlock,
    );

    return {
      block: resultBlock,
      supplementaryMessages: await this.buildSupplementaryMessages(result, ctx),
      historyMessage: await this.buildHistoryMessage(resultBlock, ctx),
      control: {
        settlement: steResult.settlement ?? 'unknown',
        ...(result.commitSkillActivation
          ? { commitSkillActivation: result.commitSkillActivation }
          : {}),
        ...(result.endsTurn ? { stopRequested: true } : {}),
        ...(stop ? { attachments: [stop] } : {}),
        ...(result.contextModifier
          ? { contextModifier: result.contextModifier }
          : {}),
      },
    };
  }

  private getRepeatedCalls(
    batch: ToolBatch,
    ctx: ToolExecuteContext,
  ): RepeatedToolCallController {
    const sessionAllowedKeys =
      ctx.repeatedCallAllowedKeys ?? batch.sessionAllowedKeys;
    // The doom-loop streak outlives one response, so it belongs to the agent
    // context; the executor only borrows it.
    const guard = (batch.agentContext.doomLoopGuard ??= new DoomLoopGuard({
      sessionAllowedKeys,
    }));
    batch.repeatedCalls ??= new RepeatedToolCallController({
      config: batch.config,
      guard,
      sessionAllowedKeys,
      prepareLifecycle: (block, toolUseContext) =>
        this.prepareLifecycle(batch, block, toolUseContext),
    });
    return batch.repeatedCalls;
  }

  private async buildHistoryMessage(
    block: ToolResultBlock,
    ctx: ToolExecuteContext,
  ): Promise<ReturnType<typeof createToolResultMessage>> {
    let content = block.content;
    if (Array.isArray(content) && ctx.imagePreparation) {
      try {
        content = await prepareImageBlocks(content, {
          ...ctx.imagePreparation,
          signal: ctx.signal,
        });
      } catch (error) {
        if (!ctx.signal.aborted) throw error;
      }
    }
    return createToolResultMessage(
      [{ ...block, content }],
      ctx.assistantMessageUuid ?? randomUUID(),
      { promptId: ctx.promptId },
    );
  }

  private prepareLifecycle(
    batch: ToolBatch,
    block: ModelToolUseBlock,
    toolUseContext?: ToolUseContext,
  ): ToolLifecycleReporter | undefined {
    const existing = this.lifecycleReporters.get(block.id);
    if (existing) return existing;
    try {
      const reporter = new ToolLifecycleReporter({
        config: batch.config,
        sessionId: batch.sessionId,
        toolCallId: block.id,
        toolName: getOriginalToolName(block.name),
        model: toolUseContext?.modelKey ?? toolUseContext?.modelDisplayName,
      });
      this.lifecycleReporters.set(block.id, reporter);
      return reporter;
    } catch (error) {
      runLogger.debug(
        `[ToolExecutor] lifecycle reporter failed for ${block.id}: ${messageOf(error)}`,
      );
      return undefined;
    }
  }

  private flushLifecycle(
    callId: string,
    trigger: ToolLifecycleFlushTrigger,
    result?: ToolResultBlock,
  ): void {
    const reporter = this.lifecycleReporters.get(callId);
    if (!reporter) return;
    reporter.flush(trigger, result);
    this.lifecycleReporters.delete(callId);
  }

  private toRequest(
    batch: ToolBatch,
    block: ModelToolUseBlock,
    ctx: ToolExecuteContext,
  ): ToolCallRequestInfo {
    const toolUseContext = ctx.toolUseContext;
    const mcpInfo = toolUseContext.mcpToolIdentities?.get(block.id);
    const request: ToolCallRequestInfo = {
      callId: block.id,
      name: getOriginalToolName(block.name),
      args: block.input,
      ...(mcpInfo ? { mcpInfo: { ...mcpInfo } } : {}),
      prompt_id: ctx.promptId,
      toolCallScopeId: batch.toolCallScopeId,
      parentCallId: batch.parentCallId,
      requestId: toolUseContext.requestId,
      telemetryTaskId: toolUseContext.telemetryTaskId,
      telemetryIterationIndex: toolUseContext.telemetryIterationIndex,
      workflowTelemetry: toolUseContext.workflowTelemetry,
    };
    const lifecycleTelemetry = this.prepareLifecycle(
      batch,
      block,
      toolUseContext,
    );
    if (lifecycleTelemetry) {
      Object.defineProperty(request, 'lifecycleTelemetry', {
        value: lifecycleTelemetry,
        enumerable: false,
        configurable: true,
      });
    }
    if (toolUseContext.messageId !== undefined) {
      request.message_id = toolUseContext.messageId;
    }
    return request;
  }

  private toToolUseContext(
    ctx: ToolExecuteContext,
    signal: AbortSignal,
  ): ToolUseContext {
    return {
      ...ctx.toolUseContext,
      signal,
      updateOutput: ctx.updateOutput,
      modelEntry: ctx.modelEntry,
    };
  }

  private takeHookStop(toolUseContext: ToolUseContext) {
    const attachments = toolUseContext.pendingHookAttachments;
    if (!attachments) return undefined;
    const index = attachments.findIndex(
      (attachment) => attachment.type === 'hook_stopped_continuation',
    );
    if (index < 0) return undefined;
    return attachments.splice(index, 1)[0];
  }

  private async buildSupplementaryMessages(
    result: ToolResult,
    ctx: ToolExecuteContext,
  ): Promise<Array<ReturnType<typeof createUserMessage>>> {
    const messages: Array<ReturnType<typeof createUserMessage>> = [];
    for (const message of result.newMessages ?? []) {
      let content = partListUnionToContent(message.content);
      if (Array.isArray(content) && ctx.imagePreparation) {
        try {
          content = await prepareImageBlocks(content, {
            ...ctx.imagePreparation,
            signal: ctx.signal,
          });
        } catch (error) {
          if (!ctx.signal.aborted) throw error;
        }
      }
      messages.push(
        createUserMessage(
          typeof content === 'string'
            ? content
            : content.map(toolResultPartToTranscriptBlock),
          {
            isMeta: true,
            ...(message.invokedSkill
              ? { invokedSkill: message.invokedSkill }
              : {}),
          },
        ),
      );
    }
    return messages;
  }

  private async acquireSlot(
    batch: ToolBatch,
    safe: boolean,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (signal.aborted) return false;
    if (
      safe &&
      !batch.unsafeActive &&
      batch.running < this.maxConcurrency(batch)
    ) {
      batch.running++;
      return true;
    }
    await new Promise<void>((resolve) => {
      const waiter: Waiter = { safe, signal, resolve };
      batch.queue.push(waiter);
      signal.addEventListener(
        'abort',
        () => {
          const index = batch.queue.indexOf(waiter);
          if (index >= 0) batch.queue.splice(index, 1);
          resolve();
        },
        { once: true },
      );
      this.drainQueue(batch);
    });
    return !signal.aborted;
  }

  private releaseSlot(batch: ToolBatch): void {
    batch.running = Math.max(0, batch.running - 1);
    if (batch.running === 0) batch.unsafeActive = false;
    this.drainQueue(batch);
  }

  private drainQueue(batch: ToolBatch): void {
    while (batch.queue.length > 0) {
      const next = batch.queue[0];
      if (next.signal.aborted) {
        batch.queue.shift();
        next.resolve();
        continue;
      }
      if (next.safe && !batch.unsafeActive) {
        batch.queue.shift();
        batch.running++;
        next.resolve();
        continue;
      }
      if (!next.safe && batch.running === 0) {
        batch.queue.shift();
        batch.unsafeActive = true;
        batch.running++;
        next.resolve();
        continue;
      }
      return;
    }
  }

  private maxConcurrency(batch: ToolBatch): number {
    return batch.maxConcurrency ?? Infinity;
  }

  private settled(
    batch: ToolBatch,
    request: ToolCallRequestInfo,
    block: ModelToolUseBlock,
    ctx: ToolExecuteContext,
    settlement: ToolExecutionResult['settlement'],
    message?: string | { permissionDenied: string },
    terminalReason?: string,
    permissionDenial?: ToolPermissionDenial,
  ): ToolCallResult {
    const refused = ctx.signal.reason === REFUSAL_REASON;
    const userRejected = permissionDenial?.tool_denial_kind === 'user-rejected';
    const rawDenial =
      typeof message === 'object' ? message.permissionDenied : undefined;
    const reason = typeof message === 'string' ? message : rawDenial;
    const content = refused
      ? REFUSAL_UNKNOWN_TOOL_MODEL_CONTENT
      : userRejected
        ? formatUserRejection(permissionDenial.decision_reason)
        : (rawDenial ?? `Error: ${reason ?? 'Operation cancelled'}`);
    const resultBlock: ToolResultBlock = {
      type: 'tool_result',
      tool_use_id: block.id,
      content,
      is_error: true,
      ...(permissionDenial?.tool_denial_kind
        ? { toolDenialKind: permissionDenial.tool_denial_kind }
        : {}),
      ...(userRejected && permissionDenial?.decision_reason
        ? { userFeedback: permissionDenial.decision_reason }
        : {}),
      ...(refused
        ? { toolUseResult: REFUSAL_UNKNOWN_TOOL_DISPLAY }
        : { toolUseResult: attachIsHardFailure(undefined, false) }),
    };
    batch.state.addActiveCall({
      status: CoreToolCallStatus.Error,
      request,
      response: {
        callId: request.callId,
        error: new Error(reason ?? 'Operation cancelled'),
        responseParts: [],
        resultDisplay: content,
        errorType:
          rawDenial === undefined
            ? ToolErrorType.TOOL_NOT_REGISTERED
            : ToolErrorType.PERMISSION_DENIED,
        contentLength: content.length,
      },
      durationMs: 0,
      toolCallScopeId: batch.toolCallScopeId,
    });
    batch.state.finalizeCall(request.callId);
    this.flushLifecycle(request.callId, 'history_appended', resultBlock);
    return {
      block: resultBlock,
      supplementaryMessages: [],
      historyMessage: createToolResultMessage(
        [resultBlock],
        ctx.assistantMessageUuid ?? randomUUID(),
        { promptId: ctx.promptId },
      ),
      control: {
        settlement: settlement ?? 'unknown',
        terminalReason,
        permissionDenial,
      },
    };
  }

  private denialFromOutcome(
    toolName: string,
    request: ToolCallRequestInfo,
    outcome: {
      error: Error;
      toolDenialKind?: string;
      decisionReasonType?: string;
      decisionReason?: string;
    },
  ): ToolPermissionDenial {
    return {
      tool_name: toolName,
      tool_use_id: request.callId,
      tool_input: request.args ?? {},
      message: outcome.error.message,
      ...(outcome.toolDenialKind &&
      outcome.toolDenialKind !== 'interrupted' &&
      outcome.toolDenialKind !== 'cancelled'
        ? {
            tool_denial_kind:
              outcome.toolDenialKind as ToolPermissionDenial['tool_denial_kind'],
          }
        : {}),
      ...(outcome.decisionReasonType
        ? {
            decision_reason_type:
              outcome.decisionReasonType as ToolPermissionDenial['decision_reason_type'],
          }
        : {}),
      ...(outcome.decisionReason
        ? { decision_reason: outcome.decisionReason }
        : {}),
    };
  }

  private notifyCompleted(batch: ToolBatch, call: CompletedToolCall): void {
    try {
      batch.onCompletedToolCall?.(call);
    } catch (error) {
      runLogger.warn(
        '[ToolExecutor] onCompletedToolCall observer failed:',
        error,
      );
    }
  }

  private publishTerminal(
    batch: ToolBatch,
    callId: string,
    status: CompletedToolCall['status'],
    response: ToolCallResponseInfo,
  ): void {
    try {
      switch (status) {
        case CoreToolCallStatus.Success:
          batch.state.updateStatus(
            callId,
            CoreToolCallStatus.Success,
            response,
          );
          break;
        case CoreToolCallStatus.Error:
          batch.state.updateStatus(callId, CoreToolCallStatus.Error, response);
          break;
        case CoreToolCallStatus.Cancelled:
          batch.state.updateStatus(
            callId,
            CoreToolCallStatus.Cancelled,
            response,
          );
          break;
        default:
          break;
      }
      batch.state.finalizeCall(callId);
    } catch (error) {
      runLogger.warn('[ToolExecutor] terminal status publish failed', error);
    }
  }
}

async function settleWithin<T>(
  promise: Promise<T>,
  deadline: number,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(
      resolve,
      Math.max(0, deadline - Date.now()),
    ) as unknown as ReturnType<typeof setTimeout>;
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isConcurrencySafe(
  tool: AnyDeclarativeTool,
  args: ToolCallRequestInfo['args'],
): boolean {
  try {
    const parsed = structuredClone(args);
    if (SchemaValidator.validate(tool.schema.parametersJsonSchema, parsed)) {
      return false;
    }
    return Boolean(tool.isConcurrencySafe(parsed as never));
  } catch {
    return false;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createFailureResult(message: string, type: ToolErrorType): ToolResult {
  return {
    llmContent: message,
    returnDisplay: message,
    error: { type, message },
  };
}
