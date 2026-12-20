// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import { formatClockTime } from '../utils/formatDateTime';
import { ChatContextHeader } from './ChatContextHeader';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  vi.useRealTimers();
});

function mount(
  props: Partial<Parameters<typeof ChatContextHeader>[0]> = {},
  language: WebShellLanguage = 'en',
): HTMLDivElement {
  // Unmount the previous root: a header with an active countdown stays
  // subscribed to the module-level shared-now ticker, and an orphaned
  // subscription pins a stale `interval` that never fires again.
  act(() => root?.unmount());
  container?.remove();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <ChatContextHeader
          content="Session title"
          environmentOpen={false}
          environmentAvailable
          rightPanelOpen={false}
          rightPanelAvailable={false}
          onToggleEnvironment={vi.fn()}
          onToggleRightPanel={vi.fn()}
          {...props}
        />
      </I18nProvider>,
    );
  });
  return container;
}

describe('ChatContextHeader loop wakeups', () => {
  it("shows the open session's pending loop wakeup chip", () => {
    const fireAt = Date.now() + 60_000;
    const view = mount({ loopNextTickAt: fireAt });
    const chip = view.querySelector<HTMLElement>(
      '[data-testid="chat-header-loop-wakeup"]',
    );
    const label = `Loop · next tick ${formatClockTime(fireAt)}`;
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toBe(label);
    expect(chip?.getAttribute('title')).toBe(label);
  });

  it('hides the loop-wakeup chip for a past tick or an unknown one', () => {
    const past = mount({ loopNextTickAt: Date.now() - 1_000 });
    expect(
      past.querySelector('[data-testid="chat-header-loop-wakeup"]'),
    ).toBeNull();

    const unknown = mount();
    expect(
      unknown.querySelector('[data-testid="chat-header-loop-wakeup"]'),
    ).toBeNull();
  });

  it('retires the loop-wakeup chip within one second of the tick firing (R1-7)', () => {
    vi.useFakeTimers();
    const fireAt = Date.now() + 1_500;
    const view = mount({ loopNextTickAt: fireAt });
    expect(
      view.querySelector('[data-testid="chat-header-loop-wakeup"]'),
    ).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(
      view.querySelector('[data-testid="chat-header-loop-wakeup"]'),
    ).toBeNull();
  });

  it('retires the chip after a between-ticks re-render following the fire (R4-1)', () => {
    vi.useFakeTimers();
    const fireAt = Date.now() + 1_500;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderHeader = () => {
      act(() => {
        root!.render(
          <I18nProvider language="en">
            <ChatContextHeader
              content="Session title"
              environmentOpen={false}
              environmentAvailable
              rightPanelOpen={false}
              rightPanelAvailable={false}
              onToggleEnvironment={vi.fn()}
              onToggleRightPanel={vi.fn()}
              loopNextTickAt={fireAt}
            />
          </I18nProvider>,
        );
      });
    };
    renderHeader();
    const chip = () =>
      container!.querySelector('[data-testid="chat-header-loop-wakeup"]');
    expect(chip()).not.toBeNull();

    // First 1 Hz tick: the shared `now` (t0+1000) is still before the fire.
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(chip()).not.toBeNull();

    // A turn starts at the fire: an unrelated re-render lands between ticks,
    // with `now` frozen below the fire while `Date.now()` is past it. The
    // ticker gate must not unsubscribe the only clock that retires the chip.
    act(() => {
      vi.advanceTimersByTime(550);
    });
    act(() => {
      renderHeader();
    });
    expect(chip()).not.toBeNull();

    // The next tick retires the chip, and it stays gone.
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(chip()).toBeNull();
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(chip()).toBeNull();
  });
});
