import type { Message } from '../../adapters/types';
import { isTurnCallsPrompt } from '../../turnCallsContext';
import type { HookStatisticsTurn } from './hook-statistics-context';

function isHookStatisticsPrompt(message: Message): boolean {
  return (
    message.role === 'user' &&
    !message.agentMessage?.sentTo &&
    isTurnCallsPrompt(message.source, message.content)
  );
}

export function findLatestHookStatisticsPrompt(
  messages: readonly Message[],
): Message | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (isHookStatisticsPrompt(message)) return message;
  }
  return undefined;
}

export function collectHookStatisticsTurns(
  messages: readonly Message[],
  sessionId: string,
  activePromptBlockId?: string,
): ReadonlyMap<string, HookStatisticsTurn> {
  const turns = new Map<string, HookStatisticsTurn>();
  let head: Message | undefined;
  let target: string | undefined;
  let hasAssistant = false;
  const finish = () => {
    if (head && target && head.id !== activePromptBlockId)
      turns.set(target, {
        sessionId,
        promptId: head.promptId,
        recordId: head.sourceRecordIds?.[0],
      });
  };
  for (const message of messages) {
    if (isHookStatisticsPrompt(message)) {
      finish();
      head = message;
      target = message.id;
      hasAssistant = false;
    } else if (message.role === 'user_shell') {
      finish();
      head = undefined;
      target = undefined;
      hasAssistant = false;
    } else if (head && !message.backgroundTurn) {
      if (
        message.role === 'assistant' &&
        !message.agentMessage &&
        !!message.content &&
        message.content.trim()
      ) {
        target = message.id;
        hasAssistant = true;
      } else if (
        !hasAssistant &&
        message.role === 'system' &&
        (message.source === 'turn_error' ||
          message.source === 'prompt_cancelled')
      ) {
        target = message.id;
      }
    }
  }
  finish();
  return turns;
}
