/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AgentSideConnection,
  AvailableCommand,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionNotification,
  ToolKind,
} from '@agentclientprotocol/sdk';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import {
  BRAND_PROTOCOL_NAMESPACE,
  CoreEvent,
  coreEvents,
  type Config,
} from '@qwen-code/core';
import {
  buildSessionModesData,
  buildSessionModesDataFromId,
  describeApprovalMode,
  normalizeKernelModeIdToDaemon,
} from './ext/session-approval-mode.js';
import { normalizeModeConfigOptions } from './ext/session-context.js';
import { normalizeSessionId } from './session-id.js';
import { toolSkillActivation } from './skill-activation.js';

export interface UpdateMetaThreadEvent {
  kind: string;
  state?: string;
  message?: unknown;
}

export type ReadSessionMessages = (sessionId: string) => readonly unknown[];
export type ReadSessionConfig = (
  sessionId: string,
) => Pick<Config, 'getPermissionMode' | 'isPlanMode'> | undefined;

export interface OutboundConnectionHooks {
  getOutboundGate?(sessionId: string): Promise<void> | undefined;
  beforeOutbound?(sessionId: string): Promise<void>;
  shouldSuppressUpdate?(
    sessionId: string,
    updateKind?: SessionNotification['update']['sessionUpdate'],
    notification?: SessionNotification,
  ): boolean;
  decorateUpdate?(notification: SessionNotification): SessionNotification;
  observeUpdate?(notification: SessionNotification): void;
  preparePermission?(params: RequestPermissionRequest): {
    params: RequestPermissionRequest;
    finish: () => void;
  };
  interceptPermission?(
    params: RequestPermissionRequest,
    send: (
      request: RequestPermissionRequest,
    ) => Promise<RequestPermissionResponse>,
  ): Promise<RequestPermissionResponse>;
}

interface ParsedUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
}

interface StreamRoundState {
  startedAt: number;
  parentToolCallId?: string;
  messageId?: string;
  assistantIds: Set<string>;
  usage: ParsedUsage;
}

interface SessionUsageState {
  roundStartedAt?: number;
  pendingApiErrors: number;
  pendingApiRetries: number;
  activeStreams: Map<string, StreamRoundState>;
  emittedInTurn: boolean;
  seenAssistantIds: Set<string>;
  seenErrorAssistantIds: Set<string>;
  seenCompactBoundaryIds: Set<string>;
}

interface TrackedToolCall {
  toolName?: string;
  kind?: ToolKind;
}

interface AdvertisedConfigSnapshot {
  modelId?: string;
  reasoningEffort?: string;
}

const MAX_SEEN_ASSISTANT_IDS = 256;
const MAX_TRACKED_TOOL_CALLS = 512;
const ROOT_STREAM_KEY = '';

export const BUILTIN_TOOL_KINDS: Readonly<Record<string, ToolKind>> = {
  Read: 'read',
  read_file: 'read',
  NotebookRead: 'read',
  TaskGet: 'read',
  TaskList: 'read',
  CronList: 'read',
  GoalGet: 'read',
  Edit: 'edit',
  Write: 'edit',
  NotebookEdit: 'edit',
  write_file: 'edit',
  replace: 'edit',
  TaskCreate: 'edit',
  TaskUpdate: 'edit',
  GoalCreate: 'edit',
  GoalUpdate: 'edit',
  Delete: 'delete',
  DeleteFile: 'delete',
  delete_file: 'delete',
  Bash: 'execute',
  bash: 'execute',
  shell: 'execute',
  PowerShell: 'execute',
  run_shell_command: 'execute',
  CronCreate: 'execute',
  CronDelete: 'execute',
  ScheduleWakeup: 'execute',
  Glob: 'search',
  Grep: 'search',
  WebSearch: 'search',
  glob: 'search',
  grep_search: 'search',
  list_directory: 'search',
  WebFetch: 'fetch',
  web_fetch: 'fetch',
  EnterWorktree: 'switch_mode',
  ExitWorktree: 'switch_mode',
  ExitPlanMode: 'switch_mode',
  EnterPlanMode: 'switch_mode',
  enter_plan_mode: 'switch_mode',
  exit_plan_mode: 'switch_mode',
};

export function inferToolKind(toolName: string): ToolKind {
  return Object.hasOwn(BUILTIN_TOOL_KINDS, toolName)
    ? BUILTIN_TOOL_KINDS[toolName]
    : 'other';
}

