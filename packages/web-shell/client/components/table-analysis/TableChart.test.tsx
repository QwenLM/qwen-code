// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WEB_SHELL_LANGUAGES } from '../../i18n-language';
import { InteractionBlockContext } from '../../interactionBlockContext';
import { WebShellPortalRootContext } from '../../portalRoot';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import DelimitedTablePreview from '../artifacts/DelimitedTablePreview';
import { EnhancedMarkdownTable } from '../messages/EnhancedMarkdownTable';
import { TableAnalysisPanel } from './TableAnalysisPanel';
import { useTableAnalysis } from '../../hooks/use-table-analysis';
import {
  MarkdownSourceContext,
  TableComposerProvider,
  TableSelectionAction,
  type TableComposer,
} from '../table-selection/TableSelectionAction';
import type { TableSelection } from '../table-selection/selection';
import * as profiles from './column-profile';
import { chartMessages } from './messages';
import { TableChart } from './TableChart';

let host: HTMLElement;
let portal: HTMLElement;
let root: Root;
let target: TableComposer;
const draft = vi.fn();
const trigger = () =>
  host.querySelector<HTMLButtonElement>('[data-web-shell-table-chart-trigger]');
const dialog = () =>
  portal.querySelector<HTMLElement>('[data-web-shell-table-chart-dialog]');
const marks = () =>
  Array.from(
    portal.querySelectorAll<SVGGElement>('svg [data-selection-index]'),
    (el) => [el.dataset.selectionIndex, el.dataset.sourceRow],
  );
