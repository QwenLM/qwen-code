/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { createAttachmentMessage } from '../../attachments/factory.js';
import {
  ATTACHMENT_TIMEOUT_MS,
  getAttachmentMessages,
} from '../../attachments/get-attachments.js';
import { isContextAttachmentMessage } from '../../attachments/context-messages.js';
import { getEnvironmentAttachments } from '../../attachments/generators/environment-generators.js';
import { getModelAttachments } from '../../attachments/generators/model-generators.js';
import { drainHookOutputAttachments } from '../../attachments/generators/hook-generators.js';
import { getSessionContextAttachments } from '../../attachments/generators/session-context-generators.js';
import { getSkillListingConfigFor } from '../../attachments/generators/skill-generators.js';
import { getDateChangeAttachments } from '../../attachments/generators/system-generators.js';
import {
  getBackgroundTaskStatusAttachments,
  getTaskReminderAttachments,
} from '../../attachments/generators/task-generators.js';
import {
  getContentBlocks,
  isToolUseBlock,
} from '../../compression-v2/message-types.js';
import {
  extractTodosFromHistory,
  getTodoReminderAttachments,
} from '../../attachments/generators/todo-generators.js';
import { withTimeout } from '../../attachments/maybe.js';
import type { SessionContextReason } from '../../attachments/models/session-context-attachment.js';
import {
  restoreToolFileReadState,
  snapshotAttachmentDeltaState,
} from '../../attachments/transcript-state.js';
import type {
  Attachment,
  AttachmentToolUseContext,
} from '../../attachments/types.js';
import { getPostCompactMessages } from '../../compression-v2/compaction-prefix.js';
import { tryReactiveCompact } from '../../compression-v2/reactive-compact.js';
import {
  calculateTokenWarningStateForContextWindow,
  getEffectiveContextWindowSize,
} from '../../compression-v2/thresholds.js';
import { generationFromModelConfig } from '../../config/generation-config.js';
import {
  MAIN_DECLARED_MCP_LATCH_SCOPE,
  formatAgentDeclaredMcpLatchScope,
} from '../../mcp/sessionMcpManager/sessionMcpManager.js';
import type { McpInfo } from '../../mcp/tools/mcp-tool.js';
import type {
  AttachmentMessage,
  Message,
} from '../../protocol/transcript/message.js';
import type { ModelStreamTool } from '../../provider/modelStreamRequest.js';
import type { QueuedCommand } from '../../services/messageQueueManager.js';
import { loadLatestSessionUsage } from '../../services/session-state-usage.js';

import { uiTelemetryService } from '../../services/uiTelemetry.js';
import {
  TASK_UPDATE_TOOL_NAME,
  WRITE_TODOS_TOOL_NAME,
} from '../../tools/tool-names.js';
import {
  cloneFileStateCache,
  snapshotFileModificationTimes,
} from '../../utils/fileStateCache.js';
import { buildModelProjectionOptions } from '../../utils/modelProjectionOptions.js';
import { raceWithAbortSignal } from '../../utils/abort-race.js';
import {
  createRequestTokenAnchor,
  type RequestTokenInput,
} from '../../utils/request-token-count.js';
import { runLogger } from '../../utils/runLogger.js';
import {
  businessInfoContext,
  requestSetIdContext,
} from '../../utils/sessionIdContext.js';
import { getModelVisibleSkillsForTools } from '../../workflows/workflow-skills.js';
import {
  captureParentRequestIdentity,
  type CacheSafeQuerySnapshot,
} from '../../core/cache-safe-query-snapshot.js';
import {
  createCompactRequestResolver,
  type CompressionRequestModel,
} from '../../core/compact-request-resolver.js';
import { logLoopStarted, makeLoopId } from '../../core/query-diagnostics.js';
import { createQueryRequestMessages } from '../../core/query-request-messages.js';
import { resolveTurnBudgetReminders } from '../../core/turn-budget-reminders.js';
import type { QueryEvent } from '../../core/query-event.js';
import type { BeforeInterTurnDrain } from '../../core/query-params.js';
import {
  buildPromptTooLongRecoveryState,
  buildReactiveCompactRecoveryState,
} from '../../core/query-recovery.js';
import {
  createContinuationState,
  getPendingTurnMessages,
  type QueryRuntimeState,
} from '../../core/query-runtime-state.js';
import { PostCompactContextLimitError } from '../../core/query-terminal.js';
import { CompressionStatus } from '../../core/turn-events.js';
import {
  buildStartupMemoryPrefix,
  createStartupMemoryContext,
} from '../../prompts/context-injection.js';
import { getProjectRuleRoots } from '../../utils/projectInstructionBudget.js';
import { isRemoteWorkerMode } from '../../utils/headless.js';
import { yieldToEventLoop } from '../handler-support.js';
import { QODER_PROVIDER_ID } from '../../provider/modelProvider.js';
import type { ModelSelection } from '../../provider/model/modelSelection.js';
import type { LlmFailureKind } from '../events.js';
import type {
  PreparedRequest,
  QueryModelState,
  QueryRound,
  QueryState,
} from '../state.js';
import {
  buildInterTurnExternalContext,
  drainMidTurnQueue,
  getConsumedMidTurnCommands,
  prepareRequestConversation,
  removeConsumedMidTurnCommands,
  runInFlightDrainBatch,
} from './request-preparation-helpers.js';

/** What a round needs from its handler; the handler owns cancellation and delivery. */
export interface LlmRoundContext {
  readonly state: QueryState;
  readonly round: QueryRound;
  readonly signal: AbortSignal;
  emit(event: QueryEvent): void;
}

/** Everything inference needs; computed once per request. */
export interface AssembledRequest {
  modelRequestId: string;
  responseGroupId: string;
  canonicalModelKey: string;
  model: QueryModelState;
  toolSchemas: ModelStreamTool[];
  conversation: ReturnType<typeof prepareRequestConversation>;
  projectionOptions: ReturnType<typeof buildModelProjectionOptions>;
  capturedMcpIdentities: Map<string, McpInfo>;
  requestSnapshot: CacheSafeQuerySnapshot;
  /** Shared with PreparedRequest; inference records the exact routing it sends. */
  parentTurn?: CacheSafeQuerySnapshot['completedTurn'];
  completeRequestTokenAnchor: ReturnType<typeof createRequestTokenAnchor>;
  loopId: string;
  extraHeaders?: Record<string, string>;
  /** 进入实际推理调用时正式提交直注 MCP 工具锁存；发送前取消或准备失败不建基线。 */
  commitDeclaredMcpLatch?: () => void;
  /** 若请求在进入实际推理调用前终止或失败，回滚组装阶段的预锁存。 */
  cancelDeclaredMcpLatch?: () => void;
}

