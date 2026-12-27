/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type {
  AgentEventEmitter,
  AgentStartEvent,
  AgentToolCallEvent,
  AgentToolResultEvent,
  AgentToolOutputUpdateEvent,
  AgentApprovalRequestEvent,
  AgentUsageEvent,
  AgentStreamTextEvent,
  AgentTask,
  ToolCallConfirmationDetails,
  AnyDeclarativeTool,
  AnyToolInvocation,
} from '@qwen-code/qwen-code-core';

import { TOOL_LIFECYCLE_DRAIN_MS } from '@qwen-code/qwen-code-core/telemetry/tool-lifecycle.js';
import { AgentEventType } from '@qwen-code/qwen-code-core/agents/runtime/agent-events.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { DAEMON_PERMISSION_CANCEL_REASON_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';
import { readPermissionRejectionReason } from '@qwen-code/acp-bridge/permission';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';

import type { AgentIdentity, SessionContext, SubagentMeta } from './types.js';
import { ROOT_AGENT_IDENTITY, deriveSubagentIdentity } from './types.js';
import { ToolCallEmitter } from './emitters/tool-call-emitter.js';
import { MessageEmitter } from './emitters/MessageEmitter.js';
import type {
  AgentSideConnection,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import {
  buildPermissionRequestContent,
  interactionMetaFields,
  type PermissionPersistencePolicy,
  requestPermissionWithAbort,
  unattendedPermissionNotice,
  resolvePermissionOutcome,
  stripFallbackQuestionData,
  toPermissionOptions,
} from './permissionUtils.js';
import {
  createElicitationWithAbort,
  hasStructuredQuestionsCapability,
  type ElicitationRequester,
  shouldUseFormElicitationForAskUser,
  tryAskUserQuestionViaElicitation,
} from './ask-user-elicitation.js';

const debugLogger = createDebugLogger('ACP_SUBAGENT_TRACKER');

type PermissionRequester = (
  params: RequestPermissionRequest,
  signal: AbortSignal,
) => Promise<RequestPermissionResponse>;

/**
 * Tracks and emits events for sub-agent tool calls within AgentTool execution.
 *
 * Uses the unified ToolCallEmitter for consistency with normal flow
 * and history replay. Also handles permission requests for tools that
 * require user approval.
 */
export class SubAgentTracker {
  private readonly toolCallEmitter: ToolCallEmitter;
  private readonly messageEmitter: MessageEmitter;
  private readonly subagentMeta: SubagentMeta & {
    parentToolCallId: string;
    subagentType: string;
  };
  private readonly toolStates = new Map<
    string,
    {
      tool?: AnyDeclarativeTool;
      invocation?: AnyToolInvocation;
      args?: Record<string, unknown>;
    }
  >();
  private readonly approvalNotified = new Set<string>();
  private agentId?: string;

  constructor(
    private readonly ctx: SessionContext,
    private readonly client: AgentSideConnection,
    parentToolCallId: string,
    subagentType: string,
    private readonly onPermissionCancel?: (
      rejectionReason?: string,
      notice?: string,
    ) => void,
    private readonly permissionRequester: PermissionRequester = (
      params,
      signal,
    ) => requestPermissionWithAbort(this.client, params, signal),
    private readonly permissionPersistencePolicy?: PermissionPersistencePolicy,
    private readonly parentAgent: AgentIdentity = ROOT_AGENT_IDENTITY,
    private readonly elicitationRequester: ElicitationRequester = (
      params,
      signal,
    ) => createElicitationWithAbort(this.client, params, signal),
  ) {
    this.toolCallEmitter = new ToolCallEmitter(ctx);
    // Subagent text is sent per-chunk (coalesce: false). Each chunk still goes
    // through `ctx.sendUpdate` (the session ordering barrier), which keeps it
    // ordered against tool cards but resets the parent's coalescing segment, so
    // parent text interleaved with a streaming subagent degenerates to one frame
    // per chunk. Coalescing subagent text behind that barrier is left as a
    // deliberate tradeoff rather than done here.
    this.messageEmitter = new MessageEmitter(ctx, undefined, {
      coalesce: false,
    });
    this.subagentMeta = {
      parentToolCallId,
      subagentType,
      agent: deriveSubagentIdentity(subagentType, parentAgent),
    };
  }

  /** The identity every frame this tracker emits is attributed to. */
  get agentIdentity(): AgentIdentity {
    return this.subagentMeta.agent!;
  }

  /**
   * Sets up event listeners for a sub-agent's tool events.
   *
   * @param eventEmitter - The AgentEventEmitter from AgentTool
   * @param abortSignal - Signal to abort tracking if parent is cancelled
   * @returns Array of cleanup functions to remove listeners
   */
  setup(
    eventEmitter: AgentEventEmitter,
    abortSignal: AbortSignal,
  ): Array<() => void> {
    const onStart = (...args: unknown[]) => {
      const event = args[0] as AgentStartEvent;
      if (abortSignal.aborted) return;
      this.agentId = event.subagentId;
      this.subagentMeta.subagentType = event.name;
      this.subagentMeta.agent = deriveSubagentIdentity(
        event.name,
        this.parentAgent,
      );
    };
    const onToolCall = this.createToolCallHandler(abortSignal);
    const onToolResult = this.createToolResultHandler(abortSignal);
    const pending = new Set<string>();
    let closing = false;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const stopLifecycle = () => {
      eventEmitter.off(AgentEventType.TOOL_RESULT, onLifecycle);
      eventEmitter.off(AgentEventType.TOOL_OUTPUT_UPDATE, onLifecycle);
      if (drainTimer) clearTimeout(drainTimer);
      pending.clear();
    };
    const onLifecycle = (...args: unknown[]) => {
      const event = args[0] as
        | AgentToolOutputUpdateEvent
        | AgentToolResultEvent;
      const lifecycle = event.lifecycle;
      if (!lifecycle) return;
      if (
        closing &&
        (lifecycle.phase !== 'ended' || !pending.has(lifecycle.executionId))
      )
        return;
      if (
        !closing &&
        abortSignal.aborted &&
        !pending.has(lifecycle.executionId) &&
        !this.toolStates.has(this.toolKey(event))
      )
        return;
      if (lifecycle.phase === 'started') pending.add(lifecycle.executionId);
      else pending.delete(lifecycle.executionId);
      void this.toolCallEmitter
        .emitLifecycle(lifecycle)
        .catch((error) =>
          debugLogger.debug('Failed to emit subagent tool lifecycle', error),
        );
      if (closing && pending.size === 0) stopLifecycle();
    };
    const onApproval = this.createApprovalHandler(abortSignal);
    const onUsageMetadata = this.createUsageMetadataHandler(abortSignal);
    const onStreamText = this.createStreamTextHandler(abortSignal);

    eventEmitter.on(AgentEventType.START, onStart);
    eventEmitter.on(AgentEventType.TOOL_CALL, onToolCall);
    eventEmitter.on(AgentEventType.TOOL_RESULT, onLifecycle);
    eventEmitter.on(AgentEventType.TOOL_RESULT, onToolResult);
    eventEmitter.on(AgentEventType.TOOL_OUTPUT_UPDATE, onLifecycle);
    eventEmitter.on(AgentEventType.TOOL_WAITING_APPROVAL, onApproval);
    eventEmitter.on(AgentEventType.USAGE_METADATA, onUsageMetadata);
    eventEmitter.on(AgentEventType.STREAM_TEXT, onStreamText);
    // The calls of an agent that this agent starts, at any depth, wait on the
    // emitter of that agent.
    const stopNestedApprovals = this.ctx.config
      .getBackgroundTaskRegistry()
      .onInlineApproval((event, entry) => {
        if (this.isAncestorOf(entry)) {
          void onApproval(event, entry.abortController.signal);
        }
      });

    return [
      () => {
        eventEmitter.off(AgentEventType.START, onStart);
        eventEmitter.off(AgentEventType.TOOL_CALL, onToolCall);
        eventEmitter.off(AgentEventType.TOOL_RESULT, onToolResult);
        if (closing) return;
        closing = true;
        if (pending.size === 0) stopLifecycle();
        else {
          drainTimer = setTimeout(stopLifecycle, TOOL_LIFECYCLE_DRAIN_MS);
          drainTimer.unref();
        }
        eventEmitter.off(AgentEventType.TOOL_WAITING_APPROVAL, onApproval);
        stopNestedApprovals();
        eventEmitter.off(AgentEventType.USAGE_METADATA, onUsageMetadata);
        eventEmitter.off(AgentEventType.STREAM_TEXT, onStreamText);
        // Clean up any remaining states
        this.toolStates.clear();
      },
    ];
  }

  /**
   * Creates a handler for tool call start events.
   */
  private toolKey(event: {
    subagentId: string;
    round: number;
    callId: string;
  }): string {
    return JSON.stringify([event.subagentId, event.round, event.callId]);
  }

  private createToolCallHandler(
    abortSignal: AbortSignal,
  ): (...args: unknown[]) => void {
    return (...args: unknown[]) => {
      const event = args[0] as AgentToolCallEvent;
      if (abortSignal.aborted) return;

      // Look up tool and build invocation for metadata
      const toolRegistry = this.ctx.config.getToolRegistry();
      const tool = toolRegistry.getTool(event.name);
      let invocation: AnyToolInvocation | undefined;

      if (tool) {
        try {
          invocation = tool.build(event.args);
        } catch (e) {
          // If building fails, continue with defaults
          debugLogger.warn(`Failed to build subagent tool ${event.name}:`, e);
        }
      }

      // Store tool, invocation, and args for result handling
      this.toolStates.set(this.toolKey(event), {
        tool,
        invocation,
        args: event.args,
      });

      // Emit progress update to parent to make subagent execution visible in ACP clients
      const progressMessage = event.description
        ? `${tool?.displayName ?? event.name}: ${event.description}`
        : `Running tool: ${tool?.displayName ?? event.name}`;

      void this.toolCallEmitter
        .emitProgressUpdate(
          this.subagentMeta.parentToolCallId,
          this.subagentMeta.subagentType,
          progressMessage,
          event.name,
          this.subagentMeta.agent,
        )
        .catch((error) => {
          debugLogger.debug(
            'Failed to emit subagent progress update for tool call:',
            error,
          );
        });

      // Use unified emitter - handles TodoWriteTool skipping internally
      void this.toolCallEmitter
        .emitStart({
          toolName: event.name,
          callId: event.callId,
          args: event.args,
          subagentMeta: this.subagentMeta,
        })
        .catch((error) => {
          debugLogger.debug(
            `Failed to emit subagent tool start for ${event.name}:`,
            error,
          );
        });
    };
  }

  /**
   * Creates a handler for tool result events.
   */
  private createToolResultHandler(
    abortSignal: AbortSignal,
  ): (...args: unknown[]) => void {
    return (...args: unknown[]) => {
      const event = args[0] as AgentToolResultEvent;
      if (abortSignal.aborted && !this.toolStates.has(this.toolKey(event)))
        return;

      const state = this.toolStates.get(this.toolKey(event));

      // Use unified emitter - handles TodoWriteTool plan updates internally
      void this.toolCallEmitter
        .emitResult({
          toolName: event.name,
          callId: event.callId,
          success: event.success,
          message: event.responseParts ?? [],
          resultDisplay: event.resultDisplay,
          boundaryArtifact: event.boundaryArtifact,
          args: state?.args,
          subagentMeta: this.subagentMeta,
        })
        .catch((error) => {
          debugLogger.debug(
            `Failed to emit subagent tool result for ${event.name}:`,
            error,
          );
        });

      // Clean up state
      this.toolStates.delete(this.toolKey(event));
    };
  }

  private isAncestorOf(entry: AgentTask): boolean {
    if (this.agentId === undefined) return false;
    const registry = this.ctx.config.getBackgroundTaskRegistry();
    let parentId = entry.parentAgentId;
    while (parentId && parentId !== this.agentId) {
      parentId = registry.get(parentId)?.parentAgentId;
    }
    return parentId === this.agentId;
  }

  /**
   * Creates a handler for tool approval request events.
   */
  private createApprovalHandler(
    parentSignal: AbortSignal,
  ): (
    event: AgentApprovalRequestEvent,
    agentSignal?: AbortSignal,
  ) => Promise<void> {
    return async (event, agentSignal) => {
      const { approvalSignal } = event;
      const abortSignal = AbortSignal.any(
        [parentSignal, agentSignal, approvalSignal].filter(
          (signal) => signal !== undefined,
        ),
      );
      const isObsolete = () => agentSignal?.aborted || approvalSignal?.aborted;
      if (abortSignal.aborted) return;

      const state = this.toolStates.get(this.toolKey(event));
      const toolArgs = state?.args ?? event.args;

      // Update parent progress to indicate permission is needed
      if (!this.approvalNotified.has(event.callId) && !abortSignal.aborted) {
        this.approvalNotified.add(event.callId);
        void this.toolCallEmitter
          .emitProgressUpdate(
            this.subagentMeta.parentToolCallId,
            this.subagentMeta.subagentType,
            `Waiting for permission: ${state?.tool?.displayName ?? event.name}`,
            event.name,
            this.subagentMeta.agent,
          )
          .catch((error) => {
            debugLogger.debug(
              'Failed to emit subagent progress update for approval:',
              error,
            );
          });
      }

      // Build permission request
      const fullConfirmationDetails = {
        ...event.confirmationDetails,
        onConfirm: async () => {
          // Placeholder - actual response handled via event.respond
        },
      } as unknown as ToolCallConfirmationDetails;

      const { title, titleIsMachine, locations, kind } =
        this.toolCallEmitter.resolveToolMetadata(event.name, toolArgs);

      const structuredQuestions = hasStructuredQuestionsCapability(
        this.ctx.clientCapabilities,
      );
      const permissionOptions = toPermissionOptions(
        fullConfirmationDetails,
        false,
        this.permissionPersistencePolicy,
        structuredQuestions,
      );
      const offeredPermissionOptions = permissionOptions.map((option) => ({
        ...option,
      }));
      const params: RequestPermissionRequest = {
        sessionId: this.ctx.sessionId,
        options: permissionOptions,
        toolCall: {
          toolCallId: event.callId,
          status: 'pending',
          title,
          content: buildPermissionRequestContent(
            fullConfirmationDetails,
            structuredQuestions,
          ),
          locations,
          kind,
          rawInput: toolArgs,
          // Mirror the tool name so consumers can give specific tools (e.g. the
          // Agent tool) dedicated permission UI without relying on a protocol
          // `kind` ACP can't carry. This is the second producer path (nested
          // sub-agent tool calls); Session.ts adds the same _meta on the primary
          // path.
          _meta: {
            toolName: event.name,
            ...(titleIsMachine !== undefined ? { titleIsMachine } : {}),
            ...interactionMetaFields(fullConfirmationDetails),
          },
        },
      };

      try {
        const elicitationResult =
          fullConfirmationDetails.type === 'ask_user_question' &&
          shouldUseFormElicitationForAskUser(this.ctx.clientCapabilities)
            ? await tryAskUserQuestionViaElicitation({
                sessionId: this.ctx.sessionId,
                toolCallId: event.callId,
                details: fullConfirmationDetails,
                signal: abortSignal,
                requestElicitation: this.elicitationRequester,
                logWarn: (message, error) => debugLogger.warn(message, error),
              })
            : undefined;

        let outcome: ToolConfirmationOutcome;
        let answers: Record<string, string> | undefined;
        let rejectionReason: string | undefined;
        let cancelReason: unknown;
        if (elicitationResult) {
          cancelReason =
            elicitationResult._meta?.[DAEMON_PERMISSION_CANCEL_REASON_META_KEY];
          outcome = elicitationResult.outcome;
          answers = elicitationResult.answers;
        } else {
          stripFallbackQuestionData(params.toolCall, structuredQuestions);
          if (approvalSignal || agentSignal) {
            params._meta = {
              [META_KEYS.childPermissionRequestId]: randomUUID(),
            };
          }
          const output = await this.permissionRequester(params, abortSignal);
          ({ outcome, answers } = resolvePermissionOutcome(
            output,
            offeredPermissionOptions,
            fullConfirmationDetails,
          ));
          rejectionReason = readPermissionRejectionReason(output, outcome);
          cancelReason =
            output._meta?.[DAEMON_PERMISSION_CANCEL_REASON_META_KEY];
        }
        if (isObsolete()) return;
        const notice =
          outcome === ToolConfirmationOutcome.Cancel
            ? unattendedPermissionNotice(cancelReason)
            : undefined;
        const cancelMessage = notice ?? rejectionReason;
        await event.respond(outcome, {
          answers,
          ...(cancelMessage !== undefined ? { cancelMessage } : {}),
        });
        if (
          outcome === ToolConfirmationOutcome.Cancel &&
          !parentSignal.aborted
        ) {
          this.onPermissionCancel?.(
            notice ? undefined : rejectionReason,
            notice,
          );
        }
      } catch (error) {
        if (isObsolete()) return;
        // If permission request fails, cancel the tool call
        debugLogger.error(
          `Permission request failed for subagent tool ${event.name}:`,
          error,
        );
        // Fail closed: if the client cannot answer a nested permission
        // request, stop the parent turn instead of letting later tools run
        // without the required user input.
        if (!parentSignal.aborted) {
          this.onPermissionCancel?.();
        }
        try {
          await event.respond(ToolConfirmationOutcome.Cancel);
        } catch (respondError) {
          debugLogger.error(
            `Failed to cancel subagent tool ${event.name} after permission request failure:`,
            respondError,
          );
        }
      }
    };
  }

  /**
   * Creates a handler for usage metadata events.
   */
  private createUsageMetadataHandler(
    abortSignal: AbortSignal,
  ): (...args: unknown[]) => void {
    return (...args: unknown[]) => {
      const event = args[0] as AgentUsageEvent;
      if (abortSignal.aborted) return;

      void this.messageEmitter
        .emitUsageMetadata(event.usage, '', event.durationMs, this.subagentMeta)
        .catch((error) => {
          debugLogger.debug('Failed to emit subagent usage metadata:', error);
        });
    };
  }

  /**
   * Creates a handler for stream text events.
   * Emits agent message or thought chunks for text content from subagent model responses.
   */
  private createStreamTextHandler(
    abortSignal: AbortSignal,
  ): (...args: unknown[]) => void {
    return (...args: unknown[]) => {
      const event = args[0] as AgentStreamTextEvent;
      if (abortSignal.aborted) return;

      // Emit streamed text as agent message or thought based on the flag
      void this.messageEmitter
        .emitMessage(
          event.text,
          'assistant',
          event.thought ?? false,
          undefined,
          this.subagentMeta,
        )
        .catch((error) => {
          debugLogger.debug('Failed to emit subagent stream text:', error);
        });
    };
  }
}
