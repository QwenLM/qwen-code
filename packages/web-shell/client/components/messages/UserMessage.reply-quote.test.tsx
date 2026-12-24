// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import {
  createReplyQuote,
  expandPromptWithReplyQuotes,
} from '../../utils/reply-quote';
import { titleFromPrompt } from '../../utils/sessionTitleFromPrompt';
import { MessageItem } from '../MessageItem';
import { SystemMessage } from './SystemMessage';
import { UserMessage } from './UserMessage';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('UserMessage reply quote chips', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
    vi.restoreAllMocks();
  });

  function mount(node: React.ReactElement) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(<I18nProvider language="en">{node}</I18nProvider>));
    return container;
  }

  it('renders valid leading quotes as compact clickable chips and preserves shifted inputAnnotations', () => {
    const onLocateReplyQuote = vi.fn();
    const q1 = createReplyQuote({
      messageId: 'assistant-10',
      text: 'Retry backoff uses exponential jitter.\nMax 3 attempts.',
      prefix: 'Policy: ',
      suffix: ' By default.',
      recordId: 'rec-10',
    })!;
    const body = 'Check @src/retry.ts for the cap.';
    const content = expandPromptWithReplyQuotes([q1], body);
    const fileStart = content.indexOf('@src/retry.ts');

    const el = mount(
      <UserMessage
        content={content}
        inputAnnotations={[
          {
            start: fileStart,
            end: fileStart + '@src/retry.ts'.length,
            text: '@src/retry.ts',
            reference: {
              kind: 'file',
              id: 'file:src/retry.ts',
              label: 'retry.ts',
              value: 'src/retry.ts',
            },
          },
        ]}
        onLocateReplyQuote={onLocateReplyQuote}
      />,
    );

    const chips = el.querySelectorAll<HTMLButtonElement>(
      'button[data-user-quote-chip]',
    );
    expect(chips).toHaveLength(1);
    expect(chips[0]!.textContent).toContain(
      'Retry backoff uses exponential jitter. Max 3 attempts.',
    );
    expect(el.textContent).not.toContain('qwen-quote://');
    expect(el.textContent).toContain('retry.ts');
    expect(el.textContent).toContain('for the cap.');

    act(() => chips[0]!.click());
    expect(onLocateReplyQuote).toHaveBeenCalledWith(q1);
  });

  it('renders invalid links and ordinary blockquotes verbatim without misparsing', () => {
    const invalid =
      '> [Quoted reply](javascript:alert(1))\n> injected\n\nFollow up';
    const el = mount(
      <UserMessage content={invalid} onLocateReplyQuote={vi.fn()} />,
    );
    expect(el.querySelector('[data-user-quote-chip]')).toBeNull();
    expect(el.textContent).toContain('javascript:alert(1)');
    expect(el.textContent).toContain('Follow up');
  });

  it('renders static non-interactive chips with full-text title in document export mode', () => {
    const quote = createReplyQuote({
      messageId: 'assistant-doc',
      text: 'Exported quoted paragraph.',
    })!;
    const el = mount(
      <TranscriptRenderModeProvider value="document">
        <UserMessage
          content={expandPromptWithReplyQuotes([quote], 'Review this.')}
          onLocateReplyQuote={vi.fn()}
        />
      </TranscriptRenderModeProvider>,
    );

    expect(el.querySelector('button[data-user-quote-chip]')).toBeNull();
    const span = el.querySelector<HTMLSpanElement>(
      'span[data-user-quote-chip]',
    );
    expect(span).not.toBeNull();
    expect(span!.getAttribute('title')).toBe('Exported quoted paragraph.');
    expect(el.textContent).toContain('Review this.');
  });

  it('edits only the follow-up body and preserves leading quote blocks on resubmit', () => {
    const onEditSubmit = vi.fn();
    const quote = createReplyQuote({
      messageId: 'assistant-edit',
      text: 'Original excerpt',
    })!;
    const content = expandPromptWithReplyQuotes([quote], 'Old question');

    const el = mount(
      <UserMessage
        content={content}
        editing
        onEditSubmit={onEditSubmit}
        onEditCancel={vi.fn()}
      />,
    );

    const textarea = el.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(textarea.value).toBe('Old question');

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      setter?.call(textarea, 'Updated question');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const submitBtn = Array.from(el.querySelectorAll('button')).find(
      (btn) =>
        btn.textContent === 'Send' || btn.className.includes('editSubmit'),
    )!;
    act(() => submitBtn.click());

    expect(onEditSubmit).toHaveBeenCalledWith(
      expandPromptWithReplyQuotes([quote], 'Updated question'),
    );
  });

  it('blocks in-place edit resubmit when quotes push the expanded text over the limit', () => {
    const quote = createReplyQuote({
      messageId: 'assistant-edit-long',
      text: 'Quoted excerpt',
    })!;
    const onEditSubmit = vi.fn();

    const el = mount(
      <UserMessage
        content={expandPromptWithReplyQuotes([quote], 'Old question')}
        editing
        onEditSubmit={onEditSubmit}
        onEditCancel={vi.fn()}
      />,
    );

    const textarea = el.querySelector<HTMLTextAreaElement>('textarea')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      setter?.call(textarea, 'x'.repeat(60_000));
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const submitBtn = Array.from(el.querySelectorAll('button')).find(
      (btn) =>
        btn.textContent === 'Send' || btn.className.includes('editSubmit'),
    )!;
    act(() => submitBtn.click());

    expect(onEditSubmit).not.toHaveBeenCalled();
    expect(
      el.querySelector('[data-user-message-edit-error]')?.textContent,
    ).toContain('too long');
    expect(textarea.value).toHaveLength(60_000);
  });

  it('makes quote chips interactive on injected mid-turn user messages', () => {
    const onLocateReplyQuote = vi.fn();
    const quote = createReplyQuote({
      messageId: 'assistant-mid-turn',
      text: 'Injected quoted excerpt',
    })!;

    const el = mount(
      <SystemMessage
        content={expandPromptWithReplyQuotes([quote], 'Mid-turn follow up')}
        variant="info"
        source="mid_turn_message_injected"
        onLocateReplyQuote={onLocateReplyQuote}
      />,
    );
    const chip = el.querySelector<HTMLButtonElement>(
      'button[data-user-quote-chip]',
    );
    expect(chip).not.toBeNull();
    act(() => chip!.click());
    expect(onLocateReplyQuote).toHaveBeenCalledWith(quote);
  });

  it('strips quote metadata header in MessageItem plain copy and session auto-title', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const quote = createReplyQuote({
      messageId: 'assistant-copy',
      text: 'Quoted line',
    })!;
    const content = expandPromptWithReplyQuotes([quote], 'Follow up title');
    expect(titleFromPrompt(content)).toBe('Follow up title');

    const el = mount(
      <MessageItem
        message={{
          id: 'u-1',
          role: 'user',
          content,
          timestamp: Date.now(),
        }}
      />,
    );

    const copyBtn = el.querySelector<HTMLButtonElement>('button[title="Copy"]');
    expect(copyBtn).not.toBeNull();
    await act(async () => {
      copyBtn!.click();
    });
    expect(writeText).toHaveBeenCalledWith('> Quoted line\n\nFollow up title');
  });
});