/**
 * Tracks per-session ACP updates and emits live `_meta.usage` frames on the
 * shape `BridgeClient.recordLiveTokenUsage` expects (`_meta.usage.{inputTokens,
 * outputTokens}` plus sibling `_meta.{durationMs, apiErrors, apiRetries}`).
 */
export class UpdateMetaTracker {
  private readonly states = new Map<string, SessionUsageState>();
  private readonly commands = new Map<string, AvailableCommand[]>();
  private readonly toolCalls = new Map<string, Map<string, TrackedToolCall>>();
  private readonly advertisedConfigs = new Map<
    string,
    AdvertisedConfigSnapshot
  >();
  private readonly onRetryAttempt: (payload: { sessionId?: string }) => void;
  private readMessages?: ReadSessionMessages;
  private readConfig?: ReadSessionConfig;
  private outboundHooks?: OutboundConnectionHooks;
  private daemonModeVocabulary: boolean;
  private disposed = false;

  constructor(
    private readonly sendUpdate: (params: SessionNotification) => Promise<void>,
    options: { daemonModeVocabulary?: boolean } = {},
  ) {
    this.daemonModeVocabulary = options.daemonModeVocabulary === true;
    this.onRetryAttempt = (payload) => {
      if (typeof payload.sessionId !== 'string' || !payload.sessionId) return;
      this.stateFor(payload.sessionId).pendingApiRetries += 1;
    };
    coreEvents.on(CoreEvent.RetryAttempt, this.onRetryAttempt);
  }

  /**
   * Connects a reader for the session's durable runner messages. Harness masks
   * token counts to 0 on public SDK stream/result frames by default, while the
   * runner's own assistant messages keep the unmasked usage for each round.
   */
  setMessageReader(reader: ReadSessionMessages): void {
    this.readMessages = reader;
  }

  setConfigReader(reader: ReadSessionConfig): void {
    this.readConfig = reader;
  }

  setDaemonModeVocabulary(enabled: boolean): void {
    this.daemonModeVocabulary = enabled;
  }

  setOutboundHooks(hooks: OutboundConnectionHooks | undefined): void {
    this.outboundHooks = hooks;
  }

  rememberAdvertisedConfig(
    sessionId: string,
    configOptions: readonly SessionConfigOption[] | null | undefined,
  ): void {
    const snapshot = extractAdvertisedConfigSnapshot(configOptions);
    if (!snapshot) return;
    this.advertisedConfigs.set(normalizeSessionId(sessionId), snapshot);
  }

  async beforeOutbound(sessionId: string): Promise<void> {
    await this.outboundHooks?.beforeOutbound?.(sessionId);
  }

  shouldSuppressOutboundUpdate(
    sessionId: string,
    updateKind?: SessionNotification['update']['sessionUpdate'],
    notification?: SessionNotification,
  ): boolean {
    return (
      this.outboundHooks?.shouldSuppressUpdate?.(
        sessionId,
        updateKind,
        notification,
      ) === true
    );
  }

  interceptOutboundPermission(
    params: RequestPermissionRequest,
    send: (
      request: RequestPermissionRequest,
    ) => Promise<RequestPermissionResponse>,
  ): Promise<RequestPermissionResponse> {
    if (this.outboundHooks?.interceptPermission) {
      return this.outboundHooks.interceptPermission(params, send);
    }
    return send(params);
  }

  prepareOutboundUpdate(
    notification: SessionNotification,
  ): SessionNotification {
    const normalized = this.normalizeOutboundUpdate(notification);
    const decorated =
      this.outboundHooks?.decorateUpdate?.(normalized) ?? normalized;
    this.outboundHooks?.observeUpdate?.(decorated);
    return decorated;
  }

  prepareOutboundPermission(params: RequestPermissionRequest): {
    params: RequestPermissionRequest;
    finish: () => void;
  } {
    const normalized = this.normalizeOutboundRequestPermission(params);
    if (this.outboundHooks?.preparePermission) {
      return this.outboundHooks.preparePermission(normalized);
    }
    return { params: normalized, finish: () => {} };
  }

  observeOutboundUpdate(notification: SessionNotification): void {
    if (notification.update.sessionUpdate === 'available_commands_update') {
      this.commands.set(
        normalizeSessionId(notification.sessionId),
        notification.update.availableCommands,
      );
    }
  }

