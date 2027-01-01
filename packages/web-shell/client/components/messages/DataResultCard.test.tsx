// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createTranscriptToolCallResultUpdate,
  createTranscriptToolCallStartUpdate,
} from '@qwen-code/acp-bridge/transcriptReplay';
import {
  createDaemonTranscriptState,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
} from '@qwen-code/sdk/daemon';
import { transcriptBlocksToDaemonMessages } from '../../adapters/transcriptToMessages';
import type { ACPToolCall } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import type { WebShellLanguage } from '../../i18n-language';
import { McpAppSessionContext } from '../../mcpAppHostContext';
import {
  TranscriptRenderModeProvider,
  type TranscriptRenderMode,
} from '../../transcriptRenderMode';
import { dataResultMessages } from './data-result-messages';
import { ToolLine } from './ToolGroup';
import { ToolDetailsContext } from './tools/ToolDetailsContext';

const data = {
  columns: [
    { name: 'label', type: 'text' },
    { name: 'items', type: 'int' },
  ],
  rows: [
    ['<img src=x>\u202e', 0],
    ['=1+1', null],
  ],
  totalRows: 17,
  truncated: true,
  resultId: 'r-1',
  source: 'Report',
  revision: '2026',
  displaySql: 'SELECT * FROM orders',
};
const wire = 'data-result/v1 ' + JSON.stringify(data);

function replay(output: string, success = true) {
  const tool = { callId: 'call1', toolName: 'mcp__sample__report' };
  const updates = [
    createTranscriptToolCallStartUpdate({
      ...tool,
      status: 'in_progress',
      args: { limit: 2 },
      metadata: { title: tool.toolName, kind: 'other', locations: [] },
    }),
    createTranscriptToolCallResultUpdate({
      ...tool,
      success,
      resultDisplay: output,
      message: [{ functionResponse: { response: { output } } }],
    }),
  ];
  const state = reduceDaemonTranscriptEvents(
    createDaemonTranscriptState(),
    updates.flatMap((update) =>
      normalizeDaemonEvent({
        v: 1,
        type: 'session_update',
        data: { sessionId: 'test', update },
      }),
    ),
  );
  const [message] = transcriptBlocksToDaemonMessages(state.blocks);
  if (message?.role !== 'tool_group') throw Error('Missing tool group');
  return message.tools[0]!;
}

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

function render(
  tool: ACPToolCall,
  session = 'a',
  mode: TranscriptRenderMode = 'interactive',
  language: WebShellLanguage = 'en',
) {
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <McpAppSessionContext.Provider value={session}>
          <TranscriptRenderModeProvider value={mode}>
            <ToolLine tool={tool} forceExpanded />
          </TranscriptRenderModeProvider>
        </McpAppSessionContext.Provider>
      </I18nProvider>,
    );
  });
}

async function click(label: string) {
  const button = [...host.querySelectorAll('button')].find(
    (b) => b.textContent === label,
  );
  expect(button).toBeTruthy();
  await act(async () => button!.click());
}

it('renders real ACP result and SDK transcript events in expanded generic details, preserving input and wire text', async () => {
  render(replay(wire));
  expect(host.textContent).toContain('limit');
  expect(host.textContent).toContain('Preview');
  expect(host.textContent).toContain('2 / 17');
  expect(host.textContent).toContain('Report');
  expect(host.textContent).toContain('r-1');
  expect(host.textContent).toContain('2026');
  expect(host.querySelector('table img')).toBeNull();
  expect([...host.querySelectorAll('td')].map((n) => n.textContent)).toEqual([
    '<img src=x>\\u202e',
    '0',
    '=1+1',
    'NULL',
  ]);
  expect(host.textContent).not.toContain('SELECT');
  await click('Copy rows');
  expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(
    "label\titems\n<img src=x>\\u202e\t0\n'=1+1\t",
  );
  expect(host.textContent).toContain('Copied');
  await click('Fields');
  await click('Copy fields');
  expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(
    'Field\tType\nlabel\ttext\nitems\tint',
  );
  await click('SQL');
  expect(host.querySelector('[role="region"] pre')?.textContent).toBe(
    data.displaySql,
  );
  await click('Copy SQL');
  expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(
    data.displaySql,
  );
  await click('Original');
  expect(host.querySelector('[role="region"] pre')?.textContent).toBe(
    wire.replace('\u202e', '\\u202e'),
  );
  expect(host.querySelector('[role="region"] a')).toBeNull();
});

