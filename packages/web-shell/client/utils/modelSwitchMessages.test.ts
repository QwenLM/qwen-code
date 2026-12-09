import { describe, expect, it } from 'vitest';
import type { Message } from '../adapters/types';
import { filterModelSwitchMessages } from './modelSwitchMessages';

function modelSwitchSummary(id: string, modelId: string): Message {
  return {
    id,
    role: 'system',
    variant: 'info',
    content: `AuthType: openai\nUsing model: ${modelId}`,
    source: 'model_switch_summary',
    data: { modelId },
    timestamp: 1,
  };
}

function modelSwitchStatus(id: string, modelId: string): Message {
  return {
    id,
    role: 'system',
    variant: 'info',
    content: `Model switched: ${modelId}(openai)`,
    timestamp: 2,
  };
}

function userMessage(id: string): Message {
  return {
    id,
    role: 'user',
    content: 'hello',
    timestamp: 3,
  };
}

function assistantMessage(id: string): Message {
  return {
    id,
    role: 'assistant',
    content: 'hi there',
    timestamp: 4,
  };
}

function systemInfoMessage(id: string): Message {
  return {
    id,
    role: 'system',
    variant: 'info',
    content: 'Session resumed',
    timestamp: 5,
  };
}

describe('filterModelSwitchMessages', () => {
  it('hides model switch messages at the start of a new session', () => {
    expect(
      filterModelSwitchMessages([
        modelSwitchSummary('summary', 'qwen-plus'),
        modelSwitchStatus('status', 'qwen-plus'),
        userMessage('user'),
      ]),
    ).toEqual([userMessage('user')]);
  });

  it('hides model switch messages mid-conversation after content exists', () => {
    expect(
      filterModelSwitchMessages([
        userMessage('user'),
        modelSwitchSummary('summary', 'qwen-plus'),
        modelSwitchStatus('status', 'qwen-max'),
        assistantMessage('assistant'),
      ]),
    ).toEqual([userMessage('user'), assistantMessage('assistant')]);
  });

  it('preserves regular messages and unrelated system info messages', () => {
    const messages = [
      userMessage('user'),
      systemInfoMessage('info'),
      assistantMessage('assistant'),
    ];
    expect(filterModelSwitchMessages(messages)).toEqual(messages);
  });

  it.each(['mid_turn_message_injected', 'stop_hook_notice'])(
    'preserves a %s that starts with the model switch prefix',
    (source) => {
      const notice: Message = {
        id: 'notice',
        role: 'system',
        variant: 'info',
        content: 'Model switched: check this too',
        source,
        timestamp: 5,
      };
      const messages = [userMessage('user'), notice];
      expect(filterModelSwitchMessages(messages)).toEqual(messages);
    },
  );
});
