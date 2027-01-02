/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Qwen Session Update Handler
 *
 * Handles session updates from ACP and dispatches them to appropriate callbacks
 */

import { logger } from '../utils/logger.js';
import type {
  SessionNotification,
  AvailableCommand,
} from '@agentclientprotocol/sdk';
import type { SessionUpdateMeta } from '../types/acpTypes.js';
import type { ApprovalModeValue } from '../types/approvalModeValueTypes.js';
import type {
  QwenAgentCallbacks,
  UsageStatsPayload,
} from '../types/chatTypes.js';

/**
 * Qwen Session Update Handler class
 * Processes various session update events and calls appropriate callbacks
 */
export class QwenSessionUpdateHandler {
  private callbacks: QwenAgentCallbacks;

  constructor(callbacks: QwenAgentCallbacks) {
    this.callbacks = callbacks;
  }

  /**
   * Update callbacks
   *
   * @param callbacks - New callback collection
   */
  updateCallbacks(callbacks: QwenAgentCallbacks): void {
    this.callbacks = callbacks;
  }

  /**
   * Handle session update
   *
   * @param data - ACP session update data
   */
  handleSessionUpdate(data: SessionNotification): void {
    const update = data.update;
    const sessionUpdate = (update as { sessionUpdate?: string }).sessionUpdate;

    switch (sessionUpdate) {
      case 'user_message_chunk': {
        const text = this.getTextContent(
          (update as { content?: unknown }).content,
        );
        if (text && this.callbacks.onStreamChunk) {
          this.callbacks.onStreamChunk(text);
        }
        break;
      }

      case 'agent_message_chunk': {
        const meta = (update as { _meta?: SessionUpdateMeta | null })._meta;
        const stopReason =
          meta?.source === 'stop_hook_notice' &&
          typeof meta.stopReason === 'string'
            ? meta.stopReason
            : undefined;
        const text =
          stopReason ??
          this.getTextContent((update as { content?: unknown }).content);
        // An older CLI with MessageRewriteMiddleware active emits a rewritten
        // summary (_meta.rewritten === true) in addition to the original chunk, and
        // both carry qwenDiscreteMessage. Persist only the original here so the
        // notification is not stored twice; the rewritten copy falls through to
        // onStreamChunk like any other streamed text.
        const isDiscreteMessage =
          (meta?.qwenDiscreteMessage === true ||
            meta?.source === 'background_notification') &&
          meta?.rewritten !== true;
        if (text && isDiscreteMessage && this.callbacks.onMessage) {
          const source =
            typeof meta?.source === 'string' ? meta.source : undefined;
          // Forward the originating ACP session id so the webview can persist
          // background-notification follow-ups against the conversation that
          // owns the session, not whichever conversation happens to be active
          // in the panel right now. Without this, switching conversations
          // between triggering a background task and receiving its reply leaks
          // the reply (and its full chat-history context) into the wrong
          // conversation's persisted message store.
          const sessionId =
            typeof data.sessionId === 'string' ? data.sessionId : undefined;
          this.callbacks.onMessage({
            role: 'assistant',
            content: text,
            timestamp:
              typeof meta?.timestamp === 'number' ? meta.timestamp : Date.now(),
            ...(source ? { source } : {}),
            ...(sessionId ? { sessionId } : {}),
          });
        } else if (
          text &&
          stopReason === undefined &&
          this.callbacks.onStreamChunk
        ) {
          this.callbacks.onStreamChunk(text);
        }
        this.emitUsageMeta(meta);
        break;
      }

      case 'agent_thought_chunk': {
        const text = this.getTextContent(
          (update as { content?: unknown }).content,
        );
        if (text) {
          if (this.callbacks.onThoughtChunk) {
            this.callbacks.onThoughtChunk(text);
          } else if (this.callbacks.onStreamChunk) {
            // Fallback to regular stream processing
            logger.log(
              '[SessionUpdateHandler] 🧠 Falling back to onStreamChunk',
            );
            this.callbacks.onStreamChunk(text);
          }
        }
        this.emitUsageMeta(
          (update as { _meta?: SessionUpdateMeta | null })._meta,
        );
        break;
      }

      case 'tool_call': {
        // Handle new tool call
        if (this.callbacks.onToolCall && 'toolCallId' in update) {
          const meta = update._meta as SessionUpdateMeta | undefined;
          const timestamp =
            typeof meta?.timestamp === 'number' ? meta.timestamp : undefined;
          this.callbacks.onToolCall({
            toolCallId: update.toolCallId as string,
            kind: (update.kind as string) || undefined,
            title: (update.title as string) || undefined,
            status: (update.status as string) || undefined,
            rawInput: update.rawInput,
            rawOutput: (update as { rawOutput?: unknown }).rawOutput,
            content: update.content as
              | Array<Record<string, unknown>>
              | undefined,
            locations: update.locations as
              | Array<{ path: string; line?: number | null }>
              | undefined,
            ...(timestamp !== undefined && { timestamp }),
          });
        }
        break;
      }

      case 'tool_call_update': {
        if (!('toolCallId' in update)) {
          break;
        }
        if (
          update.status === undefined &&
          update.content === undefined &&
          update.title === undefined &&
          update.kind === undefined &&
          update.rawInput === undefined &&
          (update as { rawOutput?: unknown }).rawOutput === undefined &&
          update.locations === undefined
        ) {
          break;
        }
        if (this.callbacks.onToolCall && 'toolCallId' in update) {
          const meta = update._meta as SessionUpdateMeta | undefined;
          const timestamp =
            typeof meta?.timestamp === 'number' ? meta.timestamp : undefined;
          this.callbacks.onToolCall({
            toolCallId: update.toolCallId as string,
            kind: (update.kind as string) || undefined,
            title: (update.title as string) || undefined,
            status: (update.status as string) || undefined,
            rawInput: update.rawInput,
            rawOutput: (update as { rawOutput?: unknown }).rawOutput,
            content: update.content as
              | Array<Record<string, unknown>>
              | undefined,
            locations: update.locations as
              | Array<{ path: string; line?: number | null }>
              | undefined,
            ...(timestamp !== undefined && { timestamp }),
          });
        }
        break;
      }

      case 'plan': {
        if ('entries' in update) {
          const entries = update.entries as Array<{
            content: string;
            priority: 'high' | 'medium' | 'low';
            status: 'pending' | 'in_progress' | 'completed';
          }>;

          if (this.callbacks.onPlan) {
            this.callbacks.onPlan(entries);
          } else if (this.callbacks.onStreamChunk) {
            // Fallback to stream processing
            const planText =
              '\n📋 Plan:\n' +
              entries
                .map(
                  (entry, i) =>
                    `${i + 1}. [${entry.priority}] ${entry.content}`,
                )
                .join('\n');
            this.callbacks.onStreamChunk(planText);
          }
        }
        break;
      }

      case 'current_mode_update': {
        // Notify UI about mode change
        try {
          const modeId = (
            update as unknown as { currentModeId?: ApprovalModeValue }
          ).currentModeId;
          if (modeId && this.callbacks.onModeChanged) {
            this.callbacks.onModeChanged(modeId);
          }
        } catch (err) {
          logger.warn(
            '[SessionUpdateHandler] Failed to handle mode update',
            err,
          );
        }
        break;
      }

      case 'available_commands_update': {
        // Notify UI about available commands
        try {
          const commands = (
            update as unknown as { availableCommands?: AvailableCommand[] }
          ).availableCommands;
          if (commands && this.callbacks.onAvailableCommands) {
            this.callbacks.onAvailableCommands(commands);
          }

          const meta = (update as { _meta?: SessionUpdateMeta | null })._meta;
          if (this.callbacks.onAvailableSkills) {
            this.callbacks.onAvailableSkills(meta?.availableSkills ?? []);
          }
        } catch (err) {
          logger.warn(
            '[SessionUpdateHandler] Failed to handle available commands update',
            err,
          );
        }
        break;
      }

      default:
        logger.log(
          '[SessionUpdateHandler] Unhandled session update type:',
          sessionUpdate,
        );
        break;
    }
  }

