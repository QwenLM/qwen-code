/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isInternalCodeModeToolResult } from '@qwen-code/qwen-code-core/transcriptRecords';
import { isShellResultDisplay } from '@qwen-code/qwen-code-core/shellResult';
import { randomUUID } from 'node:crypto';
import type {
  ChatCompressionRecordPayload,
  ChatRecord,
  Config,
  GoalStateRecordPayloadV2,
} from '@qwen-code/qwen-code-core';
import { parseGoalStateRecordPayloadV2 } from '@qwen-code/qwen-code-core/goals/goal-reducer.js';
import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import type { SessionContext } from '../../../acp-integration/session/types.js';
import type { SessionUpdate, ToolCall } from '@agentclientprotocol/sdk';
import {
  parseQwenAgentMessageMeta,
  QWEN_AGENT_MESSAGE_META_KEY,
} from '@qwen-code/sdk/daemon';
import { HistoryReplayer } from '../../../acp-integration/session/history-replayer.js';
import { getExplicitToolResultCallId } from '../../../utils/chat-record-tool-call-id.js';
import {
  buildToolCallMessageFromResult,
  mergeToolCallData,
} from './normalize.js';
import type {
  ExportConfig,
  ExportMessage,
  ExportSessionData,
  ExportMetadata,
  ExportMessageAuthor,
  ExportToolRegistry,
} from './types.js';

/**
 * File operation statistics extracted from tool calls.
 */
interface FileOperationStats {
  filesWritten: number;
  linesAdded: number;
  linesRemoved: number;
  writtenFilePaths: Set<string>;
}

/**
 * Tool call arguments index for matching tool_result records.
 */
interface ToolCallArgsIndex {
  byId: Map<string, Record<string, unknown>>;
  byName: Map<string, Array<Record<string, unknown>>>;
}

/**
 * Extracts tool name from a ChatRecord's function response.
 */
function extractToolNameFromRecord(record: ChatRecord): string | undefined {
  if (!record.message?.parts) {
    return undefined;
  }

  for (const part of record.message.parts) {
    if ('functionResponse' in part && part.functionResponse?.name) {
      return part.functionResponse.name;
    }
  }

  return undefined;
}

/**
 * Normalizes function call args into a plain object.
 */
function normalizeFunctionCallArgs(
  args: unknown,
): Record<string, unknown> | undefined {
  if (args && typeof args === 'object') {
    return args as Record<string, unknown>;
  }
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args) as unknown;
      if (parsed && typeof parsed === 'object') {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore parse errors and treat as unavailable args
    }
  }
  return undefined;
}

/**
 * Builds an index of assistant tool calls for later tool_result arg resolution.
 */
function buildToolCallArgsIndex(records: ChatRecord[]): ToolCallArgsIndex {
  const byId = new Map<string, Record<string, unknown>>();
  const byName = new Map<string, Array<Record<string, unknown>>>();

  for (const record of records) {
    if (record.type !== 'assistant' || !record.message?.parts) continue;

    for (const part of record.message.parts) {
      if (!('functionCall' in part) || !part.functionCall?.name) continue;

      const normalizedArgs = normalizeFunctionCallArgs(part.functionCall.args);
      if (!normalizedArgs) continue;

      const toolName = part.functionCall.name;
      const callId =
        typeof part.functionCall.id === 'string' ? part.functionCall.id : null;

      if (callId) {
        byId.set(callId, normalizedArgs);
      }

      const queue = byName.get(toolName) ?? [];
      queue.push(normalizedArgs);
      byName.set(toolName, queue);
    }
  }

  return { byId, byName };
}

/**
 * Calculate file operation statistics from ChatRecords.
 * Uses toolCallResult from tool_result records for accurate statistics.
 */
