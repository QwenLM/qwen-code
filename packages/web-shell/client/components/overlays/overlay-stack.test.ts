// @vitest-environment jsdom
import {
  Component,
  StrictMode,
  act,
  createElement,
  type ReactNode,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ESCAPE_BANDS,
  acquireImeEscapeMask,
  createOverlayStack,
  delegateOverlayEscape,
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

  it('survives React StrictMode double-mount, active toggling, and error-boundary unmount without leaks', () => {
    const stack = createOverlayStack();
    const observedAtDocCapture: string[] = [];
    const docCapture = (event: KeyboardEvent) => {
      observedAtDocCapture.push(event.key);
    };
    document.addEventListener('keydown', docCapture, { capture: true });

    const input = document.createElement('input');
    document.body.appendChild(input);

    class Boundary extends Component<
      { children: ReactNode },
      { crashed: boolean }
    > {
      override state = { crashed: false };
      static getDerivedStateFromError() {
        return { crashed: true };
      }
      override render() {
        return this.state.crashed ? null : this.props.children;
      }
    }

    function Layer({
      active,
      crash = false,
    }: {
      active: boolean;
      crash?: boolean;
    }) {
      useOverlayLayer({
        id: 'strict-layer',
        band: 'modal',
        active,
        preserveImeEscape: true,
        stack,
      });
      if (crash) throw new Error('boom');
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});

    try {
      act(() => {
        root!.render(
          createElement(
            StrictMode,
            null,
            createElement(
              Boundary,
              null,
              createElement(Layer, { active: true }),
            ),
          ),
        );
      });
      expect(stack.getSnapshot().counts.modal).toBe(1);
      input.dispatchEvent(createEscapeEvent({ isComposing: true }));
      expect(observedAtDocCapture).toEqual(['Process']);

      // Toggling active false -> true -> false releases and re-acquires cleanly.
      act(() => {
        root!.render(
          createElement(
            StrictMode,
            null,
            createElement(
              Boundary,
              null,
              createElement(Layer, { active: false }),
            ),
          ),
        );
      });
      expect(stack.hasOpenOverlay()).toBe(false);
      input.dispatchEvent(createEscapeEvent({ isComposing: true }));
      expect(observedAtDocCapture).toEqual(['Process', 'Escape']);

      act(() => {
        root!.render(
          createElement(
            StrictMode,
            null,
            createElement(
              Boundary,
              null,
              createElement(Layer, { active: true }),
            ),
          ),
        );
      });
      expect(stack.hasOpenOverlay('modal')).toBe(true);
      input.dispatchEvent(createEscapeEvent({ isComposing: true }));
      expect(observedAtDocCapture).toEqual(['Process', 'Escape', 'Process']);

      // Abnormal unmount via error boundary still releases stack & IME mask.
      act(() => {
        root!.render(
          createElement(
            StrictMode,
            null,
            createElement(
              Boundary,
              null,
              createElement(Layer, { active: true, crash: true }),
            ),
          ),
        );
      });
      expect(stack.hasOpenOverlay()).toBe(false);
      input.dispatchEvent(createEscapeEvent({ isComposing: true }));
      expect(observedAtDocCapture).toEqual([
        'Process',
        'Escape',
        'Process',
        'Escape',
      ]);
    } finally {
      consoleErrorSpy.mockRestore();
      document.removeEventListener('keydown', docCapture, { capture: true });
      input.remove();
    }
  });

  it('applies option updates after a band change in useOverlayLayer and isolates useOverlayBandOpen rerenders', () => {
    const stack = createOverlayStack();
    const onEscape = vi.fn();
    let modalWatcherRenders = 0;

    function Harness({
      band,
      dismissOnEscape,
    }: {
      band: EscapeBand;
      dismissOnEscape: boolean;
    }) {
      useOverlayLayer({
        id: 'movable',
        band,
        active: true,
        dismissOnEscape,
        onEscape,
        stack,
      });
      return null;
    }

    function ModalWatcher() {
      modalWatcherRenders += 1;
      const open = useOverlayBandOpen('modal', stack);
      return createElement('span', { 'data-modal-open': String(open) });
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        createElement(
          'div',
          null,
          createElement(Harness, { band: 'drawer', dismissOnEscape: true }),
          createElement(ModalWatcher),
        ),
      );
    });
    expect(modalWatcherRenders).toBe(1);
    expect(stack.isTopInBand('drawer', 'movable')).toBe(true);

    // Changing only `band` moves the layer without poisoning subsequent updates.
    act(() => {
      root!.render(
        createElement(
          'div',
          null,
          createElement(Harness, { band: 'modal', dismissOnEscape: true }),
          createElement(ModalWatcher),
        ),
      );
    });
    expect(stack.isTopInBand('modal', 'movable')).toBe(true);

    // Next render toggles dismissOnEscape to false — must not be skipped.
    act(() => {
      root!.render(
        createElement(
          'div',
          null,
          createElement(Harness, { band: 'modal', dismissOnEscape: false }),
          createElement(ModalWatcher),
        ),
      );
    });
    expect(dispatchOverlayEscape(createEscapeEvent(), stack)).toBe(false);
    expect(onEscape).not.toHaveBeenCalled();

    // Unrelated band changes must not re-render a watcher for 'modal'.
    const rendersBeforeUnrelatedBand = modalWatcherRenders;
    const unregPage = stack.register({ id: 'bg-page', band: 'page' });
    unregPage();
    expect(modalWatcherRenders).toBe(rendersBeforeUnrelatedBand);
  });

  it('safely restores IME Escape events under window dispatch, stopped propagation, reentrant keydowns, and custom key descriptors', async () => {
    const release = acquireImeEscapeMask();
    const input = document.createElement('input');
    document.body.appendChild(input);

    const stopAtWindow = (event: KeyboardEvent) => {
      event.stopPropagation();
    };
    const stopImmediateAtDocument = (event: KeyboardEvent) => {
      event.stopImmediatePropagation();
    };

    try {
      // 1. Direct dispatch on window never visits document: key must stay 'Escape'.
      const windowEvent = createEscapeEvent({ isComposing: true });
      window.dispatchEvent(windowEvent);
      expect(windowEvent.key).toBe('Escape');

      // 2. Another window capture listener calls stopPropagation(): microtasks
      // do not restore early; the next macrotask restores key.
      window.addEventListener('keydown', stopAtWindow, { capture: true });
      const stoppedWindowEvent = createEscapeEvent({ isComposing: true });
      input.dispatchEvent(stoppedWindowEvent);
      window.removeEventListener('keydown', stopAtWindow, { capture: true });
      await Promise.resolve();
      expect(stoppedWindowEvent.key).toBe('Process');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(stoppedWindowEvent.key).toBe('Escape');

      // 3. A document capture listener calls stopImmediatePropagation(): the
      // next macrotask restores key.
      document.addEventListener('keydown', stopImmediateAtDocument, {
        capture: true,
      });
      const stoppedDocEvent = createEscapeEvent({ isComposing: true });
      input.dispatchEvent(stoppedDocEvent);
      document.removeEventListener('keydown', stopImmediateAtDocument, {
        capture: true,
      });
      await Promise.resolve();
      expect(stoppedDocEvent.key).toBe('Process');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(stoppedDocEvent.key).toBe('Escape');

      // 4. Reentrant keydown fired during document capture does not eat outer restore.
      const observedAtInput: string[] = [];
      const onInput = (event: KeyboardEvent) => {
        observedAtInput.push(event.key);
      };
      input.addEventListener('keydown', onInput);

      let dispatchedNested = false;
      const reentrantDocCapture = (event: KeyboardEvent) => {
        if (!dispatchedNested && event.isComposing) {
          dispatchedNested = true;
          input.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'a', bubbles: true }),
          );
        }
      };
      document.addEventListener('keydown', reentrantDocCapture, {
        capture: true,
      });
      const outerImeEvent = createEscapeEvent({ isComposing: true });
      input.dispatchEvent(outerImeEvent);
      document.removeEventListener('keydown', reentrantDocCapture, {
        capture: true,
      });
      input.removeEventListener('keydown', onInput);
      expect(observedAtInput).toEqual(['a', 'Escape']);
      expect(outerImeEvent.key).toBe('Escape');

      // 5. Configurable own `key` descriptor is restored; non-configurable does not throw.
      const ownConfigurable = new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        isComposing: true,
      });
      Object.defineProperty(ownConfigurable, 'key', {
        configurable: true,
        writable: true,
        value: 'Escape',
      });
      input.dispatchEvent(ownConfigurable);
      expect(ownConfigurable.key).toBe('Escape');
      expect(
        Object.getOwnPropertyDescriptor(ownConfigurable, 'key')?.writable,
      ).toBe(true);

      const nonConfigurable = new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        isComposing: true,
      });
      Object.defineProperty(nonConfigurable, 'key', {
        configurable: false,
        value: 'Escape',
      });
      expect(() => input.dispatchEvent(nonConfigurable)).not.toThrow();
      expect(nonConfigurable.key).toBe('Escape');

      // 6. Direct document dispatch masks for document-capture listeners and restores cleanly.
      const seenAtDocCapture: string[] = [];
      const docObserver = (event: KeyboardEvent) => {
        seenAtDocCapture.push(event.key);
      };
      document.addEventListener('keydown', docObserver, { capture: true });
      const docEvent = createEscapeEvent({ isComposing: true });
      document.dispatchEvent(docEvent);
      document.removeEventListener('keydown', docObserver, { capture: true });
      expect(seenAtDocCapture).toEqual(['Process']);
      expect(docEvent.key).toBe('Escape');

      // 7. Rapid consecutive IME Escapes all mask cleanly without leaking listeners.
      for (let i = 0; i < 5; i += 1) {
        const rapid = createEscapeEvent({ isComposing: true });
        input.dispatchEvent(rapid);
        expect(rapid.key).toBe('Escape');
      }
    } finally {
      release();
      release();
      input.remove();
    }
  });

  it('removes an existing entry when the same id re-registers in a different band', () => {
    const stack = createOverlayStack();
    const unregisterPage = stack.register({
      id: 'moving',
      band: 'page',
    });
    const unregisterModal = stack.register({
      id: 'moving',
      band: 'modal',
    });

    try {
      expect(stack.hasOpenOverlay('page')).toBe(false);
      expect(stack.hasOpenOverlay('modal')).toBe(true);
      expect(stack.getTopEntry()?.band).toBe('modal');
    } finally {
      unregisterModal();
      unregisterPage();
    }
    expect(stack.hasOpenOverlay('page')).toBe(false);
    expect(stack.hasOpenOverlay('modal')).toBe(false);
  });

  it('resets dismissOnEscape and preserveImeEscape to defaults when explicitly patched with undefined', () => {
    const stack = createOverlayStack();
    const onEscape = vi.fn();
    const unreg = stack.register({
      id: 'patchable',
      band: 'modal',
      dismissOnEscape: false,
      preserveImeEscape: true,
      onEscape,
    });

    try {
      expect(dispatchOverlayEscape(createEscapeEvent(), stack)).toBe(false);
      stack.update('patchable', {
        dismissOnEscape: undefined,
        preserveImeEscape: undefined,
      });
      expect(stack.getTopEntry()?.dismissOnEscape).toBe(true);
      expect(stack.getTopEntry()?.preserveImeEscape).toBe(false);
      expect(dispatchOverlayEscape(createEscapeEvent(), stack)).toBe(true);
      expect(onEscape).toHaveBeenCalledTimes(1);
    } finally {
      unreg();
    }
  });

  it('delegates Radix Escape up the stack and keeps locked or declined tops consuming it', () => {
    const unregExternal = overlayStack.register({
      id: 'external',
      band: 'modal',
    });
    try {
      const externalEvent = createEscapeEvent();
      delegateOverlayEscape(externalEvent);
      expect(externalEvent.defaultPrevented).toBe(false);

      const onLocked = vi.fn();
      overlayStack.update('external', {
        dismissOnEscape: false,
        onEscape: onLocked,
      });
      const lockedEvent = createEscapeEvent();
      delegateOverlayEscape(lockedEvent);
      expect(lockedEvent.defaultPrevented).toBe(true);
      expect(onLocked).not.toHaveBeenCalled();

      const onDeclined = vi.fn();
      overlayStack.update('external', {
        dismissOnEscape: true,
        canHandleEscape: () => false,
        onEscape: onDeclined,
      });
      const declinedEvent = createEscapeEvent();
      delegateOverlayEscape(declinedEvent);
      expect(declinedEvent.defaultPrevented).toBe(true);
      expect(onDeclined).not.toHaveBeenCalled();

      const onHandled = vi.fn();
      overlayStack.update('external', {
        canHandleEscape: undefined,
        onEscape: onHandled,
      });
      const handledEvent = createEscapeEvent();
      delegateOverlayEscape(handledEvent);
      expect(handledEvent.defaultPrevented).toBe(true);
      expect(onHandled).toHaveBeenCalledTimes(1);
    } finally {
      unregExternal();
    }
  });

  it('acquires and releases the IME Escape mask across update() transitions', () => {
    const stack = createOverlayStack();
    const observedAtDocumentCapture: string[] = [];
    const observedAtInput: string[] = [];
    const onDocumentCapture = (event: KeyboardEvent) => {
      observedAtDocumentCapture.push(event.key);
    };
    const onInput = (event: KeyboardEvent) => {
      observedAtInput.push(event.key);
    };
    document.addEventListener('keydown', onDocumentCapture, { capture: true });
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.addEventListener('keydown', onInput);
    const unreg = stack.register({
      id: 'masked',
      band: 'drawer',
      preserveImeEscape: false,
    });

    try {
      stack.update('masked', { preserveImeEscape: true });
      const masked = createEscapeEvent({ isComposing: true });
      input.dispatchEvent(masked);
      expect(observedAtDocumentCapture).toEqual(['Process']);
      expect(observedAtInput).toEqual(['Escape']);
      expect(masked.key).toBe('Escape');

      stack.update('masked', { preserveImeEscape: false });
      input.dispatchEvent(createEscapeEvent({ isComposing: true }));
      expect(observedAtDocumentCapture).toEqual(['Process', 'Escape']);
      expect(observedAtInput).toEqual(['Escape', 'Escape']);

      stack.update('masked', { preserveImeEscape: undefined });
      input.dispatchEvent(createEscapeEvent({ isComposing: true }));
      expect(observedAtDocumentCapture).toEqual([
        'Process',
        'Escape',
        'Escape',
      ]);

      stack.update('masked', { preserveImeEscape: true });
      input.dispatchEvent(createEscapeEvent({ isComposing: true }));
      expect(observedAtDocumentCapture).toEqual([
        'Process',
        'Escape',
        'Escape',
        'Process',
      ]);
      stack.update('masked', { preserveImeEscape: undefined });
      input.dispatchEvent(createEscapeEvent({ isComposing: true }));
      expect(observedAtDocumentCapture).toEqual([
        'Process',
        'Escape',
        'Escape',
        'Process',
        'Escape',
      ]);
      expect(observedAtInput).toEqual([
        'Escape',
        'Escape',
        'Escape',
        'Escape',
        'Escape',
      ]);
    } finally {
      unreg();
      input.removeEventListener('keydown', onInput);
      input.remove();
      document.removeEventListener('keydown', onDocumentCapture, {
        capture: true,
      });
    }
  });
});
