// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, getTranslator, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { EnhancedMarkdownTable } from './EnhancedMarkdownTable';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const cssSource = readFileSync(
  join(
    dirname(fileURLToPath(import.meta.url)),
    'EnhancedMarkdownTable.module.css',
  ),
  'utf8',
);

const mountedRoots: Root[] = [];

afterEach(() => {
  while (mountedRoots.length > 0) {
    const root = mountedRoots.pop();
    act(() => {
      root?.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function renderTable(
  children: ReactNode,
  language: WebShellLanguage = 'en',
): { container: HTMLDivElement; portalRoot: HTMLDivElement } {
  const host = document.createElement('div');
  const container = document.createElement('div');
  const portalRoot = document.createElement('div');
  portalRoot.dataset.webShellPortalRoot = '';
  host.append(container, portalRoot);
  document.body.appendChild(host);
  const root = createRoot(container);
  mountedRoots.push(root);
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <EnhancedMarkdownTable>{children}</EnhancedMarkdownTable>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  });
  return { container, portalRoot };
}

function dataCell(
  root: ParentNode,
  rowIndex: number,
  columnIndex: number,
): HTMLTableCellElement {
  const cell = root.querySelector<HTMLTableCellElement>(
    `td[data-row-index="${rowIndex}"][data-column-index="${columnIndex}"]`,
  );
  if (!cell) {
    throw new Error(`Cell (${rowIndex}, ${columnIndex}) not found`);
  }
  return cell;
}

function click(element: Element) {
  act(() => {
    (element as HTMLElement).click();
  });
}

function openDensityMenu(container: HTMLElement) {
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Table density"]',
  )!;
  act(() => {
    trigger.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
    trigger.click();
  });
}

function doubleClick(element: Element) {
  act(() => {
    element.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  });
}

function dragCells(from: HTMLTableCellElement, to: HTMLTableCellElement) {
  act(() => {
    from.dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, button: 0 }),
    );
  });
  act(() => {
    to.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  act(() => {
    window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
}

function touchEvent(
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  points: Array<{ clientX: number; clientY: number }>,
): TouchEvent {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'touches', { value: points });
  Object.defineProperty(event, 'targetTouches', { value: points });
  Object.defineProperty(event, 'changedTouches', { value: points });
  return event as TouchEvent;
}

function textButton(root: ParentNode, label: string): HTMLButtonElement {
  const found = Array.from(
    root.querySelectorAll<HTMLButtonElement>('button'),
  ).find((btn) => btn.textContent?.trim() === label);
  if (!found) {
    throw new Error(`Button "${label}" not found`);
  }
  return found;
}

function rowTexts(root: ParentNode): string[] {
  return Array.from(root.querySelectorAll('tbody tr')).map((row) =>
    Array.from(row.querySelectorAll('td'))
      .slice(1)
      .map((cell) => cell.textContent?.trim() ?? '')
      .join('|'),
  );
}

describe('CSS contracts for soft line clamping, tabular-nums, and numeric alignment', () => {
  it('defines per-density max-line tokens instead of a hard single-line clamp', () => {
    expect(cssSource).toMatch(
      /\.densityCompact\s*\{[^}]*--table-cell-max-lines:\s*2;/,
    );
    expect(cssSource).toMatch(
      /\.densityStandard\s*\{[^}]*--table-cell-max-lines:\s*3;/,
    );
    expect(cssSource).toMatch(
      /\.densityComfortable\s*\{[^}]*--table-cell-max-lines:\s*3;/,
    );
    expect(cssSource).toMatch(
      /\.measureClampedCells \.cellText,\s*\.measureClampedCells \.detailValueText,\s*\.cellContentCollapsed \.cellText,\s*\.detailValueCollapsed \.detailValueText\s*\{[^}]*-webkit-line-clamp:\s*var\(--table-cell-max-lines,\s*3\);/,
    );
  });

  it('enables tabular-nums on data cells and logical end alignment on numeric columns', () => {
    expect(cssSource).toMatch(
      /\.cell\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/,
    );
    expect(cssSource).toMatch(
      /\.numericHeaderCell,\s*\.numericCell\s*\{[^}]*text-align:\s*end;/,
    );
    expect(cssSource).toMatch(
      /\.numericHeaderCell \.headerText\s*\{[^}]*flex:\s*1 1 auto;[^}]*text-align:\s*end;/,
    );
    expect(cssSource).toMatch(
      /\.cellDialogValue\s*\{[^}]*max-height:\s*min\(60dvh,\s*480px\);/,
    );
    expect(cssSource).toMatch(
      /\.landscapePortalRoot \.cellDialogValue\s*\{[^}]*max-height:\s*min\(55dvw,\s*260px\);/,
    );
  });
});

describe('soft line clamping without the 60-character cliff', () => {
  it('applies uniform collapsed clamping and overflow tooltip targets to 55-char and 65-char cells alike', () => {
    vi.useFakeTimers();
    const text55 = 'A'.repeat(55);
    const text65 = 'B'.repeat(65);
    const { container, portalRoot } = renderTable([
      <thead key="h">
        <tr>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="b">
        <tr>
          <td>{text55}</td>
        </tr>
        <tr>
          <td>{text65}</td>
        </tr>
      </tbody>,
    ]);

    click(textButton(container, 'Collapse text'));
    const cell55 = dataCell(container, 0, 0);
    const cell65 = dataCell(container, 1, 0);
    expect(
      cell55.querySelector('[class*="cellContentCollapsed"]'),
    ).not.toBeNull();
    expect(
      cell65.querySelector('[class*="cellContentCollapsed"]'),
    ).not.toBeNull();

    const target55 = cell55.querySelector<HTMLElement>(
      '[data-overflow-tooltip="cell"]',
    )!;
    expect(target55).not.toBeNull();
    Object.defineProperty(target55, 'clientHeight', {
      configurable: true,
      value: 44,
    });
    Object.defineProperty(target55, 'scrollHeight', {
      configurable: true,
      value: 88,
    });

    act(() => {
      target55.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    expect(
      portalRoot.querySelector('[data-overflow-tooltip-content]')?.textContent,
    ).toBe(text55);

    click(textButton(container, 'Expand text'));
    expect(cell55.querySelector('[class*="cellContentCollapsed"]')).toBeNull();
    expect(cell55.querySelector('[data-overflow-tooltip]')).toBeNull();
    expect(cell65.querySelector('[class*="cellContentCollapsed"]')).toBeNull();
    expect(textButton(container, 'Collapse text')).toBeDefined();
  });

  it('keeps the focused text toggle mounted when a <=60-char cell overflows visually', () => {
    const shortOverflowText =
      'Compact narrow-column summary that wraps past 3 lines.';
    expect(shortOverflowText.length).toBeLessThanOrEqual(60);

    const resizeCallbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          resizeCallbacks.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );

    const { container } = renderTable([
      <thead key="h">
        <tr>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="b">
        <tr>
          <td>{shortOverflowText}</td>
        </tr>
      </tbody>,
    ]);

    expect(container.textContent).not.toMatch(/(?:Expand|Collapse) text/);

    const cellText = dataCell(container, 0, 0).querySelector<HTMLElement>(
      '[class*="cellText"]',
    )!;
    const readHeight = vi.fn(() =>
      cellText.closest('[class*="measureClampedCells"]') ||
      cellText.dataset.overflowTooltip === 'cell'
        ? 44
        : 96,
    );
    Object.defineProperty(cellText, 'clientHeight', {
      configurable: true,
      get: readHeight,
    });
    Object.defineProperty(cellText, 'scrollHeight', {
      configurable: true,
      value: 96,
    });

    act(() => {
      for (const cb of resizeCallbacks) {
        cb([], {} as ResizeObserver);
      }
    });

    const toggle = textButton(container, 'Collapse text');
    expect(
      container.querySelector('[class*="measureClampedCells"]'),
    ).toBeNull();

    toggle.focus();
    click(toggle);
    expect(textButton(container, 'Expand text')).toBe(toggle);
    expect(document.activeElement).toBe(toggle);
    expect(cellText.dataset.overflowTooltip).toBe('cell');
    click(toggle);
    expect(textButton(container, 'Collapse text')).toBe(toggle);
    expect(
      dataCell(container, 0, 0).querySelector('[data-overflow-tooltip]'),
    ).toBeNull();

    readHeight.mockClear();
    click(container.querySelector('button[aria-label="Sort by Note"]')!);
    openDensityMenu(container);
    expect(readHeight).not.toHaveBeenCalled();
  });

  it('restores both scroll offsets if the probe clamp moves the scroller', () => {
    const { container, portalRoot } = renderTable([
      <thead key="h">
        <tr>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="b">
        <tr>
          <td>{'A long note. '.repeat(20)}</td>
        </tr>
      </tbody>,
    ]);
    const cellText = dataCell(container, 0, 0).querySelector<HTMLElement>(
      '[class*="cellText"]',
    )!;
    const scroller = container.querySelector('table')!.parentElement!;
    scroller.scrollTop = 600;
    scroller.scrollLeft = 200;

    // jsdom does not apply browser scroll bounds when the clamp changes layout.
    Object.defineProperty(cellText, 'clientHeight', {
      get: () => {
        if (scroller.className.includes('measureClampedCells')) {
          scroller.scrollTop = 20;
          scroller.scrollLeft = 10;
        }
        return 44;
      },
    });
    Object.defineProperty(cellText, 'scrollHeight', { value: 120 });
    const scrollTo = vi.fn((options: ScrollToOptions) => {
      expect(scroller.className).not.toContain('measureClampedCells');
      scroller.scrollTop = options.top!;
      scroller.scrollLeft = options.left!;
    });
    Object.defineProperty(scroller, 'scrollTo', { value: scrollTo });

    openDensityMenu(container);
    const compact = portalRoot.querySelector(
      '[role="menuitemradio"][data-value="compact"]',
    );
    expect(compact).not.toBeNull();
    click(compact!);

    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({
      top: 600,
      left: 200,
      behavior: 'instant',
    });
    expect(scroller.scrollTop).toBe(600);
    expect(scroller.scrollLeft).toBe(200);
  });

  it('tracks the 2-line compact threshold for 3-line notes without a 60-char trigger', () => {
    const threeShortLines = 'Line 1\nLine 2\nLine 3';
    expect(threeShortLines.length).toBeLessThan(60);
    const { container, portalRoot } = renderTable([
      <thead key="h">
        <tr>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="b">
        <tr>
          <td>{threeShortLines}</td>
        </tr>
      </tbody>,
    ]);

    expect(container.textContent).not.toMatch(/(?:Expand|Collapse) text/);

    openDensityMenu(container);
    const compactItem = portalRoot.querySelector<HTMLElement>(
      '[role="menuitemradio"][data-value="compact"]',
    )!;
    expect(compactItem).not.toBeNull();
    click(compactItem);

    expect(textButton(container, 'Collapse text')).toBeDefined();
  });
});

describe('cell details dialog typography, column context, and all-touch double-tap', () => {
  it('renders regular weight, responsive height class, and column name in the cell dialog title', () => {
    const stackTrace =
      'Stack trace line 1\nStack trace line 2\nStack trace line 3';
    const { container, portalRoot } = renderTable([
      <thead key="h">
        <tr>
          <th>Error Details</th>
        </tr>
      </thead>,
      <tbody key="b">
        <tr>
          <td>{stackTrace}</td>
        </tr>
      </tbody>,
    ]);

    doubleClick(dataCell(container, 0, 0));

    const dialog = portalRoot.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain(
      'Current field value · Error Details',
    );

    const valueBox = dialog?.querySelector<HTMLElement>(
      '[class*="cellDialogValue"]',
    );
    expect(valueBox).not.toBeNull();
    expect(valueBox?.className).toContain('font-normal');
    expect(valueBox?.className).not.toContain('font-semibold');
    expect(valueBox?.className).not.toContain('max-h-[200px]');
    // Multi-line stack traces must keep their line breaks in the dialog.
    expect(valueBox?.className).toContain('whitespace-pre-wrap');
    expect(valueBox?.textContent).toBe(stackTrace);
  });

  it('pins readability catalog keys across all five locales and renders localized dialog titles', () => {
    const expected: Record<WebShellLanguage, string> = {
      en: 'Current field value · Latency',
      'zh-CN': '当前字段值 · Latency',
      'zh-TW': '當前欄位值 · Latency',
      ru: 'Значение текущего поля · Latency',
      ar: 'قيمة الحقل الحالية · Latency',
      ja: '現在のフィールド値 · Latency',
    };
    for (const [locale, title] of Object.entries(expected) as Array<
      [WebShellLanguage, string]
    >) {
      expect(
        getTranslator(locale)('markdownTable.readability.cellDialogTitle', {
          column: 'Latency',
        }),
      ).toBe(title);
      expect(
        getTranslator(locale)('markdownTable.readability.cellDialogTitle', {}),
      ).toBe(getTranslator(locale)('markdownTable.cellDialogTitle'));
    }

    const { container, portalRoot } = renderTable(
      [
        <thead key="h">
          <tr>
            <th>耗时</th>
          </tr>
        </thead>,
        <tbody key="b">
          <tr>
            <td>120 ms</td>
          </tr>
        </tbody>,
      ],
      'zh-CN',
    );
    doubleClick(dataCell(container, 0, 0));
    expect(portalRoot.querySelector('[role="dialog"]')?.textContent).toContain(
      '当前字段值 · 耗时',
    );
  });

  it('opens cell details on portrait inline double-tap, respects cancel points, and suppresses duplicate dblclick', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const { container, portalRoot } = renderTable([
      <thead key="h">
        <tr>
          <th>Endpoint</th>
          <th>Latency</th>
        </tr>
      </thead>,
      <tbody key="b">
        <tr>
          <td>/api/status</td>
          <td>120 ms</td>
        </tr>
        <tr>
          <td>/api/sessions</td>
          <td>1.2 s</td>
        </tr>
      </tbody>,
    ]);

    const tap = (
      target: Element,
      options: { dx?: number; dy?: number } = {},
    ) => {
      const end = touchEvent('touchend', []);
      act(() => {
        target.dispatchEvent(
          touchEvent('touchstart', [{ clientX: 20, clientY: 20 }]),
        );
        if (options.dx || options.dy) {
          target.dispatchEvent(
            touchEvent('touchmove', [
              {
                clientX: 20 + (options.dx ?? 0),
                clientY: 20 + (options.dy ?? 0),
              },
            ]),
          );
        }
        target.dispatchEvent(end);
      });
      return end.defaultPrevented;
    };

    const cellA = dataCell(container, 0, 0);
    const cellB = dataCell(container, 0, 1);
    const hasDialog = () =>
      portalRoot.querySelector('[role="dialog"]') !== null;

    // Different cells must not pair
    tap(cellA);
    tap(cellB);
    expect(hasDialog()).toBe(false);

    // Exceeding the 350ms window must not pair
    vi.advanceTimersByTime(351);
    expect(tap(cellB)).toBe(false);
    expect(hasDialog()).toBe(false);

    // Dragging beyond 8px slop cancels the window
    tap(cellB, { dx: 20 });
    expect(tap(cellB)).toBe(false);
    expect(hasDialog()).toBe(false);

    // Tapping a toolbar button between taps interrupts the window
    const densityButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Table density"]',
    )!;
    tap(densityButton);
    expect(tap(cellB)).toBe(false);
    expect(hasDialog()).toBe(false);

    // Scrolling interrupts the window
    const scroller = container.querySelector('table')!.parentElement!;
    act(() => {
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(tap(cellB)).toBe(false);
    expect(hasDialog()).toBe(false);

    // Two quick taps on the same cell in inline portrait mode open the dialog,
    // even when the browser fires compatibility mousedown/mouseup after tap 1.
    act(() => {
      cellB.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    vi.advanceTimersByTime(200);
    expect(tap(cellB)).toBe(true);
    expect(hasDialog()).toBe(true);
    expect(portalRoot.querySelector('[role="dialog"]')?.textContent).toContain(
      'Current field value · Latency',
    );

    // A follow-up synthetic browser dblclick within the suppression window
    // must not reopen/reset the cell dialog (copied state stays intact).
    await act(async () => {
      textButton(portalRoot, 'Copy').click();
      await Promise.resolve();
    });
    expect(portalRoot.querySelector('[role="dialog"]')?.textContent).toContain(
      'Copied!',
    );
    doubleClick(cellB);
    expect(portalRoot.querySelector('[role="dialog"]')?.textContent).toContain(
      'Copied!',
    );

    // Multi-touch and long-press drag must cancel double-tap and not open details
    click(textButton(portalRoot, 'Close'));
    expect(hasDialog()).toBe(false);
    vi.advanceTimersByTime(600);
    tap(cellA);
    act(() => {
      cellA.dispatchEvent(
        touchEvent('touchstart', [
          { clientX: 20, clientY: 20 },
          { clientX: 80, clientY: 20 },
        ]),
      );
      cellA.dispatchEvent(touchEvent('touchend', []));
    });
    expect(tap(cellA)).toBe(false);
    expect(hasDialog()).toBe(false);

    // Holding past 300ms enters drag selection and does not trigger double-tap
    act(() => {
      cellA.dispatchEvent(
        touchEvent('touchstart', [{ clientX: 20, clientY: 20 }]),
      );
      vi.advanceTimersByTime(320);
      cellA.dispatchEvent(touchEvent('touchend', []));
    });
    expect(hasDialog()).toBe(false);
  });

  it('falls back to default column index label when header is empty and renders RTL Arabic title', () => {
    const { container, portalRoot } = renderTable(
      [
        <thead key="h">
          <tr>
            <th />
            <th>الزمن</th>
          </tr>
        </thead>,
        <tbody key="b">
          <tr>
            <td>Alpha</td>
            <td>120 ms</td>
          </tr>
        </tbody>,
      ],
      'ar',
    );
    doubleClick(dataCell(container, 0, 0));
    expect(portalRoot.querySelector('[role="dialog"]')?.textContent).toContain(
      'قيمة الحقل الحالية · العمود 1',
    );
    click(
      portalRoot.querySelector<HTMLButtonElement>(
        'button[aria-label="إغلاق"]',
      )!,
    );
    doubleClick(dataCell(container, 0, 1));
    expect(portalRoot.querySelector('[role="dialog"]')?.textContent).toContain(
      'قيمة الحقل الحالية · الزمن',
    );
  });

  it('opens cell details on double-tap inside non-rotated fullscreen as well', () => {
    vi.useFakeTimers();
    const { container, portalRoot } = renderTable([
      <thead key="h">
        <tr>
          <th>Endpoint</th>
          <th>Latency</th>
        </tr>
      </thead>,
      <tbody key="b">
        <tr>
          <td>/api/status</td>
          <td>120 ms</td>
        </tr>
      </tbody>,
    ]);

    click(container.querySelector('button[aria-label="Fullscreen"]')!);
    const fullscreenDialog =
      portalRoot.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(fullscreenDialog).not.toBeNull();
    expect(fullscreenDialog.dataset.tableFullscreenLandscape).toBeUndefined();

    const fsCell = dataCell(fullscreenDialog, 0, 1);
    const tap = (target: Element) => {
      const end = touchEvent('touchend', []);
      act(() => {
        target.dispatchEvent(
          touchEvent('touchstart', [{ clientX: 20, clientY: 20 }]),
        );
        target.dispatchEvent(end);
      });
      return end.defaultPrevented;
    };
    expect(tap(fsCell)).toBe(false);
    vi.advanceTimersByTime(150);
    expect(tap(fsCell)).toBe(true);
    expect(portalRoot.textContent).toContain('Current field value · Latency');
  });
});

describe('numeric auto right-alignment, engineering unit sorting, and safe statistics', () => {
  it('auto right-aligns numeric columns unless Markdown sets an explicit textAlign', () => {
    const { container } = renderTable([
      <thead key="h">
        <tr>
          <th>Service</th>
          <th>Latency</th>
          <th>Size</th>
          <th style={{ textAlign: 'left' }}>Explicit Left</th>
          <th style={{ textAlign: 'center' }}>Explicit Center</th>
        </tr>
      </thead>,
      <tbody key="b">
        <tr>
          <td>gateway</td>
          <td>900 ms</td>
          <td>120 KB</td>
          <td style={{ textAlign: 'left' }}>1.5x</td>
          <td style={{ textAlign: 'center' }}>+12%</td>
        </tr>
        <tr>
          <td>worker</td>
          <td>1.2 s</td>
          <td>1.5 MB</td>
          <td style={{ textAlign: 'left' }}>2.3×</td>
          <td style={{ textAlign: 'center' }}>+24%</td>
        </tr>
      </tbody>,
    ]);

    const headers = container.querySelectorAll<HTMLElement>(
      'thead th[aria-sort]',
    );
    expect(headers[0]?.className).not.toContain('numericHeaderCell');
    expect(headers[1]?.className).toContain('numericHeaderCell');
    expect(headers[2]?.className).toContain('numericHeaderCell');
    expect(headers[3]?.className).not.toContain('numericHeaderCell');
    expect(headers[4]?.className).not.toContain('numericHeaderCell');

    expect(dataCell(container, 0, 0).className).not.toContain('numericCell');
    expect(dataCell(container, 0, 1).className).toContain('numericCell');
    expect(dataCell(container, 0, 2).className).toContain('numericCell');
    expect(dataCell(container, 0, 3).className).not.toContain('numericCell');
    expect(dataCell(container, 0, 3).style.textAlign).toBe('left');
    expect(dataCell(container, 0, 4).className).not.toContain('numericCell');
    expect(dataCell(container, 0, 4).style.textAlign).toBe('center');
  });

  it('sorts engineering unit columns numerically and computes dimension-safe selection stats', () => {
    const { container, portalRoot } = renderTable([
      <thead key="h">
        <tr>
          <th>Case</th>
          <th>Latency</th>
          <th>Payload</th>
          <th>Speedup</th>
        </tr>
      </thead>,
      <tbody key="b">
        <tr>
          <td>cold</td>
          <td>1.2 s</td>
          <td>1.5 MB</td>
          <td>1.5x</td>
        </tr>
        <tr>
          <td>warm</td>
          <td>900 ms</td>
          <td>120 KB</td>
          <td>2.5x</td>
        </tr>
      </tbody>,
    ]);

    click(container.querySelector('button[aria-label="Sort by Latency"]')!);
    expect(rowTexts(container)).toEqual([
      'warm|900 ms|120 KB|2.5x',
      'cold|1.2 s|1.5 MB|1.5x',
    ]);

    click(container.querySelector('button[aria-label="Sort by Payload"]')!);
    expect(rowTexts(container)).toEqual([
      'warm|900 ms|120 KB|2.5x',
      'cold|1.2 s|1.5 MB|1.5x',
    ]);

    click(container.querySelector('button[aria-label="Sort by Speedup"]')!);
    expect(rowTexts(container)).toEqual([
      'cold|1.2 s|1.5 MB|1.5x',
      'warm|900 ms|120 KB|2.5x',
    ]);

    // Same-dimension duration selection aggregates cleanly
    dragCells(dataCell(container, 0, 1), dataCell(container, 1, 1));
    expect(container.textContent).toContain('Numeric 2');
    expect(container.textContent).toContain('Sum 2.1 s');
    expect(container.textContent).toContain('Average 1.05 s');
    expect(container.textContent).toContain('Min 900 ms');
    expect(container.textContent).toContain('Max 1.2 s');

    // Same-dimension decimal byte selection aggregates cleanly
    dragCells(dataCell(container, 0, 2), dataCell(container, 1, 2));
    expect(container.textContent).toContain('Numeric 2');
    expect(container.textContent).toContain('Sum 1.62 MB');
    expect(container.textContent).toContain('Average 810 KB');

    // Mixed-dimension selection (Latency + Payload) counts numeric cells
    // without printing nonsensical cross-dimension sums or averages
    dragCells(dataCell(container, 0, 1), dataCell(container, 1, 2));
    expect(container.textContent).toContain('Selected 4');
    expect(container.textContent).toContain('Numeric 4');
    expect(container.textContent).not.toContain('Sum ');
    expect(container.textContent).not.toContain('Average ');
    expect(container.textContent).not.toContain('Min ');
    expect(container.textContent).not.toContain('Max ');

    // Unit-aware number filter compares across ms and s
    click(container.querySelector('button[aria-label="Filter Latency"]')!);
    const numberInput = portalRoot.querySelector<HTMLInputElement>(
      'input[name="markdown-table-number-filter-1"]',
    )!;
    expect(numberInput).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    act(() => {
      setter?.call(numberInput, '1 s');
      numberInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    click(textButton(portalRoot, 'Confirm'));
    expect(rowTexts(container)).toEqual(['cold|1.2 s|1.5 MB|1.5x']);
  });
});

describe('double-tap window cancel points and overflow affordance root cause', () => {
  const bench = [
    <thead key="h">
      <tr>
        <th>Case</th>
        <th>Latency</th>
      </tr>
    </thead>,
    <tbody key="b">
      <tr>
        <td>cold</td>
        <td>1.2 s</td>
      </tr>
      <tr>
        <td>warm</td>
        <td>900 ms</td>
      </tr>
    </tbody>,
  ];

  function tap(element: Element) {
    act(() => {
      element.dispatchEvent(
        touchEvent('touchstart', [{ clientX: 10, clientY: 10 }]),
      );
      element.dispatchEvent(touchEvent('touchend', []));
    });
  }

  it('clears the pending tap on sort, filter confirm, touchcancel and another touch target', () => {
    vi.useFakeTimers();
    const { container, portalRoot } = renderTable(bench);
    const cell = dataCell(container, 0, 1);
    const dialogOpen = () =>
      portalRoot.querySelector('[role="dialog"]') !== null;

    tap(cell);
    click(container.querySelector('button[aria-label="Sort by Latency"]')!);
    vi.advanceTimersByTime(120);
    tap(cell);
    expect(dialogOpen()).toBe(false);

    vi.advanceTimersByTime(400);
    tap(cell);
    click(container.querySelector('button[aria-label="Filter Latency"]')!);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    click(textButton(portalRoot, 'Confirm'));
    vi.advanceTimersByTime(120);
    tap(cell);
    expect(dialogOpen()).toBe(false);

    vi.advanceTimersByTime(400);
    tap(cell);
    act(() => {
      cell.dispatchEvent(touchEvent('touchcancel', []));
    });
    vi.advanceTimersByTime(120);
    tap(cell);
    expect(dialogOpen()).toBe(false);

    vi.advanceTimersByTime(400);
    tap(cell);
    const toolbarTarget = container.querySelector(
      'button[aria-label^="Sort by Latency"]',
    )!;
    act(() => {
      toolbarTarget.dispatchEvent(
        touchEvent('touchstart', [{ clientX: 10, clientY: 10 }]),
      );
      toolbarTarget.dispatchEvent(touchEvent('touchend', []));
    });
    vi.advanceTimersByTime(120);
    tap(cell);
    expect(dialogOpen()).toBe(false);

    // Positive control: an uninterrupted quick pair still opens the dialog.
    vi.advanceTimersByTime(400);
    tap(cell);
    vi.advanceTimersByTime(120);
    tap(cell);
    expect(dialogOpen()).toBe(true);
  });

  it('offers no text toggle for long single-line text that fits when layout is available', () => {
    const resizeCallbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          resizeCallbacks.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const longSingleLine = 'A'.repeat(70);
    const { container } = renderTable([
      <thead key="h">
        <tr>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="b">
        <tr>
          <td>{longSingleLine}</td>
        </tr>
      </tbody>,
    ]);
    const cellText = dataCell(container, 0, 0).querySelector<HTMLElement>(
      '[class*="cellText"]',
    )!;
    Object.defineProperty(cellText, 'clientHeight', {
      configurable: true,
      value: 40,
    });
    Object.defineProperty(cellText, 'scrollHeight', {
      configurable: true,
      value: 40,
    });
    act(() => {
      for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
    });
    expect(container.textContent).not.toMatch(/(?:Expand|Collapse) text/);
  });

  it.each(['fits', 'zzz-no-match'])(
    'clears measured overflow after filtering to "%s"',
    (query) => {
      const { container, portalRoot } = renderTable([
        <thead key="h">
          <tr>
            <th>Note</th>
          </tr>
        </thead>,
        <tbody key="b">
          <tr>
            <td>{'B'.repeat(80)}</td>
          </tr>
          <tr>
            <td>fits</td>
          </tr>
        </tbody>,
      ]);
      const overflowing = dataCell(container, 0, 0).querySelector(
        '[data-clamp-node="cell"]',
      )!;
      const fitting = dataCell(container, 1, 0).querySelector(
        '[data-clamp-node="cell"]',
      )!;
      Object.defineProperty(overflowing, 'clientHeight', { value: 24 });
      Object.defineProperty(overflowing, 'scrollHeight', { value: 96 });
      Object.defineProperty(fitting, 'clientHeight', { value: 24 });
      click(textButton(container, 'Collapse text'));
      click(textButton(container, 'Expand text'));
      expect(textButton(container, 'Collapse text')).toBeDefined();
      click(container.querySelector('button[aria-label="Filter Note"]')!);
      const textInput = portalRoot.querySelector<HTMLInputElement>(
        'input[name="markdown-table-text-filter-0"]',
      )!;
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      act(() => {
        setter?.call(textInput, query);
        textInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      click(textButton(portalRoot, 'Confirm'));
      expect(container.contains(fitting)).toBe(query === 'fits');
      expect(container.textContent).not.toMatch(/(?:Expand|Collapse) text/);
    },
  );

  it('treats a number filter that cannot compare against the column dimension as inactive', () => {
    const { container, portalRoot } = renderTable(bench);
    click(container.querySelector('button[aria-label="Filter Latency"]')!);
    const numberInput = portalRoot.querySelector<HTMLInputElement>(
      'input[name="markdown-table-number-filter-1"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    act(() => {
      setter?.call(numberInput, '500');
      numberInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    click(textButton(portalRoot, 'Confirm'));
    expect(rowTexts(container)).toEqual(['cold|1.2 s', 'warm|900 ms']);
  });

  it('accepts a unit filter on a mixed scalar/duration column when any option matches its dimension', () => {
    const { container, portalRoot } = renderTable([
      <thead key="h">
        <tr>
          <th>Case</th>
          <th>Latency</th>
        </tr>
      </thead>,
      <tbody key="b">
        <tr>
          <td>zero</td>
          <td>0</td>
        </tr>
        <tr>
          <td>cold</td>
          <td>1.2 s</td>
        </tr>
        <tr>
          <td>warm</td>
          <td>900 ms</td>
        </tr>
      </tbody>,
    ]);
    click(container.querySelector('button[aria-label="Filter Latency"]')!);
    const numberInput = portalRoot.querySelector<HTMLInputElement>(
      'input[name="markdown-table-number-filter-1"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    act(() => {
      setter?.call(numberInput, '500 ms');
      numberInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    click(textButton(portalRoot, 'Confirm'));
    expect(rowTexts(container)).toEqual(['cold|1.2 s', 'warm|900 ms']);
  });
});