function calculateFileStats(records: ChatRecord[]): FileOperationStats {
  const argsIndex = buildToolCallArgsIndex(records);
  const byNameCursor = new Map<string, number>();

  const stats: FileOperationStats = {
    filesWritten: 0,
    linesAdded: 0,
    linesRemoved: 0,
    writtenFilePaths: new Set(),
  };

  for (const record of records) {
    if (
      record.type !== 'tool_result' ||
      isInternalCodeModeToolResult(record) ||
      !record.toolCallResult
    )
      continue;

    const toolName = extractToolNameFromRecord(record);
    const callId = getExplicitToolResultCallId(record);
    const argsFromId =
      callId && argsIndex.byId.has(callId)
        ? argsIndex.byId.get(callId)
        : undefined;
    let args = argsFromId;
    if (!args && toolName) {
      const queue = argsIndex.byName.get(toolName);
      if (queue && queue.length > 0) {
        const cursor = byNameCursor.get(toolName) ?? 0;
        args = queue[cursor];
        byNameCursor.set(toolName, cursor + 1);
      }
    }
    const { resultDisplay } = record.toolCallResult;

    // Track file locations from resultDisplay
    if (
      resultDisplay &&
      typeof resultDisplay === 'object' &&
      'fileName' in resultDisplay
    ) {
      const display = resultDisplay as {
        fileName: string;
        fileDiff?: string;
        originalContent?: string | null;
        newContent?: string;
        diffStat?: { model_added_lines?: number; model_removed_lines?: number };
        truncatedForSession?: boolean;
      };

      // Determine operation type based on content fields
      const hasOriginalContent = 'originalContent' in display;
      const hasNewContent = 'newContent' in display;

      // For write/edit operations, use full path from args if available
      let filePath: string;
      if (typeof display.fileName === 'string') {
        // Prefer args.file_path for full path, fallback to fileName (which may be basename)
        filePath = (args?.['file_path'] as string) || display.fileName;
      } else {
        // Fallback if fileName is not a string
        filePath = 'unknown';
      }

      if (hasOriginalContent || hasNewContent) {
        // This is a write/edit operation
        stats.filesWritten++;
        stats.writtenFilePaths.add(filePath);

        // Calculate line changes
        if (display.diffStat) {
          // Use diffStat if available for accurate counts
          stats.linesAdded += display.diffStat.model_added_lines ?? 0;
          stats.linesRemoved += display.diffStat.model_removed_lines ?? 0;
        } else if (!display.truncatedForSession) {
          // Fallback: count lines in content
          const oldText = String(display.originalContent ?? '');
          const newText = String(display.newContent ?? '');

          // Count non-empty lines
          const oldLines = oldText
            .split('\n')
            .filter((line) => line.length > 0).length;
          const newLines = newText
            .split('\n')
            .filter((line) => line.length > 0).length;

          stats.linesAdded += newLines;
          stats.linesRemoved += oldLines;
        }
      }
    }
  }

  return stats;
}

/**
 * Extracts token usage from TaskResultDisplay executionSummary.
 */
function extractTaskToolTokens(record: ChatRecord): number {
  if (record.type !== 'tool_result' || !record.toolCallResult?.resultDisplay) {
    return 0;
  }

  const { resultDisplay } = record.toolCallResult;
  if (
    typeof resultDisplay === 'object' &&
    'type' in resultDisplay &&
    resultDisplay.type === 'task_execution' &&
    'executionSummary' in resultDisplay
  ) {
    const summary = resultDisplay.executionSummary as {
      totalTokens?: number;
      inputTokens?: number;
      outputTokens?: number;
      thoughtTokens?: number;
      cachedTokens?: number;
    };
    // Use totalTokens if available, otherwise sum individual token counts
    if (typeof summary.totalTokens === 'number') {
      return summary.totalTokens;
    }
    // Fallback: sum available token counts
    return (
      (summary.inputTokens ?? 0) +
      (summary.outputTokens ?? 0) +
      (summary.thoughtTokens ?? 0) +
      (summary.cachedTokens ?? 0)
    );
  }

  return 0;
}

/**
 * Calculate token statistics from ChatRecords.
 * Aggregates usageMetadata from assistant records and TaskTool executionSummary to get total token usage.
 * Uses the last assistant record that has both a prompt size and contextWindowSize, or a later compression, for calculating context usage percent.
 */