export type PreparationResult =
  | { kind: 'ready'; prepared: PreparedRequest; request: AssembledRequest }
  | {
      kind: 'stopped';
      failure: LlmFailureKind;
      prepared: PreparedRequest;
      error?: unknown;
    };

export function resolveThinkingBudget(
  model: Pick<QueryModelState, 'resolution'>,
): number | undefined {
  const reasoning = model.resolution.config.reasoning;
  if (
    reasoning?.effort === 'none' ||
    reasoning?.thinking?.type === 'disabled'
  ) {
    return 0;
  }
  return reasoning?.thinking?.type === 'enabled'
    ? reasoning.thinking.budgetTokens
    : undefined;
}

export function resolveEffectiveContextWindow(
  state: QueryState,
  model: Pick<QueryModelState, 'resolution'>,
): number | undefined {
  return (
    model.resolution.config.context?.contextWindow ??
    state.input.config.getEffectiveContextWindow?.(model.resolution.model)
  );
}

export function servesCustomProvider(
  model: Pick<QueryModelState, 'resolution'>,
): boolean {
  return model.resolution.model.source !== QODER_PROVIDER_ID;
}

export async function getToolSchemas(
  state: QueryState,
  modelKey: string,
): Promise<ModelStreamTool[]> {
  const pending = state.input.params.toolRegistry?.getSchema(modelKey);
  return pending ? raceWithAbortSignal(pending, state.control.toolSignal) : [];
}

export async function prepareMainModelRequest(
  state: QueryState,
  selection: ModelSelection,
  signal: AbortSignal,
): Promise<void> {
  const { config, params, selectInput } = state.input;
  if (params.isSubagent || selectInput.purpose !== 'main') return;
  await config.preparePendingSessionTools?.(signal, 'request');
  await raceWithAbortSignal(
    config.prepareMainModelRequest?.(selection, signal) ?? Promise.resolve(),
    signal,
  );
  signal.throwIfAborted();
}

function subagentAgentId(state: QueryState): string | undefined {
  const options = state.input.params;
  return options.isSubagent ? (options.agentId ?? options.promptId) : undefined;
}

function resolveDeclaredMcpLatchScope(state: QueryState): string | undefined {
  const { params, selectInput } = state.input;
  if (!params.isSubagent) {
    return selectInput.purpose === 'main'
      ? MAIN_DECLARED_MCP_LATCH_SCOPE
      : undefined;
  }
  if (params.toolRegistry?.hasSchemaOverride?.()) {
    return undefined;
  }
  const existingScope = params.toolRegistry?.getLatchScopeId?.();
  if (existingScope) return existingScope;
  const agentId = subagentAgentId(state);
  return agentId ? formatAgentDeclaredMcpLatchScope(agentId) : undefined;
}

/** Mutable working copy; reported back to Conversation, never written to state. */
interface PreparationWork {
  runtime: QueryRuntimeState;
  model?: QueryModelState;
  sessionContextReason: SessionContextReason;
  interTurnRequestId?: string;
}

function preparedFrom(
  ctx: LlmRoundContext,
  work: PreparationWork,
  extra: Partial<PreparedRequest> = {},
): PreparedRequest {
  return {
    runtime: work.runtime,
    model: work.model,
    sessionContextReason: work.sessionContextReason,
    requestSent: false,
    nextTurnCount: work.runtime.turnCount + 1,
    iterationStartMs: Date.now(),
    toolSchemas: [],
    requestPrefixMessages: [],
    hasPendingUserMessage: false,
    ...extra,
  };
}

export async function prepareRequest(
  ctx: LlmRoundContext,
): Promise<PreparationResult> {
  const { state, round, signal } = ctx;
  const { input } = state;
  const options = input.params;
  const work: PreparationWork = {
    runtime: state.runtime,
    model: state.model,
    sessionContextReason: state.sessionContextReason,
  };

  if (!work.model) await selectInitialModel(ctx, work);
  if (round.reason === 'reactive_compact') {
    const recovered = await runReactiveCompact(ctx, work);
    if (!recovered) {
      return {
        kind: 'stopped',
        prepared: preparedFrom(ctx, work),
        ...(signal.aborted
          ? { failure: 'aborted_before_request' }
          : { failure: 'reactive_compact_failed', error: round.cause }),
      };
    }
  }
  if (round.reason === 'tool_results' && options.attachmentCtx) {
    const beforeDrain = input.config.beforeInterTurnDrain;
    if (beforeDrain) await runBeforeInterTurnDrain(ctx, beforeDrain);
    // A cancel during the hook stops below, before the queue is read.
    if (!beforeDrain || !signal.aborted) {
      await injectInterTurnAttachments(ctx, work, options.attachmentCtx);
    }
  }

  options.requestPreparationTiming?.turn.phase('request_prepare');
  if (signal.aborted) {
    return {
      kind: 'stopped',
      failure: 'aborted_before_request',
      prepared: preparedFrom(ctx, work),
    };
  }
  return assembleRequest(ctx, work);
}

/** Never throws: a failing hook must not fail the turn, and a cancel ends the wait. */
async function runBeforeInterTurnDrain(
  { state, signal }: LlmRoundContext,
  beforeDrain: BeforeInterTurnDrain,
): Promise<void> {
  if (signal.aborted) return;
  const { params, sessionId } = state.input;
  const isSubagent = params.isSubagent === true;
  try {
    await raceWithAbortSignal(
      beforeDrain({
        sessionId,
        isSubagent,
        ...(isSubagent && params.agentId ? { agentId: params.agentId } : {}),
        signal,
      }),
      signal,
    );
  } catch (error) {
    if (signal.aborted) return;
    runLogger.warn('[AgentLoop] beforeInterTurnDrain failed:', error);
  }
}