  normalizeOutboundRequestPermission(
    params: RequestPermissionRequest,
  ): RequestPermissionRequest {
    const toolCall = params.toolCall;
    const toolCallId = toolCall?.toolCallId;
    if (!toolCall || !toolCallId) return params;

    const meta = isMetaRecord(toolCall._meta) ? toolCall._meta : undefined;
    const remembered = this.getTrackedToolCall(params.sessionId, toolCallId);
    const rawToolName = extractToolNameFromMeta(meta) ?? remembered?.toolName;
    const toolName =
      this.daemonModeVocabulary && rawToolName === 'ExitPlanMode'
        ? 'exit_plan_mode'
        : rawToolName;
    const kind = resolveToolKind(toolCall.kind, remembered?.kind, toolName);
    if (toolName !== undefined || kind !== undefined) {
      this.rememberToolCall(params.sessionId, toolCallId, { toolName, kind });
    }

    const needsMeta = toolName !== undefined && meta?.['toolName'] !== toolName;
    const needsKind = kind !== undefined && toolCall.kind !== kind;
    if (!needsMeta && !needsKind) return params;

    return {
      ...params,
      toolCall: {
        ...toolCall,
        ...(needsKind ? { kind } : {}),
        ...(needsMeta ? { _meta: { ...meta, toolName } } : {}),
      },
    };
  }

  normalizeOutboundUpdate(
    notification: SessionNotification,
  ): SessionNotification {
    this.observeOutboundUpdate(notification);
    const update = notification.update;

    if (update.sessionUpdate === 'current_mode_update') {
      if (!this.daemonModeVocabulary) return notification;
      const config = this.readConfig?.(notification.sessionId);
      const currentModeId = config
        ? describeApprovalMode(config).mode
        : normalizeKernelModeIdToDaemon(update.currentModeId);
      if (currentModeId === update.currentModeId) return notification;
      return {
        ...notification,
        update: {
          ...update,
          currentModeId,
        },
      };
    }

    if (update.sessionUpdate === 'config_option_update') {
      const sessionKey = normalizeSessionId(notification.sessionId);
      const previousConfig = this.advertisedConfigs.get(sessionKey);
      let nextConfigOptions = update.configOptions;
      let optionsChanged = false;
      if (this.daemonModeVocabulary) {
        const modeOption = update.configOptions.find(
          (option) => option.type === 'select' && option.id === 'mode',
        );
        if (modeOption && modeOption.type === 'select') {
          const config = this.readConfig?.(notification.sessionId);
          const modes = config
            ? buildSessionModesData(config)
            : buildSessionModesDataFromId(modeOption.currentValue);
          const normalized = normalizeModeConfigOptions(
            update.configOptions,
            modes,
          );
          if (normalized) {
            nextConfigOptions = normalized;
            optionsChanged = true;
          }
        }
      }
      const nextConfig = extractAdvertisedConfigSnapshot(nextConfigOptions);
      if (nextConfig) {
        this.advertisedConfigs.set(sessionKey, nextConfig);
      }
      const meta = isMetaRecord(update._meta) ? update._meta : undefined;
      const shouldAttachEffortChange =
        previousConfig !== undefined &&
        nextConfig !== undefined &&
        previousConfig.modelId === nextConfig.modelId &&
        previousConfig.reasoningEffort !== undefined &&
        nextConfig.reasoningEffort !== undefined &&
        previousConfig.reasoningEffort !== nextConfig.reasoningEffort &&
        meta?.['qwenReasoningEffortChange'] === undefined;

      if (!optionsChanged && !shouldAttachEffortChange) {
        return notification;
      }
      return {
        ...notification,
        update: {
          ...update,
          configOptions: nextConfigOptions,
          ...(shouldAttachEffortChange
            ? {
                _meta: {
                  ...meta,
                  qwenReasoningEffortChange: {
                    previous: previousConfig.reasoningEffort,
                    next: nextConfig.reasoningEffort,
                  },
                },
              }
            : {}),
        },
      };
    }

    if (
      update.sessionUpdate !== 'tool_call' &&
      update.sessionUpdate !== 'tool_call_update'
    ) {
      return notification;
    }

    const meta = isMetaRecord(update._meta) ? update._meta : undefined;
    if (
      meta &&
      ((Object.hasOwn(meta, 'toolLifecycle') &&
        update.status === undefined &&
        update.content === undefined &&
        update.title === undefined &&
        update.kind === undefined) ||
        (Object.hasOwn(meta, 'autoApproval') &&
          update.status === undefined &&
          update.content === undefined &&
          update.title === undefined &&
          update.kind === undefined &&
          update.rawInput === undefined &&
          update.rawOutput === undefined &&
          update.locations === undefined) ||
        (update.status === 'in_progress' &&
          update.kind === undefined &&
          (meta['shellProgress'] !== undefined ||
            meta['subagentProgress'] === true)))
    ) {
      return notification;
    }

    const toolCallId = update.toolCallId;
    if (!toolCallId) return notification;

    const remembered = this.getTrackedToolCall(
      notification.sessionId,
      toolCallId,
    );
    const rawToolName = extractToolNameFromMeta(meta) ?? remembered?.toolName;
    const toolName =
      this.daemonModeVocabulary && rawToolName === 'ExitPlanMode'
        ? 'exit_plan_mode'
        : rawToolName;
    const kind = resolveToolKind(update.kind, remembered?.kind, toolName);
    if (toolName !== undefined || kind !== undefined) {
      this.rememberToolCall(notification.sessionId, toolCallId, {
        toolName,
        kind,
      });
    }

    const skillMeta =
      toolName !== undefined &&
      (update.sessionUpdate === 'tool_call' || update.rawInput !== undefined) &&
      meta?.['skillActivation'] === undefined
        ? toolSkillActivation(toolName, update.rawInput)
        : {};
    const hasSkillMeta = 'skillActivation' in skillMeta;
    const needsToolNameMeta =
      toolName !== undefined && meta?.['toolName'] !== toolName;
    const needsMeta = needsToolNameMeta || hasSkillMeta;
    const needsKind = kind !== undefined && update.kind !== kind;
    if (!needsMeta && !needsKind) return notification;

    return {
      ...notification,
      update: {
        ...update,
        ...(needsKind ? { kind } : {}),
        ...(needsMeta
          ? {
              _meta: {
                ...meta,
                ...(needsToolNameMeta ? { toolName } : {}),
                ...skillMeta,
              },
            }
          : {}),
      },
    };
  }

