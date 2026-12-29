// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, Profiler, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import { getSelectedReplyContent } from '../../utils/selectionClipboard';
import { EnhancedMarkdownTable } from './EnhancedMarkdownTable';
import { TableHeaderSortLabel } from './TableToolbarControls';
import * as tableControlsReal from './markdown-table-controls-messages';
import * as tableControlsStub from './markdown-table-controls-messages.transcript-stub';

const roots: Array<{ root: Root; container: HTMLDivElement }> = [];

function renderTable(
  children: ReactNode,
  language: WebShellLanguage = 'en',
): HTMLDivElement {
  const container = document.createElement('div');
  const appRoot = document.createElement('div');
  const portalRoot = document.createElement('div');
  document.body.appendChild(container);
  container.append(appRoot, portalRoot);
  const root = createRoot(appRoot);
  roots.push({ root, container });
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <EnhancedMarkdownTable fallback={<table>{children}</table>}>
            {children}
          </EnhancedMarkdownTable>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  });
  return container;
}

const SAMPLE_TABLE = [
  <thead key="head">
    <tr>
      <th>Team</th>
      <th>Region</th>
      <th>Score</th>
      <th>Notes</th>
    </tr>
  </thead>,
  <tbody key="body">
    <tr>
      <td>Alpha</td>
      <td>Tokyo</td>
      <td>30</td>
      <td>Core platform</td>
    </tr>
    <tr>
      <td>Beta</td>
      <td>Berlin</td>
      <td>10</td>
      <td>Mobile search</td>
    </tr>
    <tr>
      <td>Gamma</td>
      <td>Tokyo</td>
      <td>20</td>
      <td>Analytics</td>
    </tr>
  </tbody>,
];

