/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ToolLifecycleEvent } from '@qwen-code/qwen-code-core';

import { BaseEmitter } from './base-emitter.js';
import { PlanEmitter } from './PlanEmitter.js';
import type {
  SessionEmitterContext,
  ToolCallStartParams,
  ToolCallResultParams,
  ResolvedToolMetadata,
  SubagentMeta,
  AgentIdentity,
} from '../types.js';
import { hasFullSessionContext } from '../types.js';
import type {
  ToolCallContent,
  ToolCallLocation,
  ToolKind,
} from '@agentclientprotocol/sdk';
import {
  formatVisionBridgeNoticeDisplay,
  isVisionBridgeNoticeDisplay,
} from '@qwen-code/qwen-code-core/services/visionBridge/vision-bridge-service.js';
import { toolResultBoundaryArtifact } from '@qwen-code/qwen-code-core/tools/tool-result-boundary-diagnostics.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { Kind } from '@qwen-code/qwen-code-core/tools/tools.js';
import { createToolLifecycle } from '@qwen-code/qwen-code-core/telemetry/tool-lifecycle.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  createTranscriptToolLifecycleUpdate,
  createTranscriptToolCallResultUpdate,
  createTranscriptToolCallStartUpdate,
} from '@qwen-code/acp-bridge/transcriptReplay';
import { sanitizeTerminalText } from '../../../ui/utils/textUtils.js';
import { associateAcpToolResultArtifact } from '../../../nonInteractive/tool-result-boundary-diagnostics.js';

const debugLogger = createDebugLogger('TOOL_CALL_EMITTER');

// These built-in descriptions render paths/patterns/commands with machine
// framing, not authored prose. Other tool titles keep the legacy display
// fallback.
const MACHINE_TITLE_TOOLS: ReadonlySet<string> = new Set([
  ToolNames.READ_FILE,
  ToolNames.WRITE_FILE,
  ToolNames.EDIT,
  ToolNames.LS,
  ToolNames.GREP,
  ToolNames.GLOB,
  ToolNames.SHELL,
]);

const KIND_MAP: Record<Kind, ToolKind> = {
  [Kind.Read]: 'read',
  [Kind.Edit]: 'edit',
  [Kind.Delete]: 'delete',
  [Kind.Move]: 'move',
  [Kind.Search]: 'search',
  [Kind.Execute]: 'execute',
  [Kind.Think]: 'think',
  [Kind.Fetch]: 'fetch',
  // ACP defines no 'agent' ToolKind (verified through @agentclientprotocol/sdk
  // 0.25.1). The daemon's ClientSideConnection Zod-validates every session/update
  // and session/request_permission from the `qwen --acp` child before fanning out
  // to SSE clients, so emitting 'agent' is rejected at that hop and the frame is
  // dropped. Map the internal Kind.Agent to 'other' on the wire to stay
  // protocol-valid; dedicated agent UI is delivered out-of-band (via _meta.toolName)
  // in a follow-up rather than via a kind the protocol can't carry.
  [Kind.Agent]: 'other',
  [Kind.Other]: 'other',
};

function stripBoundaryArtifactsFromRawOutput(resultDisplay: unknown): unknown {
  if (
    typeof resultDisplay !== 'object' ||
    resultDisplay === null ||
    !('type' in resultDisplay) ||
    resultDisplay.type !== 'task_execution' ||
    !('toolCalls' in resultDisplay) ||
    !Array.isArray(resultDisplay.toolCalls)
  ) {
    return resultDisplay;
  }

  let changed = false;
  const toolCalls = resultDisplay.toolCalls.map((toolCall) => {
    if (
      typeof toolCall !== 'object' ||
      toolCall === null ||
      !('boundaryArtifact' in toolCall)
    ) {
      return toolCall;
    }
    const rawOutputToolCall: Record<string, unknown> = { ...toolCall };
    delete rawOutputToolCall['boundaryArtifact'];
    changed = true;
    return rawOutputToolCall;
  });

  return changed ? { ...resultDisplay, toolCalls } : resultDisplay;
}

