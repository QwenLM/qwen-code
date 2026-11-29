import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';

export const LONG_PRESS_DELAY_MS = 450;
export const LONG_PRESS_MOVE_THRESHOLD_PX = 10;
const RELEASE_CLICK_SUPPRESS_MS = 400;

const INTERACTIVE_DESCENDANT_SELECTOR =
  'button, a, input, textarea, select, [data-no-long-press]';

export interface UseLongPressOptions {
  enabled: boolean;
  onLongPress: (target: HTMLElement) => void;
  delayMs?: number;
  moveThresholdPx?: number;
}

export interface LongPressHandlers {
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
  onClickCapture: (event: ReactMouseEvent<HTMLElement>) => void;
  onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void;
}

export interface UseLongPressResult {
  pressing: boolean;
  handlers: LongPressHandlers;
}

export function useLongPress({
  enabled,
  onLongPress,
  delayMs = LONG_PRESS_DELAY_MS,
  moveThresholdPx = LONG_PRESS_MOVE_THRESHOLD_PX,
}: UseLongPressOptions): UseLongPressResult {
  const [pressing, setPressing] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);
  const suppressResetTimerRef = useRef<number | undefined>(undefined);
  const activePointerIdRef = useRef<number | null>(null);
  const pressedElementRef = useRef<HTMLElement | null>(null);
  const startPointRef = useRef<{ x: number; y: number } | null>(null);
  const suppressNextClickRef = useRef(false);
  const detachInterruptListenersRef = useRef<(() => void) | null>(null);
  const detachReleaseGuardRef = useRef<(() => void) | null>(null);
  const onLongPressRef = useRef(onLongPress);
  onLongPressRef.current = onLongPress;

  const clearSuppressTimer = useCallback(() => {
    window.clearTimeout(suppressResetTimerRef.current);
    suppressResetTimerRef.current = undefined;
  }, []);

  const detachInterruptListeners = useCallback(() => {
    detachInterruptListenersRef.current?.();
    detachInterruptListenersRef.current = null;
  }, []);

  const disarmReleaseGuard = useCallback(() => {
    suppressNextClickRef.current = false;
    clearSuppressTimer();
    detachReleaseGuardRef.current?.();
    detachReleaseGuardRef.current = null;
  }, [clearSuppressTimer]);

  const armReleaseGuard = useCallback(
    (pointerId: number) => {
      disarmReleaseGuard();
      suppressNextClickRef.current = true;

      // Keep the guard armed until the triggering finger releases (no matter
      // how long it stays held) and intercept the trailing synthetic click at
      // window capture so it cannot activate buttons inside a newly portaled
      // Action Sheet underneath the finger.
      const onWindowPointerRelease = (event: PointerEvent) => {
        if (event.pointerId !== pointerId) return;
        clearSuppressTimer();
        suppressResetTimerRef.current = window.setTimeout(() => {
          disarmReleaseGuard();
        }, RELEASE_CLICK_SUPPRESS_MS);
      };
      const onWindowPointerDown = () => {
        disarmReleaseGuard();
      };
      const onWindowKeyDown = () => {
        disarmReleaseGuard();
      };
      const onWindowClickCapture = (event: MouseEvent) => {
        if (!suppressNextClickRef.current) return;
        disarmReleaseGuard();
        event.preventDefault();
        event.stopPropagation();
      };
      const onWindowContextMenuCapture = (event: MouseEvent) => {
        if (!suppressNextClickRef.current) return;
        event.preventDefault();
      };

      window.addEventListener('pointerup', onWindowPointerRelease, true);
      window.addEventListener('pointercancel', onWindowPointerRelease, true);
      window.addEventListener('pointerdown', onWindowPointerDown, true);
      window.addEventListener('keydown', onWindowKeyDown, true);
      window.addEventListener('click', onWindowClickCapture, true);
      window.addEventListener('contextmenu', onWindowContextMenuCapture, true);
      detachReleaseGuardRef.current = () => {
        window.removeEventListener('pointerup', onWindowPointerRelease, true);
        window.removeEventListener(
          'pointercancel',
          onWindowPointerRelease,
          true,
        );
        window.removeEventListener('pointerdown', onWindowPointerDown, true);
        window.removeEventListener('keydown', onWindowKeyDown, true);
        window.removeEventListener('click', onWindowClickCapture, true);
        window.removeEventListener(
          'contextmenu',
          onWindowContextMenuCapture,
          true,
        );
      };
    },
    [clearSuppressTimer, disarmReleaseGuard],
  );

  const cancel = useCallback(() => {
    window.clearTimeout(timerRef.current);
    timerRef.current = undefined;
    detachInterruptListeners();
    activePointerIdRef.current = null;
    pressedElementRef.current = null;
    startPointRef.current = null;
    setPressing(false);
  }, [detachInterruptListeners]);

  useEffect(() => {
    if (!enabled) {
      cancel();
      disarmReleaseGuard();
    }
  }, [cancel, disarmReleaseGuard, enabled]);

  useEffect(
    () => () => {
      window.clearTimeout(timerRef.current);
      detachInterruptListeners();
      disarmReleaseGuard();
    },
    [detachInterruptListeners, disarmReleaseGuard],
  );

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (!enabled) return;
      if (!event.isPrimary) return;
      if (event.pointerType === 'mouse') return;
      if (
        event.target instanceof Element &&
        event.target.closest(INTERACTIVE_DESCENDANT_SELECTOR) !== null
      ) {
        return;
      }
      disarmReleaseGuard();
      cancel();
      const pointerId = event.pointerId;
      const pressedEl = event.currentTarget;
      activePointerIdRef.current = pointerId;
      pressedElementRef.current = pressedEl;
      startPointRef.current = { x: event.clientX, y: event.clientY };
      setPressing(true);
      const handleBlur = () => cancel();
      // Cancel only when the window, document, or an ancestor of the pressed
      // row scrolls; sibling scrollers (e.g. a streaming transcript) must not
      // break a sidebar long press.
      const handleScroll = (scrollEvent: Event) => {
        const scrollTarget =
          (typeof scrollEvent.composedPath === 'function'
            ? scrollEvent.composedPath()[0]
            : undefined) ?? scrollEvent.target;
        const currentPressed = pressedElementRef.current;
        if (
          currentPressed &&
          scrollTarget instanceof Node &&
          scrollTarget !== document &&
          !scrollTarget.contains(currentPressed)
        ) {
          return;
        }
        cancel();
      };
      window.addEventListener('blur', handleBlur);
      window.addEventListener('scroll', handleScroll, true);
      detachInterruptListenersRef.current = () => {
        window.removeEventListener('blur', handleBlur);
        window.removeEventListener('scroll', handleScroll, true);
      };
      timerRef.current = window.setTimeout(() => {
        timerRef.current = undefined;
        detachInterruptListeners();
        activePointerIdRef.current = null;
        pressedElementRef.current = null;
        startPointRef.current = null;
        setPressing(false);
        armReleaseGuard(pointerId);
        if (
          typeof navigator !== 'undefined' &&
          typeof navigator.vibrate === 'function'
        ) {
          try {
            navigator.vibrate(10);
          } catch {
            // Ignore blocked vibration attempts on browsers that restrict it.
          }
        }
        onLongPressRef.current(pressedEl);
      }, delayMs);
    },
    [
      armReleaseGuard,
      cancel,
      delayMs,
      detachInterruptListeners,
      disarmReleaseGuard,
      enabled,
    ],
  );

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (
        activePointerIdRef.current === null ||
        event.pointerId !== activePointerIdRef.current ||
        !startPointRef.current
      ) {
        return;
      }
      const dx = event.clientX - startPointRef.current.x;
      const dy = event.clientY - startPointRef.current.y;
      if (Math.hypot(dx, dy) > moveThresholdPx) {
        cancel();
      }
    },
    [cancel, moveThresholdPx],
  );

  const onPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (
        activePointerIdRef.current !== null &&
        event.pointerId === activePointerIdRef.current
      ) {
        cancel();
      }
    },
    [cancel],
  );

  const onPointerCancel = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (
        activePointerIdRef.current !== null &&
        event.pointerId === activePointerIdRef.current
      ) {
        cancel();
      }
    },
    [cancel],
  );

  const onClickCapture = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (!suppressNextClickRef.current) return;
      disarmReleaseGuard();
      event.preventDefault();
      event.stopPropagation();
    },
    [disarmReleaseGuard],
  );

  const onContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (!enabled) return;
      if (activePointerIdRef.current !== null || suppressNextClickRef.current) {
        event.preventDefault();
      }
    },
    [enabled],
  );

  return {
    pressing,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onClickCapture,
      onContextMenu,
    },
  };
}