function calculateTokenStats(records: ChatRecord[]): {
  totalTokens: number;
  contextUsagePercent?: number;
  contextWindowSize?: number;
} {
  let totalTokens = 0;
  // Track the last assistant record that has BOTH a prompt size and contextWindowSize
  // to ensure the percentage calculation uses values from the same record
  let lastValidRecord: {
    contextTokenCount: number;
    contextWindowSize: number;
  } | null = null;

  // Aggregate usageMetadata from all assistant records
  for (const record of records) {
    if (record.type === 'assistant') {
      if (record.usageMetadata) {
        totalTokens += record.usageMetadata.totalTokenCount ?? 0;
      }
      // Context usage is the prompt size, as in the footer and on resume. The
      // total also counts this turn's output, which is not in the context yet.
      // The recorder stores a prompt size the provider left out as 0, so a
      // zero falls back to this turn's total. Resume uses `??` and skips such
      // a reply, keeping the reading before it; export still counts the reply
      // through its total. Neither lets a zero displace a real reading.
      const contextTokenCount =
        record.usageMetadata?.promptTokenCount ||
        record.usageMetadata?.totalTokenCount;
      // Only update lastValidRecord when BOTH values are present in the same record
      if (contextTokenCount && record.contextWindowSize !== undefined) {
        lastValidRecord = {
          contextTokenCount,
          contextWindowSize: record.contextWindowSize,
        };
      }
    }

    // A compression shrinks the context until the next reply reports a new
    // prompt size, so its new size replaces the last reading, keeping the
    // window of the reply before it. Unlike resume, a size of 0 or a
    // non-finite one is skipped, for the same reason a zero prompt size is
    // above: export reports the last real reading rather than an empty one.
    if (
      record.type === 'system' &&
      record.subtype === 'chat_compression' &&
      lastValidRecord
    ) {
      const info = (
        record.systemPayload as ChatCompressionRecordPayload | undefined
      )?.info;
      if (
        typeof info?.newTokenCount === 'number' &&
        Number.isFinite(info.newTokenCount) &&
        info.newTokenCount > 0
      ) {
        lastValidRecord = {
          contextTokenCount: info.newTokenCount,
          contextWindowSize: lastValidRecord.contextWindowSize,
        };
      }
    }

    // Include TaskTool token usage from executionSummary
    const taskTokens = extractTaskToolTokens(record);
    if (taskTokens > 0) {
      totalTokens += taskTokens;
    }
  }

  // Use last valid record's values for context usage calculation
  // This represents how much of the context window the last prompt filled
  if (lastValidRecord) {
    const percent =
      (lastValidRecord.contextTokenCount / lastValidRecord.contextWindowSize) *
      100;
    return {
      totalTokens,
      contextUsagePercent: Math.round(percent * 10) / 10,
      contextWindowSize: lastValidRecord.contextWindowSize,
    };
  }

  // Fallback: return the contextWindowSize from the last assistant record even if no valid pair found
  // (for display purposes only, without percentage)
  const lastAssistantRecord = [...records]
    .reverse()
    .find((r) => r.type === 'assistant' && r.contextWindowSize !== undefined);

  return {
    totalTokens,
    contextWindowSize: lastAssistantRecord?.contextWindowSize,
  };
}

function createExportSessionConfig(config: ExportConfig): Config {
  const supportedConfig = {
    ...config,
    getToolRegistry: () => {
      const registry = config.getToolRegistry?.();
      return {
        getTool: (toolName: string) => registry?.getTool?.(toolName) ?? null,
      } satisfies ExportToolRegistry;
    },
  };

  return new Proxy(supportedConfig, {
    get(target, prop, receiver) {
      if (prop in target) {
        return Reflect.get(target, prop, receiver);
      }
      if (typeof prop === 'symbol') {
        return undefined;
      }
      throw new Error(
        `Export session replay config does not implement ${prop}`,
      );
    },
  }) as unknown as Config;
}

/**
 * Extract session metadata from ChatRecords.
 */
export async function collectSessionMetadata(
  conversation: {
    sessionId: string;
    startTime: string;
    messages: ChatRecord[];
  },
  config: ExportConfig,
): Promise<ExportMetadata> {
  const { sessionId, startTime, messages } = conversation;

  // Extract basic info from the first record
  const firstRecord = messages[0];
  const cwd = firstRecord?.cwd ?? '';
  const gitBranch = firstRecord?.gitBranch;

  // Get git repository name
  let gitRepo: string | undefined;
  if (cwd) {
    const { getGitRepoName } = await import(
      '../../../utils/deferred-core-runtime.js'
    );
    gitRepo = getGitRepoName(cwd);
  }

  // Try to get model from assistant messages
  let model: string | undefined;
  for (const record of messages) {
    if (record.type === 'assistant' && record.model) {
      model = record.model;
      break;
    }
  }

  // Get channel from config
  const channel = config.getChannel?.();

  // Count user prompts
  const promptCount = messages.filter((m) => m.type === 'user').length;

  // Calculate file stats from original ChatRecords
  const fileStats = calculateFileStats(messages);

  // Calculate token stats from original ChatRecords
  // contextWindowSize is retrieved from the last assistant record for accuracy
  const tokenStats = calculateTokenStats(messages);

  return {
    sessionId,
    startTime,
    exportTime: new Date().toISOString(),
    cwd,
    gitRepo,
    gitBranch,
    model,
    channel,
    promptCount,
    contextUsagePercent: tokenStats.contextUsagePercent,
    contextWindowSize: tokenStats.contextWindowSize,
    totalTokens: tokenStats.totalTokens,
    filesWritten: fileStats.writtenFilePaths.size,
    linesAdded: fileStats.linesAdded,
    linesRemoved: fileStats.linesRemoved,
    uniqueFiles: Array.from(fileStats.writtenFilePaths),
  };
}

interface GoalStateExportRecord {
  index: number;
  uuid: string;
  timestamp: string;
  payload: GoalStateRecordPayloadV2;
}

/**
 * The replayer turns a `goal_state` record into a text-less card update and
 * drops the bookkeeping ones, so neither reaches the export through
 * `sendUpdate`. They are read from the records instead and slotted in by
 * record position.
 */
