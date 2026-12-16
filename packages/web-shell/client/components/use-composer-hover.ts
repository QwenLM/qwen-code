import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
} from 'react';

import type { WebShellModelPickerContext } from '../model-picker';

type Picker = 'model' | 'effort';

export function useComposerHover(
  blocked: boolean,
  scope: Omit<WebShellModelPickerContext, 'overlayContainer'>,
) {
  const [pinned, setPinned] = useState<Picker>();
  const [preview, setPreview] = useState<Picker>();
  const timer = useRef<number | undefined>(undefined);
  const passive = useRef({ model: false, effort: false });
  const cancel = useCallback(() => window.clearTimeout(timer.current), []);
  const dismiss = useCallback(() => {
    cancel();
    setPreview(undefined);
  }, [cancel]);
  const setOpen = useCallback(
    (name: Picker, open: boolean) => {
      cancel();
      if (open) passive.current[name] = false;
      setPreview((current) => (open || current === name ? undefined : current));
      setPinned((current) =>
        open ? name : current === name ? undefined : current,
      );
    },
    [cancel],
  );
  const closePickers = useCallback(() => {
    dismiss();
    setPinned(undefined);
  }, [dismiss]);
  const setModelDropdownOpen = useCallback(
    (open: boolean) => setOpen('model', open),
    [setOpen],
  );
  const setEffortOpen = useCallback(
    (open: boolean) => setOpen('effort', open),
    [setOpen],
  );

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

  function picker(name: Picker) {
    const active = preview === name && !blocked;
    function leave() {
      cancel();
      if (preview) timer.current = window.setTimeout(dismiss, 300);
    }
    function keep() {
      if (active) setOpen(name, true);
    }
    return {
      active,
      open: active || pinned === name,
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
              passive.current[name] = true;
              setPreview(name);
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
          const target = panel.querySelector<HTMLElement>(
            name === 'model' ? 'input[type="search"]' : 'button:not(:disabled)',
          );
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
        if (!passive.current[name]) return false;
        event.preventDefault();
        return true;
      },
    };
  }
  const model = picker('model');
  const effort = picker('effort');
  return {
    hover: { model, effort },
    modelDropdownOpen: model.open,
    effortOpen: effort.open,
    closePickers,
    setModelDropdownOpen,
    setEffortOpen,
  };
}

export function revealDesktopModel(panel: HTMLElement) {
  const list = panel.querySelector<HTMLElement>('[data-desktop-model-list]');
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
}
