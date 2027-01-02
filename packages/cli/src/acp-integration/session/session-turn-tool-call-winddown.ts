/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Content,
  GenerateContentResponseUsageMetadata,
} from '@google/genai';
import { TURN_RESULT_TEXT_MAX_CHARS } from '@qwen-code/qwen-code-core/services/chat-record-validators.js';
import {
  formatTurnToolCallCapWindDownNotice,
  isTurnToolCallCapWindDown,
  TurnToolCallBudgetWarnings,
} from '@qwen-code/qwen-code-core/services/turn-tool-call-cap.js';
import {
  LoopType,
  type LoopStopDetail,
} from '@qwen-code/qwen-code-core/telemetry/types.js';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import type { ServerLlmStreamEvent } from '@qwen-code/qwen-code-core/core/turn.js';
import { insertAfterFunctionResponses } from '../../nonInteractive/nonInteractiveHelpers.js';

export interface ChannelDeliveryResponseBlock {
  parts: string[];
  chars: number;
  /**
   * When set, stop accumulating once `chars` reaches the cap; settle then
   * sees a length past the turn-result bound and flags truncation. Only set
   * for turns without a channel delivery — the delivery needs the full text,
   * and capped turns would otherwise retain a multi-megabyte answer in full
   * just to keep a truncated prefix.
   */
  capChars?: number;
}

export interface TurnCapResponseCapture {
  channelDelivery?: { finalText: string };
  turnResult?: { finalText: string };
  backgroundResponse?: (text: string) => Promise<void>;
  agentOutput: {
    beginResponse(): void;
    commitResponse(hasFunctionCalls: boolean): void;
    appendText(text: string): void;
    observeFinishReason(reason: string | undefined): void;
  };
}

export function beginChannelDeliveryResponseBlock(
  capture: TurnCapResponseCapture | undefined,
): ChannelDeliveryResponseBlock | undefined {
  capture?.agentOutput.beginResponse();
  if (capture?.channelDelivery) capture.channelDelivery.finalText = '';
  if (capture?.turnResult) capture.turnResult.finalText = '';
  if (
    !capture?.channelDelivery &&
    !capture?.turnResult &&
    !capture?.backgroundResponse
  ) {
    return undefined;
  }
  return {
    parts: [],
    chars: 0,
    ...(capture?.channelDelivery || capture?.backgroundResponse
      ? {}
      : { capChars: TURN_RESULT_TEXT_MAX_CHARS + 1 }),
  };
}

export function appendChannelDeliveryResponseText(
  responseBlock: ChannelDeliveryResponseBlock | undefined,
  text: string,
): void {
  if (!responseBlock) return;
  if (
    responseBlock.capChars !== undefined &&
    responseBlock.chars >= responseBlock.capChars
  ) {
    return;
  }
  responseBlock.parts.push(text);
  responseBlock.chars += text.length;
}

export function rewindChannelDeliveryResponseBlock(
  responseBlock: ChannelDeliveryResponseBlock | undefined,
  checkpoint: number,
): void {
  if (!responseBlock) return;
  const removed = responseBlock.parts.splice(checkpoint);
  for (const part of removed) responseBlock.chars -= part.length;
}

export function commitChannelDeliveryResponseBlock(
  capture: TurnCapResponseCapture | undefined,
  responseBlock: ChannelDeliveryResponseBlock | undefined,
  hasFunctionCalls: boolean,
): void {
  capture?.agentOutput.commitResponse(hasFunctionCalls);
  if (responseBlock && !hasFunctionCalls) {
    const finalText = responseBlock.parts.join('');
    if (capture?.channelDelivery) capture.channelDelivery.finalText = finalText;
    if (capture?.turnResult) capture.turnResult.finalText = finalText;
  }
}

interface DaemonBudgetLoopState {
  totalToolCalls: number;
}

interface BudgetWarningEntry {
  tracker: TurnToolCallBudgetWarnings;
  pending?: string;
}

const daemonBudgetWarnings = new WeakMap<object, BudgetWarningEntry>();

export function noteDaemonToolCallBudgetWarning(
  loopState: DaemonBudgetLoopState,
  cap: number,
): false {
  let entry = daemonBudgetWarnings.get(loopState);
  if (!entry) {
    entry = { tracker: new TurnToolCallBudgetWarnings() };
    daemonBudgetWarnings.set(loopState, entry);
  }
  const warning = entry.tracker.take(loopState.totalToolCalls, cap);
  if (warning) entry.pending = warning;
  return false;
}

export function pendingDaemonToolCallBudgetWarning(
  loopState: object,
): string | undefined {
  return daemonBudgetWarnings.get(loopState)?.pending;
}

