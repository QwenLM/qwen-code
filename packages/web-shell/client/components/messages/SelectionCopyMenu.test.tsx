// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AssistantMessage } from './AssistantMessage';
import { SelectionActionsContext } from './SelectionActionsContext';
import { SelectionCopyMenu } from './SelectionCopyMenu';
import { SelectionCopyMenu as TranscriptSelectionCopyMenu } from './SelectionCopyMenu.transcript-stub';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';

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
function mountBody(
  body: (value: string) => ReactNode,
  content: string,
  language: 'en' | 'zh-CN' = 'en',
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
            {body(value)}
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
  render(content);
  return render;
}

function mount(
  enabled = true,
  content = 'reply',
  language: 'en' | 'zh-CN' = 'en',
  onExplainSelection?: (text: string) => void,
) {
  return mountBody(
    (value) => (
      <SelectionCopyMenu
        className="reply-body"
        content={value}
        enabled={enabled}
        onExplainSelection={onExplainSelection}
      >
        <p>
          Before <strong>bold text</strong> after
        </p>
      </SelectionCopyMenu>
    ),
    content,
    language,
  );
}
function select(node: Node, start: number, end: number) {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
}

function pointer(type: string, target: Element, pointerType = 'mouse') {
  const event = new MouseEvent(type, { bubbles: true, button: 0 });
  Object.defineProperty(event, 'pointerType', { value: pointerType });
  return act(async () => target.dispatchEvent(event));
}

async function choose(
  pointerType = 'mouse',
  releaseOutside = false,
  startOutside = false,
  beforeRelease?: () => void,
) {
  const strong = container.querySelector('strong')!;
  await pointer(
    'pointerdown',
    startOutside ? document.body : strong,
    pointerType,
  );
  select(strong.firstChild!, 0, 4);
  beforeRelease?.();
  await pointer(
    'pointerup',
    releaseOutside ? document.body : strong,
    pointerType,
  );
}

async function rightClick(
  target = container.querySelector('strong')!,
  clientX = 45,
  clientY = 50,
) {
  const event = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    button: 2,
    clientX,
    clientY,
  });
  await act(async () => target.dispatchEvent(event));
  return event.defaultPrevented;
}

function menuButtons() {
  return [...portal.querySelectorAll('button')];
}

function menuAction(label: string) {
  return menuButtons().find((button) => button.textContent === label)!;
}

