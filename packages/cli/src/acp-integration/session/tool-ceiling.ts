import {
  RequestError,
  type PromptRequest,
  type PromptResponse,
} from '@agentclientprotocol/sdk';
import type { Config } from '@qwen-code/qwen-code-core';
import { markApiHistoryPrompt } from '@qwen-code/qwen-code-core/services/session-api-history.js';

const KEY = 'qwen.toolCeiling';

export function hasToolCeiling(meta: unknown): boolean {
  return typeof meta === 'object' && meta !== null && Object.hasOwn(meta, KEY);
}

export function validateToolCeiling(params: PromptRequest): void {
  if (!hasToolCeiling(params._meta)) return;
  const block = params.prompt[0];
  if (
    params._meta?.[KEY] !== 'deny-all-tools' ||
    Object.keys(params._meta).length !== 1 ||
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

export function prepareToolFreePrompt(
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
): Promise<PromptResponse> {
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
  );
  if (signal.aborted) return { stopReason: 'cancelled' };
  if (
    response.functionCalls?.length ||
    response.candidates?.some((candidate) =>
      candidate.content?.parts?.some((part) => part.functionCall),
    )
  ) {
    throw new RequestError(-32000, 'Tool calls are disabled for this prompt');
  }
  const answer = response.candidates?.[0]?.content?.parts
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
  return { stopReason: 'end_turn' };
}
