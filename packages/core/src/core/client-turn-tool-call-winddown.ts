/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import {
  formatTurnToolCallCapWindDownRequest,
  type TurnToolCallCap,
} from '../services/turn-tool-call-cap.js';
import {
  LoopType,
  type LoopStopDetail,
  type MemoryRecallDiscardReason,
} from '../telemetry/types.js';
import type { AgentOutputMessageCapture } from '../telemetry/detailed-span-attributes.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import type { LlmChat } from './llm-chat.js';
import type { MessageDisplayDispatcher } from './message-display-dispatcher.js';
import { SendMessageType } from './send-message-type.js';
import { LlmEventType, Turn, type ServerLlmStreamEvent } from './turn.js';

const debugLogger = createDebugLogger('CLIENT_TURN_TOOL_CALL_CAP');

export type TurnToolCallCapWindDownStop = {
  loopType: LoopType;
} & LoopStopDetail;

export interface ClientTurnToolCallCapWindDownHost {
  readonly config: { getModel(): string };
  getChat(): LlmChat;
  getHistoryLength(): number;
  truncateHistory(keepCount: number): void;
}

/**
 * Appends the one-shot soft budget reminder to a tool-result turn after its
 * functionResponse parts, preserving call/response pairing.
 */
export function appendWarning(
  toolCallCap: Pick<TurnToolCallCap, 'takeBudgetWarning'>,
  requestToSend: Array<Part | string>,
): void {
  if (
    requestToSend.some(
      (part) =>
        typeof part === 'object' && part !== null && 'functionResponse' in part,
    )
  ) {
    const warning = toolCallCap.takeBudgetWarning();
    if (warning) requestToSend.push({ text: warning });
  }
}

/**
 * Runs the one-shot tool-free wind-down summary after the turn tool-call cap
 * stops a round. Returns validated summary events or undefined when the
 * request is unavailable, fails, attempts a tool call, or produces no visible
 * text.
 */
export async function run(
  host: ClientTurnToolCallCapWindDownHost,
  promptId: string,
  stop: TurnToolCallCapWindDownStop,
  signal: AbortSignal | undefined,
  modelOverride?: string,
): Promise<ServerLlmStreamEvent[] | undefined> {
  if (!signal || signal.aborted) return undefined;
  const historyBefore = host.getHistoryLength();
  const events: ServerLlmStreamEvent[] = [];
  let summaryText = '';
  let invalidResponse = false;
  try {
    const model = modelOverride ?? host.config.getModel();
    const windDownTurn = new Turn(host.getChat(), promptId);
    const stream = windDownTurn.run(
      model,
      [{ text: formatTurnToolCallCapWindDownRequest(stop) }],
      signal,
      undefined,
      {
        requestConfig: { tools: [], toolConfig: undefined },
        throwErrors: true,
        turnToolCallWindDown: true,
      },
    );
    for await (const event of stream) {
      if (event.type === LlmEventType.Content) {
        summaryText += event.value;
        events.push(event);
      } else if (
        event.type === LlmEventType.Thought ||
        event.type === LlmEventType.Citation ||
        event.type === LlmEventType.Finished
      ) {
        events.push(event);
      } else {
        invalidResponse = true;
        break;
      }
    }
    if (invalidResponse || summaryText.trim().length === 0) {
      if (host.getHistoryLength() > historyBefore) {
        host.truncateHistory(historyBefore);
      }
      return undefined;
    }
    return events;
  } catch (error) {
    if (host.getHistoryLength() > historyBefore) {
      host.truncateHistory(historyBefore);
    }
    debugLogger.debug(
      `Turn tool-call cap wind-down failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

export interface FinishClientCapWindDownArgs {
  client: {
    lastApiCompletionTimestamp: number | null;
    cancelPendingMemoryPrefetch(reason: MemoryRecallDiscardReason): void;
    fireLoopDetectedStopFailure(loopType: string | null): void;
    runTurnToolCallCapWindDown(
      promptId: string,
      stop: TurnToolCallCapWindDownStop,
      signal: AbortSignal | undefined,
      modelOverride?: string,
    ): Promise<ServerLlmStreamEvent[] | undefined>;
  };
  stop: { loopType: LoopType } & LoopStopDetail;
  fromToolCallRequest: boolean;
  promptId: string;
  signal: AbortSignal | undefined;
  model: string;
  messageType: SendMessageType;
  goalPermit: unknown;
  isConcurrentSideQuery?: boolean;
  turn: Turn;
  agentOutput: Pick<
    AgentOutputMessageCapture,
    'appendText' | 'observeFinishReason' | 'commitResponse'
  >;
  messageDisplay: Pick<MessageDisplayDispatcher, 'addChunk'> | null;
  arenaAgentClient:
    | { reportError(message: string): Promise<void> }
    | null
    | undefined;
  finalizeGoalTurn: (
    pauseReason?: string,
    failure?: string,
  ) => Promise<ServerLlmStreamEvent[]>;
  endInteraction: (
    status: 'ok' | 'error',
    errorMessage?: string,
    errorType?: string,
  ) => void;
  settleMemoryDelivery: () => void;
}

/**
 * Finalizes a cap-triggered stop: optionally attempts the tool-free wind-down,
 * replays summary events, emits the graceful loop-detected marker, and applies
 * the turn-stop side effects.
 */
export async function* finish(
  args: FinishClientCapWindDownArgs,
): AsyncGenerator<ServerLlmStreamEvent> {
  const {
    client,
    stop,
    fromToolCallRequest,
    promptId,
    signal,
    model,
    messageType,
    goalPermit,
    isConcurrentSideQuery,
    turn,
    agentOutput,
    messageDisplay,
    arenaAgentClient,
    finalizeGoalTurn,
    endInteraction,
    settleMemoryDelivery,
  } = args;
  const windDownEvents =
    fromToolCallRequest &&
    stop.loopType === LoopType.TURN_TOOL_CALL_CAP &&
    !signal?.aborted &&
    !goalPermit &&
    messageType !== SendMessageType.Retry &&
    messageType !== SendMessageType.Goal &&
    !isConcurrentSideQuery
      ? await client.runTurnToolCallCapWindDown(promptId, stop, signal, model)
      : undefined;
  for (const goalEvent of await finalizeGoalTurn(undefined, 'loop detected')) {
    yield goalEvent;
  }
  if (windDownEvents) {
    for (const event of windDownEvents) {
      if (event.type === LlmEventType.Content) {
        agentOutput.appendText(event.value);
        if (messageDisplay) messageDisplay.addChunk(event.value);
      } else if (event.type === LlmEventType.Finished) {
        agentOutput.observeFinishReason(event.value?.reason);
        turn.finishReason = event.value?.reason;
      }
      yield event;
    }
  }
  yield {
    type: LlmEventType.LoopDetected,
    value: windDownEvents
      ? { ...stop, turnToolCallCapWindDown: true as const }
      : stop,
  };
  if (arenaAgentClient) {
    await arenaAgentClient.reportError('Loop detected');
  }
  client.lastApiCompletionTimestamp = Date.now();
  if (windDownEvents) {
    agentOutput.commitResponse(false);
    endInteraction('ok');
  } else {
    endInteraction('error', 'loop detected', 'loop_detected');
  }
  client.cancelPendingMemoryPrefetch('no_safe_delivery_point');
  client.fireLoopDetectedStopFailure(stop.loopType);
  settleMemoryDelivery();
}
