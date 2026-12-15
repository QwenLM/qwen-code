import type { Message } from '../adapters/types';

function isModelSwitchMessage(message: Message): boolean {
  if (message.role !== 'system' || message.variant !== 'info') return false;
  return (
    message.source === 'model_switch_summary' ||
    (message.source === undefined &&
      message.content.startsWith('Model switched: '))
  );
}

export function filterModelSwitchMessages(
  messages: readonly Message[],
): Message[] {
  return messages.filter((message) => !isModelSwitchMessage(message));
}
