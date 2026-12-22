/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  AgentEventEmitter,
  Config,
  ToolCallConfirmationDetails,
  ToolCallRequestInfo,
  ToolConfirmationPayload,
  ToolResultDisplay,
} from '@qwen-code/qwen-code-core';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { restorableAskUserQuestionCallIds } from '@qwen-code/qwen-code-core/core/ask-user-question-restore.js';
import { goalToolResultProvenance } from '@qwen-code/qwen-code-core/goals/goal-tool-result-provenance.js';
import {
  MANAGED_RUNTIME_OUTCOME_UNKNOWN,
  ManagedRuntimeOutcomeUnknownError,
} from '@qwen-code/qwen-code-core/services/execution-environment.js';
import { createToolLifecycle } from '@qwen-code/qwen-code-core/telemetry/tool-lifecycle.js';
import {
  canonicalToolName,
  ToolNames,
} from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { enforceFunctionResponseBudget } from '@qwen-code/qwen-code-core/tools/tool-response-finalizer.js';
import {
  isShellProgressData,
  ToolConfirmationOutcome,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  DAEMON_PERMISSION_CANCEL_REASON_META_KEY,
  DESKTOP_PROJECT_RESULT_META_KEY,
  CREATE_PROJECT_TOOL_NAME,
  USER_CANCEL_ABORT_REASON,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { readPermissionRejectionReason } from '@qwen-code/acp-bridge/permission';
import {
  createSchedulerExecutor,
  type AgentLoopDuplicateState,
  type AgentLoopHost,
  type AgentLoopRound,
  type AgentLoopStopReason,
  type AgentLoopToolResult,
} from '@qwen-code/qwen-code-core/core/agent-loop.js';
import {
  createCancelledResponse,
  type ToolCall,
  type WaitingToolCall,
} from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import {
  cancelledAfterCompletionMessage,
  cancelledBeforeCompletionMessage,
} from '@qwen-code/qwen-code-core/core/tool-interruption.js';
import type { ToolExecutionStatus } from '@qwen-code/qwen-code-core/core/turn.js';
import {
  RequestError,
  type AgentSideConnection,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionUpdate,
} from '@agentclientprotocol/sdk';
import type { Part } from '@google/genai';
import {
  startSharedLoopRound,
  type SharedLoopRound,
} from '../../ui/hooks/shared-loop-round.js';
import type { ToolCallEmitter } from './emitters/tool-call-emitter.js';
import type { MessageEmitter } from './emitters/MessageEmitter.js';
import {
  unattendedPermissionNotice,
  appendRejectionReason,
  buildPermissionCancellation,
  buildPermissionRequestContent,
  interactionMetaFields,
  permissionFailureHint,
  resolvePermissionOutcome,
  toPermissionOptions,
  type PermissionPersistencePolicy,
} from './permissionUtils.js';
import {
  createElicitationWithAbort,
  hasStructuredQuestionsCapability,
  type ElicitationRequester,
  shouldUseFormElicitationForAskUser,
  tryAskUserQuestionViaElicitation,
} from './ask-user-elicitation.js';
import { SubAgentTracker } from './SubAgentTracker.js';
import type { SessionContext } from './types.js';

const debugLogger = createDebugLogger('ACP_TOOL_BATCH');
const STALE_PLAN_APPROVAL_MESSAGE =
  'Plan approval is stale because its Session Workflow revision changed. No action was taken.';
export const deferredToolUpdateContext = new AsyncLocalStorage<true>();

/**
 * A Managed session whose Runtime tool call ended without a known outcome:
 * the turn fails, and so does every later one.
 */
export function managedOutcomeUnknownError(error: Error): RequestError {
  // The cause, such as the socket failure, is what tells an operator why.
  const cause = error.cause instanceof Error ? error.cause.message : undefined;
  return new RequestError(
    -32603,
    cause ? `${error.message} (${cause})` : error.message,
    { errorKind: MANAGED_RUNTIME_OUTCOME_UNKNOWN },
  );
}

/** A Session Workflow plan an `exit_plan_mode` approval carries. */
export interface TodoPlanApproval {
  revision: { planId: string; sourceCallId: string };
  generation: number;
}

/** What a tool batch needs of the ACP session. */
export interface AcpToolBatchHost {
  readonly ctx: SessionContext;
  readonly client: AgentSideConnection;
  readonly toolCallEmitter: ToolCallEmitter;
  readonly messageEmitter: MessageEmitter;
  /**
   * The session's trusted live tool instances — `capture_screen_context` and
   * the five live-task tools (`list_threads`, `read_thread`, `wait_threads`,
   * `send_message_to_thread`, `create_thread`) — trusted by instance identity,
   * so a same-named tool inherits none of it. `speak_to_user` is not in the
   * set: it stays on the permission flow so a user's deny / ask rule applies.
   */
  isTrustedLiveTool?(tool: unknown): boolean;
  /**
   * The session's read-only response to a request that reached approval:
   * the call is refused with this message; no `session/request_permission`
   * leaves the session. Omit for ordinary sessions.
   */
  readonly readOnlyRefusalMessage?: string;
  sendUpdate(update: SessionUpdate): Promise<void>;
  /** `session/request_permission`, one at a time. */
  requestPermission(
    params: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse>;
  /** `elicitation/create`, serialized with permissions when supported. */
  requestElicitation?: ElicitationRequester;
  readonly permissionPersistencePolicy?: PermissionPersistencePolicy;
  sendModeUpdate(): Promise<void>;
  /** A tool entered plan mode. */
  onPlanModeEntered(): void;
  /** The plan an `exit_plan_mode` approval would carry now. */
  todoPlanApproval(): TodoPlanApproval | undefined;
  isTodoPlanApprovalStale(approval: TodoPlanApproval): boolean;
  /** A `todo_write` call settled. */
  onTodoWriteSettled(
    status: 'success' | 'error' | 'cancelled',
    resultDisplay: unknown,
  ): void;
  /** A `send_message` call to an agent started; returns its settle. */
  continueRelatedAgent(
    args: Record<string, unknown>,
  ): ((succeeded: boolean) => void) | undefined;
  /** The session's own refusal of a call, e.g. a Goal tool it cannot own. */
  refuseToolCall(request: ToolCallRequestInfo): string | undefined;
}

export interface AcpToolBatchResult {
  parts: Part[];
  stop?: AgentLoopStopReason;
  /** The hook reason to show, including when a tool also ended the turn. */
  hookStopReason?: string;
  /** A permission request was cancelled: the turn stops after the batch. */
  stopAfterPermissionCancel: boolean;
  /** Every result of the batch, in request order. */
  results: AgentLoopToolResult[];
}

interface CallState {
  name: string;
  lifecycle?: ReturnType<typeof createToolLifecycle>;
  execution?: { status: ToolExecutionStatus; durationMs: number };
  runtimeSettled?: boolean;
  approvalModeAtStart?: ApprovalMode;
  settleRelatedAgent?: (succeeded: boolean) => void;
  invocation?: unknown;
  cleanupTracker?: () => void;
  readySent?: boolean;
  settled?: boolean;
  todoPlanApproval?: TodoPlanApproval;
  /** The approval changed the approval mode; the client hears before the start. */
  modeUpdateBeforeStart?: boolean;
  /** Why the session cancelled the call, shown on its card. */
  cancelMessage?: string;
  nestedPermissionCancellation?: { reason?: string; notice?: string };
}

const retryCountsBySession = new WeakMap<
  SessionContext,
  { sessionId: string; counts: Map<string, number> }
>();

/** ACP keeps the same context object when /clear starts a new conversation. */
function sessionRetryCounts(ctx: SessionContext): Map<string, number> {
  const sessionId = ctx.config.getSessionId();
  const current = retryCountsBySession.get(ctx);
  if (current?.sessionId === sessionId) {
    return current.counts;
  }
  const counts = new Map<string, number>();
  retryCountsBySession.set(ctx, { sessionId, counts });
  return counts;
}

/** A rewind keeps the session id but discards the timeline the counts saw. */
export function resetAcpToolRetryCounts(ctx: SessionContext): void {
  retryCountsBySession.delete(ctx);
}

/**
 * Runs one tool batch of an ACP prompt turn on the shared loop's batch, in
 * the `runAgentLoop` call of the round that requested it: one
 * `CoreToolScheduler` for the whole batch, whose state changes become ACP
 * `tool_call` updates and whose approvals become `session/request_permission`
 * requests.
 */
export async function runAcpToolBatch(
  host: AcpToolBatchHost,
  options: {
    requests: ToolCallRequestInfo[];
    /** The loop call of the round that requested `requests`. */
    loop: Pick<SharedLoopRound, 'runBatch'>;
    signal: AbortSignal;
    /** Session owns lifecycle interruption versus explicit user cancellation. */
    preserveInterruptedQuestion?: (sessionClosed: boolean) => boolean;
    duplicates: AgentLoopDuplicateState;
    onFullTurnModel?: (model: string) => boolean;
    onShellMovable?: (
      callId: string,
      promote: AbortController | undefined,
    ) => void;
    onCallSettled?: (
      callId: string,
      status: AgentLoopToolResult['status'],
    ) => void;
  },
): Promise<AcpToolBatchResult> {
  const { config } = host.ctx;
  const batchCallIds = new Set(options.requests.map(({ callId }) => callId));
  const { signal } = options;
  let questionDeclined = false;
  let questionSessionClosed = false;
  const preservedQuestionCallIds = (results: AgentLoopToolResult[]) =>
    !questionDeclined &&
    options.preserveInterruptedQuestion?.(questionSessionClosed) === true &&
    results.some((result) => result.status === 'cancelled')
      ? restorableAskUserQuestionCallIds({
          role: 'model',
          parts: options.requests.map(({ callId, name, args }) => ({
            functionCall: { id: callId, name, args },
          })),
        })
      : undefined;
  const managed = config.getSessionExecutionEngine?.() === 'managed';
  // Tools run under their own signal, so a cancelled permission request can
  // stop the rest of the batch without cancelling the turn.
  const tools = new AbortController();
  const abortTools = () => tools.abort(signal.reason);
  if (signal.aborted) abortTools();
  else signal.addEventListener('abort', abortTools, { once: true });

  let stopAfterPermissionCancel = false;
  let closed = false;
  let drainCompletedUpdates = false;
  let unattendedStop: string | undefined;
  const stopBatch = (notice?: string) => {
    if (closed) return;
    if (!tools.signal.aborted) unattendedStop = notice;
    stopAfterPermissionCancel = true;
    tools.abort(USER_CANCEL_ABORT_REASON);
  };

  // A completed card can drain after cancellation without delaying the turn.
  let emissions = Promise.resolve();
  const emit = (
    task: () => Promise<unknown> | unknown,
    what: string,
    deliverAfterClose = false,
  ) => {
    emissions = emissions.then(async () => {
      if (closed && !(drainCompletedUpdates && deliverAfterClose)) return;
      try {
        await (closed ? deferredToolUpdateContext.run(true, task) : task());
      } catch (error) {
        debugLogger.debug(`Failed to emit ${what}`, error);
      }
    });
  };

  const states = new Map<string, CallState>();
  const stateOf = (request: ToolCallRequestInfo): CallState => {
    let state = states.get(request.callId);
    if (!state) {
      state = {
        name: request.name,
        ...(canonicalToolName(request.name) === ToolNames.TODO_WRITE
          ? {}
          : {
              lifecycle: createToolLifecycle(
                config,
                request.callId,
                request.name,
              ),
            }),
      };
      states.set(request.callId, state);
    }
    state.name = request.name;
    return state;
  };
  const latest = new Map<string, ToolCall>();
  const runningRuntimeCalls = new Set<string>();
  let runtimeSettlement: Promise<void> | undefined;
  let resolveRuntimeSettlement: (() => void) | undefined;
  let runtimeBatchError: ManagedRuntimeOutcomeUnknownError | undefined;
  const answered = new WeakSet<ToolCallConfirmationDetails>();
  // The scheduler runs the batch from the last answer's `onConfirm`, so an
  // approval runs beside the updates, not in their queue.
  const approvals = new Set<Promise<void>>();

  const trackAgent = (call: ToolCall, state: CallState) => {
    if (
      canonicalToolName(call.request.name) !== ToolNames.AGENT ||
      !('invocation' in call) ||
      !call.invocation ||
      state.invocation === call.invocation
    ) {
      return;
    }
    state.cleanupTracker?.();
    state.invocation = call.invocation;
    const eventEmitter = (
      call.invocation as { eventEmitter?: AgentEventEmitter }
    ).eventEmitter;
    if (!eventEmitter) return;
    const tracker = new SubAgentTracker(
      host.ctx,
      host.client,
      call.request.callId,
      (call.request.args['subagent_type'] as string) ?? '',
      (reason, notice) => {
        state.nestedPermissionCancellation = { reason, notice };
        stopBatch(notice);
      },
      (params, requestSignal) => host.requestPermission(params, requestSignal),
      host.permissionPersistencePolicy,
      undefined,
      host.requestElicitation,
    );
    const cleanups = tracker.setup(eventEmitter, tools.signal);
    state.cleanupTracker = () => cleanups.forEach((cleanup) => cleanup());
  };

  const cancel = (
    state: CallState,
    details: ToolCallConfirmationDetails,
    cancelMessage: string,
    cancelReason: ToolConfirmationPayload['cancelReason'],
  ) => {
    state.cancelMessage = cancelMessage;
    return details.onConfirm(ToolConfirmationOutcome.Cancel, {
      cancelMessage,
      ...(cancelReason && { cancelReason }),
    });
  };

  const approve = async (call: WaitingToolCall, state: CallState) => {
    const details = call.confirmationDetails;
    const { request, tool, invocation } = call;
    const current = latest.get(request.callId);
    if (
      tools.signal.aborted ||
      current?.status !== 'awaiting_approval' ||
      current.confirmationDetails !== details
    ) {
      return;
    }
    const isExitPlanMode = request.name === ToolNames.EXIT_PLAN_MODE;
    const todoPlanApproval = isExitPlanMode
      ? host.todoPlanApproval()
      : undefined;
    const structuredQuestions = hasStructuredQuestionsCapability(
      host.ctx.clientCapabilities,
    );
    const permissionOptions = toPermissionOptions(
      details,
      false,
      host.permissionPersistencePolicy,
      structuredQuestions,
    );
    const offeredOptions = permissionOptions.map((option) => ({ ...option }));
    const params: RequestPermissionRequest = {
      sessionId: host.ctx.sessionId,
      options: permissionOptions,
      toolCall: {
        toolCallId: request.callId,
        status: 'pending',
        title: invocation.getDescription(),
        content: buildPermissionRequestContent(details, structuredQuestions),
        locations: invocation.toolLocations(),
        kind: host.toolCallEmitter.mapToolKind(tool.kind, request.name),
        rawInput: request.args,
        _meta: {
          toolName: request.name,
          ...(host.toolCallEmitter.isMachineTitleTool(
            request.name,
            request.args,
          )
            ? { titleIsMachine: true }
            : {}),
          ...interactionMetaFields(details),
          ...(todoPlanApproval
            ? { qwenTodoApproval: todoPlanApproval.revision }
            : {}),
        },
      },
    };

    let outcome: ToolConfirmationOutcome;
    let resolvedAnswers: Record<string, string> | undefined;
    let expectedPlanExecutionMode: string | undefined;
    let rejectionReason: string | undefined;
    let responseMeta: Record<string, unknown> | null | undefined;
    try {
      const elicitationResult =
        details.type === 'ask_user_question' &&
        shouldUseFormElicitationForAskUser(host.ctx.clientCapabilities)
          ? await tryAskUserQuestionViaElicitation({
              sessionId: host.ctx.sessionId,
              toolCallId: request.callId,
              details,
              signal: tools.signal,
              requestElicitation:
                host.requestElicitation ??
                ((req, sig) =>
                  createElicitationWithAbort(host.client, req, sig)),
              logWarn: (message, error) => debugLogger.warn(message, error),
            })
          : undefined;

      if (elicitationResult) {
        outcome = elicitationResult.outcome;
        resolvedAnswers = elicitationResult.answers;
        responseMeta = elicitationResult._meta;
      } else {
        const output = (await host.requestPermission(
          params,
          tools.signal,
        )) as RequestPermissionResponse & {
          answers?: Record<string, string>;
          expectedPlanExecutionMode?: string;
        };
        ({ outcome, answers: resolvedAnswers } = resolvePermissionOutcome(
          output,
          offeredOptions,
          details,
        ));
        expectedPlanExecutionMode = output.expectedPlanExecutionMode;
        responseMeta = output._meta;
        rejectionReason = readPermissionRejectionReason(output, outcome);
      }
    } catch (error) {
      // An aborted batch cancels the call itself.
      if (tools.signal.aborted) return;
      debugLogger.error(
        `Permission request failed for tool ${request.name}:`,
        error,
      );
      // Stopped first, so the calls already approved do not run either.
      stopBatch();
      await cancel(
        state,
        details,
        isExitPlanMode
          ? 'The host could not present plan-exit approval. Plan mode remains active; use the host mode selector or /plan exit to leave plan mode.'
          : `Permission request failed for "${request.name}": ${
              error instanceof Error ? error.message : String(error)
            }${permissionFailureHint(error)}`,
        'error',
      );
      return;
    }
    if (tools.signal.aborted) return;
    if (todoPlanApproval && host.isTodoPlanApprovalStale(todoPlanApproval)) {
      stopBatch();
      await cancel(state, details, STALE_PLAN_APPROVAL_MESSAGE, 'aborted');
      return;
    }
    if (outcome === ToolConfirmationOutcome.Cancel) {
      // Retain the user's decision before later awaits can race application exit.
      const cancelReason =
        responseMeta?.[DAEMON_PERMISSION_CANCEL_REASON_META_KEY];
      if (
        details.type === 'ask_user_question' &&
        cancelReason === 'session_closed'
      ) {
        questionSessionClosed = true;
      }
      if (
        details.type === 'ask_user_question' &&
        cancelReason !== 'timeout' &&
        cancelReason !== 'session_closed'
      ) {
        questionDeclined = true;
      }
      const unattended = unattendedPermissionNotice(cancelReason);
      if (
        request.source === 'code_mode' &&
        request.parentCallId &&
        rejectionReason &&
        !unattended
      ) {
        const parent = states.get(request.parentCallId);
        if (parent && canonicalToolName(parent.name) === ToolNames.EXEC) {
          parent.nestedPermissionCancellation = { reason: rejectionReason };
        }
      }
      stopBatch(unattended);
      const { error } = buildPermissionCancellation(
        request.name,
        false,
        unattended ?? rejectionReason,
        { isRejectionReason: !unattended },
      );
      await cancel(
        state,
        details,
        error.message,
        cancelReason === 'timeout'
          ? 'expired'
          : cancelReason === 'session_closed'
            ? 'aborted'
            : undefined,
      );
      return;
    }
    state.todoPlanApproval = todoPlanApproval;
    const payload: ToolConfirmationPayload = {
      answers: resolvedAnswers,
      ...(request.name === CREATE_PROJECT_TOOL_NAME
        ? { hostResult: responseMeta?.[DESKTOP_PROJECT_RESULT_META_KEY] }
        : {}),
      ...(expectedPlanExecutionMode !== undefined
        ? { expectedPlanExecutionMode }
        : {}),
    };
    if (outcome === ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault) {
      outcome = ToolConfirmationOutcome.ProceedOnce;
      config.setApprovalMode(ApprovalMode.DEFAULT);
      await host.sendModeUpdate();
      if (tools.signal.aborted) return;
    }
    state.modeUpdateBeforeStart =
      details.type === 'edit' &&
      outcome === ToolConfirmationOutcome.ProceedAlways;
    await details.onConfirm(outcome, payload);
  };

  const started = (callId: string, startedAt: number) => {
    const call = latest.get(callId);
    if (!call) return;
    if (managed) runningRuntimeCalls.add(callId);
    const state = stateOf(call.request);
    state.approvalModeAtStart = config.getApprovalMode();
    if (canonicalToolName(call.request.name) === ToolNames.SEND_MESSAGE) {
      state.settleRelatedAgent = host.continueRelatedAgent(call.request.args);
    }
    if (state.modeUpdateBeforeStart) {
      state.modeUpdateBeforeStart = false;
      emit(() => host.sendModeUpdate(), 'mode update');
    }
    emit(
      () =>
        host.toolCallEmitter.emitStart({
          callId,
          toolName: call.request.name,
          args: call.request.args,
          status: 'in_progress',
          startedAt: call.startTime ?? startedAt,
        }),
      'tool start update',
    );
    const lifecycle = state.lifecycle?.start(startedAt, call.request.name);
    if (lifecycle) {
      emit(() => host.toolCallEmitter.emitLifecycle(lifecycle), 'lifecycle');
    }
  };

  const getPendingToolSettlement = () => {
    if (runningRuntimeCalls.size === 0) {
      return runtimeBatchError && Promise.reject(runtimeBatchError);
    }
    runtimeSettlement ??= new Promise<void>((resolve) => {
      resolveRuntimeSettlement = resolve;
    });
    return runtimeSettlement.then(() => {
      if (runtimeBatchError) throw runtimeBatchError;
    });
  };

  const markRuntimeCallSettled = (callId: string) => {
    runningRuntimeCalls.delete(callId);
    if (runningRuntimeCalls.size !== 0) return;
    resolveRuntimeSettlement?.();
    runtimeSettlement = undefined;
    resolveRuntimeSettlement = undefined;
  };

  const responseForSettlement = (
    request: ToolCallRequestInfo,
    status: AgentLoopToolResult['status'],
    response: ToolCallResponseLike,
  ): ToolCallResponseLike => {
    const nested = states.get(request.callId)?.nestedPermissionCancellation;
    const causeNotice = nested?.notice ?? unattendedStop;
    if (status !== 'cancelled' || (!nested && !causeNotice)) return response;

    const completedNotice = cancelledAfterCompletionMessage(tools.signal);
    const interruptedNotice = cancelledBeforeCompletionMessage(tools.signal);
    let updated = false;
    const responseParts = response.responseParts.map((part) => {
      const functionResponse = part.functionResponse;
      const error = functionResponse?.response?.['error'];
      if (
        functionResponse?.id !== request.callId ||
        typeof error !== 'string'
      ) {
        return part;
      }
      // Preserve the scheduler envelope and any failure hook context.
      const lineEnd = error.indexOf('\n');
      const firstLine = lineEnd < 0 ? error : error.slice(0, lineEnd);
      let notice = error;
      if (nested && firstLine.endsWith(completedNotice)) {
        notice = error.replace(
          completedNotice,
          causeNotice ?? interruptedNotice,
        );
      } else if (
        causeNotice &&
        firstLine ===
          '[Operation Cancelled] Reason: Tool call cancelled by user.'
      ) {
        notice = error.replace('Tool call cancelled by user.', causeNotice);
      } else if (causeNotice && firstLine.endsWith(interruptedNotice)) {
        notice = error.replace(interruptedNotice, causeNotice);
      }
      notice = appendRejectionReason(notice, nested?.reason);
      if (notice === error) return part;
      updated = true;
      return {
        ...part,
        functionResponse: {
          ...functionResponse,
          response: { ...functionResponse.response, error: notice },
        },
      };
    });
    return updated
      ? { ...response, error: undefined, responseParts }
      : response;
  };

  const settle = ({
    request,
    response,
    status,
    startTime,
  }: Pick<ToolCall, 'request' | 'startTime'> & {
    response: ToolCallResponseLike;
    status: AgentLoopToolResult['status'];
  }) => {
    const state = stateOf(request);
    if (state.settled) return;
    state.settled = true;
    if (batchCallIds.has(request.callId)) {
      options.onCallSettled?.(request.callId, status);
    }
    state.settleRelatedAgent?.(status === 'success');
    state.cleanupTracker?.();
    const isTodoWrite =
      canonicalToolName(request.name) === ToolNames.TODO_WRITE;
    if (isTodoWrite) {
      host.onTodoWriteSettled(status, response.resultDisplay);
    }
    const planModeChanged =
      status === 'success' &&
      (request.name === ToolNames.ENTER_PLAN_MODE ||
        request.name === ToolNames.EXIT_PLAN_MODE) &&
      state.approvalModeAtStart !== undefined &&
      config.getApprovalMode() !== state.approvalModeAtStart;
    if (planModeChanged) {
      if (config.getApprovalMode() === ApprovalMode.PLAN) {
        host.onPlanModeEntered();
      }
      emit(() => host.sendModeUpdate(), 'mode update');
    }
    if (response.visionBridgeNotice) {
      const notice = response.visionBridgeNotice;
      emit(
        () => host.messageEmitter.emitNotice(notice),
        'vision bridge notice',
      );
    }
    const lifecycle = state.lifecycle?.finish(
      status,
      state.execution?.status ?? 'not_started',
      state.execution?.durationMs,
    );
    if (lifecycle) {
      emit(
        () => host.toolCallEmitter.emitLifecycle(lifecycle),
        'lifecycle',
        true,
      );
    }
    const executed = response.executionStatus !== 'not_started';
    if (!executed && !isTodoWrite) {
      emit(
        () =>
          host.toolCallEmitter.emitError(
            request.callId,
            request.name,
            response.error ??
              new Error(
                state.cancelMessage ??
                  responseErrorText(response.responseParts),
              ),
          ),
        'tool error update',
        true,
      );
      return;
    }
    const durationMs =
      startTime === undefined ? undefined : Date.now() - startTime;
    emit(
      () =>
        host.toolCallEmitter.emitResult({
          callId: request.callId,
          toolName: request.name,
          args: request.args,
          startedAt: startTime,
          durationMs,
          message: response.responseParts,
          resultDisplay: response.resultDisplay,
          error: response.error,
          success: status === 'success',
          artifacts: response.artifacts,
          persistedOutputFiles: response.persistedOutputFiles,
        }),
      'tool result update',
      // A todo result can publish a new plan revision, so it stays turn-scoped.
      !isTodoWrite,
    );
  };

  const onToolCallsUpdate = (calls: ToolCall[]) => {
    if (closed && !drainCompletedUpdates) return;
    for (const call of calls) {
      latest.set(call.request.callId, call);
      const state = stateOf(call.request);
      switch (call.status) {
        case 'validating':
        case 'scheduled':
          trackAgent(call, state);
          break;
        case 'executing':
          trackAgent(call, state);
          if (
            batchCallIds.has(call.request.callId) &&
            !state.settled &&
            canonicalToolName(call.request.name) === ToolNames.SHELL
          ) {
            options.onShellMovable?.(
              call.request.callId,
              call.promoteAbortController,
            );
          }
          break;
        case 'awaiting_approval':
          trackAgent(call, state);
          if (!answered.has(call.confirmationDetails)) {
            answered.add(call.confirmationDetails);
            const approval = emissions
              .then(() => approve(call, state))
              .catch((error) => {
                if (closed) return;
                debugLogger.error(
                  `Approval of ${call.request.name} failed:`,
                  error,
                );
                // A call left awaiting would hold the batch open.
                stopBatch();
              });
            approvals.add(approval);
          }
          break;
        case 'success':
        case 'error':
          settle(call);
          break;
        case 'cancelled':
          settle({
            ...call,
            response: responseForSettlement(
              call.request,
              call.status,
              call.response,
            ),
          });
          break;
        default:
          break;
      }
    }
  };

  const outputUpdateHandler = (callId: string, chunk: ToolResultDisplay) => {
    const state = states.get(callId);
    if (!state || state.settled) return;
    if (
      canonicalToolName(state.name) === ToolNames.AGENT &&
      !state.readySent &&
      typeof chunk === 'object' &&
      chunk !== null &&
      'subagentSessionReady' in chunk &&
      chunk.subagentSessionReady === true
    ) {
      state.readySent = true;
      void host
        .sendUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: callId,
          _meta: { toolName: state.name, subagentSessionReady: true },
        })
        .catch((error) =>
          debugLogger.debug(`Subagent readiness update failed: ${error}`),
        );
    }
    if (!isShellProgressData(chunk)) return;
    void host
      .sendUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: callId,
        status: 'in_progress',
        _meta: { toolName: state.name, shellProgress: chunk },
      })
      .catch((error) =>
        debugLogger.debug(`Shell heartbeat update failed: ${error}`),
      );
  };

  const results = new Map<ToolCallRequestInfo, AgentLoopToolResult>();
  try {
    const batch = await options.loop.runBatch({
      ...options.duplicates,
      toolSignal: tools.signal,
      ...(managed && { getPendingToolSettlement }),
      executor: createSchedulerExecutor(config, {
        validationRetryCounts: sessionRetryCounts(host.ctx),
        // Hook context is taken only after the results are sent to the
        // client, so a turn cancelled meanwhile keeps them without it.
        // Managed cancellation stops waiting for the batch at a deadline, so
        // a Managed batch finishes without waiting for the client.
        ...(!managed && { beforeHookContexts: () => emissions }),
        onManagedRuntimeOutcomeUnknown: (error, callId) => {
          runtimeBatchError ??= error;
          closed = true;
          tools.abort(error);
          markRuntimeCallSettled(callId);
        },
        onToolCallsUpdate,
        outputUpdateHandler,
        onToolExecutionStarted: started,
        onToolExecutionSettled: (callId, status, durationMs) => {
          const state = states.get(callId);
          if (state) state.execution = { status, durationMs };
        },
        ...(managed && {
          getPendingToolSettlement,
          onManagedToolExecutionSettled: (callId) => {
            const state = states.get(callId);
            if (state) state.runtimeSettled = true;
            markRuntimeCallSettled(callId);
          },
        }),
        onToolResultFullTurnModel: options.onFullTurnModel,
        refuseToolCall: (request) => host.refuseToolCall(request),
        // The invocation guard can wait after the launch check, so a plan
        // approval is checked again once it allows the call.
        cancelToolCall: (request) => {
          const approval = states.get(request.callId)?.todoPlanApproval;
          if (!approval || !host.isTodoPlanApprovalStale(approval)) {
            return undefined;
          }
          stopBatch();
          return STALE_PLAN_APPROVAL_MESSAGE;
        },
        ...(host.isTrustedLiveTool && {
          isTrustedTool: (tool) => host.isTrustedLiveTool!(tool),
        }),
        ...(host.readOnlyRefusalMessage !== undefined && {
          readOnlyRefusalMessage: host.readOnlyRefusalMessage,
        }),
        confirmationSource: 'user',
        shouldEmitPermissionPromptTerminalSequence: () => !closed,
      }),
      beforeToolLaunch: (request) => {
        const approval = states.get(request.callId)?.todoPlanApproval;
        if (approval && host.isTodoPlanApprovalStale(approval)) {
          stopBatch();
          return false;
        }
        return true;
      },
      onToolResult: (result) => {
        // The loop finalizes and records this result after the host callback.
        result.response = responseForSettlement(
          result.executionRequest,
          result.status,
          result.response,
        );
        results.set(result.request, result);
        if (result.origin === 'replayed' || result.origin === 'duplicate') {
          options.onCallSettled?.(result.request.callId, result.status);
          emitDuplicate(host, result, (task, what) => emit(task, what, true));
        }
      },
    });
    // A batch that settles after an abort still returns its recorded
    // responses. At the deadline the kernel returns without them, and an
    // approval promise may still be running the tool.
    if (batch.stop === 'cancelled' && batch.responses === undefined) {
      // Keep the per-call responses already available at the deadline.
      // The scheduler's final batch hooks and budget can still be pending.
      const seen = new Set<string>();
      const completed: AgentLoopToolResult[] = [];
      for (const request of options.requests) {
        let result = results.get(request);
        if (!result && !seen.has(request.callId)) {
          const call = latest.get(request.callId);
          const state = states.get(request.callId);
          if (
            call?.status === 'success' ||
            call?.status === 'error' ||
            call?.status === 'cancelled'
          ) {
            result = {
              request,
              executionRequest: call.request,
              response: call.response,
              status: call.status,
              origin: 'executed',
            };
          } else if (call && state?.runtimeSettled && state.execution) {
            // The Runtime settled, but PostToolUse may still withhold its output.
            result = {
              request,
              executionRequest: call.request,
              response: createCancelledResponse(
                call.request,
                'The turn was cancelled before the tool output was ready. Stop and await further instructions; do not retry.',
                state.execution.status,
              ),
              status: 'cancelled',
              origin: 'executed',
            };
          }
          if (result) {
            result.response = responseForSettlement(
              result.executionRequest,
              result.status,
              result.response,
            );
          }
          if (result && result.response.executionStatus !== 'not_started') {
            const { name, args } = result.executionRequest;
            config.getLlmClient().recordCompletedToolCall(name, args);
          }
        }
        seen.add(request.callId);
        if (result) completed.push(result);
      }
      // Budget the saved results without waiting for output persistence.
      const budgeted = enforceFunctionResponseBudget(
        completed.map(({ request, response, executionRequest }) => ({
          callId: request.callId,
          toolName: executionRequest.name,
          responseParts: response.responseParts,
          persistedOutputFiles: response.persistedOutputFiles,
          artifacts: response.artifacts,
        })),
        config.getToolOutputBatchBudget(),
        false,
        false,
      );
      const preserved = preservedQuestionCallIds(completed);
      const kept = completed.map((result, index) => {
        const { request, response, status, executionRequest } = result;
        const { responseParts } = budgeted[index];
        const call = latest.get(request.callId);
        if (call && states.get(request.callId)?.runtimeSettled) {
          settle({ ...call, status, response: { ...response, responseParts } });
        }
        if (!preserved?.has(request.callId)) {
          config.getChatRecordingService()?.recordToolResult(
            responseParts,
            {
              callId: result.request.callId,
              status,
              resultDisplay: response.resultDisplay,
              persistedOutputFiles: response.persistedOutputFiles,
              artifacts: response.artifacts,
              error: response.error,
              errorType: response.errorType,
              executionStatus: response.executionStatus,
            },
            goalToolResultProvenance(executionRequest, responseParts),
          );
        }
        return { ...result, response: { ...response, responseParts } };
      });
      drainCompletedUpdates = true;
      return {
        parts: budgeted.flatMap(({ responseParts }) => responseParts),
        stop: batch.stop,
        ...(batch.hookStopReason !== undefined
          ? { hookStopReason: batch.hookStopReason }
          : {}),
        stopAfterPermissionCancel,
        results: kept,
      };
    }
    if (!signal.aborted) await Promise.all(approvals);
    await emissions;
    const preserved = preservedQuestionCallIds([...results.values()]);
    for (const response of batch.responses ?? []) {
      if (!preserved?.has(response.callId)) response.record?.();
    }
    return {
      parts: batch.parts,
      stop: batch.stop,
      ...(batch.hookStopReason !== undefined
        ? { hookStopReason: batch.hookStopReason }
        : {}),
      stopAfterPermissionCancel,
      results: options.requests.flatMap(
        (request) => results.get(request) ?? [],
      ),
    };
  } catch (error) {
    throw error instanceof ManagedRuntimeOutcomeUnknownError
      ? managedOutcomeUnknownError(error)
      : error;
  } finally {
    closed = true;
    resolveRuntimeSettlement?.();
    signal.removeEventListener('abort', abortTools);
    for (const state of states.values()) {
      if (!state.settled) state.settleRelatedAgent?.(false);
      state.cleanupTracker?.();
    }
  }
}

