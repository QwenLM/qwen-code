/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  RequestError,
  type PromptRequest,
  type PromptResponse,
} from '@agentclientprotocol/sdk';
import { z } from 'zod';
import type { Config } from '@qwen-code/qwen-code-core';
import { FinishReason } from '@qwen-code/qwen-code-core/core/genai-compat.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type {
  RestrictedToolCeiling,
  RestrictedTurnFailureCode,
  RestrictedTurnResult,
  TurnModelOverride,
} from '@qwen-code/acp-protocol/child/families/turn-control.js';
import { markApiHistoryPrompt } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import type { InvocationContextV1 } from '@qwen-code/qwen-code-core/utils/invocation-context.js';
import { runReadOnlyWorkspacePrompt } from './restricted-readonly-tools.js';
import {
  classifyRestrictedTurnFailure,
  parseTurnModelOverride,
} from './turn-model-override.js';

const KEY = 'qwen.toolCeiling';

export interface RestrictedTurnCapture {
  promptId: string;
  ceiling?: RestrictedToolCeiling;
  modelOverride?: TurnModelOverride;
  turnId?: string;
  generated?: boolean;
}

function isRestrictedToolCeiling(
  value: unknown,
): value is RestrictedToolCeiling {
  return value === 'deny-all-tools' || value === 'read-only-workspace';
}

export async function runRestrictedTurn(
  params: Record<string, unknown>,
  config: Config | undefined,
  canStart: (sessionId: string) => boolean,
  prompt: (
    request: PromptRequest,
    capture: RestrictedTurnCapture,
  ) => Promise<PromptResponse>,
) {
  const { sessionId, promptId, text } = params;
  const hasCeilingKey = Object.hasOwn(params, 'ceiling');
  const rawCeiling = hasCeilingKey ? params['ceiling'] : 'deny-all-tools';
  const hasModelOverrideKey = Object.hasOwn(params, 'modelOverride');
  const parsedModelOverride =
    hasModelOverrideKey && params['modelOverride'] !== undefined
      ? parseTurnModelOverride(params['modelOverride'])
      : undefined;
  const expectedKeyCount =
    5 + Number(hasCeilingKey) + Number(hasModelOverrideKey);
  if (
    typeof sessionId !== 'string' ||
    config?.getSessionId() !== sessionId ||
    config.getTargetDir() !== params['cwd'] ||
    Storage.getRuntimeBaseDir() !== params['runtimeBaseDir'] ||
    !canStart(sessionId) ||
    typeof promptId !== 'string' ||
    !z.uuidv4().safeParse(promptId).success ||
    typeof text !== 'string' ||
    !isRestrictedToolCeiling(rawCeiling) ||
    (hasModelOverrideKey &&
      params['modelOverride'] !== undefined &&
      parsedModelOverride === undefined) ||
    Object.keys(params).length !== expectedKeyCount
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid restricted turn');
  }
  const capture: RestrictedTurnCapture = {
    promptId,
    ceiling: rawCeiling,
    ...(parsedModelOverride !== undefined
      ? { modelOverride: parsedModelOverride }
      : {}),
  };
  let terminal: RestrictedTurnResult['terminal'] = 'error';
  let failureCode: RestrictedTurnFailureCode | undefined;
  let sideEffectFree: boolean | undefined;
  try {
    const result = await prompt(
      {
        sessionId,
        prompt: [{ type: 'text', text }],
        _meta: { [KEY]: 'deny-all-tools' },
      },
      capture,
    );
    if (result.stopReason === 'cancelled') terminal = 'cancelled';
    else if (
      result.stopReason === 'end_turn' &&
      capture.generated &&
      capture.turnId &&
      config.getSessionId() === sessionId
    ) {
      const recording = config.getChatRecordingService();
      if (recording) {
        await recording.flush();
        terminal = 'completed';
      }
    }
  } catch (error) {
    // Keep a failed native turn distinguishable from a lost ACP response.
    if (!capture.generated && !capture.turnId) {
      sideEffectFree = true;
      failureCode = classifyRestrictedTurnFailure(error);
    }
  }
  return {
    sessionId,
    promptId,
    turnId: capture.turnId,
    terminal,
    ...(terminal === 'error' && failureCode !== undefined
      ? { failureCode }
      : {}),
    ...(terminal === 'error' && sideEffectFree === true
      ? { sideEffectFree: true }
      : {}),
  } satisfies RestrictedTurnResult;
}

export function hasToolCeiling(meta: unknown): boolean {
  return typeof meta === 'object' && meta !== null && Object.hasOwn(meta, KEY);
}

export function validateToolCeiling(params: PromptRequest): void {
  if (!hasToolCeiling(params._meta)) return;
  const block = params.prompt[0];
  if (
    params._meta?.[KEY] !== 'deny-all-tools' ||
    Object.keys(params._meta).length !== 1 ||
    // ACP strips unknown top-level fields such as `retry`; daemon retries use
    // `_meta['qwen.daemon.retry']` and fail the single-key check above. Keep
    // the direct guard for in-process Session callers.
    'retry' in params ||
    params.prompt.length !== 1 ||
    block?.type !== 'text' ||
    block._meta !== undefined ||
    !block.text.trim() ||
    /^[!/]/.test(block.text.trimStart())
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid qwen.toolCeiling or unsupported prompt',
    );
  }
}