const selection: TableSelection = {
  source: 'CSV',
  path: 'orders.csv',
  columns: [2, 0, 4],
  rowCount: 4,
  heading: (c) => ['Value', '', 'Team', '', 'Delta'][c]!,
  sourceRow: (i) => [7, 6, 2, 4][i]!,
  value: (i, c) =>
    c === 2
      ? 'East'
      : c === 0
        ? ['1', '-2', '0', '2'][i]!
        : ['3', '', '1', '-1'][i]!,
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
  host = document.createElement('div');
  portal = document.createElement('div');
  document.body.append(host, portal);
  root = createRoot(host);
  target = {
    scope: 'workspace/session',
    enabled: true,
    isCurrent: () => true,
    editor: {
      current: {
        getText: () => '',
        isShellMode: () => false,
        focus: vi.fn(),
        addTags: draft,
      },
    },
  };
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  portal.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
async function render(
  content: ReactNode = <TableSelectionAction selection={selection} />,
  portalRoot: HTMLElement = portal,
) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <TableComposerProvider value={target}>
            {content}
          </TableComposerProvider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    ),
  );
}
async function open() {
  act(() => trigger()!.focus());
  await act(async () => trigger()!.click());
  expect(dialog()).not.toBeNull();
}
async function pressEscape() {
  await act(async () => {
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
async function expectFocus(element: Element | null) {
  await vi.waitFor(() => expect(document.activeElement).toBe(element));
}
function choose(select: HTMLSelectElement, value: string) {
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('analysis panel', () => {
  const panel = () =>
    portal.querySelector<HTMLElement>('[data-web-shell-analysis-panel]');
  const move = () =>
    dialog()!.querySelector<HTMLButtonElement>(
      '[data-web-shell-analysis-open]',
    );

  const profileToggle = () =>
    portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-column-profile-toggle]',
    );
  const enableDock = () => {
    target.analysis = {
      Panel: TableAnalysisPanel,
      destination: portal,
      dismiss: { current: undefined },
    };
  };

  it('keeps the original viewer without an eligible destination', async () => {
    await render();
    await open();
    expect(move()).toBeNull();
    expect(profileToggle()).toBeNull();
    expect(marks()).toHaveLength(4);
  });

  it('profiles only the bounded sample on demand even without measures', async () => {
    enableDock();
    const value = vi.fn((i: number, c: number) => {
      if (i >= 100 || c >= 20) throw new Error('outside the sample');
      return c === 19 ? ' ' : '007';
    });
    await render(
      <TableSelectionAction
        selection={{
          ...selection,
          value,
          rowCount: 101,
          previewTruncated: true,
          columns: Array.from({ length: 21 }, (_, i) => i),
          heading: () => 'Code',
          sourceRow: (i) => i + 2,
        }}
      />,
    );
    await open();
    expect(profileToggle()).toBeNull();
    await act(async () => move()!.click());
    const view = panel()!;
    expect(view.querySelector('svg[role="img"]')).toBeNull();
    expect(view.textContent).toContain('No usable numbers');
    expect(view.textContent).toContain('File preview truncated');
    expect(view.textContent).toContain('Omitted: 1 rows, 1 columns');
    const toggle = profileToggle()!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(view.querySelector('select')).toBeNull();
    expect(value).toHaveBeenCalledTimes(2000);
    act(() => toggle.click());
    const select = view.querySelector('select')!;
    const contentId = toggle.getAttribute('aria-controls')!;
    expect(document.getElementById(contentId)?.contains(select)).toBe(true);
    expect(select.options).toHaveLength(20);
    expect(select.options[19]!.text).toBe('T · Code');
    const metrics = () =>
      Array.from(view.querySelectorAll('dd'), (node) => node.textContent);
    expect(view.textContent).toContain('Sample 100 × 20');
    expect(metrics()).toEqual(['0 / 100 · 0%', '1', '99', '0 / 100 · 0%']);
    choose(select, '19');
    expect(metrics()).toEqual(['100 / 100 · 100%', '0', '0', '—']);
    act(() => toggle.click());
    expect(view.querySelector('select')).toBeNull();
    expect(value).toHaveBeenCalledTimes(2000);
    expect(draft).not.toHaveBeenCalled();
  });

  it('keeps a localized profile across equivalent Markdown samples', async () => {
    enableDock();
    const value = (i: number, c: number) =>
      i === 3 && c === 4 ? 'n/a' : selection.value(i, c);
    const show = () =>
      render(
        <I18nProvider language="zh-CN">
          <TableSelectionAction
            selection={{ ...selection, source: 'Markdown', value }}
          />
        </I18nProvider>,
      );
    const calculate = vi.spyOn(profiles, 'columnProfile');
    await show();
    await open();
    await act(async () => move()!.click());
    const toggle = profileToggle()!;
    expect(toggle.textContent).toBe('列统计与数据质量');
    expect(calculate).not.toHaveBeenCalled();
    act(() => toggle.click());
    const select =
      panel()!.querySelector<HTMLSelectElement>('[aria-label="统计列"]')!;
    expect(select.selectedOptions[0]!.text).toBe('C · Team');
    choose(select, '4');
    await show();
    expect(calculate).toHaveBeenCalledTimes(2);
    expect(select.selectedOptions[0]!.text).toBe('E · Delta');
    const metrics = panel()!.querySelector('dl')!;
    expect(metrics.textContent).toContain('可绘图数值占非空比例');
    expect(metrics.textContent).toContain('平均');
    expect(
      Array.from(metrics.querySelectorAll('dd'), (d) => d.textContent),
    ).toEqual(['1 / 4 · 25%', '3', '0', '2 / 3 · 66.7%', '1', '3', '2']);
  });

  it('only exposes eligible destinations and retires the previous chart on takeover', async () => {
    function Host({ enabled = true, occupied = false, fullscreen = false }) {
      const { chat, preview } = useTableAnalysis({
        enabled,
        dock: occupied ? null : portal,
        drawer: occupied,
        fullscreen,
      });
      return (
        <TableComposerProvider value={{ ...target, analysis: chat }}>
          <span data-preview-eligible={!!preview} />
          <TableSelectionAction selection={selection} />
          <TableSelectionAction selection={selection} />
        </TableComposerProvider>
      );
    }
    for (const props of [
      { enabled: false },
      { occupied: true },
      { occupied: true, fullscreen: true },
    ]) {
      await render(<Host {...props} />);
      await open();
      expect(move()).toBeNull();
      expect(
        host
          .querySelector('[data-preview-eligible]')!
          .getAttribute('data-preview-eligible'),
      ).toBe(String(!!props.occupied && !props.fullscreen));
      await render(null);
    }
    await render(<Host />);
    await open();
    await act(async () => move()!.click());
    expect(panel()).not.toBeNull();
    const triggers = host.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-table-chart-trigger]',
    );
    await act(async () => triggers[1]!.click());
    expect(panel()).toBeNull();
    await act(async () => move()!.click());
    expect(
      portal.querySelectorAll('[data-web-shell-analysis-panel]'),
    ).toHaveLength(1);
    await act(async () =>
      panel()!
        .querySelector<HTMLButtonElement>('[data-web-shell-analysis-close]')!
        .click(),
    );
    expect(document.activeElement).toBe(triggers[1]);
  });

  it.each(['sample', 'owner', 'hidden', 'scope', 'destination', 'unmount'])(
    'discards the portaled point on %s and never resurrects it',
    async (mode) => {
      const analysis = {
        Panel: TableAnalysisPanel,
        destination: portal,
        dismiss: { current: undefined },
      };
      let current = true;
      target.isCurrent = () => current;
      target.analysis = analysis;
      await render();
      await open();
      act(() =>
        dialog()!
          .querySelector<HTMLButtonElement>('[data-web-shell-chart-point="0"]')!
          .click(),
      );
      await act(async () => move()!.click());
      const add = panel()!.querySelector<HTMLButtonElement>(
        '[data-web-shell-chart-point-add]',
      )!;
      expect(add).toBeTruthy();
      expect(analysis.dismiss.current).toBeTypeOf('function');
      if (mode === 'owner') {
        current = false;
        await render();
        current = true;
      } else if (mode === 'hidden') {
        await act(async () => {
          host.hidden = true;
          add.click();
        });
        host.hidden = false;
      } else if (mode === 'unmount') await render(null);
      else if (mode === 'sample') {
        const input = document.createElement('input');
        portal.append(input);
        input.focus();
        await render(
          <TableSelectionAction
            selection={{ ...selection, value: () => '99' }}
          />,
        );
        expect(document.activeElement).toBe(input);
      } else {
        target =
          mode === 'scope'
            ? { ...target, scope: 'another/session' }
            : { ...target, analysis: undefined };
        await render();
      }
      expect(panel()).toBeNull();
      expect(analysis.dismiss.current).toBeUndefined();
      target = { ...target, scope: 'workspace/session', analysis };
      await render();
      expect(panel()).toBeNull();
      expect(dialog()).toBeNull();
      expect(draft).not.toHaveBeenCalled();
    },
  );
});

