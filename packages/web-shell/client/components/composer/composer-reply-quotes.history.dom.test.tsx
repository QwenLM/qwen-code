// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  createReplyQuote,
  expandPromptWithReplyQuotes,
  MAX_QUOTED_PROMPT_LENGTH,
  MAX_REPLY_QUOTES_PER_MESSAGE,
  type ReplyQuote,
} from '../../utils/reply-quote';
import type {
  WebShellComposerInput,
  WebShellComposerTag,
} from '../../customization';
import { TOUCH_COMPOSER_QUERY } from '../../hooks/useIsTouchComposer';
import { ArrowKeyHistoryContext } from '../../WebShellContexts';
import {
  getPromptHistoryStorageKey,
  getShellHistoryStorageKey,
} from '../../hooks/useInputHistory';
import {
  getComposerDraftStorageKey,
  useComposerCore,
  type EditorHandle,
  type UseComposerCoreReturn,
} from '../../hooks/useComposerCore';
import { ChatEditor } from '../ChatEditor';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const originalMatchMedia = window.matchMedia;
const originalMaxTouchPoints = Object.getOwnPropertyDescriptor(
  Navigator.prototype,
  'maxTouchPoints',
);

function setTouchMode(enabled: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: enabled && query === TOUCH_COMPOSER_QUERY,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia;
  Object.defineProperty(navigator, 'maxTouchPoints', {
    value: enabled ? 5 : 0,
    configurable: true,
  });
}