  getAvailableCommands(sessionId: string): AvailableCommand[] | undefined {
    return this.commands.get(normalizeSessionId(sessionId));
  }

  onThreadEvent(sessionId: string, event: UpdateMetaThreadEvent): void {
    if (this.disposed) return;

    if (event.kind === 'commandLifecycle') {
      if (event.state === 'started') {
        const state = this.stateFor(sessionId);
        state.roundStartedAt = Date.now();
        state.pendingApiErrors = 0;
        state.pendingApiRetries = 0;
        state.emittedInTurn = false;
        state.activeStreams.clear();
        this.seedExistingAssistantIds(sessionId, state);
      }
      return;
    }

    if (event.kind !== 'threadMessage') return;

    const message = event.message as
      | {
          type?: string;
          subtype?: string;
          uuid?: string;
          parent_tool_use_id?: string | null;
          isApiErrorMessage?: boolean;
          duration_api_ms?: unknown;
          duration_ms?: unknown;
          usage?: unknown;
          compact_metadata?: unknown;
          compactMetadata?: unknown;
          event?: {
            type?: string;
            message?: { id?: string; usage?: unknown };
            usage?: unknown;
          };
          message?: {
            id?: string;
            usage?: unknown;
          };
        }
      | undefined;

    if (!message) return;

    if (message.type === 'system' && message.subtype === 'api_retry') {
      this.stateFor(sessionId).pendingApiRetries += 1;
      return;
    }

    if (message.type === 'system' && message.subtype === 'compact_boundary') {
      this.handleCompactBoundary(sessionId, message);
      return;
    }

    if (message.type === 'user') {
      const state = this.stateFor(sessionId);
      this.flushDurableAssistantUsage(sessionId, state);
      state.roundStartedAt = Date.now();
      return;
    }

    const parentToolCallId =
      typeof message.parent_tool_use_id === 'string' &&
      message.parent_tool_use_id.length > 0
        ? message.parent_tool_use_id
        : undefined;
    const streamKey = parentToolCallId ?? ROOT_STREAM_KEY;

    if (message.type === 'stream_event') {
      this.handleStreamEvent(
        sessionId,
        streamKey,
        parentToolCallId,
        message.event,
      );
      return;
    }

    if (message.type === 'assistant') {
      const state = this.stateFor(sessionId);
      const ids = collectAssistantIds(message.uuid, message.message?.id);
      if (message.isApiErrorMessage === true) {
        this.recordApiError(state, ids);
      }

      const usage = parseUsage(message.message?.usage);
      const activeStream = state.activeStreams.get(streamKey);
      if (activeStream) {
        for (const id of ids) activeStream.assistantIds.add(id);
        // Per-block assistant frames arrive before `message_delta`; merge any
        // non-zero counts and let `message_stop` emit once for the round.
        if (usage) mergeUsage(activeStream.usage, usage);
        return;
      }

      if (!usage || !hasNonZeroUsage(usage)) return;

      if (hasSeenAny(state.seenAssistantIds, ids)) return;
      this.rememberIds(state.seenAssistantIds, ids);

      const now = Date.now();
      const durationMs =
        state.roundStartedAt !== undefined
          ? Math.max(0, now - state.roundStartedAt)
          : 0;
      state.roundStartedAt = now;
      this.emitUsageFrame(
        sessionId,
        state,
        usage,
        durationMs,
        parentToolCallId,
      );
      return;
    }

    if (message.type === 'result') {
      const state = this.stateFor(sessionId);
      const resultDuration =
        finiteNumber(message.duration_api_ms) ??
        finiteNumber(message.duration_ms);
      if (this.flushDurableAssistantUsage(sessionId, state, resultDuration)) {
        return;
      }
      const durationMs =
        resultDuration ??
        (state.roundStartedAt !== undefined
          ? Math.max(0, Date.now() - state.roundStartedAt)
          : 0);
      if (!state.emittedInTurn) {
        const usage = parseUsage(message.usage);
        if (usage && hasNonZeroUsage(usage)) {
          this.emitUsageFrame(
            sessionId,
            state,
            usage,
            durationMs,
            parentToolCallId,
          );
          return;
        }
      }
      if (state.pendingApiErrors > 0 || state.pendingApiRetries > 0) {
        this.emitUsageFrame(
          sessionId,
          state,
          { inputTokens: 0, outputTokens: 0 },
          durationMs,
          parentToolCallId,
        );
      }
    }
  }