it('shows v2 execution metadata in the card labels and shared SQL view', async () => {
  const v2 =
    'data-result/v2 ' +
    JSON.stringify({
      ...data,
      execution: {
        status: 'success',
        durationMs: 2500,
        timestamp: '2026-12-28T10:15:30Z',
        engine: 'DuckDB',
      },
    });
  render(replay(v2));
  expect(host.querySelector('table')).not.toBeNull();
  expect(host.textContent).toContain('Status: Succeeded');
  expect(host.textContent).toContain('Duration: 2.5 sec');
  expect(host.textContent).toContain('Engine: DuckDB');
  await click('SQL');
  expect(host.querySelector('[aria-label="SQL"] code')?.textContent).toBe(
    data.displaySql,
  );
  expect(host.textContent).toContain('Status: Succeeded');
  expect(host.textContent).toContain('Engine: DuckDB');
  expect(host.textContent.match(/Engine: DuckDB/g)).toHaveLength(1);
  expect(host.querySelector('time')?.getAttribute('datetime')).toBe(
    '2026-12-28T10:15:30Z',
  );
});

it('shows v2 execution metadata without displaySql on the card label row', () => {
  const withoutSql = { ...data, displaySql: undefined };
  const v2 =
    'data-result/v2 ' +
    JSON.stringify({
      ...withoutSql,
      execution: {
        status: 'error',
        durationMs: 1250,
        timestamp: '2026-12-28T10:15:30Z',
        engine: 'DuckDB',
      },
    });
  render(replay(v2));
  expect(host.querySelector('table')).not.toBeNull();
  expect(host.textContent).toContain('Status: Failed');
  expect(host.textContent).toContain('Duration: 1.2 sec');
  expect(host.textContent).toContain('Engine: DuckDB');
  expect(host.querySelector('time')?.getAttribute('datetime')).toBe(
    '2026-12-28T10:15:30Z',
  );
  expect(
    [...host.querySelectorAll('button')].some(
      (button) => button.textContent === 'SQL',
    ),
  ).toBe(false);
});

it('keeps the full column name available in fields even when the sticky heading is ellipsized', async () => {
  const name = 'W'.repeat(128);
  render(replay(wire.replace('label', name)));
  expect(host.querySelector('th')?.textContent).toBe(name);
  await click('Fields');
  expect(host.querySelector('td')?.textContent).toBe(name);
});

it('copies the fields grid with the same heading through the button and selection', async () => {
  render(replay(wire));
  await click('Fields');
  await click('Copy fields');
  const expected = 'Field\tType\nlabel\ttext\nitems\tint';
  expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(expected);
  const rows = host.querySelectorAll('tr');
  const start = rows[0]!.querySelector('th bdi')!.firstChild!;
  const end = rows[2]!
    .querySelectorAll('td')[1]!
    .querySelector('bdi')!.firstChild!;
  const range = document.createRange();
  range.setStart(start, 0);
  range.setEnd(end, (end.textContent ?? '').length);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const setData = vi.fn();
  const event = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { setData } });
  rows[0]!.querySelector('th')!.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(setData).toHaveBeenCalledExactlyOnceWith('text/plain', expected);
  selection.removeAllRanges();
});

it('neutralizes native clipboard selections and drops rich HTML', () => {
  render(replay(wire));
  const cell = host.querySelectorAll('td')[2]!;
  const selection = document.getSelection()!;
  selection.selectAllChildren(cell);
  const setData = vi.fn();
  const event = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { setData } });
  cell.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(setData).toHaveBeenCalledExactlyOnceWith('text/plain', "'=1+1");
  selection.removeAllRanges();
});

it.each(['root', 'composed'])(
  'protects a native copy inside a shadow host (%s selection)',
  (mode) => {
    const shadow = document.createElement('div').attachShadow({ mode: 'open' });
    shadow.append(host);
    render(replay(wire));
    const cell = host.querySelectorAll('td')[2]!;
    const text = cell.querySelector('bdi')!.firstChild!;
    const range = document.createRange();
    range.selectNodeContents(text);
    const selection = document.getSelection()!;
    expect(selection.isCollapsed).toBe(true);
    if (mode === 'root') {
      Object.defineProperty(shadow, 'getSelection', {
        value: () => ({
          anchorNode: text,
          focusNode: text,
          isCollapsed: false,
          getComposedRanges: () => [range],
          toString: () => text.textContent,
        }),
      });
    } else {
      vi.spyOn(document, 'getSelection').mockReturnValue({
        isCollapsed: true,
        getComposedRanges: () => [range],
        toString: () => text.textContent,
      } as unknown as Selection);
    }
    try {
      const setData = vi.fn();
      const event = new Event('copy', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: { setData } });
      cell.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(setData).toHaveBeenCalledExactlyOnceWith('text/plain', "'=1+1");
    } finally {
      vi.restoreAllMocks();
    }
  },
);

