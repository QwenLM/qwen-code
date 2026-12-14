// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import { TOUCH_COMPOSER_QUERY } from '../hooks/useIsTouchComposer';
import { WebShellPortalRootContext } from '../portalRoot';
import { ChatEditor } from './ChatEditor';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let portalRoot: HTMLDivElement | null = null;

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

function render(
  props: Partial<ComponentProps<typeof ChatEditor>> = {},
): HTMLDivElement {
  container = document.createElement('div');
  container.dataset.webShellRoot = '';
  portalRoot = document.createElement('div');
  portalRoot.dataset.webShellPortalRoot = '';
  document.body.append(container, portalRoot);
  root = createRoot(container);
  act(() =>
    root!.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <I18nProvider language="en">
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
  return container;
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
      visibleToolbarActions: ['addMenu'],
      atWorkspaceCwd: '/repo/demo',
      btwEnabled: true,
      planMode: true,
      onTogglePlan: vi.fn(),
      shellModeEnabled: true,
    });
    expect(view.querySelector('[data-web-shell-shell-mode]')).toBeNull();

    await openAddMenu();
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
    expect(exit.getAttribute('aria-label')).toBe('Exit shell mode');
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
  });
});
