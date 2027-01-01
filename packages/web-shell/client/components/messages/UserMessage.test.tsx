// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  startTransition,
  StrictMode,
  Suspense,
  type ReactNode,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  createDaemonTranscriptState,
  reduceDaemonTranscriptEvents,
} from '@qwen-code/sdk/daemon';
import { transcriptBlocksToDaemonMessages } from '../../adapters/transcriptToMessages';
import * as composerTag from '../../utils/composerTag';
import * as automaticTrigger from '../../utils/automatic-trigger';
import { WebShellCustomizationProvider } from '../../customization';
import { I18nProvider } from '../../i18n';
import {
  TranscriptDocumentExpandedProvider,
  TranscriptRenderModeProvider,
} from '../../transcriptRenderMode';
import { MessageItem } from '../MessageItem';
import { UserMessage } from './UserMessage';
import { QuoteToComposerContext } from './quoteToComposerContext';
import { WebShellPortalRootContext } from '../../portalRoot';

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

// React tracks a controlled field's value internally, so writing `.value`
// directly is ignored; go through the prototype setter and fire `input`.
function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function referenceAnnotation(
  content: string,
  text: string,
  reference: {
    id: string;
    kind?: string;
    label?: string;
    value?: string;
    serialized?: string;
    removable?: boolean;
  },
) {
  const start = content.indexOf(text);
  if (start < 0) {
    throw new Error(`Missing annotation text: ${text}`);
  }
  return {
    type: 'reference' as const,
    start,
    end: start + text.length,
    text,
    reference,
  };
}

function findByTitle(container: HTMLElement, title: string): Element | null {
  return (
    Array.from(container.querySelectorAll('[title]')).find(
      (element) => element.getAttribute('title') === title,
    ) ?? null
  );
}

function SuspendingContent({
  promise,
  onSuspend,
}: {
  promise?: Promise<void>;
  onSuspend?: () => void;
}) {
  if (promise) {
    onSuspend?.();
    throw promise;
  }
  return null;
}

const scheduledTaskRunContent = [
  'Scheduled task: Review PRs',
  'Task ID: task-1',
  'Schedule: 0 * * * *',
  'Triggered at: 2026-08-26T07:27:00.000Z',
  'Trigger: scheduled',
  'Session: new chat for this run',
  '',
  'This is a scheduled task run. Execute the instructions below now. Do not create or modify a schedule unless the instructions explicitly ask you to.',
  '',
  'review the next PR',
].join('\n');

