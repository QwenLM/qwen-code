// @vitest-environment jsdom
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import styles from '../components/sidebar/WebShellSidebar.module.css';
import { SidebarShell, type SidebarShellProps } from './SidebarShell';

let root: Root | undefined;
let host: HTMLDivElement | undefined;

function mount(props: Partial<SidebarShellProps> = {}) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const resolved: SidebarShellProps = {
    railLayout: false,
    collapsed: false,
    withVersion: false,
    isResizing: false,
    narrow: false,
    ultraNarrow: false,
    actionSheet: false,
    width: 300,
    minWidth: 220,
    onResizePointerDown: () => {},
    ...props,
  };
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <SidebarShell {...resolved}>
          <div data-testid="content" />
        </SidebarShell>
      </I18nProvider>,
    );
  });
  return host;
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  host?.remove();
  host = undefined;
});

describe('SidebarShell', () => {
  it('paints the frame, width variables, and responsive attributes', () => {
    const ref = createRef<HTMLElement>();
    mount({
      asideRef: ref,
      containerWidth: 700,
      narrow: true,
      ultraNarrow: true,
      actionSheet: true,
      withVersion: true,
    });
    const aside = host!.querySelector('aside')!;
    expect(ref.current).toBe(aside);
    expect(aside.getAttribute('aria-label')).toBeTruthy();
    expect(aside.classList.contains(styles.sidebar)).toBe(true);
    expect(aside.classList.contains(styles.withVersion)).toBe(true);
    expect(aside.hasAttribute('data-compact')).toBe(true);
    expect(aside.hasAttribute('data-narrow')).toBe(true);
    expect(aside.hasAttribute('data-ultra-narrow')).toBe(true);
    expect(aside.hasAttribute('data-action-sheet')).toBe(true);
    expect(aside.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
      '300px',
    );
    expect(
      aside.style.getPropertyValue('--web-shell-sidebar-container-width'),
    ).toBe('700px');
    expect(aside.style.getPropertyValue('--web-shell-sidebar-min-width')).toBe(
      '220px',
    );
    expect(host!.querySelector('[data-testid="content"]')).not.toBeNull();
    const handle = aside.querySelector('[role="separator"]')!;
    expect(handle.getAttribute('aria-orientation')).toBe('vertical');
    expect(handle.classList.contains(styles.resizeHandle)).toBe(true);
    expect(host!.querySelector(`.${styles.touchGrip}`)).not.toBeNull();
  });

  it('omits compact/narrow attributes when the host does not flag them', () => {
    mount({ containerWidth: 1200 });
    const aside = host!.querySelector('aside')!;
    expect(aside.hasAttribute('data-compact')).toBe(false);
    expect(aside.hasAttribute('data-narrow')).toBe(false);
    expect(aside.hasAttribute('data-ultra-narrow')).toBe(false);
    expect(aside.hasAttribute('data-action-sheet')).toBe(false);
    expect(
      aside.style.getPropertyValue('--web-shell-sidebar-container-width'),
    ).toBe('1200px');
  });

  it('applies rail, collapsed, resizing, and mobile classes from props', () => {
    mount({
      railLayout: true,
      collapsed: true,
      isResizing: true,
      mobileOpen: true,
      withVersion: true,
    });
    const aside = host!.querySelector('aside')!;
    expect(aside.classList.contains(styles.railLayout)).toBe(true);
    expect(aside.classList.contains(styles.collapsed)).toBe(true);
    expect(aside.classList.contains(styles.resizing)).toBe(true);
    expect(aside.classList.contains(styles.mobileOpen)).toBe(true);
    // The version row reservation is plain-layout only.
    expect(aside.classList.contains(styles.withVersion)).toBe(false);
  });

  it('routes both resize surfaces to the same pointer handler', () => {
    const onResizePointerDown = vi.fn();
    mount({ onResizePointerDown });
    const aside = host!.querySelector('aside')!;
    const handle = aside.querySelector('[role="separator"]')!;
    const grip = host!.querySelector(`.${styles.touchGrip}`)!;
    act(() => {
      handle.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, clientX: 10 }),
      );
      grip.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, clientX: 10 }),
      );
    });
    expect(onResizePointerDown).toHaveBeenCalledTimes(2);
  });
});
