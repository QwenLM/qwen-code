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
import { PromptLinkDialog } from '../PromptLinkDialog';
import { PromptLinkContext } from '../../config/standalone';
import {
  mockComposerPointerDevice,
  mountReplyQuoteHarness,
  restoreComposerPointerDevice,
  unmountComposerMount,
} from '../../test/composerHarness';
import { cleanupReact, mountReact } from '../../test/reactHarness';
import { replyQuote } from '../../test/replyQuoteHelper';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const clearStorage = (...keys: string[]) =>
  keys.forEach((key) => localStorage.removeItem(key));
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
    act(() => h.getLatest().handle.submit());
    const [submittedText, , , , metadata] = h.onSubmit.mock.calls[0]!;
    const expectedText = expandPromptWithReplyQuotes(
      [quote],
      '@src/foo.ts\n\nPlease update it',
    );
    expect(submittedText).toBe(expectedText);
    expect(metadata?.inputAnnotations).toHaveLength(1);
    const ann = metadata!.inputAnnotations![0]!;
    expect(submittedText.slice(ann.start, ann.end)).toBe('@src/foo.ts');
    expect(ann.start).toBeGreaterThan(
      submittedText.indexOf('Check @src/foo.ts'),
    );
    expect(metadata?.draftReplyQuotes).toEqual([quote]);
    expect(h.getLatest().replyQuotes).toEqual([]);
  });
  it('restores queued quotes while disabled but still blocks manual quote addition', async () => {
    const quote = replyQuote('q-disabled', 'Restored while disabled');
    const h = await mountReplyQuoteHarness({ touch: true, disabled: true });
    act(() => h.getLatest().handle.addReplyQuote?.(quote));
    expect(h.getLatest().replyQuotes).toEqual([]);
    act(() => h.getLatest().handle.restoreReplyQuotes?.([quote]));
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
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit).not.toHaveBeenCalled();
    expect(h.onNotice).toHaveBeenCalledWith(
      'error',
      expect.stringContaining(`/${MAX_QUOTED_PROMPT_LENGTH}`),
    );
  });
  it('deduplicates quotes, enforces the max count, and isolates session drafts', async () => {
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
      act(() =>
        h
          .getLatest()
          .handle.addReplyQuote?.(replyQuote(`m-${i + 1}`, `Snippet ${i}`)),
      );
    }
    expect(h.getLatest().replyQuotes).toHaveLength(
      MAX_REPLY_QUOTES_PER_MESSAGE,
    );
    act(() =>
      h
        .getLatest()
        .handle.addReplyQuote?.(replyQuote('m-overflow', 'Overflow')),
    );
    expect(h.getLatest().replyQuotes).toHaveLength(
      MAX_REPLY_QUOTES_PER_MESSAGE,
    );
    expect(h.onNotice).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining(String(MAX_REPLY_QUOTES_PER_MESSAGE)),
    );
    act(() => h.render('sess-quote-2'));
    expect(h.getLatest().replyQuotes).toEqual([]);
    act(() => h.render('sess-quote-1'));
    expect(h.getLatest().replyQuotes).toHaveLength(
      MAX_REPLY_QUOTES_PER_MESSAGE,
    );
  });
  it('renders removable and clickable compact quote chips inside ChatEditor', () => {
    mockComposerPointerDevice(true);
    const onLocateReplyQuote = vi.fn();
    let editorHandle: EditorHandle | null = null;
    const quote = replyQuote('a-99', 'Selected reply snippet to inspect');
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
    expect(el.querySelector('[data-web-shell-composer-quotes]')).toBeNull();
    act(() => editorHandle?.addReplyQuote?.(quote));
    const chipRow = el.querySelector('[data-web-shell-composer-quotes]');
    expect(chipRow).not.toBeNull();
    const jump = chipRow!.querySelector<HTMLButtonElement>(
      'button[aria-label^="Jump to quoted reply"]',
    )!;
    expect(jump.textContent).toContain('Selected reply snippet to inspect');
    act(() => jump.click());
    expect(onLocateReplyQuote).toHaveBeenCalledWith(quote);
    const remove = chipRow!.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove quote"]',
    )!;
    act(() => remove.click());
    expect(el.querySelector('[data-web-shell-composer-quotes]')).toBeNull();
  });
  it('adds quotes with desktop focus, exits shell mode, and restores queued shell quotes', async () => {
    const h = await mountReplyQuoteHarness({
      touch: false,
      sessionId: 'sess-desktop-quote',
    });
    const quote = replyQuote('a-cm', 'Desktop quoted span');
    act(() => h.getLatest().setShellMode(true));
    act(() => h.getLatest().handle.addReplyQuote?.(quote));
    expect(h.getLatest().shellMode).toBe(false);
    expect(h.getLatest().replyQuotes).toEqual([quote]);
    expect(h.container.contains(document.activeElement)).toBe(true);
    act(() => {
      h.getLatest().handle.setText('Explain this');
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit.mock.calls[0]![0]).toBe(
      expandPromptWithReplyQuotes([quote], 'Explain this'),
    );
    act(() => h.getLatest().setShellMode(true));
    act(() => h.getLatest().handle.restoreReplyQuotes?.([quote]));
    expect(h.getLatest().shellMode).toBe(false);
    expect(h.getLatest().replyQuotes).toEqual([quote]);
  });
  it('submits quote-only prompts and ignores a truly empty submit', async () => {
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId: 'sess-quote-only',
    });
    const quote = replyQuote('a-only', 'Quote-only excerpt');
    act(() => h.getLatest().handle.addReplyQuote?.(quote));
    expect(h.getLatest().mobileComposer?.value).toBe('');
    expect(h.getLatest().hasAttachments).toBe(false);
    expect(h.getLatest().handle.hasAttachments()).toBe(false);
    act(() => h.getLatest().handle.submit());
    expect(h.onSubmit).toHaveBeenCalledTimes(1);
    expect(h.onSubmit.mock.calls[0]![0]).toBe(
      expandPromptWithReplyQuotes([quote], ''),
    );
    act(() => h.getLatest().handle.submit());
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
    const quote = replyQuote('a-restore', 'Restored quoted reply');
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
    expect(
      h
        .getLatest()
        .handle.getInputAnnotations?.()
        .map((item) => item.text),
    ).toEqual(['@src/restore.ts']);
    act(() => h.getLatest().handle.submit());
    const [submittedText, , , , metadata] = h.onSubmit.mock.calls[0]!;
    expect(submittedText).toBe(expanded);
    const restoredAnnotation = metadata!.inputAnnotations![0]!;
    expect(
      submittedText.slice(restoredAnnotation.start, restoredAnnotation.end),
    ).toBe('@src/restore.ts');
  });
  it('sends handled slash commands unexpanded and preserves quotes for shell commands', async () => {
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId: 'sess-command-quote',
      commands: [{ name: 'context', description: '' }],
    });
    const quote = replyQuote('a-command', 'Unrelated excerpt');
    act(() => {
      h.getLatest().handle.addReplyQuote?.(quote);
      h.getLatest().handle.setText('/context detail');
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit.mock.calls[0]![0]).toBe('/context detail');
    act(() => h.getLatest().setShellMode(true));
    act(() => {
      h.getLatest().handle.setText('pwd');
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit.mock.calls[1]![0]).toBe('!pwd');
    expect(h.getLatest().replyQuotes).toEqual([quote]);
  });
  it('persists quotes with the draft across remount and dedupes pending protocol text', async () => {
    const sessionId = 'sess-persist-quote';
    const draftKey = getComposerDraftStorageKey(sessionId, undefined)!;
    const quote = replyQuote('a-persist', 'Persisted quote');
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
      clearStorage(draftKey, `${draftKey}:reply-quotes`);
    }
  });
  it('records expanded quote prompts and recalls quote chips from local history', async () => {
    const h = await mountReplyQuoteHarness({
      touch: true,
      sessionId: 'sess-history-quote',
    });
    const promptKey = getPromptHistoryStorageKey();
    const shellKey = getShellHistoryStorageKey();
    const quote = replyQuote('a-history', 'History excerpt');
    const expanded = expandPromptWithReplyQuotes([quote], 'Why?');
    act(() => {
      h.getLatest().handle.addReplyQuote?.(quote);
      h.getLatest().handle.setText('Why?');
      h.getLatest().handle.submit();
    });
    const recorded = localStorage.getItem(promptKey) ?? '';
    expect(recorded).toContain('qwen-quote://');
    expect(recorded).toContain(JSON.stringify(expanded).slice(1, -1));
    localStorage.clear();
    const historyQuote = replyQuote('a-touch-history', 'Touch history excerpt');
    localStorage.setItem(promptKey, JSON.stringify([expanded]));
    localStorage.setItem(shellKey, JSON.stringify(['echo hi']));
    try {
      const recalled = await mountReplyQuoteHarness({
        touch: true,
        sessionId: 'sess-touch-history',
      });
      act(() => recalled.getLatest().pressEditingKey('up'));
      expect(recalled.getLatest().mobileComposer?.value).toBe('Why?');
      expect(recalled.getLatest().handle.getReplyQuotes?.()).toEqual([quote]);
      unmountComposerMount();
      const shell = await mountReplyQuoteHarness({
        touch: true,
        sessionId: 'sess-touch-shell-history',
      });
      act(() => shell.getLatest().handle.addReplyQuote?.(historyQuote));
      act(() => shell.getLatest().setShellMode(true));
      act(() => shell.getLatest().pressEditingKey('up'));
      expect(shell.getLatest().mobileComposer?.value).toBe('echo hi');
      expect(shell.getLatest().handle.getReplyQuotes?.()).toEqual([
        historyQuote,
      ]);
      unmountComposerMount();
    } finally {
      clearStorage(promptKey, shellKey);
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
    const quote = replyQuote('a-async-shell', 'Async shell quote');
    act(() => h.getLatest().handle.addReplyQuote?.(quote));
    act(() => h.getLatest().setShellMode(true));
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
describe('reply quote editor interoperability', () => {
  afterEach(() => {
    cleanupReact();
    unmountComposerMount();
    restoreComposerPointerDevice();
  });
  it('keeps a visible focus ring on quote chips for dark themes', async () => {
    const { readFileSync } = await import('node:fs');
    const css = [
      './ComposerReplyQuotes.module.css',
      '../messages/UserMessage.module.css',
    ]
      .map((path) => readFileSync(new URL(path, import.meta.url), 'utf8'))
      .join('\n');
    expect(css).toMatch(
      /\.replyQuoteChipMain:focus-visible\s*\{[^}]*outline: 2px solid/,
    );
    expect(css).toMatch(
      /\.replyQuoteChip:focus-visible\s*\{[^}]*outline: 2px solid/,
    );
    expect(css).not.toMatch(/--chat-editor-border\b(?!-color)/);
  });
  const openPromptLink = (
    h: Awaited<ReturnType<typeof mountReplyQuoteHarness>>,
    text: string,
    dismiss: () => void,
  ) => {
    mountReact(
      <I18nProvider language="en">
        <PromptLinkContext.Provider
          value={{ link: { sessionId: 's', text, removed: 1 }, dismiss }}
        >
          <PromptLinkDialog
            editor={{ current: h.getLatest().handle }}
            sessionId="s"
            cwd="/one"
            workspaceId="ws-1"
            version={1}
            getCurrentSourceVersion={() => 1}
            ready
          />
        </PromptLinkContext.Provider>
      </I18nProvider>,
    );
    return Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Use as draft',
    )!;
  };
  it('lets Prompt Link apply to quote drafts and keeps link quote blocks', async () => {
    const h = await mountReplyQuoteHarness({
      touch: false,
      sessionId: 'sess-prompt-link-quote',
    });
    act(() =>
      h
        .getLatest()
        .handle.addReplyQuote?.(replyQuote('a-link', 'Prompt link quote')),
    );
    const dismiss = vi.fn();
    const apply = openPromptLink(h, 'hello', dismiss);
    await act(async () => apply.click());
    expect(h.getLatest().handle.getText()).toBe('hello');
    expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([]);
    expect(dismiss).toHaveBeenCalled();
    cleanupReact();
    act(() =>
      h
        .getLatest()
        .handle.addReplyQuote?.(replyQuote('a-old-quote', 'Old quote')),
    );
    const linkQuote = replyQuote('a-link-quote', 'Linked excerpt');
    const linkDismiss = vi.fn();
    const linkApply = openPromptLink(
      h,
      expandPromptWithReplyQuotes([linkQuote], 'Question'),
      linkDismiss,
    );
    await act(async () => linkApply.click());
    expect(h.getLatest().handle.getText()).toBe('Question');
    expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([linkQuote]);
    expect(linkDismiss).toHaveBeenCalled();
  });
});
