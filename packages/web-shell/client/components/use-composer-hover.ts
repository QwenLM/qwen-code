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
  const cancel = useCallback(() => window.clearTimeout(timer.current), []);
  const dismiss = useCallback(() => {
    cancel();
    setPreview(false);
  }, [cancel]);
  const setModelDropdownOpen = useCallback(
    (open: boolean) => {
      cancel();
      if (open) passive.current = false;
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
      if (event.key === 'Escape') cancel();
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
      onPointerEnter(event: PointerEvent<HTMLButtonElement>) {
        if (
          blocked ||
          pinned ||
          event.pointerType !== 'mouse' ||
          event.buttons ||
          !window.matchMedia('(hover: hover) and (pointer: fine)').matches
        )
          return;
        cancel();
        if (!active) {
          const button = event.currentTarget;
          timer.current = window.setTimeout(() => {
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
        }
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

export function revealSelectedModel(panel: HTMLElement) {
  const scrollSelectedIntoView = () => {
    const list = panel.querySelector<HTMLElement>(
      '[data-desktop-model-list], [data-mobile-model-list]',
    );
    const row = list?.querySelector<HTMLElement>(
      '[data-model-id][aria-pressed="true"]',
    );
    if (!row || !list) return;
    const bounds = list.getBoundingClientRect();
    const selected = row.getBoundingClientRect();
    if (selected.top < bounds.top || selected.bottom > bounds.bottom) {
      list.scrollTop +=
        selected.top - bounds.top - (list.clientHeight - selected.height) / 2;
    }
  };
  scrollSelectedIntoView();
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(scrollSelectedIntoView);
  }
}