function indexGoalStateRecords(records: ChatRecord[]): {
  positions: Map<string, number>;
  goalStates: GoalStateExportRecord[];
} {
  const positions = new Map<string, number>();
  const goalStates: GoalStateExportRecord[] = [];
  records.forEach((record, index) => {
    positions.set(record.uuid, index);
    if (record.type !== 'system' || record.subtype !== 'goal_state') return;
    const payload = parseGoalStateRecordPayloadV2(record.systemPayload);
    if (!payload) return;
    goalStates.push({
      index,
      uuid: record.uuid,
      timestamp: record.timestamp,
      payload,
    });
  });
  return { positions, goalStates };
}

function describeGoalState(payload: GoalStateRecordPayloadV2): string {
  const goal = payload.snapshot.goal;
  if (!goal) return `Goal ${payload.cause}`;
  const reason = goal.lastReason ? `: ${goal.lastReason}` : '';
  return `Goal ${payload.cause} (${goal.status}, turn ${goal.turnCount})${reason}`;
}

/**
 * Export session context that captures session updates into export messages.
 * Implements SessionContext to work with HistoryReplayer.
 */
class ExportSessionContext implements SessionContext {
  readonly sessionId: string;
  readonly config: Config;
  private messages: ExportMessage[] = [];
  private currentMessage: {
    type: 'user' | 'assistant';
    role: 'user' | 'assistant' | 'thinking';
    parts: Array<{ text: string }>;
    sourceUuid?: string;
    sourceTimestamp?: string;
    usageMetadata?: GenerateContentResponseUsageMetadata;
    author?: ExportMessageAuthor;
  } | null = null;
  private activeRecordId: string | null = null;
  private activeRecordTimestamp: string | null = null;
  private toolCallMap: Map<string, ExportMessage['toolCall']> = new Map();
  private readonly recordPositions: Map<string, number>;
  private readonly pendingGoalStates: GoalStateExportRecord[];

  constructor(sessionId: string, config: ExportConfig, records: ChatRecord[]) {
    this.sessionId = sessionId;
    this.config = createExportSessionConfig(config);
    const { positions, goalStates } = indexGoalStateRecords(records);
    this.recordPositions = positions;
    this.pendingGoalStates = goalStates;
  }

  registerRecord(record: ChatRecord, index: number): void {
    this.recordPositions.set(record.uuid, index);
    if (record.type === 'system' && record.subtype === 'goal_state') {
      const payload = parseGoalStateRecordPayloadV2(record.systemPayload);
      if (payload) {
        this.pendingGoalStates.push({
          index,
          uuid: record.uuid,
          timestamp: record.timestamp,
          payload,
        });
      }
    }
  }

  getToolCall(toolCallId: string): ExportMessage['toolCall'] | undefined {
    return this.toolCallMap.get(toolCallId);
  }

  async sendUpdate(update: SessionUpdate): Promise<void> {
    switch (update.sessionUpdate) {
      case 'user_message_chunk':
        this.handleMessageChunk(
          'user',
          update.content,
          'user',
          undefined,
          agentAuthorOf(update._meta),
        );
        break;
      case 'agent_message_chunk': {
        // Extract usageMetadata from _meta if available
        const usageMeta = update._meta as
          | {
              usage?: {
                inputTokens?: number;
                outputTokens?: number;
                totalTokens?: number;
                thoughtTokens?: number;
                cachedReadTokens?: number;
              };
            }
          | undefined;
        const usageMetadata: GenerateContentResponseUsageMetadata | undefined =
          usageMeta?.usage
            ? {
                promptTokenCount: usageMeta.usage.inputTokens,
                candidatesTokenCount: usageMeta.usage.outputTokens,
                totalTokenCount: usageMeta.usage.totalTokens,
                thoughtsTokenCount: usageMeta.usage.thoughtTokens,
                cachedContentTokenCount: usageMeta.usage.cachedReadTokens,
              }
            : undefined;
        this.handleMessageChunk(
          'assistant',
          update.content,
          'assistant',
          usageMetadata,
          agentAuthorOf(update._meta),
        );
        break;
      }
      case 'agent_thought_chunk':
        this.handleMessageChunk('assistant', update.content, 'thinking');
        break;
      case 'tool_call':
        this.flushCurrentMessage();
        this.handleToolCallStart(update);
        break;
      case 'tool_call_update':
        this.handleToolCallUpdate(update);
        break;
      case 'plan':
        this.flushCurrentMessage();
        this.handlePlanUpdate(update);
        break;
      default:
        // Ignore other update types
        break;
    }
  }

  setActiveRecordId(recordId: string | null, timestamp?: string): void {
    const position =
      recordId === null ? undefined : this.recordPositions.get(recordId);
    if (position !== undefined) this.emitGoalStatesBefore(position);
    this.activeRecordId = recordId;
    this.activeRecordTimestamp = timestamp ?? null;
  }