function todoWriteFailureText(
  resultDisplay: unknown,
  cancelMessage?: string,
): string {
  if (typeof resultDisplay === 'string' && resultDisplay.trim()) {
    return resultDisplay;
  }
  return cancelMessage ?? 'todo_write failed';
}

/**
 * Unified tool call event emitter.
 *
 * Handles tool_call and tool_call_update for ALL flows:
 * - Normal tool execution in runTool()
 * - History replay in HistoryReplayer
 * - SubAgent tool tracking in SubAgentTracker
 *
 * This ensures consistent behavior across all tool event sources,
 * including special handling for tools like TodoWriteTool.
 */
export class ToolCallEmitter extends BaseEmitter {
  private readonly planEmitter: PlanEmitter;
  private readonly preparedCallIds = new Set<string>();
  private readonly preparedLifecycles = new Map<
    string,
    ReturnType<typeof createToolLifecycle>
  >();

  constructor(ctx: SessionEmitterContext) {
    super(ctx);
    this.planEmitter = new PlanEmitter(ctx);
  }

  /**
   * Emits a tool call start event.
   *
   * @param params - Tool call start parameters
   * @returns true if event was emitted, false if skipped (e.g., TodoWriteTool)
   */
  async emitLifecycle(event: ToolLifecycleEvent): Promise<void> {
    if (
      this.isTodoWriteTool(event.toolName) ||
      (hasFullSessionContext(this.ctx) && this.ctx.isDisposed?.())
    )
      return;
    await this.sendUpdate(createTranscriptToolLifecycleUpdate(event));
  }

  async emitStart(params: ToolCallStartParams): Promise<boolean> {
    // Skip tool_call for TodoWriteTool - plan updates sent on result
    if (this.isTodoWriteTool(params.toolName)) {
      return false;
    }
    if (
      params.phase === 'preparing' &&
      this.preparedCallIds.has(params.callId)
    ) {
      return false;
    }

    if (params.phase === 'preparing' && hasFullSessionContext(this.ctx)) {
      this.preparedLifecycles.set(
        params.callId,
        createToolLifecycle(this.ctx.config, params.callId, params.toolName),
      );
    } else if (params.phase !== 'preparing') {
      this.preparedLifecycles.delete(params.callId);
    }
    const metadata = this.resolveToolMetadata(params.toolName, params.args);
    const provenance = ToolCallEmitter.resolveToolProvenance(
      params.toolName,
      params.subagentMeta,
    );
    const updatesPreparedCall =
      params.phase !== 'preparing' &&
      this.preparedCallIds.delete(params.callId);

    await this.sendUpdate(
      createTranscriptToolCallStartUpdate({
        toolName: params.toolName,
        callId: params.callId,
        status: params.status || 'pending',
        args: params.args,
        metadata,
        timestamp: params.timestamp,
        asUpdate: updatesPreparedCall,
        extra: {
          ...(params.startedAt !== undefined
            ? { startedAt: params.startedAt }
            : {}),
          ...(params.phase ? { phase: params.phase } : {}),
          ...(params.toolName === ToolNames.AGENT && !params.subagentMeta
            ? { subagentSessionReady: false }
            : {}),
          ...params.subagentMeta,
          provenance: provenance.provenance,
          ...(provenance.serverId ? { serverId: provenance.serverId } : {}),
        },
      }),
    );
    if (params.phase === 'preparing') {
      this.preparedCallIds.add(params.callId);
    }

    return true;
  }

