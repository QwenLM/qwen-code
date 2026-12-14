// @vitest-environment jsdom
import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import {
  MANAGED_ESC_CANCEL_CONFIRM_WINDOW_MS,
  useManagedEscapeCancel,
} from './use-managed-escape-cancel';

function fireKey(
  target: EventTarget,
  key: string,
  init: KeyboardEventInit = {},
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

describe('useManagedEscapeCancel', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('requires two Escape presses within the confirmation window and disarms on timeout or other keys', () => {
    vi.useFakeTimers();
    const page = document.createElement('div');
    document.body.appendChild(page);
    const onCancel = vi.fn();

    const { result } = renderHook(() =>
      useManagedEscapeCancel({
        canCancel: true,
        blocked: false,
        sessionKey: 'p:s1',
        pageRef: { current: page },
        onCancel,
      }),
    );

    expect(result.current).toBe(false);

    // First Escape arms without cancelling.
    act(() => {
      fireKey(page, 'Escape');
    });
    expect(result.current).toBe(true);
    expect(onCancel).not.toHaveBeenCalled();

    // Pressing any non-Escape key disarms.
    act(() => {
      fireKey(page, 'a');
    });
    expect(result.current).toBe(false);
    expect(onCancel).not.toHaveBeenCalled();

    // Arm again and let the window expire.
    act(() => {
      fireKey(page, 'Escape');
    });
    expect(result.current).toBe(true);
    act(() => {
      vi.advanceTimersByTime(MANAGED_ESC_CANCEL_CONFIRM_WINDOW_MS + 10);
    });
    expect(result.current).toBe(false);
    expect(onCancel).not.toHaveBeenCalled();

    // Two Escapes inside the window cancel once and disarm.
    act(() => {
      fireKey(page, 'Escape');
      fireKey(page, 'Escape');
    });
    expect(onCancel).toHaveBeenCalledOnce();
    expect(result.current).toBe(false);
  });

  it('ignores IME composition, terminal targets, dialogs, sidebar shells, and open modals', () => {
    const page = document.createElement('div');
    const terminal = document.createElement('div');
    terminal.setAttribute('data-web-terminal', '');
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const sidebar = document.createElement('div');
    sidebar.setAttribute('data-sidebar-shell', '');
    page.append(terminal, dialog, sidebar);
    document.body.appendChild(page);
    const onCancel = vi.fn();

    const { result, unmount } = renderHook(() =>
      useManagedEscapeCancel({
        canCancel: true,
        blocked: false,
        sessionKey: 'p:s1',
        pageRef: { current: page },
        onCancel,
      }),
    );

    act(() => {
      fireKey(page, 'Escape', { isComposing: true });
      fireKey(page, 'Escape', { keyCode: 229 });
      fireKey(terminal, 'Escape');
      fireKey(terminal, 'Escape');
      fireKey(dialog, 'Escape');
      fireKey(dialog, 'Escape');
      fireKey(sidebar, 'Escape');
      fireKey(sidebar, 'Escape');
    });
    expect(result.current).toBe(false);
    expect(onCancel).not.toHaveBeenCalled();

    // An open modal overlay blocks Escape even when focus lands on document.body.
    dialog.setAttribute('data-state', 'open');
    act(() => {
      fireKey(document.body, 'Escape');
      fireKey(document.body, 'Escape');
    });
    expect(result.current).toBe(false);
    expect(onCancel).not.toHaveBeenCalled();

    // Removing the open state restores two-press Escape.
    dialog.removeAttribute('data-state');
    act(() => {
      fireKey(document.body, 'Escape');
      fireKey(document.body, 'Escape');
    });
    expect(onCancel).toHaveBeenCalledOnce();

    unmount();

    // A Radix drawer content open inside a shadow root also blocks Escape.
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const shadowPage = document.createElement('div');
    const drawer = document.createElement('div');
    drawer.setAttribute('data-slot', 'drawer-content');
    drawer.setAttribute('data-state', 'open');
    shadow.append(shadowPage, drawer);
    document.body.appendChild(host);
    const onShadowCancel = vi.fn();
    const shadowHook = renderHook(() =>
      useManagedEscapeCancel({
        canCancel: true,
        blocked: false,
        sessionKey: 'p:s2',
        pageRef: { current: shadowPage },
        onCancel: onShadowCancel,
      }),
    );
    act(() => {
      fireKey(document.body, 'Escape');
      fireKey(document.body, 'Escape');
    });
    expect(shadowHook.result.current).toBe(false);
    expect(onShadowCancel).not.toHaveBeenCalled();
    drawer.setAttribute('data-state', 'closed');
    act(() => {
      fireKey(document.body, 'Escape');
      fireKey(document.body, 'Escape');
    });
    expect(onShadowCancel).toHaveBeenCalledOnce();

    // A Radix popover/select/dropdown open outside the shadow root also blocks
    // Escape and disarms any earlier half-armed confirmation.
    drawer.setAttribute('role', 'dialog');
    drawer.removeAttribute('data-slot');
    drawer.removeAttribute('data-state');
    shadowHook.unmount();
    const onPopoverCancel = vi.fn();
    const { result: popoverArmed, unmount: unmountPopover } = renderHook(() =>
      useManagedEscapeCancel({
        canCancel: true,
        blocked: false,
        sessionKey: 'p:s3',
        pageRef: { current: page },
        onCancel: onPopoverCancel,
      }),
    );
    act(() => {
      fireKey(page, 'Escape');
    });
    expect(popoverArmed.current).toBe(true);
    const dropdown = document.createElement('div');
    dropdown.setAttribute('data-slot', 'dropdown-menu-content');
    dropdown.setAttribute('data-state', 'open');
    document.body.appendChild(dropdown);
    act(() => {
      fireKey(document.body, 'Escape');
    });
    expect(popoverArmed.current).toBe(false);
    expect(onPopoverCancel).not.toHaveBeenCalled();
    dropdown.removeAttribute('data-state');
    unmountPopover();
  });

  it('resets an armed confirmation when switching sessions or losing cancel authority', () => {
    const page = document.createElement('div');
    document.body.appendChild(page);
    const onCancel = vi.fn();

    const { result, rerender } = renderHook(
      ({ canCancel, sessionKey }) =>
        useManagedEscapeCancel({
          canCancel,
          blocked: false,
          sessionKey,
          pageRef: { current: page },
          onCancel,
        }),
      { initialProps: { canCancel: true, sessionKey: 'p:s1' } },
    );

    act(() => {
      fireKey(page, 'Escape');
    });
    expect(result.current).toBe(true);

    rerender({ canCancel: true, sessionKey: 'p:s2' });
    expect(result.current).toBe(false);

    act(() => {
      fireKey(page, 'Escape');
    });
    expect(result.current).toBe(true);

    rerender({ canCancel: false, sessionKey: 'p:s2' });
    expect(result.current).toBe(false);
  });
});