async function selectInitialModel(
  ctx: LlmRoundContext,
  work: PreparationWork,
): Promise<void> {
  const { state, signal } = ctx;
  const { input } = state;
  const options = input.params;
  const { config, selectInput } = input;
  if (!config.hasModelProviderManager()) {
    throw new Error('A session ModelProvider is required for inference.');
  }
  const manager = config.getModelProviderManager();
  const selectionRevision = options.onCacheSafeSnapshot
    ? manager.getContextUsageSelectionRevision()
    : undefined;
  const selected = await manager.select({
    ...selectInput,
    ...(selectInput.purpose === 'compact'
      ? { compactSelection: options.compactSelection }
      : {}),
    signal,
    request: {
      sessionId: input.sessionId,
      turnIndex: state.requestIndex,
      agentId: subagentAgentId(state),
      agentType: options.isSubagent ? options.agentType : undefined,
      cumulativeUsage: state.usage,
    },
  });
  const resolution = { model: selected.model, config: selected.config };
  signal.throwIfAborted();
  const contextWindowSelection =
    selectionRevision !== undefined &&
    selectionRevision === manager.getContextUsageSelectionRevision()
      ? {
          revision: selectionRevision,
          contextWindow: config.getEffectiveContextWindow(resolution.model),
        }
      : undefined;
  await prepareMainModelRequest(state, resolution, signal);
  let systemPrompt = options.systemPrompt;
  let promptResult;
  if (options.resolveSystemPrompt) {
    promptResult = await options.resolveSystemPrompt(
      resolution.model.key,
      resolution.model,
    );
    systemPrompt = promptResult.blocks;
  }
  const base = { resolution };
  const thinkingBudget = resolveThinkingBudget(base);
  const maxOutputTokens = resolution.config.context?.maxOutputTokens;
  work.model = {
    resolution,
    requestMessages: createQueryRequestMessages(
      await resolveTurnBudgetReminders({
        model: resolution.model,
        purpose: selectInput.purpose,
        isSubagent: options.isSubagent,
        maxTurns: options.maxTurns,
        signal,
      }),
    ),
    key: resolution.model.key,
    systemPrompt,
    promptResult,
    policyLabels: selected.policy
      ? selected.policy.labels
      : options.policyLabels,
    selectionSource: selected.reusedSelection
      ? 'current'
      : selected.policy?.overridden
        ? 'sdk-policy'
        : 'fixed',
    thinkingBudget,
    contextWindow: resolveEffectiveContextWindow(state, base),
    contextWindowSelection,
    initialThinkingBudget: thinkingBudget,
  };
  ctx.round.selection = work.model;
  input.queryEndState.model = resolution.model.key;
  // The runtime starts from the selected output limit.
  work.runtime = { ...work.runtime, maxOutputTokensOverride: maxOutputTokens };
  // The run starts once a model is selected, before its first request.
  const { trigger } = input.turn.runStart({
    taskId: state.lifecycle!.requestSetId,
    promptText: input.promptText,
    isSubagent: options.isSubagent === true,
    isWorkflow: Boolean(options.workflowTelemetry),
    isRemoteWorker: isRemoteWorkerMode(),
    trigger: options.taskTrigger,
  });
  ctx.round.taskTrigger = trigger;
}

function compactParentFor(model: QueryModelState): CompressionRequestModel {
  return {
    modelResolution: model.resolution,
    model: model.key,
    source: model.selectionSource,
    policyLabels: model.policyLabels,
    reasoningEffort: model.resolution.config.reasoning?.effort,
    generation: generationFromModelConfig(model.resolution.config),
    contextWindow: model.contextWindow,
  };
}

function recordCompaction(state: QueryState, iterationIndex: number): void {
  const telemetry = state.input.compressionTelemetry;
  state.input.taskTelemetry.compactionCount++;
  telemetry.compactSeq++;
  telemetry.lastCompactIterationIndex = iterationIndex;
  telemetry.pendingPostCompactSeq = telemetry.compactSeq;
}

/** Lets the host consume prior outputs before compaction mutates its history; false if aborted meanwhile. */
async function hostCaughtUpBeforeCompaction(
  ctx: LlmRoundContext,
): Promise<boolean> {
  const { state, signal } = ctx;
  if (!state.input.params.onCompressionCompleted) return true;
  await state.control.drainOutputs?.();
  return !signal.aborted;
}

async function runReactiveCompact(
  ctx: LlmRoundContext,
  work: PreparationWork,
): Promise<boolean> {
  const { state, signal } = ctx;
  const { input } = state;
  const options = input.params;
  const model = work.model!;
  const compressionPipeline = options.compressionPipeline!;
  const reactiveCompactParent = compactParentFor(model);
  const resolveReactiveCompactRequest = createCompactRequestResolver({
    config: input.config,
    parent: reactiveCompactParent,
    isSubagent: options.isSubagent,
    signal,
    sessionId: input.sessionId,
    turnIndex: state.requestIndex,
    agentId: subagentAgentId(state),
    agentType: options.isSubagent ? options.agentType : undefined,
    cumulativeUsage: state.usage,
    logLabel: '[AgentLoop] reactive compact resolve',
  });
  // The rejected request is already committed. The fork keeps unanswered
  // input in the preserved segment so it also survives transcript replay.
  const reactiveResult = await tryReactiveCompact({
    history: work.runtime.messages,
    compressionPipeline,
    compressOptions: {
      promptId: options.promptId,
      rootSessionId: input.sessionId,
      modelResolution: reactiveCompactParent.modelResolution,
      resolveCompactSelection: async () => {
        const request = await resolveReactiveCompactRequest();
        return {
          selection: request.modelResolution,
          policyLabels: request.policyLabels,
          source: request.source,
        };
      },
      config: input.config,
      autoCompactTracking: work.runtime.autoCompactTracking,
      systemPrompt: model.systemPrompt,
      tools: options.toolRegistry
        ? await getToolSchemas(state, model.key)
        : undefined,
      ...(options.customContext !== undefined
        ? { customContext: options.customContext }
        : {}),
      abortSignal: signal,
      parentRequestSetId: options.parentRequestSetId,
      parentBusinessInfo: options.parentBusinessInfo,
      projectionOptions: buildModelProjectionOptions(
        input.config,
        model.key,
        model.resolution,
      ),
      sessionStateStore: options.sessionStateStore,
      requestPrefixMessages: state.lastRequestPrefixMessages,
      telemetryCtx: input.compressionTelemetry,
    },
  });
  if (signal.aborted || reactiveResult === 'blocked') return false;
  if (!reactiveResult?.newHistory) {
    const truncated = buildPromptTooLongRecoveryState({
      state: work.runtime,
      error: ctx.round.cause,
    });
    if (!truncated) return false;
    work.runtime = { ...truncated, hasAttemptedReactiveCompact: true };
    runLogger.debug(
      '[AgentLoop] PTL: reactive compact failed, retrying with truncated history',
    );
    return true;
  }

  if (!(await hostCaughtUpBeforeCompaction(ctx))) return false;

  work.sessionContextReason = 'compaction';
  recordCompaction(state, state.requestIndex);
  runLogger.debug(
    `[AgentLoop] PTL: reactive compact succeeded, retrying with compacted history`,
  );
  let newHistory: readonly Message[] = reactiveResult.newHistory;
  if (options.onCompressionCompleted) {
    newHistory = await options.onCompressionCompleted(
      work.runtime.messages,
      newHistory,
    );
  }
  for (const message of getPostCompactMessages(
    work.runtime.messages,
    newHistory,
  )) {
    ctx.emit(message);
  }
  work.runtime = {
    ...buildReactiveCompactRecoveryState({ state: work.runtime, newHistory }),
    ...(!options.isSubagent
      ? {
          startupMemoryContext:
            createStartupMemoryContext(input.config) ??
            work.runtime.startupMemoryContext,
        }
      : {}),
  };
  const postCompactContextMessages = await getPostCompactContextMessages(
    ctx,
    work,
    work.runtime.messages,
  );
  for (const message of postCompactContextMessages) ctx.emit(message);
  if (postCompactContextMessages.length > 0) {
    work.runtime = {
      ...work.runtime,
      messages: [...work.runtime.messages, ...postCompactContextMessages],
    };
  }
  return true;
}