  /**
   * Writes the Goal transitions journaled before `position`. A transition
   * waits for the next record so the `/goal …` line replayed from its own
   * record lands ahead of it. The buffered message is flushed before the
   * transition card, using a fresh uuid only when that buffer came from the
   * transition itself.
   */
  private emitGoalStatesBefore(position: number): void {
    while (
      this.pendingGoalStates.length > 0 &&
      this.pendingGoalStates[0]!.index < position
    ) {
      const { uuid, timestamp, payload } = this.pendingGoalStates.shift()!;
      // The buffered text may have been replayed from this very record (its
      // `/goal …` line). The record's uuid belongs to the transition, which
      // is what a snapshot's record references resolve to, so the text does
      // not take it as well.
      this.flushCurrentMessage(this.currentMessage?.sourceUuid === uuid);
      this.messages.push({
        uuid,
        sessionId: this.sessionId,
        timestamp,
        type: 'system',
        message: {
          role: 'system',
          parts: [{ text: describeGoalState(payload) }],
        },
        goalState: payload,
      });
    }
  }

  private getMessageTimestamp(): string {
    return this.activeRecordTimestamp ?? new Date().toISOString();
  }

  private getMessageUuid(): string {
    return this.activeRecordId ?? randomUUID();
  }

  private handleMessageChunk(
    role: 'user' | 'assistant',
    content: { type: string; text?: string },
    messageRole: 'user' | 'assistant' | 'thinking' = role,
    usageMetadata?: GenerateContentResponseUsageMetadata,
    author?: ExportMessageAuthor,
  ): void {
    if (content.type !== 'text' || !content.text) return;

    // A new message type, or another author (an agent's reply never merges
    // into the session's own text, nor into another reply): flush first.
    const sameMessage =
      this.currentMessage !== null &&
      this.currentMessage.type === role &&
      this.currentMessage.role === messageRole &&
      this.currentMessage.author?.name === author?.name &&
      (!author ||
        this.currentMessage.sourceUuid === (this.activeRecordId ?? undefined));
    if (this.currentMessage && !sameMessage) {
      this.flushCurrentMessage();
    }

    // Add to current message or create new one
    if (this.currentMessage && sameMessage) {
      this.currentMessage.parts.push({ text: content.text });
      // Keep the first source uuid for merged messages, but use the timestamp
      // of the latest record that contributed text to the buffer.
      if (this.activeRecordTimestamp) {
        this.currentMessage.sourceTimestamp = this.activeRecordTimestamp;
      }
      // Merge usageMetadata if provided (for assistant messages)
      if (usageMetadata && role === 'assistant') {
        this.currentMessage.usageMetadata = usageMetadata;
      }
    } else {
      this.currentMessage = {
        type: role,
        role: messageRole,
        parts: [{ text: content.text }],
        sourceUuid: this.activeRecordId ?? undefined,
        sourceTimestamp: this.activeRecordTimestamp ?? undefined,
        ...(usageMetadata && role === 'assistant' ? { usageMetadata } : {}),
        ...(author ? { author } : {}),
      };
    }
  }

  private handleToolCallStart(update: ToolCall): void {
    const toolCall: ExportMessage['toolCall'] = {
      toolCallId: update.toolCallId,
      kind: update.kind || 'other',
      title:
        typeof update.title === 'string' ? update.title : update.title || '',
      status: update.status || 'pending',
      rawInput: update.rawInput as string | object | undefined,
      ...(isShellResultDisplay(update.rawOutput)
        ? { rawOutput: update.rawOutput }
        : {}),
      locations: update.locations,
      timestamp: Date.now(),
    };

    this.toolCallMap.set(update.toolCallId, toolCall);

    // Immediately add tool call to messages to preserve order
    const uuid = this.getMessageUuid();
    this.messages.push({
      uuid,
      sessionId: this.sessionId,
      timestamp: this.getMessageTimestamp(),
      type: 'tool_call',
      toolCall,
    });
  }

  private handleToolCallUpdate(update: {
    toolCallId: string;
    status?: 'pending' | 'in_progress' | 'completed' | 'failed' | null;
    title?: string | null;
    content?: Array<{ type: string; [key: string]: unknown }> | null;
    kind?: string | null;
    rawOutput?: unknown;
  }): void {
    const toolCall = this.toolCallMap.get(update.toolCallId);
    if (toolCall) {
      // Update the tool call in place
      if (update.status) toolCall.status = update.status;
      if (update.content) toolCall.content = update.content;
      if (isShellResultDisplay(update.rawOutput))
        toolCall.rawOutput = update.rawOutput;
      if (update.title)
        toolCall.title = typeof update.title === 'string' ? update.title : '';
    }
  }