  /**
   * Emits a terminal frame when a prepared tool call is discarded before
   * execution. TodoWrite preparations are still not announced (the tool is
   * represented by plan updates while it runs); only its terminal failure
   * frames are emitted.
   *
   * @param callId - ID of the prepared tool call
   * @param toolName - Name of the prepared tool
   */
  async emitPreparationDiscarded(
    callId: string,
    toolName: string,
  ): Promise<void> {
    if (this.isTodoWriteTool(toolName)) return;

    this.preparedCallIds.delete(callId);
    const lifecycle = this.preparedLifecycles
      .get(callId)
      ?.finish('cancelled', 'not_started');
    this.preparedLifecycles.delete(callId);
    if (lifecycle) {
      await this.emitLifecycle(lifecycle).catch((error) =>
        debugLogger.debug('Failed to emit discarded tool lifecycle', error),
      );
    }
    const provenance = ToolCallEmitter.resolveToolProvenance(toolName);
    await this.sendUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: callId,
      status: 'failed',
      content: [],
      _meta: {
        toolName,
        phase: 'preparing',
        preparationDiscarded: true,
        provenance: provenance.provenance,
        ...(provenance.serverId ? { serverId: provenance.serverId } : {}),
      },
    });
  }

  /**
   * Emits a tool call result event.
   * Handles TodoWriteTool specially by routing to plan updates.
   *
   * @param params - Tool call result parameters
   */
  async emitResult(params: ToolCallResultParams): Promise<void> {
    // Handle TodoWriteTool specially - send plan update instead
    if (this.isTodoWriteTool(params.toolName)) {
      if (params.subagentMeta) return;
      if (!params.success) {
        // A failed todo_write changes no plan, so without a terminal frame the
        // call is invisible on the wire: no plan, no tool_call update.
        await this.emitError(
          params.callId,
          params.toolName,
          params.error ??
            new Error(
              todoWriteFailureText(params.resultDisplay, params.cancelMessage),
            ),
          params.subagentMeta,
          params.startedAt !== undefined && params.durationMs !== undefined
            ? { startedAt: params.startedAt, durationMs: params.durationMs }
            : undefined,
        );
        return;
      }
      const plan = this.planEmitter.extractPlan(
        params.resultDisplay,
        params.args,
      );
      // Match original behavior: send plan even if empty when args['todos'] exists
      // This ensures the UI is updated even when all todos are removed
      if (
        plan &&
        (plan.todos.length > 0 ||
          (params.args && Array.isArray(params.args['todos'])))
      ) {
        await this.planEmitter.emitPlan(plan, params.callId);
      }
      return; // Skip tool_call_update for TodoWriteTool
    }

    this.preparedCallIds.delete(params.callId);
    this.preparedLifecycles.delete(params.callId);
    const provenance = ToolCallEmitter.resolveToolProvenance(
      params.toolName,
      params.subagentMeta,
    );
    const update = createTranscriptToolCallResultUpdate({
      toolName: params.toolName,
      callId: params.callId,
      success: params.success,
      message: params.message,
      resultDisplay: stripBoundaryArtifactsFromRawOutput(params.resultDisplay),
      errorMessage: params.error?.message,
      artifacts: params.artifacts,
      contentPrefix: buildToolResultContentPrefix(params.resultDisplay),
      timestamp: params.timestamp,
      extra: {
        ...(params.startedAt !== undefined
          ? { startedAt: params.startedAt }
          : {}),
        ...(params.durationMs !== undefined
          ? { durationMs: params.durationMs }
          : {}),
        ...params.subagentMeta,
        provenance: provenance.provenance,
        ...(provenance.serverId ? { serverId: provenance.serverId } : {}),
      },
    });
    associateAcpToolResultArtifact(
      update,
      params.boundaryArtifact ??
        toolResultBoundaryArtifact(
          params.persistedOutputFiles,
          params.artifacts,
        ),
    );
    await this.sendUpdate(update);
  }

  /**
   * Emits a tool call error event.
   * Use this for explicit error handling when not using emitResult.
   *
   * @param callId - The tool call ID
   * @param toolName - The tool name
   * @param error - The error that occurred
   * @param subagentMeta - Optional subagent metadata
   */
  async emitError(
    callId: string,
    toolName: string,
    error: Error,
    subagentMeta?: SubagentMeta,
    timing?: { startedAt: number; durationMs: number },
  ): Promise<void> {
    this.preparedCallIds.delete(callId);
    this.preparedLifecycles.delete(callId);
    const provenance = ToolCallEmitter.resolveToolProvenance(
      toolName,
      subagentMeta,
    );
    const update = createTranscriptToolCallResultUpdate({
      toolName,
      callId,
      success: false,
      errorMessage: error.message,
      extra: {
        ...timing,
        ...subagentMeta,
        provenance: provenance.provenance,
        ...(provenance.serverId ? { serverId: provenance.serverId } : {}),
      },
    });
    if (!this.isTodoWriteTool(toolName)) {
      await this.sendUpdate(update);
      return;
    }
    // A todo_write never emits a tool_call start frame, so channel transports
    // have no remembered kind to fall back on and drop a kindless update.
    // `think` matches the kind ACP receives for TodoWriteTool's `Kind.Think`.
    const { title } = this.resolveToolMetadata(toolName, undefined);
    await this.sendUpdate({ ...update, title, kind: 'think' });
  }

  /**
   * Emits a progress update for a parent tool call (e.g., subagent execution).
   * This allows standard ACP clients to show live progress inside the parent tool card,
   * bridging the gap for clients that do not support nested tool calls.
   *
   * @param parentToolCallId - The tool call ID of the parent (e.g., Agent tool)
   * @param subagentType - The type of subagent
   * @param message - Progress message to display
   */
  async emitProgressUpdate(
    parentToolCallId: string,
    subagentType: string,
    message: string,
    toolName?: string,
    agent?: AgentIdentity,
  ): Promise<void> {
    if (toolName && this.isTodoWriteTool(toolName)) return;

    await this.sendUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: parentToolCallId,
      status: 'in_progress',
      content: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: sanitizeTerminalText(message),
          },
        },
      ],
      _meta: {
        subagentType,
        provenance: 'subagent',
        subagentProgress: true,
        ...(agent ? { agent } : {}),
      },
    });
  }

  /**
   * Resolve a tool's provenance for UI dispatch on tool_call events.
   * The SDK reads `_meta.
   * provenance` + `_meta.serverId` to render builtin / MCP-server-badge /
   * subagent-block differently. Without this stamping, the SDK falls
   * back to string-matching the toolName which can't reliably
   * distinguish builtin from subagent.
   *
   * Resolution rules:
   *   - `subagentMeta` present → `'subagent'` (a Task tool / Codex
   *     subagent / etc. wrapping its own tool calls)
   *   - toolName matches `mcp__<server>__<tool>` → `'mcp'` with
   *     `serverId: <server>`. Naming convention from
   *     `packages/core/src/tools/mcp-tool.ts` in the
   *     `@qwen-code/qwen-code-core` package — mirrors the SDK's same
   *     heuristic fallback so SDK consumers stay consistent with
   *     daemon classification.
   *   - everything else → `'builtin'`
   *
   * Static + pure so it can be unit-tested without an emitter
   * instance. Exported via `ToolCallEmitter.resolveToolProvenance`.
   */
  static resolveToolProvenance(
    toolName: string,
    subagentMeta?: SubagentMeta,
  ): { provenance: 'builtin' | 'mcp' | 'subagent'; serverId?: string } {
    if (subagentMeta !== undefined) {
      return { provenance: 'subagent' };
    }
    if (toolName.startsWith('mcp__')) {
      // mcp__<serverName>__<toolName> — split is "__", not single "_",
      // so server / tool segments can contain underscores. Require
      // both a non-empty server segment and at least one segment past
      // it; malformed names fall through to 'builtin' rather than
      // stamping an empty/garbage serverId.
      const parts = toolName.split('__');
      if (parts.length >= 3 && parts[1] && parts[1].length > 0) {
        return { provenance: 'mcp', serverId: parts[1] };
      }
    }
    return { provenance: 'builtin' };
  }

  // ==================== Public Utilities ====================

  /**
   * Checks if a tool name is the TodoWriteTool.
   * Exposed for external use in components that need to check this.
   */
  isTodoWriteTool(toolName: string): boolean {
    return toolName === ToolNames.TODO_WRITE;
  }

  /**
   * Checks if a tool name is the ExitPlanModeTool.
   */
  isExitPlanModeTool(toolName: string): boolean {
    return toolName === ToolNames.EXIT_PLAN_MODE;
  }

  /**
   * Checks if a tool name is the EnterPlanModeTool.
   */
  isEnterPlanModeTool(toolName: string): boolean {
    return toolName === ToolNames.ENTER_PLAN_MODE;
  }

  /**
   * Resolves tool metadata from the registry.
   * Falls back to defaults if tool not found or build fails.
   *
   * @param toolName - Name of the tool
   * @param args - Tool call arguments (used to build invocation)
   */
  resolveToolMetadata(
    toolName: string,
    args?: Record<string, unknown>,
  ): ResolvedToolMetadata {
    if (!hasFullSessionContext(this.ctx)) {
      const description =
        typeof args?.['description'] === 'string'
          ? args['description'].trim()
          : '';
      return {
        title: description ? `${toolName}: ${description}` : toolName,
        ...(description ? { titleIsMachine: false } : {}),
        locations: [],
        kind: 'other',
      };
    }
    const toolRegistry = this.ctx.config.getToolRegistry();
    const tool = toolRegistry.getTool(toolName);

    let title = tool?.displayName ?? toolName;
    let titleIsMachine: boolean | undefined;
    let locations: ToolCallLocation[] = [];
    let kind: ToolKind = 'other';

    if (tool && args) {
      try {
        const invocation = tool.build(args);
        title = `${title}: ${invocation.getDescription()}`;
        // Map locations to ensure line is null instead of undefined (for ACP consistency)
        locations = invocation.toolLocations().map((loc) => ({
          path: loc.path,
          line: loc.line ?? null,
        }));
        // Pass tool name to handle special cases like exit_plan_mode -> switch_mode
        kind = this.mapToolKind(tool.kind, toolName);
        if (MACHINE_TITLE_TOOLS.has(toolName)) {
          titleIsMachine = this.isMachineTitleTool(toolName, args);
        }
      } catch {
        // Fallback: use the description arg directly if available
        if (typeof args['description'] === 'string') {
          title = `${title}: ${args['description']}`;
          titleIsMachine = false;
        }
        if (tool.kind) {
          kind = this.mapToolKind(tool.kind, toolName);
        }
      }
    }

    return {
      title,
      locations,
      kind,
      ...(titleIsMachine !== undefined ? { titleIsMachine } : {}),
    };
  }

  isMachineTitleTool(
    toolName: string,
    args?: Record<string, unknown>,
  ): boolean {
    // core appends the model's own prose to a shell description, so that title
    // is not machine text even though the command it decorates is.
    return (
      MACHINE_TITLE_TOOLS.has(toolName) &&
      !(toolName === ToolNames.SHELL && args?.['description'])
    );
  }

  /**
   * Maps core Tool Kind enum to ACP ToolKind string literals.
   *
   * @param kind - The core Kind enum value
   * @param toolName - Optional tool name to handle special cases like exit_plan_mode
   */
  mapToolKind(kind: Kind, toolName?: string): ToolKind {
    // Special case: enter/exit_plan_mode use 'switch_mode' kind per ACP spec
    if (
      toolName &&
      (this.isExitPlanModeTool(toolName) || this.isEnterPlanModeTool(toolName))
    ) {
      return 'switch_mode';
    }
    return KIND_MAP[kind] ?? 'other';
  }
}

export function buildToolResultContentPrefix(
  resultDisplay: unknown,
): ToolCallContent[] {
  if (!isVisionBridgeNoticeDisplay(resultDisplay)) return [];
  return [
    {
      type: 'content',
      content: {
        type: 'text',
        text: sanitizeTerminalText(
          formatVisionBridgeNoticeDisplay(resultDisplay),
        ),
      },
    },
  ];
}
