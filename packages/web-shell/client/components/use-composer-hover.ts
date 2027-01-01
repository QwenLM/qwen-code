/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
} from 'react';

import type { WebShellModelPickerContext } from '../model-picker';

export function useComposerHover(
  blocked: boolean,
  scope: Omit<WebShellModelPickerContext, 'overlayContainer'>,
) {
  const [pinned, setPinned] = useState(false);
  const [preview, setPreview] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const passive = useRef(false);
  const hoverDismissed = useRef(false);
  const hoverCapability = useRef<MediaQueryList | null>(null);
  const cancel = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
  }, []);
  const dismiss = useCallback(() => {
    cancel();
    setPreview(false);
  }, [cancel]);
  const setModelDropdownOpen = useCallback(
    (open: boolean) => {
      cancel();
      if (open) passive.current = false;
      hoverDismissed.current = !open;
      setPreview(false);
      setPinned(open);
    },
    [cancel],
  );
  const closePickers = useCallback(() => {
    dismiss();
    setPinned(false);
  }, [dismiss]);

  useLayoutEffect(() => {
    dismiss();
    if (blocked || pinned) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && timer.current !== undefined) {
        hoverDismissed.current = true;
        cancel();
      }
    };
    window.addEventListener('keydown', escape, true);
    window.addEventListener('blur', dismiss);
    return () => {
      cancel();
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('blur', dismiss);
    };
  }, [
    blocked,
    scope.sessionId,
    scope.workspaceId,
    scope.workspaceCwd,
    scope.daemonBaseUrl,
    pinned,
    cancel,
    dismiss,
  ]);

  const active = preview && !blocked;
  function leave() {
    cancel();
    if (preview) timer.current = window.setTimeout(dismiss, 300);
  }
  function keep() {
    if (active) setModelDropdownOpen(true);
  }

  const model = {
    active,
    open: active || pinned,
    trigger: {
      onPointerEnter() {
        hoverDismissed.current = false;
      },
      onPointerMove(event: PointerEvent<HTMLButtonElement>) {
        if (
          blocked ||
          pinned ||
          hoverDismissed.current ||
          event.pointerType !== 'mouse' ||
          event.buttons
        )
          return;
        hoverCapability.current ??= window.matchMedia(
          '(hover: hover) and (pointer: fine)',
        );
        if (!hoverCapability.current.matches) return;
        cancel();
        if (active) return;
        const button = event.currentTarget;
        timer.current = window.setTimeout(() => {
          timer.current = undefined;
          if (
            !button.isConnected ||
            button.disabled ||
            !button.getClientRects().length
          ) {
            dismiss();
            return;
          }
          passive.current = true;
          setPreview(true);
        }, 180);
      },
      onPointerLeave: leave,
      onPointerDownCapture: cancel,
    },
    pinOnClick(event: MouseEvent<HTMLButtonElement>) {
      if (!active) return false;
      event.preventDefault();
      event.stopPropagation();
      keep();
      // Pinning an already mounted preview skips Radix's open autofocus.
      const trigger = event.currentTarget;
      const id = trigger.getAttribute('aria-controls');
      const panel =
        id &&
        (trigger.getRootNode() as Document | ShadowRoot).getElementById(id);
      if (panel) {
        const target = panel.querySelector<HTMLElement>('input[type="search"]');
        (target ?? panel).focus({ preventScroll: true });
      }
      return true;
    },
    content: {
      onPointerEnter: active ? cancel : undefined,
      onPointerLeave: active ? leave : undefined,
      onPointerDownCapture: keep,
      onFocusCapture: keep,
    },
    // Radix restores focus after the exit animation, when preview has already cleared.
    passiveClose(event: Event) {
      if (!passive.current) return false;
      event.preventDefault();
      return true;
    },
  };

  return {
    hover: { model },
    modelDropdownOpen: model.open,
    closePickers,
    setModelDropdownOpen,
  };
}