export function attachBudgetWarning(
  nextMessage: Content | null,
  loopState: object | undefined,
): Content | null {
  if (!nextMessage?.parts || !loopState) return nextMessage;
  const entry = daemonBudgetWarnings.get(loopState);
  const warning = entry?.pending;
  if (!warning) return nextMessage;
  entry.pending = undefined;
  return {
    ...nextMessage,
    parts: insertAfterFunctionResponses(nextMessage.parts, [{ text: warning }]),
  };
}

export interface TurnCapWindDownSession {
  readonly config: {
    getLlmClient(): {
      runTurnToolCallCapWindDown?: (
        promptId: string,
        stop: { loopType: LoopType } & LoopStopDetail,
        signal: AbortSignal | undefined,
        modelOverride?: string,
      ) => Promise<ServerLlmStreamEvent[] | undefined>;
    };
    getModel(): string;
  };
  readonly messageEmitter: {
    emitNotice(text: string): Promise<void>;
    emitUsageMetadata(
      usage: GenerateContentResponseUsageMetadata,
      text?: string,
      durationMs?: number,
    ): Promise<void>;
  };
  emitModelText(
    text: string,
    attempt: object,
    thought?: boolean,
  ): Promise<void>;
  requestRouteKeyForModel(model: string): Promise<string>;
  recordPromptTokenCount(
    usageMetadata: GenerateContentResponseUsageMetadata,
    routeKey?: string,
  ): void;
}

/**
 * Runs the tool-free wind-down summary for the ACP restore path, whose
 * restored function calls bypassed the client's streamed tool-call cap.
 * Returns false when the summary was unavailable so the caller keeps the
 * existing loop-detected error path.
 */
export async function runRestoreTurnToolCallCapWindDown(
  session: TurnCapWindDownSession,
  promptId: string,
  loopState: { loopType?: LoopType; loopDetail?: LoopStopDetail },
  signal: AbortSignal,
  responseCapture: TurnCapResponseCapture,
  modelOverride: string | undefined,
): Promise<boolean> {
  const client = session.config.getLlmClient();
  if (typeof client.runTurnToolCallCapWindDown !== 'function') return false;
  const model = modelOverride ?? session.config.getModel();
  const events = await client.runTurnToolCallCapWindDown(
    promptId,
    {
      loopType: LoopType.TURN_TOOL_CALL_CAP,
      ...(loopState.loopDetail ?? {}),
    },
    signal,
    model,
  );
  if (!events) return false;
  const requestRouteKey = await session.requestRouteKeyForModel(model);
  const responseBlock = beginChannelDeliveryResponseBlock(responseCapture);
  const modelTextAttempt = {};
  let usageMetadata: GenerateContentResponseUsageMetadata | undefined;
  for (const event of events) {
    switch (event.type) {
      case LlmEventType.Content:
        if (!event.value) break;
        if (!responseCapture.backgroundResponse) {
          await session.emitModelText(event.value, modelTextAttempt);
        }
        responseCapture.agentOutput.appendText(event.value);
        appendChannelDeliveryResponseText(responseBlock, event.value);
        break;
      case LlmEventType.Thought:
        if (event.text) {
          await session.emitModelText(event.text, modelTextAttempt, true);
        }
        break;
      case LlmEventType.Finished:
        usageMetadata = event.value.usageMetadata ?? usageMetadata;
        responseCapture.agentOutput.observeFinishReason(event.value.reason);
        break;
      default:
        break;
    }
  }
  if (responseCapture.backgroundResponse) {
    await responseCapture.backgroundResponse(
      responseBlock?.parts.join('') ?? '',
    );
  }
  commitChannelDeliveryResponseBlock(responseCapture, responseBlock, false);
  if (usageMetadata) {
    session.recordPromptTokenCount(usageMetadata, requestRouteKey);
    await session.messageEmitter.emitUsageMetadata(usageMetadata, '', 0);
  }
  await session.messageEmitter.emitNotice(
    formatTurnToolCallCapWindDownNotice(loopState.loopDetail ?? {}),
  );
  return true;
}

export function isGracefulStop(
  loopStop: ({ loopType?: LoopType } & LoopStopDetail) | undefined,
): boolean {
  return isTurnToolCallCapWindDown(loopStop);
}

export async function finishGracefulSharedRound(
  loopStop: { loopType?: LoopType } & LoopStopDetail,
  functionCalls: unknown[],
  toolRequests: unknown[],
  messageEmitter: { emitNotice(text: string): Promise<void> },
): Promise<void> {
  functionCalls.length = 0;
  toolRequests.length = 0;
  await messageEmitter.emitNotice(
    formatTurnToolCallCapWindDownNotice(loopStop),
  );
}
