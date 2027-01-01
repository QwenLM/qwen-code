// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postcss from 'postcss';
import { act, Profiler, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  ThemeProvider,
  WebShellThemeId,
  type WebShellTheme,
} from '../../themeContext';
import { EnhancedMarkdownTable } from './EnhancedMarkdownTable';
import { Markdown } from './Markdown';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const originalMatchMedia = window.matchMedia;
const originalInnerWidth = Object.getOwnPropertyDescriptor(
  window,
  'innerWidth',
);
const originalInnerHeight = Object.getOwnPropertyDescriptor(
  window,
  'innerHeight',
);
const originalElementFromPoint = document.elementFromPoint;

const mounted: Array<{
  root: Root;
  container: HTMLElement;
  portalRoot: HTMLElement;
}> = [];

const SUMMARY_TABLE_MARKDOWN = [
  '| 切片 | 子会话 | 目标分支 | 核心范围 |',
  '| :--- | :--- | :--- | :--- |',
  '| **PR 1** | [b9b2d107](qwen-session://b9b2d107-9f37-4f4f-be7c-df5915183b59) | `fix/web-shell-mobile-sidebar-readability` | 移动端两行会话布局与标题省略号（解决 0px 挤压与硬切半字）、合并运行态双指示器、触屏点击侧栏 PR 徽章改开 `SessionActionSheet`、修复 `Home` tooltip 遮挡、多选圆圈重叠 |',
  '| **PR 2** | [82a4c02b](qwen-session://82a4c02b-c8d2-490d-bdcb-45321482dfa4) | `perf/web-shell-sidebar-multi-workspace-mobile-ux` | 消除多 Workspace 首屏 4 路重复 `/sessions` 请求风暴（附 24-workspace 实测 A/B 数据）、`WorkspaceSection` 加载骨架、移动端 `Display options` / `WorkspaceMenu` 改 Bottom Sheet |',
].join('\n');

function setViewport(width: number, height: number, coarse: boolean) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    value: width,
  });
  Object.defineProperty(window, 'innerHeight', {
    configurable: true,
    value: height,
  });
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: coarse && query.includes('pointer: coarse'),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

