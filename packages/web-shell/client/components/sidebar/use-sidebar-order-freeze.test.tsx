// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isElementScrolledPastScrollerTop,
  stabilizeSessionOrder,
  useSidebarOrderFreeze,
} from './use-sidebar-order-freeze';

interface StubSession {
  sessionId: string;
  label: string;
  running?: boolean;
}

describe('stabilizeSessionOrder', () => {
  it('returns incoming order untouched when not frozen', () => {
    const sessions: StubSession[] = [
      { sessionId: 'b', label: 'B' },
      { sessionId: 'a', label: 'A' },
    ];
    expect(stabilizeSessionOrder(sessions, null)).toEqual(sessions);
  });

  it('keeps frozen slots with latest session payloads, drops deleted rows, and appends new rows', () => {
    const incoming: StubSession[] = [
      { sessionId: 's3', label: 'S3 updated', running: true },
      { sessionId: 's1', label: 'S1' },
      { sessionId: 's4', label: 'S4 (new page)' },
      { sessionId: 's5', label: 'S5 (new page)' },
    ];
    const result = stabilizeSessionOrder(incoming, ['s1', 's2', 's3']);
    expect(result).toEqual([
      { sessionId: 's1', label: 'S1' },
      { sessionId: 's3', label: 'S3 updated', running: true },
      { sessionId: 's4', label: 'S4 (new page)' },
      { sessionId: 's5', label: 'S5 (new page)' },
    ]);
  });
});

describe('isElementScrolledPastScrollerTop', () => {
  function stubBox(top: number, height: number, scrollTop = 0): HTMLElement {
    const el = document.createElement('div');
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      writable: true,
      value: scrollTop,
    });
    el.getBoundingClientRect = () => new DOMRect(0, top, 260, height);
    return el;
  }

  it('returns false when scroller is at top or hidden/zero-height', () => {
    expect(
      isElementScrolledPastScrollerTop(stubBox(100, 800), stubBox(100, 400, 0)),
    ).toBe(false);
    expect(
      isElementScrolledPastScrollerTop(stubBox(0, 0), stubBox(100, 400, 300)),
    ).toBe(false);
  });

  it('returns false when resting at the top of a lower workspace and true once scrolled into it', () => {
    const scroller = stubBox(100, 400, 240);
    // Lower workspace's SessionList sits directly under its 32px sticky header.
    expect(isElementScrolledPastScrollerTop(stubBox(132, 900), scroller)).toBe(
      false,
    );
    // Scrolled past the first rows of the lower workspace.
    expect(isElementScrolledPastScrollerTop(stubBox(20, 900), scroller)).toBe(
      true,
    );
    // Scrolled completely past this workspace into an even lower workspace.
    expect(isElementScrolledPastScrollerTop(stubBox(-950, 900), scroller)).toBe(
      false,
    );
  });
});

