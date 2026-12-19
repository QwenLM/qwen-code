// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { EditorView } from '@codemirror/view';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import { TOUCH_COMPOSER_QUERY } from '../hooks/useIsTouchComposer';
import { WebShellPortalRootContext } from '../portalRoot';
import { ChatEditor } from './ChatEditor';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let portalRoot: HTMLDivElement | null = null;
let renderedProps: Partial<ComponentProps<typeof ChatEditor>> = {};
let renderedLanguage: WebShellLanguage = 'en';
function stubMatchMedia(coarse: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: coarse && query === TOUCH_COMPOSER_QUERY,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  portalRoot?.remove();
  root = null;
  container = null;
  portalRoot = null;
  vi.unstubAllGlobals();
  stubMatchMedia(false);
});
stubMatchMedia(false);
function draw(
  props: Partial<ComponentProps<typeof ChatEditor>>,
  language: WebShellLanguage,
): void {
  act(() =>
    root!.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <I18nProvider language={language}>
          <ChatEditor
            onSubmit={vi.fn()}
            commands={[]}
            showChatWidthToggle={false}
            currentMode="default"
            currentModel="qwen"
            {...props}
          />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    ),
  );
}
function render(
  props: Partial<ComponentProps<typeof ChatEditor>> = {},
  language: WebShellLanguage = 'en',
): HTMLDivElement {
  renderedProps = props;
  renderedLanguage = language;
  container = document.createElement('div');
  container.dataset.webShellRoot = '';
  portalRoot = document.createElement('div');
  portalRoot.dataset.webShellPortalRoot = '';
  document.body.append(container, portalRoot);
  root = createRoot(container);
  draw(props, language);
  return container;
}
function rerender(
  props: Partial<ComponentProps<typeof ChatEditor>> = {},
): void {
  renderedProps = { ...renderedProps, ...props };
  draw(renderedProps, renderedLanguage);
}
async function openAddMenu(): Promise<void> {
  const trigger = container!.querySelector(
    '[data-testid="composer-add-menu-trigger"]',
  ) as HTMLButtonElement;
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
    trigger.dispatchEvent(
      new MouseEvent('click', { bubbles: true, button: 0 }),
    );
  });
}
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
}
describe('ChatEditor shell mode visual state and entry', () => {
  it('enters shell mode from the desktop menu and renders an interactive machine chip', async () => {
    const view = render({
      visibleToolbarActions: ['addMenu', 'plan'],
      atWorkspaceCwd: '/repo/demo',
      btwEnabled: true,
      planMode: true,
      onTogglePlan: vi.fn(),
      shellModeEnabled: true,
    });
    expect(view.querySelector('[data-web-shell-shell-mode]')).toBeNull();
    await openAddMenu();
    expect(
      portalRoot!.querySelector('[data-testid="composer-add-menu-file"]'),
    ).not.toBeNull();
    expect(
      portalRoot!.querySelector('[data-testid="composer-add-menu-btw"]'),
    ).not.toBeNull();
    expect(
      portalRoot!.querySelector('[data-testid="composer-add-menu-plan"]'),
    ).not.toBeNull();
    const menuRow = portalRoot!.querySelector(
      '[data-testid="composer-add-menu-shell"]',
    ) as HTMLElement;
    expect(menuRow).not.toBeNull();
    expect(menuRow.getAttribute('aria-label')).toBe('Run command');
    expect(menuRow.textContent).toContain('Run a shell command directly');
    expect(menuRow.textContent).toContain('!');
    await act(async () => menuRow.click());
    await settle();
    expect(view.querySelector('[data-web-shell-shell-mode]')).not.toBeNull();
    const chip = view.querySelector('[data-web-shell-shell-mode-chip]')!;
    expect(chip).not.toBeNull();
    const exit = chip.querySelector(
      '[data-web-shell-shell-mode-exit]',
    ) as HTMLButtonElement;
    expect(exit).not.toBeNull();
    expect(exit.getAttribute('aria-label')).toBe('Shell: Exit shell mode');
    expect(exit.title).toContain('/repo/demo');
    expect(chip.textContent).toContain('!');
    expect(chip.textContent).toContain('Shell');
    expect(view.textContent).toContain('Esc / Backspace to exit');
    await openAddMenu();
    expect(
      portalRoot!.querySelector('[data-testid="composer-add-menu-file"]'),
    ).toBeNull();
    expect(
      portalRoot!.querySelector('[data-testid="composer-add-menu-btw"]'),
    ).toBeNull();
    expect(
      portalRoot!.querySelector('[data-testid="composer-add-menu-plan"]'),
    ).toBeNull();
    const activeRow = portalRoot!.querySelector(
      '[data-testid="composer-add-menu-shell"]',
    ) as HTMLElement;
    expect(activeRow.getAttribute('aria-label')).toBe('Exit shell mode');
    expect(activeRow.getAttribute('aria-checked')).toBe('true');
    await act(async () => exit.click());
    await settle();
    expect(view.querySelector('[data-web-shell-shell-mode-chip]')).toBeNull();
    expect(view.querySelector('[data-web-shell-shell-mode]')).toBeNull();
  });
  it('hides the shell menu entry and keeps bangs literal when the capability is off', async () => {
    const view = render({
      visibleToolbarActions: ['addMenu'],
      shellModeEnabled: false,
    });
    await openAddMenu();
    expect(
      portalRoot!.querySelector('[data-testid="composer-add-menu-shell"]'),
    ).toBeNull();
    expect(
      portalRoot!.querySelector('[data-testid="composer-add-menu-file"]'),
    ).not.toBeNull();
    expect(view.querySelector('[data-web-shell-shell-mode-chip]')).toBeNull();
    const editor = EditorView.findFromDOM(
      view.querySelector('.cm-content') as HTMLElement,
    )!;
    const selection = editor.state.selection.main;
    let handled = false;
    act(() => {
      handled = editor.state
        .facet(EditorView.inputHandler)
        .some((handler) =>
          handler(
            editor,
            selection.from,
            selection.to,
            '!',
            () => editor.state.update({ changes: { from: 0, insert: '!' } }),
            editor,
          ),
        );
    });
    expect(handled).toBe(false);
    expect(view.querySelector('[data-web-shell-shell-mode-chip]')).toBeNull();
  });
  it('announces the visible chip label in the exit accessible name across locales', async () => {
    stubMatchMedia(true);
    const view = render(
      { visibleToolbarActions: ['addMenu'], shellModeEnabled: true },
      'zh-CN',
    );
    await openAddMenu();
    const menuRow = portalRoot!.querySelector(
      '[data-testid="composer-add-menu-shell"]',
    ) as HTMLElement;
    await act(async () => menuRow.click());
    await settle();
    const exit = view.querySelector(
      '[data-web-shell-shell-mode-exit]',
    ) as HTMLButtonElement;
    expect(exit.getAttribute('aria-label')).toContain('Shell');
    expect(exit.getAttribute('aria-label')).toContain('退出命令模式');
  });
  it('hands focus back to the composer once after the focused chip unmounts', async () => {
    const view = render({
      sessionId: 'session-a',
      visibleToolbarActions: ['addMenu', 'approvalMode', 'model'],
      shellModeEnabled: true,
    });
    await openAddMenu();
    await act(async () =>
      (
        portalRoot!.querySelector(
          '[data-testid="composer-add-menu-shell"]',
        ) as HTMLElement
      ).click(),
    );
    await settle();
    const exit = view.querySelector(
      '[data-web-shell-shell-mode-exit]',
    ) as HTMLButtonElement;
    act(() => exit.focus());
    expect(document.activeElement).toBe(exit);
    await act(async () => {
      rerender({ sessionId: 'session-b' });
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    expect(view.querySelector('[data-web-shell-shell-mode-chip]')).toBeNull();
    const cm = view.querySelector('.cm-content') as HTMLElement;
    expect(cm).not.toBeNull();
    expect(
      cm === document.activeElement || cm.contains(document.activeElement),
    ).toBe(true);
    act(() => (document.activeElement as HTMLElement).blur());
    expect(document.activeElement).toBe(document.body);
    await openAddMenu();
    await act(async () =>
      (
        portalRoot!.querySelector(
          '[data-testid="composer-add-menu-shell"]',
        ) as HTMLElement
      ).click(),
    );
    await settle();
    const secondExit = view.querySelector(
      '[data-web-shell-shell-mode-exit]',
    ) as HTMLButtonElement;
    act(() => secondExit.focus());
    await act(async () => {
      rerender({ sessionId: 'session-c', disabled: true });
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    expect(view.querySelector('[data-web-shell-shell-mode-chip]')).toBeNull();
    const active = document.activeElement as HTMLElement | null;
    expect(active).not.toBeNull();
    expect(active).not.toBe(document.body);
    expect(
      cm === active ||
        cm.contains(active) ||
        active?.closest(
          '[data-web-shell-model-button], [data-web-shell-mode-button]',
        ) === null,
    ).toBe(false);
  });
  it('stacks the shell chip tooltip lines in one column body', async () => {
    const view = render({
      visibleToolbarActions: ['addMenu'],
      atWorkspaceCwd: '/repo/demo',
      shellModeEnabled: true,
    });
    await openAddMenu();
    await act(async () =>
      (
        portalRoot!.querySelector(
          '[data-testid="composer-add-menu-shell"]',
        ) as HTMLElement
      ).click(),
    );
    await settle();
    const exit = view.querySelector(
      '[data-web-shell-shell-mode-exit]',
    ) as HTMLButtonElement;
    act(() => exit.focus());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    const tooltip = portalRoot!.querySelector<HTMLElement>('[role="tooltip"]');
    expect(tooltip).not.toBeNull();
    const bodies = tooltip!.querySelectorAll<HTMLElement>(':scope > div');
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.children).toHaveLength(3);
    expect(bodies[0]!.textContent).toContain('Run a shell command directly');
    expect(bodies[0]!.textContent).toContain('/repo/demo');
    expect(bodies[0]!.textContent).toContain('Esc / Backspace to exit');
  });
  it('keeps shell mode exit and the shell marker in the expanded mobile editor', async () => {
    stubMatchMedia(true);
    const view = render({
      visibleToolbarActions: ['addMenu'],
      shellModeEnabled: true,
    });
    await openAddMenu();
    await act(async () =>
      (
        portalRoot!.querySelector(
          '[data-testid="composer-add-menu-shell"]',
        ) as HTMLElement
      ).click(),
    );
    await settle();
    expect(
      view.querySelector('[data-web-shell-shell-mode-chip]'),
    ).not.toBeNull();
    const expand = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find(
      (button) =>
        button.textContent === 'Expand editor' ||
        button.getAttribute('aria-label') === 'Expand editor',
    );
    expect(expand).toBeDefined();
    await act(async () => {
      expand!.click();
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    const dialog = document.querySelector(
      '[data-web-shell-expanded-editor]',
    ) as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.hasAttribute('data-web-shell-shell-mode')).toBe(true);
    const textarea = dialog.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Backspace',
          code: 'Backspace',
          bubbles: true,
          cancelable: true,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    expect(view.querySelector('[data-web-shell-shell-mode-chip]')).toBeNull();
  });
  it('defers expanded mobile IME composition until compositionend enters shell mode', async () => {
    stubMatchMedia(true);
    const view = render({
      visibleToolbarActions: ['addMenu'],
      shellModeEnabled: true,
    });
    const expand = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find(
      (button) =>
        button.textContent === 'Expand editor' ||
        button.getAttribute('aria-label') === 'Expand editor',
    );
    expect(expand).toBeDefined();
    await act(async () => {
      expand!.click();
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    const dialog = document.querySelector(
      '[data-web-shell-expanded-editor]',
    ) as HTMLElement;
    const textarea = dialog.querySelector('textarea') as HTMLTextAreaElement;
    const setValue = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!;
    await act(async () => {
      textarea.dispatchEvent(
        new CompositionEvent('compositionstart', { bubbles: true }),
      );
      setValue.call(textarea, '！');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(view.querySelector('[data-web-shell-shell-mode-chip]')).toBeNull();
    expect(textarea.value).toBe('！');
    expect(dialog.hasAttribute('data-web-shell-shell-mode')).toBe(false);
    const afterComposition = document.querySelector(
      '[data-web-shell-expanded-editor] textarea',
    ) as HTMLTextAreaElement;
    await act(async () => {
      afterComposition.dispatchEvent(
        new CompositionEvent('compositionend', { bubbles: true }),
      );
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    expect(
      document
        .querySelector('[data-web-shell-expanded-editor]')
        ?.hasAttribute('data-web-shell-shell-mode'),
    ).toBe(true);
    expect(
      view.querySelector('[data-web-shell-shell-mode-chip]'),
    ).not.toBeNull();
  });
  it('marks the mobile chip for 44px touch targeting', async () => {
    stubMatchMedia(true);
    const view = render({
      visibleToolbarActions: ['addMenu'],
      shellModeEnabled: true,
    });
    await openAddMenu();
    const menuRow = portalRoot!.querySelector(
      '[data-testid="composer-add-menu-shell"]',
    ) as HTMLElement;
    expect(menuRow).not.toBeNull();
    expect(menuRow.getAttribute('aria-label')).toBe('Run command');
    await act(async () => menuRow.click());
    await settle();
    const chip = view.querySelector('[data-web-shell-shell-mode-chip]')!;
    expect(chip).not.toBeNull();
    expect(chip.hasAttribute('data-web-shell-shell-mode-chip-mobile')).toBe(
      true,
    );
    expect(
      chip
        .querySelector('[data-web-shell-shell-mode-exit]')!
        .hasAttribute('data-mobile'),
    ).toBe(true);
    expect(chip.textContent).not.toContain('Esc / Backspace to exit');
  });
  it('hides the mobile drawer shell entry when the capability is off', async () => {
    stubMatchMedia(true);
    render({
      visibleToolbarActions: ['addMenu'],
      shellModeEnabled: false,
    });
    await openAddMenu();
    expect(
      portalRoot!.querySelector('[data-testid="composer-add-menu-shell"]'),
    ).toBeNull();
    expect(portalRoot!.textContent).toContain('Photos');
  });
  it('exits shell mode when Escape is pressed on the focused chip button', async () => {
    const view = render({
      visibleToolbarActions: ['addMenu'],
      shellModeEnabled: true,
    });
    await openAddMenu();
    await act(async () =>
      (
        portalRoot!.querySelector(
          '[data-testid="composer-add-menu-shell"]',
        ) as HTMLElement
      ).click(),
    );
    await settle();
    const exit = view.querySelector(
      '[data-web-shell-shell-mode-exit]',
    ) as HTMLButtonElement;
    act(() => exit.focus());
    let event!: KeyboardEvent;
    act(() => {
      event = new KeyboardEvent('keydown', {
        key: 'Escape',
        code: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      exit.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    await settle();
    expect(view.querySelector('[data-web-shell-shell-mode-chip]')).toBeNull();
  });
  it('keeps the chip focusable with aria-disabled when the composer is blocked', async () => {
    const view = render({
      sessionId: 'session-a',
      visibleToolbarActions: ['addMenu'],
      shellModeEnabled: true,
    });
    await openAddMenu();
    await act(async () =>
      (
        portalRoot!.querySelector(
          '[data-testid="composer-add-menu-shell"]',
        ) as HTMLElement
      ).click(),
    );
    await settle();
    await act(async () => {
      rerender({ disabled: true });
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    const exit = view.querySelector(
      '[data-web-shell-shell-mode-exit]',
    ) as HTMLButtonElement;
    expect(exit).not.toBeNull();
    expect(exit.getAttribute('aria-disabled')).toBe('true');
    expect(exit.disabled).toBe(false);
    await act(async () => exit.click());
    await settle();
    expect(
      view.querySelector('[data-web-shell-shell-mode-chip]'),
    ).not.toBeNull();
    let escape: KeyboardEvent | undefined;
    await act(async () => {
      exit.focus();
      escape = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      exit.dispatchEvent(escape);
    });
    expect(escape?.defaultPrevented).toBe(true);
    expect(
      view.querySelector('[data-web-shell-shell-mode-chip]'),
    ).not.toBeNull();
  });
});
