// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonUserMessage } from '../../adapters/messageTypes';
import { WebShellCustomizationProvider } from '../../customization';
import { I18nProvider } from '../../i18n';
import type { WebShellLanguage } from '../../i18n-language';
import {
  TranscriptDocumentExpandedProvider,
  TranscriptRenderModeProvider,
} from '../../transcriptRenderMode';
import { MessageItem } from '../MessageItem';
import { UserMessage } from './UserMessage';
import type { AutofixPrCommandAction } from './autofix-pr-command';
import { autofixPrCommandMessages } from './autofix-pr-command-i18n';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function render(node: ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(node);
  });
  mounted.push({ root, container });
  return container;
}

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function commandCard(container: HTMLElement): Element | null {
  return container.querySelector('[data-web-shell-autofix-pr-command]');
}

describe('AutofixPrCommandMessage through UserMessage', () => {
  it('shows one localized action + PR line and toggles the raw command', () => {
    const container = render(
      <I18nProvider language="en">
        <UserMessage content="/autofix-pr 42 --in-place --watch" />
      </I18nProvider>,
    );
    const card = commandCard(container);
    expect(card).not.toBeNull();
    expect(card?.getAttribute('data-autofix-pr-action')).toBe('start');
    expect(card?.getAttribute('data-autofix-pr-pr')).toBe('42');
    const toggle = card?.querySelector<HTMLButtonElement>('button');
    expect(toggle?.textContent).toBe('Watch and fix PR #42');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(
      card?.querySelector('[data-web-shell-autofix-pr-command-raw]'),
    ).toBeNull();
    expect(container.textContent).not.toContain('--in-place');

    act(() => toggle?.click());
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    const raw = card?.querySelector('[data-web-shell-autofix-pr-command-raw]');
    expect(raw?.textContent).toBe('/autofix-pr 42 --in-place --watch');
    expect(
      raw?.querySelector('[data-web-shell-user-slash-command]')?.textContent,
    ).toBe('/autofix-pr');

    act(() => toggle?.click());
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(
      card?.querySelector('[data-web-shell-autofix-pr-command-raw]'),
    ).toBeNull();
  });

  it.each([
    [
      '/autofix-pr https://github.com/acme/widgets/pull/42',
      'start',
      '42',
      'Watch and fix',
    ],
    ['/autofix-pr resume 42', 'resume', '42', 'Resume watch'],
    ['/autofix-pr stop 42', 'stop', '42', 'Stop watch'],
    ['/autofix-pr status', 'status', undefined, 'Check watch status'],
  ] as const)('summarizes %s', (content, action, pr, label) => {
    const container = render(
      <I18nProvider language="en">
        <UserMessage content={content} />
      </I18nProvider>,
    );
    const card = commandCard(container);
    expect(card).not.toBeNull();
    expect(card?.getAttribute('data-autofix-pr-action')).toBe(action);
    expect(card?.getAttribute('data-autofix-pr-pr')).toBe(pr ?? null);
    expect(card?.textContent).toContain(
      pr === undefined ? label : `${label} PR #${pr}`,
    );
  });

  it('localizes the action across all five locales', () => {
    const languages: readonly WebShellLanguage[] = [
      'en',
      'zh-CN',
      'zh-TW',
      'ru',
      'ar',
    ];
    for (const language of languages) {
      const container = render(
        <I18nProvider language={language}>
          <UserMessage content="/autofix-pr stop 42" />
        </I18nProvider>,
      );
      const label = autofixPrCommandMessages[language].actions.stop;
      expect(commandCard(container)?.textContent).toContain(`${label} PR #42`);
    }
  });

  it.each([true, false])(
    'uses document expansion=%s without controls',
    (documentExpanded) => {
      const container = render(
        <TranscriptRenderModeProvider value="document">
          <TranscriptDocumentExpandedProvider value={documentExpanded}>
            <I18nProvider language="en">
              <UserMessage content="/autofix-pr 42 --once" />
            </I18nProvider>
          </TranscriptDocumentExpandedProvider>
        </TranscriptRenderModeProvider>,
      );
      expect(commandCard(container)?.textContent).toContain(
        'Watch and fix PR #42',
      );
      expect(
        container.querySelector('[data-web-shell-autofix-pr-command-raw]') !==
          null,
      ).toBe(documentExpanded);
      expect(container.querySelector('button')).toBeNull();
    },
  );

  it('does not summarize automatic rounds for model or scheduled prompts', () => {
    for (const source of ['cron', 'loop'] as const) {
      const container = render(
        <I18nProvider language="en">
          <UserMessage content="/autofix-pr 42" source={source} />
        </I18nProvider>,
      );
      expect(commandCard(container)).toBeNull();
    }
    const tick = render(
      <I18nProvider language="en">
        <UserMessage content="Run /autofix-pr tick acme/widgets#42 --task feedc0ffee12" />
      </I18nProvider>,
    );
    expect(commandCard(tick)).toBeNull();
    const scheduled = render(
      <I18nProvider language="en">
        <UserMessage
          content={[
            'Scheduled task: Watch PR',
            'Task ID: task-1',
            'Schedule: */2 * * * *',
            'Triggered at: 2026-12-17T00:00:00.000Z',
            'Trigger: scheduled',
            'Session: new chat for this run',
            '',
            'This is a scheduled task run. Execute the instructions below now. Do not create or modify a schedule unless the instructions explicitly ask you to.',
            '',
            '/autofix-pr 42',
          ].join('\n')}
        />
      </I18nProvider>,
    );
    expect(commandCard(scheduled)).toBeNull();
    expect(
      scheduled.querySelector('[data-web-shell-scheduled-task-run-message]'),
    ).not.toBeNull();
  });

  it('does not swallow ordinary text or non-exact commands', () => {
    const contents = [
      'Please run /autofix-pr 42',
      '/autofix-pr 42 keep the API stable',
      '/autofix-pr 42 --every 7',
      '/autofix-pr 42\n/autofix-pr stop 42',
    ];
    for (const content of contents) {
      const container = render(
        <I18nProvider language="en">
          <UserMessage content={content} />
        </I18nProvider>,
      );
      expect(commandCard(container)).toBeNull();
      expect(container.textContent).toContain(content);
    }
  });

  it('leaves host-provided renderers and agent-authored messages alone', () => {
    const custom = render(
      <I18nProvider language="en">
        <WebShellCustomizationProvider
          value={{
            renderUserMessageContent: () => <span>[redacted]</span>,
          }}
        >
          <UserMessage content="/autofix-pr 42" />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );
    expect(commandCard(custom)).toBeNull();
    expect(custom.textContent).toBe('[redacted]');

    const agent = render(
      <I18nProvider language="en">
        <UserMessage
          content="/autofix-pr 42"
          author={{ name: 'Reviewer', color: '#ff0000' }}
        />
      </I18nProvider>,
    );
    expect(commandCard(agent)).toBeNull();
    expect(agent.textContent).toContain('/autofix-pr 42');
  });

  it('keeps the raw command when editing', () => {
    const onEditSubmit = vi.fn();
    const content = '/autofix-pr 42 --in-place --watch';
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content={content}
          editing
          onEditSubmit={onEditSubmit}
          onEditCancel={vi.fn()}
        />
      </I18nProvider>,
    );
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea');
    expect(textarea?.value).toBe(content);
    act(() => setTextareaValue(textarea!, `${content} --no-reply`));
    const send = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'Send');
    act(() => send?.click());
    expect(onEditSubmit).toHaveBeenCalledWith(`${content} --no-reply`);
  });

  it('keeps the message copy action copying the raw command', async () => {
    const message: DaemonUserMessage = {
      id: 'msg-1',
      role: 'user',
      content: '/autofix-pr stop 42',
      timestamp: Date.now(),
    };
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const container = render(
      <I18nProvider language="en">
        <MessageItem message={message} />
      </I18nProvider>,
    );
    expect(commandCard(container)).not.toBeNull();
    const copy = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy"]',
    );
    expect(copy).not.toBeNull();
    await act(async () => {
      copy?.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith('/autofix-pr stop 42');
  });

  it('does not measure overflow for summarized commands', () => {
    const height = vi
      .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
      .mockReturnValue(500);
    const observer = vi.fn(() => ({ observe: vi.fn(), disconnect: vi.fn() }));
    vi.stubGlobal('ResizeObserver', observer);
    const container = render(
      <I18nProvider language="en">
        <UserMessage content="/autofix-pr 42 --in-place --watch" />
      </I18nProvider>,
    );
    expect(height).not.toHaveBeenCalled();
    expect(observer).not.toHaveBeenCalled();
    expect(
      [...container.querySelectorAll<HTMLButtonElement>('button')].some(
        (button) => button.textContent?.includes('Show more'),
      ),
    ).toBe(false);
  });
});
