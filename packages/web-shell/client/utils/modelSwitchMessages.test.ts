import { describe, expect, it } from 'vitest';
import type { Message } from '../adapters/types';
import {
  filterHiddenModelSwitchSlice,
  filterModelSwitchMessages,
  getMessageProjectionDelta,
  isModelSwitchMessage,
  recordMessageProjectionDelta,
} from './modelSwitchMessages';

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

  it('reuses the input array without reallocating or mutating when no model switch messages exist', () => {
    const messages = [
      userMessage('user'),
      systemInfoMessage('info'),
      assistantMessage('assistant'),
    ];
    expect(filterModelSwitchMessages(messages)).toBe(messages);
  });

  it('returns a new filtered array without mutating the source array when model switch messages exist', () => {
    const messages = [
      userMessage('user'),
      modelSwitchSummary('summary', 'qwen-plus'),
      assistantMessage('assistant'),
    ];
    const snapshot = [...messages];
    const filtered = filterModelSwitchMessages(messages);
    expect(filtered).not.toBe(messages);
    expect(filtered).toEqual([
      userMessage('user'),
      assistantMessage('assistant'),
    ]);
    expect(messages).toEqual(snapshot);
  });

  it('identifies model switch messages directly via isModelSwitchMessage', () => {
    expect(isModelSwitchMessage(modelSwitchSummary('s', 'qwen-max'))).toBe(
      true,
    );
    expect(isModelSwitchMessage(modelSwitchStatus('st', 'qwen-max'))).toBe(
      true,
    );
    expect(isModelSwitchMessage(systemInfoMessage('info'))).toBe(false);
    expect(isModelSwitchMessage(assistantMessage('a'))).toBe(false);
  });

  it('records and reads WeakMap projection deltas and ignores self-referential deltas', () => {
    const previous = [userMessage('u1'), assistantMessage('a1')];
    const next = [previous[0]!, assistantMessage('a1')];
    const delta = {
      kind: 'replace-one' as const,
      previous,
      index: 1,
    };
    recordMessageProjectionDelta(next, delta);
    expect(getMessageProjectionDelta(next)).toEqual(delta);
    expect(getMessageProjectionDelta(next)?.previous).toBe(previous);

    const appended = [...next, userMessage('u2')];
    const appendDelta = {
      kind: 'append-tail' as const,
      previous: next,
      appendedStartIndex: next.length,
    };
    recordMessageProjectionDelta(appended, appendDelta);
    expect(getMessageProjectionDelta(appended)).toEqual(appendDelta);
    expect(getMessageProjectionDelta(appended)?.previous).toBe(next);

    recordMessageProjectionDelta(previous, {
      kind: 'replace-one',
      previous,
      index: 0,
    });
    expect(getMessageProjectionDelta(previous)).toBeUndefined();
  });
});

describe('filterHiddenModelSwitchSlice', () => {
  it('returns undefined filtered without allocating when a slice has no hidden notices', () => {
    const messages = [
      modelSwitchSummary('hidden-before', 'qwen-plus'),
      userMessage('u1'),
      assistantMessage('a1'),
      modelSwitchStatus('hidden-after', 'qwen-max'),
    ];
    expect(filterHiddenModelSwitchSlice(messages, 1, 3)).toEqual({
      filtered: undefined,
      hiddenCount: 0,
      lastHiddenIndex: -1,
    });
  });

  it('tracks hiddenCount and raw lastHiddenIndex across a sub-slice without mutating source', () => {
    const u1 = userMessage('u1');
    const a1 = assistantMessage('a1');
    const u2 = userMessage('u2');
    const messages = [
      modelSwitchSummary('hidden-0', 'qwen-plus'),
      u1,
      modelSwitchStatus('hidden-2', 'qwen-plus'),
      a1,
      modelSwitchSummary('hidden-4', 'qwen-max'),
      u2,
      modelSwitchStatus('hidden-6', 'qwen-max'),
    ];
    const snapshot = [...messages];

    const result = filterHiddenModelSwitchSlice(messages, 1, 6);
    expect(result).toEqual({
      filtered: [u1, a1, u2],
      hiddenCount: 2,
      lastHiddenIndex: 4,
    });
    expect(messages).toEqual(snapshot);
  });

  it('appends visible items directly into a caller-supplied target array', () => {
    const u1 = userMessage('u1');
    const a1 = assistantMessage('a1');
    const marker = systemInfoMessage('recap');
    const messages = [u1, modelSwitchSummary('hidden-1', 'qwen-plus'), a1];
    const target: Message[] = [];

    const before = filterHiddenModelSwitchSlice(messages, 0, 2, target);
    target.push(marker);
    const after = filterHiddenModelSwitchSlice(
      messages,
      2,
      messages.length,
      target,
    );

    expect(before).toEqual({
      filtered: target,
      hiddenCount: 1,
      lastHiddenIndex: 1,
    });
    expect(after).toEqual({
      filtered: target,
      hiddenCount: 0,
      lastHiddenIndex: -1,
    });
    expect(target).toEqual([u1, marker, a1]);
  });

  it('handles an empty range cleanly without touching target', () => {
    const messages = [userMessage('u1')];
    const target: Message[] = [assistantMessage('existing')];
    expect(filterHiddenModelSwitchSlice(messages, 1, 1, target)).toEqual({
      filtered: target,
      hiddenCount: 0,
      lastHiddenIndex: -1,
    });
    expect(target).toHaveLength(1);
  });
});