describe('SelectionCopyMenu', () => {
  it('explains the captured selection during streaming and shows why branching is disabled', async () => {
    const explain = vi.fn();
    const explainWithoutContext = vi.fn();
    const branch = vi.fn();
    const render = mountBody(
      (value) => (
        <SelectionActionsContext.Provider
          value={{ explain, explainWithoutContext, branch }}
        >
          <AssistantMessage content={value} isStreaming />
        </SelectionActionsContext.Provider>
      ),
      'Before **bold text** after',
    );
    await choose('mouse', true, false, () =>
      render('Before **bold text** after the first delta'),
    );
    expect(menuButtons().map((button) => button.textContent)).toEqual([
      'Explain selection',
      'Explain without conversation context',
      'Branch conversation from here',
      'Copy plain text',
      'Copy Markdown',
    ]);
    const branchButton = menuAction('Branch conversation from here');
    expect(branchButton.disabled).toBe(true);
    expect(portal.textContent).toContain(
      'Wait for the current response to finish.',
    );
    expect(explain).not.toHaveBeenCalled();
    expect(explainWithoutContext).not.toHaveBeenCalled();
    await act(async () => {
      render('New Markdown after a stream delta');
      window.getSelection()!.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
      document.dispatchEvent(new Event('scroll'));
    });
    await act(async () => menuAction('Explain selection').click());
    expect(explain).toHaveBeenCalledExactlyOnceWith('bold');
    expect(explainWithoutContext).not.toHaveBeenCalled();
    expect(branch).not.toHaveBeenCalled();
    expect(menuButtons()).toHaveLength(0);
  });

  it('opens the selection menu on streaming replies with only a branch action', async () => {
    const branch = vi.fn();
    const render = mountBody(
      (value) => (
        <SelectionActionsContext.Provider value={{ branch }}>
          <AssistantMessage content={value} isStreaming />
        </SelectionActionsContext.Provider>
      ),
      'Before **bold text** after',
    );
    await choose('mouse', true, false, () =>
      render('Before **bold text** after the first delta'),
    );
    expect(menuButtons().map((button) => button.textContent)).toEqual([
      'Branch conversation from here',
      'Copy plain text',
      'Copy Markdown',
    ]);
  });

  it('keeps the selection menu closed on streaming replies without selection actions', async () => {
    const render = mountBody(
      (value) => (
        <SelectionActionsContext.Provider value={{}}>
          <AssistantMessage content={value} isStreaming />
        </SelectionActionsContext.Provider>
      ),
      'Before **bold text** after',
    );
    await choose('mouse', true, false, () =>
      render('Before **bold text** after the first delta'),
    );
    expect(menuButtons()).toHaveLength(0);
  });

  it.each([
    ['en', false, 'x'.repeat(3_885)],
    ['en', true, 'x'.repeat(3_884) + '"'],
    ['zh-CN', false, 'x'.repeat(3_884) + '"'],
  ] as const)(
    'checks the framed BTW budget in %s (disabled: %s)',
    async (language, disabled, quote) => {
      const explain = vi.fn();
      const explainWithoutContext = vi.fn();
      const branch = vi.fn();
      mountBody(
        (content) => (
          <SelectionCopyMenu
            className="reply-body"
            content={content}
            enabled
            onExplainSelection={explain}
            onExplainWithoutContext={explainWithoutContext}
            branchSelection={branch}
          >
            <strong>{content}</strong>
          </SelectionCopyMenu>
        ),
        quote,
        language,
      );
      const text = container.querySelector('strong')!;
      await pointer('pointerdown', text);
      select(text.firstChild!, 0, quote.length);
      await pointer('pointerup', text);
      const buttons = menuButtons();
      expect(buttons).toHaveLength(5);
      const [contextual, independent, branchButton, plain, markdown] = buttons;
      expect(contextual.disabled).toBe(disabled);
      for (const button of [independent, branchButton, plain, markdown]) {
        expect(button.disabled).toBe(false);
      }
      if (disabled) {
        const reasonId = contextual.getAttribute('aria-describedby');
        expect(document.getElementById(reasonId ?? '')?.textContent).toBe(
          'Select a shorter passage to explain with conversation context.',
        );
        await act(async () => contextual.click());
        expect(explain).not.toHaveBeenCalled();
        await act(async () => independent.click());
        expect(explainWithoutContext).toHaveBeenCalledExactlyOnceWith(quote);
      } else {
        expect(contextual.hasAttribute('aria-describedby')).toBe(false);
        await act(async () => contextual.click());
        expect(explain).toHaveBeenCalledExactlyOnceWith(quote);
      }
    },
  );

  it('dismisses the live snapshot only after an unhandled keyboard gesture moves the selection', async () => {
    const explain = vi.fn();
    mountBody(
      (content) => (
        <SelectionActionsContext.Provider value={{ explain }}>
          <AssistantMessage content={content} isStreaming />
        </SelectionActionsContext.Provider>
      ),
      'Before **bold text** after',
    );
    await choose();
    const node = container.querySelector('strong')!.firstChild!;
    const extend = (target: EventTarget, offset: number) =>
      act(async () => {
        const event = new KeyboardEvent('keydown', {
          key: 'ArrowRight',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
          composed: true,
        });
        target.dispatchEvent(event);
        select(node, 0, offset);
        await new Promise((resolve) => window.setTimeout(resolve, 0));
      });

    await extend(document.body, 4); // A no-op must not close the live menu.
    expect(menuAction('Explain selection')).toBeDefined();
    window.addEventListener('keydown', (event) => event.preventDefault(), {
      once: true,
    });
    await extend(document.body, 5);
    expect(menuAction('Explain selection')).toBeDefined();
    await extend(menuAction('Explain selection'), 6);
    expect(menuAction('Explain selection')).toBeDefined();
    const input = container.appendChild(document.createElement('textarea'));
    await extend(input, 7);
    expect(menuAction('Explain selection')).toBeDefined();
    await extend(document.body, 8);
    expect(menuButtons()).toHaveLength(0);
    expect(explain).not.toHaveBeenCalled();
  });

  it('keeps a live snapshot when stream churn moves the range during a selection key', async () => {
    const explain = vi.fn();
    mountBody(
      (content) => (
        <SelectionActionsContext.Provider value={{ explain }}>
          <AssistantMessage content={content} isStreaming />
        </SelectionActionsContext.Provider>
      ),
      'Before **bold text** after',
    );
    await choose();
    const node = container.querySelector('strong')!.firstChild!;
    const key = (update: () => void) =>
      act(async () => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'ArrowRight',
            shiftKey: true,
            bubbles: true,
          }),
        );
        update();
        await new Promise((resolve) => window.setTimeout(resolve, 0));
      });

    await key(() => {
      node.nodeValue = 'bold text with a delta';
    });
    expect(window.getSelection()?.isCollapsed).toBe(true);
    expect(menuAction('Explain selection')).toBeDefined();

    await key(() => select(node, 0, 1));
    expect(menuButtons()).toHaveLength(0);
    expect(explain).not.toHaveBeenCalled();
  });

  it('dismisses a live snapshot when the reply settles without changing its text', async () => {
    const content = 'Before **bold text** after';
    const explain = vi.fn();
    let streaming = true;
    const render = mountBody(
      (value) => (
        <SelectionActionsContext.Provider value={{ explain }}>
          <AssistantMessage content={value} isStreaming={streaming} />
        </SelectionActionsContext.Provider>
      ),
      content,
    );
    await choose();
    expect(menuAction('Explain selection')).toBeDefined();

    streaming = false;
    render(content);
    expect(menuButtons()).toHaveLength(0);
    await choose();
    expect(menuAction('Explain selection')).toBeDefined();
    await act(async () => document.dispatchEvent(new Event('scroll')));
    expect(menuButtons()).toHaveLength(0);
  });

  it('branches at the reply checkpoint even when explanation is unavailable', async () => {
    const branch = vi.fn();
    mountBody(
      (value) => (
        <SelectionActionsContext.Provider value={{ branch }}>
          <AssistantMessage content={value} branchRecordId="checkpoint" />
        </SelectionActionsContext.Provider>
      ),
      'Before **bold text** after',
    );
    await choose();
    expect(menuAction('Explain selection')).toBeUndefined();
    expect(menuAction('Explain without conversation context')).toBeUndefined();
    await act(async () => menuAction('Branch conversation from here').click());
    expect(branch).toHaveBeenCalledExactlyOnceWith('checkpoint', 'bold');
    expect(menuButtons()).toHaveLength(0);
  });

  it.each([
    ['Copy plain text', 'bold'],
    ['Copy Markdown', '**bold**'],
  ])('uses the captured selection for %s', async (label, output) => {
    const write = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockResolvedValue();
    mount(true, 'reply', 'en', vi.fn());
    await choose();
    expect(menuButtons().map((button) => button.textContent)).toEqual([
      'Explain selection',
      'Copy plain text',
      'Copy Markdown',
    ]);
    await act(async () => menuAction(label).click());
    expect(write).toHaveBeenCalledExactlyOnceWith(output);
    expect(menuButtons()).toHaveLength(0);
  });

  it('leaves right-click native even with an actionable selection', async () => {
    const rects = [new DOMRect(20, 40, 70, 20)];
    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue(
      Object.assign(rects, { item: (index: number) => rects[index] ?? null }),
    );
    mount(true, 'reply', 'en', vi.fn());
    await choose();
    expect(menuAction('Explain selection')).toBeDefined();
    await act(async () =>
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })),
    );
    expect(menuButtons()).toHaveLength(0);
    expect(await rightClick()).toBe(false);
    expect(menuButtons()).toHaveLength(0);
  });

  it('does not open for collapsed or cross-reply selections', async () => {
    mount(true, 'reply', 'en', vi.fn());
    const strong = container.querySelector('strong')!;
    const text = strong.firstChild!;
    await pointer('pointerdown', strong);
    select(text, 0, 0);
    await pointer('pointerup', strong);
    expect(menuButtons()).toHaveLength(0);

    const outsideText = document.createTextNode('Another reply');
    container.append(outsideText);
    await pointer('pointerdown', strong);
    select(text, 0, 4);
    window.getSelection()!.getRangeAt(0).setEnd(outsideText, 7);
    await pointer('pointerup', container);
    expect(menuButtons()).toHaveLength(0);
  });

  it('offers only Markdown copy when the selection has no text', async () => {
    mount(true, 'reply', 'en', vi.fn());
    const body = container.querySelector('.reply-body')!;
    const image = document.createElement('img');
    image.src = '/image.png';
    body.append(image);
    await pointer('pointerdown', body);
    select(body, body.childNodes.length - 1, body.childNodes.length);
    await pointer('pointerup', body);
    expect(menuAction('Explain selection')).toBeUndefined();
    expect(menuAction('Copy plain text').disabled).toBe(true);
    expect(menuAction('Copy Markdown').disabled).toBe(false);
  });

  it('dismisses the popover on Escape and on an outside click', async () => {
    const explain = vi.fn();
    mount(true, 'reply', 'en', explain);
    await choose();
    await act(async () =>
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })),
    );
    expect(menuButtons()).toHaveLength(0);
    await choose();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    for (const type of ['pointerdown', 'pointerup', 'click']) {
      await pointer(type, document.body);
    }
    expect(menuButtons()).toHaveLength(0);
    expect(explain).not.toHaveBeenCalled();
  });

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
});
