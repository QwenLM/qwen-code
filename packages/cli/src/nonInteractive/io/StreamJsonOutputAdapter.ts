/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type {
  Config,
  ServerLlmStreamEvent,
  ToolCallRequestInfo,
  McpToolProgressData,
  ShellProgressData,
} from '@qwen-code/qwen-code-core';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import type {
  CLIAssistantMessage,
  CLIMessage,
  CLIPartialAssistantMessage,
  CLIResultMessage,
  ControlMessage,
  StreamEvent,
  TextBlock,
  ThinkingBlock,
  ToolUseBlock,
} from '../types.js';
import {
  BaseJsonOutputAdapter,
  type MessageState,
  type ResultOptions,
  type JsonOutputAdapterInterface,
} from './BaseJsonOutputAdapter.js';
import { observeHeadlessToolResultWire } from '../tool-result-boundary-diagnostics.js';

/**
 * Stream JSON output adapter that emits messages immediately
 * as they are completed during the streaming process.
 * Supports both main agent and subagent messages through distinct APIs.
 */
export class StreamJsonOutputAdapter
  extends BaseJsonOutputAdapter
  implements JsonOutputAdapterInterface
{
  private mainTurnMessageStartEmitted = false;
  private lastGoalStateSignature: string | undefined;
  private readonly outputStream: NodeJS.WritableStream;

  constructor(
    config: Config,
    private readonly includePartialMessages: boolean,
    outputStream?: NodeJS.WritableStream,
  ) {
    super(config);
    this.outputStream = outputStream ?? process.stdout;
  }

  /**
   * Emits message immediately to the output stream (stream mode).
   */
  protected emitMessageImpl(message: CLIMessage | ControlMessage): void {
    // Track assistant messages for result generation
    if (
      typeof message === 'object' &&
      message !== null &&
      'type' in message &&
      message.type === 'assistant'
    ) {
      this.updateLastAssistantMessage(message as CLIAssistantMessage);
    }

    // Emit messages immediately in stream mode
    const frame = `${JSON.stringify(message)}\n`;
    if ('session_id' in message) {
      observeHeadlessToolResultWire(message as CLIMessage, frame);
    }
    this.outputStream.write(frame);
  }

  /**
   * Control-plane messages (control_request / control_response) share the
   * same transport as data messages in stream mode.
   */
  protected override emitControlMessageImpl(message: ControlMessage): void {
    this.outputStream.write(`${JSON.stringify(message)}\n`);
  }

  /**
   * Stream mode emits stream events when includePartialMessages is enabled.
   */
  protected shouldEmitStreamEvents(): boolean {
    return this.includePartialMessages;
  }

  override startAssistantMessage(): void {
    this.mainTurnMessageStartEmitted = false;
    super.startAssistantMessage();
  }

  override restartAttempt(
    preserveText: boolean,
    discardedToolCalls: ToolCallRequestInfo[],
  ): void {
    if (preserveText) {
      // A preserving retry keeps the already-delivered text, so it must not run
      // the retraction branch: those frames are on the wire and still count as
      // the turn's answer. A buffered tool call still needs its synthetic
      // not-started result so transcript replay stays valid.
      if (discardedToolCalls.length === 0) {
        return;
      }
      if (
        this.mainAgentMessageState.messageStarted &&
        !this.mainAgentMessageState.finalized
      ) {
        this.finalizeAssistantMessage();
      }
      this.emitDiscardedAttemptToolResults(discardedToolCalls);
      // The base only trims the discarded tool blocks; closing the frame above
      // leaves `finalized` set, so the replacement attempt's first text would
      // be dropped. Start the successor's frame here, keeping the text that was
      // already delivered counted as this turn's answer.
      this.startAssistantMessageInternal(this.mainAgentMessageState);
      super.restartAttempt(true, discardedToolCalls);
      return;
    }
    // Stream frames cannot be retracted. Close the abandoned assistant first,
    // then pair every flushed tool_use with a synthetic not-started result so
    // transcript replay remains valid before the replacement attempt begins.
    if (
      this.mainAgentMessageState.messageStarted &&
      !this.mainAgentMessageState.finalized
    ) {
      this.finalizeAssistantMessage();
    }
    this.emitDiscardedAttemptToolResults(discardedToolCalls);
    super.restartAttempt(false, discardedToolCalls);
  }

  finalizeAssistantMessage(): CLIAssistantMessage {
    const message = this.finalizeAssistantMessageInternal(
      this.mainAgentMessageState,
      null,
    );
    if (this.mainTurnMessageStartEmitted && this.includePartialMessages) {
      const partial: CLIPartialAssistantMessage = {
        type: 'stream_event',
        uuid: randomUUID(),
        session_id: this.getSessionId(),
        parent_tool_use_id: null,
        event: { type: 'message_stop' },
      };
      this.emitMessageImpl(partial);
    }
    this.mainTurnMessageStartEmitted = false;
    return message;
  }

  emitResult(options: ResultOptions): CLIResultMessage {
    const resultMessage = this.buildResultMessage(
      options,
      this.lastAssistantMessage,
    );
    this.emitMessageImpl(resultMessage);
    return resultMessage;
  }

  emitMessage(message: CLIMessage | ControlMessage): void {
    // In stream mode, emit immediately
    this.emitMessageImpl(message);
  }

  send(message: CLIMessage | ControlMessage): void {
    this.emitMessage(message);
  }

  override processEvent(event: ServerLlmStreamEvent): void {
    if (event.type === LlmEventType.GoalState) {
      const signature = JSON.stringify(event.value);
      if (signature === this.lastGoalStateSignature) return;
      this.lastGoalStateSignature = signature;
      const partial: CLIPartialAssistantMessage = {
        type: 'stream_event',
        uuid: randomUUID(),
        session_id: this.getSessionId(),
        parent_tool_use_id: null,
        event: {
          type: 'goal_state',
          goal_state: event.value,
        },
      };
      this.emitMessageImpl(partial);
      return;
    }

    super.processEvent(event);
  }

  /**
   * Overrides base class hook to emit stream event when text block is created.
   */
  protected override onTextBlockCreated(
    state: MessageState,
    index: number,
    block: TextBlock,
    parentToolUseId: string | null,
  ): void {
    this.emitStreamEventIfEnabled(
      {
        type: 'content_block_start',
        index,
        content_block: block,
      },
      parentToolUseId,
    );
  }

  /**
   * Overrides base class hook to emit stream event when text is appended.
   */
  protected override onTextAppended(
    state: MessageState,
    index: number,
    fragment: string,
    parentToolUseId: string | null,
  ): void {
    this.emitStreamEventIfEnabled(
      {
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text: fragment },
      },
      parentToolUseId,
    );
  }

  /**
   * Overrides base class hook to emit stream event when thinking block is created.
   */
  protected override onThinkingBlockCreated(
    state: MessageState,
    index: number,
    block: ThinkingBlock,
    parentToolUseId: string | null,
  ): void {
    this.emitStreamEventIfEnabled(
      {
        type: 'content_block_start',
        index,
        content_block: block,
      },
      parentToolUseId,
    );
  }

  /**
   * Overrides base class hook to emit stream event when thinking is appended.
   */
  protected override onThinkingAppended(
    state: MessageState,
    index: number,
    fragment: string,
    parentToolUseId: string | null,
  ): void {
    this.emitStreamEventIfEnabled(
      {
        type: 'content_block_delta',
        index,
        delta: { type: 'thinking_delta', thinking: fragment },
      },
      parentToolUseId,
    );
  }

  /**
   * Overrides base class hook to emit stream event when tool_use block is created.
   */
  protected override onToolUseBlockCreated(
    state: MessageState,
    index: number,
    block: ToolUseBlock,
    parentToolUseId: string | null,
  ): void {
    this.emitStreamEventIfEnabled(
      {
        type: 'content_block_start',
        index,
        content_block: block,
      },
      parentToolUseId,
    );
  }

  /**
   * Overrides base class hook to emit stream event when tool_use input is set.
   */
  protected override onToolUseInputSet(
    state: MessageState,
    index: number,
    input: unknown,
    parentToolUseId: string | null,
  ): void {
    this.emitStreamEventIfEnabled(
      {
        type: 'content_block_delta',
        index,
        delta: {
          type: 'input_json_delta',
          partial_json: JSON.stringify(input),
        },
      },
      parentToolUseId,
    );
  }

  /**
   * Overrides base class hook to emit stream event when block is closed.
   */
  protected override onBlockClosed(
    state: MessageState,
    index: number,
    parentToolUseId: string | null,
  ): void {
    if (this.includePartialMessages) {
      this.emitStreamEventIfEnabled(
        {
          type: 'content_block_stop',
          index,
        },
        parentToolUseId,
      );
    }
  }

  /**
   * Overrides base class hook to emit message_start event when message is started.
   * Only emits once per turn for the main agent (guarded by mainTurnMessageStartEmitted),
   * so block-type transitions inside a single turn do not produce spurious message_start events.
   */
  protected override onEnsureMessageStarted(
    state: MessageState,
    parentToolUseId: string | null,
  ): void {
    if (parentToolUseId === null && !this.mainTurnMessageStartEmitted) {
      this.mainTurnMessageStartEmitted = true;
      this.emitStreamEventIfEnabled(
        {
          type: 'message_start',
          message: {
            id: state.messageId!,
            role: 'assistant',
            model: this.config.getModel(),
            content: [],
          },
        },
        null,
      );
    }
  }

  /**
   * Emits a tool progress stream event when partial messages are enabled.
   * This overrides the no-op in BaseJsonOutputAdapter.
   */
  override emitToolProgress(
    request: ToolCallRequestInfo,
    progress: McpToolProgressData | ShellProgressData,
  ): void {
    if (!this.includePartialMessages) {
      return;
    }

    const partial: CLIPartialAssistantMessage = {
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: this.getSessionId(),
      parent_tool_use_id: null,
      event: {
        type: 'tool_progress',
        tool_use_id: request.callId,
        content: progress,
      },
    };
    this.emitMessageImpl(partial);
  }

  /**
   * Emits stream events when partial messages are enabled.
   * This is a private method specific to StreamJsonOutputAdapter.
   * @param event - Stream event to emit
   * @param parentToolUseId - null for main agent, string for subagent
   */
  private emitStreamEventIfEnabled(
    event: StreamEvent,
    parentToolUseId: string | null,
  ): void {
    if (!this.includePartialMessages) {
      return;
    }

    const partial: CLIPartialAssistantMessage = {
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: this.getSessionId(),
      parent_tool_use_id: parentToolUseId,
      event,
    };
    this.emitMessageImpl(partial);
  }
}