export function prepareSessionPrompt(
  params: PromptRequest,
  config: Config,
  transportId: string,
  context: InvocationContextV1 | undefined,
  foreground: boolean,
  restricted?: RestrictedTurnCapture,
) {
  if (hasToolCeiling(params._meta)) {
    params = prepareToolFreePrompt(params, config, !context && foreground);
  } else if (restricted) {
    throw RequestError.invalidParams();
  }
  if (
    restricted?.ceiling !== undefined &&
    !isRestrictedToolCeiling(restricted.ceiling)
  ) {
    throw RequestError.invalidParams();
  }
  if (context?.sessionId === transportId) {
    // `/clear` rotates Config's internal id while the daemon keeps this
    // transport id. Rebind that trusted context before tools and hooks run.
    context = { ...context, sessionId: config.getSessionId() };
  }
  if (context !== undefined && context.sessionId !== config.getSessionId()) {
    throw RequestError.invalidParams(
      undefined,
      'Invocation context session does not match the active session',
    );
  }
  return { params, invocationContext: context };
}

export function restrictedInvocation(
  config: Config,
  sessionId: string,
  capture: RestrictedTurnCapture,
): InvocationContextV1 {
  if (config.getSessionId() !== sessionId) throw RequestError.invalidParams();
  return { version: 1, sessionId, promptId: capture.promptId };
}

function prepareToolFreePrompt(
  params: PromptRequest,
  config: Config,
  foreground: boolean,
): PromptRequest {
  validateToolCeiling(params);
  const engine = config.getSessionExecutionEngine();
  if (!foreground || (engine !== undefined && engine !== 'legacy')) {
    throw RequestError.invalidParams(
      undefined,
      'Tool ceiling requires a native foreground prompt',
    );
  }
  return {
    ...params,
    _meta: { ...params._meta },
    prompt: [{ ...params.prompt[0] }],
  };
}

export function assertNoActiveGoal(config: Config): void {
  if (config.getGoalRuntime().getSnapshot().goal?.status === 'active') {
    throw RequestError.invalidParams(
      undefined,
      'Tool ceiling cannot join an active goal',
    );
  }
}

// Deliberately never create an agent loop: even unsolicited calls must not
// reach stream preparation, recovery, tool hooks, approval or scheduling.
export async function runToolFreePrompt(
  config: Config,
  text: string,
  promptId: string,
  signal: AbortSignal,
  emit: (text: string) => Promise<void>,
  capture: { restricted?: RestrictedTurnCapture; turnId?: string },
): Promise<PromptResponse> {
  const { restricted } = capture;
  // A pool attempt owns a recorded turn only after the first response,
  // before any tool execution, history write or visible output.
  if (restricted && !restricted.modelOverride)
    restricted.turnId = capture.turnId;
  if (restricted?.ceiling === 'read-only-workspace') {
    return await runReadOnlyWorkspacePrompt(
      config,
      text,
      promptId,
      signal,
      emit,
      restricted,
    );
  }
  const client = config.getLlmClient();
  const chat = client.getChat();
  const model = config.getModel();
  const user = { role: 'user', parts: [{ text }] };
  const response = await client.generateContent(
    [...chat.getHistory(true), user],
    { tools: [] },
    signal,
    model,
    promptId,
    !!restricted?.modelOverride,
  );
  if (restricted?.modelOverride) restricted.turnId = promptId;
  if (signal.aborted) return { stopReason: 'cancelled' };
  if (
    response.providerCompletion?.toolCallOutput ||
    response.functionCalls?.length ||
    response.candidates?.some((item) =>
      item.content?.parts?.some((part) => part.functionCall),
    )
  ) {
    throw new RequestError(-32000, 'Tool calls are disabled for this prompt');
  }
  const candidate = response.candidates?.[0];
  if (
    response.providerCompletion?.explicitFinishReason === false ||
    candidate?.finishReason !== FinishReason.STOP
  ) {
    throw new RequestError(
      -32000,
      'Expected a normally completed text response',
    );
  }
  const answer = candidate.content?.parts
    ?.filter((part) => !part.thought)
    .map((part) => part.text)
    .join('');
  if (!answer?.trim())
    throw new RequestError(-32000, 'Expected a text response');

  // Do not leave an orphan prompt for unrestricted recovery on failure.
  markApiHistoryPrompt(user, promptId);
  chat.addHistory(user);
  const parts = [{ text: answer }];
  chat.addHistory({ role: 'model', parts });
  const recording = config.getChatRecordingService();
  recording?.recordUserMessage(user.parts, undefined, undefined, promptId);
  recording?.recordAssistantTurn({
    model,
    message: parts,
    tokens: response.usageMetadata,
  });
  await emit(answer);
  if (restricted) restricted.generated = true;
  return { stopReason: 'end_turn' };
}