  private handlePlanUpdate(update: {
    entries: Array<{
      content: string;
      status: 'pending' | 'in_progress' | 'completed';
      priority?: string;
    }>;
  }): void {
    // Create a tool_call message for plan updates (TodoWriteTool)
    // This ensures todos appear at the correct position in the chat
    const uuid = this.getMessageUuid();
    const timestamp = this.getMessageTimestamp();

    // Format entries as markdown checklist text for UpdatedPlanToolCall.parsePlanEntries
    const todoText = update.entries
      .map((entry) => {
        const checkbox =
          entry.status === 'completed'
            ? '[x]'
            : entry.status === 'in_progress'
              ? '[-]'
              : '[ ]';
        return `- ${checkbox} ${entry.content}`;
      })
      .join('\n');

    const todoContent = [
      {
        type: 'content' as const,
        content: {
          type: 'text',
          text: todoText,
        },
      },
    ];

    this.messages.push({
      uuid,
      sessionId: this.sessionId,
      timestamp,
      type: 'tool_call',
      toolCall: {
        toolCallId: uuid, // Use the same uuid as toolCallId for plan updates
        kind: 'todowrite',
        title: 'TodoList',
        status: 'completed',
        content: todoContent,
        timestamp: Date.parse(timestamp),
      },
    });
  }

  private flushCurrentMessage(freshUuid = false): void {
    if (!this.currentMessage) return;

    // Identity belongs to the record the message was buffered from, captured
    // when the buffer was created: resolving it here would read whichever
    // record is active by the time the buffer is flushed. A Goal transition is
    // the exception: text replayed from the transition's own record keeps that
    // record's timestamp but not its uuid, so a snapshot's record references
    // resolve to the transition alone.
    const uuid = freshUuid
      ? randomUUID()
      : (this.currentMessage.sourceUuid ?? this.getMessageUuid());
    const timestamp =
      this.currentMessage.sourceTimestamp ?? this.getMessageTimestamp();
    const exportMessage: ExportMessage = {
      uuid,
      sessionId: this.sessionId,
      timestamp,
      type: this.currentMessage.type,
      message: {
        role: this.currentMessage.role,
        parts: this.currentMessage.parts,
      },
    };

    if (this.currentMessage.author) {
      exportMessage.author = this.currentMessage.author;
    }

    // Add usageMetadata for assistant messages
    if (
      this.currentMessage.type === 'assistant' &&
      this.currentMessage.usageMetadata
    ) {
      exportMessage.usageMetadata = this.currentMessage.usageMetadata;
    }

    this.messages.push(exportMessage);

    this.currentMessage = null;
  }

  flushMessages(): void {
    this.emitGoalStatesBefore(Number.POSITIVE_INFINITY);
    this.flushCurrentMessage();
  }

  getMessages(): ExportMessage[] {
    return this.messages;
  }
}

/**
 * The workspace agent behind a replayed `agent_message` / `agent_mention`
 * update (`_meta.qwenAgentMessage.author`), when there is one.
 */
function agentAuthorOf(meta: unknown): ExportMessageAuthor | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  const parsed = parseQwenAgentMessageMeta(
    (meta as Record<string, unknown>)[QWEN_AGENT_MESSAGE_META_KEY],
  );
  const name = parsed?.author?.name.trim();
  return name ? { name } : undefined;
}

/**
 * Collects session data from ChatRecord[] using HistoryReplayer.
 * Returns the raw ExportSessionData (SSOT) without normalization.
 */
export async function collectSessionData(
  conversation: {
    sessionId: string;
    startTime: string;
    messages: ChatRecord[];
  },
  config: ExportConfig,
): Promise<ExportSessionData> {
  // Create export session context
  const exportContext = new ExportSessionContext(
    conversation.sessionId,
    config,
    conversation.messages,
  );

  // Create history replayer with export context
  const replayer = new HistoryReplayer(exportContext);

  // Replay chat records to build export messages
  await replayer.replay(conversation.messages);

  // Flush any buffered messages
  exportContext.flushMessages();

  // Get the export messages
  const messages = exportContext.getMessages();

  // Extract metadata from conversation
  const metadata = await collectSessionMetadata(conversation, config);

  return {
    sessionId: conversation.sessionId,
    startTime: conversation.startTime,
    messages,
    metadata,
  };
}

/**
 * Incremental equivalent of {@link collectSessionMetadata} that processes one
 * active-branch ChatRecord at a time without retaining raw records or full
 * tool-call argument payloads in V8 heap.
 */