function click(el: Element | null) {
  expect(el).not.toBeNull();
  act(() => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function visibleRowTeams(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('tbody tr')).map(
    (row) => row.querySelectorAll('td')[1]?.textContent?.trim() ?? '',
  );
}

function buttonByAria(
  container: HTMLElement,
  label: string,
): HTMLButtonElement {
  const el = container.querySelector<HTMLButtonElement>(
    `button[aria-label="${label}"]`,
  );
  expect(el).not.toBeNull();
  return el!;
}

function textButton(container: HTMLElement, text: string): HTMLButtonElement {
  const el = Array.from(container.querySelectorAll('button')).find(
    (btn) => btn.textContent?.trim() === text,
  );
  expect(el).toBeDefined();
  return el!;
}

afterEach(() => {
  vi.useRealTimers();
  while (roots.length > 0) {
    const entry = roots.pop()!;
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

describe('EnhancedMarkdownTable controls UX', () => {
  // The header context-menu leg of the three-way sync is asserted in
  // EnhancedMarkdownTable.controls-guards.test.tsx, which dispatches contextmenu.
  it('synchronizes freeze-first-column between the toolbar button and the Custom Columns checkbox', () => {
    const container = renderTable(SAMPLE_TABLE);
    const toolbarToggle = container.querySelector<HTMLButtonElement>(
      '[data-table-freeze-toggle]',
    )!;
    expect(toolbarToggle.getAttribute('aria-pressed')).toBe('false');
    expect(toolbarToggle.getAttribute('aria-label')).toBe(
      'Freeze first column',
    );
    // Keep visible toolbar text free of "Freeze first column" so context menu assertions remain clean.
    expect(container.textContent).not.toContain('Freeze first column');

    // Toggle on via toolbar button.
    click(toolbarToggle);
    expect(toolbarToggle.getAttribute('aria-pressed')).toBe('true');
    expect(toolbarToggle.getAttribute('aria-label')).toBe(
      'Unfreeze first column',
    );
    expect(
      container.querySelectorAll('thead th[aria-sort]')[0]?.className,
    ).toContain('frozenHeaderCell');

    // Open Custom Columns popover and verify checkbox reflects frozen state.
    click(textButton(container, 'Custom columns'));
    const checkbox = container.querySelector<HTMLButtonElement>(
      '[data-table-freeze-checkbox]',
    )!;
    expect(checkbox.getAttribute('data-state')).toBe('checked');
    expect(container.textContent).toContain('Freeze first column');

    // Toggle off via Custom Columns checkbox and verify toolbar updates.
    click(checkbox);
    expect(checkbox.getAttribute('data-state')).toBe('unchecked');
    expect(toolbarToggle.getAttribute('aria-pressed')).toBe('false');
    expect(
      container.querySelectorAll('thead th[aria-sort]')[0]?.className,
    ).not.toContain('frozenHeaderCell');

    // Hiding all columns disables both freeze controls.
    const toggleAllTable = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle all table columns"]',
    )!;
    click(toggleAllTable);
    expect(toolbarToggle.disabled).toBe(true);
    expect(checkbox.disabled).toBe(true);
  });

  it('mounts text as buttons and inspects rich headers again after text', () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    roots.push({ root, container });
    function firstLabel(content: ReactNode) {
      const labels: string[] = [];
      act(() => {
        root.render(
          <Profiler
            id="label"
            onRender={() => {
              labels.push(container.firstElementChild!.tagName);
            }}
          >
            <TableHeaderSortLabel
              header={{ content, text: 'Total' }}
              columnIndex={0}
              onSort={vi.fn()}
            />
          </Profiler>,
        );
      });
      return labels[0];
    }

    const formatted = <em>Total</em>;
    expect(firstLabel('Total')).toBe('BUTTON');
    expect(firstLabel(formatted)).toBe('SPAN');
    expect(firstLabel(['To', 'tal'])).toBe('BUTTON');
    expect(firstLabel(formatted)).toBe('SPAN');
  });

  it('sorts when clicking column header text and preserves header text in selection copy', () => {
    const container = renderTable(SAMPLE_TABLE);
    const scoreHeaderLabel = container.querySelectorAll<HTMLButtonElement>(
      '[data-header-sort-label]',
    )[2]!;
    expect(scoreHeaderLabel.tagName).toBe('BUTTON');
    expect(scoreHeaderLabel.textContent).toBe('Score');

    click(scoreHeaderLabel);
    expect(visibleRowTeams(container)).toEqual(['Beta', 'Gamma', 'Alpha']);
    expect(
      container
        .querySelector('button[aria-label^="Sort by Score"]')
        ?.getAttribute('data-sort-direction'),
    ).toBe('asc');

    click(scoreHeaderLabel);
    expect(visibleRowTeams(container)).toEqual(['Alpha', 'Gamma', 'Beta']);
    expect(
      container
        .querySelector('button[aria-label^="Sort by Score"]')
        ?.getAttribute('data-sort-direction'),
    ).toBe('desc');

    click(scoreHeaderLabel);
    expect(visibleRowTeams(container)).toEqual(['Alpha', 'Beta', 'Gamma']);

    // Selection copy still includes every column header text.
    const range = document.createRange();
    range.selectNodeContents(container);
    const copied = getSelectedReplyContent(container, range);
    expect(copied?.text).toContain('Team\tRegion\tScore\tNotes');
    expect(copied?.markdown).toContain('| Team | Region | Score | Notes |');
  });

  it('avoids nested interactive elements when a column header contains a link', () => {
    const container = renderTable([
      <thead key="head">
        <tr>
          <th>
            Docs <a href="#docs-ref">ref</a>
          </th>
          <th>Score</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Zebra</td>
          <td>2</td>
        </tr>
        <tr>
          <td>Apple</td>
          <td>1</td>
        </tr>
      </tbody>,
    ]);

    const firstLabel = container.querySelector<HTMLElement>(
      '[data-header-sort-label]',
    )!;
    expect(firstLabel.tagName).toBe('SPAN');
    expect(firstLabel.closest('button')).toBeNull();
    expect(container.querySelector('button a')).toBeNull();

    // Clicking the link inside the header must not trigger sorting.
    const link = firstLabel.querySelector('a')!;
    click(link);
    expect(visibleRowTeams(container)).toEqual(['Zebra', 'Apple']);

    // Clicking the non-link part of the header text sorts the column.
    click(firstLabel);
    expect(visibleRowTeams(container)).toEqual(['Apple', 'Zebra']);
  });

  it('keeps header overflow tooltip open over its own sort label button while dismissing over sibling controls', () => {
    vi.useFakeTimers();
    const container = renderTable([
      <thead key="head">
        <tr>
          <th>Very long descriptive column header title</th>
          <th>Score</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Alpha</td>
          <td>10</td>
        </tr>
      </tbody>,
    ]);
    const headerSpan = container.querySelector<HTMLElement>(
      '[data-overflow-tooltip="header"][data-column-index="0"]',
    )!;
    const headerButton = headerSpan.closest('button')!;
    const filterButton = buttonByAria(
      container,
      'Filter Very long descriptive column header title',
    );
    Object.defineProperty(headerSpan, 'scrollWidth', {
      configurable: true,
      value: 260,
    });
    Object.defineProperty(headerSpan, 'clientWidth', {
      configurable: true,
      value: 90,
    });

    act(() => {
      headerSpan.dispatchEvent(
        new MouseEvent('mouseover', {
          bubbles: true,
          clientX: 40,
          clientY: 40,
        }),
      );
      vi.advanceTimersByTime(320);
    });
    const tooltipContent = container.querySelector<HTMLElement>(
      '[data-overflow-tooltip-content]',
    )!;
    expect(tooltipContent).not.toBeNull();
    const wrapper = tooltipContent.parentElement!;

    const origElementsFromPoint = document.elementsFromPoint;
    let hitElements: Element[] = [headerButton];
    document.elementsFromPoint = vi.fn(() => hitElements);
    try {
      act(() => {
        wrapper.dispatchEvent(
          new MouseEvent('pointermove', {
            bubbles: true,
            clientX: 40,
            clientY: 40,
          }),
        );
      });
      expect(
        container.querySelector('[data-overflow-tooltip-content]'),
      ).not.toBeNull();

      hitElements = [filterButton];
      act(() => {
        wrapper.dispatchEvent(
          new MouseEvent('pointermove', {
            bubbles: true,
            clientX: 100,
            clientY: 40,
          }),
        );
      });
      expect(
        container.querySelector('[data-overflow-tooltip-content]'),
      ).toBeNull();
    } finally {
      document.elementsFromPoint = origElementsFromPoint;
    }
  });

  it('clears all active column filters in one click via the interactive filter pill while keeping search intact', () => {
    const container = renderTable(SAMPLE_TABLE);

    // Apply custom text filter on Region = "Tokyo".
    click(buttonByAria(container, 'Filter Region'));
    const regionTextInput = container.querySelector<HTMLInputElement>(
      'input[name="markdown-table-text-filter-1"]',
    )!;
    setInputValue(regionTextInput, 'Tokyo');
    click(textButton(container, 'Confirm'));

    // Apply custom text filter on Team = "Alpha" as second filter.
    click(buttonByAria(container, 'Filter Team'));
    const teamTextInput = container.querySelector<HTMLInputElement>(
      'input[name="markdown-table-text-filter-0"]',
    )!;
    setInputValue(teamTextInput, 'Alpha');
    click(textButton(container, 'Confirm'));

    expect(visibleRowTeams(container)).toEqual(['Alpha']);
    const clearFiltersBtn = container.querySelector<HTMLButtonElement>(
      '[data-table-clear-filters]',
    )!;
    expect(clearFiltersBtn).not.toBeNull();
    expect(clearFiltersBtn.textContent).toContain('2 filters');
    expect(clearFiltersBtn.getAttribute('aria-label')).toBe(
      'Clear 2 active filters',
    );

    // Combine with global quick search ("Tokyo") — clearing column filters keeps search active.
    const searchInput = container.querySelector<HTMLInputElement>(
      '[data-table-search-input]',
    )!;
    setInputValue(searchInput, 'Tokyo');
    expect(visibleRowTeams(container)).toEqual(['Alpha']);

    click(clearFiltersBtn);
    expect(visibleRowTeams(container)).toEqual(['Alpha', 'Gamma']);
    expect(container.querySelector('[data-table-clear-filters]')).toBeNull();
    expect(searchInput.value).toBe('Tokyo');
  });

  it('filters across visible columns with quick search, combines with column filters, and supports clear + Escape + mobile toggle', () => {
    const container = renderTable(SAMPLE_TABLE);
    const searchWrapper = container.querySelector<HTMLElement>(
      '[data-table-search]',
    )!;
    const toggleBtn = container.querySelector<HTMLButtonElement>(
      '[data-table-search-toggle]',
    )!;
    const input = container.querySelector<HTMLInputElement>(
      '[data-table-search-input]',
    )!;

    // Collapsed toggle expands and focuses input.
    expect(searchWrapper.dataset.expanded).toBe('false');
    click(toggleBtn);
    expect(searchWrapper.dataset.expanded).toBe('true');
    expect(document.activeElement).toBe(input);

    // Search across Notes column.
    setInputValue(input, 'analytics');
    expect(visibleRowTeams(container)).toEqual(['Gamma']);

    // Hide the Notes column -> search across visible columns now yields search empty state.
    click(textButton(container, 'Custom columns'));
    const notesLabel = Array.from(container.querySelectorAll('label')).find(
      (l) => l.textContent?.trim() === 'Notes',
    )!;
    const notesCheckbox = document.getElementById(
      notesLabel.getAttribute('for')!,
    ) as HTMLButtonElement;
    click(notesCheckbox);
    expect(visibleRowTeams(container)).toEqual([]);
    expect(container.textContent).toContain('No rows match the search.');

    // Clear button restores visible rows.
    const clearBtn = container.querySelector<HTMLButtonElement>(
      '[data-table-search-clear]',
    )!;
    click(clearBtn);
    expect(input.value).toBe('');
    expect(visibleRowTeams(container)).toEqual(['Alpha', 'Beta', 'Gamma']);

    // Pressing Escape with non-empty query clears search and stops propagation (keeps fullscreen dialogs open).
    setInputValue(input, 'tokyo');
    expect(visibleRowTeams(container)).toEqual(['Alpha', 'Gamma']);
    const parentEscape = vi.fn();
    container.addEventListener('keydown', parentEscape);
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(input.value).toBe('');
    expect(parentEscape).not.toHaveBeenCalled();
    container.removeEventListener('keydown', parentEscape);

    // Blurring an empty search collapses narrow toggle state.
    act(() => {
      input.blur();
    });
    expect(searchWrapper.dataset.expanded).toBe('false');
  });

  it('clears search on Escape inside fullscreen dialog without closing fullscreen until the next Escape', () => {
    const container = renderTable(SAMPLE_TABLE);
    click(buttonByAria(container, 'Fullscreen'));
    const dialog = () =>
      container.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog()).not.toBeNull();

    const fsInput = dialog()!.querySelector<HTMLInputElement>(
      '[data-table-search-input]',
    )!;
    act(() => fsInput.focus());
    setInputValue(fsInput, 'Tokyo');
    expect(visibleRowTeams(dialog()!)).toEqual(['Alpha', 'Gamma']);

    // First Escape clears the search query and keeps fullscreen open.
    act(() => {
      fsInput.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(dialog()).not.toBeNull();
    expect(fsInput.value).toBe('');
    expect(visibleRowTeams(dialog()!)).toEqual(['Alpha', 'Beta', 'Gamma']);

    // Second Escape with empty search closes fullscreen normally.
    act(() => {
      fsInput.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(dialog()).toBeNull();
  });

  it('omits unnamed header sort buttons on empty headers and preserves rich header formatting in selection copy', () => {
    const container = renderTable([
      <thead key="head">
        <tr>
          <th />
          <th>
            <strong>Score</strong> <code>id</code>
          </th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Alpha</td>
          <td>10</td>
        </tr>
      </tbody>,
    ]);

    const firstTh = container.querySelectorAll('thead th[aria-sort]')[0]!;
    expect(firstTh.querySelector('[data-header-sort-label]')).toBeNull();
    // Every rendered button inside the table header must have an accessible name.
    for (const btn of firstTh.querySelectorAll('button')) {
      const name =
        btn.getAttribute('aria-label') || btn.textContent?.trim() || '';
      expect(name.length).toBeGreaterThan(0);
    }

    const range = document.createRange();
    range.selectNodeContents(container);
    const copied = getSelectedReplyContent(container, range);
    expect(copied?.text).toContain('Score id');
    expect(copied?.markdown).toContain('**Score** `id`');
  });

  it('renders horizontal scroll-edge shadows and suppresses the start shadow when first column is frozen', () => {
    const container = renderTable(SAMPLE_TABLE);
    const scroller = container.querySelector<HTMLDivElement>('[tabindex="0"]')!;
    let scrollLeft = 0;
    Object.defineProperties(scroller, {
      scrollWidth: { configurable: true, get: () => 800 },
      clientWidth: { configurable: true, get: () => 300 },
      scrollLeft: {
        configurable: true,
        get: () => scrollLeft,
        set: (v: number) => {
          scrollLeft = v;
        },
      },
    });

    // Trigger recalculation at start (scrollLeft = 0).
    act(() => {
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(container.querySelector('[data-scroll-edge="start"]')).toBeNull();
    expect(container.querySelector('[data-scroll-edge="end"]')).not.toBeNull();

    // Middle scroll -> both start and end shadows visible.
    act(() => {
      scrollLeft = 180;
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(
      container.querySelector('[data-scroll-edge="start"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-scroll-edge="end"]')).not.toBeNull();

    // Freezing first column suppresses start edge shadow to avoid colliding with frozenColumnShadow.
    click(container.querySelector('[data-table-freeze-toggle]'));
    expect(container.querySelector('[data-scroll-edge="start"]')).toBeNull();
    expect(container.querySelector('[data-scroll-edge="end"]')).not.toBeNull();

    // Unfreezing restores start shadow; scrolling to the end removes end shadow.
    click(container.querySelector('[data-table-freeze-toggle]'));
    expect(
      container.querySelector('[data-scroll-edge="start"]'),
    ).not.toBeNull();
    act(() => {
      scrollLeft = 500;
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(
      container.querySelector('[data-scroll-edge="start"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-scroll-edge="end"]')).toBeNull();
  });

  it('renders localized table controls in zh-CN and RTL Arabic', () => {
    const zhContainer = renderTable(SAMPLE_TABLE, 'zh-CN');
    const zhInput = zhContainer.querySelector<HTMLInputElement>(
      '[data-table-search-input]',
    )!;
    expect(zhInput.placeholder).toBe('搜索表格…');
    expect(
      zhContainer
        .querySelector('[data-table-freeze-toggle]')
        ?.getAttribute('aria-label'),
    ).toBe('冻结首列');
    setInputValue(zhInput, 'no-such-row');
    expect(zhContainer.textContent).toContain('没有符合搜索条件的行。');

    const arContainer = renderTable(SAMPLE_TABLE, 'ar');
    const arInput = arContainer.querySelector<HTMLInputElement>(
      '[data-table-search-input]',
    )!;
    expect(arInput.placeholder).toBe('ابحث في الجدول…');
    // Same verb as the header context menu: both read the shared catalog key.
    expect(
      arContainer
        .querySelector('[data-table-freeze-toggle]')
        ?.getAttribute('aria-label'),
    ).toBe('تجميد العمود الأول');
  });

  it('keeps all 6 locale catalogs complete, zh-TW traditional, plural forms accurate, and transcript stub symmetric', () => {
    const enKeys = Object.keys(
      tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_EN,
    ).sort();
    expect(enKeys.every((k) => k.startsWith('markdownTable.controls.'))).toBe(
      true,
    );

    const catalogs = [
      tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_ZH,
      tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_ZH_TW,
      tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_RU,
      tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_AR,
      tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_JA,
    ];
    for (const catalog of catalogs) {
      expect(Object.keys(catalog).sort()).toEqual(enKeys);
    }

    // zh-TW must contain zero simplified-only glyphs.
    for (const [key, entry] of Object.entries(
      tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_ZH_TW,
    )) {
      const sample = typeof entry === 'function' ? entry({ count: 2 }) : entry;
      expect(`${key}: ${sample}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }

    // Verify pluralized clearAllFiltersAria across EN / ZH / ZH-TW / RU / AR / JA.
    const evalAria = (
      catalog: typeof tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_EN,
      count: number,
    ) => {
      const fn = catalog['markdownTable.controls.clearAllFiltersAria'];
      expect(typeof fn).toBe('function');
      return (fn as (v: { count: number }) => string)({ count });
    };
    expect(
      evalAria(tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_EN, 1),
    ).toBe('Clear 1 active filter');
    expect(
      evalAria(tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_EN, 3),
    ).toBe('Clear 3 active filters');
    expect(
      evalAria(tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_ZH, 2),
    ).toBe('清除全部 2 个筛选');
    expect(
      evalAria(tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_ZH_TW, 2),
    ).toBe('清除全部 2 個篩選');
    expect(
      evalAria(tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_RU, 1),
    ).toBe('Сбросить 1 активный фильтр');
    expect(
      evalAria(tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_RU, 2),
    ).toBe('Сбросить 2 активных фильтра');
    expect(
      evalAria(tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_RU, 5),
    ).toBe('Сбросить 5 активных фильтров');
    expect(
      evalAria(tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_AR, 1),
    ).toBe('مسح مرشح نشط واحد');
    expect(
      evalAria(tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_AR, 2),
    ).toBe('مسح مرشحين نشطين');
    expect(
      evalAria(tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_AR, 3),
    ).toBe('مسح 3 مرشحات نشطة');
    expect(
      evalAria(tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_AR, 11),
    ).toBe('مسح 11 مرشحًا نشطًا');
    expect(
      evalAria(tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_JA, 1),
    ).toBe('アクティブなフィルターを 1 件クリア');
    expect(
      evalAria(tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_JA, 3),
    ).toBe('アクティブなフィルターを 3 件クリア');

    // The transcript stub keeps the English fallback (the enhanced table stays
    // in that bundle, so an empty EN map would render raw keys) and empties
    // only the other locales.
    expect(Object.keys(tableControlsStub).sort()).toEqual(
      Object.keys(tableControlsReal).sort(),
    );
    expect(tableControlsStub.MARKDOWN_TABLE_CONTROLS_MESSAGES_EN).toEqual(
      tableControlsReal.MARKDOWN_TABLE_CONTROLS_MESSAGES_EN,
    );
    for (const name of [
      'MARKDOWN_TABLE_CONTROLS_MESSAGES_ZH',
      'MARKDOWN_TABLE_CONTROLS_MESSAGES_ZH_TW',
      'MARKDOWN_TABLE_CONTROLS_MESSAGES_RU',
      'MARKDOWN_TABLE_CONTROLS_MESSAGES_AR',
      'MARKDOWN_TABLE_CONTROLS_MESSAGES_JA',
    ] as const) {
      expect(tableControlsStub[name]).toEqual({});
    }

    // The freeze labels must not be re-declared here: they belong to the shared
    // catalog so the toolbar and the context menu cannot drift per locale.
    expect(enKeys).not.toContain('markdownTable.controls.freezeFirstColumn');
    expect(enKeys).not.toContain('markdownTable.controls.unfreezeFirstColumn');
  });
});
