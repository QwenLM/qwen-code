// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { expandPromptWithReplyQuotes } from '../../utils/reply-quote';
import type { WebShellComposerTag } from '../../customization';
import { getPromptHistoryStorageKey } from '../../hooks/useInputHistory';
import { getComposerDraftStorageKey } from '../../hooks/useComposerCore';
import {
  mountReplyQuoteHarness,
  restoreComposerPointerDevice,
  unmountComposerMount,
} from '../../test/composerHarness';
import { replyQuote } from '../../test/replyQuoteHelper';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
type QuoteHarness = Awaited<ReturnType<typeof mountReplyQuoteHarness>>;
const storedQuotes = (key: string) =>
  JSON.parse(localStorage.getItem(`${key}:reply-quotes`) ?? 'null');
const clearStorage = (...keys: string[]) =>
  keys.forEach((key) => localStorage.removeItem(key));
const settle = () => act(() => new Promise((r) => setTimeout(r, 10)));
const tagOf = (name: string): WebShellComposerTag => ({
  id: `file:@${name}`,
  kind: 'file',
  value: name,
  serialized: `@${name}`,
});
function pressHistory(
  h: QuoteHarness,
  touch: boolean,
  direction: 'up' | 'down',
) {
  if (touch) return act(() => h.getLatest().pressEditingKey(direction));
  const key = direction === 'up' ? 'ArrowUp' : 'ArrowDown';
  act(() =>
    h.container
      .querySelector('.cm-content')
      ?.dispatchEvent(
        new KeyboardEvent('keydown', { key, code: key, bubbles: true }),
      ),
  );
}