// Context announcements are best effort; only an abort stops the request.
async function toContextMessages(
  ctx: LlmRoundContext,
  label: string,
  collect: (ctx: AttachmentToolUseContext) => Promise<readonly Attachment[]>,
): Promise<AttachmentMessage[]> {
  const attachmentCtx = ctx.state.input.params.attachmentCtx;
  if (!attachmentCtx) return [];
  try {
    return (await collect(attachmentCtx)).map(createAttachmentMessage);
  } catch (error) {
    ctx.signal.throwIfAborted();
    runLogger.warn(`[AgentLoop] Failed to ${label}:`, error);
    return [];
  }
}

function getEnvironmentMessages(
  ctx: LlmRoundContext,
  history: readonly Message[],
) {
  return toContextMessages(ctx, 'announce the environment', (attachmentCtx) =>
    getEnvironmentAttachments(attachmentCtx, history),
  );
}

function getDateChangeMessages(
  ctx: LlmRoundContext,
  history: readonly Message[],
) {
  return toContextMessages(ctx, 'announce the current date', (attachmentCtx) =>
    getDateChangeAttachments(attachmentCtx, history),
  );
}

// The resolved model of this request; a later change is re-announced.
function getModelMessages(
  ctx: LlmRoundContext,
  work: PreparationWork,
  history: readonly Message[],
) {
  const model = work.model?.resolution.model;
  return toContextMessages(ctx, 'announce the model', async () =>
    model &&
    ctx.state.input.config.getSessionState().modelIdentityAttachmentEnabled
      ? getModelAttachments(model, history)
      : [],
  );
}

async function getContextAnnouncementMessages(
  ctx: LlmRoundContext,
  work: PreparationWork,
  history: readonly Message[],
): Promise<AttachmentMessage[]> {
  return (
    await Promise.all([
      getEnvironmentMessages(ctx, history),
      getModelMessages(ctx, work, history),
      getDateChangeMessages(ctx, history),
    ])
  ).flat();
}

function getSessionContextMessages(
  ctx: LlmRoundContext,
  work: PreparationWork,
  history: readonly Message[],
) {
  const options = ctx.state.input.params;
  return toContextMessages(
    ctx,
    'collect the session context',
    async (attachmentCtx) => {
      const promptResult = work.model?.promptResult;
      const hasCustomSystemPrompt = promptResult
        ? promptResult.source === 'custom' || promptResult.source === 'override'
        : options.config?.getCustomSystemPrompt?.() !== undefined;
      return getSessionContextAttachments(attachmentCtx, history, {
        sessionId: options.sessionId,
        isSubagent: options.isSubagent,
        sessionContext: await options.resolveSessionContext?.(),
        reason: work.sessionContextReason,
        isAuxiliary:
          options.preProjectedMessages !== undefined && !options.isSubagent,
        omitGitStatus:
          options.omitGitStatus ||
          (!options.isSubagent && hasCustomSystemPrompt),
        signal: ctx.signal,
      });
    },
  );
}

async function getPostCompactContextMessages(
  ctx: LlmRoundContext,
  work: PreparationWork,
  history: readonly Message[],
): Promise<AttachmentMessage[]> {
  // Hosts with onCompressionCompleted already snapshot background tasks inside
  // finalizePostCompact. Independent subagent loops have no such callback.
  const { input } = ctx.state;
  const attachmentCtx = input.params.attachmentCtx;
  let statusMessages: AttachmentMessage[] = [];
  if (
    !input.params.onCompressionCompleted &&
    attachmentCtx &&
    input.config.taskRegistry &&
    work.model
  ) {
    try {
      const names = new Set(
        (await getToolSchemas(ctx.state, work.model.key)).map(
          (tool) => tool.name,
        ),
      );
      const statuses = getBackgroundTaskStatusAttachments(
        input.config,
        attachmentCtx,
        { hasToolEnabled: (name) => names.has(name) },
      );
      if (statuses.length > 0) {
        const last = history.at(-1);
        if (
          last?.type === 'assistant' &&
          getContentBlocks(last).some(isToolUseBlock)
        ) {
          (attachmentCtx.pendingPostCompactDeltaAttachments ??= []).push(
            ...statuses,
          );
        } else {
          statusMessages = statuses.map(createAttachmentMessage);
        }
      }
    } catch (error) {
      runLogger.warn(
        '[AgentLoop] Failed to snapshot background task status:',
        error,
      );
    }
  }
  return [
    ...(await getContextAnnouncementMessages(ctx, work, history)),
    ...statusMessages,
  ];
}

/**
 * Inter-turn attachment injection, before the next request:
 *   A — mid-turn drain of queued prompts and task-notifications
 *   B — changed files, hook outputs, etc.
 *   C — memory prefetch results
 *   D — skill discovery prefetch
 * Slash commands are never drained mid-turn; the main thread drains commands
 * without `targetAgentId`, a subagent those addressed to its `agentId`.
 */
