// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  createReplyQuote,
  expandPromptWithReplyQuotes,
  MAX_QUOTED_PROMPT_LENGTH,
  MAX_REPLY_QUOTES_PER_MESSAGE,
} from '../../utils/reply-quote';
import type { WebShellComposerTag } from '../../customization';
import {
  getPromptHistoryStorageKey,
  getShellHistoryStorageKey,
} from '../../hooks/useInputHistory';
import {
  getComposerDraftStorageKey,
  type EditorHandle,
} from '../../hooks/useComposerCore';
import { ChatEditor } from '../ChatEditor';
import {
  mockComposerPointerDevice,
  mountReplyQuoteHarness,
  restoreComposerPointerDevice,
  unmountComposerMount,
} from '../../test/composerHarness';
import { cleanupReact, mountReact } from '../../test/reactHarness';
import { replyQuote } from '../../test/replyQuoteHelper';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('useComposerCore & ChatEditor reply quotes', () => {
  afterEach(() => {
    cleanupReact();
    unmountComposerMount();
    restoreComposerPointerDevice();
    vi.restoreAllMocks();
  });

  it('expands quotes before submit, shifts inputAnnotations past quote prefix, and clears on commit', async () => {
    const h = await mountReplyQuoteHarness({ touch: true });
    const quote = createReplyQuote({
      messageId: 'a-1',
      text: 'Check @src/foo.ts before retrying.',
      prefix: 'Hint: ',
    })!;
    const fileTag: WebShellComposerTag = {
      kind: 'file',
      id: 'file:src/foo.ts',
      label: 'foo.ts',
      value: 'src/foo.ts',
      serialized: '@src/foo.ts',
    };

    act(() => {
      h.getLatest().handle.addReplyQuote?.(quote);
      h.getLatest().addTags([fileTag]);
      h.getLatest().handle.setText('Please update it');
    });

    expect(h.getLatest().replyQuotes).toEqual([quote]);
    expect(document.activeElement).toBe(h.container.querySelector('textarea'));

    act(() => {
      h.getLatest().handle.submit();
    });

    expect(h.onSubmit).toHaveBeenCalledTimes(1);
    const [submittedText, , , , metadata] = h.onSubmit.mock.calls[0]!;
    const expectedText = expandPromptWithReplyQuotes(
      [quote],
      '@src/foo.ts\n\nPlease update it',
    );
    expect(submittedText).toBe(expectedText);

    // Annotation must point to the top tag AFTER the quote prefix, not the identical text inside the quote body.
    expect(metadata?.inputAnnotations).toHaveLength(1);
    const ann = metadata!.inputAnnotations![0]!;
    expect(submittedText.slice(ann.start, ann.end)).toBe('@src/foo.ts');
    expect(ann.start).toBeGreaterThan(
      submittedText.indexOf('Check @src/foo.ts'),
    );
    expect(h.getLatest().replyQuotes).toEqual([]);
  });

  it('restores queued quotes while disabled but still blocks manual quote addition', async () => {
    const quote = replyQuote('assistant-disabled', 'Restored while disabled');
    const h = await mountReplyQuoteHarness({ touch: true, disabled: true });
    act(() => {
      h.getLatest().handle.addReplyQuote?.(quote);
    });
    expect(h.getLatest().replyQuotes).toEqual([]);

    act(() => {
      h.getLatest().handle.restoreReplyQuotes?.([quote]);
    });
    expect(h.getLatest().replyQuotes).toEqual([quote]);
  });

  it('enforces the default MAX_QUOTED_PROMPT_LENGTH cap when quotes are attached', async () => {
    const h = await mountReplyQuoteHarness({ touch: true });
    const quote = replyQuote('a-big', 'q'.repeat(5_000));
    act(() => {
      h.getLatest().handle.addReplyQuote?.(quote);
      h.getLatest().handle.setText(
        'u'.repeat(MAX_QUOTED_PROMPT_LENGTH - 4_000),
      );
    });
    act(() => {
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit).not.toHaveBeenCalled();
    expect(h.onNotice).toHaveBeenCalledWith(
      'error',
      expect.stringContaining(`/${MAX_QUOTED_PROMPT_LENGTH}`),
    );
  });

  it('deduplicates identical quotes, enforces max quote count, and isolates quotes per session draft', async () => {
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId: 'sess-quote-1',
    });
    const q1 = replyQuote('m-1', 'Same snippet');

    act(() => {
      h.getLatest().handle.addReplyQuote?.(q1);
      h.getLatest().handle.addReplyQuote?.({ ...q1 });
    });
    expect(h.getLatest().replyQuotes).toHaveLength(1);

    for (let i = 1; i < MAX_REPLY_QUOTES_PER_MESSAGE; i++) {
      act(() => {
        h.getLatest().handle.addReplyQuote?.(
          replyQuote(`m-${i + 1}`, `Snippet ${i}`),
        );
      });
    }
    expect(h.getLatest().replyQuotes).toHaveLength(
      MAX_REPLY_QUOTES_PER_MESSAGE,
    );

    // 11th quote triggers warning and keeps existing quotes intact.
    act(() => {
      h.getLatest().handle.addReplyQuote?.(
        replyQuote('m-overflow', 'Overflow'),
      );
    });
    expect(h.getLatest().replyQuotes).toHaveLength(
      MAX_REPLY_QUOTES_PER_MESSAGE,
    );
    expect(h.onNotice).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining(String(MAX_REPLY_QUOTES_PER_MESSAGE)),
    );

    // Switching to a fresh session must not leak quotes from sess-quote-1.
    act(() => h.render('sess-quote-2'));
    expect(h.getLatest().replyQuotes).toEqual([]);

    // Switching back restores sess-quote-1 quotes.
    act(() => h.render('sess-quote-1'));
    expect(h.getLatest().replyQuotes).toHaveLength(
      MAX_REPLY_QUOTES_PER_MESSAGE,
    );
  });

  it('renders removable and clickable compact quote chips inside ChatEditor', () => {
    mockComposerPointerDevice(true);
    const onLocateReplyQuote = vi.fn();
    let editorHandle: EditorHandle | null = null;
    const quote = replyQuote(
      'assistant-99',
      'Selected reply snippet to inspect',
    );

    function EditorHost() {
      const ref = useRef<EditorHandle | null>(null);
      return (
        <ChatEditor
          ref={(handle) => {
            ref.current = handle;
            editorHandle = handle;
          }}
          sessionId="sess-editor-quote"
          commands={[]}
          onSubmit={vi.fn(() => true)}
          onLocateReplyQuote={onLocateReplyQuote}
        />
      );
    }

    const el = mountReact(
      <I18nProvider language="en">
        <EditorHost />
      </I18nProvider>,
    );

    // No quote chip row is rendered when no quotes are attached.
    expect(el.querySelector('[data-web-shell-composer-quotes]')).toBeNull();

    act(() => {
      editorHandle?.addReplyQuote?.(quote);
    });

    const chipRow = el.querySelector('[data-web-shell-composer-quotes]');
    expect(chipRow).not.toBeNull();
    const jumpButton = chipRow!.querySelector<HTMLButtonElement>(
      'button[aria-label^="Jump to quoted reply"]',
    )!;
    expect(jumpButton).not.toBeNull();
    expect(jumpButton.textContent).toContain(
      'Selected reply snippet to inspect',
    );

    act(() => jumpButton.click());
    expect(onLocateReplyQuote).toHaveBeenCalledWith(quote);

    const removeButton = chipRow!.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove quote"]',
    )!;
    act(() => removeButton.click());
    expect(el.querySelector('[data-web-shell-composer-quotes]')).toBeNull();
  });

  it('adds quotes and exits shell mode on desktop CodeMirror composer', async () => {
    const h = await mountReplyQuoteHarness({
      touch: false,
      sessionId: 'sess-desktop-quote',
    });
    const quote = replyQuote('assistant-cm', 'Desktop quoted span');

    act(() => {
      h.getLatest().setShellMode(true);
    });
    expect(h.getLatest().shellMode).toBe(true);

    act(() => {
      h.getLatest().handle.addReplyQuote?.(quote);
    });
    expect(h.getLatest().shellMode).toBe(false);
    expect(h.getLatest().replyQuotes).toEqual([quote]);
    expect(h.container.contains(document.activeElement)).toBe(true);

    act(() => {
      h.getLatest().handle.setText('Explain this');
    });

    act(() => {
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit).toHaveBeenCalledTimes(1);
    const [submittedText] = h.onSubmit.mock.calls[0]!;
    expect(submittedText).toBe(
      expandPromptWithReplyQuotes([quote], 'Explain this'),
    );
  });

  it('restores queued quotes while exiting shell mode through the restore path', async () => {
    const h = await mountReplyQuoteHarness({
      touch: false,
      sessionId: 'sess-restore-shell',
    });
    const quote = replyQuote('assistant-restore-shell', 'Restored shell quote');

    act(() => {
      h.getLatest().setShellMode(true);
    });
    expect(h.getLatest().shellMode).toBe(true);

    act(() => {
      h.getLatest().handle.restoreReplyQuotes?.([quote]);
    });
    expect(h.getLatest().shellMode).toBe(false);
    expect(h.getLatest().replyQuotes).toEqual([quote]);
  });

  it('submits a quote-only prompt when the composer text is empty and ignores a truly empty submit', async () => {
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId: 'sess-quote-only',
    });
    const quote = replyQuote('assistant-only', 'Quote-only excerpt');

    act(() => {
      h.getLatest().handle.addReplyQuote?.(quote);
    });
    expect(h.getLatest().mobileComposer?.value).toBe('');

    act(() => {
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit).toHaveBeenCalledTimes(1);
    const [submittedText] = h.onSubmit.mock.calls[0]!;
    expect(submittedText).toBe(expandPromptWithReplyQuotes([quote], ''));

    // After submission clears the only quote, an empty draft is still ignored.
    act(() => {
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit).toHaveBeenCalledTimes(1);
  });

  it('exposes live composer attachment snapshots for queued restore planning', async () => {
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId: 'sess-attachments',
    });
    const image = { data: 'cG5n', media_type: 'image/png' };
    const file = {
      name: 'notes.txt',
      media_type: 'text/plain',
      text: 'hello',
      size: 5,
    };

    act(() => {
      h.getLatest().handle.restoreImages([image]);
      h.getLatest().handle.restoreFiles([file]);
    });
    expect(h.getLatest().handle.getImages?.()).toEqual([image]);
    expect(h.getLatest().handle.getFiles?.()).toEqual([file]);
  });

  it('decodes leading quotes and shifts restored annotations when setText restores an expanded prompt', async () => {
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId: 'sess-restore-quote',
    });
    const quote = replyQuote('assistant-restore', 'Restored quoted reply');
    const body = 'Inspect @src/restore.ts now';
    const expanded = expandPromptWithReplyQuotes([quote], body);
    const start = expanded.indexOf('@src/restore.ts');
    const annotation = {
      start,
      end: start + '@src/restore.ts'.length,
      text: '@src/restore.ts',
      reference: {
        kind: 'file' as const,
        id: 'file:src/restore.ts',
        label: 'restore.ts',
        value: 'src/restore.ts',
      },
    };

    act(() => {
      h.getLatest().handle.setText(expanded);
      h.getLatest().handle.restoreInputAnnotations?.([annotation]);
    });
    expect(h.getLatest().mobileComposer?.value).toBe(body);
    expect(h.getLatest().replyQuotes).toEqual([quote]);

    act(() => {
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit).toHaveBeenCalledTimes(1);
    const [submittedText, , , , metadata] = h.onSubmit.mock.calls[0]!;
    expect(submittedText).toBe(expanded);
    expect(metadata?.inputAnnotations).toHaveLength(1);
    const restoredAnnotation = metadata!.inputAnnotations![0]!;
    expect(
      submittedText.slice(restoredAnnotation.start, restoredAnnotation.end),
    ).toBe('@src/restore.ts');
  });

  it('sends slash commands without expanding draft quotes', async () => {
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId: 'sess-command-quote',
    });
    const quote = replyQuote('assistant-command', 'Unrelated excerpt');
    act(() => {
      h.getLatest().handle.addReplyQuote?.(quote);
      h.getLatest().handle.setText('/context detail');
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit).toHaveBeenCalledTimes(1);
    expect(h.onSubmit.mock.calls[0]![0]).toBe('/context detail');
    expect(h.onSubmit.mock.calls[0]![0]).not.toContain('qwen-quote://');
  });

  it('preserves draft quotes when a shell command is submitted', async () => {
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId: 'sess-shell-quote',
    });
    const quote = replyQuote('assistant-shell', 'Keep for later');
    act(() => {
      h.getLatest().handle.addReplyQuote?.(quote);
    });
    act(() => {
      h.getLatest().setShellMode(true);
    });
    act(() => {
      h.getLatest().handle.setText('pwd');
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit).toHaveBeenCalledTimes(1);
    expect(h.onSubmit.mock.calls[0]![0]).toBe('!pwd');
    expect(h.getLatest().replyQuotes).toEqual([quote]);
  });

  it('persists quotes with the draft across remount and dedupes pending protocol text', async () => {
    const sessionId = 'sess-persist-quote';
    const draftKey = getComposerDraftStorageKey(sessionId, undefined)!;
    const quote = replyQuote('assistant-persist', 'Persisted quote');
    const expanded = expandPromptWithReplyQuotes([quote], 'Why?');
    const h = await mountReplyQuoteHarness({ touch: true, sessionId });
    try {
      act(() => {
        h.getLatest().handle.addReplyQuote?.(quote);
        h.getLatest().handle.setText('Why?');
      });
      localStorage.setItem(draftKey, 'Why?');
      unmountComposerMount();

      const remounted = await mountReplyQuoteHarness({
        touch: true,
        sessionId,
        composerInputText: expanded,
      });
      expect(remounted.getLatest().replyQuotes).toEqual([quote]);
      expect(remounted.getLatest().mobileComposer?.value).toBe('Why?');
      unmountComposerMount();
    } finally {
      localStorage.removeItem(draftKey);
      localStorage.removeItem(`${draftKey}:reply-quotes`);
    }
  });

  it('records expanded quote prompts in local input history', async () => {
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId: 'sess-history-quote',
    });
    const quote = replyQuote('assistant-history', 'History excerpt');
    const expanded = expandPromptWithReplyQuotes([quote], 'Why?');
    act(() => {
      h.getLatest().handle.addReplyQuote?.(quote);
      h.getLatest().handle.setText('Why?');
      h.getLatest().handle.submit();
    });
    const historyValues: string[] = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.startsWith('qwen-web-shell-history')) {
        historyValues.push(localStorage.getItem(key) ?? '');
      }
    }
    expect(historyValues.some((value) => value.includes('qwen-quote://'))).toBe(
      true,
    );
    expect(historyValues.join('')).toContain(
      JSON.stringify(expanded).slice(1, -1),
    );
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);
      if (
        key?.startsWith('qwen-web-shell-history') ||
        key?.startsWith('qwen-web-shell-command-history') ||
        key?.startsWith('qwen-web-shell-session-draft:')
      ) {
        localStorage.removeItem(key);
      }
    }
  });

  it('preserves unsent quotes when touch shell history recall runs', async () => {
    const shellKey = getShellHistoryStorageKey();
    localStorage.setItem(shellKey, JSON.stringify(['echo hi']));
    const sessionId = 'sess-touch-shell-history-quote';
    const h = await mountReplyQuoteHarness({ touch: true, sessionId });
    const quote = replyQuote('assistant-shell-history', 'Unsent shell quote');
    try {
      act(() => {
        h.getLatest().handle.addReplyQuote?.(quote);
      });
      act(() => {
        h.getLatest().setShellMode(true);
      });
      act(() => h.getLatest().pressEditingKey('up'));
      expect(h.getLatest().mobileComposer?.value).toBe('echo hi');
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([quote]);
    } finally {
      localStorage.removeItem(shellKey);
      localStorage.removeItem(
        `${getComposerDraftStorageKey(sessionId, undefined)}:reply-quotes`,
      );
    }
  });

  it('decodes quote chips for touch prompt-history recall', async () => {
    const promptKey = getPromptHistoryStorageKey();
    const quote = replyQuote(
      'assistant-touch-history',
      'Touch history excerpt',
    );
    const expanded = expandPromptWithReplyQuotes([quote], 'Why?');
    localStorage.setItem(promptKey, JSON.stringify([expanded]));
    try {
      const h = await mountReplyQuoteHarness({
        touch: true,
        sessionId: 'sess-touch-prompt-history-quote',
      });
      act(() => h.getLatest().pressEditingKey('up'));
      expect(h.getLatest().mobileComposer?.value).toBe('Why?');
      expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([quote]);
    } finally {
      localStorage.removeItem(promptKey);
    }
  });

  it('reports the current draft after an async accepted shell submit with quotes', async () => {
    let commit: (() => void) | undefined;
    let metadata: { isCurrentDraft?: () => boolean } | undefined;
    const onSubmit = vi.fn(
      (
        _text: string,
        _images?: unknown,
        _files?: unknown,
        commitAccepted?: () => void,
        submitMetadata?: { isCurrentDraft?: () => boolean },
      ) => {
        commit = commitAccepted;
        metadata = submitMetadata;
        return false;
      },
    );
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId: 'sess-async-shell-draft',
      onSubmit,
    });
    const quote = replyQuote('assistant-async-shell', 'Async shell quote');
    act(() => {
      h.getLatest().handle.addReplyQuote?.(quote);
    });
    act(() => {
      h.getLatest().setShellMode(true);
    });
    act(() => {
      h.getLatest().handle.setText('echo hi');
      h.getLatest().handle.submit();
    });
    expect(commit).toEqual(expect.any(Function));
    act(() => commit!());
    expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([quote]);
    expect(metadata?.isCurrentDraft?.()).toBe(true);
  });
});
