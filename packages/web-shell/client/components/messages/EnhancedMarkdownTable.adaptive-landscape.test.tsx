// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postcss from 'postcss';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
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

function renderInShell(node: ReactNode) {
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
        <I18nProvider language="en">{node}</I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
  mounted.push({ root, container, portalRoot });
  return { container, portalRoot };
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
    expect(basicTable?.dataset.streamingTable).toBeUndefined();
    expect(basicTable?.className).not.toContain('tableStreaming');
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

    // Long press (300ms) enters drag range selection
    const dragMove = touchEvent('touchmove', [{ clientX: 50, clientY: 50 }]);
    act(() => {
      first.dispatchEvent(
        touchEvent('touchstart', [{ clientX: 10, clientY: 10 }]),
      );
      vi.advanceTimersByTime(300);
    });
    act(() => {
      first.dispatchEvent(dragMove);
      first.dispatchEvent(touchEvent('touchend', []));
    });
    expect(dragMove.defaultPrevented).toBe(true);
    expect(container.querySelectorAll('[class*="selectedCell"]')).toHaveLength(
      4,
    );
  });
});

describe('CSS contracts for streaming table and landscape fullscreen', () => {
  it('pins tableStreaming fixed layout and rotated fullscreen safe-area mapping', () => {
    const markdownCss = postcss.parse(
      readFileSync(resolve(__dirname, './Markdown.module.css'), 'utf8'),
    );
    let streamingLayout: string | undefined;
    markdownCss.walkRules((rule) => {
      if (rule.selectors.includes('.tableStreaming')) {
        rule.walkDecls('table-layout', (decl) => {
          streamingLayout = decl.value;
        });
      }
    });
    expect(streamingLayout).toBe('fixed');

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
    expect(normalFullscreenDecls['max-height']).toContain('100dvh');
  });
});