async function injectInterTurnAttachments(
  ctx: LlmRoundContext,
  work: PreparationWork,
  attachmentCtx: AttachmentToolUseContext,
): Promise<void> {
  const { state, signal } = ctx;
  const { input } = state;
  const options = input.params;
  const model = work.model!;
  const isSubagent = options.isSubagent;
  const loopId = makeLoopId(options.promptId, state.requestIndex);
  const nextMessages: Message[] = [...work.runtime.messages];

  let midTurnCommands: QueuedCommand[] = drainMidTurnQueue({
    isSubagent: isSubagent === true,
    subagentAgentId: options.agentId,
    sessionId: input.sessionId,
  });
  const consumedMidTurnCommands = getConsumedMidTurnCommands(midTurnCommands);
  const nextRequestId = randomUUID();
  work.interTurnRequestId = nextRequestId;

  const restoreInterTurnDeltaState =
    snapshotAttachmentDeltaState(attachmentCtx);
  let interTurnAttachments: Awaited<ReturnType<typeof getAttachmentMessages>> =
    [];
  const deliveredInterTurnAttachments = new Set<
    (typeof interTurnAttachments)[number]
  >();
  let attachmentsDelivered = false;
  try {
    const loadInterTurnAttachments = async () => {
      const declaredTools = await getToolSchemas(state, model.key);
      const modelVisibleToolNames = new Set(
        declaredTools.map((tool) => tool.name),
      );
      const isTaskUpdateToolEnabled = modelVisibleToolNames.has(
        TASK_UPDATE_TOOL_NAME,
      );
      const skills = getModelVisibleSkillsForTools(
        input.config,
        [...modelVisibleToolNames],
        { isMainSession: isSubagent !== true },
      );
      return getAttachmentMessages(
        null, // input=null → inter-turn mode; @mention processing skipped
        attachmentCtx,
        midTurnCommands,
        skills,
        {
          isInitialTurn: false,
          isMainThread: isSubagent !== true,
          isTodoToolEnabled: modelVisibleToolNames.has(WRITE_TODOS_TOOL_NAME),
          isTaskUpdateToolEnabled,
          taskStore:
            isTaskUpdateToolEnabled && input.config.isTasksEnabled()
              ? input.config.getTaskStore()
              : undefined,
          skillListingConfig: await getSkillListingConfigFor(
            skills,
            input.config,
            {
              model: model.key,
              modelEntry: model.resolution.model,
              contextWindowTokens: model.contextWindow,
            },
          ),
          // Queued pasted images must be resized/uploaded exactly like the
          // idle submit path; otherwise they leave as huge inline base64.
          imagePreparation: { config: input.config, modelKey: model.key },
          signal,
          diagnostics: {
            sessionId: input.sessionId,
            turnId: options.promptId,
            loopId,
            phase: 'inter_turn',
          },
        },
        /* externalContext */ buildInterTurnExternalContext(
          input.config,
          options.attachmentToolRegistry,
          model.key,
          declaredTools,
        ),
        // Subagents keep plan state in their isolated scheduler context.
        // Never leak the parent session's PlanStateManager into their prompts.
        isSubagent === true ? undefined : input.config.planStateManager,
        nextMessages,
      );
    };
    const inFlightBatchResult = await runInFlightDrainBatch(
      consumedMidTurnCommands,
      loadInterTurnAttachments,
    );
    interTurnAttachments = inFlightBatchResult.value;
    if (inFlightBatchResult.dropConsumedBatch) {
      const droppedUuids = new Set(
        consumedMidTurnCommands.flatMap((command) =>
          command.uuid ? [command.uuid] : [],
        ),
      );
      midTurnCommands = midTurnCommands.filter(
        (command) => !consumedMidTurnCommands.includes(command),
      );
      interTurnAttachments = interTurnAttachments.filter((message) => {
        if (message.type !== 'attachment') return true;
        const sourceUuid = (
          message.attachment as unknown as Record<string, unknown>
        )['source_uuid'];
        return typeof sourceUuid !== 'string' || !droppedUuids.has(sourceUuid);
      });
      for (const commandUuid of droppedUuids) {
        ctx.emit({
          type: 'command_lifecycle',
          uuid: commandUuid,
          state: 'cancelled',
        });
      }
    }
    // Delivery is final once published; there is no consumer acknowledgement.
    for (const attachmentMsg of interTurnAttachments) {
      ctx.emit(attachmentMsg);
      deliveredInterTurnAttachments.add(attachmentMsg);
      nextMessages.push(attachmentMsg);
    }
    attachmentsDelivered = true;
  } finally {
    if (!attachmentsDelivered) {
      restoreInterTurnDeltaState(
        interTurnAttachments.filter(
          (message) =>
            deliveredInterTurnAttachments.has(message) ||
            options.isAttachmentCommitted?.(message) === true,
        ),
      );
    }
  }
  const startedMidTurnCommands = removeConsumedMidTurnCommands(midTurnCommands);
  input.taskTelemetry.recordCommands(startedMidTurnCommands);
  for (const command of startedMidTurnCommands) {
    if (command.uuid) {
      ctx.emit({
        type: 'command_lifecycle',
        uuid: command.uuid,
        state: 'started',
      });
    }
  }
  work.runtime = {
    ...work.runtime,
    messages: nextMessages,
    stopHookActive:
      work.runtime.stopHookActive ||
      midTurnCommands.some(
        (cmd) => cmd.commandMode === 'task-notification' && cmd.stopHookActive,
      ),
  };
}

async function getInitialProgressReminders(
  { state, signal }: LlmRoundContext,
  messages: readonly Message[],
  toolSchemas: readonly ModelStreamTool[],
): Promise<Attachment[]> {
  const { config, params } = state.input;
  const todoReminders = getTodoReminderAttachments(
    messages,
    toolSchemas.some((tool) => tool.name === WRITE_TODOS_TOOL_NAME),
    params.attachmentCtx?.lastKnownTodos,
  );
  if (
    !toolSchemas.some((tool) => tool.name === TASK_UPDATE_TOOL_NAME) ||
    !config.isTasksEnabled()
  ) {
    return todoReminders;
  }
  const taskReminders = await raceWithAbortSignal(
    withTimeout(
      'getTaskReminderAttachments',
      async () =>
        getTaskReminderAttachments(messages, config.getTaskStore(), true),
      ATTACHMENT_TIMEOUT_MS,
    ),
    signal,
  );
  return [...todoReminders, ...taskReminders];
}

