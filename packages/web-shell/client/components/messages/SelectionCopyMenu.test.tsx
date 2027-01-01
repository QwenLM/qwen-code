// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SelectionCopyMenu } from './SelectionCopyMenu';
import { SelectionCopyMenu as TranscriptSelectionCopyMenu } from './SelectionCopyMenu.transcript-stub';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { AskInSideTaskContext } from './askInSideTaskContext';
import { QuoteToComposerContext } from './quoteToComposerContext';

let root: Root;
let container: HTMLDivElement;
let portal: HTMLDivElement;
afterEach(() => {
  if (root) act(() => root.unmount());
  container?.remove();
  portal?.remove();
  window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function mount(
  enabled = true,
  content = 'reply',
  language: 'en' | 'zh-CN' = 'en',
  onQuote?: (text: string) => void,
  onAsk?: (text: string) => void,
  quote?: {
    messageId: string;
    recordId?: string;
    onQuote: ReturnType<typeof vi.fn>;
  },
) {
  if (!container) container = document.createElement('div');
  if (!portal) portal = document.createElement('div');
  document.body.append(container, portal);
  root = createRoot(container);
  const render = (value: string) =>
    act(() =>
      root.render(
        <I18nProvider language={language}>
          <WebShellPortalRootContext.Provider value={portal}>
            <QuoteToComposerContext.Provider value={onQuote ?? null}>
              <AskInSideTaskContext.Provider value={onAsk ?? null}>
                <SelectionCopyMenu
                  className="reply-body"
                  content={value}
                  enabled={enabled}
                  messageId={quote?.messageId}
                  recordId={quote?.recordId}
                  onQuote={quote?.onQuote}
                >
                  <p>
                    Before <strong>bold text</strong> after
                  </p>
                </SelectionCopyMenu>
              </AskInSideTaskContext.Provider>
            </QuoteToComposerContext.Provider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
  render(content);
  return render;
}
async function choose(
  pointerType = 'mouse',
  releaseOutside = false,
  startOutside = false,
) {
  const pointer = (type: string) => {
    const event = new MouseEvent(type, { bubbles: true, button: 0 });
    Object.defineProperty(event, 'pointerType', { value: pointerType });
    return event;
  };
  await act(async () =>
    (startOutside
      ? document.body
      : container.querySelector('strong')!
    ).dispatchEvent(pointer('pointerdown')),
  );
  const text = container.querySelector('strong')!.firstChild!;
  const range = document.createRange();
  range.setStart(text, 0);
  range.setEnd(text, 4);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  await act(async () =>
    (releaseOutside
      ? document.body
      : container.querySelector('strong')!
    ).dispatchEvent(pointer('pointerup')),
  );
}

describe('SelectionCopyMenu', () => {
  it('opens when dragging from the reply and releasing outside its body', async () => {
    mount();
    await choose('mouse', true);
    expect(window.getSelection()?.toString()).toBe('bold');
    expect(
      portal.querySelector('[data-slot="popover-content"]'),
    ).not.toBeNull();
  });
  it('keeps handling a valid selection released inside the reply', async () => {
    mount();
    await choose('mouse', false, true);
    expect(
      portal.querySelector('[data-slot="popover-content"]'),
    ).not.toBeNull();
  });
  it('does not reopen a dismissed menu after an unrelated outside release', async () => {
    mount();
    await choose();
    act(() => document.dispatchEvent(new Event('scroll')));
    for (const type of ['pointerdown', 'pointerup']) {
      const event = new MouseEvent(type, { bubbles: true, button: 0 });
      Object.defineProperty(event, 'pointerType', { value: 'mouse' });
      await act(async () => document.body.dispatchEvent(event));
    }
    expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
  });
  it('does not open after a cancelled pointer selection', async () => {
    mount();
    await choose();
    act(() => document.dispatchEvent(new Event('scroll')));
    for (const type of ['pointerdown', 'pointercancel', 'pointerup']) {
      const event = new MouseEvent(type, { bubbles: true, button: 0 });
      Object.defineProperty(event, 'pointerType', { value: 'mouse' });
      await act(async () =>
        (type === 'pointerdown'
          ? container.querySelector('strong')!
          : document.body
        ).dispatchEvent(event),
      );
    }
    expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
  });
  it('leaves drags starting in advanced tables to their own selection behavior', async () => {
    mount();
    await choose();
    act(() => document.dispatchEvent(new Event('scroll')));
    const table = document.createElement('div');
    table.setAttribute('data-selection-copy-table', '');
    container.querySelector('.reply-body')!.append(table);
    for (const type of ['pointerdown', 'pointerup']) {
      const event = new MouseEvent(type, { bubbles: true, button: 0 });
      Object.defineProperty(event, 'pointerType', { value: 'mouse' });
      await act(async () =>
        (type === 'pointerdown'
          ? table
          : container.querySelector('strong')!
        ).dispatchEvent(event),
      );
    }
    expect(window.getSelection()?.toString()).toBe('bold');
    expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
    await act(async () =>
      table.dispatchEvent(
        new KeyboardEvent('keyup', { key: 'Shift', bubbles: true }),
      ),
    );
    expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
  });
  it('uses the scoped popover portal, keeps selection and copies partial Markdown', async () => {
    const write = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockResolvedValue();
    mount();
    await choose();
    expect(
      portal.querySelector('[data-slot="popover-content"]'),
    ).not.toBeNull();
    expect(window.getSelection()?.toString()).toBe('bold');
    const button = [...portal.querySelectorAll('button')].find(
      (item) => item.textContent === 'Copy Markdown',
    )!;
    await act(async () => button.click());
    expect(write).toHaveBeenCalledWith('**bold**');
    expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
  });
  it('uses clear Chinese labels and copies plain text', async () => {
    const write = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockResolvedValue();
    mount(true, 'reply', 'zh-CN');
    await choose();
    const buttons = [...portal.querySelectorAll('button')];
    expect(buttons.map((item) => item.textContent)).toEqual([
      '复制纯文本',
      '复制 Markdown',
    ]);
    await act(async () => buttons[0].click());
    expect(write).toHaveBeenCalledWith('bold');
  });
  it.each(['touch', 'pen'])(
    'leaves %s selection to the native menu',
    async (type) => {
      mount();
      await choose(type);
      expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
    },
  );
  it('does not open when disabled for streaming or exported replies', async () => {
    mount(false);
    await choose();
    expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
  });
  it('closes on scroll and when content changes', async () => {
    const render = mount();
    await choose();
    act(() => document.dispatchEvent(new Event('scroll')));
    expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
    await choose();
    render('updated');
    expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
  });
  it('closes when selection is cleared', async () => {
    mount();
    await choose();
    act(() => {
      window.getSelection()!.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
  });
  it('keeps the menu available if clipboard writing fails', async () => {
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(
      new Error('denied'),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mount();
    await choose();
    await act(async () =>
      (portal.querySelector('button') as HTMLButtonElement).click(),
    );
    expect(warn).toHaveBeenCalled();
    expect(
      portal.querySelector('[data-slot="popover-content"]'),
    ).not.toBeNull();
  });
  it('keeps the menu and restores selection after a real fallback failure', async () => {
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(
      new Error('denied'),
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const original = document.execCommand;
    let copiedInsideMenu = false;
    document.execCommand = vi.fn(() => {
      const textarea = document.querySelector('textarea')!;
      copiedInsideMenu = portal.contains(textarea);
      textarea.focus();
      window.getSelection()!.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
      return false;
    });
    try {
      mount();
      await choose();
      await act(async () =>
        (portal.querySelector('button') as HTMLButtonElement).click(),
      );
      expect(copiedInsideMenu).toBe(true);
      expect(
        portal.querySelector('[data-slot="popover-content"]'),
      ).not.toBeNull();
      expect(window.getSelection()?.toString()).toBe('bold');
    } finally {
      document.execCommand = original;
    }
  });

  it('leaves keyboard selections to native copying', async () => {
    mount();
    const text = container.querySelector('strong')!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 4);
    window.getSelection()!.addRange(range);
    for (const target of [
      document.body,
      container.querySelector('.reply-body')!,
    ]) {
      await act(async () =>
        target.dispatchEvent(
          new KeyboardEvent('keyup', { key: 'Shift', bubbles: true }),
        ),
      );
      expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
    }
  });

  it('keeps the transcript body wrapper and class without interactive controls', () => {
    mount();
    act(() =>
      root.render(
        <TranscriptSelectionCopyMenu
          className="export-body"
          content="reply"
          enabled={false}
        >
          <pre>export code</pre>
        </TranscriptSelectionCopyMenu>,
      ),
    );
    expect(container.querySelector('div.export-body > pre')?.textContent).toBe(
      'export code',
    );
    expect(container.querySelector('button')).toBeNull();
  });
  it('closes on viewport resize and changed nonempty selection', async () => {
    mount();
    await choose();
    act(() => window.dispatchEvent(new Event('resize')));
    expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
    await choose();
    act(() => {
      const range = document.createRange();
      range.selectNodeContents(container.querySelector('p')!);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
  });
  it.each([1, 2])(
    'ignores mouse button %s without computing its path',
    async (button) => {
      mount();
      await choose();
      act(() => window.dispatchEvent(new Event('resize')));
      for (const type of ['pointerdown', 'pointerup']) {
        const event = new MouseEvent(type, { bubbles: true, button });
        Object.defineProperty(event, 'pointerType', { value: 'mouse' });
        const path = vi.spyOn(event, 'composedPath');
        await act(async () =>
          container.querySelector('strong')!.dispatchEvent(event),
        );
        expect(path).not.toHaveBeenCalled();
      }
      expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
    },
  );
  it.each([false, true])(
    'restores composer focus after a successful copy (shadow=%s)',
    async (shadow) => {
      vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
      mount();
      const composer = document.createElement('textarea');
      const host = document.createElement('div');
      container.append(host);
      const parent = shadow ? host.attachShadow({ mode: 'open' }) : host;
      parent.append(composer);
      composer.focus();
      await choose();
      await act(async () =>
        (portal.querySelector('button') as HTMLButtonElement).click(),
      );
      expect(document.activeElement).toBe(shadow ? host : composer);
      if (shadow) expect((parent as ShadowRoot).activeElement).toBe(composer);
    },
  );
  it('leaves ignored diagram interactions alone with an existing selection', async () => {
    mount();
    await choose();
    act(() => window.dispatchEvent(new Event('resize')));
    const diagram = document.createElement('div');
    diagram.setAttribute('data-selection-copy-ignore', '');
    diagram.setAttribute('data-selection-copy-gesture', '');
    container.querySelector('.reply-body')!.append(diagram);
    for (const type of ['pointerdown', 'pointerup']) {
      const event = new MouseEvent(type, { bubbles: true, button: 0 });
      Object.defineProperty(event, 'pointerType', { value: 'mouse' });
      await act(async () => diagram.dispatchEvent(event));
    }
    expect(window.getSelection()?.toString()).toBe('bold');
    expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
  });
  it.each([
    [800, 100],
    [400, 500],
  ])(
    'dismisses after reply reflow to %s x %s but ignores the initial observer callback',
    async (width, height) => {
      let resized: () => void = () => {};
      let bodyObserver: { disconnect: ReturnType<typeof vi.fn> } | undefined;
      vi.stubGlobal(
        'ResizeObserver',
        class {
          constructor(private callback: () => void) {}
          observe(target: Element) {
            if (target.matches('.reply-body')) {
              resized = this.callback;
              bodyObserver = { disconnect: this.disconnect };
            }
          }
          disconnect = vi.fn();
        },
      );
      mount();
      const body = container.querySelector('.reply-body')!;
      const rect = vi
        .spyOn(body, 'getBoundingClientRect')
        .mockReturnValue(new DOMRect(0, 0, 400, 100));
      await choose();
      act(() => resized());
      expect(
        portal.querySelector('[data-slot="popover-content"]'),
      ).not.toBeNull();
      expect(bodyObserver).toBeDefined();
      rect.mockReturnValue(new DOMRect(0, 0, width, height));
      act(() => resized());
      expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
      expect(bodyObserver!.disconnect).toHaveBeenCalledTimes(1);
    },
  );
  it.each(['', ' '])(
    'offers Markdown without blank plain-text copy for an image (prefix=%j)',
    async (prefix) => {
      mount();
      const paragraph = container.querySelector('p')!;
      paragraph.innerHTML = `${prefix}<img src="https://example.com/image.png" alt="">`;
      for (const type of ['pointerdown', 'pointerup']) {
        if (type === 'pointerup') {
          const range = document.createRange();
          range.selectNodeContents(paragraph);
          window.getSelection()!.addRange(range);
        }
        const event = new MouseEvent(type, { bubbles: true, button: 0 });
        Object.defineProperty(event, 'pointerType', { value: 'mouse' });
        await act(async () => paragraph.dispatchEvent(event));
      }
      const buttons = portal.querySelectorAll('button');
      expect(buttons[0].disabled).toBe(true);
      expect(buttons[1].disabled).toBe(false);
    },
  );
  it.each(['', ' '])(
    'disables the quote button for an image-only selection (prefix=%j)',
    async (prefix) => {
      mount(true, 'reply', 'en', vi.fn());
      const paragraph = container.querySelector('p')!;
      paragraph.innerHTML = `${prefix}<img src="https://example.com/image.png" alt="">`;
      for (const type of ['pointerdown', 'pointerup']) {
        if (type === 'pointerup') {
          const range = document.createRange();
          range.selectNodeContents(paragraph);
          window.getSelection()!.addRange(range);
        }
        const event = new MouseEvent(type, { bubbles: true, button: 0 });
        Object.defineProperty(event, 'pointerType', { value: 'mouse' });
        await act(async () => paragraph.dispatchEvent(event));
      }
      const quote = [...portal.querySelectorAll('button')].find(
        (item) => item.textContent === 'Quote to composer',
      )!;
      expect(quote).toBeDefined();
      expect(quote.disabled).toBe(true);
    },
  );
  it('closes when only the selection end changes', async () => {
    mount();
    await choose();
    act(() => {
      const text = container.querySelector('strong')!.firstChild!;
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, 9);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
  });
  it('opens for code selected from an excluded header', async () => {
    const write = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockResolvedValue();
    mount();
    const body = container.querySelector('.reply-body')!;
    body.querySelector('p')!.innerHTML =
      '<div data-selection-code-language="python"><div data-selection-copy-ignore><span>python</span></div><pre><code>answer = 42</code></pre></div>';
    for (const type of ['pointerdown', 'pointerup']) {
      const event = new MouseEvent(type, { bubbles: true, button: 0 });
      Object.defineProperty(event, 'pointerType', { value: 'mouse' });
      if (type === 'pointerup') {
        const range = document.createRange();
        range.selectNodeContents(body.querySelector('code')!);
        window.getSelection()!.addRange(range);
      }
      await act(async () =>
        body
          .querySelector(type === 'pointerdown' ? 'span' : 'code')!
          .dispatchEvent(event),
      );
    }
    const button = [...portal.querySelectorAll('button')].find(
      (item) => item.textContent === 'Copy Markdown',
    )!;
    expect(button).toBeDefined();
    await act(async () => button.click());
    expect(write).toHaveBeenCalledWith('```python\nanswer = 42\n```');
  });
  it('hides the quote button when the chat provides no quote action', async () => {
    mount();
    await choose();
    const texts = [...portal.querySelectorAll('button')].map(
      (item) => item.textContent,
    );
    expect(texts).toContain('Copy plain text');
    expect(texts).not.toContain('Quote to composer');
  });
  it('shows the quote button when the chat provides a quote action', async () => {
    mount(true, 'reply', 'en', vi.fn());
    await choose();
    const texts = [...portal.querySelectorAll('button')].map(
      (item) => item.textContent,
    );
    expect(texts).toContain('Quote to composer');
    const quote = [...portal.querySelectorAll('button')].find(
      (item) => item.textContent === 'Quote to composer',
    )!;
    expect(quote.disabled).toBe(false);
  });
  it('sends the selected text to the quote action and closes the menu', async () => {
    const onQuote = vi.fn();
    mount(true, 'reply', 'en', onQuote);
    await choose();
    const button = [...portal.querySelectorAll('button')].find(
      (item) => item.textContent === 'Quote to composer',
    )!;
    expect(button).toBeDefined();
    await act(async () => button.click());
    expect(onQuote).toHaveBeenCalledTimes(1);
    expect(onQuote).toHaveBeenCalledWith('bold');
    expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
  });
  it('hides the ask-in-side-task button when the app provides no ask action', async () => {
    mount(true, 'reply', 'en', vi.fn());
    await choose();
    const texts = [...portal.querySelectorAll('button')].map(
      (item) => item.textContent,
    );
    expect(texts).toContain('Quote to composer');
    expect(texts).not.toContain('Ask in side task');
  });
  it('shows the ask-in-side-task button when the app provides an ask action', async () => {
    mount(true, 'reply', 'en', vi.fn(), vi.fn());
    await choose();
    const button = [...portal.querySelectorAll('button')].find(
      (item) => item.textContent === 'Ask in side task',
    )!;
    expect(button).toBeDefined();
    expect(button.disabled).toBe(false);
  });
  it('sends the selected text to the ask action and closes the menu', async () => {
    const onAsk = vi.fn();
    mount(true, 'reply', 'en', vi.fn(), onAsk);
    await choose();
    const button = [...portal.querySelectorAll('button')].find(
      (item) => item.textContent === 'Ask in side task',
    )!;
    expect(button).toBeDefined();
    await act(async () => button.click());
    expect(onAsk).toHaveBeenCalledTimes(1);
    expect(onAsk).toHaveBeenCalledWith('bold');
    expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
  });
  it.each(['', ' '])(
    'disables the ask button for an image-only selection (prefix=%j)',
    async (prefix) => {
      mount(true, 'reply', 'en', vi.fn(), vi.fn());
      const paragraph = container.querySelector('p')!;
      paragraph.innerHTML = `${prefix}<img src="https://example.com/image.png" alt="">`;
      for (const type of ['pointerdown', 'pointerup']) {
        if (type === 'pointerup') {
          const range = document.createRange();
          range.selectNodeContents(paragraph);
          window.getSelection()!.addRange(range);
        }
        const event = new MouseEvent(type, { bubbles: true, button: 0 });
        Object.defineProperty(event, 'pointerType', { value: 'mouse' });
        await act(async () => paragraph.dispatchEvent(event));
      }
      const ask = [...portal.querySelectorAll('button')].find(
        (item) => item.textContent === 'Ask in side task',
      )!;
      expect(ask).toBeDefined();
      expect(ask.disabled).toBe(true);
    },
  );

  it('quotes selected assistant text on desktop, clears selection, and includes surrounding context', async () => {
    const onQuote = vi.fn();
    mount(true, 'reply', 'en', undefined, undefined, {
      messageId: 'assistant-42',
      recordId: 'rec-9',
      onQuote,
    });
    await choose('mouse');
    const quoteButton = portal.querySelector<HTMLButtonElement>(
      'button[data-selection-quote-action]',
    )!;
    expect(quoteButton).not.toBeNull();
    expect(quoteButton.textContent).toBe('Quote');
    expect(portal.querySelectorAll('button')).toHaveLength(3);

    await act(async () => quoteButton.click());
    expect(onQuote).toHaveBeenCalledWith({
      messageId: 'assistant-42',
      text: '**bold**',
      matchText: 'bold',
      matchLength: 4,
      prefix: 'Before ',
      suffix: ' text after',
      recordId: 'rec-9',
    });
    expect(window.getSelection()?.rangeCount).toBe(0);
    expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
  });

  it('shows a single compact Quote button below the selection for touch and pen when quoting is enabled', async () => {
    const onQuote = vi.fn();
    mount(true, 'reply', 'zh-CN', undefined, undefined, {
      messageId: 'assistant-7',
      onQuote,
    });
    await choose('touch');
    const popover = portal.querySelector('[data-slot="popover-content"]');
    expect(popover).not.toBeNull();
    expect(popover?.getAttribute('data-side')).toBe('bottom');
    const buttons = [...portal.querySelectorAll('button')];
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.textContent).toBe('引用');

    // Touch selection handle drag updates the quote instead of closing the menu.
    act(() => {
      const text = container.querySelector('strong')!.firstChild!;
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, 9);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
    const updatedButton = portal.querySelector<HTMLButtonElement>(
      'button[data-selection-quote-action]',
    )!;
    expect(updatedButton).not.toBeNull();
    await act(async () => updatedButton.click());
    expect(onQuote).toHaveBeenCalledWith({
      messageId: 'assistant-7',
      text: '**bold text**',
      matchText: 'bold text',
      matchLength: 9,
      prefix: 'Before ',
      suffix: ' after',
    });
  });

  it('supports touch long-press selection after pointercancel via selectionchange', async () => {
    const onQuote = vi.fn();
    mount(true, 'reply', 'en', undefined, undefined, {
      messageId: 'assistant-8',
      onQuote,
    });
    const strong = container.querySelector('strong')!;
    const down = new MouseEvent('pointerdown', { bubbles: true, button: 0 });
    Object.defineProperty(down, 'pointerType', { value: 'touch' });
    const cancel = new MouseEvent('pointercancel', { bubbles: true });
    Object.defineProperty(cancel, 'pointerType', { value: 'touch' });
    await act(async () => {
      strong.dispatchEvent(down);
      strong.dispatchEvent(cancel);
    });
    await act(async () => {
      const range = document.createRange();
      range.setStart(strong.firstChild!, 0);
      range.setEnd(strong.firstChild!, 4);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(
      portal.querySelector('button[data-selection-quote-action]'),
    ).not.toBeNull();
  });
});