export class SessionMetadataAccumulator {
  private sawFirstRecord = false;
  private cwd = '';
  private gitBranch: string | undefined;
  private model: string | undefined;
  private promptCount = 0;
  private totalTokens = 0;
  private lastValidContext: {
    totalTokenCount: number;
    contextWindowSize: number;
  } | null = null;
  private lastContextWindowSize: number | undefined;
  private linesAdded = 0;
  private linesRemoved = 0;
  private readonly writtenFilePaths = new Set<string>();
  private readonly argsFilePathById = new Map<string, string | undefined>();
  private readonly argsFilePathByName = new Map<
    string,
    Array<string | undefined>
  >();
  private readonly byNameCursor = new Map<string, number>();

  constructor(
    private readonly sessionId: string,
    private readonly startTime: string,
    private readonly config: ExportConfig,
  ) {}

  add(record: ChatRecord): void {
    if (!this.sawFirstRecord) {
      this.sawFirstRecord = true;
      this.cwd = record.cwd ?? '';
      this.gitBranch = record.gitBranch;
    }

    if (record.type === 'user') {
      this.promptCount += 1;
      return;
    }

    if (record.type === 'assistant') {
      if (!this.model && record.model) {
        this.model = record.model;
      }
      if (record.usageMetadata) {
        this.totalTokens += record.usageMetadata.totalTokenCount ?? 0;
      }
      if (record.contextWindowSize !== undefined) {
        this.lastContextWindowSize = record.contextWindowSize;
        if (record.usageMetadata?.totalTokenCount !== undefined) {
          this.lastValidContext = {
            totalTokenCount: record.usageMetadata.totalTokenCount,
            contextWindowSize: record.contextWindowSize,
          };
        }
      }
      if (record.message?.parts) {
        for (const part of record.message.parts) {
          if (!('functionCall' in part) || !part.functionCall?.name) continue;
          const normalizedArgs = normalizeFunctionCallArgs(
            part.functionCall.args,
          );
          if (!normalizedArgs) continue;
          const filePath =
            typeof normalizedArgs['file_path'] === 'string' &&
            normalizedArgs['file_path'].length > 0
              ? normalizedArgs['file_path']
              : undefined;
          const callId =
            typeof part.functionCall.id === 'string'
              ? part.functionCall.id
              : null;
          if (callId) {
            this.argsFilePathById.set(callId, filePath);
          }
          const toolName = part.functionCall.name;
          let queue = this.argsFilePathByName.get(toolName);
          if (!queue) {
            queue = [];
            this.argsFilePathByName.set(toolName, queue);
          }
          queue.push(filePath);
        }
      }
      return;
    }

    if (record.type !== 'tool_result') return;

    const taskTokens = extractTaskToolTokens(record);
    if (taskTokens > 0) {
      this.totalTokens += taskTokens;
    }

    if (isInternalCodeModeToolResult(record) || !record.toolCallResult) return;

    const toolName = extractToolNameFromRecord(record);
    const callId = getExplicitToolResultCallId(record);
    const hasArgsFromId = Boolean(callId && this.argsFilePathById.has(callId));
    let argFilePath = hasArgsFromId
      ? this.argsFilePathById.get(callId!)
      : undefined;
    if (!hasArgsFromId && toolName) {
      const queue = this.argsFilePathByName.get(toolName);
      if (queue && queue.length > 0) {
        const cursor = this.byNameCursor.get(toolName) ?? 0;
        argFilePath = queue[cursor];
        this.byNameCursor.set(toolName, cursor + 1);
      }
    }

    const { resultDisplay } = record.toolCallResult;
    if (
      resultDisplay &&
      typeof resultDisplay === 'object' &&
      'fileName' in resultDisplay
    ) {
      const display = resultDisplay as {
        fileName: string;
        originalContent?: string | null;
        newContent?: string;
        diffStat?: { model_added_lines?: number; model_removed_lines?: number };
        truncatedForSession?: boolean;
      };
      const hasOriginalContent = 'originalContent' in display;
      const hasNewContent = 'newContent' in display;
      const filePath =
        typeof display.fileName === 'string'
          ? argFilePath || display.fileName
          : 'unknown';

      if (hasOriginalContent || hasNewContent) {
        this.writtenFilePaths.add(filePath);
        if (display.diffStat) {
          this.linesAdded += display.diffStat.model_added_lines ?? 0;
          this.linesRemoved += display.diffStat.model_removed_lines ?? 0;
        } else if (!display.truncatedForSession) {
          const oldText = String(display.originalContent ?? '');
          const newText = String(display.newContent ?? '');
          const oldLines = oldText
            .split('\n')
            .filter((line) => line.length > 0).length;
          const newLines = newText
            .split('\n')
            .filter((line) => line.length > 0).length;
          this.linesAdded += newLines;
          this.linesRemoved += oldLines;
        }
      }
    }
  }

