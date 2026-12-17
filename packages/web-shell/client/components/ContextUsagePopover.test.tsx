// @vitest-environment jsdom
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import type { ContextCompressionControls } from '../hooks/useContextUsageControls';
import { ContextUsagePopover } from './ContextUsagePopover';
import { Button } from './ui/button';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  document.body.replaceChildren();
  vi.useRealTimers();
});
const advance = (ms: number) =>
  act(async () => vi.advanceTimersByTimeAsync(ms));

async function mount({
  shadowPortal = false,
  withDetails = true,
  withCompactionSettings = false,
  withSnapshot = true,
  readOnly = false,
  known,
  tokenCount = 60_000,
  contextWindow = 100_000,
}: {
  shadowPortal?: boolean;
  withDetails?: boolean;
  withCompactionSettings?: boolean;
  withSnapshot?: boolean;
  readOnly?: boolean;
  known?: boolean;
  tokenCount?: number;
  contextWindow?: number;
} = {}) {
  vi.useFakeTimers();
  const host = document.createElement('div');
  const portal = document.createElement('div');
  const draft = document.createElement('input');
  const portalHost = document.createElement('div');
  const portalRoot = shadowPortal
    ? portalHost.attachShadow({ mode: 'open' })
    : portalHost;
  portalRoot.append(portal);
  document.body.append(host, portalHost, draft);
  draft.value = 'Keep this draft';
  draft.focus();
  const triggerRef = createRef<HTMLButtonElement>();
  const snapshot = vi.fn();
  const details = vi.fn();
  const compactionSettings = vi.fn();
  const compress = vi.fn().mockResolvedValue(undefined);
  const ancestorClick = vi.fn();
  let controls: ContextCompressionControls = {
    canCompress: true,
    compressing: false,
    compress,
  };
  let sessionId = 'a';
  const root = createRoot(host);
  roots.push(root);
  const render = () =>
    act(async () =>
      root.render(
        <div onClick={ancestorClick}>
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portal}>
              <ContextUsagePopover
                key={sessionId}
                tokenCount={tokenCount}
                contextWindow={contextWindow}
                known={known}
                controls={readOnly ? undefined : controls}
                onOpenDetails={withDetails ? details : undefined}
                onOpenCompactionSettings={
                  withCompactionSettings ? compactionSettings : undefined
                }
                onShowSnapshot={
                  !readOnly && withSnapshot ? snapshot : undefined
                }
              >
                <Button
                  ref={triggerRef}
                  onClick={(event) => event.stopPropagation()}
                >
                  Context ring
                </Button>
              </ContextUsagePopover>
            </WebShellPortalRootContext.Provider>
          </I18nProvider>
        </div>,
      ),
    );
  await render();
  return {
    host,
    portal,
    portalRoot,
    draft,
    snapshot,
    details,
    compactionSettings,
    compress,
    ancestorClick,
    triggerRef,
    get trigger() {
      return triggerRef.current!;
    },
    get card() {
      return portal.querySelector<HTMLElement>(
        '[data-web-shell-context-popover]',
      );
    },
    async update(next: Partial<typeof controls>) {
      controls = { ...controls, ...next };
      await render();
    },
    async switchSession() {
      sessionId = 'b';
      await render();
    },
  };
}
function pointer(
  node: Element,
  type: string,
  relatedTarget: Element | null = null,
  pointerType = 'mouse',
  buttons = 0,
) {
  const event = new MouseEvent(type, { bubbles: true, relatedTarget, buttons });
  Object.defineProperty(event, 'pointerType', { value: pointerType });
  act(() => node.dispatchEvent(event));
}
function key(node: Element, value: string, shiftKey = false) {
  const event = new KeyboardEvent('keydown', {
    key: value,
    shiftKey,
    bubbles: true,
    composed: true,
    cancelable: true,
  });
  act(() => node.dispatchEvent(event));
  return event;
}
const instructionsToggle = (card: HTMLElement) =>
  Array.from(card.querySelectorAll('button')).find(
    (b) => b.textContent === '+ Add focus instructions (optional)',
  )!;
const instructionsTextarea = (card: HTMLElement) =>
  card.querySelector<HTMLTextAreaElement>(
    'textarea[data-web-shell-context-instructions]',
  )!;
