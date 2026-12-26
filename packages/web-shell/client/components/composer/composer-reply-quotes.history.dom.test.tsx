// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { expandPromptWithReplyQuotes } from '../../utils/reply-quote';
import { replyQuote } from '../../test/replyQuoteHelper';
import type { WebShellComposerTag } from '../../customization';
import { getPromptHistoryStorageKey } from '../../hooks/useInputHistory';
import { getComposerDraftStorageKey } from '../../hooks/useComposerCore';
import {
  mountReplyQuoteHarness,
  restoreComposerPointerDevice,
  unmountComposerMount,
} from '../../test/composerHarness';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('useComposerCore & ChatEditor reply quotes', () => {
  afterEach(() => {
    unmountComposerMount();
    restoreComposerPointerDevice();
    vi.restoreAllMocks();
  });

  it('keeps the saved draft quotes while browsing prompt history and persists them after an edit', async () => {
    const promptKey = getPromptHistoryStorageKey();
    const sessionId = 'sess-browse-draft-quotes';
    const draftKey = getComposerDraftStorageKey(sessionId, undefined)!;
    const draftQuote = replyQuote('assistant-draft-kept', 'Draft kept quote');
    const historyQuote = replyQuote(
      'assistant-history-recalled',
      'History recalled quote',
    );
    localStorage.removeItem(promptKey);
    localStorage.setItem(
      promptKey,
      JSON.stringify([
        expandPromptWithReplyQuotes([historyQuote], 'History body'),
      ]),
    );
    const h = await mountReplyQuoteHarness({ touch: true, sessionId });
    try {
      act(() => {
        h.getLatest().handle.addReplyQuote?.(draftQuote);
        h.getLatest().handle.setText('Draft body');
      });
      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      expect(
        JSON.parse(localStorage.getItem(`${draftKey}:reply-quotes`) ?? 'null'),
      ).toEqual([draftQuote]);

      act(() => h.getLatest().pressEditingKey('up'));
      expect(h.getLatest().mobileComposer?.value).toBe('History body');
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([historyQuote]);
      expect(localStorage.getItem(draftKey)).toBe('Draft body');
      expect(
        JSON.parse(localStorage.getItem(`${draftKey}:reply-quotes`) ?? 'null'),
      ).toEqual([draftQuote]);

      const textarea = h.container.querySelector('textarea')!;
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )?.set;
        setter?.call(textarea, 'Edited history body');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      expect(localStorage.getItem(draftKey)).toBe('Edited history body');
      expect(
        JSON.parse(localStorage.getItem(`${draftKey}:reply-quotes`) ?? 'null'),
      ).toEqual([historyQuote]);
    } finally {
      localStorage.removeItem(promptKey);
      localStorage.removeItem(draftKey);
      localStorage.removeItem(`${draftKey}:reply-quotes`);
    }
  });

  it('keeps saved draft quotes when recalling a prompt-history entry without quotes', async () => {
    const promptKey = getPromptHistoryStorageKey();
    const sessionId = 'sess-browse-no-quote';
    const draftKey = getComposerDraftStorageKey(sessionId, undefined)!;
    const draftQuote = replyQuote(
      'assistant-draft-no-quote',
      'Draft quote stays stored',
    );
    localStorage.removeItem(promptKey);
    localStorage.setItem(promptKey, JSON.stringify(['Plain prompt']));
    const h = await mountReplyQuoteHarness({ touch: true, sessionId });
    try {
      act(() => {
        h.getLatest().handle.addReplyQuote?.(draftQuote);
        h.getLatest().handle.setText('Draft body');
      });
      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      act(() => h.getLatest().pressEditingKey('up'));
      expect(h.getLatest().mobileComposer?.value).toBe('Plain prompt');
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([]);
      expect(
        JSON.parse(localStorage.getItem(`${draftKey}:reply-quotes`) ?? 'null'),
      ).toEqual([draftQuote]);
    } finally {
      localStorage.removeItem(promptKey);
      localStorage.removeItem(draftKey);
      localStorage.removeItem(`${draftKey}:reply-quotes`);
    }
  });

  it('expands quotes for prompts that start with an absolute path', async () => {
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId: 'sess-absolute-path',
    });
    const quote = replyQuote('assistant-abs-path', 'Path prompt excerpt');
    act(() => {
      h.getLatest().handle.addReplyQuote?.(quote);
      h.getLatest().handle.setText('/tmp/demo.txt please explain');
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit).toHaveBeenCalledTimes(1);
    expect(h.onSubmit.mock.calls[0]![0]).toBe(
      expandPromptWithReplyQuotes([quote], '/tmp/demo.txt please explain'),
    );
  });

  it('preserves draft quotes after a slash command is accepted', async () => {
    const sessionId = 'sess-slash-preserve-quote';
    const quote = replyQuote(
      'assistant-slash-keep',
      'Slash command keeps quote',
    );
    const h = await mountReplyQuoteHarness({ touch: true, sessionId });
    act(() => {
      h.getLatest().handle.addReplyQuote?.(quote);
      h.getLatest().handle.setText('/help');
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit).toHaveBeenCalledTimes(1);
    expect(h.onSubmit.mock.calls[0]![0]).toBe('/help');
    expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([quote]);
  });

  it('restores the parked draft quotes when arrow history is disabled while browsing', async () => {
    const promptKey = getPromptHistoryStorageKey();
    const sessionId = 'sess-disable-arrow-browse';
    const draftQuote = replyQuote(
      'assistant-parked-draft',
      'Parked draft quote',
    );
    const historyQuote = replyQuote(
      'assistant-browsed-history',
      'Browsed history quote',
    );
    localStorage.removeItem(promptKey);
    localStorage.setItem(
      promptKey,
      JSON.stringify([
        expandPromptWithReplyQuotes([historyQuote], 'History body'),
      ]),
    );
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId,
      arrowKeyHistoryEnabled: true,
    });
    try {
      act(() => {
        h.getLatest().handle.addReplyQuote?.(draftQuote);
        h.getLatest().handle.setText('Draft body');
      });
      act(() => h.getLatest().pressEditingKey('up'));
      expect(h.getLatest().mobileComposer?.value).toBe('History body');
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([historyQuote]);

      act(() => h.setArrowKeyHistoryEnabled(false));
      expect(h.getLatest().mobileComposer?.value).toBe('Draft body');
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([draftQuote]);

      act(() => h.getLatest().handle.submit());
      expect(h.onSubmit.mock.calls[0]![0]).toBe(
        expandPromptWithReplyQuotes([draftQuote], 'Draft body'),
      );
    } finally {
      localStorage.removeItem(promptKey);
    }
  });

  it('preserves original session quotes when an async shell submit is accepted after switching sessions', async () => {
    let commit: (() => void) | undefined;
    const onSubmit = vi.fn(
      (
        _text: string,
        _images?: unknown,
        _files?: unknown,
        commitAccepted?: () => void,
      ) => {
        commit = commitAccepted;
        return false;
      },
    );
    const sessionId = 'sess-async-cross-shell';
    const draftKey = getComposerDraftStorageKey(sessionId, undefined)!;
    const quote = replyQuote(
      'assistant-cross-shell',
      'Cross-session shell quote',
    );
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId,
      onSubmit,
    });
    try {
      act(() => {
        h.getLatest().handle.addReplyQuote?.(quote);
      });
      act(() => h.getLatest().setShellMode(true));
      act(() => h.getLatest().handle.setText('echo hi'));
      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      act(() => h.getLatest().handle.submit());
      expect(commit).toEqual(expect.any(Function));
      expect(onSubmit.mock.calls[0]![0]).toBe('!echo hi');

      act(() => h.render('sess-cross-shell-other'));
      act(() => commit!());
      expect(
        JSON.parse(localStorage.getItem(`${draftKey}:reply-quotes`) ?? 'null'),
      ).toEqual([quote]);

      act(() => h.render(sessionId));
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([quote]);
    } finally {
      localStorage.removeItem(draftKey);
      localStorage.removeItem(`${draftKey}:reply-quotes`);
      localStorage.removeItem(
        `${getComposerDraftStorageKey('sess-cross-shell-other', undefined)}:reply-quotes`,
      );
    }
  });

  it('saves a quote-only draft to prompt history before editing a shell command', async () => {
    const promptKey = getPromptHistoryStorageKey();
    const sessionId = 'sess-quote-only-history';
    const quote = replyQuote(
      'assistant-quote-only-history',
      'Quote-only draft excerpt',
    );
    localStorage.removeItem(promptKey);
    const h = await mountReplyQuoteHarness({ touch: true, sessionId });
    try {
      act(() => h.getLatest().handle.addReplyQuote?.(quote));
      act(() => h.getLatest().handle.editShellCommand('echo hi'));
      const entries = JSON.parse(
        localStorage.getItem(promptKey) ?? '[]',
      ) as string[];
      expect(entries.some((entry) => entry.includes('qwen-quote://v1/'))).toBe(
        true,
      );
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([]);
    } finally {
      localStorage.removeItem(promptKey);
    }
  });

  it('restores inline draft tag decorations from captured tags', async () => {
    const h = await mountReplyQuoteHarness({
      touch: false,
      sessionId: 'sess-restore-inline-tags',
    });
    const tag: WebShellComposerTag = {
      id: 'file:@notes.txt',
      kind: 'file',
      value: 'notes.txt',
      serialized: '@notes.txt',
    };
    act(() =>
      h.getLatest().handle.addTags?.([tag], {
        placement: 'inline',
      }),
    );
    const captured = [...(h.getLatest().handle.getInlineTags?.() ?? [])];
    expect(captured.some((item) => item.id === tag.id)).toBe(true);
    act(() => h.getLatest().handle.setText('Mention @notes.txt now'));
    expect(h.getLatest().handle.getInlineTags?.()).toEqual([]);
    act(() => h.getLatest().handle.restoreInlineTags?.(captured));
    expect(
      h
        .getLatest()
        .handle.getInlineTags?.()
        .some((item) => item.id === tag.id),
    ).toBe(true);
    act(() => h.getLatest().handle.restoreInlineTags?.(captured));
    expect(h.getLatest().handle.getInlineTags?.()).toHaveLength(1);
  });

  it('clears old draft quotes when composerInput clears attachments before decoding the new input', async () => {
    const sessionId = 'sess-clear-attachments-quotes';
    const draftKey = getComposerDraftStorageKey(sessionId, undefined)!;
    const oldQuote = replyQuote(
      'assistant-old-attach-quote',
      'Old attachment quote',
    );
    const newQuote = replyQuote(
      'assistant-new-attach-quote',
      'New attachment quote',
    );
    const h = await mountReplyQuoteHarness({ touch: true, sessionId });
    try {
      act(() => {
        h.getLatest().handle.addReplyQuote?.(oldQuote);
        h.getLatest().handle.setText('Old draft');
      });
      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      expect(
        JSON.parse(localStorage.getItem(`${draftKey}:reply-quotes`) ?? 'null'),
      ).toEqual([oldQuote]);

      act(() =>
        h.setComposerInput({
          clearAttachments: true,
          text: expandPromptWithReplyQuotes([newQuote], 'Fresh body'),
        }),
      );
      expect(h.getLatest().mobileComposer?.value).toBe('Fresh body');
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([newQuote]);
      expect(
        JSON.parse(localStorage.getItem(`${draftKey}:reply-quotes`) ?? 'null'),
      ).toEqual([newQuote]);

      act(() =>
        h.setComposerInput({
          clearAttachments: true,
          text: 'Plain body',
        }),
      );
      expect(h.getLatest().mobileComposer?.value).toBe('Plain body');
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([]);
      expect(localStorage.getItem(`${draftKey}:reply-quotes`)).toBeNull();
    } finally {
      localStorage.removeItem(draftKey);
      localStorage.removeItem(`${draftKey}:reply-quotes`);
    }
  });

  it.each([false, true])(
    'preserves leading blank lines and parked quotes across history navigation (touch=%s)',
    async (touch) => {
      const promptKey = getPromptHistoryStorageKey();
      localStorage.removeItem(promptKey);
      localStorage.setItem(promptKey, JSON.stringify(['History entry']));
      const sessionId = `sess-leading-blank-${touch ? 'touch' : 'desktop'}`;
      const quote = replyQuote(
        'assistant-leading-blank',
        'Leading blank quote',
      );
      const h = await mountReplyQuoteHarness({
        touch,
        sessionId,
        arrowKeyHistoryEnabled: true,
      });
      const press = (direction: 'up' | 'down') => {
        if (touch) {
          act(() => h.getLatest().pressEditingKey(direction));
          return;
        }
        const key = direction === 'up' ? 'ArrowUp' : 'ArrowDown';
        act(() => {
          h.container
            .querySelector('.cm-content')
            ?.dispatchEvent(
              new KeyboardEvent('keydown', { key, code: key, bubbles: true }),
            );
        });
      };
      try {
        act(() => {
          h.getLatest().handle.addReplyQuote?.(quote);
          h.getLatest().handle.setText('\n  \nfoo');
        });
        if (!touch) {
          act(() =>
            h.getLatest().viewRef.current?.dispatch({
              selection: { anchor: 0 },
            }),
          );
        } else {
          h.container.querySelector('textarea')?.setSelectionRange(0, 0);
        }
        press('up');
        expect(h.getLatest().handle.getText()).toBe('History entry');
        expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([]);
        press('down');
        expect(h.getLatest().handle.getText()).toBe('\n  \nfoo');
        expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([quote]);
      } finally {
        localStorage.removeItem(promptKey);
      }
    },
  );

  it.each([false, true])(
    'auto-submits decoded quote drafts and clears the consumed quotes (touch=%s)',
    async (touch) => {
      const sessionId = `sess-auto-quote-${touch ? 'touch' : 'desktop'}`;
      const draftKey = getComposerDraftStorageKey(sessionId, undefined)!;
      const quote = replyQuote('assistant-auto-submit', 'Auto-submit quote');
      const expanded = expandPromptWithReplyQuotes([quote], 'First body');
      const onSubmit = vi.fn(() => true);
      const h = await mountReplyQuoteHarness({
        touch,
        sessionId,
        onSubmit,
        composerInput: {
          text: expanded,
          clearAttachments: true,
          submit: true,
        },
      });
      try {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
        expect(onSubmit).toHaveBeenCalledTimes(1);
        expect(onSubmit.mock.calls[0]![0]).toBe(expanded);
        expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([]);

        act(() => h.getLatest().handle.setText('second request'));
        act(() => h.getLatest().handle.submit());
        expect(onSubmit).toHaveBeenCalledTimes(2);
        expect(onSubmit.mock.calls[1]![0]).toBe('second request');
      } finally {
        localStorage.removeItem(draftKey);
        localStorage.removeItem(`${draftKey}:reply-quotes`);
      }
    },
  );

  it.each([false, true])(
    'rejects oversized auto-submitted quote prompts through the shared bound (touch=%s)',
    async (touch) => {
      const sessionId = `sess-auto-long-${touch ? 'touch' : 'desktop'}`;
      const draftKey = getComposerDraftStorageKey(sessionId, undefined)!;
      const quote = replyQuote('assistant-auto-long', 'q'.repeat(8000));
      const base = expandPromptWithReplyQuotes([quote], '');
      const full = expandPromptWithReplyQuotes(
        [quote],
        'x'.repeat(Math.max(1, 60001 - base.length + 5)),
      );
      expect(full.length).toBeGreaterThan(60000);
      const onSubmit = vi.fn(() => true);
      const onNotice = vi.fn();
      const h = await mountReplyQuoteHarness({
        touch,
        sessionId,
        onSubmit,
        onNotice,
        composerInput: {
          text: full,
          clearAttachments: true,
          submit: true,
        },
      });
      try {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
        expect(onSubmit).not.toHaveBeenCalled();
        expect(onNotice.mock.calls[0]?.[0]).toBe('error');
        act(() => h.getLatest().handle.submit());
        expect(onSubmit).not.toHaveBeenCalled();
      } finally {
        localStorage.removeItem(draftKey);
        localStorage.removeItem(`${draftKey}:reply-quotes`);
      }
    },
  );

  it.each([false, true])(
    'does not offer continued-session input while quotes are attached (touch=%s)',
    async (touch) => {
      const h = await mountReplyQuoteHarness({
        touch,
        sessionId: `sess-continuation-${touch ? 'touch' : 'desktop'}`,
      });
      const quote = replyQuote('assistant-continuation', 'Continuation quote');
      act(() => {
        h.getLatest().handle.addReplyQuote?.(quote);
        h.getLatest().handle.setText('Continue this work');
      });
      expect(h.getLatest().handle.hasAttachments()).toBe(true);
      expect(h.getLatest().handle.getContinuationInput?.()).toBeUndefined();
    },
  );

  it('ignores quote removal while the composer is disabled', async () => {
    const sessionId = 'sess-disabled-remove-quote';
    const draftKey = getComposerDraftStorageKey(sessionId, undefined)!;
    const quote = replyQuote(
      'assistant-disabled-remove',
      'Locked pending quote',
    );
    localStorage.setItem(`${draftKey}:reply-quotes`, JSON.stringify([quote]));
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId,
      disabled: true,
    });
    try {
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([quote]);
      act(() => h.getLatest().handle.removeReplyQuote?.(0));
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([quote]);
    } finally {
      localStorage.removeItem(draftKey);
      localStorage.removeItem(`${draftKey}:reply-quotes`);
    }
  });
});
