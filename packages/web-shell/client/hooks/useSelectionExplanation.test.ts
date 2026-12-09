// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import type { DaemonSessionGenerationEvent } from '@qwen-code/sdk/daemon';
import { describe, expect, it, vi } from 'vitest';
import { useSelectionExplanation } from './useSelectionExplanation';
const done: DaemonSessionGenerationEvent = {
  v: 1,
  type: 'done',
  requestId: 'side',
  model: 'mock',
  modelSource: 'main',
};
function delta(text: string): DaemonSessionGenerationEvent {
  return { v: 1, type: 'delta', requestId: 'side', seq: 0, text };
}

describe('useSelectionExplanation', () => {
  it('sends only the selected text and side conversation data', async () => {
    const generate = vi.fn(async function* (_prompt: string) {
      yield delta('A concrete example.');
      yield done;
    });
    const { result } = renderHook(() =>
      useSelectionExplanation('owner', generate),
    );
    act(() => {
      expect(result.current.open('tab', 'idempotent', 'en', ' \t\n ')).toBe(
        true,
      );
    });
    await waitFor(() =>
      expect(result.current.chats.tab.turns).toEqual([
        { question: null, answer: 'A concrete example.' },
      ]),
    );
    act(() => result.current.run('tab', result.current.chats.tab, 'Why?'));
    await waitFor(() => expect(result.current.chats.tab.turns).toHaveLength(2));
    const [[initialPrompt], [followUpPrompt]] = generate.mock.calls;
    expect(JSON.parse(initialPrompt.split('\n\n')[1])).toEqual({
      selection: 'idempotent',
    });
    expect(JSON.parse(followUpPrompt.split('\n\n')[1])).toEqual({
      selection: 'idempotent',
      previousExplanations: [{ question: null, answer: 'A concrete example.' }],
      followUp: 'Why?',
    });
  });

  it('sends the trimmed first question separately and keeps it in side history', async () => {
    const generate = vi.fn(async function* (_prompt: string) {
      yield delta('A concrete example.');
      yield done;
    });
    const { result } = renderHook(() =>
      useSelectionExplanation('owner', generate),
    );
    const selection = 'Selected text with "quotes".\nSecond line.';
    const question = '/btw Explain the "failure" case.\n!Use an example.';
    act(() => {
      expect(
        result.current.open('tab', selection, 'en', ` \n${question}\t `),
      ).toBe(true);
    });
    const firstTurn = { question, answer: 'A concrete example.' };
    await waitFor(() =>
      expect(result.current.chats.tab.turns).toEqual([firstTurn]),
    );
    act(() => result.current.run('tab', result.current.chats.tab, 'Why?'));
    await waitFor(() => expect(result.current.chats.tab.turns).toHaveLength(2));

    const [[initialPrompt], [followUpPrompt]] = generate.mock.calls;
    expect(initialPrompt).toContain('UI language: en');
    expect(initialPrompt).toContain('Start with one concrete example');
    expect(initialPrompt).toContain('Use the question field');
    expect(JSON.parse(initialPrompt.split('\n\n')[1])).toEqual({
      selection,
      question,
    });
    expect(JSON.parse(followUpPrompt.split('\n\n')[1])).toEqual({
      selection,
      previousExplanations: [firstTurn],
      followUp: 'Why?',
    });
  });

  it('rejects an oversized initial prompt without a request or chat and accepts exactly 30 KiB', async () => {
    const generate = vi.fn(async function* (_prompt: string) {
      yield delta('Example.');
      yield done;
    });
    const { result } = renderHook(() =>
      useSelectionExplanation('owner', generate),
    );
    const selection = '例\n"選択"';
    act(() => {
      expect(result.current.open('seed', selection, 'ja', 'x')).toBe(true);
    });
    await waitFor(() =>
      expect(result.current.chats.seed.turns).toHaveLength(1),
    );
    const encoder = new TextEncoder();
    const overhead = encoder.encode(generate.mock.calls[0][0]).length - 1;
    const budget = 30 * 1024 - overhead;
    const question =
      '例'.repeat(Math.floor(budget / 3)) + 'x'.repeat(budget % 3);

    act(() => {
      expect(result.current.open('tab', selection, 'ja', `${question}x`)).toBe(
        false,
      );
    });
    expect(result.current.chats.tab).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(1);

    act(() => {
      expect(result.current.open('tab', selection, 'ja', question)).toBe(true);
    });
    await waitFor(() => expect(result.current.chats.tab.turns).toHaveLength(1));
    const prompt = generate.mock.calls[1][0];
    expect(encoder.encode(prompt).length).toBe(30 * 1024);
    expect(JSON.parse(prompt.split('\n\n')[1])).toEqual({
      selection,
      question,
    });
  });

  it('drops side history to fit the UTF-8 limit and never sends an oversized question', async () => {
    const big = '例'.repeat(11000);
    const generate = vi.fn(async function* (_prompt: string) {
      yield delta(big);
      yield done;
    });
    const { result } = renderHook(() =>
      useSelectionExplanation('owner', generate),
    );
    act(() => {
      result.current.open('tab', '幂等', 'zh-CN');
    });
    await waitFor(() => expect(result.current.chats.tab.turns).toHaveLength(1));

    act(() =>
      result.current.run('tab', result.current.chats.tab, '具体怎么用？'),
    );
    await waitFor(() => expect(result.current.chats.tab.turns).toHaveLength(2));
    const [, [followUpPrompt]] = generate.mock.calls;
    expect(JSON.parse(followUpPrompt.split('\n\n')[1])).toEqual({
      selection: '幂等',
      followUp: '具体怎么用？',
    });

    act(() => result.current.run('tab', result.current.chats.tab, big));
    expect(result.current.chats.tab.draftTooLong).toBe(true);
    expect(result.current.chats.tab.error).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it('stops only its request, ignores late output, and lets the user retry', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const generate = vi.fn(async function* (
      _prompt: string,
      options?: { signal?: AbortSignal },
    ) {
      yield delta('Partial');
      await gate;
      if (options?.signal?.aborted) yield delta('Stale');
      yield done;
    });
    const { result } = renderHook(() =>
      useSelectionExplanation('owner', generate),
    );
    act(() => {
      result.current.open('tab', 'idempotent', 'en', 'Show a failure');
    });
    await waitFor(() =>
      expect(result.current.chats.tab.pending?.answer).toBe('Partial'),
    );
    act(() => result.current.stop('tab'));
    expect(generate.mock.calls[0][1]?.signal?.aborted).toBe(true);
    act(() => {
      result.current.update('tab', (chat) => ({
        ...chat,
        draft: 'Show a failure',
      }));
    });
    act(() => result.current.run('tab', result.current.chats.tab));
    release();
    await waitFor(() =>
      expect(result.current.chats.tab.turns).toEqual([
        { question: 'Show a failure', answer: 'Partial' },
      ]),
    );
    expect(generate.mock.calls[1][0]).toBe(generate.mock.calls[0][0]);
    expect(result.current.chats.tab.draft).toBe('Show a failure');
  });

  it('treats an explicitly submitted follow-up as new even if it matches the failed first question', async () => {
    const messages = vi.fn(async function* (
      _prompt: string,
    ): AsyncGenerator<DaemonSessionGenerationEvent> {
      yield { v: 1, type: 'error', code: 'busy', message: 'Try again' };
    });
    const { result } = renderHook(() =>
      useSelectionExplanation('owner', messages),
    );
    const question = 'Show a failure';
    act(() => {
      result.current.open('tab', 'idempotent', 'en', question);
    });
    await waitFor(() => expect(result.current.chats.tab.error).toBe('failed'));
    act(() => result.current.run('tab', result.current.chats.tab, question));
    await waitFor(() => expect(result.current.chats.tab.error).toBe('failed'));
    expect(JSON.parse(messages.mock.calls[1][0].split('\n\n')[1])).toEqual({
      selection: 'idempotent',
      followUp: question,
    });
  });

  it('offers a retry after generation errors without saving a failed answer', async () => {
    let attempt = 0;
    const generate = vi.fn(
      async function* (): AsyncGenerator<DaemonSessionGenerationEvent> {
        if (++attempt === 1) {
          yield { v: 1, type: 'error', code: 'busy', message: 'Try again' };
          return;
        }
        yield delta('Worked on retry');
        yield done;
      },
    );
    const { result } = renderHook(() =>
      useSelectionExplanation('owner', generate),
    );
    act(() => {
      result.current.open('tab', 'idempotent', 'en');
    });
    await waitFor(() => expect(result.current.chats.tab.error).toBe('failed'));
    expect(result.current.chats.tab.turns).toEqual([]);
    const failedTurn = result.current.chats.tab.pending;
    expect(failedTurn).toBeDefined();
    act(() =>
      result.current.run('tab', result.current.chats.tab, '例'.repeat(11000)),
    );
    expect(result.current.chats.tab.pending).toBe(failedTurn);
    expect(result.current.chats.tab.error).toBe('failed');
    expect(result.current.chats.tab.draftTooLong).toBe(true);
    expect(generate).toHaveBeenCalledTimes(1);
    act(() => result.current.run('tab', result.current.chats.tab));
    await waitFor(() =>
      expect(result.current.chats.tab.turns[0]?.answer).toBe('Worked on retry'),
    );
    expect(result.current.chats.tab.error).toBeUndefined();
  });

  it('clears the tab when the source owner changes', () => {
    const generate = vi.fn(async function* (
      _prompt: string,
      options?: { signal?: AbortSignal },
    ) {
      if (options?.signal) yield delta('Still working');
    });
    const { result, rerender } = renderHook(
      ({ owner }) => useSelectionExplanation(owner, generate),
      { initialProps: { owner: 'first' } },
    );
    act(() => {
      result.current.open('tab', 'idempotent', 'en');
    });
    rerender({ owner: 'second' });
    expect(generate.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(result.current.chats).toEqual({});
  });

  it('close aborts the in-flight request and drops the chat', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const generate = vi.fn(async function* (
      _prompt: string,
      _options?: { signal?: AbortSignal },
    ) {
      yield delta('Partial.');
      await gate;
      yield done;
    });
    const { result } = renderHook(() =>
      useSelectionExplanation('owner', generate),
    );
    act(() => {
      expect(result.current.open('tab', 'idempotent', 'en')).toBe(true);
    });
    await waitFor(() => expect(result.current.chats.tab.running).toBe(true));
    act(() => result.current.close('tab'));
    expect(generate.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(result.current.chats.tab).toBeUndefined();
    release();
  });
});