describe('chart point', () => {
  const point = (index: number) =>
    dialog()!.querySelector<HTMLButtonElement>(
      `[data-web-shell-chart-point="${index}"]`,
    )!;
  const details = () =>
    dialog()!.querySelector('[data-web-shell-chart-point-details]');
  const add = () =>
    dialog()!.querySelector<HTMLButtonElement>(
      '[data-web-shell-chart-point-add]',
    );
  const clickMark = (index: number) =>
    act(() => {
      dialog()!
        .querySelector(`svg [data-selection-index="${index}"]`)!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

  it('projects exactly two columns from a sorted, filtered zero without rereading or disclosing other fields', async () => {
    const value = vi.fn(selection.value);
    const sample = {
      ...selection,
      value,
      filtered: true,
      search: 'East',
      filters: ['C: in 1 values'],
      version: 'v2',
      sort: 'E asc',
      previewTruncated: true,
    };
    await render(<TableSelectionAction selection={sample} />);
    await open();
    expect(details()).toBeNull();
    expect(add()).toBeNull();
    expect([
      ...host.querySelectorAll('[data-web-shell-table-chart-trigger]'),
      ...portal.querySelectorAll('[data-web-shell-table-chart-trigger]'),
    ]).toHaveLength(1);
    clickMark(2);
    expect(point(2).getAttribute('aria-pressed')).toBe('true');
    expect(details()!.textContent).toContain('C2');
    expect(details()!.textContent).toContain('A2');
    expect(
      Array.from(details()!.querySelectorAll('dd'), (el) => el.textContent),
    ).toEqual(['East', '0', '1']);
    expect(draft).not.toHaveBeenCalled();
    await act(async () => add()!.click());
    expect(draft).toHaveBeenCalledOnce();
    const [[tag], opts] = draft.mock.calls[0]!;
    expect(opts).toEqual({ placement: 'top' });
    expect(tag.kind).toBe('table-selection');
    expect(tag.value).toContain('C2, A2');
    expect(tag.serialized).not.toContain('Delta');
    expect(
      JSON.parse(tag.serialized.slice(tag.serialized.indexOf('{'))),
    ).toMatchObject({
      scope: 'filtered',
      source: 'CSV',
      path: 'orders.csv',
      version: 'v2',
      previewTruncated: true,
      search: 'East',
      filters: ['C: in 1 values'],
      sort: 'E asc',
      rowCount: 1,
      columnCount: 2,
      columns: [
        { column: 'C', name: 'Team' },
        { column: 'A', name: 'Value' },
      ],
      rows: [{ row: 2, values: ['East', '0'] }],
    });
    expect(value).toHaveBeenCalledTimes(12);
    expect(dialog()).toBeNull();
  });

  it('skips gaps with arrow keys, separates focus from selection, and clears on either axis change', async () => {
    await render();
    await open();
    clickMark(1);
    const [dimension, measure] = dialog()!.querySelectorAll('select');
    choose(measure!, '4');
    expect(details()).toBeNull();
    expect(point(1).disabled).toBe(true);
    expect(point(0).tabIndex).toBe(0);
    expect(
      dialog()!.querySelectorAll('[data-web-shell-chart-point][tabindex="0"]'),
    ).toHaveLength(1);
    act(() => point(1).click());
    expect(details()).toBeNull();
    act(() => {
      point(0).focus();
      point(0).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(point(2));
    expect(details()).toBeNull();
    act(() => point(2).click());
    expect(details()!.querySelector('[role=status]')!.textContent).toContain(
      'E2',
    );
    choose(dimension!, '0');
    expect(details()).toBeNull();
    expect(draft).not.toHaveBeenCalled();
    clickMark(2);
    expect(details()!.querySelector('[role=status]')!.textContent).toMatch(
      /A2.*E2/,
    );
    await act(async () => add()!.click());
    const [[tag]] = draft.mock.calls[0]!;
    expect(
      JSON.parse(tag.serialized.slice(tag.serialized.indexOf('{'))),
    ).toMatchObject({
      address: 'A2, E2',
      columns: [
        { column: 'A', name: 'Value' },
        { column: 'E', name: 'Delta' },
      ],
      rows: [{ row: 2, values: ['0', '1'] }],
    });
    expect(tag.serialized).not.toContain('Team');
  });

  it('tabs to the first valid point after a leading gap and clamps arrow keys and modifiers', async () => {
    const leading = {
      ...selection,
      columns: [2, 0],
      value: (i: number, c: number) =>
        c === 2 ? 'East' : ['', '3', '4', '5'][i]!,
    };
    await render(<TableSelectionAction selection={leading} />);
    await open();
    expect(point(0).disabled).toBe(true);
    expect(point(1).tabIndex).toBe(0);
    expect(point(2).tabIndex).toBe(-1);
    expect(point(3).tabIndex).toBe(-1);
    expect(add()).toBeNull();
    const press = (target: HTMLButtonElement, key: string, modifier?: string) =>
      act(() => {
        target.focus();
        target.dispatchEvent(
          new KeyboardEvent('keydown', {
            key,
            bubbles: true,
            cancelable: true,
            ...(modifier ? { [modifier]: true } : {}),
          }),
        );
      });
    press(point(1), 'ArrowRight');
    expect(document.activeElement).toBe(point(2));
    press(point(2), 'End');
    expect(document.activeElement).toBe(point(3));
    press(point(3), 'ArrowRight');
    expect(document.activeElement).toBe(point(3));
    for (const modifier of ['ctrlKey', 'metaKey', 'altKey']) {
      press(point(2), 'ArrowRight', modifier);
      expect(document.activeElement).toBe(point(2));
    }
    press(point(2), 'Home');
    expect(document.activeElement).toBe(point(1));
    press(point(1), 'ArrowLeft');
    expect(document.activeElement).toBe(point(1));
    expect(details()).toBeNull();
  });

  it('keeps equivalent samples but invalidates same-size replacements and never resurrects an old point', async () => {
    await render();
    await open();
    clickMark(1);
    await render(<TableSelectionAction selection={{ ...selection }} />);
    expect(details()!.textContent).toContain('A6');
    for (const change of [
      { sourceRow: () => 99 },
      { heading: () => 'Changed' },
      { value: () => '5' },
    ]) {
      await render(
        <TableSelectionAction selection={{ ...selection, ...change }} />,
      );
      expect(dialog()).toBeNull();
      await render();
      await open();
      expect(add()).toBeNull();
      clickMark(1);
    }
    target = { ...target, scope: 'another' };
    await render();
    expect(dialog()).toBeNull();
    await open();
    expect(add()).toBeNull();
  });

  it('drops the old point when only the preview truncation flag changes', async () => {
    await render();
    await open();
    clickMark(2);
    await render(
      <TableSelectionAction
        selection={{ ...selection, previewTruncated: true }}
      />,
    );
    expect(dialog()).toBeNull();
    await open();
    expect(add()).toBeNull();
    expect(dialog()!.textContent).toContain('File preview truncated');
  });

  it('distinguishes an empty dimension from a literal dash without substituting the draft value', async () => {
    await render(
      <TableSelectionAction
        selection={{
          ...selection,
          value: (_, c) => (c === 2 ? '' : c === 0 ? '5' : '—'),
        }}
      />,
    );
    await open();
    clickMark(0);
    expect(details()!.querySelector('[role=status]')!.textContent).toContain(
      '(blank)',
    );
    expect(
      Array.from(details()!.querySelectorAll('dd'), (cell) => cell.textContent),
    ).toEqual(['(blank)', '5', '—']);
    await act(async () => add()!.click());
    const [[tag]] = draft.mock.calls[0]!;
    expect(
      JSON.parse(tag.serialized.slice(tag.serialized.indexOf('{'))).rows,
    ).toEqual([{ row: 7, values: ['', '5'] }]);
  });

  it('passes the original editor guard through drawer close', async () => {
    const reveal = vi.fn();
    target.reveal = reveal;
    await render(
      <TableSelectionAction selection={selection} onAdded={vi.fn()} />,
    );
    await open();
    clickMark(0);
    await act(async () => add()!.click());
    await vi.waitFor(() => expect(reveal).toHaveBeenCalledOnce());
    const [focus] = reveal.mock.calls[0]!;
    const original = target.editor.current!;
    focus();
    expect(original.focus).toHaveBeenCalledOnce();
    target.editor.current = { ...original, focus: vi.fn() };
    focus();
    expect(original.focus).toHaveBeenCalledOnce();
    expect(target.editor.current.focus).not.toHaveBeenCalled();
  });

  it.each(['editor', 'owner', 'visibility'])(
    'cancels delayed handoff on %s loss while closing',
    async (lost) => {
      const reveal = vi.fn(),
        onAdded = vi.fn();
      let current = true;
      target.isCurrent = () => current;
      target.reveal = reveal;
      await render(
        <TableSelectionAction selection={selection} onAdded={onAdded} />,
      );
      await open();
      clickMark(1);
      const closed = vi.fn();
      dialog()!.addEventListener('focusScope.autoFocusOnUnmount', closed);
      act(() => add()!.click());
      expect(draft).toHaveBeenCalledOnce();
      expect(closed).not.toHaveBeenCalled();
      if (lost === 'editor') target.editor.current = null;
      if (lost === 'owner') current = false;
      if (lost === 'visibility') host.hidden = true;
      await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
      expect(reveal).not.toHaveBeenCalled();
      expect(onAdded).not.toHaveBeenCalled();
    },
  );

  it('keeps the original message and escaped raw text, handing focus back only after close', async () => {
    const onAdded = vi.fn();
    const raw = '!@team <b>`$';
    await render(
      <div data-message-row-key="row-7">
        <TableSelectionAction
          selection={{
            ...selection,
            source: 'Markdown',
            value: (i, c) => (c === 2 ? raw : selection.value(i, c)),
          }}
          onAdded={onAdded}
        />
      </div>,
    );
    await open();
    clickMark(1);
    expect(details()!.querySelector('b')).toBeNull();
    await act(async () => {
      add()!.click();
    });
    const [[tag]] = draft.mock.calls[0]!;
    expect(tag.serialized).not.toMatch(/[@<>`!$]/);
    expect(
      JSON.parse(tag.serialized.slice(tag.serialized.indexOf('{'))),
    ).toMatchObject({
      messageRow: 'row-7',
      rowBasis: 'original body, 1-based',
      rows: [{ row: 6, values: [raw, '-2'] }],
    });
    await vi.waitFor(() => expect(onAdded).toHaveBeenCalledOnce());
    expect(dialog()).toBeNull();
    const editor = target.editor.current!;
    target.editor.current = null;
    onAdded.mock.calls[0]![0]();
    expect(editor.focus).not.toHaveBeenCalled();
  });

  it.each([' /clear', ' !pwd', 'shell', 'missing', 'stale', 'hidden'])(
    'rejects %s at activation',
    async (mode) => {
      let current = true;
      target.isCurrent = () => current;
      await render();
      await open();
      clickMark(0);
      const editor = target.editor.current!;
      editor.isShellMode = () => mode === 'shell';
      editor.getText = () => mode;
      if (mode === 'missing') target.editor.current = null;
      current = mode !== 'stale';
      await act(async () => {
        if (mode === 'hidden') host.hidden = true;
        add()!.click();
      });
      expect(draft).not.toHaveBeenCalled();
      expect(editor.focus).not.toHaveBeenCalled();
      if (current && !host.hidden)
        expect(details()!.textContent).toContain('Switch to a message draft');
    },
  );

  it('does not invent a dimension for a single-column filter or inspect beyond 20 columns', async () => {
    await render(
      <TableSelectionAction
        selection={{ ...selection, filtered: true, columns: [0] }}
      />,
    );
    await open();
    clickMark(2);
    expect(details()!.textContent).toContain('A2');
    expect(add()).toBeNull();
    await render(
      <TableSelectionAction
        selection={{
          ...selection,
          columns: Array.from({ length: 21 }, (_, i) => i),
          value: (_, c) => (c === 20 ? 'private' : '1'),
        }}
      />,
    );
    await open();
    clickMark(0);
    expect(details()!.querySelectorAll('dd')).toHaveLength(20);
    expect(details()!.textContent).not.toContain('private');
  });

  it('rejects a chart point after its shadow host is detached', async () => {
    const outer = document.createElement('div');
    document.body.append(outer);
    outer.attachShadow({ mode: 'open' }).append(host);
    try {
      await render();
      await open();
      clickMark(1);
      await act(async () => {
        outer.remove();
        add()!.click();
      });
      expect(draft).not.toHaveBeenCalled();
      expect(dialog()).not.toBeNull();
      expect(details()!.textContent).toContain(
        'This point is no longer available to add.',
      );
    } finally {
      outer.remove();
    }
  });

  it('checks a shadow host synchronously before the portaled action can escape a hidden pane', async () => {
    const outer = document.createElement('div');
    document.body.append(outer);
    outer.attachShadow({ mode: 'open' }).append(host);
    try {
      await render();
      await open();
      clickMark(1);
      await act(async () => {
        outer.setAttribute('inert', '');
        add()!.click();
      });
      expect(draft).not.toHaveBeenCalled();
      expect(dialog()).toBeNull();
    } finally {
      outer.remove();
    }
  });
});

describe('table chart', () => {
  it('reads only on demand, keeps duplicate labels and uses a real zero baseline', async () => {
    const value = vi.fn(selection.value);
    await render(<TableSelectionAction selection={{ ...selection, value }} />);
    expect(value).not.toHaveBeenCalled();
    await open();
    expect(marks()).toEqual([
      ['0', '7'],
      ['1', '6'],
      ['2', '2'],
      ['3', '4'],
    ]);
    expect(dialog()!.querySelectorAll('bdi[title="East"]')).toHaveLength(4);
    const bars = [...dialog()!.querySelectorAll('rect')];
    expect(
      bars.map((b) => [b.getAttribute('y'), b.getAttribute('height')]),
    ).toEqual([
      ['27.5%', '22.5%'],
      ['50%', '45%'],
      ['50%', '0%'],
      ['5%', '45%'],
    ]);
    const [dimension, measure] = dialog()!.querySelectorAll('select');
    expect([...dimension!.options].map((o) => o.text)).toEqual([
      'C · Team',
      'E · Delta',
    ]);
    expect(measure!.value).toBe('0');
    act(() =>
      dialog()!
        .querySelector<HTMLButtonElement>('button[aria-pressed=false]')!
        .click(),
    );
    choose(measure!, '4');
    choose(dimension!, '0');
    expect(marks()).toEqual([
      ['0', '7'],
      ['2', '2'],
      ['3', '4'],
    ]);
    expect(dialog()!.querySelectorAll('svg circle')).toHaveLength(3);
    expect(dialog()!.querySelectorAll('svg line[x1]')).toHaveLength(1);
    expect(dialog()!.textContent).toContain('Missing or invalid: 1 / 4');
    expect(dialog()!.querySelector('bdi[title="-2"]')).not.toBeNull();
    expect(value).toHaveBeenCalledTimes(12);
    expect(draft).not.toHaveBeenCalled();
  });

  it('inspects a directly rendered chart without offering an unwired add action', async () => {
    await render(<TableChart selection={selection} />);
    const mark = host.querySelector('svg [data-selection-index="1"]')!;
    act(() => {
      mark.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(
      host.querySelector('[data-web-shell-chart-point-details]'),
    ).not.toBeNull();
    expect(host.querySelector('[data-web-shell-chart-point-add]')).toBeNull();
  });

  it('invalidates a direct chart point when a same-size sample changes', async () => {
    await render(<TableChart selection={selection} />);
    act(() => {
      host
        .querySelector('svg [data-selection-index="1"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(
      host.querySelector('[data-web-shell-chart-point-details]'),
    ).not.toBeNull();
    await render(
      <TableChart
        selection={{
          ...selection,
          sourceRow: (i) => [70, 60, 20, 40][i]!,
        }}
      />,
    );
    expect(
      host.querySelector('[data-web-shell-chart-point-details]'),
    ).toBeNull();
  });

  it('uses a zero baseline for all-positive values', async () => {
    await render(
      <TableChart
        selection={{
          source: 'CSV',
          path: 'positive.csv',
          columns: [0, 1],
          rowCount: 2,
          heading: (c) => ['Label', 'Amount'][c]!,
          sourceRow: (i) => i + 2,
          value: (i, c) => (c === 0 ? ['A', 'B'][i]! : ['2', '4'][i]!),
        }}
      />,
    );
    expect(host.querySelector('svg line[x2="100%"]')!.getAttribute('y1')).toBe(
      '95%',
    );
    const bars = [...host.querySelectorAll('rect')];
    expect(
      bars.map((b) => [b.getAttribute('y'), b.getAttribute('height')]),
    ).toEqual([
      ['50%', '45%'],
      ['5%', '90%'],
    ]);
  });

  it('discloses column-only omissions even when no rows are omitted', async () => {
    await render(
      <TableChart
        selection={{
          ...selection,
          rowCount: 2,
          columns: Array.from({ length: 23 }, (_, i) => i),
          heading: (c) => `H${c}`,
          value: (i, c) => String(c + i + 1),
        }}
      />,
    );
    expect(host.textContent).toContain('First 2 × 20');
    expect(host.textContent).toContain('Omitted: 0 rows, 3 columns');
  });

  it('defaults to the numeric column with the most valid values', async () => {
    await render(
      <TableChart
        selection={{
          ...selection,
          columns: [0, 1],
          rowCount: 2,
          heading: (c) => ['Partial', 'Complete'][c]!,
          sourceRow: (i) => i + 1,
          value: (i, c) =>
            c === 0 ? (i === 0 ? '1' : 'missing') : String(i + 2),
        }}
      />,
    );
    const [, measure] = host.querySelectorAll('select');
    expect(measure!.value).toBe('1');
    expect(host.querySelectorAll('svg [data-selection-index]')).toHaveLength(2);
  });

  it('discloses both caps and preview truncation even without a numeric column', async () => {
    await render(
      <TableChart
        selection={{
          ...selection,
          previewTruncated: true,
          filtered: true,
          rowCount: 123,
          columns: Array.from({ length: 23 }, (_, i) => i),
          sourceRow: (i) => i + 2,
          heading: () => '',
          value: (i, c) => (i >= 100 || c >= 20 ? '7' : '007'),
        }}
      />,
    );
    for (const text of [
      'Filtered rows 123 × 23',
      'First 100 × 20',
      '23 rows, 3 columns',
      'File preview truncated',
      'No usable numbers',
    ])
      expect(host.textContent).toContain(text);
    expect(host.querySelector('svg')).toBeNull();
  });

  it('uses text for untrusted inputs and renders zero without a non-finite coordinate', async () => {
    const unsafe = '<img src=x onerror=alert(1)>';
    await render(
      <TableChart
        selection={{
          ...selection,
          path: unsafe,
          heading: () => unsafe,
          value: (_, c) => (c === 0 ? '0' : unsafe),
        }}
      />,
    );
    expect(host.textContent).toContain(unsafe);
    expect(host.querySelector('img,script')).toBeNull();
    expect(host.querySelector('svg')!.outerHTML).not.toMatch(/NaN|Infinity/);
    expect(host.querySelectorAll('rect[height="0%"]')).toHaveLength(4);
    for (const locale of WEB_SHELL_LANGUAGES)
      expect(Object.keys(chartMessages[locale])).toEqual(
        Object.keys(chartMessages.en),
      );
  });

  it('requires a multi-row and multi-column selection or nonempty filter, never XLSX or static renders', async () => {
    for (const s of [
      undefined,
      { ...selection, rowCount: 1 },
      { ...selection, columns: [0] },
      { ...selection, filtered: true, rowCount: 0 },
      { ...selection, source: 'XLSX' as const },
    ]) {
      await render(<TableSelectionAction selection={s} />);
      expect(trigger()).toBeNull();
    }
    for (const mode of ['document', 'readonly'] as const) {
      await render(
        <TranscriptRenderModeProvider value={mode}>
          <TableSelectionAction selection={selection} />
        </TranscriptRenderModeProvider>,
      );
      expect(trigger()).toBeNull();
    }
    await render(
      <TableSelectionAction
        selection={{ ...selection, filtered: true, rowCount: 1, columns: [0] }}
      />,
    );
    await open();
    expect(marks()).toEqual([['0', '7']]);
  });

  it('rejects stale clicks and drops a portal on owner, selection or visibility loss', async () => {
    let current = false;
    target.isCurrent = () => current;
    await render();
    act(() => trigger()!.click());
    expect(dialog()).toBeNull();
    current = true;
    await render();
    expect(dialog()).toBeNull();
    await open();
    current = false;
    await render();
    expect(dialog()).toBeNull();
    current = true;
    await render();
    expect(dialog()).toBeNull();
    await open();
    target = { ...target, scope: 'other' };
    await render();
    expect(dialog()).toBeNull();
    await open();
    await render(<TableSelectionAction />);
    expect(dialog()).toBeNull();
    await render();
    await open();
    await act(async () => {
      host.hidden = true;
    });
    expect(dialog()).toBeNull();
    act(() => trigger()!.click());
    expect(dialog()).toBeNull();
    host.hidden = false;
    await render();
    expect(dialog()).toBeNull();
    await open();
    await act(async () => {
      host.dataset.paneHidden = '';
    });
    expect(dialog()).toBeNull();
    delete host.dataset.paneHidden;
    await open();
    await act(async () => {
      host.setAttribute('inert', '');
    });
    expect(dialog()).toBeNull();
    host.removeAttribute('inert');
    await render();
    expect(dialog()).toBeNull();
    await open();
    await act(async () => {
      host.style.display = 'none';
    });
    expect(dialog()).toBeNull();
    host.style.display = '';
    await open();
    target = { ...target, enabled: false };
    await render();
    expect(dialog()).toBeNull();
  });

  it.each([false, true])(
    'keeps a Markdown selection through a portaled control click and Escape (dock: %s)',
    async (dock) => {
      if (dock)
        target.analysis = {
          Panel: TableAnalysisPanel,
          destination: portal,
          dismiss: { current: undefined },
        };
      await render(
        <MarkdownSourceContext.Provider
          value={{ path: 'sales.md', version: 'v2' }}
        >
          <EnhancedMarkdownTable>
            <thead>
              <tr>
                <th>Team</th>
                <th>Sales</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>East</td>
                <td>2</td>
              </tr>
              <tr>
                <td>East</td>
                <td>1</td>
              </tr>
            </tbody>
          </EnhancedMarkdownTable>
        </MarkdownSourceContext.Provider>,
      );
      expect(trigger()).toBeNull();
      const grid = host.querySelector('[aria-description]')!;
      for (const key of ['Enter', 'ArrowDown', 'ArrowRight'])
        act(() => {
          grid.dispatchEvent(
            new KeyboardEvent('keydown', {
              key,
              shiftKey: key !== 'Enter',
              bubbles: true,
            }),
          );
        });
      await open();
      expect(dialog()!.textContent).toContain('sales.md');
      act(() => {
        dialog()!
          .querySelector('select')!
          .dispatchEvent(
            new MouseEvent('mousedown', { bubbles: true, composed: true }),
          );
      });
      expect(marks()).toHaveLength(2);
      if (dock) {
        await act(async () =>
          dialog()!
            .querySelector<HTMLButtonElement>('[data-web-shell-analysis-open]')!
            .click(),
        );
        act(() => {
          document.body.dispatchEvent(
            new MouseEvent('mousedown', { bubbles: true, composed: true }),
          );
        });
        expect(marks()).toHaveLength(2);
      }
      await act(async () => {
        (dock
          ? portal.querySelector('[data-web-shell-analysis-close]')!
          : document
        ).dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(dialog()).toBeNull();
      expect(trigger()).not.toBeNull();
      await expectFocus(trigger());
      expect(draft).not.toHaveBeenCalled();
    },
  );

  it('keeps fullscreen open and restores chart trigger focus on Escape', async () => {
    await render(
      <MarkdownSourceContext.Provider
        value={{ path: 'sales.md', version: 'v2' }}
      >
        <EnhancedMarkdownTable>
          <thead>
            <tr>
              <th>Team</th>
              <th>Sales</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>East</td>
              <td>2</td>
            </tr>
            <tr>
              <td>East</td>
              <td>1</td>
            </tr>
          </tbody>
        </EnhancedMarkdownTable>
      </MarkdownSourceContext.Provider>,
    );
    act(() =>
      host
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')!
        .click(),
    );
    expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
    const grid = portal.querySelector<HTMLElement>('[aria-description]')!;
    for (const key of ['Enter', 'ArrowDown', 'ArrowRight']) {
      act(() => {
        grid.dispatchEvent(
          new KeyboardEvent('keydown', {
            key,
            shiftKey: key !== 'Enter',
            bubbles: true,
          }),
        );
      });
    }
    const fullscreenTrigger = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-table-chart-trigger]',
    )!;
    expect(fullscreenTrigger).not.toBeNull();
    act(() => {
      fullscreenTrigger.focus();
      fullscreenTrigger.click();
    });
    expect(
      portal.querySelector('[data-web-shell-table-chart-dialog]'),
    ).not.toBeNull();
    expect(portal.querySelectorAll('[role="dialog"]')).toHaveLength(2);
    await pressEscape();
    expect(
      portal.querySelector('[data-web-shell-table-chart-dialog]'),
    ).toBeNull();
    expect(
      portal.querySelector('button[aria-label="Exit fullscreen"]'),
    ).not.toBeNull();
    await expectFocus(fullscreenTrigger);
  });

  it('registers and releases the interaction blocker while the chart is open', async () => {
    const release = vi.fn();
    const register = vi.fn(() => release);
    await render(
      <InteractionBlockContext.Provider value={register}>
        <TableSelectionAction selection={selection} />
      </InteractionBlockContext.Provider>,
    );
    expect(register).not.toHaveBeenCalled();
    await open();
    expect(register).toHaveBeenCalledTimes(1);
    await pressEscape();
    expect(dialog()).toBeNull();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('samples once on open and keeps its observer across parent rerenders', async () => {
    const value = vi.fn(selection.value);
    const observe = vi.spyOn(MutationObserver.prototype, 'observe');
    const content = () => (
      <TableSelectionAction selection={{ ...selection, value }} />
    );
    const rerender = async () => {
      target = { ...target, isCurrent: () => true };
      await render(content());
    };
    await rerender();
    expect(value).not.toHaveBeenCalled();
    await open();
    const sampled = value.mock.calls.length;
    const observed = observe.mock.calls.length;
    expect(sampled).toBeGreaterThan(0);
    await rerender();
    await rerender();
    expect(dialog()).not.toBeNull();
    expect(value).toHaveBeenCalledTimes(sampled);
    expect(observe).toHaveBeenCalledTimes(observed);
  });

  it('wraps Tab focus inside a shadow-root portal', async () => {
    const shadowHost = document.createElement('div');
    document.body.append(shadowHost);
    const shadowRoot = shadowHost.attachShadow({ mode: 'open' });
    const shadowPortal = document.createElement('div');
    shadowRoot.append(shadowPortal);
    const originalPortal = portal;
    portal = shadowPortal;
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(
      function (this: HTMLElement) {
        if (
          !this.matches('a[href], button, input, select, textarea, [tabindex]')
        )
          return [] as unknown as DOMRectList;
        return [
          {
            x: 0,
            y: 0,
            width: 1,
            height: 1,
            top: 0,
            right: 1,
            bottom: 1,
            left: 0,
            toJSON: () => ({}),
          },
        ] as unknown as DOMRectList;
      },
    );
    try {
      await render(
        <TableSelectionAction selection={selection} />,
        shadowPortal,
      );
      await open();
      const panel = dialog()!;
      expect(panel.getRootNode()).toBe(shadowRoot);
      const tabbables = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'a[href], button, input, select, textarea, [tabindex]',
        ),
      ).filter((el) => el.tabIndex >= 0 && !el.matches(':disabled'));
      const first = tabbables[0]!;
      const last = tabbables[tabbables.length - 1]!;
      expect(first).not.toBe(last);
      act(() => last.focus());
      expect(shadowRoot.activeElement).toBe(last);
      const forward = new KeyboardEvent('keydown', {
        key: 'Tab',
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        last.dispatchEvent(forward);
      });
      expect(forward.defaultPrevented).toBe(true);
      expect(shadowRoot.activeElement).toBe(first);
      const backward = new KeyboardEvent('keydown', {
        key: 'Tab',
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        first.dispatchEvent(backward);
      });
      expect(backward.defaultPrevented).toBe(true);
      expect(shadowRoot.activeElement).toBe(last);
    } finally {
      portal = originalPortal;
      shadowHost.remove();
    }
  });

  it('closes when checkVisibility reports the trigger hidden', async () => {
    await render();
    const button = trigger()!;
    let visible = true;
    Object.defineProperty(button, 'checkVisibility', {
      configurable: true,
      value: () => visible,
    });
    await open();
    visible = false;
    await act(async () => {
      host.style.opacity = '0.9';
    });
    expect(dialog()).toBeNull();
  });

  it('drops a range if an in-place preview update removes its anchor', async () => {
    const preview = (data: string) => (
      <DelimitedTablePreview workspacePath="sales.csv" previewContent={data} />
    );
    await render(preview('City,Sales\nEast,8\nWest,3'));
    act(() =>
      host
        .querySelector<HTMLElement>('tr[data-index="1"] td[data-col="1"]')!
        .click(),
    );
    act(() => {
      host
        .querySelector('tr[data-index="0"] td[data-col="0"]')!
        .dispatchEvent(
          new MouseEvent('click', { bubbles: true, shiftKey: true }),
        );
    });
    await open();
    expect(marks()).toHaveLength(2);
    await render(preview('City,Sales\nEast,8'));
    expect(dialog()).toBeNull();
    expect(trigger()).toBeNull();
  });

  it('drops a range if an in-place preview update removes its column anchor', async () => {
    const preview = (data: string) => (
      <DelimitedTablePreview workspacePath="sales.csv" previewContent={data} />
    );
    await render(preview('City,Sales,Extra\nEast,8,3\nWest,3,4'));
    act(() =>
      host
        .querySelector<HTMLElement>('tr[data-index="1"] td[data-col="2"]')!
        .click(),
    );
    act(() => {
      host
        .querySelector('tr[data-index="0"] td[data-col="1"]')!
        .dispatchEvent(
          new MouseEvent('click', { bubbles: true, shiftKey: true }),
        );
    });
    await open();
    expect(marks()).toHaveLength(2);
    await render(preview('City,Sales\nEast,8\nWest,3'));
    expect(dialog()).toBeNull();
    expect(trigger()).toBeNull();
  });

  it('closes an open filtered chart when in-place preview content changes shape-preservingly', async () => {
    const preview = (data: string) => (
      <DelimitedTablePreview workspacePath="sales.tsv" previewContent={data} />
    );
    await render(
      preview('City\tSales\tFlag\nEast\t8\tok\nNorth\t1\tprivate\nWest\t3\tok'),
    );
    const input = host.querySelector('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'ok');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await open();
    act(() =>
      dialog()!
        .querySelector<HTMLButtonElement>('[data-web-shell-chart-point="0"]')!
        .click(),
    );
    expect(
      dialog()!.querySelector('[data-web-shell-chart-point-details]'),
    ).not.toBeNull();
    await render(
      preview('City\tSales\tFlag\nEast\t8\tok\nNorth\t1\tprivate\nWest\t3\tok'),
    );
    expect(
      dialog()!.querySelector('[data-web-shell-chart-point-details]'),
    ).not.toBeNull();
    await render(
      preview('City\tSales\tFlag\nEast\t9\tok\nNorth\t1\tprivate\nWest\t4\tok'),
    );
    expect(dialog()).toBeNull();
    expect(trigger()).not.toBeNull();
    await open();
    expect(
      dialog()!.querySelector('[data-web-shell-chart-point-add]'),
    ).toBeNull();
  });

  it('closes an open Markdown chart when rows change shape-preservingly', async () => {
    const markdown = (values: [string, string][]) => (
      <MarkdownSourceContext.Provider
        value={{ path: 'sales.md', version: 'v2' }}
      >
        <EnhancedMarkdownTable>
          <thead>
            <tr>
              <th>Team</th>
              <th>Sales</th>
            </tr>
          </thead>
          <tbody>
            {values.map(([team, sales], i) => (
              <tr key={i}>
                <td>{team}</td>
                <td>{sales}</td>
              </tr>
            ))}
          </tbody>
        </EnhancedMarkdownTable>
      </MarkdownSourceContext.Provider>
    );
    await render(
      markdown([
        ['East', '8'],
        ['West', '3'],
      ]),
    );
    const grid = host.querySelector('[aria-description]')!;
    for (const key of ['Enter', 'ArrowDown', 'ArrowRight'])
      act(() => {
        grid.dispatchEvent(
          new KeyboardEvent('keydown', {
            key,
            shiftKey: key !== 'Enter',
            bubbles: true,
          }),
        );
      });
    await open();
    act(() =>
      dialog()!
        .querySelector<HTMLButtonElement>('[data-web-shell-chart-point="0"]')!
        .click(),
    );
    expect(
      dialog()!.querySelector('[data-web-shell-chart-point-details]'),
    ).not.toBeNull();
    await render(
      markdown([
        ['East', '8'],
        ['West', '3'],
      ]),
    );
    expect(
      dialog()!.querySelector('[data-web-shell-chart-point-details]'),
    ).not.toBeNull();
    await render(
      markdown([
        ['East', '9'],
        ['West', '4'],
      ]),
    );
    expect(dialog()).toBeNull();
    expect(trigger()).not.toBeNull();
    await open();
    expect(
      dialog()!.querySelector('[data-web-shell-chart-point-add]'),
    ).toBeNull();
  });

  it('plots sorted filtered TSV records and closes on filter invalidation', async () => {
    await render(
      <DelimitedTablePreview
        workspacePath="sales.tsv"
        previewContent={
          'City\tSales\tFlag\nEast\t8\tok\nNorth\t1\tprivate\nWest\t3\tok'
        }
      />,
    );
    act(() =>
      host
        .querySelector<HTMLButtonElement>('[aria-label="Sort by Sales"]')!
        .click(),
    );
    expect(trigger()).toBeNull();
    const search = (text: string) => {
      const input = host.querySelector('input')!;
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, text);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    search('ok');
    await open();
    expect(dialog()!.textContent).toContain('TSV sales.tsv');
    expect(marks()).toEqual([
      ['0', '4'],
      ['1', '2'],
    ]);
    act(() =>
      dialog()!
        .querySelector<HTMLButtonElement>('button[aria-pressed=false]')!
        .click(),
    );
    expect(dialog()!.querySelectorAll('svg circle')).toHaveLength(2);
    search('East');
    expect(dialog()).toBeNull();
    expect(trigger()).not.toBeNull();
    await open();
    expect(
      dialog()!.querySelector<HTMLButtonElement>('button[aria-pressed=true]')!
        .textContent,
    ).toBe('Bar');
    expect(marks()).toEqual([['0', '2']]);
    search('West');
    expect(dialog()).toBeNull();
    expect(trigger()).not.toBeNull();
    await open();
    expect(marks()).toEqual([['0', '4']]);
    await pressEscape();
    search('missing');
    expect(dialog()).toBeNull();
    expect(trigger()).toBeNull();
  });

  it('remounts when a non-empty filter, sort, filter list, columns or row count changes', async () => {
    const base: TableSelection = {
      ...selection,
      filtered: true,
      search: 'East',
    };
    const content = (patch: Partial<TableSelection>) => (
      <TableSelectionAction selection={{ ...base, ...patch }} />
    );
    await render(content({}));
    await open();
    for (const patch of [
      { search: 'West' },
      { search: 'West', sort: 'A asc' },
      { search: 'West', sort: 'A asc', filters: ['A: X'] },
      {
        search: 'West',
        sort: 'A asc',
        filters: ['A: X'],
        columns: [0, 1],
      },
      {
        search: 'West',
        sort: 'A asc',
        filters: ['A: X'],
        columns: [0, 1],
        rowCount: 3,
      },
    ] satisfies Partial<TableSelection>[]) {
      await render(content(patch));
      expect(dialog()).toBeNull();
      expect(trigger()).not.toBeNull();
      await open();
    }
  });
});
