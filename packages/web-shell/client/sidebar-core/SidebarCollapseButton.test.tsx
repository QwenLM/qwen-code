// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import {
  SidebarCollapseButton,
  type SidebarCollapseButtonProps,
} from './SidebarCollapseButton';

let root: Root | undefined;
let host: HTMLDivElement | undefined;

function mount(props: Partial<SidebarCollapseButtonProps> = {}) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const resolved: SidebarCollapseButtonProps = {
    railLayout: false,
    navigationExpanded: true,
    onCollapsedChange: () => {},
    ...props,
  };
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <SidebarCollapseButton {...resolved} />
      </I18nProvider>,
    );
  });
  return host!.querySelector('button')!;
}

function click(button: HTMLButtonElement) {
  act(() => {
    button.click();
  });
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  host?.remove();
  host = undefined;
});

describe('SidebarCollapseButton', () => {
  it('collapses an expanded docked sidebar', () => {
    const onCollapsedChange = vi.fn();
    const button = mount({ onCollapsedChange });
    expect(button.hasAttribute('data-web-shell-sidebar-collapse')).toBe(true);
    expect(button.getAttribute('aria-label')).toBe('Collapse');
    click(button);
    expect(onCollapsedChange).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('expands a collapsed docked sidebar', () => {
    const onCollapsedChange = vi.fn();
    const button = mount({ navigationExpanded: false, onCollapsedChange });
    expect(button.getAttribute('aria-label')).toBe('Expand');
    click(button);
    expect(onCollapsedChange).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('closes the mobile drawer instead of touching the collapse preference', () => {
    const onCollapsedChange = vi.fn();
    const onMobileClose = vi.fn();
    const button = mount({
      mobileOpen: true,
      navigationExpanded: false,
      onCollapsedChange,
      onMobileClose,
    });
    click(button);
    expect(onMobileClose).toHaveBeenCalledTimes(1);
    expect(onCollapsedChange).not.toHaveBeenCalled();
  });

  it('drops the tooltip in rail layout but keeps the accessible name', () => {
    const button = mount({ railLayout: true, navigationExpanded: false });
    expect(button.getAttribute('title')).toBeNull();
    expect(button.getAttribute('aria-label')).toBe('Expand');
  });

  it('renders top-row marker and tooltip when topRow is enabled', () => {
    const onCollapsedChange = vi.fn();
    const button = mount({
      topRow: true,
      railLayout: true,
      navigationExpanded: true,
      onCollapsedChange,
    });
    expect(button.hasAttribute('data-web-shell-sidebar-top-collapse')).toBe(
      true,
    );
    expect(button.hasAttribute('data-web-shell-sidebar-collapse')).toBe(false);
    expect(button.getAttribute('title')).toBe('Collapse');
    expect(button.getAttribute('aria-label')).toBe('Collapse');
    click(button);
    expect(onCollapsedChange).toHaveBeenCalledExactlyOnceWith(true);
  });
});