async function assembleRequest(
  ctx: LlmRoundContext,
  work: PreparationWork,
): Promise<PreparationResult> {
  const { state, round, signal } = ctx;
  const { input } = state;
  const options = input.params;
  const { config } = input;
  const manager = config.getModelProviderManager();
  const selectInput = input.selectInput;
  const lifecycle = state.lifecycle!;
  const isSubagent = options.isSubagent;
  const sid = input.sessionId;
  const promptId = options.promptId;
  const model = { ...work.model! };
  work.model = model;

  // 输出升级重试也通过 select；推理与缓存快照只消费最终配置。
  const escalation = work.runtime.outputTokenEscalation;
  const requestedOutputTokens =
    escalation?.modelKey === model.resolution.model.key
      ? escalation.limit
      : work.runtime.maxOutputTokensOverride;
  if (
    requestedOutputTokens !== undefined &&
    requestedOutputTokens !== model.resolution.config.context?.maxOutputTokens
  ) {
    model.resolution = await raceWithAbortSignal(
      manager.select({
        purpose: selectInput.purpose,
        overrideSelection: selectInput.overrideSelection,
        ...(selectInput.workdirs ? { workdirs: selectInput.workdirs } : {}),
        modelResolution: model.resolution,
        adjustment: {
          kind: 'output-limit',
          maxOutputTokens: requestedOutputTokens,
        },
        request: {
          sessionId: sid,
          turnIndex: state.requestIndex,
          agentId: subagentAgentId(state),
        },
        signal,
      }),
      signal,
    );
  }
  const iterationReasoningEffort = model.resolution.config.reasoning?.effort;
  const iterationGeneration = generationFromModelConfig(
    model.resolution.config,
  );
  const modelProjectionOptions = buildModelProjectionOptions(
    config,
    model.key,
    model.resolution,
  );

  // Direct subagent starts and history-only resumes bypass input processing.
  // Check the retained announcements before accounting for the next request;
  // a candidate advances the baseline only once it enters durable history.
  const contextMessages = await getContextAnnouncementMessages(
    ctx,
    work,
    work.runtime.messages,
  );
  if (contextMessages.length > 0) {
    for (const message of contextMessages) ctx.emit(message);
    work.runtime = {
      ...work.runtime,
      messages: [...work.runtime.messages, ...contextMessages],
    };
  }

  // Materialize every request-only message before compression accounting.
  // The durable pending user turn, startup context and hook output must count
  // toward the threshold, but none of them may enter the compressible history
  // or be folded into the compact summary.
  const declaredMcpLatchScope = resolveDeclaredMcpLatchScope(state);
  if (declaredMcpLatchScope) {
    state.input.params.toolRegistry?.ensureLatchScopeId?.(
      declaredMcpLatchScope,
    );
  }
  const pendingDeclaredMcpLatch = declaredMcpLatchScope
    ? config
        .getSessionMcpManager?.()
        ?.prepareDeclaredMcpToolsLatch?.(
          declaredMcpLatchScope,
          state.input.params.toolRegistry,
        )
    : undefined;
  let handoffDeclaredMcpLatch = false;
  try {
  const toolSchemas = await getToolSchemas(state, model.key);
  const initialProgressReminders =
    !state.model &&
    !isSubagent &&
    selectInput.purpose === 'main' &&
    options.attachmentCtx
      ? await getInitialProgressReminders(
          ctx,
          work.runtime.messages,
          toolSchemas,
        )
      : undefined;
  const durablePendingTurnMessages = getPendingTurnMessages(work.runtime);
  // Hooks (including completed async hooks from HookSystem and AgentTeam
  // mailbox via drainTeammateMailbox) may finish after the initial state has
  // been materialized. Feed them into requestMessages.prepare() so they are
  // included in this iteration's threshold input, retained across retries, and
  // persisted uniformly by requestMessages.commit().
  const attachmentCtx = options.attachmentCtx;
  const lateHookAttachments = attachmentCtx
    ? drainHookOutputAttachments(attachmentCtx, config)
    : [];
  const { newMessages, pendingTurnMessages } = model.requestMessages.prepare(
    work.runtime,
    initialProgressReminders,
    lateHookAttachments,
  );
  for (const message of newMessages) ctx.emit(message);

  // 普通历史与 fork 前缀共用准备入口；压缩后只替换 state，再调用同一入口。
  const prepareConversation = (
    latestUsage?: RequestTokenInput['latestUsage'],
  ) =>
    prepareRequestConversation({
      state: work.runtime,
      pendingTurnMessages,
      workingDirectory: attachmentCtx?.cwd ?? config?.getTargetDir?.(),
      projectRuleRoots:
        getProjectRuleRoots(work.runtime.startupMemoryContext) ??
        config?.getMemoryContextManager?.()?.getProjectRuleRoots?.(),
      startupMemoryPrefix:
        work.runtime.startupMemoryContext === undefined
          ? input.startupMemoryPrefix
          : buildStartupMemoryPrefix(work.runtime.startupMemoryContext),
      model: model.key,
      systemPrompt: model.systemPrompt,
      tools: toolSchemas,
      projectionOptions: modelProjectionOptions,
      latestUsage,
    });
  let latestUsage: RequestTokenInput['latestUsage'] =
    await loadLatestSessionUsage(options.sessionStateStore).catch(() => null);
  let conversation = prepareConversation(latestUsage);
  const compressionPipeline = options.compressionPipeline;
  // Check the exact next request before dispatch. Compaction receives the
  // same count as the capacity guard unless it changes the request history.
  if (compressionPipeline) {
    input.compressionTelemetry.currentIterationIndex = state.requestIndex;
    // The pending user turn is excluded so the fork-compact summarizer never
    // folds an unsent prompt or its input attachments into the summary. The
    // complete turn still counts toward the threshold.
    const compressionInput = conversation.history;
    const compactParent = compactParentFor(model);
    const resolveCompactRequest = createCompactRequestResolver({
      config,
      parent: compactParent,
      isSubagent,
      signal,
      sessionId: sid,
      turnIndex: state.requestIndex,
      agentId: subagentAgentId(state),
      agentType: isSubagent ? options.agentType : undefined,
      cumulativeUsage: state.usage,
      logLabel: '[AgentLoop] compact resolve',
    });
    // forkedAgent calls inside the pipeline (e.g. memory-fork) inherit the
    // parent requestSetId / businessInfo through AsyncLocalStorage.
    const result = await requestSetIdContext.run(lifecycle.requestSetId, () =>
      businessInfoContext.run(lifecycle.businessInfo, () =>
        compressionPipeline.compress(compressionInput, {
          promptId,
          force: false,
          rootSessionId: sid,
          trigger: 'auto',
          autoCompactTracking: work.runtime.autoCompactTracking,
          modelResolution: compactParent.modelResolution,
          resolveCompactSelection: async () => {
            const request = await resolveCompactRequest();
            return {
              selection: request.modelResolution,
              policyLabels: request.policyLabels,
              source: request.source,
            };
          },
          config,
          systemPrompt: model.systemPrompt,
          tools: toolSchemas,
          ...(options.customContext !== undefined
            ? { customContext: options.customContext }
            : {}),
          abortSignal: signal,
          parentRequestSetId: lifecycle.requestSetId,
          parentBusinessInfo: lifecycle.businessInfo,
          projectionOptions: modelProjectionOptions,
          requestTokenCount: conversation.tokenCount,
          sessionStateStore: options.sessionStateStore,
          pendingTurnForThreshold:
            pendingTurnMessages.length > 0 ? pendingTurnMessages : undefined,
          requestPrefixMessages: conversation.prefixMessages,
          telemetryCtx: input.compressionTelemetry,
        }),
      ),
    );

    if (result.newHistory) {
      if (!(await hostCaughtUpBeforeCompaction(ctx))) {
        return {
          kind: 'stopped',
          failure: 'aborted_before_request',
          prepared: preparedFrom(ctx, work),
        };
      }
      work.sessionContextReason = 'compaction';
      const fileReadState = state.toolUseContext.fileReadState;
      const priorFileMtimes =
        options.onCompressionCompleted && fileReadState
          ? snapshotFileModificationTimes(fileReadState)
          : undefined;
      if (fileReadState)
        restoreToolFileReadState(
          fileReadState,
          result.newHistory,
          attachmentCtx?.cwd ??
            options.workdirs?.[0] ??
            config.getTargetDir() ??
            process.cwd(),
        );
      recordCompaction(state, state.requestIndex);
      // Save lastKnownTodos before the pre-compaction history is discarded,
      // in case finalizePostCompact (inside onCompressionCompleted) throws.
      if (attachmentCtx) {
        attachmentCtx.lastKnownTodos =
          extractTodosFromHistory(compressionInput);
      }

      let compressed: Message[] = result.newHistory;
      if (options.onCompressionCompleted) {
        const onCompressionCompleted = options.onCompressionCompleted;
        try {
          const extended = await requestSetIdContext.run(
            lifecycle.requestSetId,
            () =>
              businessInfoContext.run(lifecycle.businessInfo, () =>
                onCompressionCompleted(
                  compressionInput,
                  compressed,
                  priorFileMtimes,
                ),
              ),
          );
          compressed = [...extended] as Message[];
        } catch (err) {
          runLogger.warn('[query] onCompressionCompleted error:', err);
        }
      }

      for (const message of getPostCompactMessages(
        compressionInput,
        compressed,
      )) {
        ctx.emit(message);
      }

      const messagesAfterCompression = durablePendingTurnMessages
        ? [...compressed, ...durablePendingTurnMessages]
        : compressed;
      const postCompactContextMessages = await getPostCompactContextMessages(
        ctx,
        work,
        messagesAfterCompression,
      );
      for (const message of postCompactContextMessages) ctx.emit(message);
      const nextMessages = [
        ...messagesAfterCompression,
        ...postCompactContextMessages,
      ];
      if (durablePendingTurnMessages) {
        pendingTurnMessages.push(...postCompactContextMessages);
      }

      work.runtime = createContinuationState(
        work.runtime,
        {
          messages: nextMessages,
          ...(!isSubagent &&
          result.info?.compressionStatus === CompressionStatus.COMPRESSED
            ? {
                startupMemoryContext:
                  createStartupMemoryContext(config) ??
                  work.runtime.startupMemoryContext,
                preProjectedMessages: undefined,
                preProjectedMessageCount: undefined,
                preProjectedProjectInstructionRemainingBytes: undefined,
              }
            : {}),
        },
        { reason: 'next_turn' },
      );
      // 历史已经替换，不复用压缩前的 usage 或投影结果。
      latestUsage = undefined;
      conversation = prepareConversation();
      if (!isSubagent && conversation.tokenCount.tokens > 0) {
        uiTelemetryService.setLastPromptTokenCount(
          conversation.tokenCount.tokens,
        );
      }
    }
  }

  // Git is a snapshot of the retained conversation. Choose it after
  // compaction: collecting before it would preserve an unsent old snapshot
  // with the pending user turn instead of reading the post-compact state.
  const sessionContextMessages = await getSessionContextMessages(
    ctx,
    work,
    work.runtime.messages,
  );
  if (sessionContextMessages.length > 0) {
    for (const message of sessionContextMessages) ctx.emit(message);
    work.runtime = {
      ...work.runtime,
      messages: [...work.runtime.messages, ...sessionContextMessages],
    };
    if (durablePendingTurnMessages) {
      pendingTurnMessages.push(...sessionContextMessages);
    }
    conversation = prepareConversation(latestUsage);
  }

  const modelRequestId =
    work.interTurnRequestId ??
    (round.requestIndex === 1 ? options.initialModelRequestId : undefined) ??
    randomUUID();
  const responseGroupId = randomUUID();
  const baseExtra = {
    modelRequestId,
    responseGroupId,
    toolSchemas,
    projectionOptions: modelProjectionOptions,
    requestPrefixMessages: conversation.prefixMessages,
    hasPendingUserMessage: durablePendingTurnMessages !== undefined,
  };

  // Count once for compression and the fallback capacity check. Keep the
  // provider's prompt-too-long recovery reachable when compaction is installed.
  const automaticContextRecoveryAvailable = compressionPipeline !== undefined;
  if (
    options.querySource === 'tui' &&
    !isSubagent &&
    model.contextWindow !== undefined &&
    !automaticContextRecoveryAvailable
  ) {
    const warningWindow = getEffectiveContextWindowSize(
      model.resolution.model,
      model.contextWindow,
    );
    if (
      calculateTokenWarningStateForContextWindow(
        conversation.tokenCount.tokens,
        warningWindow,
      ).isAtBlockingLimit
    ) {
      return {
        kind: 'stopped',
        failure: 'context_limit',
        prepared: preparedFrom(ctx, work, baseExtra),
        error: new PostCompactContextLimitError(),
      };
    }
  }

  // Let consumers read the preparation messages; one that closed on them
  // stops the query before the request is sent.
  await yieldToEventLoop();
  if (signal.aborted) {
    return {
      kind: 'stopped',
      failure: 'aborted_before_request',
      prepared: preparedFrom(ctx, work, baseExtra),
    };
  }

  work.runtime = model.requestMessages.commit(work.runtime);

  const requestIndex = round.requestIndex;
  const loopId = makeLoopId(promptId, requestIndex);
  const selectedModel = model.resolution.model;
  // 本轮归因固定使用请求模型，后续 Skill 切模只影响下一轮。
  const canonicalModelKey = selectedModel.key;

  // 本次请求捕获的身份同时供执行和历史使用，后续请求重新创建。
  const capturedMcpIdentities = new Map<string, McpInfo>();
  const iterationStartMs = Date.now();
  const nextTurnCount = work.runtime.turnCount + 1;
  logLoopStarted({
    sessionId: sid,
    promptId,
    loopId,
    requestIndex,
    model: canonicalModelKey,
    requestMessageCount: conversation.messages.length,
    requestBaseHistoryLength: conversation.history.length,
    hasPendingUserMessage: durablePendingTurnMessages !== undefined,
    toolSchemaCount: toolSchemas.length,
  });

  round.dispatch = {
    modelRequestId,
    responseGroupId,
    modelKey: model.key,
    modelEntry: selectedModel,
    toolUseContext: {
      ...state.toolUseContext,
      requestId: modelRequestId,
      mcpToolIdentities: capturedMcpIdentities,
      telemetryTaskId: lifecycle.requestSetId,
      telemetryIterationIndex: requestIndex,
      modelDisplayName: selectedModel.displayName,
      modelKey: canonicalModelKey,
      modelEntry: selectedModel,
    },
  };

  // An automatic memory attachment can seed a disk baseline before budget
  // projection. Do not treat a clipped or omitted view as a complete Read.
  for (const filePath of conversation.limitedInstructionPaths) {
    for (const cache of [
      state.toolUseContext.fileReadState,
      attachmentCtx?.readFileState,
    ]) {
      const baseline = cache?.get(filePath);
      if (baseline?.autoInjectedMemory && !baseline.isPartialView) {
        cache?.set(filePath, { ...baseline, isPartialView: true });
      }
    }
  }
  const requestFileReadState =
    options.onCacheSafeSnapshot && state.toolUseContext.fileReadState
      ? cloneFileStateCache(state.toolUseContext.fileReadState)
      : undefined;
  let parentTurn: CacheSafeQuerySnapshot['completedTurn'];
  if (options.onCacheSafeSnapshot && !isSubagent) {
    const requestIdentity = captureParentRequestIdentity(config);
    if (requestIdentity) {
      parentTurn = {
        sessionId: sid,
        ...(options.sourceSessionId
          ? { sourceSessionId: options.sourceSessionId }
          : {}),
        promptId,
        requestSetId: lifecycle.requestSetId,
        requestIdentity,
        predictionIdentity: requestIdentity,
        ...(lifecycle.businessInfo
          ? { businessInfo: lifecycle.businessInfo }
          : {}),
        ...(selectInput.workdirs
          ? { workdirs: [...selectInput.workdirs] }
          : {}),
        ...(options.customContext
          ? { customContext: { ...options.customContext } }
          : {}),
      };
    }
  }
  const requestSnapshot: CacheSafeQuerySnapshot = {
    modelResolution: model.resolution,
    fileReadState: requestFileReadState,
    systemPrompt: model.systemPrompt,
    requestPrefixMessages: [...conversation.prefixMessages],
    contextAttachmentMessages: options.onCacheSafeSnapshot
      ? work.runtime.messages.filter(isContextAttachmentMessage)
      : undefined,
    forkContextMessages: [...conversation.messages],
    projectInstructionRemainingBytes:
      conversation.projectInstructionRemainingBytes,
    model: canonicalModelKey,
    toolSchemas,
    maxOutputTokens: model.resolution.config.context?.maxOutputTokens,
    thinkingBudget: model.thinkingBudget,
    reasoningEffort: iterationReasoningEffort,
    generation: iterationGeneration,
    contextWindow: model.contextWindow,
    contextWindowSelection: model.contextWindowSelection,
  };

  ctx.emit({ type: 'request_start' as const });

  const completeRequestTokenAnchor = createRequestTokenAnchor({
    model: canonicalModelKey,
    messages: [],
    normalizedMessages: conversation.messages,
    systemPrompt: model.systemPrompt,
    tools: toolSchemas,
    projectionOptions: modelProjectionOptions,
  });
  // Streaming tools can fork before the assistant response is complete.
  // Publish the exact request prefix first; append the response after sampling.
  options.onCacheSafeSnapshot?.(requestSnapshot);

  const prepared = preparedFrom(ctx, work, {
    ...baseExtra,
    requestSent: true,
    nextTurnCount,
    iterationStartMs,
    canonicalModelKey,
    requestSnapshot,
    parentTurn,
  });
  handoffDeclaredMcpLatch = true;
  return {
    kind: 'ready',
    prepared,
    request: {
      modelRequestId,
      responseGroupId,
      canonicalModelKey,
      model,
      toolSchemas,
      conversation,
      projectionOptions: modelProjectionOptions,
      capturedMcpIdentities,
      requestSnapshot,
      parentTurn,
      completeRequestTokenAnchor,
      loopId,
      extraHeaders:
        requestIndex === 1 && options.isSubagent !== true
          ? options.extraHeaders
          : undefined,
      commitDeclaredMcpLatch: pendingDeclaredMcpLatch?.commit,
      cancelDeclaredMcpLatch: pendingDeclaredMcpLatch?.cancel,
    },
  };
  } finally {
    if (!handoffDeclaredMcpLatch) {
      pendingDeclaredMcpLatch?.cancel();
    }
  }
}

/** Telemetry for the compaction a request was the first after. */
export function reportPostCompactionTurnIfPending(
  state: QueryState,
  requestIndex: number,
): void {
  const telemetry = state.input.compressionTelemetry;
  if (telemetry.pendingPostCompactSeq <= 0) return;

  telemetry.pendingPostCompactSeq = 0;
}
