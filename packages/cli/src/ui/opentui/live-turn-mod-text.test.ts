/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/**
 * What a Mod hears for a prompt whose composer provenance was lost: no
 * fabricated `submitted_prompt`, and `turn.start` still carries the text as it
 * was sent. `live-turn.test.ts` holds the rest of the Mod coverage and is at
 * the CI test-file-size ceiling, so this topic lives beside it.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LivePromptOptions } from './live-session.js';
import { useOpenTuiLiveTurn } from './live-turn.js';
import * as interactiveMods from '../../services/interactive-mod-session.js';

// Stream-layer stub: records each turn's options and holds the turn open until
// the test releases it, so `onPromptAdmitted` can be driven by hand.
const live = vi.hoisted(() => ({
  turns: [] as Array<{ options: unknown }>,
  waiters: [] as Array<() => void>,
}));

vi.mock('./live-session.js', () => ({
  nextLivePromptId: () => `session-1########${live.turns.length}`,
  async *livePromptEvents(
    _config: unknown,
    _prompt: unknown,
    _signal: AbortSignal,
    options: unknown,
  ) {
    live.turns.push({ options });
    await new Promise<void>((resolve) => live.waiters.push(resolve));
    yield { type: 'done' };
  },
}));

describe('useOpenTuiLiveTurn Mod turn text without composer provenance', () => {
  beforeEach(() => {
    live.turns.length = 0;
    live.waiters.length = 0;
    vi.restoreAllMocks();
  });

  type Rewrite = { text: string };
  // `hearsPrompts` also makes the hooks hold the prompt before its turn.
  const installMods = (hearsPrompts = false) => {
    const answers: Array<(rewrite: Rewrite) => void> = [];
    const startTurn = vi.fn(
      (
        _text: string,
        _signal: AbortSignal,
        _abort: () => boolean,
        _promptId?: string,
      ) => ({ id: 'turn-1', saw: vi.fn(), complete: vi.fn() }),
    );
    const submitPrompt = vi.fn(
      (_text: string, signal: AbortSignal) =>
        new Promise<Rewrite>((resolve, reject) => {
          answers.push(resolve);
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        }),
    );
    vi.spyOn(interactiveMods, 'getInteractiveModSession').mockReturnValue({
      hearsPrompts,
      startTurn,
      submitPrompt,
      stopSubmittedPrompts: vi.fn(),
      notePersonPrompt: vi.fn(),
      subscribePrompts: (_listener: () => void) => () => {},
    } as unknown as ReturnType<
      typeof interactiveMods.getInteractiveModSession
    >);
    return {
      startTurn,
      submitPrompt,
      answer: async (rewrite: Rewrite) => {
        await act(async () => answers.shift()!(rewrite));
      },
    };
  };
  const options = (turn: number) =>
    live.turns[turn - 1].options as LivePromptOptions;
  const submitUnknown = (text: string, extra?: Record<string, unknown>) => {
    const { result } = renderHook(() =>
      useOpenTuiLiveTurn({ config: {} as Config }),
    );
    act(() => {
      result.current.submit(text, undefined, {
        submittedPrompt: undefined,
        hasUnknownInput: true,
        displayText: text,
        ...extra,
      });
    });
    return result;
  };

  it('hears a recalled prompt as the text it was sent as', async () => {
    const { startTurn } = installMods();
    const result = submitUnknown('recalled prompt');
    options(1).onPromptAdmitted?.();
    expect(startTurn.mock.calls[0][0]).toBe('recalled prompt');
    await act(async () => live.waiters.shift()?.());
    expect(result.current.streaming).toBe(false);
  });

  it('hears a recalled paste expanded, as `prompt.submit` heard it', async () => {
    const { startTurn } = installMods();
    const placeholder = '[Pasted Content 5 chars]';
    const result = submitUnknown(`Look ${placeholder}`, {
      pasteExpansions: new Map([[placeholder, 'hello']]),
    });
    options(1).onPromptAdmitted?.();
    expect(startTurn.mock.calls[0][0]).toBe('Look hello');
    await act(async () => live.waiters.shift()?.());
    expect(result.current.streaming).toBe(false);
  });

  it('hears the rewrite of a recalled prompt and still omits its provenance', async () => {
    const { startTurn, submitPrompt, answer } = installMods(true);
    const result = submitUnknown('deploy with key AKIA1');
    // Nothing is shown, recorded or sent while the hooks hold the prompt.
    expect(live.turns).toHaveLength(0);
    await vi.waitFor(() =>
      expect(submitPrompt).toHaveBeenCalledExactlyOnceWith(
        'deploy with key AKIA1',
        expect.any(AbortSignal),
      ),
    );
    await answer({ text: 'deploy with key [redacted]' });
    await vi.waitFor(() => expect(live.turns).toHaveLength(1));
    expect(options(1).submittedPrompt).toBeUndefined();
    options(1).onPromptAdmitted?.();
    expect(startTurn.mock.calls[0][0]).toBe('deploy with key [redacted]');
    await act(async () => live.waiters.shift()?.());
    expect(result.current.streaming).toBe(false);
  });
});