function renderInShell(
  node: ReactNode,
  theme: WebShellTheme = WebShellThemeId.Dark,
) {
  const container = document.createElement('div');
  const appRoot = document.createElement('div');
  appRoot.dataset.webShellAppRoot = '';
  const portalRoot = document.createElement('div');
  portalRoot.dataset.webShellPortalRoot = '';
  portalRoot.dataset.webShellShadcn = '';
  document.body.appendChild(container);
  container.append(appRoot, portalRoot);
  const root = createRoot(appRoot);
  act(() => {
    root.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <ThemeProvider value={theme}>
          <I18nProvider language="en">{node}</I18nProvider>
        </ThemeProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
  mounted.push({ root, container, portalRoot });
  return {
    container,
    portalRoot,
    rerender(next: ReactNode) {
      act(() => {
        root.render(
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <ThemeProvider value={theme}>
              <I18nProvider language="en">{next}</I18nProvider>
            </ThemeProvider>
          </WebShellPortalRootContext.Provider>,
        );
      });
    },
  };
}

function touchEvent(
  type: string,
  touches: Array<Pick<Touch, 'clientX' | 'clientY'>>,
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'touches', { value: touches });
  Object.defineProperty(event, 'changedTouches', { value: touches });
  return event;
}

function clickButton(root: ParentNode, ariaLabel: string) {
  const button = root.querySelector<HTMLButtonElement>(
    `button[aria-label="${ariaLabel}"]`,
  );
  if (!button) throw new Error(`Missing button "${ariaLabel}"`);
  act(() => {
    button.click();
  });
}

afterEach(() => {
  for (const { root, container, portalRoot } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
    portalRoot.remove();
  }
  window.matchMedia = originalMatchMedia;
  if (originalInnerWidth) {
    Object.defineProperty(window, 'innerWidth', originalInnerWidth);
  }
  if (originalInnerHeight) {
    Object.defineProperty(window, 'innerHeight', originalInnerHeight);
  }
  if (originalElementFromPoint) {
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: originalElementFromPoint,
    });
  } else {
    Reflect.deleteProperty(document, 'elementFromPoint');
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('streaming anti-flicker and settled adaptive columns', () => {
  it('locks PlainMarkdownTable width while streaming and leaves static basic tables auto', () => {
    const streaming = renderInShell(
      <Markdown
        content={SUMMARY_TABLE_MARKDOWN}
        tableMode="advanced"
        isStreaming={true}
      />,
    );
    const streamingTable = streaming.container.querySelector('table');
    // Pin that the plain table is what rendered: an advanced table would also
    // lack the streaming marker, so the marker alone cannot catch it.
    expect(streamingTable).not.toBeNull();
    expect(streamingTable?.querySelectorAll('col')).toHaveLength(0);
    expect(streamingTable?.dataset.streamingTable).toBe('true');
    expect(streamingTable?.className).toContain('tableStreaming');
    expect(
      streaming.container.querySelector('button[aria-label="Fullscreen"]'),
    ).toBeNull();

    const staticBasic = renderInShell(
      <Markdown
        content={SUMMARY_TABLE_MARKDOWN}
        tableMode="basic"
        isStreaming={false}
      />,
    );
    const basicTable = staticBasic.container.querySelector('table');
    expect(basicTable).not.toBeNull();
    expect(basicTable?.querySelectorAll('col')).toHaveLength(0);
    expect(basicTable?.dataset.streamingTable).toBeUndefined();
    expect(basicTable?.className).not.toContain('tableStreaming');
  });

  it('upgrades the same mounted tree from the streaming table to adaptive columns when streaming settles', () => {
    const tree = renderInShell(
      <Markdown
        content={SUMMARY_TABLE_MARKDOWN}
        tableMode="advanced"
        isStreaming={true}
      />,
    );
    expect(tree.container.querySelector('table')?.className).toContain(
      'tableStreaming',
    );
    expect(
      tree.container.querySelector('button[aria-label="Fullscreen"]'),
    ).toBeNull();

    // Same root, same element identity: only isStreaming flips. Dropping
    // effectiveTableMode from the components memo deps would freeze the
    // finished message on the plain streaming table.
    tree.rerender(
      <Markdown
        content={SUMMARY_TABLE_MARKDOWN}
        tableMode="advanced"
        isStreaming={false}
      />,
    );
    const settledTable = tree.container.querySelector('table');
    expect(settledTable?.className).not.toContain('tableStreaming');
    expect(settledTable?.dataset.streamingTable).toBeUndefined();
    expect(
      tree.container.querySelector('button[aria-label="Fullscreen"]'),
    ).not.toBeNull();
    const cols = Array.from(tree.container.querySelectorAll('col'));
    expect(cols).toHaveLength(5);
    expect(cols[3]?.style.width).toContain('100cqw');
    expect(cols[4]?.style.width).toContain('100cqw');
  });

  it('sizes settled EnhancedMarkdownTable columns adaptively and resets manual widths via Reset', () => {
    const { container } = renderInShell(
      <Markdown
        content={SUMMARY_TABLE_MARKDOWN}
        tableMode="advanced"
        isStreaming={false}
      />,
    );

    const cols = () => Array.from(container.querySelectorAll('col'));
    // Action col + 4 data cols
    expect(cols()).toHaveLength(5);
    expect(cols()[0]?.style.width).toBe('40px');
    // Narrow identifier columns stay compact fixed px (< 145px)
    const sliceWidth = parseInt(cols()[1]!.style.width, 10);
    const sessionWidth = parseInt(cols()[2]!.style.width, 10);
    expect(sliceWidth).toBeLessThan(130);
    expect(sessionWidth).toBeLessThan(145);
    expect(cols()[1]?.style.width).not.toContain('100cqw');
    expect(cols()[2]?.style.width).not.toContain('100cqw');
    // Wide columns share remaining 100cqw room
    expect(cols()[3]?.style.width).toContain('100cqw');
    expect(cols()[4]?.style.width).toContain('100cqw');

    // Double-click resize handle auto-fits wide column, then resets back on second double-click
    const scopeResize = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Resize 核心范围"]',
    )!;
    act(() => {
      scopeResize.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(cols()[4]?.style.width).toBe('640px');

    act(() => {
      scopeResize.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(cols()[4]?.style.width).toContain('100cqw');

    // A column whose content fits below the cap must auto-fit to its own
    // width, not to MAX_COLUMN_WIDTH: 640px alone cannot tell the two apart.
    const branchResize = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Resize 目标分支"]',
    )!;
    act(() => {
      branchResize.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(cols()[3]?.style.width).toBe('373px');
    expect(Number.parseInt(cols()[3]!.style.width, 10)).toBeLessThan(640);
    act(() => {
      branchResize.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(cols()[3]?.style.width).toContain('100cqw');

    // Resize manually and verify Reset in Custom columns clears manual widths
    const baseScopeWidth = Number(scopeResize.getAttribute('aria-valuenow'));
    act(() => {
      scopeResize.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }),
      );
    });
    expect(cols()[4]?.style.width).toBe(`${baseScopeWidth + 16}px`);

    clickButton(container, 'Custom columns');
    const resetButton = Array.from(document.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Reset',
    );
    expect(resetButton).toBeDefined();
    act(() => {
      resetButton!.click();
    });
    expect(cols()[4]?.style.width).toContain('100cqw');
  });
});

describe('mobile portrait fullscreen landscape stage', () => {
  it('opens in rotated landscape on portrait touch phones and clears rotation on physical landscape', () => {
    setViewport(390, 844, true);
    const { container, portalRoot } = renderInShell(
      <Markdown
        content={SUMMARY_TABLE_MARKDOWN}
        tableMode="advanced"
        isStreaming={false}
      />,
    );

    clickButton(container, 'Fullscreen');
    const dialog = portalRoot.querySelector<HTMLElement>(
      '[role="dialog"][data-table-fullscreen-landscape="true"]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog!.className).toContain('fullscreenDialogLandscape');

    // Internal landscape portal root lives inside the rotated dialog
    const landscapePortal = dialog!.querySelector<HTMLElement>(
      '[class*="landscapePortalRoot"][data-web-shell-portal-root]',
    );
    expect(landscapePortal).not.toBeNull();

    // Double-clicking a cell portals the detail dialog inside the rotated stage
    const cell = dialog!.querySelector<HTMLTableCellElement>(
      'td[data-row-index="0"][data-column-index="3"]',
    )!;
    act(() => {
      cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(
      landscapePortal!.querySelector('[role="dialog"]')?.textContent,
    ).toContain('Current field value');

    // Physically turning the phone to landscape disengages CSS rotation
    act(() => {
      setViewport(844, 390, true);
      window.dispatchEvent(new Event('orientationchange'));
    });
    expect(
      portalRoot.querySelector('[data-table-fullscreen-landscape="true"]'),
    ).toBeNull();
    const unrotatedDialog = portalRoot.querySelector<HTMLElement>(
      '[role="dialog"][class*="fullscreenDialog"]',
    );
    expect(unrotatedDialog).not.toBeNull();
    expect(unrotatedDialog!.className).not.toContain(
      'fullscreenDialogLandscape',
    );
  });

  it('compresses wide columns to their header floor only inside the rotated stage', () => {
    const wideColumnFloors = (rotated: boolean) => {
      // Same viewport for both arms; only the pointer type varies, so a
      // mis-wiring to the width or height input cannot stay green.
      setViewport(390, 844, rotated);
      const { container, portalRoot } = renderInShell(
        <Markdown
          content={SUMMARY_TABLE_MARKDOWN}
          tableMode="advanced"
          isStreaming={false}
        />,
      );
      clickButton(container, 'Fullscreen');
      const dialog = portalRoot.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(dialog.dataset.tableFullscreenLandscape).toBe(
        rotated ? 'true' : undefined,
      );
      const cols = Array.from(dialog.querySelectorAll('col'));
      const floorAt = (index: number) => {
        const match = /^max\((\d+)px/.exec(cols[index]!.style.width);
        expect(match).not.toBeNull();
        return Number(match![1]);
      };
      return { branch: floorAt(3), scope: floorAt(4) };
    };

    const rotated = wideColumnFloors(true);
    const unrotated = wideColumnFloors(false);

    // compressToFit is wired to the rotated stage only: the same table keeps
    // its full base width in the unrotated fullscreen dialog.
    expect(rotated.branch).toBeLessThan(unrotated.branch);
    expect(rotated.scope).toBeLessThan(unrotated.scope);
  });

  it('compensates the in-rotation scroller by the rotated right-edge delta when a row detail opens', () => {
    setViewport(390, 844, true);
    const { container, portalRoot } = renderInShell(
      <Markdown
        content={SUMMARY_TABLE_MARKDOWN}
        tableMode="advanced"
        isStreaming={false}
      />,
    );
    clickButton(container, 'Fullscreen');
    const dialog = portalRoot.querySelector<HTMLElement>(
      '[role="dialog"][data-table-fullscreen-landscape="true"]',
    )!;
    const scrollBySpy = vi
      .spyOn(window, 'scrollBy')
      .mockImplementation(() => {});
    // The delta is in logical block coordinates, so only the scroller that
    // rotates with the content may receive it; the window is a physical axis.
    const scroller = dialog.querySelector<HTMLElement>('[tabindex="0"]')!;
    scroller.scrollTop = 40;

    const detailsButton = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="View details for row 2"]',
    )!;
    const row = detailsButton.closest('tr')!;
    // Under clockwise 90deg rotation the logical block start is -rect.right:
    // the row moves 30px down the table while its physical top never changes.
    const before = { top: 120, right: 300 } as DOMRect;
    const after = { top: 120, right: 270 } as DOMRect;
    vi.spyOn(row, 'getBoundingClientRect')
      .mockReturnValueOnce(before)
      .mockReturnValueOnce(after)
      .mockReturnValue(after);

    act(() => {
      detailsButton.click();
    });

    expect(scroller.scrollTop).toBe(70);
    expect(scrollBySpy).not.toHaveBeenCalled();
    expect(detailsButton.getAttribute('aria-expanded')).toBe('true');
  });

  it('mirrors the app theme onto the rotated stage portal root so portalled surfaces resolve the dark tokens', () => {
    setViewport(390, 844, true);
    const landscapeRootOf = (theme: WebShellTheme) => {
      const { container, portalRoot } = renderInShell(
        <Markdown
          content={SUMMARY_TABLE_MARKDOWN}
          tableMode="advanced"
          isStreaming={false}
        />,
        theme,
      );
      clickButton(container, 'Fullscreen');
      const root = portalRoot.querySelector<HTMLElement>(
        '[data-web-shell-portal-root]',
      )!;
      expect(root.hasAttribute('data-web-shell-shadcn')).toBe(true);
      return root;
    };

    // globals.css switches the token set only when this scope element itself
    // carries `.dark`; inheriting from the outer root is not enough.
    expect(
      landscapeRootOf(WebShellThemeId.Dark).classList.contains('dark'),
    ).toBe(true);
    expect(
      landscapeRootOf(WebShellThemeId.Light).classList.contains('dark'),
    ).toBe(false);
  });

  it.each([false, true])(
    'keeps a fullscreen filter open on background scroll but dismisses it on table scroll (shadow=%s)',
    (shadow) => {
      setViewport(390, 844, true);
      const { container, portalRoot } = renderInShell(
        <Markdown content={SUMMARY_TABLE_MARKDOWN} tableMode="advanced" />,
      );
      if (shadow) {
        const host = container.appendChild(document.createElement('div'));
        host.attachShadow({ mode: 'open' }).appendChild(portalRoot);
      }
      clickButton(container, 'Fullscreen');
      const dialog = portalRoot.querySelector<HTMLElement>(
        '[data-table-fullscreen-landscape]',
      )!;
      clickButton(dialog, 'Filter 切片');
      const filter = () =>
        dialog.querySelector('[data-markdown-table-filter-owner]');
      expect(filter()).not.toBeNull();
      act(() => {
        container.dispatchEvent(new Event('scroll'));
      });
      expect(filter()).not.toBeNull();
      act(() => {
        dialog
          .querySelector('table')!
          .parentElement!.dispatchEvent(new Event('scroll'));
      });
      expect(filter()).toBeNull();
    },
  );

  it('auto-fits literal GFM cell text including spaces and escaped HTML', () => {
    const line = 'abcdefghijklmnop';
    const { container } = renderInShell(
      <Markdown
        tableMode="advanced"
        content={`| A | B | C |\n|---|---|---|\n| ${line} x | ${line}          x | ${line}<br>${line} |`}
      />,
    );
    expect(container.querySelector('tbody')?.textContent).toContain(
      `${line}<br>${line}`,
    );
    act(() => {
      for (const handle of container.querySelectorAll('[role="separator"]')) {
        handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      }
    });
    const widths = Array.from(container.querySelectorAll('col'))
      .slice(1, 4)
      .map((col) => parseFloat(col.style.width));
    expect(widths[1]).toBeGreaterThan(widths[0]!);
    expect(widths[2]).toBeGreaterThan(widths[1]!);
  });

  it('measures literal newlines in JSX cells by the longest line and preserves spaces', () => {
    const line = 'abcdefghijklmnop';
    const values = [
      line,
      `${line}\n${line}`,
      `${line} x`,
      `${line}          x`,
    ];
    const { container } = renderInShell(
      <EnhancedMarkdownTable>
        <thead>
          <tr>
            {values.map((_, i) => (
              <th key={i}>{i}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr>
            {values.map((value) => (
              <td key={value}>{value}</td>
            ))}
          </tr>
        </tbody>
      </EnhancedMarkdownTable>,
    );
    act(() => {
      for (const handle of container.querySelectorAll('[role="separator"]')) {
        handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      }
    });
    const widths = Array.from(container.querySelectorAll('col'))
      .slice(1, 5)
      .map((col) => parseFloat(col.style.width));
    expect(widths[0]).toBeGreaterThan(100);
    expect(widths[1]).toBe(widths[0]);
    expect(widths[3]).toBeGreaterThan(widths[2]!);
  });

  it('auto-fits on double-click even when the resize gesture carries pointer drift', () => {
    const { container } = renderInShell(
      <Markdown
        content={SUMMARY_TABLE_MARKDOWN}
        tableMode="advanced"
        isStreaming={false}
      />,
    );
    const cols = () => Array.from(container.querySelectorAll('col'));
    const handle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Resize 核心范围"]',
    )!;
    const driftDoubleClick = () => {
      act(() => {
        handle.dispatchEvent(
          new MouseEvent('mousedown', {
            bubbles: true,
            button: 0,
            clientX: 200,
          }),
        );
      });
      act(() => {
        window.dispatchEvent(
          new MouseEvent('mousemove', { bubbles: true, clientX: 202 }),
        );
        window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      });
      act(() => {
        handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      });
    };

    expect(cols()[4]?.style.width).toContain('100cqw');
    driftDoubleClick();
    expect(cols()[4]?.style.width).toBe('640px');
    driftDoubleClick();
    expect(cols()[4]?.style.width).toContain('100cqw');
  });

  it('does not freeze a flexible column when a plain click carries sub-slop drift', () => {
    const { container } = renderInShell(
      <Markdown
        content={SUMMARY_TABLE_MARKDOWN}
        tableMode="advanced"
        isStreaming={false}
      />,
    );
    const handle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Resize 核心范围"]',
    )!;
    act(() => {
      handle.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 200 }),
      );
    });
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 201 }),
      );
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    const cols = Array.from(container.querySelectorAll('col'));
    expect(cols[4]?.style.width).toContain('100cqw');
  });

  it('persists a keyboard resize that lands exactly on baseWidth and pins auto-fit when it equals baseWidth', () => {
    const { container } = renderInShell(
      <Markdown
        content={SUMMARY_TABLE_MARKDOWN}
        tableMode="advanced"
        isStreaming={false}
      />,
    );
    const cols = () => Array.from(container.querySelectorAll('col'));
    const handle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Resize 核心范围"]',
    )!;
    // jsdom reports a zero header rect, so the keyboard path starts from the
    // column's adaptive baseWidth: one step down and one back up lands on it.
    act(() => {
      handle.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowLeft' }),
      );
    });
    const shrunk = cols()[4]?.style.width;
    expect(shrunk).toMatch(/^\d+px$/);
    act(() => {
      handle.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }),
      );
    });
    expect(cols()[4]?.style.width).toMatch(/^\d+px$/);
    expect(cols()[4]?.style.width).not.toBe(shrunk);

    // A table whose columns all fit has autoFitWidth === baseWidth; the first
    // double-click must still pin a manual width rather than no-op.
    const short = renderInShell(
      <Markdown
        content={'| A | B |\n| :-- | :-- |\n| x | y |'}
        tableMode="advanced"
        isStreaming={false}
      />,
    );
    const shortHandle = short.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Resize A"]',
    )!;
    const shortCols = () => Array.from(short.container.querySelectorAll('col'));
    expect(shortCols()[1]?.style.width).toContain('100cqw');
    act(() => {
      shortHandle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(shortCols()[1]?.style.width).toMatch(/^\d+px$/);
  });

  it('positions the first-column context menu on the rotated stage axes and clamps against the swapped extents', () => {
    const menuOrigin = (rotated: boolean, clientX: number, clientY: number) => {
      setViewport(390, 844, rotated);
      const { container, portalRoot } = renderInShell(
        <Markdown
          content={SUMMARY_TABLE_MARKDOWN}
          tableMode="advanced"
          isStreaming={false}
        />,
      );
      clickButton(container, 'Fullscreen');
      const dialog = portalRoot.querySelector<HTMLElement>('[role="dialog"]')!;
      const header = dialog.querySelector<HTMLElement>(
        'thead th:nth-child(2)',
      )!;
      act(() => {
        header.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            clientX,
            clientY,
          }),
        );
      });
      const menu = dialog.querySelector<HTMLElement>(
        '[role="menu"][class*="columnContextMenu"]',
      );
      if (!menu) throw new Error('context menu did not open');
      return { left: menu.style.left, top: menu.style.top };
    };

    // Rotated: left = clientY, top = viewportWidth - clientX.
    expect(menuOrigin(true, 300, 200)).toEqual({ left: '200px', top: '90px' });
    // The clamp runs against the stage's swapped extents (844 inline, 390
    // block), not the physical viewport's 390 x 844.
    expect(menuOrigin(true, 10, 800)).toEqual({ left: '618px', top: '312px' });
    // Unrotated fullscreen keeps raw viewport coordinates and extents: at
    // 390px wide the horizontal clamp bites first (390 - 220 - 6 = 164).
    expect(menuOrigin(false, 300, 200)).toEqual({
      left: '164px',
      top: '200px',
    });
  });

  it('does not rotate narrow desktop fine-pointer viewports on fullscreen', () => {
    setViewport(390, 844, false);
    const { container, portalRoot } = renderInShell(
      <Markdown
        content={SUMMARY_TABLE_MARKDOWN}
        tableMode="advanced"
        isStreaming={false}
      />,
    );

    clickButton(container, 'Fullscreen');
    const dialog = portalRoot.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.dataset.tableFullscreenLandscape).toBeUndefined();
    expect(dialog!.className).toContain('fullscreenDialog');
    expect(dialog!.className).not.toContain('fullscreenDialogLandscape');
  });

  it('extends drag selection during edge auto-scroll and resizes along clientY inside the rotated landscape stage', () => {
    vi.useFakeTimers();
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    setViewport(390, 844, true);
    const { container, portalRoot } = renderInShell(
      <Markdown
        content={SUMMARY_TABLE_MARKDOWN}
        tableMode="advanced"
        isStreaming={false}
      />,
    );

    clickButton(container, 'Fullscreen');
    const dialog = portalRoot.querySelector<HTMLElement>(
      '[role="dialog"][data-table-fullscreen-landscape="true"]',
    )!;
    const scroller = dialog.querySelector<HTMLElement>('[tabindex="0"]')!;
    const thead = dialog.querySelector<HTMLElement>('thead')!;
    const firstCell = dialog.querySelector<HTMLTableCellElement>(
      'td[data-row-index="0"][data-column-index="0"]',
    )!;
    const lastCell = dialog.querySelector<HTMLTableCellElement>(
      'td[data-row-index="1"][data-column-index="3"]',
    )!;

    const rect = (left: number, top: number, width: number, height: number) =>
      ({
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;

    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(
      rect(0, 0, 352, 844),
    );
    Object.defineProperty(scroller, 'clientWidth', {
      configurable: true,
      value: 844,
    });
    Object.defineProperty(scroller, 'clientHeight', {
      configurable: true,
      value: 352,
    });
    vi.spyOn(thead, 'getBoundingClientRect').mockReturnValue(
      rect(312, 0, 40, 844),
    );
    const row0Cells = dialog.querySelectorAll<HTMLTableCellElement>(
      'tbody tr:first-child td[data-column-index]',
    );
    vi.spyOn(row0Cells[0]!, 'getBoundingClientRect').mockReturnValue(
      rect(264, 40, 48, 120),
    );
    vi.spyOn(
      row0Cells[row0Cells.length - 1]!,
      'getBoundingClientRect',
    ).mockReturnValue(rect(264, 600, 48, 244));

    const elementFromPoint = vi.fn(() => lastCell);
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: elementFromPoint,
    });

    // Long-press cell (0,0), drag near rotated bottom-right edge (x=5, y=835)
    act(() => {
      firstCell.dispatchEvent(
        touchEvent('touchstart', [{ clientX: 280, clientY: 80 }]),
      );
      vi.advanceTimersByTime(300);
    });
    act(() => {
      window.dispatchEvent(
        touchEvent('touchmove', [{ clientX: 5, clientY: 835 }]),
      );
      // Frame 1 runs auto-scroll -> findCellAtPoint -> schedules selection rAF.
      const autoScrollFrame = rafCallbacks.shift();
      autoScrollFrame?.(16);
      // Frame 2 flushes the scheduled extendSelection update.
      const selectionFrame = rafCallbacks.shift();
      selectionFrame?.(32);
    });

    expect(scroller.scrollLeft).toBeGreaterThan(0);
    expect(scroller.scrollTop).toBeGreaterThan(0);
    expect(elementFromPoint).toHaveBeenCalledWith(5, 835);
    expect(lastCell.className).toContain('selectedCell');

    act(() => {
      firstCell.dispatchEvent(touchEvent('touchend', []));
    });

    // Mouse column resize in rotated landscape uses clientY delta and rect.height
    const sliceHeader = dialog.querySelector<HTMLElement>(
      'thead th:nth-child(2)',
    )!;
    vi.spyOn(sliceHeader, 'getBoundingClientRect').mockReturnValue(
      rect(312, 40, 40, 120),
    );
    const resizeHandle = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="Resize 切片"]',
    )!;
    act(() => {
      resizeHandle.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0, clientY: 160 }),
      );
    });
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientY: 210 }),
      );
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    const cols = Array.from(dialog.querySelectorAll('col'));
    expect(cols[1]?.style.width).toBe('170px');
    vi.mocked(sliceHeader.getBoundingClientRect).mockReturnValue(
      rect(312, 40, 40, 170),
    );
    act(() => {
      resizeHandle.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, clientY: 210 }),
      );
    });
    act(() => {
      for (const clientY of [260, 210]) {
        window.dispatchEvent(new MouseEvent('mousemove', { clientY }));
      }
      window.dispatchEvent(new MouseEvent('mouseup'));
    });
    expect(cols[1]?.style.width).toBe('170px');

    // Keyboard resize on an unresized column reads the header's rotated inline
    // size (rect.height = 133), not rect.width (40).
    const sessionHeader = dialog.querySelector<HTMLElement>(
      'thead th:nth-child(3)',
    )!;
    vi.spyOn(sessionHeader, 'getBoundingClientRect').mockReturnValue(
      rect(312, 160, 40, 133),
    );
    const sessionHandle = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="Resize 子会话"]',
    )!;
    act(() => {
      sessionHandle.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }),
      );
    });
    expect(Array.from(dialog.querySelectorAll('col'))[2]?.style.width).toBe(
      '149px',
    );
  });

  it('positions the frozen-column shadow on the rotated block axis inside the rotated stage', () => {
    setViewport(390, 844, true);
    const { container, portalRoot } = renderInShell(
      <Markdown
        content={SUMMARY_TABLE_MARKDOWN}
        tableMode="advanced"
        isStreaming={false}
      />,
    );
    clickButton(container, 'Fullscreen');
    const dialog = portalRoot.querySelector<HTMLElement>(
      '[role="dialog"][data-table-fullscreen-landscape="true"]',
    )!;
    const shell = dialog.querySelector<HTMLElement>('[class*="tableShell"]')!;
    const firstHeader = dialog.querySelectorAll<HTMLElement>('thead th')[1]!;
    Object.defineProperty(shell, 'clientLeft', {
      configurable: true,
      value: 2,
    });
    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue({
      top: 20,
    } as DOMRect);
    vi.spyOn(firstHeader, 'getBoundingClientRect').mockReturnValue({
      top: 40,
      bottom: 160,
    } as DOMRect);

    act(() => {
      firstHeader.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: 340,
          clientY: 100,
        }),
      );
    });
    const freezeItem = Array.from(
      dialog.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.includes('Freeze first column'))!;
    act(() => {
      freezeItem.click();
    });

    // Rotated: headerRect.bottom - shellRect.top - clientLeft = 160 - 20 - 2.
    // Passing `false` for the rotated flag would use rect.right instead.
    expect(
      dialog.querySelector<HTMLElement>('[class*="frozenColumnShadow"]')?.style
        .left,
    ).toBe('138px');
  });

  it('adds the filler on the first drag frame of the last flexible column', async () => {
    const { container } = renderInShell(
      <Markdown
        content={'| A | B |\n| --- | --- |\n| a | b |'}
        tableMode="advanced"
        isStreaming={false}
      />,
    );
    const handles = container.querySelectorAll('[role="separator"]');
    act(() => {
      handles[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }),
      );
    });
    const columns = () => container.querySelectorAll('colgroup col').length;
    expect(columns()).toBe(3);
    act(() => {
      handles[1]!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    await act(async () => {
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 60 }));
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(columns()).toBe(4);
    act(() => {
      window.dispatchEvent(new MouseEvent('mouseup'));
    });
  });

  it('tracks the frozen shadow without a React commit and reconciles aria-valuemax on pane resize', () => {
    const activeObservers = new Set<TrackingResizeObserver>();
    class TrackingResizeObserver {
      readonly observed = new Set<Element>();
      constructor(private readonly callback: ResizeObserverCallback) {
        activeObservers.add(this);
      }
      observe(target: Element) {
        this.observed.add(target);
      }
      unobserve(target: Element) {
        this.observed.delete(target);
      }
      disconnect() {
        this.observed.clear();
        activeObservers.delete(this);
      }
      notify(target: Element) {
        if (!this.observed.has(target)) return;
        this.callback(
          [{ target } as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        );
      }
    }
    const isObserved = (target: Element) =>
      Array.from(activeObservers).some((obs) => obs.observed.has(target));
    const fireResize = (target: Element) => {
      act(() => {
        for (const obs of Array.from(activeObservers)) {
          obs.notify(target);
        }
      });
    };

    vi.stubGlobal('ResizeObserver', TrackingResizeObserver);
    setViewport(1280, 800, false);
    try {
      const onRender = vi.fn();
      const { container } = renderInShell(
        <Profiler id="table" onRender={onRender}>
          <Markdown
            content={SUMMARY_TABLE_MARKDOWN}
            tableMode="advanced"
            isStreaming={false}
          />
        </Profiler>,
      );
      const scroller = container.querySelector<HTMLElement>('[tabindex="0"]')!;
      const headers = container.querySelectorAll<HTMLElement>(
        'thead th[aria-sort]',
      );
      const firstHeader = headers[0]!;
      const secondHeader = headers[1]!;
      const firstHandle =
        firstHeader.querySelector<HTMLButtonElement>('[role="separator"]')!;
      const secondHandle =
        secondHeader.querySelector<HTMLButtonElement>('[role="separator"]')!;

      let paneWidth = 320;
      Object.defineProperty(scroller, 'clientWidth', {
        configurable: true,
        get: () => paneWidth,
      });
      Object.defineProperty(firstHeader, 'offsetWidth', {
        configurable: true,
        value: 140,
      });
      Object.defineProperty(secondHeader, 'offsetWidth', {
        configurable: true,
        value: 180,
      });

      expect(isObserved(scroller)).toBe(false);
      fireResize(firstHeader);
      fireResize(secondHeader);
      expect(firstHandle.getAttribute('aria-valuenow')).toBe('140');
      expect(firstHandle.getAttribute('aria-valuemax')).toBe('640');
      expect(secondHandle.getAttribute('aria-valuenow')).toBe('180');
      expect(secondHandle.getAttribute('aria-valuemax')).toBe('640');

      const toggleFreeze = (label: string) => {
        act(() => {
          firstHeader.dispatchEvent(
            new MouseEvent('contextmenu', {
              bubbles: true,
              cancelable: true,
              clientX: 100,
              clientY: 80,
            }),
          );
        });
        const item = Array.from(
          container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
        ).find((el) => el.textContent?.includes(label))!;
        act(() => {
          item.click();
        });
      };

      toggleFreeze('Freeze first column');
      fireResize(firstHeader);
      fireResize(secondHeader);
      expect(firstHandle.getAttribute('aria-valuemax')).toBe('200');
      expect(secondHandle.getAttribute('aria-valuemax')).toBe('640');

      act(() => {
        firstHandle.dispatchEvent(
          new MouseEvent('mousedown', { bubbles: true }),
        );
      });
      vi.spyOn(firstHeader, 'getBoundingClientRect').mockReturnValue(
        new DOMRect(40, 0, 140, 40),
      );
      const scan = vi.spyOn(scroller, 'querySelectorAll');
      onRender.mockClear();
      fireResize(firstHeader);
      expect(scroller.style.getPropertyValue('--frozen-column-width')).toBe(
        '140px',
      );
      expect(
        container.querySelector<HTMLElement>('[class*="frozenColumnShadow"]')
          ?.style.left,
      ).toBe('180px');
      expect(scan).not.toHaveBeenCalledWith(expect.stringContaining('cell'));
      expect(onRender).not.toHaveBeenCalled();
      act(() => {
        window.dispatchEvent(new MouseEvent('mouseup'));
      });
      expect(scan).toHaveBeenCalledWith(expect.stringContaining('cell'));

      // Pane-only resizes keep the frozen header width at 140px, so only the
      // scroller ResizeObserver entry fires.
      paneWidth = 500;
      fireResize(scroller);
      expect(firstHandle.getAttribute('aria-valuenow')).toBe('140');
      expect(firstHandle.getAttribute('aria-valuemax')).toBe('380');

      paneWidth = 280;
      fireResize(scroller);
      expect(firstHandle.getAttribute('aria-valuemax')).toBe('160');

      // When the pane shrinks past the current column width, aria-valuemax
      // stays at least aria-valuenow (140) rather than dropping to 80.
      paneWidth = 150;
      fireResize(scroller);
      expect(firstHandle.getAttribute('aria-valuemax')).toBe('140');

      // Above MAX_COLUMN_WIDTH + reserved, aria-valuemax caps at 640.
      paneWidth = 900;
      fireResize(scroller);
      expect(firstHandle.getAttribute('aria-valuemax')).toBe('640');

      toggleFreeze('Unfreeze first column');
      expect(isObserved(scroller)).toBe(false);
      paneWidth = 280;
      fireResize(firstHeader);
      expect(firstHandle.getAttribute('aria-valuemax')).toBe('640');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  const pickTableDensity = (
    container: HTMLElement,
    value: 'compact' | 'comfortable',
  ) => {
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Table density"]',
    )!;
    act(() => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      trigger.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const option = document.querySelector<HTMLElement>(
      `[role="menuitemradio"][data-value="${value}"]`,
    )!;
    act(() => {
      option.click();
    });
  };

  it('keeps ResizeObserver subscribed across resize drag frames and reconciles capped aria-valuenow after auto-fit and density switches', () => {
    vi.useFakeTimers();
    let constructs = 0;
    let disconnects = 0;
    let observes = 0;
    const observedTargets: Element[] = [];
    class CountingResizeObserver {
      constructor(_callback: ResizeObserverCallback) {
        constructs += 1;
      }
      observe(target: Element) {
        observes += 1;
        observedTargets.push(target);
      }
      unobserve(_target: Element) {}
      disconnect() {
        disconnects += 1;
      }
    }

    vi.stubGlobal('ResizeObserver', CountingResizeObserver);
    setViewport(1280, 800, false);
    const wideFirstColMarkdown = [
      '| Detailed project label with long header | Notes |',
      '| :--- | :--- |',
      `| ${'Long frozen-column content value '.repeat(8)} | Short note |`,
    ].join('\n');
    try {
      const { container } = renderInShell(
        <Markdown
          content={wideFirstColMarkdown}
          tableMode="advanced"
          isStreaming={false}
        />,
      );
      const scroller = container.querySelector<HTMLElement>('[tabindex="0"]')!;
      const firstHeader = container.querySelector<HTMLElement>(
        'thead th[aria-sort]',
      )!;
      const firstHandle =
        firstHeader.querySelector<HTMLButtonElement>('[role="separator"]')!;
      const firstCol = () =>
        container.querySelectorAll<HTMLElement>('colgroup col')[1]!;

      Object.defineProperty(scroller, 'clientWidth', {
        configurable: true,
        value: 320,
      });
      Object.defineProperty(firstHeader, 'offsetWidth', {
        configurable: true,
        value: 200,
      });
      vi.spyOn(firstHeader, 'getBoundingClientRect').mockReturnValue({
        width: 200,
      } as DOMRect);

      const baselineConstructs = constructs;
      const baselineDisconnects = disconnects;
      const baselineObserves = observes;
      expect(baselineConstructs).toBeGreaterThan(0);
      expect(baselineObserves).toBeGreaterThan(0);

      // Preview frames must not tear down and re-observe the headers.
      act(() => {
        firstHandle.dispatchEvent(
          new MouseEvent('mousedown', {
            bubbles: true,
            button: 0,
            clientX: 100,
          }),
        );
      });
      act(() => {
        window.dispatchEvent(
          new MouseEvent('mousemove', { bubbles: true, clientX: 130 }),
        );
        vi.advanceTimersByTime(20);
      });
      expect(firstCol().style.width).toBe('230px');
      expect(constructs).toBe(baselineConstructs);
      expect(disconnects).toBe(baselineDisconnects);
      expect(observes).toBe(baselineObserves);

      act(() => {
        window.dispatchEvent(
          new MouseEvent('mousemove', { bubbles: true, clientX: 170 }),
        );
        vi.advanceTimersByTime(20);
      });
      expect(firstCol().style.width).toBe('270px');
      expect(constructs).toBe(baselineConstructs);
      expect(disconnects).toBe(baselineDisconnects);
      expect(observes).toBe(baselineObserves);

      act(() => {
        window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      });
      expect(constructs).toBe(baselineConstructs);
      expect(disconnects).toBe(baselineDisconnects);
      expect(observes).toBe(baselineObserves);

      // Freeze first column so CSS caps it at 200px in a 320px pane.
      act(() => {
        firstHeader.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            clientX: 100,
            clientY: 80,
          }),
        );
      });
      const freezeItem = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
      ).find((el) => el.textContent?.includes('Freeze first column'))!;
      act(() => {
        freezeItem.click();
      });

      const scrollerObservesAfterFreeze = observedTargets.filter(
        (target) => target === scroller,
      ).length;
      expect(scrollerObservesAfterFreeze).toBe(1);
      expect(firstHandle.getAttribute('aria-valuenow')).toBe('200');
      expect(firstHandle.getAttribute('aria-valuemax')).toBe('200');

      // Double-click resets manual width back to adaptive baseWidth (> 200px),
      // switching density recomputes an uncapped baseWidth (> 200px) via
      // adaptiveColumnMetrics alone, and a second double-click auto-fits even
      // wider (> 200px), while rendered offsetWidth stays capped at 200px and
      // no RO entry fires. Reconciliation keeps aria-valuenow at 200 without
      // re-subscribing.
      const widthBeforeDblClick = firstCol().style.width;
      act(() => {
        firstHandle.dispatchEvent(
          new MouseEvent('dblclick', { bubbles: true }),
        );
      });
      expect(firstCol().style.width).not.toBe(widthBeforeDblClick);
      expect(firstHandle.getAttribute('aria-valuenow')).toBe('200');
      expect(firstHandle.getAttribute('aria-valuemax')).toBe('200');

      const widthAfterReset = firstCol().style.width;
      pickTableDensity(container, 'compact');
      expect(firstCol().style.width).not.toBe(widthAfterReset);
      expect(firstHandle.getAttribute('aria-valuenow')).toBe('200');
      expect(firstHandle.getAttribute('aria-valuemax')).toBe('200');
      expect(
        observedTargets.filter((target) => target === scroller).length,
      ).toBe(scrollerObservesAfterFreeze);

      const widthAfterDensity = firstCol().style.width;
      act(() => {
        firstHandle.dispatchEvent(
          new MouseEvent('dblclick', { bubbles: true }),
        );
      });
      expect(firstCol().style.width).not.toBe(widthAfterDensity);
      expect(firstHandle.getAttribute('aria-valuenow')).toBe('200');
      expect(firstHandle.getAttribute('aria-valuemax')).toBe('200');
      expect(
        observedTargets.filter((target) => target === scroller).length,
      ).toBe(scrollerObservesAfterFreeze);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reuses density-independent column text measurements when switching density', () => {
    vi.stubGlobal('CanvasRenderingContext2D', class {});
    const measureText = vi.fn(() => ({ width: 10 }));
    const context = { font: '', measureText };
    const getContext = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(context as unknown as CanvasRenderingContext2D);
    setViewport(1280, 800, false);

    const symbolMarkdown = [
      '| ¢ | Notes |',
      '| :--- | :--- |',
      `| ${'¢'.repeat(12)} | Long descriptive cell text |`,
    ].join('\n');

    try {
      const { container } = renderInShell(
        <Markdown
          content={symbolMarkdown}
          tableMode="advanced"
          isStreaming={false}
        />,
      );
      const colWidths = () =>
        Array.from(container.querySelectorAll<HTMLElement>('colgroup col')).map(
          (col) => col.style.width,
        );

      expect(measureText).toHaveBeenCalledTimes(1);
      expect(measureText).toHaveBeenCalledWith('¢');
      const standardWidths = colWidths();

      pickTableDensity(container, 'compact');
      const compactWidths = colWidths();
      expect(compactWidths).not.toEqual(standardWidths);
      expect(measureText).toHaveBeenCalledTimes(1);

      pickTableDensity(container, 'comfortable');
      const comfortableWidths = colWidths();
      expect(comfortableWidths).not.toEqual(standardWidths);
      expect(comfortableWidths).not.toEqual(compactWidths);
      expect(measureText).toHaveBeenCalledTimes(1);
    } finally {
      getContext.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('suppresses stationary-pointer overflow tooltips after clicking Fullscreen until the pointer moves, but never for keyboard activation', () => {
    vi.useFakeTimers();
    setViewport(1280, 800, false);
    const { container, portalRoot } = renderInShell(
      <Markdown
        content={SUMMARY_TABLE_MARKDOWN}
        tableMode="advanced"
        isStreaming={false}
      />,
    );

    const openFullscreen = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Fullscreen"]',
    )!;
    act(() => {
      openFullscreen.dispatchEvent(
        new MouseEvent('click', {
          bubbles: true,
          detail: 1,
          clientX: 200,
          clientY: 180,
        }),
      );
    });

    const dialog = portalRoot.querySelector<HTMLElement>('[role="dialog"]')!;
    const overflowCell = dialog.querySelector<HTMLElement>(
      'td[data-column-index="3"] [data-overflow-tooltip="cell"]',
    )!;
    Object.defineProperty(overflowCell, 'scrollHeight', {
      configurable: true,
      value: 60,
    });
    Object.defineProperty(overflowCell, 'clientHeight', {
      configurable: true,
      value: 20,
    });

    // Synthetic mouseover at the exact click coordinate is suppressed
    act(() => {
      overflowCell.dispatchEvent(
        new MouseEvent('mouseover', {
          bubbles: true,
          clientX: 200,
          clientY: 180,
        }),
      );
      vi.advanceTimersByTime(400);
    });
    expect(portalRoot.querySelector('[role="tooltip"]')).toBeNull();

    // Moving the pointer away clears suppression, then moving back to the
    // click point and hovering there must open the tooltip: at that coordinate
    // the mouseover handler's own tolerance check would keep it suppressed, so
    // only the window pointermove listener can release the ref.
    act(() => {
      window.dispatchEvent(
        new MouseEvent('pointermove', {
          bubbles: true,
          clientX: 230,
          clientY: 180,
        }),
      );
      window.dispatchEvent(
        new MouseEvent('pointermove', {
          bubbles: true,
          clientX: 200,
          clientY: 180,
        }),
      );
      overflowCell.dispatchEvent(
        new MouseEvent('mouseover', {
          bubbles: true,
          clientX: 200,
          clientY: 180,
        }),
      );
      vi.advanceTimersByTime(400);
    });
    expect(portalRoot.querySelector('[role="tooltip"]')).not.toBeNull();

    // Keyboard activation (detail=0) does not suppress hover at (0, 0)
    const exitButton = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="Exit fullscreen"]',
    )!;
    act(() => {
      exitButton.click();
    });
    const reopenFullscreen = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Fullscreen"]',
    )!;
    act(() => {
      reopenFullscreen.dispatchEvent(
        new MouseEvent('click', {
          bubbles: true,
          detail: 0,
          clientX: 0,
          clientY: 0,
        }),
      );
    });
    const dialog2 = portalRoot.querySelector<HTMLElement>('[role="dialog"]')!;
    const overflowCell2 = dialog2.querySelector<HTMLElement>(
      'td[data-column-index="3"] [data-overflow-tooltip="cell"]',
    )!;
    Object.defineProperty(overflowCell2, 'scrollHeight', {
      configurable: true,
      value: 60,
    });
    Object.defineProperty(overflowCell2, 'clientHeight', {
      configurable: true,
      value: 20,
    });
    act(() => {
      overflowCell2.dispatchEvent(
        new MouseEvent('mouseover', {
          bubbles: true,
          clientX: 0,
          clientY: 0,
        }),
      );
      vi.advanceTimersByTime(400);
    });
    expect(portalRoot.querySelector('[role="tooltip"]')).not.toBeNull();
  });

  it.each([
    ['mouse', 0, true],
    ['mouse', 1, false],
    ['pen', 0, true],
    ['pen', 1, false],
    ['touch', 0, false],
  ] as const)(
    'handles movement within the same suppressed cell (%s, buttons=%i)',
    (pointerType, buttons, opens) => {
      vi.useFakeTimers();
      setViewport(1280, 800, false);
      const { container, portalRoot } = renderInShell(
        <Markdown content={SUMMARY_TABLE_MARKDOWN} tableMode="advanced" />,
      );
      act(() => {
        container
          .querySelector('button[aria-label="Fullscreen"]')!
          .dispatchEvent(
            new MouseEvent('click', {
              bubbles: true,
              detail: 1,
              clientX: 200,
              clientY: 180,
            }),
          );
      });
      const cell = portalRoot.querySelector(
        'td[data-column-index="3"] [data-overflow-tooltip="cell"]',
      )!;
      Object.defineProperties(cell, {
        scrollHeight: { value: 60 },
        clientHeight: { value: 20 },
      });
      const tooltip = () => portalRoot.querySelector('[role="tooltip"]');
      const move = (clientX: number) =>
        act(() => {
          const event = new MouseEvent('pointermove', {
            bubbles: true,
            buttons,
            clientX,
            clientY: 180,
          });
          cell.dispatchEvent(Object.assign(event, { pointerType }));
          vi.advanceTimersByTime(400);
        });
      act(() => {
        cell.dispatchEvent(
          new MouseEvent('mouseover', {
            bubbles: true,
            clientX: 200,
            clientY: 180,
          }),
        );
      });
      move(201);
      expect(tooltip()).toBeNull();
      move(210);
      expect(Boolean(tooltip())).toBe(opens);
    },
  );

  it.each([false, true])(
    'handles overflow hover away from the fullscreen click without pointermove (rotated=%s)',
    (rotated) => {
      vi.useFakeTimers();
      setViewport(rotated ? 390 : 1280, rotated ? 844 : 800, rotated);
      const { container, portalRoot } = renderInShell(
        <Markdown
          content={SUMMARY_TABLE_MARKDOWN}
          tableMode="advanced"
          isStreaming={false}
        />,
      );

      const openFullscreen = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Fullscreen"]',
      )!;
      act(() => {
        openFullscreen.dispatchEvent(
          new MouseEvent('click', {
            bubbles: true,
            detail: 1,
            clientX: 200,
            clientY: 180,
          }),
        );
      });

      const dialog = portalRoot.querySelector<HTMLElement>('[role="dialog"]')!;
      const overflowCell = dialog.querySelector<HTMLElement>(
        'td[data-column-index="3"] [data-overflow-tooltip="cell"]',
      )!;
      Object.defineProperty(overflowCell, 'scrollHeight', {
        configurable: true,
        value: 60,
      });
      Object.defineProperty(overflowCell, 'clientHeight', {
        configurable: true,
        value: 20,
      });

      // No pointermove is dispatched: the mouseover handler's own tolerance check
      // is the only branch that can release suppression here, so a widened
      // tolerance would keep this deliberate hover swallowed.
      act(() => {
        overflowCell.dispatchEvent(
          new MouseEvent('mouseover', {
            bubbles: true,
            clientX: 250,
            clientY: 180,
          }),
        );
        vi.advanceTimersByTime(400);
      });
      expect(dialog.hasAttribute('data-table-fullscreen-landscape')).toBe(
        rotated,
      );
      expect(!!portalRoot.querySelector('[role="tooltip"]')).toBe(!rotated);
    },
  );

  it('preserves the preview and stops active resizing on rotation or fullscreen change', async () => {
    setViewport(390, 844, true);
    const { container, portalRoot } = renderInShell(
      <Markdown
        content={SUMMARY_TABLE_MARKDOWN}
        tableMode="advanced"
        isStreaming={false}
      />,
    );
    clickButton(container, 'Fullscreen');
    const dialog = portalRoot.querySelector<HTMLElement>('[role="dialog"]')!;
    const sliceHeader = dialog.querySelector<HTMLElement>(
      'thead th:nth-child(2)',
    )!;
    const headerRect = {
      left: 312,
      top: 40,
      width: 40,
      height: 120,
      right: 352,
      bottom: 160,
      x: 312,
      y: 40,
      toJSON: () => ({}),
    } as DOMRect;
    vi.spyOn(sliceHeader, 'getBoundingClientRect').mockReturnValue(headerRect);

    // 1) Physical rotation mid-resize must cancel the drag so subsequent
    // mousemoves do not subtract old clientY from new clientX.
    const initialRotatedWidth =
      dialog.querySelectorAll<HTMLElement>('col')[1]!.style.width;
    expect(initialRotatedWidth).not.toBe('80px');
    const handleRotated = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="Resize 切片"]',
    )!;
    act(() => {
      handleRotated.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 330,
          clientY: 400,
        }),
      );
    });
    await act(async () => {
      window.dispatchEvent(new MouseEvent('mousemove', { clientY: 460 }));
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    const width = () => dialog.querySelectorAll('col')[1]!.style.width;
    expect(width()).toBe('180px');
    act(() => {
      setViewport(844, 390, true);
      window.dispatchEvent(new Event('resize'));
    });
    expect(dialog.getAttribute('data-table-fullscreen-landscape')).toBeNull();
    expect(width()).toBe('180px');
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mousemove', {
          bubbles: true,
          clientX: 80,
          clientY: 400,
        }),
      );
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    expect(width()).toBe('180px');

    // 2) Toggling fullscreen on a non-rotated viewport (where isLandscapeRotated
    // stays false throughout) must still cancel an in-progress column resize.
    clickButton(dialog, 'Exit fullscreen');
    setViewport(1280, 800, false);
    clickButton(container, 'Fullscreen');
    const desktopDialog =
      portalRoot.querySelector<HTMLElement>('[role="dialog"]')!;
    const desktopHandle = desktopDialog.querySelector<HTMLButtonElement>(
      'button[aria-label="Resize 切片"]',
    )!;
    act(() => {
      desktopHandle.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 330,
          clientY: 400,
        }),
      );
    });
    clickButton(desktopDialog, 'Exit fullscreen');
    const expectedInlineWidth =
      container.querySelectorAll<HTMLElement>('col')[1]!.style.width;
    expect(expectedInlineWidth).not.toBe('80px');
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mousemove', {
          bubbles: true,
          clientX: 80,
          clientY: 400,
        }),
      );
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    const inlineCols = Array.from(container.querySelectorAll('col'));
    expect(inlineCols[1]?.style.width).toBe(expectedInlineWidth);
  });
});