export type ComposerHoverContent = ReturnType<
  typeof useComposerHover
>['hover']['model']['content'];

export function revealDesktopModel(panel: HTMLElement): boolean {
  const list = panel.querySelector<HTMLElement>('[data-desktop-model-list]');
  const row = list?.querySelector<HTMLElement>(
    '[data-model-id][aria-pressed="true"]',
  );
  if (!row || !list) return false;
  const bounds = list.getBoundingClientRect();
  const selected = row.getBoundingClientRect();
  const boundsHeight = bounds.bottom - bounds.top;
  const selectedHeight = selected.bottom - selected.top;
  if (boundsHeight <= 0 || selectedHeight <= 0) return false;
  if (selected.top < bounds.top || selected.bottom > bounds.bottom) {
    const scale = list.clientHeight > 0 ? boundsHeight / list.clientHeight : 1;
    const offsetTop = (selected.top - bounds.top) / scale;
    const rowHeight = selectedHeight / scale;
    const viewHeight = list.clientHeight > 0 ? list.clientHeight : boundsHeight;
    list.scrollTop += offsetTop - (viewHeight - rowHeight) / 2;
    return true;
  }
  return false;
}

export function useDesktopModelReveal(
  panel: HTMLElement | null,
  enabled: boolean,
) {
  useLayoutEffect(() => {
    if (!panel || !enabled) return;
    const list = panel.querySelector<HTMLElement>('[data-desktop-model-list]');
    if (!list) return;

    let stopped = false;
    let rafId: number | undefined;
    let observer: MutationObserver | undefined;

    revealDesktopModel(panel);
    let expectedScrollTop = list.scrollTop;

    const stop = () => {
      if (stopped) return;
      stopped = true;
      observer?.disconnect();
      observer = undefined;
      if (rafId !== undefined) {
        window.cancelAnimationFrame(rafId);
        rafId = undefined;
      }
      list.removeEventListener('wheel', stop);
      list.removeEventListener('pointerdown', stop);
      list.removeEventListener('touchstart', stop);
      list.removeEventListener('keydown', stop);
      panel.removeEventListener('input', stop, true);
    };

    const recheck = () => {
      if (stopped || !panel.isConnected || !list.isConnected) {
        stop();
        return;
      }
      const search = panel.querySelector<HTMLInputElement>(
        'input[type="search"]',
      );
      if (search?.value || Math.abs(list.scrollTop - expectedScrollTop) > 1) {
        stop();
        return;
      }
      if (revealDesktopModel(panel)) {
        expectedScrollTop = list.scrollTop;
      }
    };

    const scheduleFinalCheck = () => {
      if (stopped || rafId !== undefined) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = undefined;
        recheck();
        stop();
      });
    };

    list.addEventListener('wheel', stop, { passive: true });
    list.addEventListener('pointerdown', stop, { passive: true });
    list.addEventListener('touchstart', stop, { passive: true });
    list.addEventListener('keydown', stop);
    panel.addEventListener('input', stop, true);

    const wrapper = panel.closest<HTMLElement>(
      '[data-radix-popper-content-wrapper]',
    );
    const hasAvailableHeight = () =>
      Boolean(
        wrapper?.style
          .getPropertyValue('--radix-popper-available-height')
          .trim(),
      );

    if (!wrapper || hasAvailableHeight()) {
      scheduleFinalCheck();
    } else {
      // Radix writes --radix-popper-available-height asynchronously after mount,
      // which can shrink the list below its 420px mount fallback and clip a row
      // that appeared visible (or was centered for 420px) on the first frame.
      observer = new MutationObserver(() => {
        if (!hasAvailableHeight()) return;
        recheck();
        scheduleFinalCheck();
      });
      observer.observe(wrapper, {
        attributes: true,
        attributeFilter: ['style'],
      });
    }

    return stop;
  }, [panel, enabled]);
}
