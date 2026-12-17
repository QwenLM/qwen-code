// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ESCAPE_BANDS,
  createOverlayStack,
  dispatchOverlayEscape,
  getSnapshot,
  hasOpenOverlay,
  isImeComposingEscape,
  isTopInBand,
  isTopOverlay,
  overlayStack,
  registerOverlay,
  subscribe,
  useOverlayBandOpen,
  useOverlayLayer,
  type EscapeBand,
} from './overlay-stack';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function createEscapeEvent(init?: {
  key?: string;
  isComposing?: boolean;
  keyCode?: number;
  cancelable?: boolean;
}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: init?.key ?? 'Escape',
    bubbles: true,
    cancelable: init?.cancelable ?? true,
    isComposing: init?.isComposing ?? false,
  });
  if (init?.keyCode !== undefined) {
    Object.defineProperty(event, 'keyCode', { value: init.keyCode });
  }
  return event;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  overlayStack.clear();
});

describe('overlay-stack', () => {
  it('orders Escape bands from popup to fallback and uses LIFO within each band', () => {
    expect(ESCAPE_BANDS).toEqual([
      'popup',
      'modal',
      'drawer',
      'page',
      'fallback',
    ]);

    const stack = createOverlayStack();
    const unregFallback = stack.register({ id: 'fb', band: 'fallback' });
    const unregPage = stack.register({ id: 'pg', band: 'page' });
    const unregDrawer = stack.register({ id: 'dr', band: 'drawer' });
    const unregModal1 = stack.register({ id: 'm1', band: 'modal' });
    const unregModal2 = stack.register({ id: 'm2', band: 'modal' });
    const unregPopup = stack.register({ id: 'pop', band: 'popup' });

    expect(stack.isTopOverlay('pop')).toBe(true);
    expect(stack.isTopOverlay('m2')).toBe(false);
    expect(stack.isTopInBand('modal', 'm2')).toBe(true);
    expect(stack.isTopInBand('modal', 'm1')).toBe(false);
    expect(stack.hasOpenOverlay()).toBe(true);
    expect(stack.hasOpenOverlay('popup')).toBe(true);

    unregPopup();
    expect(stack.hasOpenOverlay('popup')).toBe(false);
    expect(stack.isTopOverlay('m2')).toBe(true);

    unregModal2();
    expect(stack.isTopOverlay('m1')).toBe(true);
    expect(stack.isTopInBand('modal', 'm1')).toBe(true);

    unregModal1();
    expect(stack.isTopOverlay('dr')).toBe(true);

    unregDrawer();
    expect(stack.isTopOverlay('pg')).toBe(true);

    unregPage();
    expect(stack.isTopOverlay('fb')).toBe(true);

    unregFallback();
    expect(stack.hasOpenOverlay()).toBe(false);
    expect(stack.getTopEntry()).toBeUndefined();
  });

  it('re-registering an existing id promotes it and invalidates the stale unregister handle', () => {
    const stack = createOverlayStack();
    const unregA1 = stack.register({ id: 'a', band: 'modal' });
    const unregB = stack.register({ id: 'b', band: 'modal' });
    expect(stack.isTopInBand('modal', 'b')).toBe(true);

    const unregA2 = stack.register({ id: 'a', band: 'modal' });
    expect(stack.isTopInBand('modal', 'a')).toBe(true);

    // Calling the old unregister handle must not remove the re-registered entry.
    unregA1();
    expect(stack.isTopInBand('modal', 'a')).toBe(true);

    unregA2();
    expect(stack.isTopInBand('modal', 'b')).toBe(true);

    // Calling unregister twice is a safe no-op.
    unregA2();
    expect(stack.isTopInBand('modal', 'b')).toBe(true);

    unregB();
    expect(stack.hasOpenOverlay()).toBe(false);
  });

  it('dispatches one Escape only to the highest-priority topmost layer', () => {
    const stack = createOverlayStack();
    const calls: string[] = [];

    const unregPage = stack.register({
      id: 'page',
      band: 'page',
      onEscape: () => {
        calls.push('page');
        unregPage();
      },
    });
    const unregDrawer = stack.register({
      id: 'drawer',
      band: 'drawer',
      onEscape: () => {
        calls.push('drawer');
        unregDrawer();
      },
    });
    const unregModal = stack.register({
      id: 'modal',
      band: 'modal',
      onEscape: () => {
        calls.push('modal');
        unregModal();
      },
    });

    const first = createEscapeEvent();
    expect(dispatchOverlayEscape(first, stack)).toBe(true);
    expect(first.defaultPrevented).toBe(true);
    expect(calls).toEqual(['modal']);

    const second = createEscapeEvent();
    expect(dispatchOverlayEscape(second, stack)).toBe(true);
    expect(second.defaultPrevented).toBe(true);
    expect(calls).toEqual(['modal', 'drawer']);

    const third = createEscapeEvent();
    expect(dispatchOverlayEscape(third, stack)).toBe(true);
    expect(third.defaultPrevented).toBe(true);
    expect(calls).toEqual(['modal', 'drawer', 'page']);

    const fourth = createEscapeEvent();
    expect(dispatchOverlayEscape(fourth, stack)).toBe(false);
    expect(fourth.defaultPrevented).toBe(false);
  });

  it('blocks fallthrough when the topmost layer is non-dismissible, externally managed, or declines', () => {
    const stack = createOverlayStack();
    const lowerEscape = vi.fn();
    stack.register({ id: 'lower', band: 'page', onEscape: lowerEscape });

    // Non-dismissible top layer blocks lower layers.
    const unregLocked = stack.register({
      id: 'locked',
      band: 'modal',
      dismissOnEscape: false,
      onEscape: vi.fn(),
    });
    const lockedEvent = createEscapeEvent();
    expect(dispatchOverlayEscape(lockedEvent, stack)).toBe(false);
    expect(lockedEvent.defaultPrevented).toBe(false);
    expect(lowerEscape).not.toHaveBeenCalled();
    unregLocked();

    // Externally managed top layer (no onEscape) blocks lower layers.
    const unregExternal = stack.register({ id: 'external', band: 'modal' });
    expect(dispatchOverlayEscape(createEscapeEvent(), stack)).toBe(false);
    expect(lowerEscape).not.toHaveBeenCalled();
    unregExternal();

    // Top layer whose predicate returns false declines without falling through.
    const topEscape = vi.fn();
    const unregConditional = stack.register({
      id: 'conditional',
      band: 'drawer',
      canHandleEscape: () => false,
      onEscape: topEscape,
    });
    const declinedEvent = createEscapeEvent();
    expect(dispatchOverlayEscape(declinedEvent, stack)).toBe(false);
    expect(declinedEvent.defaultPrevented).toBe(false);
    expect(topEscape).not.toHaveBeenCalled();
    expect(lowerEscape).not.toHaveBeenCalled();
    unregConditional();

    // Once higher layers close, Escape reaches the lower layer.
    const finalEvent = createEscapeEvent();
    expect(dispatchOverlayEscape(finalEvent, stack)).toBe(true);
    expect(finalEvent.defaultPrevented).toBe(true);
    expect(lowerEscape).toHaveBeenCalledTimes(1);
  });

  it('ignores non-Escape, defaultPrevented, and IME composition Escape events', () => {
    expect(isImeComposingEscape(createEscapeEvent({ isComposing: true }))).toBe(
      true,
    );
    expect(isImeComposingEscape(createEscapeEvent({ keyCode: 229 }))).toBe(
      true,
    );
    expect(isImeComposingEscape(createEscapeEvent())).toBe(false);
    expect(
      isImeComposingEscape(
        createEscapeEvent({ key: 'Enter', isComposing: true }),
      ),
    ).toBe(false);

    const stack = createOverlayStack();
    const onEscape = vi.fn();
    stack.register({ id: 'modal', band: 'modal', onEscape });

    const composingEvent = createEscapeEvent({ isComposing: true });
    expect(dispatchOverlayEscape(composingEvent, stack)).toBe(false);
    expect(composingEvent.defaultPrevented).toBe(false);

    const keyCode229Event = createEscapeEvent({ keyCode: 229 });
    expect(dispatchOverlayEscape(keyCode229Event, stack)).toBe(false);
    expect(keyCode229Event.defaultPrevented).toBe(false);

    const enterEvent = createEscapeEvent({ key: 'Enter' });
    expect(dispatchOverlayEscape(enterEvent, stack)).toBe(false);

    const preventedEvent = createEscapeEvent();
    preventedEvent.preventDefault();
    expect(dispatchOverlayEscape(preventedEvent, stack)).toBe(false);

    expect(onEscape).not.toHaveBeenCalled();
  });

  it('masks IME Escape across document capture and restores event.key for inputs', () => {
    const stack = createOverlayStack();
    const observedAtDocumentCapture: string[] = [];
    const observedAtInput: string[] = [];

    const docCaptureListener = (event: KeyboardEvent) => {
      observedAtDocumentCapture.push(event.key);
    };
    document.addEventListener('keydown', docCaptureListener, { capture: true });

    const input = document.createElement('input');
    document.body.appendChild(input);
    const inputListener = (event: KeyboardEvent) => {
      observedAtInput.push(event.key);
    };
    input.addEventListener('keydown', inputListener);

    const unreg1 = stack.register({
      id: 'd1',
      band: 'modal',
      preserveImeEscape: true,
    });
    const unreg2 = stack.register({
      id: 'd2',
      band: 'drawer',
      preserveImeEscape: true,
    });

    try {
      const imeEvent = createEscapeEvent({ isComposing: true });
      input.dispatchEvent(imeEvent);
      expect(observedAtDocumentCapture).toEqual(['Process']);
      expect(observedAtInput).toEqual(['Escape']);
      expect(imeEvent.key).toBe('Escape');
      expect(imeEvent.defaultPrevented).toBe(false);

      // Releasing one keeps the shared guard active for the second.
      unreg1();
      const keyCodeEvent = createEscapeEvent({ keyCode: 229 });
      input.dispatchEvent(keyCodeEvent);
      expect(observedAtDocumentCapture).toEqual(['Process', 'Process']);
      expect(observedAtInput).toEqual(['Escape', 'Escape']);

      // Releasing the last removes the window listener cleanly.
      unreg2();
      const unguardedEvent = createEscapeEvent({ isComposing: true });
      input.dispatchEvent(unguardedEvent);
      expect(observedAtDocumentCapture).toEqual([
        'Process',
        'Process',
        'Escape',
      ]);
      expect(observedAtInput).toEqual(['Escape', 'Escape', 'Escape']);
    } finally {
      unreg1();
      unreg2();
      document.removeEventListener('keydown', docCaptureListener, {
        capture: true,
      });
      input.removeEventListener('keydown', inputListener);
      input.remove();
    }
  });

  it('provides useSyncExternalStore-compatible subscribe and getSnapshot on the default stack', () => {
    const listener = vi.fn();
    const unsubscribe = subscribe(listener);

    const snap0 = getSnapshot();
    expect(getSnapshot()).toBe(snap0);
    expect(snap0.topId).toBeNull();
    expect(hasOpenOverlay()).toBe(false);

    const unregModal = registerOverlay({
      id: 'singleton-modal',
      band: 'modal',
    });
    const snap1 = getSnapshot();
    expect(snap1).not.toBe(snap0);
    expect(snap1.topId).toBe('singleton-modal');
    expect(snap1.counts.modal).toBe(1);
    expect(isTopOverlay('singleton-modal')).toBe(true);
    expect(isTopInBand('modal', 'singleton-modal')).toBe(true);
    expect(hasOpenOverlay('modal')).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    unregModal();
    const snap2 = getSnapshot();
    expect(snap2.topId).toBeNull();
    expect(snap2.counts.modal).toBe(0);
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    const unregAgain = registerOverlay({ id: 'after-unsub', band: 'page' });
    expect(listener).toHaveBeenCalledTimes(2);
    unregAgain();
  });

  it('keeps LIFO order stable across rerenders in useOverlayLayer and updates useOverlayBandOpen', () => {
    const stack = createOverlayStack();
    const log: string[] = [];

    function Harness({
      showFirst,
      showSecond,
      firstLabel,
      band = 'drawer',
    }: {
      showFirst: boolean;
      showSecond: boolean;
      firstLabel: string;
      band?: EscapeBand;
    }) {
      useOverlayLayer({
        id: 'first',
        band,
        active: showFirst,
        onEscape: () => log.push(firstLabel),
        stack,
      });
      useOverlayLayer({
        id: 'second',
        band,
        active: showSecond,
        onEscape: () => log.push('second'),
        stack,
      });
      const drawerOpen = useOverlayBandOpen('drawer', stack);
      const anyOpen = useOverlayBandOpen(undefined, stack);
      return createElement('div', {
        'data-drawer-open': String(drawerOpen),
        'data-any-open': String(anyOpen),
      });
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        createElement(Harness, {
          showFirst: true,
          showSecond: true,
          firstLabel: 'v1',
        }),
      );
    });
    const status = container.firstElementChild as HTMLElement;
    expect(status.dataset['drawerOpen']).toBe('true');
    expect(status.dataset['anyOpen']).toBe('true');
    expect(stack.isTopOverlay('second')).toBe(true);

    // Rerendering `first` with a fresh inline `onEscape` must keep `second` on top.
    act(() => {
      root!.render(
        createElement(Harness, {
          showFirst: true,
          showSecond: true,
          firstLabel: 'v2',
        }),
      );
    });
    expect(stack.isTopOverlay('second')).toBe(true);
    expect(dispatchOverlayEscape(createEscapeEvent(), stack)).toBe(true);
    expect(log).toEqual(['second']);

    // Closing `second` exposes `first` with its latest `onEscape` closure (`v2`).
    act(() => {
      root!.render(
        createElement(Harness, {
          showFirst: true,
          showSecond: false,
          firstLabel: 'v2',
        }),
      );
    });
    expect(stack.isTopOverlay('first')).toBe(true);
    expect(dispatchOverlayEscape(createEscapeEvent(), stack)).toBe(true);
    expect(log).toEqual(['second', 'v2']);

    act(() => {
      root!.render(
        createElement(Harness, {
          showFirst: false,
          showSecond: false,
          firstLabel: 'v2',
        }),
      );
    });
    expect(status.dataset['drawerOpen']).toBe('false');
    expect(status.dataset['anyOpen']).toBe('false');
  });

  it('allocates distinct default ids per useOverlayLayer instance and updates handlers in place', () => {
    const stack = createOverlayStack();
    const listener = vi.fn();
    const unsub = stack.subscribe(listener);
    const dismissed = vi.fn();

    function TwoLayers({ enableFirstEscape }: { enableFirstEscape: boolean }) {
      useOverlayLayer({
        band: 'drawer',
        active: true,
        onEscape: enableFirstEscape ? dismissed : undefined,
        stack,
      });
      useOverlayLayer({
        band: 'drawer',
        active: true,
        dismissOnEscape: false,
        stack,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(createElement(TwoLayers, { enableFirstEscape: false }));
    });
    // Exactly two commits on mount (one per layer), with no redundant update commits.
    expect(listener).toHaveBeenCalledTimes(2);
    expect(stack.getSnapshot().counts.drawer).toBe(2);

    // Updating `onEscape` presence on the lower layer keeps the upper non-dismissible layer on top.
    act(() => {
      root!.render(createElement(TwoLayers, { enableFirstEscape: true }));
    });
    expect(stack.getSnapshot().counts.drawer).toBe(2);
    expect(dispatchOverlayEscape(createEscapeEvent(), stack)).toBe(false);
    expect(dismissed).not.toHaveBeenCalled();

    unsub();
  });
});