  clearSession(sessionId: string): void {
    const key = normalizeSessionId(sessionId);
    this.states.delete(key);
    this.commands.delete(key);
    this.toolCalls.delete(key);
    this.advertisedConfigs.delete(key);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    coreEvents.off(CoreEvent.RetryAttempt, this.onRetryAttempt);
    this.states.clear();
    this.commands.clear();
    this.toolCalls.clear();
    this.advertisedConfigs.clear();
  }

  private getTrackedToolCall(
    sessionId: string,
    toolCallId: string,
  ): TrackedToolCall | undefined {
    return this.toolCalls.get(normalizeSessionId(sessionId))?.get(toolCallId);
  }

  private rememberToolCall(
    sessionId: string,
    toolCallId: string,
    info: TrackedToolCall,
  ): void {
    const key = normalizeSessionId(sessionId);
    let sessionMap = this.toolCalls.get(key);
    if (!sessionMap) {
      sessionMap = new Map();
      this.toolCalls.set(key, sessionMap);
    }
    if (
      !sessionMap.has(toolCallId) &&
      sessionMap.size >= MAX_TRACKED_TOOL_CALLS
    ) {
      const oldest = sessionMap.keys().next().value;
      if (oldest !== undefined) sessionMap.delete(oldest);
    }
    sessionMap.set(toolCallId, info);
  }

  private handleStreamEvent(
    sessionId: string,
    streamKey: string,
    parentToolCallId: string | undefined,
    streamEvent:
      | {
          type?: string;
          message?: { id?: string; usage?: unknown };
          usage?: unknown;
        }
      | undefined,
  ): void {
    if (!streamEvent?.type) return;
    const state = this.stateFor(sessionId);

    if (streamEvent.type === 'message_start') {
      const usage: ParsedUsage = {};
      const initial = parseUsage(streamEvent.message?.usage);
      if (initial) mergeUsage(usage, initial);
      const messageId =
        typeof streamEvent.message?.id === 'string' && streamEvent.message.id
          ? streamEvent.message.id
          : undefined;
      state.activeStreams.set(streamKey, {
        startedAt: state.roundStartedAt ?? Date.now(),
        parentToolCallId,
        messageId,
        assistantIds: new Set(messageId ? [messageId] : []),
        usage,
      });
      return;
    }

    if (streamEvent.type === 'message_delta') {
      const stream = state.activeStreams.get(streamKey);
      const deltaUsage = parseUsage(streamEvent.usage);
      if (stream && deltaUsage) {
        mergeUsage(stream.usage, deltaUsage);
      }
      return;
    }

    if (streamEvent.type === 'message_stop') {
      const stream = state.activeStreams.get(streamKey);
      if (!stream) return;
      state.activeStreams.delete(streamKey);
      if (!hasNonZeroUsage(stream.usage)) return;
      this.rememberIds(state.seenAssistantIds, [...stream.assistantIds]);
      const now = Date.now();
      state.roundStartedAt = now;
      const durationMs = Math.max(0, now - stream.startedAt);
      this.emitUsageFrame(
        sessionId,
        state,
        stream.usage,
        durationMs,
        stream.parentToolCallId,
      );
    }
  }