describe('touch scroll vs tap vs long-press range selection', () => {
  function renderSimpleTable() {
    return renderInShell(
      <EnhancedMarkdownTable>
        <thead>
          <tr>
            <th>Team</th>
            <th>Score</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Alpha</td>
            <td>10</td>
          </tr>
          <tr>
            <td>Beta</td>
            <td>20</td>
          </tr>
        </tbody>
      </EnhancedMarkdownTable>,
    );
  }

  it('does not pair taps across a header change with the same row and column keys', () => {
    vi.useFakeTimers();
    setViewport(390, 844, true);
    const table = (header: string) => (
      <EnhancedMarkdownTable>
        <thead>
          <tr>
            <th>{header}</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Alpha</td>
          </tr>
        </tbody>
      </EnhancedMarkdownTable>
    );
    const { container, portalRoot, rerender } = renderInShell(table('Team'));
    clickButton(container, 'Fullscreen');
    const tap = () => {
      const cell = portalRoot.querySelector(
        '[data-table-fullscreen-landscape] td[data-column-index="0"]',
      )!;
      act(() => {
        cell.dispatchEvent(
          touchEvent('touchstart', [{ clientX: 10, clientY: 20 }]),
        );
        cell.dispatchEvent(touchEvent('touchend', []));
      });
    };
    tap();
    rerender(table('Owner'));
    expect(portalRoot.textContent).toContain('Owner');
    tap();
    expect(portalRoot.textContent).not.toContain('Current field value');
    tap();
    expect(portalRoot.textContent).toContain('Current field value');
  });

  it('opens rotated details only for successive quick taps on the same cell', () => {
    vi.useFakeTimers();
    setViewport(390, 844, true);
    const { container, portalRoot } = renderSimpleTable();
    clickButton(container, 'Fullscreen');
    const cells = portalRoot.querySelectorAll('td[data-row-index="0"]');
    const tap = (cell: Element, swipe = false) => {
      const end = touchEvent('touchend', []);
      act(() => {
        cell.dispatchEvent(
          touchEvent('touchstart', [{ clientX: 10, clientY: 20 }]),
        );
        if (swipe) {
          cell.dispatchEvent(
            touchEvent('touchmove', [{ clientX: 50, clientY: 20 }]),
          );
        }
        cell.dispatchEvent(end);
      });
      return end.defaultPrevented;
    };
    const details = () =>
      portalRoot.textContent?.includes('Current field value');
    tap(cells[0]!);
    tap(cells[1]!);
    vi.advanceTimersByTime(351);
    expect(tap(cells[1]!)).toBe(false);
    tap(cells[1]!, true);
    tap(cells[1]!);
    expect(details()).toBe(false);
    tap(portalRoot.querySelector('button[aria-label="Table density"]')!);
    tap(cells[1]!);
    expect(details()).toBe(false);
    const finger = { clientX: 10, clientY: 20 };
    const other = { clientX: 100, clientY: 20 };
    const header = portalRoot.querySelector('th')!;
    act(() => {
      cells[1]!.dispatchEvent(touchEvent('touchstart', [finger]));
      header.dispatchEvent(touchEvent('touchstart', [finger, other]));
      cells[1]!.dispatchEvent(touchEvent('touchend', [other]));
      header.dispatchEvent(touchEvent('touchend', []));
    });
    expect(details()).toBe(false);
    expect(tap(cells[1]!)).toBe(false);
    expect(details()).toBe(false);
    vi.advanceTimersByTime(350);
    expect(tap(cells[1]!)).toBe(true);
    expect(details()).toBe(true);
  });

  it.each([100, 350])(
    'cancels a pending touch when sorting moves its cell before release at %ims',
    (duration) => {
      vi.useFakeTimers();
      const { container } = renderSimpleTable();
      const held = container.querySelector<HTMLElement>(
        'td[data-row-index="0"][data-column-index="0"]',
      )!;
      act(() => {
        held.dispatchEvent(
          touchEvent('touchstart', [{ clientX: 12, clientY: 40 }]),
        );
      });
      clickButton(container, 'Sort by Team');
      clickButton(container, 'Sort by Team, ascending');
      expect(held.isConnected).toBe(true);
      expect(held.dataset.rowIndex).toBe('1');
      act(() => {
        vi.advanceTimersByTime(duration);
      });
      act(() => {
        held.dispatchEvent(touchEvent('touchend', []));
      });
      expect(container.querySelector('[class*="selectedCell"]')).toBeNull();
    },
  );

  it('does not start dragging after the held row disappears with unchanged headers', () => {
    vi.useFakeTimers();
    const table = (second: boolean) => (
      <EnhancedMarkdownTable>
        <thead>
          <tr>
            <th>Team</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Alpha</td>
          </tr>
          {second && (
            <tr>
              <td>Beta</td>
            </tr>
          )}
        </tbody>
      </EnhancedMarkdownTable>
    );
    const { container, rerender } = renderInShell(table(true));
    const finger = { clientX: 12, clientY: 40 };
    const held = container.querySelector(
      'td[data-row-index="1"][data-column-index="0"]',
    )!;
    act(() => {
      held.dispatchEvent(touchEvent('touchstart', [finger]));
      vi.advanceTimersByTime(100);
    });
    rerender(table(false));
    expect(held.isConnected).toBe(false);
    const move = touchEvent('touchmove', [finger]);
    act(() => {
      vi.advanceTimersByTime(300);
      window.dispatchEvent(move);
    });
    expect(move.defaultPrevented).toBe(false);
    expect(container.querySelector('[class*="dragging"]')).toBeNull();
  });

  it('does not hijack single-finger touch swipes for scrolling', () => {
    vi.useFakeTimers();
    const { container } = renderSimpleTable();
    const first = container.querySelector<HTMLTableCellElement>(
      'td[data-row-index="0"][data-column-index="0"]',
    )!;
    const second = container.querySelector<HTMLTableCellElement>(
      'td[data-row-index="1"][data-column-index="1"]',
    )!;
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: vi.fn(() => second),
    });

    const moveEvent = touchEvent('touchmove', [{ clientX: 10, clientY: 45 }]);
    act(() => {
      first.dispatchEvent(
        touchEvent('touchstart', [{ clientX: 10, clientY: 10 }]),
      );
      vi.advanceTimersByTime(40);
      first.dispatchEvent(moveEvent);
      first.dispatchEvent(touchEvent('touchend', []));
      vi.advanceTimersByTime(400);
    });

    expect(moveEvent.defaultPrevented).toBe(false);
    expect(container.querySelectorAll('[class*="selectedCell"]')).toHaveLength(
      0,
    );
  });

  it('cancels the pending tap selection only past the 8px scroll slop', () => {
    vi.useFakeTimers();
    // 3px is ordinary finger jitter, 8px is exactly the slop (still a tap),
    // 9px is the first displacement treated as a scroll.
    for (const { delta, selected } of [
      { delta: 3, selected: 1 },
      { delta: 8, selected: 1 },
      { delta: 9, selected: 0 },
    ]) {
      const { container } = renderSimpleTable();
      const cell = container.querySelector<HTMLTableCellElement>(
        'td[data-row-index="0"][data-column-index="0"]',
      )!;
      act(() => {
        cell.dispatchEvent(
          touchEvent('touchstart', [{ clientX: 10, clientY: 10 }]),
        );
        vi.advanceTimersByTime(100);
        cell.dispatchEvent(
          touchEvent('touchmove', [{ clientX: 10, clientY: 10 + delta }]),
        );
        cell.dispatchEvent(touchEvent('touchend', []));
        vi.advanceTimersByTime(400);
      });
      expect(
        container.querySelectorAll('[class*="selectedCell"]'),
      ).toHaveLength(selected);
    }
  });

  it('selects a single cell on quick tap and a range on 300ms long-press drag', () => {
    vi.useFakeTimers();
    const { container } = renderSimpleTable();
    const first = container.querySelector<HTMLTableCellElement>(
      'td[data-row-index="0"][data-column-index="0"]',
    )!;
    const second = container.querySelector<HTMLTableCellElement>(
      'td[data-row-index="1"][data-column-index="1"]',
    )!;
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: vi.fn(() => second),
    });

    // Quick tap within 8px slop selects the single cell
    act(() => {
      first.dispatchEvent(
        touchEvent('touchstart', [{ clientX: 10, clientY: 10 }]),
      );
      vi.advanceTimersByTime(50);
      first.dispatchEvent(touchEvent('touchend', []));
    });
    expect(container.querySelectorAll('[class*="selectedCell"]')).toHaveLength(
      1,
    );

    // Long press (300ms) enters drag range selection and attaches the
    // non-passive touchmove listener synchronously in the same act tick.
    const addSpy = vi.spyOn(window, 'addEventListener');
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    const dragMove = touchEvent('touchmove', [{ clientX: 50, clientY: 50 }]);
    act(() => {
      first.dispatchEvent(
        touchEvent('touchstart', [{ clientX: 10, clientY: 10 }]),
      );
      vi.advanceTimersByTime(300);
      first.dispatchEvent(dragMove);
      // Dispatch touchend on window (simulating a cell unmounting mid-drag)
      // to verify the window fallback cleans up the non-passive touchmove.
      window.dispatchEvent(touchEvent('touchend', []));
    });
    expect(dragMove.defaultPrevented).toBe(true);
    expect(container.querySelectorAll('[class*="selectedCell"]')).toHaveLength(
      4,
    );

    // Subsequent touchmove after window touchend must not be prevented.
    const afterEndMove = touchEvent('touchmove', [
      { clientX: 60, clientY: 60 },
    ]);
    act(() => {
      window.dispatchEvent(afterEndMove);
    });
    expect(afterEndMove.defaultPrevented).toBe(false);

    // defaultPrevented alone cannot tell cleanup from a cleared draggingRef:
    // pin that the very handler that was attached is the one removed.
    const added = addSpy.mock.calls.filter(([type]) => type === 'touchmove');
    const removed = removeSpy.mock.calls.filter(
      ([type]) => type === 'touchmove',
    );
    expect(added).toHaveLength(1);
    expect(removed).toHaveLength(1);
    expect(removed[0]![1]).toBe(added[0]![1]);
  });

  it('cancels active long-press drag selection when a second finger lands', () => {
    vi.useFakeTimers();
    const { container } = renderSimpleTable();
    const first = container.querySelector<HTMLTableCellElement>(
      'td[data-row-index="0"][data-column-index="0"]',
    )!;
    const second = container.querySelector<HTMLTableCellElement>(
      'td[data-row-index="1"][data-column-index="1"]',
    )!;
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: vi.fn(() => second),
    });

    const addSpy = vi.spyOn(window, 'addEventListener');
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    const finger1 = { clientX: 10, clientY: 10 };
    const finger2 = { clientX: 80, clientY: 80 };
    const pinchMove = touchEvent('touchmove', [finger1, finger2]);
    act(() => {
      first.dispatchEvent(touchEvent('touchstart', [finger1]));
      vi.advanceTimersByTime(300);
      window.dispatchEvent(touchEvent('touchstart', [finger1, finger2]));
    });
    // Both the pending-hold touchstart guard and the active-drag touchstart +
    // non-passive touchmove listeners must be torn down before any touchmove
    // arrives.
    const expectedCounts = { touchstart: 2, touchmove: 1 } as const;
    for (const type of ['touchstart', 'touchmove'] as const) {
      const added = addSpy.mock.calls
        .filter(([eventType]) => eventType === type)
        .map(([, handler]) => handler);
      const removed = removeSpy.mock.calls
        .filter(([eventType]) => eventType === type)
        .map(([, handler]) => handler);
      expect(added).toHaveLength(expectedCounts[type]);
      expect(removed).toEqual(added);
    }
    expect(container.querySelector('[class*="dragging"]')).toBeNull();

    act(() => {
      window.dispatchEvent(pinchMove);
    });
    expect(pinchMove.defaultPrevented).toBe(false);
    expect(container.querySelectorAll('[class*="selectedCell"]')).toHaveLength(
      1,
    );
  });

  it('cancels an inline pending touch hold when a second finger lands on the header', () => {
    vi.useFakeTimers();
    const { container } = renderSimpleTable();
    const cell = container.querySelector<HTMLTableCellElement>(
      'td[data-row-index="0"][data-column-index="0"]',
    )!;
    const header = container.querySelector<HTMLElement>('thead th')!;
    const addSpy = vi.spyOn(window, 'addEventListener');
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    const finger1 = { clientX: 10, clientY: 10 };
    const finger2 = { clientX: 80, clientY: 10 };
    const pinchMove = touchEvent('touchmove', [finger1, finger2]);

    act(() => {
      cell.dispatchEvent(touchEvent('touchstart', [finger1]));
      vi.advanceTimersByTime(50);
      header.dispatchEvent(touchEvent('touchstart', [finger1, finger2]));
      vi.advanceTimersByTime(300);
      window.dispatchEvent(pinchMove);
    });

    // The second finger must cancel the pending hold even outside the
    // fullscreen DialogContent so the timer never arms drag selection, and the
    // temporary window touchstart guard must be cleaned up.
    const addedStarts = addSpy.mock.calls.filter(
      ([type]) => type === 'touchstart',
    );
    const removedStarts = removeSpy.mock.calls.filter(
      ([type]) => type === 'touchstart',
    );
    expect(addedStarts).toHaveLength(1);
    expect(removedStarts).toHaveLength(1);
    expect(removedStarts[0]![1]).toBe(addedStarts[0]![1]);
    expect(pinchMove.defaultPrevented).toBe(false);
    expect(container.querySelector('[class*="dragging"]')).toBeNull();
    expect(container.querySelectorAll('[class*="selectedCell"]')).toHaveLength(
      0,
    );
  });

  it('cancels an inline pending touch hold when a second finger lands outside the table', () => {
    vi.useFakeTimers();
    const { container } = renderSimpleTable();
    const cell = container.querySelector<HTMLTableCellElement>(
      'td[data-row-index="0"][data-column-index="0"]',
    )!;
    const outside = document.createElement('div');
    document.body.appendChild(outside);
    const addSpy = vi.spyOn(window, 'addEventListener');
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    const finger1 = { clientX: 10, clientY: 10 };
    const finger2 = { clientX: 200, clientY: 400 };
    const pinchMove = touchEvent('touchmove', [finger1, finger2]);

    try {
      act(() => {
        cell.dispatchEvent(touchEvent('touchstart', [finger1]));
        vi.advanceTimersByTime(50);
        outside.dispatchEvent(touchEvent('touchstart', [finger1, finger2]));
        vi.advanceTimersByTime(300);
        window.dispatchEvent(pinchMove);
      });

      // The pending-hold guard is a window listener, so a second finger landing
      // anywhere in the document cancels the hold — the table subtree is not the
      // boundary, and no dialog need be open.
      const addedStarts = addSpy.mock.calls.filter(
        ([type]) => type === 'touchstart',
      );
      const removedStarts = removeSpy.mock.calls.filter(
        ([type]) => type === 'touchstart',
      );
      expect(addedStarts).toHaveLength(1);
      expect(removedStarts).toHaveLength(1);
      expect(removedStarts[0]![1]).toBe(addedStarts[0]![1]);
      expect(pinchMove.defaultPrevented).toBe(false);
      expect(container.querySelector('[class*="dragging"]')).toBeNull();
      expect(
        container.querySelectorAll('[class*="selectedCell"]'),
      ).toHaveLength(0);
    } finally {
      outside.remove();
    }
  });

  it('cancels a pending touch hold when fullscreen toggles before the timer fires', () => {
    vi.useFakeTimers();
    setViewport(390, 844, true);
    const { container, portalRoot } = renderSimpleTable();
    clickButton(container, 'Fullscreen');
    const dialog = portalRoot.querySelector<HTMLElement>('[role="dialog"]')!;
    const cell = dialog.querySelector<HTMLTableCellElement>(
      'td[data-row-index="0"][data-column-index="0"]',
    )!;

    act(() => {
      cell.dispatchEvent(
        touchEvent('touchstart', [{ clientX: 10, clientY: 10 }]),
      );
      vi.advanceTimersByTime(100);
    });
    // Exit fullscreen mid-hold before touchend fires; the mounted EnhancedTable
    // must not let the orphaned 300ms timer enter dragging state later.
    clickButton(dialog, 'Exit fullscreen');
    const moveAfterExit = touchEvent('touchmove', [
      { clientX: 40, clientY: 40 },
    ]);
    act(() => {
      vi.advanceTimersByTime(300);
      window.dispatchEvent(moveAfterExit);
    });

    expect(moveAfterExit.defaultPrevented).toBe(false);
    expect(container.querySelector('[class*="dragging"]')).toBeNull();
  });

  it('cancels a pending touch-hold timer on touchcancel, window blur, and hidden visibilitychange', () => {
    vi.useFakeTimers();
    const { container } = renderSimpleTable();
    const first = container.querySelector<HTMLTableCellElement>(
      'td[data-row-index="0"][data-column-index="0"]',
    )!;

    // 1. touchcancel cancels pending hold
    act(() => {
      first.dispatchEvent(
        touchEvent('touchstart', [{ clientX: 10, clientY: 10 }]),
      );
      vi.advanceTimersByTime(100);
      first.dispatchEvent(touchEvent('touchcancel', []));
      vi.advanceTimersByTime(400);
    });
    expect(container.querySelectorAll('[class*="selectedCell"]')).toHaveLength(
      0,
    );

    // 2. window blur cancels pending hold
    act(() => {
      first.dispatchEvent(
        touchEvent('touchstart', [{ clientX: 10, clientY: 10 }]),
      );
      vi.advanceTimersByTime(100);
      window.dispatchEvent(new Event('blur'));
      vi.advanceTimersByTime(400);
    });
    expect(container.querySelectorAll('[class*="selectedCell"]')).toHaveLength(
      0,
    );

    // 3. visibilitychange (hidden) cancels pending hold
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    act(() => {
      first.dispatchEvent(
        touchEvent('touchstart', [{ clientX: 10, clientY: 10 }]),
      );
      vi.advanceTimersByTime(100);
      document.dispatchEvent(new Event('visibilitychange'));
      vi.advanceTimersByTime(400);
    });
    expect(container.querySelectorAll('[class*="selectedCell"]')).toHaveLength(
      0,
    );
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
  });
});