  async finish(): Promise<ExportMetadata> {
    let gitRepo: string | undefined;
    if (this.cwd) {
      const { getGitRepoName } = await import(
        '../../../utils/deferred-core-runtime.js'
      );
      gitRepo = getGitRepoName(this.cwd);
    }

    const contextUsagePercent = this.lastValidContext
      ? Math.round(
          (this.lastValidContext.totalTokenCount /
            this.lastValidContext.contextWindowSize) *
            100 *
            10,
        ) / 10
      : undefined;
    const contextWindowSize = this.lastValidContext
      ? this.lastValidContext.contextWindowSize
      : this.lastContextWindowSize;

    return {
      sessionId: this.sessionId,
      startTime: this.startTime,
      exportTime: new Date().toISOString(),
      cwd: this.cwd,
      gitRepo,
      gitBranch: this.gitBranch,
      model: this.model,
      channel: this.config.getChannel?.(),
      promptCount: this.promptCount,
      contextUsagePercent,
      contextWindowSize,
      totalTokens: this.totalTokens,
      filesWritten: this.writtenFilePaths.size,
      linesAdded: this.linesAdded,
      linesRemoved: this.linesRemoved,
      uniqueFiles: Array.from(this.writtenFilePaths),
    };
  }
}

/**
 * Streaming collector + normalizer for Markdown/JSON/JSONL exports. Replays
 * and normalizes one active-branch ChatRecord at a time so the full raw
 * ChatRecord[] array never needs to reside in V8 heap.
 */
export class StreamingExportCollector {
  private readonly metadataAcc: SessionMetadataAccumulator;
  private readonly exportContext: ExportSessionContext;
  private readonly replayer: HistoryReplayer;
  private readonly deferredOrphans: ExportMessage[] = [];
  private readonly deferredOrphanById = new Map<string, ExportMessage>();
  private readonly pendingUsageByUuid = new Map<
    string,
    GenerateContentResponseUsageMetadata
  >();
  private recordIndex = 0;

  constructor(
    private readonly sessionId: string,
    private readonly startTime: string,
    private readonly config: ExportConfig,
  ) {
    this.metadataAcc = new SessionMetadataAccumulator(
      sessionId,
      startTime,
      config,
    );
    this.exportContext = new ExportSessionContext(sessionId, config, []);
    this.replayer = new HistoryReplayer(this.exportContext);
  }

  async addRecord(record: ChatRecord): Promise<void> {
    this.metadataAcc.add(record);
    this.exportContext.registerRecord(record, this.recordIndex);
    this.recordIndex += 1;
    await this.replayer.replayRecord(record);

    if (
      record.type === 'tool_result' &&
      !isInternalCodeModeToolResult(record)
    ) {
      const toolCallMessage = buildToolCallMessageFromResult(
        record,
        this.config,
      );
      if (toolCallMessage?.toolCall) {
        const callId = toolCallMessage.toolCall.toolCallId;
        const existing = this.exportContext.getToolCall(callId);
        if (existing) {
          mergeToolCallData(existing, toolCallMessage.toolCall);
        } else {
          const orphan = this.deferredOrphanById.get(callId);
          if (orphan?.toolCall) {
            mergeToolCallData(orphan.toolCall, toolCallMessage.toolCall);
          } else {
            this.deferredOrphanById.set(callId, toolCallMessage);
            this.deferredOrphans.push(toolCallMessage);
          }
        }
      }
    } else if (record.type === 'assistant' && record.usageMetadata) {
      this.pendingUsageByUuid.set(record.uuid, record.usageMetadata);
    }
  }

  async finish(): Promise<ExportSessionData> {
    await this.replayer.finalizeReplay();
    this.exportContext.flushMessages();
    const messages = this.exportContext.getMessages();

    for (const orphan of this.deferredOrphans) {
      if (!orphan.toolCall) continue;
      const existing = this.exportContext.getToolCall(
        orphan.toolCall.toolCallId,
      );
      if (existing) {
        mergeToolCallData(existing, orphan.toolCall);
      } else {
        messages.push(orphan);
      }
    }

    if (this.pendingUsageByUuid.size > 0) {
      const assistantMessageIndexByUuid = new Map<string, number>();
      messages.forEach((message, index) => {
        if (
          message.type === 'assistant' &&
          (message.message?.role !== 'thinking' ||
            !assistantMessageIndexByUuid.has(message.uuid))
        ) {
          assistantMessageIndexByUuid.set(message.uuid, index);
        }
      });
      for (const [uuid, usageMetadata] of this.pendingUsageByUuid) {
        const existingIndex = assistantMessageIndexByUuid.get(uuid);
        if (
          existingIndex !== undefined &&
          !messages[existingIndex]!.usageMetadata
        ) {
          messages[existingIndex]!.usageMetadata = usageMetadata;
        }
      }
    }

    const metadata = await this.metadataAcc.finish();
    return {
      sessionId: this.sessionId,
      startTime: this.startTime,
      messages,
      metadata,
    };
  }
}