async function typeInstructions(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    'value',
  )!.set!;
  await act(async () => {
    setter.call(textarea, value);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('ContextUsagePopover', () => {
  it('opens and closes an explicitly observed read-only popup on touch inside the portal', async () => {
    const h = await mount({
      readOnly: true,
      withDetails: false,
      known: true,
      tokenCount: 0,
      contextWindow: 1000,
      shadowPortal: true,
    });
    pointer(h.trigger, 'pointerdown', null, 'touch');
    await act(async () => h.trigger.click());
    expect(h.card).not.toBeNull();
    expect(h.portal.contains(h.card)).toBe(true);
    expect(h.card!.textContent).toContain('0.0%');
    expect(h.card!.querySelector('dl')?.textContent).toContain(
      `${(1_000).toLocaleString()} tokens`,
    );
    expect(h.card!.querySelectorAll('button')).toHaveLength(0);
    await act(async () => h.trigger.click());
    expect(h.card).toBeNull();
    expect(h.details).not.toHaveBeenCalled();
    expect(h.compress).not.toHaveBeenCalled();
    expect(h.snapshot).not.toHaveBeenCalled();
    expect(h.ancestorClick).not.toHaveBeenCalled();
  });

  it('shows honest unknown state with keyboard focus and drops it on Session change', async () => {
    const h = await mount({
      readOnly: true,
      withDetails: false,
      known: false,
      tokenCount: 0,
      contextWindow: 0,
    });
    await act(async () => h.trigger.focus());
    expect(h.card?.textContent).toContain('has not been observed');
    expect(h.card!.querySelector('dl')).toBeNull();
    key(h.card!, 'Escape');
    expect(h.card).toBeNull();
    pointer(h.trigger, 'pointermove');
    await h.switchSession();
    await advance(350);
    expect(h.card).toBeNull();
  });

  it('keeps an interactive hover open across the gap without stealing draft focus or issuing actions', async () => {
    const h = await mount();
    expect(h.triggerRef.current).toBe(h.host.querySelector('button'));
    pointer(h.trigger, 'pointermove');
    await advance(299);
    expect(h.card).toBeNull();
    await advance(1);
    expect(h.card?.getAttribute('role')).toBe('dialog');
    expect(h.card?.textContent).toContain(
      `Remaining${(40_000).toLocaleString()} tokens`,
    );
    expect(h.card?.querySelector('[role="status"], [role="alert"]')).toBeNull();
    expect(document.activeElement).toBe(h.draft);
    pointer(h.trigger, 'pointerout', document.body);
    await advance(100);
    pointer(h.card!, 'pointerover', document.body);
    await advance(200);
    expect(h.card).not.toBeNull();
    expect(h.snapshot).not.toHaveBeenCalled();
    expect(h.details).not.toHaveBeenCalled();
    expect(h.compress).not.toHaveBeenCalled();
    const button = Array.from(h.card!.querySelectorAll('button')).find(
      (b) => b.textContent === 'Compress context',
    )!;
    await act(async () => button.click());
    expect(h.compress).toHaveBeenCalledOnce();
    expect(h.ancestorClick).not.toHaveBeenCalled();
    expect(h.snapshot).not.toHaveBeenCalled();
    expect(h.draft.value).toBe('Keep this draft');
    expect(document.activeElement).toBe(h.draft);
  });

  it('opens only after a mouse movement and dismisses when the pointer leaves', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointerover');
    await advance(350);
    expect(h.card).toBeNull();
    pointer(h.trigger, 'pointermove', null, 'touch');
    await advance(350);
    expect(h.card).toBeNull();
    pointer(h.trigger, 'pointermove');
    await advance(300);
    expect(h.card).not.toBeNull();
    pointer(h.trigger, 'pointerout', document.body);
    await advance(151);
    expect(h.card).toBeNull();
    expect(document.activeElement).toBe(h.draft);
  });

  it('pins the card on pointer click without flashing through focus or running actions', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointerdown');
    await act(async () => h.trigger.focus());
    expect(h.card).toBeNull();
    await act(async () => h.trigger.click());
    expect(h.card).not.toBeNull();
    expect(h.snapshot).not.toHaveBeenCalled();
    expect(h.details).not.toHaveBeenCalled();
    expect(h.compress).not.toHaveBeenCalled();
    pointer(h.trigger, 'pointerout', document.body);
    await advance(200);
    expect(h.card).not.toBeNull();
    await act(async () => h.trigger.click());
    expect(h.card).toBeNull();
    pointer(h.trigger, 'pointerdown');
    await act(async () => h.trigger.click());
    expect(h.card).not.toBeNull();
    await act(async () => h.trigger.click());
    expect(h.card).toBeNull();
  });

  it('promotes a hover preview to pinned on click and closes pinned on Escape or outside press', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointermove');
    await advance(300);
    expect(h.card).not.toBeNull();
    await act(async () => h.trigger.click());
    expect(h.card).not.toBeNull();
    pointer(h.trigger, 'pointerout', document.body);
    await advance(200);
    expect(h.card).not.toBeNull();
    pointer(h.card!, 'pointerout', document.body);
    await advance(200);
    expect(h.card).not.toBeNull();
    key(h.card!, 'Escape');
    await advance(1);
    expect(h.card).toBeNull();

    pointer(h.trigger, 'pointerdown');
    await act(async () => h.trigger.click());
    expect(h.card).not.toBeNull();
    await advance(1);
    pointer(document.body, 'pointerdown');
    pointer(document.body, 'click');
    await advance(1);
    expect(h.card).toBeNull();
  });

  it('resets pinned after closing so a later hover preview closes on leave', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointerdown');
    await act(async () => h.trigger.click());
    await advance(1);
    await act(async () => h.trigger.click());
    await advance(1);
    expect(h.card).toBeNull();
    await act(async () => h.trigger.blur());
    pointer(h.trigger, 'pointermove');
    await advance(300);
    expect(h.card).not.toBeNull();
    pointer(h.trigger, 'pointerout', document.body);
    await advance(151);
    expect(h.card).toBeNull();
  });

  it('keeps the card open when Escape cancels an IME composition in the instructions', async () => {
    const h = await mount();
    await h.update({ supportsCustomInstructions: true });
    pointer(h.trigger, 'pointerdown');
    await act(async () => h.trigger.click());
    await act(async () => instructionsToggle(h.card!).click());
    const textarea = instructionsTextarea(h.card!);
    await typeInstructions(textarea, '保留 API 说明');
    for (const shape of [
      { isComposing: true, keyCode: 0 },
      { isComposing: false, keyCode: 229 },
    ]) {
      const event = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        composed: true,
        cancelable: true,
        isComposing: shape.isComposing,
      });
      Object.defineProperty(event, 'keyCode', { value: shape.keyCode });
      act(() => textarea.dispatchEvent(event));
      await advance(1);
      expect(h.card).not.toBeNull();
      expect(instructionsTextarea(h.card!).value).toBe('保留 API 说明');
      expect(event.defaultPrevented).toBe(false);
    }
    key(h.card!, 'Escape');
    await advance(1);
    expect(h.card).toBeNull();
  });

  it('keeps the instructions draft and expanded form across a dismissal', async () => {
    const h = await mount();
    await h.update({ supportsCustomInstructions: true });
    pointer(h.trigger, 'pointerdown');
    await act(async () => h.trigger.click());
    await act(async () => instructionsToggle(h.card!).click());
    await typeInstructions(instructionsTextarea(h.card!), 'keep the API notes');
    key(h.card!, 'Escape');
    await advance(1);
    expect(h.card).toBeNull();
    pointer(h.trigger, 'pointerdown');
    await act(async () => h.trigger.click());
    expect(instructionsTextarea(h.card!).value).toBe('keep the API notes');
    expect(
      h
        .card!.querySelector('button[aria-expanded]')!
        .getAttribute('aria-expanded'),
    ).toBe('true');
    expect(document.activeElement).not.toBe(instructionsTextarea(h.card!));
    await advance(1);
    pointer(document.body, 'pointerdown');
    pointer(document.body, 'click');
    await advance(1);
    expect(h.card).toBeNull();
    pointer(h.trigger, 'pointerdown');
    await act(async () => h.trigger.click());
    expect(instructionsTextarea(h.card!).value).toBe('keep the API notes');
  });

  it('collapses and clears the form after submit settles while the card is dismissed', async () => {
    const h = await mount();
    const deferred = Promise.withResolvers<undefined>();
    const compress = vi.fn().mockReturnValue(deferred.promise);
    await h.update({ supportsCustomInstructions: true, compress });
    pointer(h.trigger, 'pointerdown');
    await act(async () => h.trigger.click());
    await act(async () => instructionsToggle(h.card!).click());
    await typeInstructions(instructionsTextarea(h.card!), 'keep the API notes');
    key(instructionsTextarea(h.card!), 'Enter');
    expect(compress).toHaveBeenCalledExactlyOnceWith({
      instructions: 'keep the API notes',
    });
    key(h.card!, 'Escape');
    await advance(1);
    expect(h.card).toBeNull();
    await act(async () => {
      deferred.resolve(undefined);
      await deferred.promise;
    });
    pointer(h.trigger, 'pointerdown');
    await act(async () => h.trigger.click());
    expect(h.card!.querySelector('textarea')).toBeNull();
    expect(
      h
        .card!.querySelector('button[aria-expanded]')!
        .getAttribute('aria-expanded'),
    ).toBe('false');
    await act(async () => instructionsToggle(h.card!).click());
    expect(instructionsTextarea(h.card!).value).toBe('');
  });

  it('enters actions when only the retained instructions form is available', async () => {
    const h = await mount({ withDetails: false, withSnapshot: false });
    await h.update({ supportsCustomInstructions: true });
    pointer(h.trigger, 'pointerdown');
    await act(async () => h.trigger.click());
    await act(async () => instructionsToggle(h.card!).click());
    key(h.card!, 'Escape');
    await advance(1);
    expect(h.card).toBeNull();
    await h.update({ canCompress: false });
    await act(async () => h.trigger.focus());
    expect(key(h.trigger, 'ArrowDown').defaultPrevented).toBe(true);
    expect(document.activeElement?.textContent).toBe('Hide focus instructions');
  });

  it('does not enter actions from a retained form after custom instructions become unsupported', async () => {
    const h = await mount({ withDetails: false, withSnapshot: false });
    await h.update({ supportsCustomInstructions: true });
    pointer(h.trigger, 'pointerdown');
    await act(async () => h.trigger.click());
    await act(async () => instructionsToggle(h.card!).click());
    key(h.card!, 'Escape');
    await advance(1);
    expect(h.card).toBeNull();
    await h.update({ canCompress: false, supportsCustomInstructions: false });
    expect(key(h.trigger, 'ArrowDown').defaultPrevented).toBe(false);
    expect(h.card).toBeNull();
  });

  it('enters snapshot-only popovers with the keyboard when compression is unavailable', async () => {
    const h = await mount({ withDetails: false });
    await h.update({ canCompress: false });
    await act(async () => h.trigger.focus());
    expect(key(h.trigger, 'ArrowDown').defaultPrevented).toBe(true);
    expect(document.activeElement?.textContent).toBe('View snapshot');
  });

  it('keeps Tab inside the card when focus is in the empty instructions textarea', async () => {
    const h = await mount({ shadowPortal: true });
    await h.update({ supportsCustomInstructions: true });
    pointer(h.trigger, 'pointerdown');
    await act(async () => h.trigger.click());
    await act(async () => instructionsToggle(h.card!).click());
    const textarea = instructionsTextarea(h.card!);
    await act(async () => textarea.focus());
    expect(key(textarea, 'Tab').defaultPrevented).toBe(true);
    expect((h.portalRoot as ShadowRoot).activeElement?.textContent).toBe(
      'Compress context',
    );
  });

  it('pins on touch tap and ignores touch hover movement', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointermove', null, 'touch');
    await advance(350);
    expect(h.card).toBeNull();
    pointer(h.trigger, 'pointerdown', null, 'touch');
    await act(async () => h.trigger.click());
    expect(h.card).not.toBeNull();
    pointer(h.trigger, 'pointerout', document.body, 'touch');
    await advance(200);
    expect(h.card).not.toBeNull();
    await act(async () => h.trigger.click());
    expect(h.card).toBeNull();
  });

  it('keeps the original hover deadline through movement and cancels closing on returning to the ring', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointermove');
    await advance(200);
    pointer(h.trigger, 'pointermove');
    await advance(100);
    expect(h.card).not.toBeNull();
    pointer(h.trigger, 'pointerout', document.body);
    await advance(100);
    pointer(h.trigger, 'pointermove');
    await advance(100);
    expect(h.card).not.toBeNull();
    expect(document.activeElement).toBe(h.draft);
  });

  it('cancels every pending hover after repeated movement leaves the ring', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointermove');
    await advance(100);
    pointer(h.trigger, 'pointermove');
    pointer(h.trigger, 'pointerout', document.body);
    await advance(350);
    expect(h.card).toBeNull();
  });

  it('closes after moving from ring to card to transcript with focus still in the draft', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointermove');
    await advance(300);
    pointer(h.trigger, 'pointerout', document.body);
    pointer(h.card!, 'pointerover', document.body);
    await advance(200);
    expect(h.card).not.toBeNull();
    pointer(h.card!, 'pointerout', document.body);
    await advance(151);
    expect(h.card).toBeNull();
    expect(document.activeElement).toBe(h.draft);
  });

  it('cancels a pending hover on press before focus or click', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointermove');
    await advance(100);
    pointer(h.trigger, 'pointerdown');
    await advance(250);
    expect(h.card).toBeNull();
    expect(h.snapshot).not.toHaveBeenCalled();
  });

  it.each(['ring', 'outside'])(
    'does not open during a moving press started on the %s',
    async (origin) => {
      const h = await mount();
      if (origin === 'ring') pointer(h.trigger, 'pointerdown');
      pointer(h.trigger, 'pointermove', null, 'mouse', 1);
      await advance(350);
      expect(h.card).toBeNull();
      if (origin === 'ring') pointer(h.trigger, 'pointercancel');
      pointer(h.trigger, 'pointermove');
      await advance(300);
      expect(h.card).not.toBeNull();
    },
  );

  it.each(['cancel', 'click'])(
    'allows focus opening after a pointer gesture ends by %s without focus',
    async (ending) => {
      const h = await mount();
      pointer(h.trigger, 'pointerdown');
      if (ending === 'cancel') pointer(h.trigger, 'pointercancel');
      else {
        await act(async () => h.trigger.click());
        expect(h.card).not.toBeNull();
        await act(async () => h.trigger.click());
        expect(h.card).toBeNull();
      }
      await act(async () => h.trigger.focus());
      expect(h.card).not.toBeNull();
    },
  );

  it('allows keyboard focus opening after a press loses focus without clicking', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointerdown');
    await act(async () => h.trigger.focus());
    await act(async () => h.draft.focus());
    await act(async () => h.trigger.focus());
    expect(h.card).not.toBeNull();
    expect(h.snapshot).not.toHaveBeenCalled();
  });

  it('retains native reverse Tab from the ring', async () => {
    const h = await mount();
    await act(async () => h.trigger.focus());
    expect(key(h.trigger, 'Tab', true).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(h.trigger);
  });

  it.each(['ArrowDown', 'Tab'])(
    'skips unavailable compression and enters details with %s',
    async (entry) => {
      const h = await mount();
      await h.update({ canCompress: false });
      await act(async () => h.trigger.focus());
      expect(key(h.trigger, entry).defaultPrevented).toBe(true);
      expect(document.activeElement?.textContent).toBe('View details');
    },
  );

  it.each(['ArrowDown', 'Tab'])(
    'enters the enabled cancel action with %s when details is absent',
    async (entry) => {
      const h = await mount({ withDetails: false });
      await h.update({
        canCompress: false,
        compressing: true,
        canCancel: true,
      });
      await act(async () => h.trigger.focus());
      expect(key(h.trigger, entry).defaultPrevented).toBe(true);
      expect(document.activeElement?.textContent).toBe('Cancel compression');
    },
  );

  it.each([false, true])(
    'keeps both Tab directions in the card after starting compression (shadow: %s)',
    async (shadowPortal) => {
      const h = await mount({ shadowPortal });
      await act(async () => h.trigger.focus());
      key(h.trigger, 'ArrowDown');
      await act(async () => h.card!.querySelector('button')!.click());
      await h.update({ canCompress: false, compressing: true });
      for (const shift of [true, false]) {
        await act(async () => h.card!.focus());
        expect(key(h.card!, 'Tab', shift).defaultPrevented).toBe(true);
        const active = shadowPortal
          ? (h.portalRoot as ShadowRoot).activeElement
          : document.activeElement;
        expect(active?.textContent).toBe(
          shift ? 'View snapshot' : 'View details',
        );
      }
    },
  );

  it('enters actions from a closed card once, then preserves draft focus on later hover', async () => {
    const h = await mount();
    await act(async () => h.trigger.focus());
    key(h.trigger, 'Escape');
    await advance(200);
    expect(h.card).toBeNull();
    key(h.trigger, 'ArrowDown');
    await advance(1);
    expect(document.activeElement?.textContent).toBe('Compress context');
    key(document.activeElement!, 'Escape');
    await advance(200);
    expect(h.card).toBeNull();
    await act(async () => h.draft.focus());
    pointer(h.trigger, 'pointermove');
    await advance(300);
    expect(h.card).not.toBeNull();
    expect(document.activeElement).toBe(h.draft);
  });

  it('preserves an unseen compression failure after passing by the ring', async () => {
    const h = await mount();
    await h.update({ result: { kind: 'failed' } });
    pointer(h.trigger, 'pointermove');
    await advance(100);
    pointer(h.trigger, 'pointerout', document.body);
    await advance(151);
    expect(h.card).toBeNull();
    await act(async () => h.trigger.focus());
    expect(h.card!.querySelector('[role="alert"]')?.textContent).toBe(
      'Compression failed. You can try again.',
    );
  });

  it('shows a compression failure immediately when the ring click opens the card', async () => {
    const h = await mount();
    await h.update({ result: { kind: 'failed' } });
    await act(async () => h.trigger.click());
    expect(h.card).not.toBeNull();
    expect(h.card!.querySelector('[role="alert"]')?.textContent).toBe(
      'Compression failed. You can try again.',
    );
  });

  it('does not replay settled feedback when its owner remounts', async () => {
    const h = await mount();
    await h.update({ result: { kind: 'failed' } });
    await h.switchSession();
    await act(async () => h.trigger.focus());
    expect(h.card!.querySelector('[role="alert"]')).toBeNull();
    await h.update({ result: { kind: 'failed' } });
    expect(h.card!.querySelector('[role="alert"]')?.textContent).toBe(
      'Compression failed. You can try again.',
    );
  });

  it('preserves editor focus when Escape dismisses a pointer-only hover', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointermove');
    await advance(300);
    expect(h.card).not.toBeNull();
    key(h.draft, 'Escape');
    await advance(1);
    expect(h.card).toBeNull();
    expect(document.activeElement).toBe(h.draft);
  });

  it('keeps the hover open when focus moves to its ring, then enters actions', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointermove');
    await advance(300);
    await act(async () => h.trigger.focus());
    expect(h.card).not.toBeNull();
    key(h.trigger, 'ArrowDown');
    expect(document.activeElement?.textContent).toBe('Compress context');
  });

  it('keeps Shift+Tab inside the card from reaching host mode shortcuts', async () => {
    const h = await mount();
    await act(async () => h.trigger.focus());
    const details = h.card!.querySelectorAll('button')[1];
    await act(async () => details.focus());
    const hostShortcut = vi.fn();
    window.addEventListener('keydown', hostShortcut);
    try {
      act(() =>
        details.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Tab',
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
      expect(hostShortcut).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', hostShortcut);
    }
  });

  it.each(['ArrowDown', 'Tab'])(
    'does not consume %s when the card has no enabled action',
    async (entry) => {
      const h = await mount({ withDetails: false, withSnapshot: false });
      await h.update({ canCompress: false });
      await act(async () => h.trigger.focus());
      expect(key(h.trigger, entry).defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(h.trigger);
    },
  );

  it.each(['Enter', ' ', 'ArrowUp', 'ArrowDown'])(
    'owns %s inside the card without cancelling native button behavior',
    async (entry) => {
      const h = await mount();
      await act(async () => h.trigger.focus());
      key(h.trigger, 'ArrowDown');
      const hostShortcut = vi.fn((event: Event) => event.preventDefault());
      window.addEventListener('keydown', hostShortcut);
      try {
        expect(key(document.activeElement!, entry).defaultPrevented).toBe(
          false,
        );
        expect(hostShortcut).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener('keydown', hostShortcut);
      }
    },
  );

  it.each(['ArrowDown', 'Tab'])(
    'enters actions with %s and restores focus on Escape without reopening',
    async (entry) => {
      const h = await mount();
      expect(h.trigger.getAttribute('aria-haspopup')).toBe('dialog');
      expect(h.trigger.getAttribute('aria-expanded')).toBe('false');
      await act(async () => h.trigger.focus());
      expect(h.trigger.getAttribute('aria-expanded')).toBe('true');
      expect(h.card).not.toBeNull();
      expect(h.trigger.getAttribute('aria-controls')).toBe(h.card!.id);
      expect(document.activeElement).toBe(h.trigger);
      key(h.trigger, entry);
      expect(document.activeElement?.textContent).toBe('Compress context');
      pointer(h.card!, 'pointerout', document.body);
      await advance(200);
      expect(h.card).not.toBeNull();
      key(document.activeElement!, 'Escape');
      await advance(1);
      expect(h.card).toBeNull();
      expect(h.trigger.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(h.trigger);
      await advance(350);
      expect(h.card).toBeNull();
    },
  );

  it('preserves focus moved to the editor before Escape restoration runs', async () => {
    const h = await mount();
    await act(async () => h.trigger.focus());
    key(h.trigger, 'ArrowDown');
    key(document.activeElement!, 'Escape');
    act(() => h.draft.focus());
    await advance(1);
    expect(h.card).toBeNull();
    expect(document.activeElement).toBe(h.draft);
  });

  it.each(['Escape', 'pointer leave'])(
    'preserves keyboard focus with a shadow portal on %s',
    async (event) => {
      const h = await mount({ shadowPortal: true });
      await act(async () => h.trigger.focus());
      key(h.trigger, 'ArrowDown');
      const firstAction = h.card!.querySelector('button')!;
      expect((h.portalRoot as ShadowRoot).activeElement).toBe(firstAction);
      if (event === 'Escape') key(firstAction, 'Escape');
      else pointer(h.card!, 'pointerout', document.body);
      await advance(200);
      if (event === 'Escape') {
        expect(h.card).toBeNull();
        expect(document.activeElement).toBe(h.trigger);
      } else {
        expect(h.card).not.toBeNull();
        expect((h.portalRoot as ShadowRoot).activeElement).toBe(firstAction);
      }
    },
  );

  it('loops both Tab boundaries inside a shadow portal', async () => {
    const h = await mount({ shadowPortal: true, withCompactionSettings: true });
    await act(async () => h.trigger.focus());
    key(h.trigger, 'ArrowDown');
    const buttons = Array.from(h.card!.querySelectorAll('button'));
    expect(Array.from(buttons, (button) => button.textContent)).toEqual([
      'Compress context',
      'Compaction settings',
      'View details',
      'View snapshot',
    ]);
    const first = buttons[0]!;
    const last = buttons[buttons.length - 1]!;
    expect(last.textContent).toBe('View snapshot');
    await act(async () => last.focus());
    expect(key(last, 'Tab').defaultPrevented).toBe(true);
    expect((h.portalRoot as ShadowRoot).activeElement).toBe(first);
    act(() =>
      first.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Tab',
          shiftKey: true,
          bubbles: true,
          composed: true,
          cancelable: true,
        }),
      ),
    );
    expect((h.portalRoot as ShadowRoot).activeElement).toBe(last);
  });

  it('dismisses with Tab when a focused card loses its only enabled action', async () => {
    const h = await mount({ withDetails: false, withSnapshot: false });
    await act(async () => h.trigger.focus());
    key(h.trigger, 'ArrowDown');
    await act(async () => h.card!.querySelector('button')!.click());
    expect(document.activeElement).toBe(h.card);
    await h.update({ canCompress: false, compressing: true });
    key(h.card!, 'Tab');
    await advance(350);
    expect(h.card).toBeNull();
    expect(document.activeElement).toBe(h.trigger);
  });

  it('enters compaction settings by keyboard when it is the only action', async () => {
    const h = await mount({
      withCompactionSettings: true,
      withDetails: false,
      readOnly: true,
    });
    await act(async () => h.trigger.focus());
    key(h.trigger, 'Escape');
    await advance(200);
    expect(h.card).toBeNull();
    key(h.trigger, 'ArrowDown');
    await advance(1);
    expect(document.activeElement?.textContent).toBe('Compaction settings');
    await act(async () =>
      (document.activeElement as HTMLButtonElement).click(),
    );
    expect(h.compactionSettings).toHaveBeenCalledOnce();
    await advance(350);
    expect(h.card).toBeNull();
    expect(document.activeElement).toBe(h.trigger);
  });

  it('opens compaction settings from the popover and closes it', async () => {
    const h = await mount({ withCompactionSettings: true });
    await act(async () => h.trigger.focus());
    const button = Array.from(h.card!.querySelectorAll('button')).find(
      (b) => b.textContent === 'Compaction settings',
    )!;
    await act(async () => button.click());
    await advance(350);
    expect(h.compactionSettings).toHaveBeenCalledOnce();
    expect(h.card).toBeNull();
    expect(h.details).not.toHaveBeenCalled();
    expect(h.compress).not.toHaveBeenCalled();
    expect(h.snapshot).not.toHaveBeenCalled();
    expect(h.ancestorClick).not.toHaveBeenCalled();
  });

  it('opens details and snapshot from popover actions independently', async () => {
    const h = await mount();
    await act(async () => h.trigger.focus());
    const button = Array.from(h.card!.querySelectorAll('button')).find(
      (b) => b.textContent === 'View details',
    )!;
    key(h.trigger, 'ArrowDown');
    await act(async () => button.focus());
    await act(async () => button.click());
    await advance(350);
    expect(h.details).toHaveBeenCalledOnce();
    expect(h.snapshot).not.toHaveBeenCalled();
    expect(h.card).toBeNull();
    expect(document.activeElement).toBe(h.trigger);
    expect(h.ancestorClick).not.toHaveBeenCalled();
    key(h.trigger, 'ArrowDown');
    expect(h.card).not.toBeNull();
    const snapshotButton = Array.from(h.card!.querySelectorAll('button')).find(
      (b) => b.textContent === 'View snapshot',
    )!;
    await act(async () => snapshotButton.click());
    await advance(350);
    expect(h.card).toBeNull();
    expect(h.snapshot).toHaveBeenCalledOnce();
    expect(h.details).toHaveBeenCalledOnce();
  });

  it('preserves a new hover delay while details restores focus from the previous card', async () => {
    const h = await mount();
    await act(async () => h.trigger.focus());
    const details = h.card!.querySelectorAll('button')[1];
    await act(async () => details.focus());
    await act(async () => details.click());
    pointer(h.trigger, 'pointermove');
    await advance(1);
    expect(document.activeElement).toBe(h.trigger);
    await advance(299);
    expect(h.card).not.toBeNull();
  });

  it('uses the supplied pending and eligibility state, then shows the shared result', async () => {
    const h = await mount();
    await act(async () => h.trigger.focus());
    await h.update({ canCompress: false, compressing: true });
    const compress = h.card!.querySelector<HTMLButtonElement>('button')!;
    expect(compress.disabled).toBe(true);
    expect(compress.parentElement?.title).toBe('');
    expect(h.card!.querySelector('[role="status"]')?.textContent).toBe(
      'Compressing context…',
    );
    await act(async () => compress.click());
    expect(h.compress).not.toHaveBeenCalled();
    await h.update({ compressing: false, result: { kind: 'interrupted' } });
    expect(compress.disabled).toBe(true);
    expect(compress.parentElement?.title).toBe(
      'Requires an idle, connected session with permission to compress context.',
    );
    expect(h.card!.querySelector('[role="status"]')?.textContent).toBe(
      'Connection changed during compression. Refresh to check current usage.',
    );
    await h.update({ canCompress: true, result: { kind: 'failed' } });
    expect(compress.disabled).toBe(false);
    expect(h.card!.querySelector('[role="alert"]')?.textContent).toBe(
      'Compression failed. You can try again.',
    );
  });

  it('reports Managed completion with unknown usage and a noop without daemon readings', async () => {
    const h = await mount({ known: false, withDetails: false });
    await act(async () => h.trigger.focus());
    await h.update({ result: { kind: 'compressed' } });
    expect(h.card!.querySelector('[role="status"]')?.textContent).toBe(
      'Compression completed. Context usage refreshed.',
    );
    expect(h.card!.textContent).toContain(
      'Context usage has not been observed',
    );
    await h.update({ result: { kind: 'noop' } });
    expect(h.card!.querySelector('[role="status"]')?.textContent).toBe(
      'No compression needed.',
    );
  });

  it('dismisses a settled result on close without losing an operation that finishes later', async () => {
    const h = await mount();
    await act(async () => h.trigger.focus());
    await h.update({ result: { kind: 'failed' } });
    expect(h.card!.querySelector('[role="alert"]')).not.toBeNull();
    key(h.trigger, 'Escape');
    await advance(1);
    key(h.trigger, 'ArrowDown');
    expect(h.card!.querySelector('[role="alert"]')).toBeNull();
    await h.update({
      canCompress: false,
      compressing: true,
      result: undefined,
    });
    key(document.activeElement!, 'Escape');
    await advance(1);
    await h.update({
      canCompress: true,
      compressing: false,
      result: { kind: 'cancelled' },
    });
    key(h.trigger, 'ArrowDown');
    expect(h.card!.querySelector('[role="status"]')?.textContent).toBe(
      'Cancellation requested. Refresh to check current usage.',
    );
  });

  it('dismisses on focus leaving and discards a delayed hover when the session changes', async () => {
    const h = await mount();
    await act(async () => h.trigger.focus());
    await act(async () => h.draft.focus());
    await advance(151);
    expect(h.card).toBeNull();
    pointer(h.trigger, 'pointermove');
    await h.switchSession();
    await advance(350);
    expect(h.card).toBeNull();
  });

  it('keeps the card closed on programmatic focus return without blocking later keyboard focus', async () => {
    const h = await mount();
    h.trigger.dataset.focusRestore = '1';
    try {
      await act(async () => h.trigger.focus());
    } finally {
      delete h.trigger.dataset.focusRestore;
    }
    expect(document.activeElement).toBe(h.trigger);
    expect(h.card).toBeNull();
    // Subsequent genuine keyboard focus still opens the card normally.
    await act(async () => h.draft.focus());
    await act(async () => h.trigger.focus());
    expect(h.card).not.toBeNull();
  });
});
