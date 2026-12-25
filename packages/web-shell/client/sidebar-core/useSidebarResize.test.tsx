// @vitest-environment jsdom
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import { installSidebarDomShims } from '../test/sidebarHarness';
import styles from '../components/sidebar/WebShellSidebar.module.css';
import {
  useSidebarResize,
  type SidebarResizeState,
  type UseSidebarResizeOptions,
} from './useSidebarResize';
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_RAIL_WIDTH,
  SIDEBAR_WIDTH_STORAGE_KEY,
  getSidebarMaxWidth,
} from './sidebarWidth';

installSidebarDomShims();

let latest: SidebarResizeState;

function Harness({
  options,
}: {
  options: Omit<UseSidebarResizeOptions, 'sidebarRef'>;
}) {
  const sidebarRef = useRef<HTMLElement>(null);
  const state = useSidebarResize({ sidebarRef, ...options });
  latest = state;
  return (
    <>
      <aside ref={sidebarRef} data-testid="sidebar" />
      <div data-testid="handle" onPointerDown={state.startResize} />
    </>
  );
}

let root: Root | undefined;
let host: HTMLDivElement | undefined;

function mount(
  options: Partial<Omit<UseSidebarResizeOptions, 'sidebarRef'>> = {},
  language: WebShellLanguage = 'en',
) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const resolved: Omit<UseSidebarResizeOptions, 'sidebarRef'> = {
    railLayout: false,
    collapsed: false,
    onCollapsedChange: () => {},
    ...options,
  };
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <Harness options={resolved} />
      </I18nProvider>,
    );
  });
}

function handle(): HTMLElement {
  return host!.querySelector('[data-testid="handle"]')!;
}

function sidebar(): HTMLElement {
  return host!.querySelector('[data-testid="sidebar"]')!;
}

function pointer(type: string, clientX: number, target: EventTarget = window) {
  act(() => {
    target.dispatchEvent(
      new PointerEvent(type, { bubbles: true, clientX, button: 0 }),
    );
  });
}

const originalInnerWidth = window.innerWidth;

beforeEach(() => {
  window.localStorage.clear();
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    value: originalInnerWidth,
  });
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  host?.remove();
  host = undefined;
  window.localStorage.clear();
  document.body.style.cursor = '';
  document.body.style.userSelect = '';
});

describe('useSidebarResize', () => {
  it('drags wider, persists on release, and restores the body cursor', () => {
    mount();
    expect(latest.sidebarWidth).toBe(SIDEBAR_DEFAULT_WIDTH);
    pointer('pointerdown', 300, handle());
    expect(latest.isResizing).toBe(true);
    expect(sidebar().classList.contains(styles.resizing)).toBe(true);
    expect(document.body.style.cursor).toBe('col-resize');
    pointer('pointermove', 350);
    expect(latest.sidebarWidth).toBe(350);
    pointer('pointerup', 350);
    expect(latest.isResizing).toBe(false);
    expect(sidebar().classList.contains(styles.resizing)).toBe(false);
    expect(document.body.style.cursor).toBe('');
    expect(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe('350');
  });

  it('collapses by drag below the threshold and restores the state width', () => {
    const onCollapsedChange = vi.fn();
    mount({ onCollapsedChange });
    pointer('pointerdown', 300, handle());
    pointer('pointermove', 100);
    expect(onCollapsedChange).toHaveBeenCalledExactlyOnceWith(true);
    expect(latest.sidebarWidth).toBe(SIDEBAR_DEFAULT_WIDTH);
    expect(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe('300');
    expect(latest.isResizing).toBe(false);
    // Listeners are gone: a later move must not resize.
    pointer('pointermove', 500);
    expect(latest.sidebarWidth).toBe(SIDEBAR_DEFAULT_WIDTH);
  });

  it('treats a press-release without movement as a click, not a drag', () => {
    const onCollapsedChange = vi.fn();
    mount({ onCollapsedChange });
    pointer('pointerdown', 300, handle());
    pointer('pointerup', 300);
    expect(onCollapsedChange).not.toHaveBeenCalled();
    expect(latest.sidebarWidth).toBe(SIDEBAR_DEFAULT_WIDTH);
    expect(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBeNull();
  });

  it('restores the pre-drag width on pointercancel without persisting', () => {
    mount();
    pointer('pointerdown', 300, handle());
    pointer('pointermove', 380);
    expect(latest.sidebarWidth).toBe(380);
    pointer('pointercancel', 380);
    expect(latest.sidebarWidth).toBe(SIDEBAR_DEFAULT_WIDTH);
    expect(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBeNull();
    expect(latest.isResizing).toBe(false);
  });

  it('ignores drag starts while collapsed or while the mobile drawer is open', () => {
    for (const guard of [{ collapsed: true }, { mobileOpen: true }]) {
      mount(guard);
      pointer('pointerdown', 300, handle());
      expect(latest.isResizing).toBe(false);
      expect(document.body.style.cursor).toBe('');
      pointer('pointermove', 500);
      expect(latest.sidebarWidth).toBe(SIDEBAR_DEFAULT_WIDTH);
      act(() => root!.unmount());
      root = undefined;
      host?.remove();
      host = undefined;
    }
  });

  it('mirrors the drag direction in RTL', () => {
    mount({}, 'ar');
    pointer('pointerdown', 300, handle());
    pointer('pointermove', 250);
    expect(latest.sidebarWidth).toBe(350);
    pointer('pointerup', 250);
    expect(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe('350');
  });

  it('re-clamps the stored width when the window shrinks', () => {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, '2000');
    mount();
    expect(latest.sidebarWidth).toBe(getSidebarMaxWidth());
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 600,
    });
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(latest.sidebarWidth).toBe(420);
  });

  it('adds the rail width to the default and minimum in rail layout', () => {
    mount({ railLayout: true });
    expect(latest.sidebarWidth).toBe(
      SIDEBAR_DEFAULT_WIDTH + SIDEBAR_RAIL_WIDTH,
    );
    expect(latest.sidebarMinWidth).toBe(SIDEBAR_MIN_WIDTH + SIDEBAR_RAIL_WIDTH);
  });

  it('keeps the window-scoped preference when a narrow container caps the drag', () => {
    mount({ containerWidth: 500 });
    pointer('pointerdown', 300, handle());
    pointer('pointermove', 400);
    // The visible edge clamps to half the container…
    expect(latest.sidebarWidth).toBe(250);
    pointer('pointerup', 400);
    // …but the persisted preference keeps the pre-drag width.
    expect(latest.sidebarWidth).toBe(SIDEBAR_DEFAULT_WIDTH);
    expect(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe('300');
  });
});
