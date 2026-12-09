import type { Message, SystemMessage } from '../adapters/types';

export function parseModelSwitchStatusModel(content: string): string | null {
  const prefix = 'Model switched: ';
  if (!content.startsWith(prefix)) return null;
  const rawModel = content.slice(prefix.length).trim();
  return rawModel.replace(/\([^()]+\)$/, '');
}

export function isModelSwitchSummaryMessage(
  message: Message,
): message is SystemMessage {
  return (
    message.role === 'system' &&
    message.variant === 'info' &&
    message.source === 'model_switch_summary'
  );
}

function isModelSwitchMessage(message: Message): boolean {
  if (message.role !== 'system' || message.variant !== 'info') return false;
  return (
    parseModelSwitchStatusModel(message.content) !== null ||
    isModelSwitchSummaryMessage(message)
  );
}

export function filterModelSwitchMessages(
  messages: readonly Message[],
): Message[] {
  return messages.filter((message) => !isModelSwitchMessage(message));
}