it('copies selected cells as TSV without splitting on embedded tabs, newlines, or quotes', () => {
  const quoted =
    'data-result/v1 ' +
    JSON.stringify({
      columns: [
        { name: 'code', type: 'text' },
        { name: 'note', type: 'text' },
      ],
      rows: [
        ['01', 'Ja\tne'],
        ['02', 'Char\tles\n"quoted"'],
      ],
      truncated: false,
      totalRows: 2,
    });
  render(replay(quoted));
  const cells = host.querySelectorAll('tbody td');
  const start = cells[0]!.querySelector('bdi')!.firstChild!;
  const end = cells[3]!.querySelector('bdi')!.firstChild!;
  const range = document.createRange();
  range.setStart(start, 0);
  range.setEnd(end, (end.textContent ?? '').length);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const setData = vi.fn();
  const event = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { setData } });
  cells[0]!.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(setData).toHaveBeenCalledExactlyOnceWith(
    'text/plain',
    '01\tJa ne\n02\t"Char les ""quoted"""',
  );
  selection.removeAllRanges();
});

it('keeps partial cell endpoints when copying a selection', () => {
  const plain =
    'data-result/v1 ' +
    JSON.stringify({
      columns: [
        { name: 'code', type: 'text' },
        { name: 'note', type: 'text' },
      ],
      rows: [
        ['01', 'two'],
        ['03', 'four'],
      ],
      truncated: false,
      totalRows: 2,
    });
  render(replay(plain));
  const cells = host.querySelectorAll('tbody td');
  const start = cells[0]!.querySelector('bdi')!.firstChild!;
  const end = cells[3]!.querySelector('bdi')!.firstChild!;
  const range = document.createRange();
  range.setStart(start, 1);
  range.setEnd(end, 2);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const setData = vi.fn();
  const event = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { setData } });
  cells[0]!.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(setData).toHaveBeenCalledExactlyOnceWith(
    'text/plain',
    '1\ttwo\n03\tfo',
  );
  selection.removeAllRanges();
});

it('skips a boundary cell whose endpoint selects no characters', () => {
  const grid =
    'data-result/v1 ' +
    JSON.stringify({
      columns: [
        { name: 'code', type: 'text' },
        { name: 'note', type: 'text' },
      ],
      rows: [
        ['01', 'Ann'],
        ['02', 'Ben'],
        ['03', 'Cam'],
      ],
      truncated: false,
      totalRows: 3,
    });
  render(replay(grid));
  const cells = host.querySelectorAll('tbody td');
  const start = cells[0]!.querySelector('bdi')!.firstChild!;
  const boundary = cells[4]!.querySelector('bdi')!.firstChild!;
  const range = document.createRange();
  range.setStart(start, 0);
  range.setEnd(boundary, 0);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const setData = vi.fn();
  const event = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { setData } });
  cells[0]!.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(setData).toHaveBeenCalledExactlyOnceWith(
    'text/plain',
    '01\tAnn\n02\tBen',
  );
  selection.removeAllRanges();
});

it('keeps an empty cell fully covered by the selection', () => {
  const grid =
    'data-result/v1 ' +
    JSON.stringify({
      columns: [
        { name: 'code', type: 'text' },
        { name: 'note', type: 'text' },
      ],
      rows: [
        ['01', ''],
        ['02', ''],
      ],
      truncated: false,
      totalRows: 2,
    });
  render(replay(grid));
  const tbody = host.querySelector('tbody')!;
  const range = document.createRange();
  range.selectNodeContents(tbody);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const setData = vi.fn();
  const event = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { setData } });
  tbody.querySelector('td')!.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(setData).toHaveBeenCalledExactlyOnceWith('text/plain', '01\t\n02\t');
  selection.removeAllRanges();
});

it('keeps an existing MCP App in control even with a marked text block', () => {
  render({
    ...replay(wire),
    rawOutput: {
      type: 'mcp_app',
      serverName: 'sample',
      resourceUri: 'ui://sample/report',
      html: '<main>App</main>',
      toolResult: { content: [] },
      toolArguments: {},
      fallbackText: 'App output',
    },
  });
  expect(host.querySelector('table')).toBeNull();
  expect(host.textContent).toContain('App output');
});