describe('useComposerCore & ChatEditor reply quotes', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
    window.matchMedia = originalMatchMedia;
    if (originalMaxTouchPoints) {
      Object.defineProperty(
        Navigator.prototype,
        'maxTouchPoints',
        originalMaxTouchPoints,
      );
    }
    vi.restoreAllMocks();
  });

  function mountCore(
    options: {
      sessionId?: string;
      touch?: boolean;
      disabled?: boolean;
      composerInputText?: string;
      composerInput?: WebShellComposerInput;
      composerInputVersion?: number;
      arrowKeyHistoryEnabled?: boolean;
      onSubmit?: ReturnType<typeof vi.fn>;
      onNotice?: ReturnType<typeof vi.fn>;
    } = {},
  ) {
    setTouchMode(Boolean(options.touch));
    const onSubmit = options.onSubmit ?? vi.fn(() => true);
    const onNotice = options.onNotice ?? vi.fn();
    let latest!: UseComposerCoreReturn;
    let currentSessionId = options.sessionId ?? 'sess-a';
    let currentComposerInput =
      options.composerInput ??
      (options.composerInputText !== undefined
        ? { text: options.composerInputText }
        : undefined);
    let currentComposerInputVersion = options.composerInputVersion ?? 1;
    let currentArrowKeyHistoryEnabled = options.arrowKeyHistoryEnabled;

    function Inner() {
      latest = useComposerCore({
        sessionId: currentSessionId,
        commands: [],
        onSubmit,
        disabled: options.disabled,
        composerInput: currentComposerInput,
        composerInputVersion: currentComposerInputVersion,
        onImageIngestionNotice: onNotice,
      });
      return options.touch ? (
        <textarea
          ref={latest.mobileComposer?.textareaRef}
          value={latest.mobileComposer?.value ?? ''}
          onChange={latest.mobileComposer?.onChange}
        />
      ) : (
        <div ref={latest.containerRef} />
      );
    }

    function Harness() {
      return (
        <ArrowKeyHistoryContext.Provider
          value={{ enabled: currentArrowKeyHistoryEnabled ?? true }}
        >
          <Inner />
        </ArrowKeyHistoryContext.Provider>
      );
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const render = (sessionId?: string) => {
      if (sessionId !== undefined) currentSessionId = sessionId;
      act(() => {
        root!.render(
          <I18nProvider language="en">
            <Harness />
          </I18nProvider>,
        );
      });
    };
    render();
    return {
      getLatest: () => latest,
      render,
      setComposerInput: (input: WebShellComposerInput | undefined) => {
        currentComposerInput = input;
        currentComposerInputVersion += 1;
        render();
      },
      setArrowKeyHistoryEnabled: (enabled: boolean) => {
        currentArrowKeyHistoryEnabled = enabled;
        render();
      },
      onSubmit,
      onNotice,
      container,
      unmount: () => {
        act(() => root!.unmount());
        root = null;
      },
    };
  }

  it('keeps the saved draft quotes while browsing prompt history and persists them after an edit', () => {
    const promptKey = getPromptHistoryStorageKey();
    const sessionId = 'sess-browse-draft-quotes';
    const draftKey = getComposerDraftStorageKey(sessionId, undefined)!;
    const draftQuote = createReplyQuote({
      messageId: 'assistant-draft-kept',
      text: 'Draft kept quote',
    })!;
    const historyQuote = createReplyQuote({
      messageId: 'assistant-history-recalled',
      text: 'History recalled quote',
    })!;
    localStorage.removeItem(promptKey);
    localStorage.setItem(
      promptKey,
      JSON.stringify([
        expandPromptWithReplyQuotes([historyQuote], 'History body'),
      ]),
    );
    const h = mountCore({ touch: true, sessionId });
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

  it('keeps saved draft quotes when recalling a prompt-history entry without quotes', () => {
    const promptKey = getPromptHistoryStorageKey();
    const sessionId = 'sess-browse-no-quote';
    const draftKey = getComposerDraftStorageKey(sessionId, undefined)!;
    const draftQuote = createReplyQuote({
      messageId: 'assistant-draft-no-quote',
      text: 'Draft quote stays stored',
    })!;
    localStorage.removeItem(promptKey);
    localStorage.setItem(promptKey, JSON.stringify(['Plain prompt']));
    const h = mountCore({ touch: true, sessionId });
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

  it('expands quotes for prompts that start with an absolute path', () => {
    const h = mountCore({ touch: true, sessionId: 'sess-absolute-path' });
    const quote = createReplyQuote({
      messageId: 'assistant-abs-path',
      text: 'Path prompt excerpt',
    })!;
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

  it('preserves draft quotes after a slash command is accepted', () => {
    const sessionId = 'sess-slash-preserve-quote';
    const quote = createReplyQuote({
      messageId: 'assistant-slash-keep',
      text: 'Slash command keeps quote',
    })!;
    const h = mountCore({ touch: true, sessionId });
    act(() => {
      h.getLatest().handle.addReplyQuote?.(quote);
      h.getLatest().handle.setText('/help');
      h.getLatest().handle.submit();
    });
    expect(h.onSubmit).toHaveBeenCalledTimes(1);
    expect(h.onSubmit.mock.calls[0]![0]).toBe('/help');
    expect(h.getLatest().handle.getReplyQuotes?.()).toEqual([quote]);
  });

  it('restores the parked draft quotes when arrow history is disabled while browsing', () => {
    const promptKey = getPromptHistoryStorageKey();
    const sessionId = 'sess-disable-arrow-browse';
    const draftQuote = createReplyQuote({
      messageId: 'assistant-parked-draft',
      text: 'Parked draft quote',
    })!;
    const historyQuote = createReplyQuote({
      messageId: 'assistant-browsed-history',
      text: 'Browsed history quote',
    })!;
    localStorage.removeItem(promptKey);
    localStorage.setItem(
      promptKey,
      JSON.stringify([
        expandPromptWithReplyQuotes([historyQuote], 'History body'),
      ]),
    );
    const h = mountCore({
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

  it('preserves original session quotes when an async shell submit is accepted after switching sessions', () => {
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
    const quote = createReplyQuote({
      messageId: 'assistant-cross-shell',
      text: 'Cross-session shell quote',
    })!;
    const h = mountCore({ touch: true, sessionId, onSubmit });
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

  it('saves a quote-only draft to prompt history before editing a shell command', () => {
    const promptKey = getPromptHistoryStorageKey();
    const sessionId = 'sess-quote-only-history';
    const quote = createReplyQuote({
      messageId: 'assistant-quote-only-history',
      text: 'Quote-only draft excerpt',
    })!;
    localStorage.removeItem(promptKey);
    const h = mountCore({ touch: true, sessionId });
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

  it('restores inline draft tag decorations from captured tags', () => {
    const h = mountCore({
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

  it('clears old draft quotes when composerInput clears attachments before decoding the new input', () => {
    const sessionId = 'sess-clear-attachments-quotes';
    const draftKey = getComposerDraftStorageKey(sessionId, undefined)!;
    const oldQuote = createReplyQuote({
      messageId: 'assistant-old-attach-quote',
      text: 'Old attachment quote',
    })!;
    const newQuote = createReplyQuote({
      messageId: 'assistant-new-attach-quote',
      text: 'New attachment quote',
    })!;
    const h = mountCore({ touch: true, sessionId });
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
});