  private emitUsageFrame(
    sessionId: string,
    state: SessionUsageState,
    usage: ParsedUsage,
    durationMs: number,
    parentToolCallId?: string,
  ): void {
    const apiErrors = state.pendingApiErrors;
    const apiRetries = state.pendingApiRetries;
    state.pendingApiErrors = 0;
    state.pendingApiRetries = 0;
    state.emittedInTurn = true;

    const inputTokens = usage.inputTokens ?? 0;
    const outputTokens = usage.outputTokens ?? 0;

    const meta: Record<string, unknown> = {
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        ...(usage.cachedReadTokens !== undefined
          ? { cachedReadTokens: usage.cachedReadTokens }
          : {}),
        ...(usage.cachedWriteTokens !== undefined
          ? { cachedWriteTokens: usage.cachedWriteTokens }
          : {}),
      },
      durationMs,
      ...(apiErrors > 0 ? { apiErrors } : {}),
      ...(apiRetries > 0 ? { apiRetries } : {}),
      ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
    };

    const emit = () => {
      if (
        this.disposed ||
        this.shouldSuppressOutboundUpdate(sessionId, 'agent_message_chunk')
      ) {
        return;
      }
      const notification = this.prepareOutboundUpdate({
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: meta,
        },
      });
      void this.sendUpdate(notification).catch(() => {
        // Advisory: the connection is closed.
      });
    };
    const gate = this.outboundHooks?.getOutboundGate?.(sessionId);
    if (gate) {
      void gate.then(emit, emit);
      return;
    }
    emit();
  }

  private handleCompactBoundary(
    sessionId: string,
    message: {
      uuid?: string;
      compact_metadata?: unknown;
      compactMetadata?: unknown;
    },
  ): void {
    const rawMeta = isMetaRecord(message.compact_metadata)
      ? message.compact_metadata
      : isMetaRecord(message.compactMetadata)
        ? message.compactMetadata
        : undefined;
    if (!rawMeta) return;
    const preTokens = nonNegativeInteger(
      rawMeta['pre_tokens'] ?? rawMeta['preTokens'],
    );
    const postTokens = nonNegativeInteger(
      rawMeta['post_tokens'] ?? rawMeta['postTokens'],
    );
    if (preTokens === undefined || postTokens === undefined) return;
    const state = this.stateFor(sessionId);
    if (typeof message.uuid === 'string' && message.uuid.length > 0) {
      if (state.seenCompactBoundaryIds.has(message.uuid)) return;
      this.rememberIds(state.seenCompactBoundaryIds, [message.uuid]);
    }

    const emit = () => {
      if (
        this.disposed ||
        this.shouldSuppressOutboundUpdate(sessionId, 'agent_message_chunk')
      ) {
        return;
      }
      const notification = this.prepareOutboundUpdate({
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: `Context compressed (${preTokens} -> ${postTokens}).`,
          },
          _meta: {
            [META_KEYS.discreteMessage]: true,
            source: 'chat_compression',
            contextCompression: {
              phase: 'done',
              originalTokenCount: preTokens,
              newTokenCount: postTokens,
              originalTokenCountIsEstimated: false,
              newTokenCountIsEstimated: false,
            },
          },
        },
      });
      void this.sendUpdate(notification).catch(() => {
        // Advisory: the connection is closed.
      });
    };
    const gate = this.outboundHooks?.getOutboundGate?.(sessionId);
    if (gate) {
      void gate.then(emit, emit);
      return;
    }
    emit();
  }

  private seedExistingAssistantIds(
    sessionId: string,
    state: SessionUsageState,
  ): void {
    const messages = this.readMessages?.(sessionId);
    if (!messages) return;
    for (const raw of messages) {
      const msg = raw as
        | { type?: string; uuid?: string; message?: { id?: string } }
        | undefined;
      if (msg?.type === 'assistant') {
        this.rememberIds(
          state.seenAssistantIds,
          collectAssistantIds(msg.uuid, msg.message?.id),
        );
      }
    }
  }

  private flushDurableAssistantUsage(
    sessionId: string,
    state: SessionUsageState,
    fallbackDurationMs?: number,
  ): boolean {
    const messages = this.readMessages?.(sessionId);
    if (!messages || messages.length === 0) return false;
    let emitted = false;
    for (const raw of messages) {
      const msg = raw as
        | {
            type?: string;
            uuid?: string;
            parent_tool_use_id?: string | null;
            isApiErrorMessage?: boolean;
            message?: { id?: string; usage?: unknown };
          }
        | undefined;
      if (msg?.type !== 'assistant') continue;
      const ids = collectAssistantIds(msg.uuid, msg.message?.id);
      if (hasSeenAny(state.seenAssistantIds, ids)) continue;
      if (msg.isApiErrorMessage === true) {
        this.recordApiError(state, ids);
      }
      const usage = parseUsage(msg.message?.usage);
      if (!usage || !hasNonZeroUsage(usage)) continue;
      this.rememberIds(state.seenAssistantIds, ids);
      const now = Date.now();
      const durationMs =
        state.roundStartedAt !== undefined
          ? Math.max(0, now - state.roundStartedAt)
          : (fallbackDurationMs ?? 0);
      state.roundStartedAt = now;
      const parentToolCallId =
        typeof msg.parent_tool_use_id === 'string' &&
        msg.parent_tool_use_id.length > 0
          ? msg.parent_tool_use_id
          : undefined;
      this.emitUsageFrame(
        sessionId,
        state,
        usage,
        durationMs,
        parentToolCallId,
      );
      emitted = true;
    }
    return emitted;
  }

  private recordApiError(
    state: SessionUsageState,
    ids: readonly string[],
  ): void {
    if (ids.length > 0) {
      if (hasSeenAny(state.seenErrorAssistantIds, ids)) return;
      this.rememberIds(state.seenErrorAssistantIds, ids);
    }
    state.pendingApiErrors += 1;
  }

  private rememberIds(set: Set<string>, ids: readonly string[]): void {
    for (const key of ids) {
      if (set.has(key)) continue;
      if (set.size >= MAX_SEEN_ASSISTANT_IDS) {
        const oldest = set.values().next().value;
        if (oldest !== undefined) set.delete(oldest);
      }
      set.add(key);
    }
  }

  private stateFor(sessionId: string): SessionUsageState {
    const key = normalizeSessionId(sessionId);
    let state = this.states.get(key);
    if (!state) {
      state = {
        pendingApiErrors: 0,
        pendingApiRetries: 0,
        activeStreams: new Map(),
        emittedInTurn: false,
        seenAssistantIds: new Set(),
        seenErrorAssistantIds: new Set(),
        seenCompactBoundaryIds: new Set(),
      };
      this.states.set(key, state);
    }
    return state;
  }
}

