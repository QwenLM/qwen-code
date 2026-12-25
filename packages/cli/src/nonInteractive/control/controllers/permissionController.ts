/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission Controller
 *
 * Handles permission-related control requests:
 * - can_use_tool: Check if tool usage is allowed
 * - set_permission_mode: Change permission mode at runtime
 *
 * Abstracts all permission logic from the session manager to keep it clean.
 */

import { isDeepStrictEqual } from 'node:util';
import type { AgentApprovalRequestEvent } from '@qwen-code/qwen-code-core/agents/runtime/agent-events.js';
import type { TeammateApprovalRequestEvent } from '@qwen-code/qwen-code-core/agents/team/team-events.js';
import type { WorkflowApproval } from '@qwen-code/qwen-code-core/agents/workflow-run-registry.js';
import type { WaitingToolCall } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import type {
  ToolExecuteConfirmationDetails,
  ToolMcpConfirmationDetails,
  ToolConfirmationPayload,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import {
  ApprovalMode,
  APPROVAL_MODES,
} from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { InputFormat } from '@qwen-code/qwen-code-core/output/types.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import type {
  CLIControlPermissionRequest,
  CLIControlSetPermissionModeRequest,
  ControlRequestPayload,
  PermissionMode,
  PermissionSuggestion,
} from '../../types.js';
import { BaseController } from './baseController.js';
import { buildPermissionSuggestions } from '../../permission-suggestions.js';

const DEFAULT_CAN_USE_TOOL_TIMEOUT_MS = 60_000;

export class PermissionController extends BaseController {
  private pendingOutgoingRequests = new Set<string>();

  /**
   * Handle permission control requests
   */
  protected async handleRequestPayload(
    payload: ControlRequestPayload,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) {
      throw new Error('Request aborted');
    }