describe('UserMessage', () => {
  it('renders content with dir="auto" for bidi isolation', () => {
    const container = render(<UserMessage content="مرحبا world" />);
    expect(container.textContent).toContain('مرحبا world');
    expect(container.querySelector('[dir="auto"]')?.textContent).toContain(
      'مرحبا world',
    );
  });

  it('names the session a message came from', () => {
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="look at this"
          sentFrom={{
            type: 'source',
            sessionId: 'caller',
            workspaceCwd: '/work/projA',
            title: 'Caller',
          }}
        />
      </I18nProvider>,
    );
    expect(
      container.querySelector('[data-web-shell-user-sent-from]')?.textContent,
    ).toBe('From projA · Caller');
    expect(container.textContent).toContain('look at this');
    expect(container.querySelector('[data-web-shell-user-sent-to]')).toBeNull();
  });

  it('names the session a /send message went to', () => {
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="look at this"
          sentTo={{ sessionId: 'kid', workspaceCwd: '/work/projB' }}
        />
      </I18nProvider>,
    );
    expect(
      container.querySelector('[data-web-shell-user-sent-to]')?.textContent,
    ).toBe('To projB · kid');
    expect(
      container.querySelector('[data-web-shell-user-sent-from]'),
    ).toBeNull();
  });

  it('renders content', () => {
    const container = render(<UserMessage content="hello world" />);
    expect(container.textContent).toContain('hello world');
  });

  it.each(['\n', '\r\n', '\r'])(
    'preserves slash highlighting and the submitted text with %j line breaks',
    (lineBreak) => {
      const content = `/a2ui 你能做什么${lineBreak}/review changes`;
      const container = render(<UserMessage content={content} />);
      const commands = container.querySelectorAll(
        '[data-web-shell-user-slash-command]',
      );

      expect(Array.from(commands, (command) => command.textContent)).toEqual([
        '/a2ui',
        '/review',
      ]);
      expect(container.textContent).toBe(content);
    },
  );

  it('keeps inline slashes and indented text plain', () => {
    const content = 'Explain /a2ui here\n /review is an example';
    const container = render(<UserMessage content={content} />);

    expect(
      container.querySelector('[data-web-shell-user-slash-command]'),
    ).toBeNull();
    expect(container.textContent).toBe(content);
  });

  it.each([
    ['/review https://example.com/docs', '/review', 'https://example.com/docs'],
    [
      '/redirect:HTTP://EXAMPLE.COM',
      '/redirect:HTTP://EXAMPLE.COM',
      'HTTP://EXAMPLE.COM',
    ],
    [
      '/go?u=Https://Example.com/x',
      '/go?u=Https://Example.com/x',
      'Https://Example.com/x',
    ],
  ])(
    'keeps URLs clickable beside or inside a highlighted slash command: %s',
    (content, token, href) => {
      const container = render(<UserMessage content={content} />);

      expect(
        container.querySelector('[data-web-shell-user-slash-command]')
          ?.textContent,
      ).toBe(token);
      expect(container.querySelector('a')?.getAttribute('href')).toBe(href);
      expect(container.textContent).toBe(content);
    },
  );

  it.each(['/review @README.md/a2ui\n/help', '/review @README.md\n/help'])(
    'preserves actual line boundaries around references: %s',
    (content) => {
      const container = render(
        <UserMessage
          content={content}
          inputAnnotations={[
            referenceAnnotation(content, '@README.md', {
              id: 'file:README.md',
              kind: 'file',
              value: 'README.md',
              serialized: '@README.md',
            }),
          ]}
        />,
      );

      expect(
        Array.from(
          container.querySelectorAll('[data-web-shell-user-slash-command]'),
          (command) => command.textContent,
        ),
      ).toEqual(['/review', '/help']);
      expect(findByTitle(container, '@README.md')).not.toBeNull();
    },
  );

  it('keeps a slash token plain right after a leading reference chip', () => {
    const content = '@README.md/review x\n/help';
    const container = render(
      <UserMessage
        content={content}
        inputAnnotations={[
          referenceAnnotation(content, '@README.md', {
            id: 'file:README.md',
            kind: 'file',
            value: 'README.md',
            serialized: '@README.md',
          }),
        ]}
      />,
    );

    expect(
      Array.from(
        container.querySelectorAll('[data-web-shell-user-slash-command]'),
        (command) => command.textContent,
      ),
    ).toEqual(['/help']);
    expect(findByTitle(container, '@README.md')).not.toBeNull();
  });

  it('highlights slash commands around host-parsed tags', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => [
            { type: 'text', text: '/review ' },
            {
              type: 'tag',
              tag: { id: 'context', value: 'orders' },
            },
            { type: 'text', text: '/inline\n/help' },
          ],
        }}
      >
        <UserMessage content="/review <context />/inline\n/help" />
      </WebShellCustomizationProvider>,
    );

    expect(
      Array.from(
        container.querySelectorAll('[data-web-shell-user-slash-command]'),
        (command) => command.textContent,
      ),
    ).toEqual(['/review', '/help']);
    expect(container.textContent).toBe('/review orders/inline\n/help');
  });

  it('keeps a slash token plain right after a leading host-parsed tag', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => [
            {
              type: 'tag',
              tag: { id: 'context', value: 'orders' },
            },
            { type: 'text', text: '/inline\n/help' },
          ],
        }}
      >
        <UserMessage content="<context />/inline\n/help" />
      </WebShellCustomizationProvider>,
    );

    expect(
      Array.from(
        container.querySelectorAll('[data-web-shell-user-slash-command]'),
        (command) => command.textContent,
      ),
    ).toEqual(['/help']);
    expect(container.textContent).toBe('orders/inline\n/help');
  });

  it.each(['first line\n', 'first line\r\n', 'first line\r', ''])(
    'preserves line starts across adjacent host-parsed text parts: %j',
    (prefix) => {
      const content = `${prefix}/review changes`;
      const container = render(
        <WebShellCustomizationProvider
          value={{
            parseUserMessageContent: () => [
              { type: 'text', text: prefix },
              { type: 'text', text: '/review changes' },
            ],
          }}
        >
          <UserMessage content={content} />
        </WebShellCustomizationProvider>,
      );

      expect(
        container.querySelector('[data-web-shell-user-slash-command]')
          ?.textContent,
      ).toBe('/review');
      expect(container.textContent).toBe(content);
    },
  );

  it('highlights a slash token split across host-parsed text parts', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => [
            { type: 'text', text: '/rev' },
            { type: 'text', text: 'iew changes' },
          ],
        }}
      >
        <UserMessage content="/review changes" />
      </WebShellCustomizationProvider>,
    );

    expect(
      container.querySelector('[data-web-shell-user-slash-command]')
        ?.textContent,
    ).toBe('/review');
    expect(container.textContent).toBe('/review changes');
  });

  it('keeps the slash highlight and links when a replayed transcript renders through MessageItem', () => {
    const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      { type: 'user.text.delta', text: '/review see https://example.com/docs' },
    ]);
    const message = transcriptBlocksToDaemonMessages(state.blocks)[0];
    expect(message?.role).toBe('user');
    if (message?.role !== 'user') throw new Error('Expected a user message');
    const container = render(<MessageItem message={message} />);

    expect(
      container.querySelector('[data-web-shell-user-slash-command]')
        ?.textContent,
    ).toBe('/review');
    expect(
      container.querySelector('a[href="https://example.com/docs"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain(
      '/review see https://example.com/docs',
    );
  });

  it('edits the message in place and submits the edited text', () => {
    const onEditSubmit = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="hello world"
          editing
          onEditSubmit={onEditSubmit}
          onEditCancel={vi.fn()}
        />
      </I18nProvider>,
    );
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea');

    expect(textarea).not.toBeNull();
    expect(textarea?.value).toBe('hello world');
    const send = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Send',
    );

    act(() => {
      setTextareaValue(textarea!, 'edited text');
    });
    act(() => {
      send?.click();
    });

    expect(onEditSubmit).toHaveBeenCalledWith('edited text');
  });

  it('cancels the in-place editor on Escape', () => {
    const onEditCancel = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="hello world"
          editing
          onEditSubmit={vi.fn()}
          onEditCancel={onEditCancel}
        />
      </I18nProvider>,
    );
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea');

    act(() => {
      textarea?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });

    expect(onEditCancel).toHaveBeenCalledTimes(1);
  });

  it('shows progress and ignores input while the edit is being sent', () => {
    const onEditSubmit = vi.fn();
    const onEditCancel = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="hello world"
          editing
          submittingEdit
          onEditSubmit={onEditSubmit}
          onEditCancel={onEditCancel}
        />
      </I18nProvider>,
    );
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea');
    const buttons = [...container.querySelectorAll('button')];
    const send = buttons.find((button) => button.textContent === 'Sending…');

    expect(send).not.toBeUndefined();
    expect(buttons.every((button) => button.disabled)).toBe(true);
    expect(textarea?.readOnly).toBe(true);

    act(() => {
      textarea?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      send?.click();
    });

    expect(onEditSubmit).not.toHaveBeenCalled();
    expect(onEditCancel).not.toHaveBeenCalled();
  });

  it('submits on Enter and keeps Shift+Enter for a newline', () => {
    const onEditSubmit = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="hello world"
          editing
          onEditSubmit={onEditSubmit}
          onEditCancel={vi.fn()}
        />
      </I18nProvider>,
    );
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea');

    act(() => {
      textarea?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          shiftKey: true,
          bubbles: true,
        }),
      );
    });
    expect(onEditSubmit).not.toHaveBeenCalled();

    act(() => {
      textarea?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(onEditSubmit).toHaveBeenCalledWith('hello world');
  });

  it('disables Send while the draft is empty', () => {
    const onEditSubmit = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="hello world"
          editing
          onEditSubmit={onEditSubmit}
          onEditCancel={vi.fn()}
        />
      </I18nProvider>,
    );
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea');
    const send = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Send',
    );

    act(() => {
      setTextareaValue(textarea!, '   ');
    });
    expect(send?.disabled).toBe(true);

    act(() => {
      send?.click();
    });
    expect(onEditSubmit).not.toHaveBeenCalled();
  });

  it.each(['Enter', 'Escape'])(
    'ignores IME-owned %s after compositionend',
    (key) => {
      const onEditSubmit = vi.fn();
      const onEditCancel = vi.fn();
      const container = render(
        <I18nProvider language="en">
          <UserMessage
            content="中文草稿"
            editing
            onEditSubmit={onEditSubmit}
            onEditCancel={onEditCancel}
          />
        </I18nProvider>,
      );
      const event = new KeyboardEvent('keydown', {
        key,
        keyCode: 229,
        isComposing: false,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        container.querySelector('textarea')!.dispatchEvent(event);
      });
      expect(onEditSubmit).not.toHaveBeenCalled();
      expect(onEditCancel).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
    },
  );

  it('can edit and resend an attachment-only message', () => {
    const onEditSubmit = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content=""
          images={[{ data: 'aW1hZ2U=', mimeType: 'image/png' }]}
          editing
          onEditSubmit={onEditSubmit}
        />
      </I18nProvider>,
    );
    expect(container.querySelector('textarea')).not.toBeNull();
    const send = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Send',
    )!;
    expect(send.disabled).toBe(false);
    act(() => {
      send.click();
    });
    expect(onEditSubmit).toHaveBeenCalledWith('');
  });

  it('does not render an in-place editor by default', () => {
    const container = render(
      <I18nProvider language="en">
        <UserMessage content="hello world" />
      </I18nProvider>,
    );
    expect(container.querySelector('textarea')).toBeNull();
  });

  it('does not visually clip an overflowing message in document mode', () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(500);
    const container = render(
      <TranscriptRenderModeProvider value="document">
        <UserMessage content="full exported prompt" />
      </TranscriptRenderModeProvider>,
    );
    const content = container.querySelector('[class*="chatContent"]');

    expect(content?.className).not.toContain('chatContentCollapsed');
    expect(container.querySelector('button')).toBeNull();
    expect(container.textContent).toContain('full exported prompt');
  });

  it.each(['cron', 'loop'] as const)(
    'renders %s input as a compact automatic trigger with expandable rich content',
    (source) => {
      vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(
        500,
      );
      const content =
        '/loop Check the release\n' +
        'Open https://example.test/releases and keep every original constraint.\n' +
        'Final instruction marker.';
      const container = render(
        <I18nProvider language="en">
          <UserMessage content={content} source={source} />
        </I18nProvider>,
      );
      const card = container.querySelector(
        '[data-web-shell-automatic-trigger-message]',
      );
      expect(card?.getAttribute('data-source')).toBe(source);
      expect(card?.textContent).toContain('Automatic trigger');
      expect(
        card?.querySelector('[data-web-shell-automatic-trigger-summary]')
          ?.textContent,
      ).toBe(content.replace(/\s+/g, ' '));
      expect(card?.querySelector('time')).toBeNull();
      expect(
        card?.querySelector('[data-web-shell-automatic-trigger-instructions]'),
      ).toBeNull();
      expect(card?.querySelectorAll('button')).toHaveLength(1);

      const toggle = card?.querySelector<HTMLButtonElement>('button');
      expect(toggle?.textContent).toBe('Show more');
      expect(toggle?.getAttribute('aria-expanded')).toBe('false');
      act(() => toggle?.click());

      const instructions = card?.querySelector(
        '[data-web-shell-automatic-trigger-instructions]',
      );
      expect(instructions?.textContent).toContain(content);
      expect(
        instructions?.querySelector('a[href="https://example.test/releases"]'),
      ).not.toBeNull();
      expect(
        instructions?.querySelector('[data-web-shell-user-slash-command]')
          ?.textContent,
      ).toBe('/loop');
      expect(toggle?.textContent).toBe('Collapse');
      expect(toggle?.getAttribute('aria-expanded')).toBe('true');
      expect(card?.querySelectorAll('button')).toHaveLength(1);
    },
  );

  it.each([undefined, 'goal_runtime', 'custom'])(
    'does not render an automatic trigger for source %s',
    (source) => {
      const container = render(
        <UserMessage content="ordinary full prompt" source={source} />,
      );
      expect(
        container.querySelector('[data-web-shell-automatic-trigger-message]'),
      ).toBeNull();
      expect(container.textContent).toContain('ordinary full prompt');
    },
  );

  it.each([false, true])(
    'lets a host override the complete automatic-input body (document=%s)',
    (documentMode) => {
      const content = 'RAW-SECRET\nwith details';
      const renderUserMessageContent = vi.fn(() => (
        <span>custom full automatic content</span>
      ));
      const container = render(
        <TranscriptRenderModeProvider
          value={documentMode ? 'document' : 'interactive'}
        >
          <I18nProvider language="en">
            <WebShellCustomizationProvider value={{ renderUserMessageContent }}>
              <UserMessage content={content} source="cron" />
            </WebShellCustomizationProvider>
          </I18nProvider>
        </TranscriptRenderModeProvider>,
      );
      expect(container.textContent).toContain('custom full automatic content');
      expect(container.textContent).not.toContain('RAW-SECRET');
      expect(container.querySelector('[title="RAW-SECRET"]')).toBeNull();
      expect(
        container.querySelector('[data-web-shell-automatic-trigger-message]'),
      ).toBeNull();
      expect(renderUserMessageContent).toHaveBeenCalledTimes(1);
      expect(renderUserMessageContent).toHaveBeenCalledWith(
        expect.objectContaining({ content }),
      );
    },
  );

  it.each([false, true])(
    'respects parser redaction for automatic input (document=%s)',
    (documentMode) => {
      const content = 'RAW-SECRET\nwith details';
      const container = render(
        <TranscriptRenderModeProvider
          value={documentMode ? 'document' : 'interactive'}
        >
          <WebShellCustomizationProvider
            value={{
              parseUserMessageContent: () => [
                { type: 'text' as const, text: '[redacted]' },
              ],
            }}
          >
            <UserMessage content={content} source="cron" />
          </WebShellCustomizationProvider>
        </TranscriptRenderModeProvider>,
      );
      expect(container.textContent).toBe('[redacted]');
      expect(container.textContent).not.toContain('RAW-SECRET');
      expect(container.querySelector('[title="RAW-SECRET"]')).toBeNull();
      expect(
        container.querySelector('[data-web-shell-automatic-trigger-message]'),
      ).toBeNull();
    },
  );

  it.each([false, true])(
    'respects custom composer-tag rendering (document=%s)',
    (documentMode) => {
      const content = '@secret-token';
      const container = render(
        <TranscriptRenderModeProvider
          value={documentMode ? 'document' : 'interactive'}
        >
          <WebShellCustomizationProvider
            value={{
              renderComposerTag: () => <span>[redacted]</span>,
            }}
          >
            <UserMessage
              content={content}
              source="cron"
              inputAnnotations={[
                referenceAnnotation(content, '@secret-token', {
                  id: 'secret',
                  kind: 'file',
                  label: '@secret-token',
                  value: 'secret-token',
                }),
              ]}
            />
          </WebShellCustomizationProvider>
        </TranscriptRenderModeProvider>,
      );
      expect(container.textContent).toBe('[redacted]');
      expect(container.textContent).not.toContain('secret-token');
      expect(
        container.querySelector('[data-web-shell-automatic-trigger-summary]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-web-shell-automatic-trigger-message]'),
      ).toBeNull();
    },
  );

  it('keeps attachments and the complete editor text for automatic input', () => {
    const content = '/loop full original instruction';
    const container = render(
      <UserMessage
        content={content}
        source="loop"
        editing
        images={[
          {
            data: 'data:image/png;base64,iVBORw0KGgo=',
            mimeType: 'image/png',
          },
        ]}
        files={[{ name: 'notes.txt', mimeType: 'text/plain', text: 'notes' }]}
      />,
    );
    expect(
      container.querySelector('[data-web-shell-user-images]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-user-files]'),
    ).not.toBeNull();
    expect(container.querySelector('textarea')?.value).toBe(content);
  });

  it('preserves annotation chips and attachment previews beyond disclosure', () => {
    const content = '@README.md Review this\nsecond line';
    const onAttachmentPreview = vi.fn();
    const container = render(
      <UserMessage
        content={content}
        source="cron"
        inputAnnotations={[
          referenceAnnotation(content, '@README.md', {
            id: 'readme',
            kind: 'file',
            label: '@README.md',
            value: 'README.md',
          }),
        ]}
        onAttachmentPreview={onAttachmentPreview}
      />,
    );
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-automatic-trigger-message] button',
    );
    act(() => toggle?.click());
    const chip = findByTitle(container, '@README.md');
    expect(chip).not.toBeNull();
    act(() => (chip as HTMLElement).click());
    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'README.md',
      workspacePath: 'README.md',
    });
  });

  it.each([true, false])(
    'uses document expansion=%s for automatic input without controls',
    (documentExpanded) => {
      const parse = vi.spyOn(composerTag, 'parseUserMessageContentSafely');
      const container = render(
        <TranscriptRenderModeProvider value="document">
          <TranscriptDocumentExpandedProvider value={documentExpanded}>
            <UserMessage
              content={'full exported loop input\nwith a second line'}
              source="loop"
            />
          </TranscriptDocumentExpandedProvider>
        </TranscriptRenderModeProvider>,
      );
      expect(
        container.querySelector('[data-web-shell-automatic-trigger-summary]')
          ?.textContent,
      ).toBe('full exported loop input with a second line');
      expect(
        container.querySelector(
          '[data-web-shell-automatic-trigger-instructions]',
        ) !== null,
      ).toBe(documentExpanded);
      expect(parse).toHaveBeenCalledTimes(documentExpanded ? 1 : 0);
      expect(container.querySelector('button')).toBeNull();
      if (documentExpanded) {
        expect(container.textContent).toContain('full exported loop input');
      }
    },
  );

  it('resets expanded details when automatic source arrives', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(500);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const content = 'ordinary prompt\nwith details';
    const parse = vi.spyOn(composerTag, 'parseUserMessageContentSafely');
    const view = (source?: string) => (
      <I18nProvider language="en">
        <UserMessage content={content} source={source} />
      </I18nProvider>
    );
    act(() => root.render(<StrictMode>{view()}</StrictMode>));
    const genericToggle = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'Show more');
    act(() => genericToggle?.click());
    expect(container.textContent).toContain('Collapse');
    expect(parse).toHaveBeenCalledTimes(2);
    parse.mockClear();

    act(() => root.render(<StrictMode>{view('cron')}</StrictMode>));
    const automaticToggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-automatic-trigger-message] button',
    );
    expect(automaticToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(
      container.querySelector(
        '[data-web-shell-automatic-trigger-instructions]',
      ),
    ).toBeNull();
    expect(parse).not.toHaveBeenCalled();
    act(() => automaticToggle?.click());
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe(content);
    expect(parse).toHaveBeenCalledTimes(2);
  });

  it('keeps expanded details when loop normalizes to cron', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const parse = vi.spyOn(composerTag, 'parseUserMessageContentSafely');
    const content = 'First instruction\nSecond instruction';
    const view = (source: 'cron' | 'loop') => (
      <I18nProvider language="en">
        <UserMessage content={content} source={source} />
      </I18nProvider>
    );
    act(() => root.render(<StrictMode>{view('loop')}</StrictMode>));
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-automatic-trigger-message] button',
    );
    expect(toggle).not.toBeNull();
    act(() => toggle?.click());
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe(content);
    expect(parse).toHaveBeenCalled();
    parse.mockClear();

    act(() => root.render(<StrictMode>{view('cron')}</StrictMode>));
    expect(
      container
        .querySelector('[data-web-shell-automatic-trigger-message]')
        ?.getAttribute('data-source'),
    ).toBe('cron');
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe(content);

    act(() => root.render(<StrictMode>{view('loop')}</StrictMode>));
    expect(
      container
        .querySelector('[data-web-shell-automatic-trigger-message]')
        ?.getAttribute('data-source'),
    ).toBe('loop');
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe(content);
    expect(parse).not.toHaveBeenCalled();
  });

  it('honors a tooltip-only host renderer for cron input', () => {
    const content = '@README.md';
    const renderComposerTagTooltip = vi.fn(() => null);
    const container = render(
      <WebShellCustomizationProvider value={{ renderComposerTagTooltip }}>
        <UserMessage
          content={content}
          source="cron"
          inputAnnotations={[
            referenceAnnotation(content, '@README.md', {
              id: 'file:README.md',
              kind: 'file',
              value: 'README.md',
              serialized: '@README.md',
            }),
          ]}
        />
      </WebShellCustomizationProvider>,
    );

    expect(findByTitle(container, '@README.md')).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-message]'),
    ).toBeNull();
    expect(renderComposerTagTooltip).toHaveBeenCalledWith({
      tag: expect.objectContaining({ id: 'file:README.md' }),
      placement: 'user-message',
      readonly: true,
    });
  });

  it('does not rescan an unchanged automatic instruction during edits', () => {
    const matcher = vi.spyOn(automaticTrigger, 'isDetailFreeAutomaticEcho');
    const content = 'Original automatic prompt\nwith details';
    const container = render(
      <UserMessage editing content={content} source="cron" />,
    );
    const editor = container.querySelector('textarea');
    expect(editor).not.toBeNull();
    act(() => setTextareaValue(editor as HTMLTextAreaElement, 'edited once'));
    const calls = matcher.mock.calls.length;
    act(() => setTextareaValue(editor as HTMLTextAreaElement, 'edited twice'));
    expect(matcher).toHaveBeenCalledTimes(calls);
  });

  it('collapses changed automatic content without re-parsing it', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const parse = vi.spyOn(composerTag, 'parseUserMessageContentSafely');
    const view = (content: string) => (
      <I18nProvider language="en">
        <UserMessage content={content} source="cron" />
      </I18nProvider>
    );
    act(() =>
      root.render(
        <StrictMode>{view('First automatic instruction')}</StrictMode>,
      ),
    );
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-automatic-trigger-message] button',
    );
    expect(toggle).not.toBeNull();
    act(() => toggle?.click());
    expect(parse).toHaveBeenCalledTimes(2);
    parse.mockClear();

    act(() =>
      root.render(
        <StrictMode>{view('Second automatic instruction')}</StrictMode>,
      ),
    );
    const nextToggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-automatic-trigger-message] button',
    );
    expect(nextToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-summary]')
        ?.textContent,
    ).toBe('Second automatic instruction');
    expect(
      container.querySelector(
        '[data-web-shell-automatic-trigger-instructions]',
      ),
    ).toBeNull();
    expect(parse).not.toHaveBeenCalled();
    act(() => nextToggle?.click());
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe('Second automatic instruction');
    expect(parse).toHaveBeenCalledTimes(2);
  });

  it('collapses an image update before parsing it again', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const parse = vi.spyOn(composerTag, 'parseUserMessageContentSafely');
    const view = (images: Array<{ data: string; mimeType: string }>) => (
      <UserMessage
        content="Instructions with image attachments"
        source="cron"
        images={images}
      />
    );
    act(() =>
      root.render(
        view([{ data: 'data:image/png;base64,YQ==', mimeType: 'image/png' }]),
      ),
    );
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-automatic-trigger-message] button',
    );
    expect(toggle).not.toBeNull();
    act(() => toggle?.click());
    expect(parse).toHaveBeenCalledTimes(1);
    parse.mockClear();

    act(() =>
      root.render(
        view([
          { data: 'data:image/png;base64,YQ==', mimeType: 'image/png' },
          { data: 'data:image/png;base64,Yg==', mimeType: 'image/png' },
        ]),
      ),
    );
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(
      container.querySelector(
        '[data-web-shell-automatic-trigger-instructions]',
      ),
    ).toBeNull();
    expect(parse).not.toHaveBeenCalled();
    act(() => toggle?.click());
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe('Instructions with image attachments');
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it('keeps committed expanded details after an abandoned update', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const parse = vi.spyOn(composerTag, 'parseUserMessageContentSafely');
    let attempted = 0;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const view = (content: string, promise?: Promise<void>) => (
      <StrictMode>
        <I18nProvider language="en">
          <Suspense fallback={<p>pending-boundary</p>}>
            <UserMessage content={content} source="cron" />
            <SuspendingContent
              promise={promise}
              onSuspend={() => {
                attempted += 1;
              }}
            />
          </Suspense>
        </I18nProvider>
      </StrictMode>
    );
    act(() => root.render(view('alpha')));
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-automatic-trigger-message] button',
    );
    expect(toggle).not.toBeNull();
    act(() => toggle?.click());
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe('alpha');
    expect(parse).toHaveBeenCalledTimes(2);
    parse.mockClear();

    try {
      await act(async () => {
        startTransition(() => root.render(view('beta', blocked)));
        await Promise.resolve();
      });
      await vi.waitFor(() => {
        expect(attempted).toBeGreaterThan(0);
      });
      act(() => root.render(view('alpha')));
      const instructions = container.querySelector(
        '[data-web-shell-automatic-trigger-instructions]',
      );
      expect(instructions?.textContent).toBe('alpha');
      expect(toggle?.getAttribute('aria-expanded')).toBe('true');
      expect(parse).not.toHaveBeenCalled();
    } finally {
      await act(async () => release());
    }
  });

  it.each(['images', 'files'] as const)(
    'keeps automatic details expanded when one %s attachment is replaced',
    (kind) => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      const view = (attachments: {
        images?: Array<{ data: string; mimeType: string }>;
        files?: Array<{ name: string; mimeType: string; text: string }>;
      }) => (
        <UserMessage
          content="Instructions with attachments"
          source="cron"
          {...attachments}
        />
      );
      const initial =
        kind === 'images'
          ? {
              images: [
                { data: 'data:image/png;base64,YQ==', mimeType: 'image/png' },
              ],
            }
          : {
              files: [{ name: 'one.txt', mimeType: 'text/plain', text: 'one' }],
            };
      const replacement =
        kind === 'images'
          ? {
              images: [
                { data: 'data:image/png;base64,Yg==', mimeType: 'image/png' },
              ],
            }
          : {
              files: [{ name: 'two.txt', mimeType: 'text/plain', text: 'two' }],
            };
      act(() => root.render(view(initial)));
      const toggle = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-automatic-trigger-message] button',
      );
      act(() => toggle?.click());
      expect(toggle?.getAttribute('aria-expanded')).toBe('true');
      act(() => root.render(view(replacement)));
      expect(toggle?.getAttribute('aria-expanded')).toBe('true');
      expect(
        container.querySelector(
          '[data-web-shell-automatic-trigger-instructions]',
        )?.textContent,
      ).toBe('Instructions with attachments');
      if (kind === 'images') {
        expect(container.querySelector('img')?.getAttribute('src')).toBe(
          'data:image/png;base64,Yg==',
        );
      } else {
        expect(container.textContent).toContain('two.txt');
      }
    },
  );

  it('collapses a files attachment update before parsing it again', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const parse = vi.spyOn(composerTag, 'parseUserMessageContentSafely');
    const view = (
      files: { name: string; mimeType: string; text: string }[],
    ) => (
      <UserMessage
        content="Instructions with attachments"
        source="cron"
        files={files}
      />
    );
    const attachments = [
      { name: 'one.txt', mimeType: 'text/plain', text: 'one' },
    ];
    act(() => root.render(view(attachments)));
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-automatic-trigger-message] button',
    );
    expect(toggle).not.toBeNull();
    act(() => toggle?.click());
    expect(parse).toHaveBeenCalledTimes(1);
    parse.mockClear();

    act(() =>
      root.render(
        view([
          ...attachments,
          { name: 'two.txt', mimeType: 'text/plain', text: 'two' },
        ]),
      ),
    );
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(
      container.querySelector(
        '[data-web-shell-automatic-trigger-instructions]',
      ),
    ).toBeNull();
    expect(parse).not.toHaveBeenCalled();
    act(() => toggle?.click());
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe('Instructions with attachments');
    expect(parse).toHaveBeenCalledTimes(1);
  });

  function mockMessageResize() {
    const observer = vi.fn((_callback: ResizeObserverCallback) => ({
      observe: vi.fn(),
      disconnect: vi.fn(),
    }));
    vi.stubGlobal('ResizeObserver', observer);
    const resize = (pixels: number) =>
      act(() =>
        observer.mock.calls[0]![0](
          [{ contentRect: { height: pixels } } as ResizeObserverEntry],
          observer.mock.results[0]!.value as ResizeObserver,
        ),
      );
    return { observer, resize };
  }

  it('does not measure automatic cards or subscribe ResizeObserver', () => {
    const height = vi
      .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
      .mockReturnValue(500);
    const { observer, resize } = mockMessageResize();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const view = (source?: string) => (
      <I18nProvider language="en">
        <UserMessage content="Long message\nwith details" source={source} />
      </I18nProvider>
    );
    act(() => root.render(view('cron')));
    expect(height).not.toHaveBeenCalled();
    expect(observer).not.toHaveBeenCalled();

    act(() => root.render(view(undefined)));
    expect(height).not.toHaveBeenCalled();
    expect(observer).toHaveBeenCalled();
    resize(32);
    expect(height).not.toHaveBeenCalled();
    resize(500);
    expect(height).toHaveBeenCalledTimes(1);
    const toggle = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'Show more');
    expect(toggle).toBeDefined();
  });

  it('keeps a long message collapsed when zoom rounds the capped height down', () => {
    const height = vi
      .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
      .mockReturnValue(714);
    const { resize } = mockMessageResize();
    const container = render(
      <I18nProvider language="en">
        <UserMessage content="A long prompt" />
      </I18nProvider>,
    );
    const content = container.querySelector('[class*="chatContent"]');

    resize(714);
    expect(content?.className).toContain('chatContentCollapsed');
    resize(399.984375);
    expect(content?.className).toContain('chatContentCollapsed');
    expect(container.textContent).toContain('Show more');

    height.mockReturnValue(400);
    resize(399.984375);
    expect(content?.className).not.toContain('chatContentCollapsed');
    expect(container.textContent).not.toContain('Show more');
  });

  it('disconnects the ordinary observer when becoming an automatic card', () => {
    const disconnect = vi.fn();
    const observer = vi.fn(() => ({ observe: vi.fn(), disconnect }));
    vi.stubGlobal('ResizeObserver', observer);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const view = (source?: string) => (
      <UserMessage content="Long message\nwith details" source={source} />
    );
    act(() => root.render(view()));
    expect(observer).toHaveBeenCalledTimes(1);
    expect(disconnect).not.toHaveBeenCalled();

    act(() => root.render(view('cron')));
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(observer).toHaveBeenCalledTimes(1);
  });

  it('restores the baseline ResizeObserver after each test', () => {
    expect(vi.isMockFunction(globalThis.ResizeObserver)).toBe(false);
    expect(new globalThis.ResizeObserver(() => {}).unobserve).toBeTypeOf(
      'function',
    );
  });

  it('resets automatic instructions after editing and lets them reopen', () => {
    const content = '/loop inspect the edited copy\n\nrestore this detail';
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const view = (editing: boolean) => (
      <I18nProvider language="en">
        <UserMessage content={content} source="cron" editing={editing} />
      </I18nProvider>
    );
    const toggle = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-web-shell-automatic-trigger-message] button',
      );
    const instructions = () =>
      container.querySelector(
        '[data-web-shell-automatic-trigger-instructions]',
      );
    act(() => root.render(view(false)));
    expect(toggle()?.textContent).toBe('Show more');
    act(() => toggle()?.click());
    expect(instructions()?.textContent).toBe(content);
    act(() => root.render(view(true)));
    expect(container.querySelector('textarea')?.value).toBe(content);
    act(() => root.render(view(false)));
    expect(instructions()).toBeNull();
    expect(toggle()?.textContent).toBe('Show more');
    act(() => toggle()?.click());
    expect(instructions()?.textContent).toBe(content);
  });

  it('keeps readonly automatic instructions behind a disclosure', () => {
    const content = 'readonly automatic prompt\nsecond line';
    const container = render(
      <TranscriptRenderModeProvider value="readonly">
        <I18nProvider language="en">
          <UserMessage content={content} source="cron" />
        </I18nProvider>
      </TranscriptRenderModeProvider>,
    );
    const card = container.querySelector(
      '[data-web-shell-automatic-trigger-message]',
    );
    const toggle = card?.querySelector<HTMLButtonElement>('button');
    expect(toggle?.textContent).toBe('Show more');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(
      card?.querySelector('[data-web-shell-automatic-trigger-instructions]'),
    ).toBeNull();
    act(() => toggle?.click());
    expect(
      card?.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe(content);
  });

  it('defers default parsing until automatic instructions are opened', () => {
    const parse = vi.spyOn(composerTag, 'parseUserMessageContentSafely');
    const content = '/loop inspect the queue\nsecond line';
    const container = render(<UserMessage content={content} source="cron" />);
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-automatic-trigger-message] button',
    );
    expect(parse).not.toHaveBeenCalled();
    act(() => toggle?.click());
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe(content);
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it('skips document parsing for a detail-free runtime echo', () => {
    const parse = vi.spyOn(composerTag, 'parseUserMessageContentSafely');
    const container = render(
      <TranscriptRenderModeProvider value="document">
        <UserMessage content="Autonomous loop tick" source="loop" />
      </TranscriptRenderModeProvider>,
    );
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-message]'),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-web-shell-automatic-trigger-instructions]',
      ),
    ).toBeNull();
    expect(parse).not.toHaveBeenCalled();
  });

  it.each([
    'Autonomous loop tick',
    'Loop tick — tasks from project loop.md',
    'Loop tick — tasks from home loop.md',
    'Loop tick — loop.md temporarily unavailable',
  ])('keeps instructions following the runtime echo %s', (echo) => {
    const content = `${echo}\nreal trailing instruction`;
    const container = render(
      <TranscriptRenderModeProvider value="document">
        <UserMessage content={content} source="loop" />
      </TranscriptRenderModeProvider>,
    );
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe(content);
  });

  it.each([
    'Autonomous loop tick',
    'Loop tick — tasks from project loop.md',
    'Loop tick — tasks from home loop.md',
    'Loop tick — loop.md temporarily unavailable',
  ])('does not offer a redundant disclosure for runtime echo %s', (content) => {
    const container = render(
      <I18nProvider language="en">
        <UserMessage content={content} source="loop" />
      </I18nProvider>,
    );
    const card = container.querySelector(
      '[data-web-shell-automatic-trigger-message]',
    );
    expect(card?.textContent).toContain(content);
    expect(card?.querySelector('button')).toBeNull();
    expect(
      card?.querySelector('[data-web-shell-automatic-trigger-instructions]'),
    ).toBeNull();
  });

  it.each([
    'Loop tick — real instruction\nsecond line',
    `Loop tick — tasks from ${'x'.repeat(600)} FINAL-MARKER`,
  ])(
    'retains details for a real instruction with a Loop tick prefix',
    (content) => {
      const container = render(
        <I18nProvider language="en">
          <UserMessage content={content} source="cron" />
        </I18nProvider>,
      );
      const toggle = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-automatic-trigger-message] button',
      );
      expect(toggle?.textContent).toBe('Show more');
      act(() => toggle?.click());
      expect(
        container.querySelector(
          '[data-web-shell-automatic-trigger-instructions]',
        )?.textContent,
      ).toBe(content);
    },
  );

  it('keeps a Loop tick-prefixed prompt in exported documents', () => {
    const content = 'Loop tick — tasks from an unrecognized future source';
    const container = render(
      <TranscriptRenderModeProvider value="document">
        <UserMessage content={content} source="cron" />
      </TranscriptRenderModeProvider>,
    );
    const instructions = container.querySelector(
      '[data-web-shell-automatic-trigger-instructions]',
    );
    expect(instructions?.textContent).toBe(content);
    expect(
      container.querySelector(
        '[data-web-shell-automatic-trigger-message] button',
      ),
    ).toBeNull();
  });

  it('keeps details available for short non-echo automatic input', () => {
    const content = '/loop check PR';
    const container = render(
      <I18nProvider language="en">
        <UserMessage content={content} source="loop" />
      </I18nProvider>,
    );
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-automatic-trigger-message] button',
    );
    expect(toggle?.textContent).toBe('Show more');
    act(() => toggle?.click());
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-instructions]')
        ?.textContent,
    ).toBe(content);
  });

  it('does not create an empty automatic bubble', () => {
    const container = render(<UserMessage content={' \n'} source="cron" />);
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-message]'),
    ).toBeNull();
    expect(container.querySelector('[data-web-shell-user-bubble]')).toBeNull();
  });

  it('prioritizes the structured per-run card over an automatic source without host overrides', () => {
    const container = render(
      <I18nProvider language="en">
        <UserMessage content={scheduledTaskRunContent} source="cron" />
      </I18nProvider>,
    );
    expect(
      container.querySelector('[data-web-shell-scheduled-task-run-message]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-message]'),
    ).toBeNull();
  });

  it('renders scheduled-task context as a compact localized card', () => {
    const renderUserMessageContent = vi.fn(() => <span>custom message</span>);
    const content = scheduledTaskRunContent;
    const container = render(
      <I18nProvider language="zh-CN">
        <WebShellCustomizationProvider value={{ renderUserMessageContent }}>
          <UserMessage content={content} source="cron" />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );

    expect(
      container.querySelector('[data-web-shell-scheduled-task-run-message]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-automatic-trigger-message]'),
    ).toBeNull();
    expect(container.textContent).toContain('定时任务运行');
    expect(container.textContent).toContain('Review PRs');
    expect(container.textContent).toContain('任务 ID: task-1');
    expect(container.textContent).toContain('定时触发');
    expect(container.textContent).toContain('每次新会话');
    expect(container.textContent).toContain('review the next PR');
    expect(container.textContent).not.toContain(
      'Do not create or modify a schedule',
    );
    expect(renderUserMessageContent).not.toHaveBeenCalled();
  });

  it('highlights slash commands and linkifies URLs inside a scheduled-task prompt', () => {
    const content =
      'Scheduled task: Check incidents\n' +
      'Task ID: task-2\n' +
      'Schedule: 0 * * * *\n' +
      'Triggered at: 2026-08-26T07:27:00.000Z\n' +
      'Trigger: scheduled\n' +
      'Session: new chat for this run\n\n' +
      'This is a scheduled task run. Execute the instructions below now. Do not create or modify a schedule unless the instructions explicitly ask you to.\n\n' +
      '/review check https://status.example.com/incidents, then reply';
    const container = render(<UserMessage content={content} />);

    const message = container.querySelector(
      '[data-web-shell-scheduled-task-run-message]',
    );
    expect(message).not.toBeNull();
    const link = message?.querySelector(
      'a[href="https://status.example.com/incidents"]',
    );
    expect(link).not.toBeNull();
    expect(
      message?.querySelector('[data-web-shell-user-slash-command]')
        ?.textContent,
    ).toBe('/review');
    expect(container.textContent).toContain(', then reply');
  });

  it('renders a left exclamation resend button for a failed send', () => {
    const onRetrySend = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="hello world"
          sendFailed
          onRetrySend={onRetrySend}
        />
      </I18nProvider>,
    );

    const retry = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Resend"]',
    );
    const bubble = container.querySelector('[data-web-shell-user-bubble]');
    expect(retry).not.toBeNull();
    expect(retry?.type).toBe('button');
    expect(retry?.getAttribute('data-send-failed-status')).toBe('failed');
    expect(bubble).not.toBeNull();
    expect(
      Boolean(
        retry!.compareDocumentPosition(bubble!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);

    act(() => retry?.click());
    expect(onRetrySend).toHaveBeenCalledTimes(1);
  });

  it('uses an uncertain-delivery label when sendFailedStatus is uncertain', () => {
    const onRetrySend = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="hello world"
          sendFailed
          sendFailedStatus="uncertain"
          onRetrySend={onRetrySend}
        />
      </I18nProvider>,
    );

    const retry = container.querySelector<HTMLButtonElement>(
      'button[aria-label="May not have sent — click to resend"]',
    );
    expect(retry).not.toBeNull();
    expect(retry?.getAttribute('data-send-failed-status')).toBe('uncertain');
  });

  it('does not render send failure controls by default', () => {
    const container = render(<UserMessage content="hello world" />);

    expect(container.querySelector('[data-send-failed-status]')).toBeNull();
    expect(container.querySelector('button[aria-label="Resend"]')).toBeNull();
  });

  it('renders file references as chips from input annotations', () => {
    const content = 'list @.qwen/ files';
    const container = render(
      <UserMessage
        content={content}
        inputAnnotations={[
          referenceAnnotation(content, '@.qwen/', {
            id: 'file:@.qwen/',
            kind: 'file',
            value: '.qwen/',
            serialized: '@.qwen/',
          }),
        ]}
      />,
    );
    const chip = container.querySelector('[title="@.qwen/"]');

    expect(chip).not.toBeNull();
    expect(chip?.textContent).toBe('.qwen/');
    expect(container.textContent).toContain('list .qwen/ files');
  });

  it('keeps a file reference LTR and lets a host tag inherit text direction', () => {
    const content = 'راجع @.qwen/ @context';
    const container = render(
      <UserMessage
        content={content}
        inputAnnotations={[
          referenceAnnotation(content, '@.qwen/', {
            id: 'file:@.qwen/',
            kind: 'file',
            value: '.qwen/',
          }),
          referenceAnnotation(content, '@context', {
            id: 'host:context',
            kind: 'host',
            value: 'سياق المشروع',
          }),
        ]}
      />,
    );
    const [file, host] = Array.from(
      container.querySelectorAll('[class*="messageTagValue"]'),
    );
    expect(file?.textContent).toBe('.qwen/');
    expect(file?.getAttribute('dir')).toBe('ltr');
    expect(host?.textContent).toBe('سياق المشروع');
    expect(host?.getAttribute('dir')).toBeNull();
  });

  it('uses configured composer tag icons for annotation chips', () => {
    const content = 'list @.qwen/ files';
    const container = render(
      <WebShellCustomizationProvider
        value={{
          composerTagIcons: { file: '/custom-file.svg' },
        }}
      >
        <UserMessage
          content={content}
          inputAnnotations={[
            referenceAnnotation(content, '@.qwen/', {
              id: 'file:@.qwen/',
              kind: 'file',
              value: '.qwen/',
              serialized: '@.qwen/',
            }),
          ]}
        />
      </WebShellCustomizationProvider>,
    );
    const icon = container.querySelector<HTMLElement>(
      '[title="@.qwen/"] [aria-hidden="true"]',
    );

    expect(icon).not.toBeNull();
    expect(icon?.style.getPropertyValue('--user-message-tag-icon-url')).toBe(
      'url("/custom-file.svg")',
    );
  });

  it('renders extension and MCP references as chips from input annotations', () => {
    const content = '@ext:browser and @mcp:docs';
    const container = render(
      <UserMessage
        content={content}
        inputAnnotations={[
          referenceAnnotation(content, '@ext:browser', {
            id: 'extension:@ext:browser',
            kind: 'extension',
            value: 'browser',
            serialized: '@ext:browser',
          }),
          referenceAnnotation(content, '@mcp:docs', {
            id: 'mcp:@mcp:docs',
            kind: 'mcp',
            value: 'docs',
            serialized: '@mcp:docs',
          }),
        ]}
      />,
    );

    expect(container.querySelector('[title="@ext:browser"]')).not.toBeNull();
    expect(container.querySelector('[title="@mcp:docs"]')).not.toBeNull();
    expect(container.textContent).toContain('browser and docs');
  });

  it.each(['extension', 'file', 'mcp', 'skill'] as const)(
    'renders the built-in %s icon for annotation chips',
    (kind) => {
      const serialized = `@${kind}:reference`;
      const container = render(
        <UserMessage
          content={serialized}
          inputAnnotations={[
            referenceAnnotation(serialized, serialized, {
              id: `${kind}:reference`,
              kind,
              value: kind,
              serialized,
            }),
          ]}
        />,
      );

      expect(
        container.querySelector(`[title="${serialized}"] [aria-hidden="true"]`),
      ).not.toBeNull();
    },
  );

  it('does not render inline email addresses as chips', () => {
    const container = render(<UserMessage content="mail me at a@b.test" />);

    expect(container.querySelector('[title="@b.test"]')).toBeNull();
    expect(container.textContent).toContain('a@b.test');
  });

  it('linkifies URLs in text parts from a host-provided parser', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => [
            { type: 'text', text: 'see https://example.com/parsed ' },
            {
              type: 'tag',
              tag: {
                id: 'file:readme',
                kind: 'file',
                value: 'readme',
                serialized: '@file:readme',
              },
            },
          ],
        }}
      >
        <UserMessage content="see https://example.com/parsed @file:readme" />
      </WebShellCustomizationProvider>,
    );

    expect(
      container.querySelector('a[href="https://example.com/parsed"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('readme');
  });

  it('renders URLs in message text as external links', () => {
    const container = render(
      <UserMessage content="see https://example.com/docs, then reply" />,
    );

    const link = container.querySelector(
      '[data-web-shell-user-bubble] a[href="https://example.com/docs"]',
    );
    expect(link).not.toBeNull();
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(container.textContent).toContain(
      'see https://example.com/docs, then reply',
    );
  });

  it('renders URLs as links alongside annotated reference chips', () => {
    const content = 'open https://example.com with @ext:browser';
    const container = render(
      <UserMessage
        content={content}
        inputAnnotations={[
          referenceAnnotation(content, '@ext:browser', {
            id: '@ext:browser',
            kind: 'extension',
            value: 'browser',
            serialized: '@ext:browser',
          }),
        ]}
      />,
    );

    expect(
      container.querySelector('a[href="https://example.com"]'),
    ).not.toBeNull();
    expect(container.querySelector('[title="@ext:browser"]')).not.toBeNull();
  });

  it('keeps references as text without input annotations', () => {
    const container = render(<UserMessage content="open @dataset:users" />);

    expect(container.querySelector('[title="@dataset:users"]')).toBeNull();
    expect(container.textContent).toContain('open @dataset:users');
  });

  it('renders extensionless file references from input annotations', () => {
    const content = 'open @Makefile and @src/Makefile';
    const container = render(
      <UserMessage
        content={content}
        inputAnnotations={[
          referenceAnnotation(content, '@Makefile', {
            id: 'file:@Makefile',
            kind: 'file',
            value: 'Makefile',
            serialized: '@Makefile',
          }),
          referenceAnnotation(content, '@src/Makefile', {
            id: 'file:@src/Makefile',
            kind: 'file',
            value: 'src/Makefile',
            serialized: '@src/Makefile',
          }),
        ]}
      />,
    );

    expect(container.querySelector('[title="@Makefile"]')).not.toBeNull();
    expect(container.querySelector('[title="@src/Makefile"]')).not.toBeNull();
    expect(container.textContent).toContain('open Makefile and src/Makefile');
  });

  it('keeps MCP resource trailing punctuation from input annotations', () => {
    const serialized = '@docs\\:res\\://doc.';
    const content = `open ${serialized} now`;
    const container = render(
      <UserMessage
        content={content}
        inputAnnotations={[
          referenceAnnotation(content, serialized, {
            id: `mcp:${serialized}`,
            kind: 'mcp',
            value: 'docs:res://doc.',
            serialized,
          }),
        ]}
      />,
    );

    expect(findByTitle(container, serialized)).not.toBeNull();
    expect(container.textContent).toContain('open docs:res://doc. now');
  });

  it('keeps escaped trailing punctuation from input annotations', () => {
    const serialized = '@path\\:';
    const content = `open ${serialized}`;
    const container = render(
      <UserMessage
        content={content}
        inputAnnotations={[
          referenceAnnotation(content, serialized, {
            id: `file:${serialized}`,
            kind: 'file',
            value: 'path:',
            serialized,
          }),
        ]}
      />,
    );

    expect(findByTitle(container, serialized)).not.toBeNull();
    expect(container.textContent).toContain('open path:');
  });

  it('renders custom provider references from input annotations', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          composerTagIcons: { dataset: '/dataset.svg' },
        }}
      >
        <UserMessage
          content="open @dataset:users"
          inputAnnotations={[
            {
              type: 'reference',
              start: 5,
              end: 19,
              text: '@dataset:users',
              reference: {
                id: 'dataset:users',
                kind: 'dataset',
                label: 'Dataset',
                value: 'users',
                serialized: '@dataset:users',
              },
            },
          ]}
        />
      </WebShellCustomizationProvider>,
    );
    const chip = container.querySelector('[title="@dataset:users"]');
    const icon = chip?.querySelector<HTMLElement>('[aria-hidden="true"]');

    expect(chip).not.toBeNull();
    expect(chip?.textContent).toBe('Datasetusers');
    expect(icon?.style.getPropertyValue('--user-message-tag-icon-url')).toBe(
      'url("/dataset.svg")',
    );
  });

  it('keeps the full quoted text visible in a quote reference chip', () => {
    const quoted = 'the full quoted fragment stays visible in the bubble';
    const content = `see ${quoted} here`;
    const container = render(
      <UserMessage
        content={content}
        inputAnnotations={[
          referenceAnnotation(content, quoted, {
            id: 'quote:12345678-1',
            kind: 'quote',
            value: quoted,
            serialized: `<quoted-message>${quoted}</quoted-message>`,
          }),
        ]}
      />,
    );
    const chip = container.querySelector('[class*="messageTag"]')!;
    expect(chip).not.toBeNull();
    expect(chip.className).toContain('messageTagQuote');
    expect(chip.textContent).toContain(quoted);
  });

  // jsdom applies no stylesheets, so the class assertion above cannot see the
  // rule itself; pin the CSS source so the fragment keeps wrapping instead of
  // truncating at the chip's 32ch value width.
  it('pins the quote chip CSS that keeps the full fragment visible', () => {
    const css = readFileSync(
      resolve(__dirname, 'UserMessage.module.css'),
      'utf8',
    );
    const chipRule = /\.messageTagQuote\s*{([^}]*)}/.exec(css)?.[1] ?? '';
    expect(chipRule).toContain('max-width: 100%');
    const valueRule =
      /\.messageTagQuote\s+\.messageTagValue\s*{([^}]*)}/.exec(css)?.[1] ?? '';
    for (const declaration of [
      'max-width: none',
      'white-space: normal',
      'overflow: visible',
      'text-overflow: clip',
      'word-break: break-word',
    ]) {
      expect(valueRule).toContain(declaration);
    }
  });

  it('renders images when provided', () => {
    const container = render(
      <UserMessage
        content="check this"
        images={[{ data: 'abc', mimeType: 'image/png' }]}
      />,
    );
    expect(container.textContent).toContain('check this');
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img!.getAttribute('src')).toBe('data:image/png;base64,abc');
  });

  it('opens the image preview on click', () => {
    const onImagePreview = vi.fn();
    const container = render(
      <UserMessage
        content=""
        images={[{ data: 'abc', mimeType: 'image/png' }]}
        onImagePreview={onImagePreview}
      />,
    );
    const img = container.querySelector('img')!;
    expect(container.querySelector('[data-web-shell-user-bubble]')).toBeNull();
    act(() => img.click());
    expect(onImagePreview).toHaveBeenCalledWith(
      'data:image/png;base64,abc',
      expect.any(String),
      undefined,
    );
  });

  it('keeps uploaded images attachment-backed when opening the preview', () => {
    const onImagePreview = vi.fn();
    const container = render(
      <UserMessage
        content=""
        images={[
          {
            data: 'abc',
            mimeType: 'image/png',
            attachmentId: 'photo.png',
          },
        ]}
        onImagePreview={onImagePreview}
      />,
    );

    act(() => container.querySelector('img')?.click());
    expect(onImagePreview).toHaveBeenCalledWith(
      'data:image/png;base64,abc',
      expect.any(String),
      { kind: 'attachment', attachmentId: 'photo.png' },
    );
  });

  it('renders BMP images through the shared safe-source policy', () => {
    const container = render(
      <UserMessage
        content=""
        images={[{ data: 'Qk0=', mimeType: 'image/bmp' }]}
      />,
    );
    expect(container.querySelector('img')?.getAttribute('src')).toBe(
      'data:image/bmp;base64,Qk0=',
    );
  });

  it('renders file attachment chips when provided', () => {
    const container = render(
      <UserMessage
        content="check this"
        files={[{ name: 'app.log', mimeType: 'text/plain' }]}
      />,
    );
    expect(container.textContent).toContain('check this');
    expect(container.textContent).toContain('app.log');
  });

  it('does not render an empty bubble for a file-only message', () => {
    const container = render(
      <UserMessage
        content=""
        files={[{ name: 'app.log', mimeType: 'text/plain' }]}
      />,
    );

    expect(
      container.querySelector('[data-web-shell-user-files]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-web-shell-user-bubble]')).toBeNull();
  });

  it('flashes the wrapper for a located file-only message', () => {
    const container = render(
      <UserMessage
        content=""
        files={[{ name: 'app.log', mimeType: 'text/plain' }]}
        isLocateFlashing
      />,
    );

    expect(
      container.querySelector('[data-web-shell-user-files]')?.parentElement
        ?.className,
    ).toContain('flash');
  });

  it.each([
    ['report.HTML', 'text/html', 'HTML', 'html'],
    ['README', 'text/plain', 'text/plain', 'file-text'],
    ['LICENSE', '', 'FILE', 'file'],
  ])('renders attachment metadata for %s', (name, mimeType, type, icon) => {
    const container = render(
      <UserMessage content="" files={[{ name, mimeType }]} />,
    );
    const card = container.querySelector('[data-web-shell-user-files]');
    expect(card?.querySelector(`[title="${name}"]`)?.textContent).toBe(name);
    expect(card?.querySelector(`[title="${type}"]`)?.textContent).toBe(type);
    expect(
      card?.querySelector(
        icon === 'file-text'
          ? 'svg.lucide-file-text'
          : `[data-file-type-icon="${icon}"]`,
      ),
    ).not.toBeNull();
  });

  it('previews a sent text attachment when its chip is clicked', () => {
    const onAttachmentPreview = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="check this"
          files={[
            {
              name: 'app.log',
              mimeType: 'text/plain',
              text: 'line one',
            },
          ]}
          onAttachmentPreview={onAttachmentPreview}
        />
      </I18nProvider>,
    );

    act(() => {
      (container.querySelector('[role="button"]') as HTMLElement).click();
    });

    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'app.log',
      mimeType: 'text/plain',
      text: 'line one',
    });
    const chip = container.querySelector('[role="button"]') as HTMLElement;
    expect(
      container.querySelector('[data-web-shell-user-bubble]')?.contains(chip),
    ).toBe(false);
  });

  it('previews a replayed daemon attachment by id', () => {
    const onAttachmentPreview = vi.fn();
    const container = render(
      <UserMessage
        content="check this"
        files={[
          {
            name: 'data.json',
            mimeType: 'text/plain',
            attachmentId: 'attachment-1',
          },
        ]}
        onAttachmentPreview={onAttachmentPreview}
      />,
    );

    act(() => {
      (container.querySelector('[role="button"]') as HTMLElement).click();
    });

    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'data.json',
      mimeType: 'text/plain',
      attachmentId: 'attachment-1',
    });
  });

  it.each(['Enter', ' '])(
    'previews a file attachment with the %s key',
    (key) => {
      const onAttachmentPreview = vi.fn();
      const container = render(
        <UserMessage
          content="check this"
          files={[
            {
              name: 'data.json',
              mimeType: 'application/json',
              attachmentId: 'data.json',
            },
          ]}
          onAttachmentPreview={onAttachmentPreview}
        />,
      );
      const chip = container.querySelector('[role="button"]') as HTMLElement;

      act(() => {
        chip.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true }),
        );
      });

      expect(onAttachmentPreview).toHaveBeenCalledWith({
        name: 'data.json',
        mimeType: 'application/json',
        attachmentId: 'data.json',
      });
    },
  );

  it('previews a local attachment blob after a failed send', () => {
    const onAttachmentPreview = vi.fn();
    const data = new Blob(['draft']);
    const container = render(
      <UserMessage
        content="check this"
        files={[{ name: 'draft.txt', mimeType: 'text/plain', data }]}
        onAttachmentPreview={onAttachmentPreview}
      />,
    );

    act(() => {
      (container.querySelector('[role="button"]') as HTMLElement).click();
    });

    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'draft.txt',
      mimeType: 'text/plain',
      data,
    });
  });

  it('previews a sent workspace file tag by path', () => {
    const onAttachmentPreview = vi.fn();
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => [
            {
              type: 'tag',
              tag: {
                id: 'file:docs/notes.txt',
                value: 'docs/notes.txt',
                kind: 'file',
                serialized: '@docs/notes.txt',
              },
            },
          ],
        }}
      >
        <UserMessage
          content="@docs/notes.txt"
          onAttachmentPreview={onAttachmentPreview}
        />
      </WebShellCustomizationProvider>,
    );

    act(() => {
      (container.querySelector('[role="button"]') as HTMLElement).click();
    });

    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'notes.txt',
      workspacePath: 'docs/notes.txt',
    });
    expect(container.querySelector('svg.lucide-file-text')).not.toBeNull();
    expect(container.textContent).toContain('docs/notes.txt');
  });

  it('does not make a sent directory tag previewable', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => [
            {
              type: 'tag',
              tag: {
                id: 'file:@docs/',
                value: 'docs',
                kind: 'file',
                metadata: { fileKind: 'directory' },
                serialized: '@docs/',
              },
            },
          ],
        }}
      >
        <UserMessage content="@docs/" onAttachmentPreview={vi.fn()} />
      </WebShellCustomizationProvider>,
    );

    expect(container.querySelector('[role="button"]')).toBeNull();
  });

  it('uses a custom content renderer when provided', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          renderUserMessageContent: ({ content, inputAnnotations }) => (
            <span data-testid="tag-chip">
              {content.slice(1)}:{inputAnnotations?.length ?? 0}
            </span>
          ),
        }}
      >
        <UserMessage
          content="@.husky/_/husky.sh xuyao"
          inputAnnotations={[
            {
              type: 'reference',
              start: 0,
              end: 19,
              text: '@.husky/_/husky.sh',
              reference: {
                id: 'file:@.husky/_/husky.sh',
                kind: 'file',
                value: '.husky/_/husky.sh',
                serialized: '@.husky/_/husky.sh',
              },
            },
          ]}
        />
      </WebShellCustomizationProvider>,
    );

    expect(container.querySelector('[data-testid="tag-chip"]')).not.toBeNull();
    expect(container.textContent).toContain('.husky/_/husky.sh xuyao:1');
  });

  it('renders parsed user-message tag parts', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => [
            { type: 'text', text: 'open ' },
            {
              type: 'tag',
              tag: {
                id: 'ctx-1',
                label: 'Table',
                value: 'orders',
                serialized: '<context />',
              },
            },
          ],
        }}
      >
        <UserMessage content="open <context />" />
      </WebShellCustomizationProvider>,
    );

    expect(container.textContent).toContain('open ');
    expect(container.textContent).toContain('Table');
    expect(container.textContent).toContain('orders');
  });

  it('guards parsed tag mask icon sources', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => [
            {
              type: 'tag',
              tag: {
                id: 'ctx-1',
                label: 'Table',
                value: 'orders',
                icon: 'javascript:alert(1)',
              },
            },
          ],
        }}
      >
        <UserMessage content="<context />" />
      </WebShellCustomizationProvider>,
    );

    expect(container.textContent).toContain('orders');
    expect(container.innerHTML).not.toContain('javascript:alert');
    expect(
      container.querySelector('[style*="--user-message-tag-icon-url"]'),
    ).toBeNull();
  });

  it('renders kind-based tags like composer chips without the raw label', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => [
            { type: 'text', text: 'explain ' },
            {
              type: 'tag',
              tag: {
                id: 'ctx-1',
                label: '@',
                value: 'project.orders',
                kind: 'table',
                serialized: '<context />',
              },
            },
            { type: 'text', text: ' now' },
          ],
        }}
      >
        <UserMessage content="explain <context /> now" />
      </WebShellCustomizationProvider>,
    );

    expect(container.textContent).toBe('explain project.orders now');
    expect(container.querySelector('[title="project.orders"]')).not.toBeNull();
  });

  it('uses custom composer tag icons for parsed user-message tags', () => {
    const container = render(
      <WebShellCustomizationProvider
        value={{
          composerTagIcons: {
            table: 'https://example.test/table.svg',
          },
          parseUserMessageContent: () => [
            {
              type: 'tag',
              tag: {
                id: 'ctx-1',
                value: 'project.orders',
                kind: 'table',
                serialized: '<context />',
              },
            },
          ],
        }}
      >
        <UserMessage content="<context />" />
      </WebShellCustomizationProvider>,
    );

    expect(
      container.querySelector('[style*="https://example.test/table.svg"]'),
    ).not.toBeNull();
  });

  it('fires user-message tag clicks with the user-message placement', () => {
    const onComposerTagClick = vi.fn();
    const container = render(
      <WebShellCustomizationProvider
        value={{
          onComposerTagClick,
          parseUserMessageContent: () => [
            {
              type: 'tag',
              tag: {
                id: 'ctx-1',
                value: 'project.orders',
                kind: 'table',
                serialized: '<context />',
              },
            },
          ],
        }}
      >
        <UserMessage content="<context />" />
      </WebShellCustomizationProvider>,
    );
    const chip = container.querySelector('[role="button"]') as HTMLElement;

    act(() => chip.click());
    expect(onComposerTagClick).toHaveBeenCalledWith(
      expect.objectContaining({
        placement: 'user-message',
        readonly: true,
        tag: expect.objectContaining({ id: 'ctx-1' }),
        anchorRect: expect.any(Object),
      }),
    );

    act(() => {
      chip.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(onComposerTagClick).toHaveBeenCalledTimes(2);
    expect(onComposerTagClick).toHaveBeenLastCalledWith(
      expect.objectContaining({
        placement: 'user-message',
        readonly: true,
      }),
    );
  });

  it('falls back to raw content when user-message parsing throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => {
            throw new Error('bad host payload');
          },
        }}
      >
        <UserMessage content="raw <broken /> https://example.com/x" />
      </WebShellCustomizationProvider>,
    );

    expect(container.textContent).toBe('raw <broken /> https://example.com/x');
    expect(
      container.querySelector('a[href="https://example.com/x"]'),
    ).not.toBeNull();
    warn.mockRestore();
  });

  it('falls back when user-message tag rendering throws', () => {
    const renderError = new Error('bad tag renderer');
    const tooltipError = new Error('bad tag tooltip');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const container = render(
      <WebShellCustomizationProvider
        value={{
          parseUserMessageContent: () => [
            {
              type: 'tag',
              tag: {
                id: 'ctx-1',
                label: 'Table',
                value: 'orders',
                serialized: '<context />',
              },
            },
          ],
          renderComposerTag: () => {
            throw renderError;
          },
          renderComposerTagTooltip: () => {
            throw tooltipError;
          },
        }}
      >
        <UserMessage content="<context />" />
      </WebShellCustomizationProvider>,
    );

    expect(container.textContent).toContain('Table');
    expect(container.textContent).toContain('orders');
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] user message tag render failed',
      renderError,
    );
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] user message tag tooltip render failed',
      tooltipError,
    );
    warn.mockRestore();
  });
});