describe('CSS contracts for streaming table and landscape fullscreen', () => {
  it('pins tableStreaming fixed layout and rotated fullscreen safe-area mapping', () => {
    const markdownCss = postcss.parse(
      readFileSync(resolve(__dirname, './Markdown.module.css'), 'utf8'),
    );
    let streamingLayout: string | undefined;
    const wrapping = new Map<string, string>();
    markdownCss.walkRules((rule) => {
      rule.walkDecls('overflow-wrap', (decl) => {
        for (const selector of rule.selectors)
          wrapping.set(selector, decl.value);
      });
      if (rule.selectors.includes('.tableStreaming')) {
        rule.walkDecls('table-layout', (decl) => {
          streamingLayout = decl.value;
        });
      }
    });
    expect(streamingLayout).toBe('fixed');
    for (const tag of ['th', 'td']) {
      expect(wrapping.get(`.tableStreaming ${tag}`)).toBe('anywhere');
      expect(wrapping.has(`.table ${tag}`)).toBe(false);
    }

    const enhancedCss = postcss.parse(
      readFileSync(
        resolve(__dirname, './EnhancedMarkdownTable.module.css'),
        'utf8',
      ),
    );
    const landscapeDecls: Record<string, string> = {};
    const normalFullscreenDecls: Record<string, string> = {};
    enhancedCss.walkRules((rule) => {
      if (
        rule.selectors.includes(
          ".fullscreenDialogLandscape[data-slot='dialog-content']",
        )
      ) {
        rule.walkDecls((decl) => {
          landscapeDecls[decl.prop] = decl.value;
        });
      }
      if (
        rule.selectors.includes(".fullscreenDialog[data-slot='dialog-content']")
      ) {
        rule.walkDecls((decl) => {
          normalFullscreenDecls[decl.prop] = decl.value;
        });
      }
    });

    expect(landscapeDecls.transform).toBe(
      'translate(-50%, -50%) rotate(90deg)',
    );
    expect(landscapeDecls.translate).toBe('none');
    expect(landscapeDecls.transition).toBe('none');
    expect(landscapeDecls['max-width']).toBe('none');
    expect(landscapeDecls.width).toBe('100dvh');
    expect(landscapeDecls.height).toBe('100dvw');
    expect(landscapeDecls['padding-left']).toBe(
      'env(safe-area-inset-top, 0px)',
    );
    expect(landscapeDecls['padding-right']).toBe(
      'env(safe-area-inset-bottom, 0px)',
    );
    expect(landscapeDecls['padding-top']).toBe(
      'env(safe-area-inset-right, 0px)',
    );
    expect(landscapeDecls['padding-bottom']).toBe(
      'env(safe-area-inset-left, 0px)',
    );

    expect(normalFullscreenDecls.transition).toBe('none');
    expect(normalFullscreenDecls['padding-left']).toBe(
      'env(safe-area-inset-left, 0px)',
    );
    expect(normalFullscreenDecls['padding-right']).toBe(
      'env(safe-area-inset-right, 0px)',
    );
    expect(normalFullscreenDecls['max-height']).toBe(
      'calc(100dvh - var(--web-shell-visual-viewport-inset-bottom, 0px))',
    );

    // No dead --table-column-max-width custom property left in EnhancedMarkdownTable.module.css
    const deadMaxWidthProps: string[] = [];
    enhancedCss.walkDecls('--table-column-max-width', (decl) => {
      deadMaxWidthProps.push(decl.value);
    });
    expect(deadMaxWidthProps).toEqual([]);
  });

  it('keeps settled basic tables auto-sized and scopes the rotated popper override to menu surfaces with !important', () => {
    const markdownCss = postcss.parse(
      readFileSync(resolve(__dirname, './Markdown.module.css'), 'utf8'),
    );
    let settledLayout: string | undefined;
    markdownCss.walkRules((rule) => {
      if (rule.selectors.includes('.table')) {
        rule.walkDecls('table-layout', (decl) => {
          settledLayout = decl.value;
        });
      }
    });
    // Acceptance criterion 1: settled basic tables and HTML exports stay
    // auto-sized; only the streaming variant is fixed.
    expect(settledLayout).toBe('auto');

    const enhancedCss = postcss.parse(
      readFileSync(
        resolve(__dirname, './EnhancedMarkdownTable.module.css'),
        'utf8',
      ),
    );
    const popperRules: Array<{
      selector: string;
      decls: postcss.Declaration[];
    }> = [];
    enhancedCss.walkRules((rule) => {
      if (rule.selector.includes('data-radix-popper-content-wrapper')) {
        const decls: postcss.Declaration[] = [];
        rule.walkDecls((decl) => decls.push(decl));
        popperRules.push({ selector: rule.selector, decls });
      }
    });
    expect(popperRules).toHaveLength(1);
    const override = popperRules[0]!;
    expect(override.selector).toContain('.landscapePortalRoot');
    expect(override.selector).not.toContain(':has(');
    // Floating UI writes inline styles, so every declaration must win.
    const byProp = new Map(override.decls.map((d) => [d.prop, d]));
    for (const prop of [
      'position',
      'top',
      'right',
      'left',
      'bottom',
      'transform',
    ]) {
      expect({ prop, important: byProp.get(prop)?.important }).toEqual({
        prop,
        important: true,
      });
    }
    expect(byProp.get('position')?.value).toBe('fixed');
    expect(byProp.get('transform')?.value).toBe('none');
    expect(byProp.get('left')?.value).toBe('auto');
    expect(byProp.get('bottom')?.value).toBe('auto');
    expect(byProp.get('top')?.value).toContain('--toolbar-height');
    expect(byProp.get('top')?.value).toContain('env(safe-area-inset-right');
    expect(byProp.get('right')?.value).toContain('env(safe-area-inset-bottom');
    expect(byProp.get('right')?.value).toContain(
      '--web-shell-visual-viewport-inset-bottom',
    );

    const dialogDecls: Record<string, string> = {};
    enhancedCss.walkRules((rule) => {
      if (
        rule.selector.includes('.landscapePortalRoot') &&
        rule.selector.includes("[data-slot='dialog-content']")
      ) {
        rule.walkDecls((decl) => {
          dialogDecls[decl.prop] = decl.value;
        });
      }
    });
    // Under 90deg clockwise rotation, physical-bottom keyboard inset sits along
    // the rotated inline-end (right) axis, not the rotated vertical (top) axis.
    expect(dialogDecls.top).toBe('50%');
    expect(dialogDecls.left).toContain(
      '--web-shell-visual-viewport-inset-bottom',
    );
    expect(dialogDecls['max-width']).toContain(
      '--web-shell-visual-viewport-inset-bottom',
    );
  });
});