  private getTextContent(content: unknown): string | undefined {
    if (!content || typeof content !== 'object') {
      return undefined;
    }
    const text = (content as { text?: unknown }).text;
    return typeof text === 'string' ? text : undefined;
  }

  private emitUsageMeta(meta?: SessionUpdateMeta | null): void {
    if (!meta || !this.callbacks.onUsageUpdate) {
      return;
    }

    const raw = meta.usage as Record<string, unknown> | null | undefined;
    if (!raw && meta.durationMs == null) return;
    const usage = raw
      ? {
          // SDK field names
          inputTokens:
            (raw['inputTokens'] as number | null | undefined) ??
            (raw['promptTokens'] as number | null | undefined),
          outputTokens:
            (raw['outputTokens'] as number | null | undefined) ??
            (raw['completionTokens'] as number | null | undefined),
          thoughtTokens:
            (raw['thoughtTokens'] as number | null | undefined) ??
            (raw['thoughtsTokens'] as number | null | undefined),
          totalTokens: raw['totalTokens'] as number | null | undefined,
          cachedReadTokens:
            (raw['cachedReadTokens'] as number | null | undefined) ??
            (raw['cachedTokens'] as number | null | undefined),
          cachedWriteTokens: raw['cachedWriteTokens'] as
            | number
            | null
            | undefined,
          // Legacy compat
          promptTokens:
            (raw['promptTokens'] as number | null | undefined) ??
            (raw['inputTokens'] as number | null | undefined),
          completionTokens:
            (raw['completionTokens'] as number | null | undefined) ??
            (raw['outputTokens'] as number | null | undefined),
          thoughtsTokens:
            (raw['thoughtsTokens'] as number | null | undefined) ??
            (raw['thoughtTokens'] as number | null | undefined),
          cachedTokens:
            (raw['cachedTokens'] as number | null | undefined) ??
            (raw['cachedReadTokens'] as number | null | undefined),
        }
      : undefined;

    const payload: UsageStatsPayload = {
      usage,
      durationMs: meta.durationMs ?? undefined,
    };

    this.callbacks.onUsageUpdate(payload);
  }
}