/**
 * Wraps `AgentSideConnection` with a Proxy (its methods live on the prototype,
 * so object spreading would drop them) and returns the paired tracker.
 */
export function wrapConnectionWithUpdateMeta(
  connection: AgentSideConnection,
  options: { daemonModeVocabulary?: boolean } = {},
): {
  connection: AgentSideConnection;
  tracker: UpdateMetaTracker;
} {
  const tracker = new UpdateMetaTracker(
    (notification) => connection.sessionUpdate(notification),
    options,
  );
  const proxied = new Proxy(connection, {
    get(target, prop, _receiver) {
      if (prop === 'sessionUpdate') {
        return async (notification: SessionNotification): Promise<void> => {
          await tracker.beforeOutbound(notification.sessionId);
          if (
            tracker.shouldSuppressOutboundUpdate(
              notification.sessionId,
              notification.update.sessionUpdate,
              notification,
            )
          ) {
            return;
          }
          await target.sessionUpdate(
            tracker.prepareOutboundUpdate(notification),
          );
        };
      }
      if (
        prop === 'requestPermission' &&
        typeof target.requestPermission === 'function'
      ) {
        return async (
          params: RequestPermissionRequest,
        ): Promise<RequestPermissionResponse> => {
          await tracker.beforeOutbound(params.sessionId);
          if (tracker.shouldSuppressOutboundUpdate(params.sessionId)) {
            return { outcome: { outcome: 'cancelled' } };
          }
          const { params: prepared, finish } =
            tracker.prepareOutboundPermission(params);
          try {
            return await tracker.interceptOutboundPermission(
              prepared,
              async (req) => {
                try {
                  return await target.requestPermission(req);
                } finally {
                  finish();
                }
              },
            );
          } finally {
            finish();
          }
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { connection: proxied, tracker };
}

function isMetaRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractToolNameFromMeta(
  meta: Record<string, unknown> | undefined,
): string | undefined {
  if (!meta) return undefined;
  const direct = meta['toolName'];
  if (typeof direct === 'string' && direct.length > 0) return direct;
  const namespaced = meta[BRAND_PROTOCOL_NAMESPACE];
  if (isMetaRecord(namespaced)) {
    const nested = namespaced['toolName'];
    if (typeof nested === 'string' && nested.length > 0) return nested;
  }
  return undefined;
}

function resolveToolKind(
  explicitKind: ToolKind | null | undefined,
  rememberedKind: ToolKind | undefined,
  toolName: string | undefined,
): ToolKind | undefined {
  if (explicitKind && explicitKind !== 'other') return explicitKind;
  if (rememberedKind && rememberedKind !== 'other') return rememberedKind;
  if (toolName && Object.hasOwn(BUILTIN_TOOL_KINDS, toolName)) {
    return BUILTIN_TOOL_KINDS[toolName];
  }
  return explicitKind ?? rememberedKind;
}

function parseUsage(raw: unknown): ParsedUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  const inputTokens =
    finiteNumber(record['input_tokens']) ?? finiteNumber(record['inputTokens']);
  const outputTokens =
    finiteNumber(record['output_tokens']) ??
    finiteNumber(record['outputTokens']);
  const cachedReadTokens =
    finiteNumber(record['cache_read_input_tokens']) ??
    finiteNumber(record['cacheReadInputTokens']) ??
    finiteNumber(record['cachedReadTokens']);
  const cachedWriteTokens =
    finiteNumber(record['cache_creation_input_tokens']) ??
    finiteNumber(record['cacheCreationInputTokens']) ??
    finiteNumber(record['cachedWriteTokens']);
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cachedReadTokens === undefined &&
    cachedWriteTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
  };
}

function mergeUsage(target: ParsedUsage, incoming: ParsedUsage): void {
  if (incoming.inputTokens !== undefined && incoming.inputTokens > 0) {
    target.inputTokens = incoming.inputTokens;
  }
  if (incoming.outputTokens !== undefined && incoming.outputTokens > 0) {
    target.outputTokens = incoming.outputTokens;
  }
  if (
    incoming.cachedReadTokens !== undefined &&
    incoming.cachedReadTokens > 0
  ) {
    target.cachedReadTokens = incoming.cachedReadTokens;
  }
  if (
    incoming.cachedWriteTokens !== undefined &&
    incoming.cachedWriteTokens > 0
  ) {
    target.cachedWriteTokens = incoming.cachedWriteTokens;
  }
}

function hasNonZeroUsage(usage: ParsedUsage): boolean {
  return (usage.inputTokens ?? 0) > 0 || (usage.outputTokens ?? 0) > 0;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}

function extractAdvertisedConfigSnapshot(
  configOptions: readonly SessionConfigOption[] | null | undefined,
): AdvertisedConfigSnapshot | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  let modelId: string | undefined;
  let reasoningEffort: string | undefined;
  for (const option of configOptions) {
    if (option.type !== 'select') continue;
    if (
      option.id === 'model' &&
      typeof option.currentValue === 'string' &&
      option.currentValue.trim().length > 0
    ) {
      modelId = option.currentValue.trim();
    } else if (
      option.id === 'reasoning_effort' &&
      typeof option.currentValue === 'string' &&
      option.currentValue.trim().length > 0
    ) {
      reasoningEffort = option.currentValue.trim();
    }
  }
  return modelId !== undefined || reasoningEffort !== undefined
    ? {
        ...(modelId !== undefined ? { modelId } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      }
    : undefined;
}

function collectAssistantIds(uuid: unknown, messageId: unknown): string[] {
  const ids: string[] = [];
  if (typeof uuid === 'string' && uuid) ids.push(uuid);
  if (typeof messageId === 'string' && messageId && messageId !== uuid) {
    ids.push(messageId);
  }
  return ids;
}

function hasSeenAny(set: ReadonlySet<string>, ids: readonly string[]): boolean {
  for (const id of ids) {
    if (set.has(id)) return true;
  }
  return false;
}