/** The error a response gives the model, for a call that has no `error`. */
function responseErrorText(parts: readonly Part[]): string {
  for (const { functionResponse } of parts) {
    const response = functionResponse?.response;
    const text = response?.['error'] ?? response?.['output'];
    if (typeof text === 'string') return text;
  }
  return 'The tool call did not run.';
}

type ToolCallResponseLike = AgentLoopToolResult['response'] & {
  visionBridgeNotice?: string;
};

/** A replayed or repeated call id is answered without running, as a failure. */
function emitDuplicate(
  host: AcpToolBatchHost,
  { request, response }: AgentLoopToolResult,
  emit: (task: () => Promise<unknown>, what: string) => void,
): void {
  if (request.name === ToolNames.TODO_WRITE) {
    emit(
      () =>
        host.sendUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: response.callId,
          status: 'failed',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: response.error?.message ?? String(response.resultDisplay),
              },
            },
          ],
          rawOutput: response.resultDisplay,
          _meta: { toolName: request.name, provenance: 'builtin' },
        }),
      'duplicate tool update',
    );
    return;
  }
  emit(
    () =>
      host.toolCallEmitter.emitResult({
        callId: response.callId,
        toolName: request.name,
        args: request.args,
        message: response.responseParts,
        resultDisplay: response.resultDisplay,
        error: response.error,
        success: false,
        artifacts: response.artifacts,
        persistedOutputFiles: response.persistedOutputFiles,
      }),
    'duplicate tool update',
  );
}

/**
 * Start a model round on the shared agent loop for an ACP session, configuring
 * streaming read-only tool dispatch and the cancellation settlement policy for
 * local vs managed runtimes.
 */
export function startAcpSharedLoopRound(options: {
  config: Config;
  request: AgentLoopRound;
  signal: AbortSignal;
  hasModToolHooks: boolean;
  onModelEvent: NonNullable<AgentLoopHost['onModelEvent']>;
}): SharedLoopRound {
  const isLocalEngine =
    options.config.getSessionExecutionEngine?.() !== 'managed';
  return startSharedLoopRound(options.config.getLlmClient(), options.request, {
    config: options.config,
    signal: options.signal,
    // Cancellation intent must settle before ACP decides whether an
    // interrupted question batch belongs in the durable transcript.
    deferRecording: options.config.getRestoreAskUserQuestion?.() === true,
    streamingToolDispatch: !options.hasModToolHooks && isLocalEngine,
    // The next prompt waits for this one, so a cancelled batch's
    // tools must stop first; a Managed session waits for its Runtime.
    waitForCancelledToolBatch: isLocalEngine,
    onModelEvent: options.onModelEvent,
  });
}