describe('UserMessage author', () => {
  it('names the agent that posted the message', () => {
    const container = render(
      <UserMessage
        content="@writer your turn"
        author={{ name: 'reviewer', color: '#f80' }}
      />,
    );
    expect(container.textContent).toContain('reviewer');
    expect(container.textContent).toContain('@writer your turn');
  });
});

describe('UserMessage selection menu', () => {
  const portals: HTMLElement[] = [];
  function renderSelectable(
    node: ReactNode,
    {
      mode,
      onQuote = null,
    }: {
      mode?: 'interactive' | 'document';
      onQuote?: ((text: string) => void) | null;
    } = {},
  ) {
    const portal = document.createElement('div');
    document.body.appendChild(portal);
    const tree = (
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portal}>
          <QuoteToComposerContext.Provider value={onQuote}>
            {node}
          </QuoteToComposerContext.Provider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>
    );
    const container = render(
      mode ? (
        <TranscriptRenderModeProvider value={mode}>
          {tree}
        </TranscriptRenderModeProvider>
      ) : (
        tree
      ),
    );
    portals.push(portal);
    return { container, portal };
  }

  async function selectMessage(container: HTMLElement) {
    const body = container.querySelector('[class*="chatContent"]')!
      .firstElementChild as HTMLElement;
    const pointer = (type: string) => {
      const event = new MouseEvent(type, { bubbles: true, button: 0 });
      Object.defineProperty(event, 'pointerType', { value: 'mouse' });
      return event;
    };
    await act(async () => body.dispatchEvent(pointer('pointerdown')));
    const range = document.createRange();
    range.selectNodeContents(body);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    await act(async () => body.dispatchEvent(pointer('pointerup')));
  }

  afterEach(() => {
    window.getSelection()?.removeAllRanges();
    for (const portal of portals.splice(0)) portal.remove();
  });

  it('opens over a user message in interactive mode', async () => {
    const { container, portal } = renderSelectable(
      <UserMessage content="please review this" />,
      { mode: 'interactive', onQuote: vi.fn() },
    );
    await selectMessage(container);
    expect(
      portal.querySelector('[data-slot="popover-content"]'),
    ).not.toBeNull();
  });

  it('stays closed over a user message in document mode', async () => {
    const { container, portal } = renderSelectable(
      <UserMessage content="please review this" />,
      { mode: 'document', onQuote: vi.fn() },
    );
    await selectMessage(container);
    expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
  });

  it('keeps a reference chip tooltip out of the quoted text', async () => {
    const content = 'see @README.md now';
    const onQuote = vi.fn();
    const { container, portal } = renderSelectable(
      <WebShellCustomizationProvider
        value={{ renderComposerTagTooltip: () => 'HIDDEN TOOLTIP' }}
      >
        <UserMessage
          content={content}
          inputAnnotations={[
            referenceAnnotation(content, '@README.md', {
              id: 'file:README.md',
              kind: 'file',
              value: 'README.md',
              serialized: '@README.md',
            }),
          ]}
        />
      </WebShellCustomizationProvider>,
      { onQuote },
    );
    expect(container.textContent).toContain('HIDDEN TOOLTIP');
    await selectMessage(container);
    const quote = [...portal.querySelectorAll('button')].find(
      (button) => button.textContent === 'Quote to composer',
    )!;
    expect(quote).toBeDefined();
    await act(async () => quote.click());
    expect(onQuote).toHaveBeenCalledTimes(1);
    expect(onQuote.mock.calls[0]![0]).toContain('README.md');
    expect(onQuote.mock.calls[0]![0]).not.toContain('HIDDEN TOOLTIP');
  });
});