function editTouch(h: QuoteHarness, text: string) {
  const textarea = h.container.querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )?.set?.call(textarea, text);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('useComposerCore & ChatEditor reply quotes', () => {
  afterEach(() => {
    unmountComposerMount();
    restoreComposerPointerDevice();
    vi.restoreAllMocks();
  });
  it('keeps saved draft quotes while browsing prompt history and persists an edit', async () => {
    const promptKey = getPromptHistoryStorageKey();
    const sessionId = 'sess-history-edit';
    const draftKey = getComposerDraftStorageKey(sessionId, undefined)!;
    const draftQuote = replyQuote('q-draft', 'Draft kept quote');
    const historyQuote = replyQuote('q-history', 'History recalled quote');
    localStorage.setItem(
      promptKey,
      JSON.stringify([
        'Plain prompt',
        expandPromptWithReplyQuotes([historyQuote], 'History body'),
      ]),
    );
    const h = await mountReplyQuoteHarness({ touch: true, sessionId });
    try {
      act(() => {
        h.getLatest().handle.addReplyQuote?.(draftQuote);
        h.getLatest().handle.setText('Draft body');
        window.dispatchEvent(new Event('pagehide'));
      });
      expect(storedQuotes(draftKey)).toEqual([draftQuote]);
      act(() => h.getLatest().pressEditingKey('up'));
      expect(h.getLatest().mobileComposer?.value).toBe('History body');
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([historyQuote]);
      expect(localStorage.getItem(draftKey)).toBe('Draft body');
      expect(storedQuotes(draftKey)).toEqual([draftQuote]);
      act(() => h.getLatest().pressEditingKey('up'));
      expect(h.getLatest().mobileComposer?.value).toBe('Plain prompt');
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([]);
      expect(storedQuotes(draftKey)).toEqual([draftQuote]);
      act(() => h.getLatest().pressEditingKey('down'));
      editTouch(h, 'Edited history body');
      act(() => window.dispatchEvent(new Event('pagehide')));
      expect(localStorage.getItem(draftKey)).toBe('Edited history body');
      expect(storedQuotes(draftKey)).toEqual([historyQuote]);
    } finally {
      clearStorage(promptKey, draftKey, `${draftKey}:reply-quotes`);
    }
  });
  it('clears restored reply quotes when clearText commits a handoff', async () => {
    const quote = replyQuote('q-clear', 'Clear this quote');
    const sessionId = 'sess-clear-text';
    const draftKey = getComposerDraftStorageKey(sessionId, undefined)!;
    const h = await mountReplyQuoteHarness({ touch: true, sessionId });
    try {
      act(() => {
        h.getLatest().handle.setText(
          expandPromptWithReplyQuotes([quote], 'Body'),
        );
      });
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([quote]);
      act(() => h.getLatest().handle.clearText({ exitShellMode: true }));
      expect(h.getLatest().handle.getText()).toBe('');
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([]);
      expect(storedQuotes(draftKey) ?? []).toEqual([]);
    } finally {
      clearStorage(draftKey, `${draftKey}:reply-quotes`);
    }
  });
  it('expands quote prompts without hijacking handled slash commands or absolute paths', async () => {
    const quote = replyQuote('q-cmd', 'Unrelated excerpt');
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId: 'sess-command-quote',
      commands: [
        { name: 'help', description: '' },
        { name: 'context', description: '' },
      ],
      reservedSlashCommandNames: ['pr'],
    });
    act(() => {
      h.getLatest().handle.addReplyQuote?.(quote);
      h.getLatest().handle.setText('/help');
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit.mock.calls[0]![0]).toBe('/help');
    expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([quote]);
    act(() => {
      h.getLatest().handle.setText('/pr 123');
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit.mock.calls[1]![0]).toBe('/pr 123');
    expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([quote]);
    act(() => {
      h.getLatest().handle.setText('!ls');
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit.mock.calls[2]![0]).toBe('!ls');
    expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([quote]);
    act(() => {
      h.getLatest().handle.setText('/tmp/demo.txt please explain');
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit.mock.calls[3]![0]).toBe(
      expandPromptWithReplyQuotes([quote], '/tmp/demo.txt please explain'),
    );
    act(() => {
      h.getLatest().handle.addReplyQuote?.(quote);
      h.getLatest().handle.setText('/tmp 下有什么文件？');
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit.mock.calls[4]![0]).toContain(
      '> [Quoted reply](qwen-quote://v1/q-cmd',
    );
    expect(h.onSubmit.mock.calls[4]![0]).toContain('/tmp 下有什么文件？');
  });
  it('withholds quotes for unknown slash commands only when the host handles them', async () => {
    const resolve = vi.fn((input: string) => input.startsWith('/deploy '));
    const quote = replyQuote('q-deploy', 'Deploy excerpt');
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId: 'sess-resolver-slash',
      resolveSlashCommand: resolve,
    });
    act(() => {
      h.getLatest().handle.addReplyQuote?.(quote);
      h.getLatest().handle.setText('/deploy prod');
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit.mock.calls[0]![0]).toBe('/deploy prod');
    expect(h.onSubmit.mock.calls[0]![4]).toMatchObject({
      slashCommandResolved: true,
      slashCommandHandled: true,
    });
    expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([quote]);
    act(() => {
      h.getLatest().handle.setText('/tmp 下有什么文件？');
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit.mock.calls[1]![0]).toContain(
      '> [Quoted reply](qwen-quote://v1/q-deploy',
    );
    expect(h.onSubmit.mock.calls[1]![4]).toMatchObject({
      slashCommandResolved: true,
      slashCommandHandled: false,
    });
    expect(resolve).toHaveBeenCalledTimes(2);
  });
  it('restores parked draft quotes when arrow history is disabled while browsing', async () => {
    const promptKey = getPromptHistoryStorageKey();
    const draftQuote = replyQuote('q-parked', 'Parked draft quote');
    const historyQuote = replyQuote('q-browsed', 'Browsed history quote');
    localStorage.setItem(
      promptKey,
      JSON.stringify([
        expandPromptWithReplyQuotes([historyQuote], 'History body'),
      ]),
    );
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId: 'sess-disable-arrow-browse',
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
  it('preserves original session quotes when an async shell submit commits after a session switch', async () => {
    let commit: (() => void) | undefined;
    const onSubmit = vi.fn(
      (_t: string, _i?: unknown, _f?: unknown, accepted?: () => void) => {
        commit = accepted;
        return false;
      },
    );
    const sessionId = 'sess-async-shell';
    const draftKey = getComposerDraftStorageKey(sessionId, undefined)!;
    const quote = replyQuote('q-shell', 'Cross-session shell quote');
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId,
      onSubmit,
    });
    try {
      act(() => h.getLatest().handle.addReplyQuote?.(quote));
      act(() => h.getLatest().setShellMode(true));
      act(() => h.getLatest().handle.setText('echo hi'));
      act(() => window.dispatchEvent(new Event('pagehide')));
      act(() => h.getLatest().handle.submit());
      expect(commit).toEqual(expect.any(Function));
      expect(onSubmit.mock.calls[0]![0]).toBe('!echo hi');
      act(() => h.render('sess-shell-other'));
      act(() => commit!());
      expect(storedQuotes(draftKey)).toEqual([quote]);
      act(() => h.render(sessionId));
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([quote]);
    } finally {
      clearStorage(
        draftKey,
        `${draftKey}:reply-quotes`,
        `${getComposerDraftStorageKey('sess-shell-other', undefined)}:reply-quotes`,
      );
    }
  });
  it('saves a quote-only draft to prompt history before editing a shell command', async () => {
    const promptKey = getPromptHistoryStorageKey();
    const quote = replyQuote('q-only', 'Quote-only draft excerpt');
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId: 'sess-quote-only-history',
    });
    try {
      act(() => h.getLatest().handle.addReplyQuote?.(quote));
      act(() => h.getLatest().setShellMode(true));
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
  it('skips prompt history when restoring a shell command suppresses history', async () => {
    const promptKey = getPromptHistoryStorageKey();
    const quote = replyQuote('q-suppress', 'Suppressed restore excerpt');
    localStorage.removeItem(promptKey);
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId: 'sess-suppress-restore-history',
    });
    try {
      act(() => h.getLatest().handle.addReplyQuote?.(quote));
      act(() => h.getLatest().setShellMode(true));
      act(() =>
        h.getLatest().handle.editShellCommand('echo restored', {
          focus: false,
          suppressHistory: true,
        }),
      );
      expect(localStorage.getItem(promptKey)).toBeNull();
      expect(h.getLatest().handle.getText()).toBe('echo restored');
      expect(h.getLatest().handle.isShellMode()).toBe(true);
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([]);
    } finally {
      localStorage.removeItem(promptKey);
    }
  });

  it('restores inline draft tag decorations and preserves them on prepend', async () => {
    const h = await mountReplyQuoteHarness({
      touch: false,
      sessionId: 'sess-restore-inline-tags',
    });
    const tag = tagOf('notes.txt');
    act(() => h.getLatest().handle.addTags?.([tag], { placement: 'inline' }));
    const captured = [...(h.getLatest().handle.getInlineTags?.() ?? [])];
    expect(captured.some((item) => item.id === tag.id)).toBe(true);
    act(() => h.getLatest().handle.setText('Mention @notes.txt now'));
    expect(h.getLatest().handle.getInlineTags?.()).toEqual([]);
    act(() => h.getLatest().handle.restoreInlineTags?.(captured));
    act(() => h.getLatest().handle.restoreInlineTags?.(captured));
    expect(h.getLatest().handle.getInlineTags?.()).toHaveLength(1);
    act(() =>
      h.getLatest().handle.setText('Prepended line\n', { prepend: true }),
    );
    expect(h.getLatest().handle.getInlineTags?.()).toHaveLength(1);
  });
  it('shifts restored input annotations past top tags on submit', async () => {
    const onSubmit = vi.fn(() => true);
    const h = await mountReplyQuoteHarness({
      touch: false,
      sessionId: 'sess-restored-top-tag',
      onSubmit,
    });
    act(() => {
      h.getLatest().handle.addTags?.([tagOf('draft.txt')]);
      h.getLatest().handle.setText('@queue.txt explain');
      h.getLatest().handle.restoreInputAnnotations?.([
        {
          type: 'reference',
          start: 0,
          end: '@queue.txt'.length,
          text: '@queue.txt',
          reference: { id: 'file:@queue.txt' },
        },
      ]);
      h.getLatest().handle.submit();
    });
    const metadata = onSubmit.mock.calls[0]![4] as {
      inputAnnotations?: Array<{ start: number; text: string }>;
      draftInputAnnotations?: Array<{ start: number; text: string }>;
    };
    expect(metadata.inputAnnotations?.map((item) => item.text).sort()).toEqual([
      '@draft.txt',
      '@queue.txt',
    ]);
    expect(
      metadata.inputAnnotations?.find((item) => item.text === '@queue.txt')
        ?.start,
    ).toBe('@draft.txt\n\n'.length);
    expect(metadata.draftInputAnnotations).toMatchObject([
      { start: 0, text: '@queue.txt' },
    ]);
  });
  it('clears old draft quotes when composerInput clears attachments before decoding', async () => {
    const sessionId = 'sess-clear-attachments';
    const draftKey = getComposerDraftStorageKey(sessionId, undefined)!;
    const oldQuote = replyQuote('q-old', 'Old attachment quote');
    const newQuote = replyQuote('q-new', 'New attachment quote');
    const h = await mountReplyQuoteHarness({ touch: true, sessionId });
    try {
      act(() => {
        h.getLatest().handle.addReplyQuote?.(oldQuote);
        h.getLatest().handle.setText('Old draft');
        window.dispatchEvent(new Event('pagehide'));
      });
      expect(storedQuotes(draftKey)).toEqual([oldQuote]);
      act(() =>
        h.setComposerInput({
          clearAttachments: true,
          text: expandPromptWithReplyQuotes([newQuote], 'Fresh body'),
        }),
      );
      expect(h.getLatest().mobileComposer?.value).toBe('Fresh body');
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([newQuote]);
      expect(storedQuotes(draftKey)).toEqual([newQuote]);
      act(() =>
        h.setComposerInput({ clearAttachments: true, text: 'Plain body' }),
      );
      expect(h.getLatest().mobileComposer?.value).toBe('Plain body');
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([]);
      expect(localStorage.getItem(`${draftKey}:reply-quotes`)).toBeNull();
    } finally {
      clearStorage(draftKey, `${draftKey}:reply-quotes`);
    }
  });
  it.each([false, true])(
    'honors host tags, quote capacity, and quote edits in composerInput auto-submit (touch=%s)',
    async (touch) => {
      const tag = tagOf('wanted.txt');
      const onSubmit = vi.fn(() => true);
      const onNotice = vi.fn();
      const h = await mountReplyQuoteHarness({
        touch,
        sessionId: `sess-host-input-${touch}`,
        onSubmit,
        onNotice,
      });
      act(() => h.getLatest().handle.addTags?.([tag]));
      act(() =>
        h.setComposerInput({ clearAttachments: true, text: 'host body' }),
      );
      expect(h.getLatest().handle.getTags?.()).toEqual([]);
      act(() =>
        h.setComposerInput({
          clearAttachments: true,
          text: 'host body',
          tags: [tag],
          preserveDraft: true,
          submit: true,
        }),
      );
      await settle();
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(onSubmit.mock.calls[0]![0]).toBe('@wanted.txt\n\nhost body');
      expect(h.getLatest().handle.hasInput()).toBe(true);
      const quotes = Array.from({ length: 11 }, (_, i) =>
        replyQuote(`q${i}`, `Host quote ${i}`),
      );
      act(() => {
        h.getLatest().handle.setText('draft');
        for (const quote of quotes.slice(0, 10)) {
          h.getLatest().handle.addReplyQuote?.(quote);
        }
      });
      act(() =>
        h.setComposerInput({
          text: expandPromptWithReplyQuotes([quotes[10]!], 'overflow body'),
          submit: true,
        }),
      );
      await settle();
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(onNotice.mock.calls[0]?.[0]).toBe('warning');
      expect(h.getLatest().handle.getReplyQuotes?.()).toHaveLength(10);
      act(() => {
        h.getLatest().handle.setText('');
        h.setComposerInput({
          text: expandPromptWithReplyQuotes(
            [replyQuote('q-wait', 'Wait quote')],
            'wait body',
          ),
          clearAttachments: true,
          submit: true,
        });
      });
      act(() => h.getLatest().removeReplyQuote?.(0));
      await settle();
      expect(onSubmit).toHaveBeenCalledTimes(1);
      if (!touch) {
        act(() => {
          h.getLatest().handle.addTags?.([tagOf('old.txt')]);
          h.setComposerInput({
            clearAttachments: true,
            tagPlacement: 'inline',
            tags: [tagOf('new.txt')],
            text: 'inline body',
            submit: true,
          });
        });
        await settle();
        expect(onSubmit).toHaveBeenCalledTimes(2);
        const submitted = onSubmit.mock.calls[1]![0] as string;
        expect(submitted).toContain('inline body');
        expect(submitted).toContain('new.txt');
        expect(submitted).not.toContain('old.txt');
        act(() => {
          h.getLatest().handle.setText('existing draft');
          h.getLatest().handle.addTags?.([tagOf('old.txt')]);
          h.setComposerInput({
            tags: [tagOf('added.txt')],
            tagPlacement: 'inline',
          });
        });
        await settle();
        expect(h.getLatest().handle.getText()).toContain('existing draft');
        expect(h.getLatest().handle.getText()).toContain('added.txt');
        expect(h.getLatest().handle.getTags?.()).toEqual([]);
      }
    },
  );
  it.each([false, true])(
    'keeps draft quotes paired after editing a recalled history entry (touch=%s)',
    async (touch) => {
      const promptKey = getPromptHistoryStorageKey();
      const historyQuote = replyQuote('q-hist', 'History quote');
      const draftQuote = replyQuote('q-draft', 'Draft quote');
      localStorage.setItem(
        promptKey,
        JSON.stringify([
          'Older history',
          expandPromptWithReplyQuotes([historyQuote], 'Newer history'),
        ]),
      );
      const h = await mountReplyQuoteHarness({
        touch,
        sessionId: `sess-edit-nav-${touch}`,
        arrowKeyHistoryEnabled: true,
      });
      try {
        act(() => {
          h.getLatest().handle.addReplyQuote?.(draftQuote);
          h.getLatest().handle.setText('Original draft');
        });
        pressHistory(h, touch, 'up');
        expect(h.getLatest().handle.getText()).toBe('Newer history');
        expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([historyQuote]);
        if (touch) {
          editTouch(h, 'Newer history!');
        } else {
          act(() =>
            h.getLatest().viewRef.current?.dispatch({
              changes: { from: 13, insert: '!' },
            }),
          );
        }
        pressHistory(h, touch, 'up');
        pressHistory(h, touch, 'down');
        pressHistory(h, touch, 'down');
        expect(h.getLatest().handle.getText()).toBe('Original draft');
        expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([draftQuote]);
      } finally {
        localStorage.removeItem(promptKey);
      }
    },
  );
  it.each([false, true])(
    'preserves leading blank lines and parked quotes across history navigation (touch=%s)',
    async (touch) => {
      const promptKey = getPromptHistoryStorageKey();
      localStorage.setItem(promptKey, JSON.stringify(['History entry']));
      const quote = replyQuote('q-blank', 'Leading blank quote');
      const h = await mountReplyQuoteHarness({
        touch,
        sessionId: `sess-leading-blank-${touch}`,
        arrowKeyHistoryEnabled: true,
      });
      try {
        act(() => {
          h.getLatest().handle.addReplyQuote?.(quote);
          h.getLatest().handle.setText('\n  \nfoo');
        });
        if (touch) {
          h.container.querySelector('textarea')?.setSelectionRange(0, 0);
        } else {
          act(() =>
            h.getLatest().viewRef.current?.dispatch({
              selection: { anchor: 0 },
            }),
          );
        }
        pressHistory(h, touch, 'up');
        expect(h.getLatest().handle.getText()).toBe('History entry');
        expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([]);
        pressHistory(h, touch, 'down');
        expect(h.getLatest().handle.getText()).toBe('\n  \nfoo');
        expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([quote]);
      } finally {
        localStorage.removeItem(promptKey);
      }
    },
  );
  it.each([false, true])(
    'auto-submits decoded quote drafts and clears consumed quotes (touch=%s)',
    async (touch) => {
      const sessionId = `sess-auto-quote-${touch}`;
      const draftKey = getComposerDraftStorageKey(sessionId, undefined)!;
      const quote = replyQuote('q-auto', 'Auto-submit quote');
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
        await settle();
        expect(onSubmit).toHaveBeenCalledTimes(1);
        expect(onSubmit.mock.calls[0]![0]).toBe(expanded);
        expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([]);
        act(() => h.getLatest().handle.setText('second request'));
        act(() => h.getLatest().handle.submit());
        expect(onSubmit).toHaveBeenCalledTimes(2);
        expect(onSubmit.mock.calls[1]![0]).toBe('second request');
      } finally {
        clearStorage(draftKey, `${draftKey}:reply-quotes`);
      }
    },
  );
  it.each([false, true])(
    'rejects oversized auto-submitted quote prompts (touch=%s)',
    async (touch) => {
      const sessionId = `sess-auto-long-${touch}`;
      const draftKey = getComposerDraftStorageKey(sessionId, undefined)!;
      const quote = replyQuote('q-long', 'q'.repeat(8000));
      const base = expandPromptWithReplyQuotes([quote], '');
      const full = expandPromptWithReplyQuotes(
        [quote],
        'x'.repeat(Math.max(1, 60001 - base.length + 5)),
      );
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
        await settle();
        expect(onSubmit).not.toHaveBeenCalled();
        expect(onNotice.mock.calls[0]?.[0]).toBe('error');
        act(() => h.getLatest().handle.submit());
        expect(onSubmit).not.toHaveBeenCalled();
      } finally {
        clearStorage(draftKey, `${draftKey}:reply-quotes`);
      }
    },
  );
  it.each([false, true])(
    'does not offer continued-session input while quotes are attached (touch=%s)',
    async (touch) => {
      const h = await mountReplyQuoteHarness({
        touch,
        sessionId: `sess-continuation-${touch}`,
      });
      const quote = replyQuote('q-cont', 'Continuation quote');
      act(() => {
        h.getLatest().handle.addReplyQuote?.(quote);
        h.getLatest().handle.setText('Continue this work');
      });
      expect(h.getLatest().handle.hasAttachments()).toBe(false);
      expect(h.getLatest().handle.hasInput()).toBe(true);
      expect(h.getLatest().handle.getContinuationInput?.()).toBeUndefined();
    },
  );
  it('ignores quote removal while the composer is disabled', async () => {
    const sessionId = 'sess-disabled-remove';
    const draftKey = getComposerDraftStorageKey(sessionId, undefined)!;
    const quote = replyQuote('q-locked', 'Locked pending quote');
    localStorage.setItem(`${draftKey}:reply-quotes`, JSON.stringify([quote]));
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId,
      disabled: true,
    });
    try {
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([quote]);
      act(() => h.getLatest().removeReplyQuote?.(0));
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([quote]);
    } finally {
      clearStorage(draftKey, `${draftKey}:reply-quotes`);
    }
  });
});
