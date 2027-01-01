// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, StrictMode, useLayoutEffect, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VirtualItem, Virtualizer } from '@tanstack/react-virtual';
import { useMessageLocate, type LocateFlashTarget } from './useMessageLocate';

import { tableWindows } from '../utils/table-copy-spacers';

class FakeHighlight {
  readonly ranges = new Set<Range>();
  add = (range: Range) => this.ranges.add(range);
  delete = (range: Range) => this.ranges.delete(range);
  get size() {
    return this.ranges.size;
  }
}

const TARGET: LocateFlashTarget = {
  messageId: 'a1',
  searchMatch: {
    snippet: 'Second copy of retry backoff with jitter.',
    matchStart: 15,
    matchEnd: 28,
  },
};
const row = (size: number): VirtualItem => ({
  key: 'row-a1',
  index: 0,
  start: 0,
  end: size,
  size,
  lane: 0,
});
const tick = (ms = 20) => act(() => vi.advanceTimersByTime(ms));

describe('useMessageLocate', () => {
  let root: Root | null = null;
  let host: HTMLDivElement;
  let highlights: Map<string, FakeHighlight>;

  beforeEach(() => {
    vi.useFakeTimers();
    highlights = new Map();
    vi.stubGlobal('Highlight', FakeHighlight);
    vi.stubGlobal('CSS', { highlights });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function mountHarness() {
    const scrollToOffset = vi.fn();
    const virtualizer = {
      scrollToOffset,
      shouldAdjustScrollPositionOnItemSizeChange: undefined,
    } as unknown as Virtualizer<HTMLElement, Element>;
    const scrollGeneration = { current: 1 };
    let api!: ReturnType<typeof useMessageLocate>;

    interface RenderOpts {
      showRow?: boolean;
      rowEpoch?: number;
      virtualItems?: VirtualItem[];
      strict?: boolean;
      flashOnMount?: boolean;
      flashClearOnMount?: boolean;
    }

    function Harness({
      showRow = false,
      rowEpoch = 1,
      virtualItems = [],
      flashOnMount = false,
      flashClearOnMount = false,
    }: RenderOpts) {
      const containerRef = useRef<HTMLDivElement | null>(null);
      api = useMessageLocate({
        containerRef,
        frozenViewportRef: { current: false },
        scrollGeneration,
        userScrollGeneration: { current: 0 },
        useVirtualScroll: true,
        virtualItems,
        virtualizer,
      });
      const fired = useRef(false);
      useLayoutEffect(() => {
        if (!(flashOnMount || flashClearOnMount) || fired.current) return;
        fired.current = true;
        api.flashMessage(TARGET, 'row-a1', 1, 0);
        if (flashClearOnMount) api.clearFlash();
      }, [flashClearOnMount, flashOnMount]);
      return (
        <div ref={containerRef} data-testid="scroll-container">
          {showRow && (
            <div key={rowEpoch} data-message-row-key="row-a1">
              <div data-markdown-source="assistant">
                <p>First copy of retry backoff.</p>
                <p>Second copy of retry backoff with jitter.</p>
              </div>
            </div>
          )}
        </div>
      );
    }

    const render = (opts: RenderOpts) =>
      act(() => {
        const tree = <Harness {...opts} />;
        root!.render(opts.strict ? <StrictMode>{tree}</StrictMode> : tree);
      });
    return {
      render,
      renderRow: (opts: RenderOpts & { size?: number } = {}) =>
        render({
          ...opts,
          showRow: true,
          virtualItems: [row(opts.size ?? 80)],
        }),
      flash: (
        opts: { clear?: boolean; generation?: number; advance?: number } = {},
      ) =>
        act(() => {
          api.flashMessage(TARGET, 'row-a1', 1, 0);
          if (opts.clear) api.clearFlash();
          if (opts.generation !== undefined) {
            scrollGeneration.current = opts.generation;
          }
          vi.advanceTimersByTime(opts.advance ?? 20);
        }),
      scrollToOffset,
      getApi: () => api,
      unmount: () => {
        if (root) act(() => root!.unmount());
        root = null;
      },
    };
  }

  it('centers a sticky header without scrolling its table', () => {
    const h = mountHarness();
    h.renderRow();
    const outer = host.querySelector<HTMLElement>(
      '[data-testid="scroll-container"]',
    )!;
    Object.defineProperty(outer, 'clientHeight', { value: 700 });
    const body = host.querySelector<HTMLElement>('[data-markdown-source]')!;
    const box = document.createElement('div');
    box.dataset.rowWindow = 'true';
    body.replaceChildren(box);
    const table = document.createElement('table');
    box.append(table);
    const header = document.createElement('th');
    table.createTHead().insertRow().append(header);
    header.textContent = TARGET.searchMatch!.snippet;
    box.scrollTop = 500;
    box.getBoundingClientRect = () => new DOMRect(0, 100, 500, 700);
    Object.defineProperty(box, 'clientHeight', { value: 700 });
    header.getBoundingClientRect = () => new DOMRect(0, 100, 500, 40);
    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([
      new DOMRect(0, 105, 80, 20),
    ] as unknown as DOMRectList);
    h.flash();
    tick(60);
    expect.soft(box.scrollTop).toBe(500);
    expect(h.scrollToOffset).toHaveBeenCalledWith(-235);
    expect(box.scrollLeft).toBe(0);
    vi.mocked(Range.prototype.getClientRects).mockReturnValue([
      new DOMRect(880, 105, 80, 20),
    ] as unknown as DOMRectList);
    h.flash();
    tick(60);
    expect(box.scrollLeft).toBe(670);
    expect(box.scrollTop).toBe(500);
  });

  it.each(['ltr', 'rtl'])(
    'reveals a header match behind a frozen column in %s',
    (dir) => {
      const h = mountHarness();
      h.renderRow();
      const body = host.querySelector<HTMLElement>('[data-markdown-source]')!;
      body.innerHTML =
        '<div data-row-window><table><thead><tr><th data-frozen-column></th><th></th></tr></thead></table></div>';
      const box = body.firstElementChild as HTMLElement;
      box.style.direction = dir;
      const rtl = dir === 'rtl';
      box.scrollLeft = rtl ? -400 : 400;
      box.scrollTop = 500;
      box.getBoundingClientRect = () => new DOMRect(0, 100, 500, 700);
      const [frozen, header] = box.querySelectorAll('th');
      frozen!.getBoundingClientRect = () =>
        new DOMRect(rtl ? 300 : 0, 100, 200, 40);
      header!.textContent = TARGET.searchMatch!.snippet;
      vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([
        new DOMRect(rtl ? 395 : 45, 110, 60, 20),
      ] as unknown as DOMRectList);
      h.flash();
      tick(60);
      expect(box.scrollLeft).toBe(rtl ? -125 : 125);
      expect(box.scrollTop).toBe(500);
    },
  );

  it('waits for the logical match across repeated window shifts', () => {
    const h = mountHarness();
    h.renderRow();
    const body = host.querySelector<HTMLElement>('[data-markdown-source]')!;
    const box = document.createElement('div');
    box.dataset.rowWindow = 'true';
    body.replaceChildren(box);
    const table = document.createElement('table');
    box.append(table);
    const cell = table.insertRow().insertCell();
    table.tBodies[0]!.dataset.tableRowIndex = '0';
    const gap = table.createTBody();
    gap.dataset.selectionCopyIgnore = 'true';
    const text = ['First copy of retry backoff.', TARGET.searchMatch!.snippet];
    cell.textContent = text[0]!;
    const reveal = vi.fn();
    tableWindows.set(box, {
      text: () => text,
      reveal,
      expand: vi.fn(),
      takeSnapshot: () => [],
    });
    h.flash();
    tick(60);
    expect(reveal).toHaveBeenCalledWith(1);
    expect(reveal).toHaveBeenCalledTimes(2);
    expect(highlights.size).toBe(0);
    gap.remove();
    cell.textContent = text[1]!;
    tick(100);
    const active = highlights.get('qwen-conversation-search')!;
    expect(active.size).toBe(1);
    expect([...active.ranges][0]?.startContainer.textContent).toBe(text[1]);
    const header = document.createElement('th');
    table.createTHead().insertRow().append(header);
    box.scrollTop = 500;
    box.getBoundingClientRect = () => new DOMRect(0, 100, 500, 735);
    Object.defineProperty(box, 'clientHeight', { value: 720 });
    header.getBoundingClientRect = () => new DOMRect(0, 100, 500, 40);
    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([
      new DOMRect(0, 110, 80, 20),
    ] as unknown as DOMRectList);
    cell.scrollIntoView = vi.fn();
    h.flash();
    tick(60);
    expect(reveal).toHaveBeenCalledTimes(2);
    expect(cell.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(box.scrollTop).toBe(140);
  });

  it('expands a clipped match and measures again before scrolling', () => {
    const h = mountHarness();
    h.renderRow();
    const body = host.querySelector<HTMLElement>('[data-markdown-source]')!;
    body.innerHTML =
      '<div data-row-window><table><tbody><tr><td><div data-overflow-tooltip="cell"></div></td></tr></tbody></table></div>';
    const box = body.firstElementChild as HTMLElement;
    const text = body.querySelector<HTMLElement>('[data-overflow-tooltip]')!;
    text.textContent = TARGET.searchMatch!.snippet;
    Object.defineProperty(box, 'clientHeight', { value: 500 });
    text.getBoundingClientRect = () => new DOMRect(0, 50, 200, 60);
    const expand = vi.fn(() => {
      delete text.dataset.overflowTooltip;
    });
    tableWindows.set(box, {
      text: () => [],
      reveal: vi.fn(),
      expand,
      takeSnapshot: () => [],
    });
    vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(
      () =>
        [
          new DOMRect(0, text.dataset.overflowTooltip ? 1500 : 210, 80, 20),
        ] as unknown as DOMRectList,
    );
    h.flash();
    tick(160);
    expect(expand).toHaveBeenCalledTimes(1);
    expect(box.scrollTop).toBe(0);
    expect(h.scrollToOffset).toHaveBeenCalledWith(220);
    expect(highlights.get('qwen-conversation-search')?.size).toBe(1);
  });

  it('highlights a quote on row mount without remount resurrection', () => {
    const h = mountHarness();
    h.render({ showRow: false });
    h.flash();
    expect(h.getApi().flashTarget?.messageId).toBe('a1');
    expect(highlights.size).toBe(0);
    h.renderRow();
    tick();
    const active = highlights.get('qwen-conversation-search');
    expect(active?.size).toBe(1);
    const [range] = [...active!.ranges];
    expect(range?.toString()).toBe('retry backoff');
    expect(range?.startContainer.textContent).toContain('Second copy');
    tick(1600);
    expect(h.getApi().flashTarget).toBeNull();
    expect(highlights.size).toBe(0);
    h.renderRow({ rowEpoch: 2, size: 84 });
    tick(50);
    expect(h.getApi().flashTarget).toBeNull();
    expect(highlights.size).toBe(0);
  });
  it('dismisses on Escape/clearFlash and prevents pending rAF resurrection', () => {
    const h = mountHarness();
    h.renderRow();
    h.flash({ clear: true, advance: 50 });
    expect(h.getApi().flashTarget).toBeNull();
    expect(highlights.size).toBe(0);
    h.flash();
    tick();
    expect(highlights.get('qwen-conversation-search')?.size).toBe(1);
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(h.getApi().flashTarget).toBeNull();
    expect(highlights.size).toBe(0);
    h.renderRow({ rowEpoch: 2, size: 90 });
    tick(50);
    expect(h.getApi().flashTarget).toBeNull();
    expect(highlights.size).toBe(0);
  });

  it.each([
    ['layout flash', { flashOnMount: true }, false, true],
    ['cleared flash', { flashClearOnMount: true }, false, false],
    ['mount clearFlash', { flashOnMount: true }, true, false],
  ] as const)('StrictMode keeps %s safe', (_name, opts, clearAfter, active) => {
    const h = mountHarness();
    h.renderRow({ strict: true, ...opts });
    if (clearAfter) {
      act(() => {
        h.getApi().clearFlash();
        vi.advanceTimersByTime(50);
      });
    } else {
      tick();
      tick();
    }
    expect(h.getApi().flashTarget?.messageId ?? null).toBe(
      active ? 'a1' : null,
    );
    expect(highlights.size).toBe(active ? 1 : 0);
  });
  it('drops a pending flash when scroll generation changes first', () => {
    const h = mountHarness();
    h.renderRow();
    h.flash({ generation: 2, advance: 50 });
    expect(h.getApi().flashTarget).toBeNull();
    expect(highlights.size).toBe(0);
  });
  it('cancels a pending flash frame on unmount', () => {
    const h = mountHarness();
    h.renderRow({ flashOnMount: true });
    const cancelSpy = vi.spyOn(globalThis, 'cancelAnimationFrame');
    h.unmount();
    expect(cancelSpy).toHaveBeenCalled();
    tick(50);
    expect(highlights.size).toBe(0);
  });
  it('degrades gracefully when quoted text is gone', () => {
    const h = mountHarness();
    h.renderRow();
    expect(() => {
      act(() => {
        h.getApi().flashMessage(
          {
            messageId: 'a1',
            searchMatch: {
              snippet: 'deleted phrase that no longer exists',
              matchStart: 0,
              matchEnd: 14,
            },
          },
          'row-a1',
          1,
          0,
        );
        vi.advanceTimersByTime(50);
      });
    }).not.toThrow();
    expect(h.getApi().flashTarget?.messageId).toBe('a1');
    expect(highlights.size).toBe(0);
  });
});