it('retains plain results for failure, cancellation, mixed content, managed projections and export modes', () => {
  const good = replay(wire);
  for (const candidate of [
    replay(wire, false),
    { ...good, wasCancelled: true },
    { ...good, status: 'in_progress' as const },
    { ...good, content: undefined },
    { ...good, content: [{ type: 'content' as const }] },
    { ...good, rawOutput: 'different display' },
    { ...good, rawOutput: { error: wire } },
    {
      ...good,
      content: [
        {
          type: 'content' as const,
          content: { type: 'text', text: wire, truncated: true },
        },
      ],
    },
    { ...good, content: [...good.content!, ...good.content!] },
    { ...good, toolDetailsRevision: 1 },
    {
      ...good,
      rawOutput: undefined,
      content: [
        { type: 'content' as const, content: { type: 'image', text: wire } },
      ],
    },
  ]) {
    render(candidate);
    expect(host.querySelector('table')).toBeNull();
    expect(host.textContent).toContain('data-result/v1');
  }
  for (const mode of ['readonly', 'document'] as const) {
    render(good, 'a', mode);
    expect(host.querySelector('table')).toBeNull();
    expect(host.textContent).toContain('data-result/v1');
  }
  render(replay(JSON.stringify(data)));
  expect(host.querySelector('table')).toBeNull();
  expect(host.textContent).toContain('totalRows');
});

it('does not interpret managed chat or detail loader content through the ordinary path', () => {
  const tool = replay(wire);
  act(() =>
    root.render(
      <ToolDetailsContext.Provider value={vi.fn()}>
        <ToolLine tool={tool} forceExpanded />
      </ToolDetailsContext.Provider>,
    ),
  );
  expect(host.querySelector('table')).toBeNull();
  expect(host.textContent).toContain('data-result/v1');
});

it('distinguishes zero from unknown, and never recovers SQL from inputs', () => {
  for (const totalRows of [0, undefined]) {
    const text =
      'data-result/v1 ' +
      JSON.stringify({
        columns: data.columns,
        rows: [],
        truncated: false,
        totalRows,
      });
    render({ ...replay(text), args: { query: 'argument only' } });
    expect(host.textContent).toContain(
      totalRows === 0 ? 'All rows shown' : 'Total unknown',
    );
    expect(host.textContent).toContain('No rows to show');
    expect(
      [...host.querySelectorAll('button')].some((b) => b.textContent === 'SQL'),
    ).toBe(false);
  }
});

it('copies only the headings when the empty result table is selected', async () => {
  const text =
    'data-result/v1 ' +
    JSON.stringify({
      columns: data.columns,
      rows: [],
      truncated: false,
      totalRows: 0,
    });
  render(replay(text));
  expect(host.querySelector('tbody td')?.textContent).toBe('No rows to show');
  await click('Copy rows');
  expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(
    'label\titems',
  );
  const table = host.querySelector('table')!;
  const range = document.createRange();
  range.selectNodeContents(table);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const setData = vi.fn();
  const event = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { setData } });
  table.querySelector('thead th')!.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(setData).toHaveBeenCalledExactlyOnceWith('text/plain', 'label\titems');
  selection.removeAllRanges();
});

it('resets view and ignores old clipboard completion on owner and result changes', async () => {
  const old = replay(wire);
  render(old);
  await click('SQL');
  let resolve!: () => void;
  vi.mocked(navigator.clipboard.writeText).mockImplementationOnce(
    () =>
      new Promise<void>((done) => {
        resolve = done;
      }),
  );
  await click('Copy SQL');
  render(old, 'b');
  expect(host.querySelector('table')).not.toBeNull();
  await click('SQL');
  await act(async () => resolve());
  expect(host.textContent).not.toContain('Copied');
  render(replay(wire.replace('orders', 'records')), 'b');
  expect(host.querySelector('table')).not.toBeNull();
  vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(
    Error('denied'),
  );
  await click('Copy rows');
  expect(host.textContent).toContain('Could not copy content');
});

it.each(['en', 'zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const)(
  'renders a complete %s catalog',
  (language) => {
    const messages = dataResultMessages[language];
    expect(Object.keys(messages).sort()).toEqual(
      Object.keys(dataResultMessages.en).sort(),
    );
    render(replay(wire), 'a', 'interactive', language);
    expect(host.textContent).toContain(messages.preview);
    expect(host.textContent).toContain(messages.copyRows);
  },
);