describe('useSidebarOrderFreeze', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  function mountHarness(initial: {
    sessions: StubSession[];
    resetKey: string;
    disabled?: boolean;
    workspaceOffset?: number;
  }) {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    let scrollTop = 0;
    const workspaceOffset = initial.workspaceOffset ?? 32;

    function Harness({
      sessions,
      resetKey,
      disabled,
    }: {
      sessions: StubSession[];
      resetKey: string;
      disabled?: boolean;
    }) {
      const { orderedSessions, anchorRef, frozen } = useSidebarOrderFreeze(
        sessions,
        { resetKey, disabled },
      );
      return (
        <div
          data-web-shell-sidebar-body
          ref={(node) => {
            if (!node) return;
            Object.defineProperty(node, 'scrollTop', {
              configurable: true,
              get: () => scrollTop,
              set: (value: number) => {
                scrollTop = value;
              },
            });
            node.getBoundingClientRect = () => new DOMRect(0, 100, 280, 400);
          }}
        >
          <div
            data-testid="list"
            data-frozen={String(frozen)}
            ref={(node) => {
              if (node) {
                node.getBoundingClientRect = () =>
                  new DOMRect(
                    0,
                    100 + workspaceOffset - scrollTop,
                    280,
                    sessions.length * 36,
                  );
              }
              anchorRef(node);
            }}
          >
            {orderedSessions.map((session) => (
              <div
                key={session.sessionId}
                data-session-id={session.sessionId}
                data-running={String(Boolean(session.running))}
              >
                {session.label}
              </div>
            ))}
          </div>
        </div>
      );
    }

    const render = (props: {
      sessions: StubSession[];
      resetKey: string;
      disabled?: boolean;
    }) => {
      act(() => {
        root.render(
          <StrictMode>
            <Harness {...props} />
          </StrictMode>,
        );
      });
    };

    const scrollTo = (nextTop: number) => {
      scrollTop = nextTop;
      const scroller = host.querySelector<HTMLElement>(
        '[data-web-shell-sidebar-body]',
      )!;
      act(() => {
        scroller.dispatchEvent(new Event('scroll'));
      });
    };

    const renderedIds = () =>
      Array.from(host.querySelectorAll<HTMLElement>('[data-session-id]')).map(
        (el) => el.dataset.sessionId,
      );

    const renderedRunning = (id: string) =>
      host.querySelector<HTMLElement>(`[data-session-id="${id}"]`)?.dataset
        .running;

    const isFrozen = () =>
      host.querySelector<HTMLElement>('[data-testid="list"]')?.dataset
        .frozen === 'true';

    cleanup = () => {
      act(() => root.unmount());
      host.remove();
    };

    render(initial);
    return { render, scrollTo, renderedIds, renderedRunning, isFrozen };
  }

  it('freezes live promotion when scrolled past top, updates row data in place, and unfreezes at top', () => {
    const base: StubSession[] = Array.from({ length: 20 }, (_, i) => ({
      sessionId: `s${i}`,
      label: `Session ${i}`,
    }));
    const harness = mountHarness({
      sessions: base,
      resetKey: 'ws:recencyAt:0',
    });

    // At scrollTop 0, live promotion reorders immediately.
    const promotedAtTop = [
      { ...base[10]!, running: true },
      ...base.filter((_, i) => i !== 10),
    ];
    harness.render({ sessions: promotedAtTop, resetKey: 'ws:recencyAt:0' });
    expect(harness.isFrozen()).toBe(false);
    expect(harness.renderedIds()[0]).toBe('s10');

    // Reset to base and scroll to the middle of the workspace.
    harness.render({ sessions: base, resetKey: 'ws:recencyAt:0' });
    harness.scrollTo(360);
    expect(harness.isFrozen()).toBe(true);

    // Sending a message in s12 promotes s12 (and its sibling group) in incoming
    // catalog order, but the rendered list keeps s12 at index 12 with live state.
    const promotedWhileScrolled = [
      { ...base[11]!, label: 'Parent (active)' },
      { ...base[12]!, running: true },
      base[13]!,
      ...base.filter((_, i) => i < 11 || i > 13),
    ];
    harness.render({
      sessions: promotedWhileScrolled,
      resetKey: 'ws:recencyAt:0',
    });
    expect(harness.renderedIds()).toEqual(base.map((s) => s.sessionId));
    expect(harness.renderedRunning('s12')).toBe('true');

    // Scrolling back to the top releases the freeze and applies the live order.
    harness.scrollTo(0);
    expect(harness.isFrozen()).toBe(false);
    expect(harness.renderedIds().slice(0, 3)).toEqual(['s11', 's12', 's13']);
  });

  it('absorbs newly loaded pages into the frozen order and omits deleted rows', () => {
    const base: StubSession[] = Array.from({ length: 15 }, (_, i) => ({
      sessionId: `s${i}`,
      label: `Session ${i}`,
    }));
    const harness = mountHarness({
      sessions: base,
      resetKey: 'ws:recencyAt:0',
    });
    harness.scrollTo(200);

    // Load more appends s15..s17 while s5 is deleted.
    const expanded: StubSession[] = [
      ...base.filter((s) => s.sessionId !== 's5'),
      { sessionId: 's15', label: 'Session 15' },
      { sessionId: 's16', label: 'Session 16' },
      { sessionId: 's17', label: 'Session 17' },
    ];
    harness.render({ sessions: expanded, resetKey: 'ws:recencyAt:0' });
    expect(harness.renderedIds()).not.toContain('s5');
    expect(harness.renderedIds().slice(-3)).toEqual(['s15', 's16', 's17']);

    // A later live-state update promoting s16 must stay locked at the absorbed slot.
    const promotedNewPage = [
      { sessionId: 's16', label: 'Session 16', running: true },
      ...expanded.filter((s) => s.sessionId !== 's16'),
    ];
    harness.render({ sessions: promotedNewPage, resetKey: 'ws:recencyAt:0' });
    expect(harness.renderedIds().slice(-3)).toEqual(['s15', 's16', 's17']);
    expect(harness.renderedRunning('s16')).toBe('true');
  });

  it('resets immediately when resetKey changes or freezing is disabled while scrolled', () => {
    const base: StubSession[] = Array.from({ length: 15 }, (_, i) => ({
      sessionId: `s${i}`,
      label: `Session ${i}`,
    }));
    const harness = mountHarness({
      sessions: base,
      resetKey: 'ws:recencyAt:0',
    });
    harness.scrollTo(240);
    expect(harness.isFrozen()).toBe(true);

    // Explicit sort/reload change (resetKey) applies the new order immediately.
    const reversed = [...base].reverse();
    harness.render({ sessions: reversed, resetKey: 'ws:updatedAt:1' });
    expect(harness.renderedIds()[0]).toBe('s14');

    // Disabling freeze (e.g. search active) immediately unfreezes.
    harness.render({
      sessions: base,
      resetKey: 'ws:updatedAt:1',
      disabled: true,
    });
    expect(harness.isFrozen()).toBe(false);
    expect(harness.renderedIds()[0]).toBe('s0');
  });

  it('tracks a lower workspace independently of earlier workspaces above it', () => {
    const base: StubSession[] = Array.from({ length: 20 }, (_, i) => ({
      sessionId: `s${i}`,
      label: `Session ${i}`,
    }));
    // Workspace #2 starts at y=272 inside the scroller (240px workspace above + 32px header).
    const harness = mountHarness({
      sessions: base,
      resetKey: 'ws2:recencyAt:0',
      workspaceOffset: 272,
    });

    // Scrolling to the top of workspace #2 (scrollTop=240) must NOT freeze it.
    harness.scrollTo(240);
    expect(harness.isFrozen()).toBe(false);

    // Scrolling past workspace #2's top rows freezes workspace #2.
    harness.scrollTo(400);
    expect(harness.isFrozen()).toBe(true);

    // Scrolling back to the top of workspace #2 unfreezes it without reaching scrollTop=0.
    harness.scrollTo(240);
    expect(harness.isFrozen()).toBe(false);
  });
});
