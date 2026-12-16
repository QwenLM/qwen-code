/**
 * @vitest-environment jsdom
 */
import { createElement, type MouseEvent as ReactMouseEvent } from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { TOAST_REQUEST_EVENT } from '../components/ToastHost';
import { WebShellPortalRootContext } from '../portalRoot';
import { useExternalLinkOpener } from './useExternalLinkOpener';

type TauriWindow = { __TAURI__?: { core?: { invoke?: unknown } } };

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function TestLink({ url, onOpened }: { url?: string; onOpened?: () => void }) {
  const openExternalLink = useExternalLinkOpener();
  return createElement(
    'a',
    {
      href: url,
      target: '_blank',
      rel: 'noreferrer',
      onClick: (event: ReactMouseEvent<HTMLAnchorElement>) =>
        openExternalLink(event, url, { onOpened }),
    },
    'link',
  );
}

describe('useExternalLinkOpener', () => {
  let container: HTMLDivElement;
  let unmount: () => void;

  function render(url?: string, onOpened?: () => void): HTMLAnchorElement {
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        createElement(
          I18nProvider,
          { language: 'en' },
          createElement(TestLink, { url, onOpened }),
        ),
      );
    });
    unmount = () => {
      act(() => root.unmount());
      container.remove();
    };
    return container.querySelector('a')!;
  }

  function click(anchor: HTMLAnchorElement): MouseEvent {
    const event = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      button: 0,
    });
    act(() => {
      anchor.dispatchEvent(event);
    });
    return event;
  }

  afterEach(() => {
    delete (window as TauriWindow).__TAURI__;
    vi.restoreAllMocks();
    if (unmount) unmount();
  });

  it('opens external links through the desktop opener', () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as TauriWindow).__TAURI__ = { core: { invoke } };
    const anchor = render('https://github.com/QwenLM/qwen-code/issues/9108');
    const event = click(anchor);
    expect(event.defaultPrevented).toBe(true);
    expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
      url: 'https://github.com/QwenLM/qwen-code/issues/9108',
    });
  });

  it('normalizes mixed-case schemes before invoking the opener', () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as TauriWindow).__TAURI__ = { core: { invoke } };
    const anchor = render('HTTPS://github.com/QwenLM/qwen-code');
    const event = click(anchor);
    expect(event.defaultPrevented).toBe(true);
    expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
      url: 'https://github.com/QwenLM/qwen-code',
    });
  });

  it('leaves non-opener hrefs to native anchor behavior', () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as TauriWindow).__TAURI__ = { core: { invoke } };
    const anchor = render('#fragment');
    const event = click(anchor);
    expect(event.defaultPrevented).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('keeps native anchor behavior in plain browsers', () => {
    const anchor = render('https://github.com/QwenLM/qwen-code');
    const event = click(anchor);
    expect(event.defaultPrevented).toBe(false);
  });

  it('surfaces opener failures as error toasts', async () => {
    const invoke = vi.fn().mockRejectedValue(new Error('ForbiddenUrl'));
    (window as TauriWindow).__TAURI__ = { core: { invoke } };
    const toasts: Array<{ tone?: string; message?: string }> = [];
    const listener = (event: Event) => {
      toasts.push((event as CustomEvent).detail);
    };
    window.addEventListener(TOAST_REQUEST_EVENT, listener);
    try {
      const anchor = render('https://github.com/QwenLM/qwen-code');
      click(anchor);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(toasts).toHaveLength(1);
      expect(toasts[0].tone).toBe('error');
      expect(toasts[0].message).toContain('Could not open link');
    } finally {
      window.removeEventListener(TOAST_REQUEST_EVENT, listener);
    }
  });

  it('scopes the failure toast to its shell when several are mounted (F1)', async () => {
    const invoke = vi.fn().mockRejectedValue(new Error('ForbiddenUrl'));
    (window as TauriWindow).__TAURI__ = { core: { invoke } };
    // Two shell roots: the single-root fallback cannot mask a missing scope.
    const shellA = document.createElement('div');
    shellA.setAttribute('data-web-shell-root', '');
    const shellB = document.createElement('div');
    shellB.setAttribute('data-web-shell-root', '');
    document.body.append(shellA, shellB);
    const seenA: unknown[] = [];
    const seenB: unknown[] = [];
    const listenerA = (event: Event) =>
      seenA.push((event as CustomEvent).detail);
    const listenerB = (event: Event) =>
      seenB.push((event as CustomEvent).detail);
    shellA.addEventListener(TOAST_REQUEST_EVENT, listenerA);
    shellB.addEventListener(TOAST_REQUEST_EVENT, listenerB);
    try {
      container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      act(() => {
        root.render(
          createElement(
            I18nProvider,
            { language: 'en' },
            createElement(
              WebShellPortalRootContext.Provider,
              { value: shellA },
              createElement(TestLink, {
                url: 'https://github.com/QwenLM/qwen-code',
              }),
            ),
          ),
        );
      });
      unmount = () => {
        act(() => root.unmount());
        container.remove();
      };
      click(container.querySelector('a')!);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(seenA).toHaveLength(1);
      expect(seenB).toHaveLength(0);
    } finally {
      shellA.removeEventListener(TOAST_REQUEST_EVENT, listenerA);
      shellB.removeEventListener(TOAST_REQUEST_EVENT, listenerB);
      shellA.remove();
      shellB.remove();
    }
  });
  it('runs onOpened only after the desktop open resolves, never on failure', async () => {
    const opened = vi.fn();
    let resolveOpen: (() => void) | undefined;
    const invoke = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveOpen = () => resolve();
        }),
    );
    (window as TauriWindow).__TAURI__ = { core: { invoke } };
    const anchor = render('https://github.com/QwenLM/qwen-code', opened);
    click(anchor);
    // The open is still in flight: a caller must not treat the click as done.
    expect(opened).not.toHaveBeenCalled();
    await act(async () => {
      resolveOpen?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it('never runs onOpened when the desktop open rejects', async () => {
    const opened = vi.fn();
    const invoke = vi.fn().mockRejectedValue(new Error('ForbiddenUrl'));
    (window as TauriWindow).__TAURI__ = { core: { invoke } };
    const anchor = render('https://github.com/QwenLM/qwen-code', opened);
    click(anchor);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(opened).not.toHaveBeenCalled();
  });
});