    switch (payload.subtype) {
      case 'can_use_tool':
        return this.handleCanUseTool(
          payload as CLIControlPermissionRequest,
          signal,
        );

      case 'set_permission_mode':
        return this.handleSetPermissionMode(
          payload as CLIControlSetPermissionModeRequest,
          signal,
        );

      default:
        throw new Error(`Unsupported request subtype in PermissionController`);
    }
  }

  /**
   * Handle can_use_tool request
   *
   * Comprehensive permission evaluation based on:
   * - Permission mode (approval level)
   * - Tool registry validation
   * - Error handling with safe defaults
   */
  private async handleCanUseTool(
    payload: CLIControlPermissionRequest,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) {
      throw new Error('Request aborted');
    }

    const toolName = payload.tool_name;
    if (
      !toolName ||
      typeof toolName !== 'string' ||
      toolName.trim().length === 0
    ) {
      return {
        subtype: 'can_use_tool',
        behavior: 'deny',
        message: 'Missing or invalid tool_name in can_use_tool request',
      };
    }

    let behavior: 'allow' | 'deny' = 'allow';
    let message: string | undefined;

    try {
      // Check permission mode first
      const permissionResult = this.checkPermissionMode();
      if (!permissionResult.allowed) {
        behavior = 'deny';
        message = permissionResult.message;
      }

      // Check tool registry if permission mode allows
      if (behavior === 'allow') {
        const registryResult = this.checkToolRegistry(toolName);
        if (!registryResult.allowed) {
          behavior = 'deny';
          message = registryResult.message;
        }
      }
    } catch (error) {
      behavior = 'deny';
      message =
        error instanceof Error
          ? `Failed to evaluate tool permission: ${error.message}`
          : 'Failed to evaluate tool permission';
    }

    const response: Record<string, unknown> = {
      subtype: 'can_use_tool',
      behavior,
    };

    if (message) {
      response['message'] = message;
    }

    return response;
  }

  /**
   * Check permission mode for tool execution
   */
  private checkPermissionMode(): { allowed: boolean; message?: string } {
    const mode = this.context.permissionMode;

    if (mode === ApprovalMode.DEFAULT) {
      return {
        allowed: false,
        message:
          'Tool execution requires manual approval. Update permission mode or approve via host.',
      };
    }

    const validModes = APPROVAL_MODES as readonly PermissionMode[];
    if (validModes.includes(mode)) {
      return { allowed: true };
    }

    return {
      allowed: false,
      message: `Invalid permission mode: ${mode}. Valid values are: ${validModes.join(', ')}`,
    };
  }

  /**
   * Check if tool exists in registry
   */
  private checkToolRegistry(toolName: string): {
    allowed: boolean;
    message?: string;
  } {
    try {
      // Access tool registry through config
      const config = this.context.config;
      const registryProvider = config as unknown as {
        getToolRegistry?: () => {
          getTool?: (name: string) => unknown;
        };
      };

      if (typeof registryProvider.getToolRegistry === 'function') {
        const registry = registryProvider.getToolRegistry();
        if (
          registry &&
          typeof registry.getTool === 'function' &&
          !registry.getTool(toolName)
        ) {
          return {
            allowed: false,
            message: `Tool "${toolName}" is not registered.`,
          };
        }
      }

      return { allowed: true };
    } catch (error) {
      return {
        allowed: false,
        message: `Failed to check tool registry: ${error instanceof Error ? error.message : 'Unknown error'}`,
      };
    }
  }

  /**
   * Handle set_permission_mode request
   *
   * Updates the permission mode in the context
   */
  private async handleSetPermissionMode(
    payload: CLIControlSetPermissionModeRequest,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) {
      throw new Error('Request aborted');
    }

    const mode = payload.mode;
    const validModes = APPROVAL_MODES as readonly PermissionMode[];

    if (!validModes.includes(mode)) {
      throw new Error(
        `Invalid permission mode: ${mode}. Valid values are: ${validModes.join(', ')}`,
      );
    }

    // Apply the core approval mode first: in an untrusted folder
    // `setApprovalMode` throws `TrustGateError`. Assigning the context mode
    // before that call would leave this controller answering `allow` for every
    // later `can_use_tool` (checkPermissionMode reads context.permissionMode)
    // while core Config stayed in DEFAULT and the host had been told the
    // escalation failed. The error keeps propagating so acpAgent can still map
    // it to a typed `trust_gate` rejection.
    this.context.config.setApprovalMode(mode as ApprovalMode);
    this.context.permissionMode = mode;

    this.debugLogger.info(
      `[PermissionController] Permission mode updated to: ${mode}`,
    );

    return { status: 'updated', mode };
  }

  /**
   * Build permission suggestions for tool confirmation UI
   *
   * This method creates UI suggestions based on tool confirmation details,
   * helping the host application present appropriate permission options.
   */
  buildPermissionSuggestions(
    confirmationDetails: unknown,
  ): PermissionSuggestion[] | null {
    return buildPermissionSuggestions(confirmationDetails);
  }

  /**
   * Get callback for monitoring tool calls and handling outgoing permission requests
   * This is passed to executeToolCall to hook into CoreToolScheduler updates
   */
  getToolCallUpdateCallback(): (toolCalls: unknown[]) => void {
    const turnSignal = this.getTurnRequestAbortSignal();
    return (toolCalls: unknown[]) => {
      for (const call of toolCalls) {
        if (
          call &&
          typeof call === 'object' &&
          (call as { status?: string }).status === 'awaiting_approval'
        ) {
          const awaiting = call as WaitingToolCall;
          if (
            typeof awaiting.confirmationDetails?.onConfirm === 'function' &&
            !this.pendingOutgoingRequests.has(awaiting.request.callId)
          ) {
            this.pendingOutgoingRequests.add(awaiting.request.callId);
            void this.handleOutgoingPermissionRequest(awaiting, turnSignal);
          }
        }
      }
    };
  }

  /**
   * Build the confirmation payload for an approved (`allow`) tool call.
   *
   * `updatedInput` carries the (possibly sanitised) tool args the host
   * wants executed. For `ask_user_question` the host also delivers the
   * user's answers on this channel as `updatedInput.answers`; those
   * answers must reach the tool via `payload.answers` (the tool reads
   * them from there, not from its args). Answers are promoted only for
   * `ask_user_question`, so a same-named `answers` field on any other
   * tool's input can never leak into the confirmation payload.
   *
   * Returns `undefined` when the host sent no usable `updatedInput`, so
   * callers fall back to a plain single-argument confirmation.
   */
  private buildAllowConfirmationPayload(
    toolName: string,
    updatedInput: unknown,
  ): ToolConfirmationPayload | undefined {
    if (
      !updatedInput ||
      typeof updatedInput !== 'object' ||
      Array.isArray(updatedInput)
    ) {
      return undefined;
    }
    const updatedInputObj = updatedInput as Record<string, unknown>;
    const answers =
      toolName === ToolNames.ASK_USER_QUESTION
        ? updatedInputObj['answers']
        : undefined;
    return {
      updatedInput: updatedInputObj,
      ...(answers && typeof answers === 'object' && !Array.isArray(answers)
        ? { answers: answers as Record<string, string> }
        : {}),
    };
  }

  /**
   * Handle a teammate tool approval request routed via the
   * TEAMMATE_APPROVAL_REQUEST team event. Stream-json only —
   * non-stream-json sessions handle teammate approvals directly
   * in `nonInteractiveCli.ts` (mode-aware fallback that warns on
   * stderr and cancels). The caller in nonInteractiveCli only
   * forwards events here when `options.controlService` is set,
   * which is itself stream-json-only. Defensive guard remains
   * in case that contract is ever broken.
   */
  async handleTeammateApproval(
    event: TeammateApprovalRequestEvent,
  ): Promise<void> {
    await this.askHostForAgent(
      event,
      `teammate-${event.teammateName}-${event.timestamp}`,
      undefined,
      this.context.abortSignal,
    );
  }

  /** Handle a call that a foreground subagent waits to have approved. */
  async handleSubagentApproval(
    event: AgentApprovalRequestEvent,
  ): Promise<void> {
    await this.askHostForAgent(
      event,
      event.callId,
      this.context.sdkCanUseToolTimeoutMs ?? DEFAULT_CAN_USE_TOOL_TIMEOUT_MS,
      this.getTurnRequestAbortSignal(),
    );
  }

  private async askHostForAgent(
    event: TeammateApprovalRequestEvent | AgentApprovalRequestEvent,
    toolUseId: string,
    timeoutMs: number | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const isForegroundSubagent = 'subagentId' in event;
    const toolName = isForegroundSubagent ? event.name : event.toolName;
    try {
      if (signal.aborted) {
        await event.respond(ToolConfirmationOutcome.Cancel, {
          cancelMessage: `The host approval request for "${toolName}" was aborted.`,
        });
        return;
      }

      const inputFormat = this.context.config.getInputFormat?.();
      if (inputFormat !== InputFormat.STREAM_JSON) {
        // Should not happen under the current wiring; cancel
        // safely rather than silently auto-proceeding.
        await event.respond(ToolConfirmationOutcome.Cancel, {
          cancelMessage: this.getInteractionUnavailableMessage(toolName),
        });
        return;
      }

      // Compare against the JSON input the host sees, including omitted fields.
      const input = isForegroundSubagent
        ? (JSON.parse(JSON.stringify(event.args)) as Record<string, unknown>)
        : event.toolInput;
      const response = await this.sendControlRequest(
        {
          subtype: 'can_use_tool',
          tool_name: toolName,
          tool_use_id: toolUseId,
          input,
          permission_suggestions: buildPermissionSuggestions(
            event.confirmationDetails,
          ),
          blocked_path: null,
        } as CLIControlPermissionRequest,
        timeoutMs,
        signal,
      );

      if (response.subtype !== 'success') {
        await event.respond(ToolConfirmationOutcome.Cancel, {
          cancelMessage: this.getInteractionUnavailableMessage(toolName),
        });
        return;
      }

      const payload = (response.response || {}) as Record<string, unknown>;
      const behavior = String(payload['behavior'] || '').toLowerCase();

      if (behavior === 'allow') {
        const updatedInput = payload['updatedInput'];
        const respondPayload = this.buildAllowConfirmationPayload(
          toolName,
          updatedInput,
        );
        // The foreground scheduler reuses its existing invocation. User
        // answers are confirmation data and can be applied without rebuilding it.
        if (
          isForegroundSubagent &&
          updatedInput !== undefined &&
          !isDeepStrictEqual(
            updatedInput,
            respondPayload?.answers
              ? { ...input, answers: respondPayload.answers }
              : input,
          )
        ) {
          await event.respond(ToolConfirmationOutcome.Cancel, {
            cancelMessage: `The host changed the input for "${toolName}". Foreground subagents cannot apply approval-time input changes.`,
          });
          return;
        }
        await event.respond(
          ToolConfirmationOutcome.ProceedOnce,
          respondPayload,
        );
      } else {
        const cancelMessage =
          typeof payload['message'] === 'string'
            ? payload['message']
            : undefined;
        await event.respond(
          ToolConfirmationOutcome.Cancel,
          cancelMessage ? { cancelMessage } : undefined,
        );
      }
    } catch (error) {
      this.debugLogger.error(
        '[PermissionController] Agent approval failed:',
        error,
      );
      // Best-effort: respond() can itself reject (the agent's
      // scheduler re-throws, or the agent terminated mid-request).
      // Swallow it so this method never rejects out of its
      // own error path — call sites fire-and-forget this method, and
      // an escaped rejection here is an unhandledRejection that can
      // take down an SDK session.
      try {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        await event.respond(ToolConfirmationOutcome.Cancel, {
          cancelMessage: `The host approval request for "${toolName}" failed: ${errorMessage}`,
        });
      } catch (cancelError) {
        this.debugLogger.error(
          '[PermissionController] Agent approval cancel failed:',
          cancelError,
        );
      }
    }
  }

  async handleWorkflowApproval(
    runId: string,
    approval: WorkflowApproval,
    rawArgs: Record<string, unknown>,
    approvalSignal: AbortSignal,
  ): Promise<void> {
    const registry = this.context.config.getWorkflowRunRegistry();
    if (approvalSignal.aborted) {
      await registry.resolvePendingApproval(
        runId,
        approval.approvalId,
        ToolConfirmationOutcome.Cancel,
      );
      return;
    }
    const inputFormat = this.context.config.getInputFormat?.();
    if (inputFormat !== InputFormat.STREAM_JSON) {
      await registry.resolvePendingApproval(
        runId,
        approval.approvalId,
        ToolConfirmationOutcome.Cancel,
      );
      return;
    }
    const signal = AbortSignal.any([this.context.abortSignal, approvalSignal]);
    try {
      const response = await this.sendControlRequest(
        {
          subtype: 'can_use_tool',
          tool_name: approval.name,
          tool_use_id: approval.approvalId,
          input: rawArgs,
          permission_suggestions: buildPermissionSuggestions(
            approval.confirmationDetails,
          ),
          blocked_path: null,
        } as CLIControlPermissionRequest,
        this.context.sdkCanUseToolTimeoutMs ?? DEFAULT_CAN_USE_TOOL_TIMEOUT_MS,
        signal,
      );
      const payload = (response.response || {}) as Record<string, unknown>;
      const allowed =
        response.subtype === 'success' &&
        String(payload['behavior'] || '').toLowerCase() === 'allow';
      const confirmationPayload = allowed
        ? this.buildAllowConfirmationPayload(
            approval.name,
            payload['updatedInput'],
          )
        : typeof payload['message'] === 'string'
          ? ({ cancelMessage: payload['message'] } as ToolConfirmationPayload)
          : undefined;
      await registry.resolvePendingApproval(
        runId,
        approval.approvalId,
        allowed
          ? ToolConfirmationOutcome.ProceedOnce
          : ToolConfirmationOutcome.Cancel,
        confirmationPayload,
      );
    } catch (error) {
      this.debugLogger.error(
        '[PermissionController] Workflow approval failed:',
        error,
      );
      await registry.resolvePendingApproval(
        runId,
        approval.approvalId,
        ToolConfirmationOutcome.Cancel,
      );
    }
  }

  /**
   * Handle outgoing permission request
   *
   * Behavior depends on input format:
   * - stream-json mode: Send can_use_tool to SDK and await response
   * - Other modes: Check local approval mode and decide immediately
   */
  private async handleOutgoingPermissionRequest(
    toolCall: WaitingToolCall,
    signal: AbortSignal,
  ): Promise<void> {
    const requiresUserInteraction =
      toolCall.invocation?.requiresUserInteraction?.() === true;
    const interactionUnavailableMessage = this.getInteractionUnavailableMessage(
      toolCall.request.name,
    );
    try {
      // Check if already aborted
      if (signal.aborted) {
        await toolCall.confirmationDetails.onConfirm(
          ToolConfirmationOutcome.Cancel,
        );
        return;
      }

      const inputFormat = this.context.config.getInputFormat?.();
      const isStreamJsonMode = inputFormat === InputFormat.STREAM_JSON;
      if (!isStreamJsonMode) {
        if (requiresUserInteraction) {
          await toolCall.confirmationDetails.onConfirm(
            ToolConfirmationOutcome.Cancel,
            {
              cancelMessage: interactionUnavailableMessage,
            },
          );
          return;
        }
        // No SDK available - use local permission check
        const modeCheck = this.checkPermissionMode();
        const outcome = modeCheck.allowed
          ? ToolConfirmationOutcome.ProceedOnce
          : ToolConfirmationOutcome.Cancel;

        await toolCall.confirmationDetails.onConfirm(outcome);
        return;
      }

      // Stream-json mode: ask SDK for permission
      const permissionSuggestions = this.buildPermissionSuggestions(
        toolCall.confirmationDetails,
      );

      const response = await this.sendControlRequest(
        {
          subtype: 'can_use_tool',
          tool_name: toolCall.request.name,
          tool_use_id: toolCall.request.callId,
          input: toolCall.request.args,
          permission_suggestions: permissionSuggestions,
          blocked_path: null,
        } as CLIControlPermissionRequest,
        this.context.sdkCanUseToolTimeoutMs ?? DEFAULT_CAN_USE_TOOL_TIMEOUT_MS,
        signal,
      );

      if (response.subtype !== 'success') {
        await toolCall.confirmationDetails.onConfirm(
          ToolConfirmationOutcome.Cancel,
          requiresUserInteraction
            ? {
                cancelMessage: interactionUnavailableMessage,
              }
            : undefined,
        );
        return;
      }

      const payload = (response.response || {}) as Record<string, unknown>;
      const behavior = String(payload['behavior'] || '').toLowerCase();

      if (behavior === 'allow') {
        // exit_plan_mode approves through the dialog alone: its onConfirm
        // takes no payload, and the approved plan must not be replaced by
        // the host's updatedInput. Any other requiresUserInteraction tool
        // (e.g. ask_user_question) must take the updatedInput path below —
        // that channel carries the user's answers.
        if (
          requiresUserInteraction &&
          toolCall.request.name === ToolNames.EXIT_PLAN_MODE &&
          toolCall.invocation?.canAutoApproveOnAllow?.() !== false
        ) {
          await toolCall.confirmationDetails.onConfirm(
            ToolConfirmationOutcome.ProceedOnce,
          );
          return;
        }
        // Handle updated input if provided. The SDK's `can_use_tool`
        // callback returns `updatedInput` — the (possibly sanitised)
        // tool args the host wants executed. For most tools this simply
        // overrides `request.args`. For `ask_user_question` the host also
        // uses this channel to deliver the user's answers: it returns
        // `{ ...originalInput, answers }`, and those answers must reach the
        // tool via the confirmation payload (`payload.answers`) — the tool
        // reads answers from there, not from `request.args`.
        const confirmationPayload = this.buildAllowConfirmationPayload(
          toolCall.request.name,
          payload['updatedInput'],
        );

        if (confirmationPayload) {
          // Override the tool's args in-process with the host's
          // sanitised input before confirming.
          toolCall.request.args = confirmationPayload.updatedInput ?? {};
          await toolCall.confirmationDetails.onConfirm(
            ToolConfirmationOutcome.ProceedOnce,
            confirmationPayload,
          );
        } else {
          await toolCall.confirmationDetails.onConfirm(
            ToolConfirmationOutcome.ProceedOnce,
          );
        }
      } else {
        // Extract cancel message from response if available
        const cancelMessage =
          typeof payload['message'] === 'string'
            ? payload['message']
            : undefined;

        await toolCall.confirmationDetails.onConfirm(
          ToolConfirmationOutcome.Cancel,
          cancelMessage ? { cancelMessage } : undefined,
        );
      }
    } catch (error) {
      this.debugLogger.error(
        '[PermissionController] Outgoing permission failed:',
        error,
      );

      // Extract error message
      const errorMessage =
        error instanceof Error ? error.message : String(error);

      // On error, pass error message as cancel message
      // Only pass payload for exec and mcp types that support it
      const confirmationType = toolCall.confirmationDetails.type;
      if (requiresUserInteraction) {
        await toolCall.confirmationDetails.onConfirm(
          ToolConfirmationOutcome.Cancel,
          {
            cancelMessage: interactionUnavailableMessage,
          },
        );
      } else if (['edit', 'exec', 'mcp'].includes(confirmationType)) {
        const execOrMcpDetails = toolCall.confirmationDetails as
          | ToolExecuteConfirmationDetails
          | ToolMcpConfirmationDetails;
        await execOrMcpDetails.onConfirm(ToolConfirmationOutcome.Cancel, {
          cancelMessage: `Error: ${errorMessage}`,
        });
      } else {
        await toolCall.confirmationDetails.onConfirm(
          ToolConfirmationOutcome.Cancel,
          {
            cancelMessage: `Error: ${errorMessage}`,
          },
        );
      }
    } finally {
      this.pendingOutgoingRequests.delete(toolCall.request.callId);
    }
  }

  private getInteractionUnavailableMessage(toolName: string): string {
    return toolName === ToolNames.EXIT_PLAN_MODE
      ? 'The host could not present plan-exit approval. Use the host mode selector or /plan exit to leave plan mode.'
      : `The host could not present the required approval for "${toolName}".`;
  }
}
