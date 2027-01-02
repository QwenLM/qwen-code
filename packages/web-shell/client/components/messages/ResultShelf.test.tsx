// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { parseDataResult } from './data-result';
import { ResultShelf } from './ResultShelf';
import { AcpResultShelf } from './AcpResultShelf';
import type { ACPToolCall } from '../../adapters/types';
import { ToolDetailsContext } from './tools/ToolDetailsContext';
import {
  createToolRevealStore,
  ToolRevealProvider,
} from '../../toolRevealContext';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';

it('pairs only authorized SQL with its own occurrence and clears withdrawn data', () => {
  const list = {
    current: {
      scrollToMessage: jump.mockReturnValue(true),
      scrollToBottom: vi.fn(),
    },
  };
  function tool(callId: string, displaySql?: string): ACPToolCall {
    const text =
      'data-result/v1 ' +
      JSON.stringify({
        columns: [{ name: 'n', type: 'int' }],
        rows: [[1]],
        truncated: false,
        source: 'same',
        displaySql,
      });
    return {
      callId,
      toolName: 'query',
      args: { sql: 'secret' },
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text } }],
    };
  }
  const reveal = createToolRevealStore();
  function show(tools: ACPToolCall[], sessionId = 'session') {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ToolRevealProvider store={reveal}>
            <AcpResultShelf
              sessionId={sessionId}
              list={list}
              messages={[{ id: 'msg', role: 'tool_group', tools }]}
            />
          </ToolRevealProvider>
        </I18nProvider>,
      ),
    );
  }
  const one = tool('a', 'select 1');
  const two = tool('b', 'select 2');
  show([
    one,
    two,
    tool('c'),
    tool('', 'secret'),
    tool('dup', 'secret'),
    { ...tool('d'), wasCancelled: true, subTools: [tool('dup')] },
    { ...tool('lazy', 'secret'), toolDetailsRevision: 1 },
  ]);
  click(host.querySelector('summary')!);
  expect(host.querySelectorAll('li')).toHaveLength(3);
  expect(
    [...host.querySelectorAll('code')].map((el) => el.textContent),
  ).toEqual(['select 1', 'select 2']);
  expect(host.textContent).not.toContain('secret');
  expect(host.querySelector('summary')!.textContent).toContain(
    'Analysis history',
  );
  click(
    [...host.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === 'Session results',
    )!,
  );
  expect(host.querySelector('summary')!.textContent).toContain(
    'Session results',
  );
  click(
    [...host.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === 'Analysis history',
    )!,
  );
  expect(host.querySelector('summary')!.textContent).toContain(
    'Analysis history',
  );
  click(
    host.querySelectorAll<HTMLButtonElement>('button[aria-label^="Jump"]')[1],
  );
  expect(jump).toHaveBeenCalledWith('msg', 'b');
  expect(reveal.consume(() => true)).toBe('b');
  show([one, { ...two, wasCancelled: true }]);
  expect(reveal.consume(() => true)).toBeUndefined();
  expect(host.textContent).not.toContain('select 2');
  click(host.querySelector('summary')!);
  click(host.querySelector<HTMLButtonElement>('button[aria-label^="Jump"]')!);
  expect(reveal.consume(() => true)).toBe('a');
  show([tool('a', 'select 1')]);
  expect(reveal.consume(() => true)).toBe('a');
  show([tool('a', 'select 3')]);
  expect(reveal.consume(() => true)).toBeUndefined();
  click(host.querySelector('summary')!);
  click(host.querySelector<HTMLButtonElement>('button[aria-label^="Jump"]')!);
  expect(reveal.consume(() => true)).toBe('a');
  click(host.querySelector('summary')!);
  show([tool('a', 'select 3')], 'other');
  expect(reveal.consume(() => true)).toBeUndefined();
  expect(host.querySelector('details')?.open).toBe(false);
  expect(host.textContent).not.toContain('select 1');
  show([]);
  expect(host.childNodes).toHaveLength(0);
  const loader = vi.fn();
  const shelf = (
    <AcpResultShelf
      sessionId="s"
      list={list}
      messages={[{ id: 'msg', role: 'tool_group', tools: [one] }]}
    />
  );
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ToolDetailsContext.Provider value={loader}>
          {shelf}
        </ToolDetailsContext.Provider>
      </I18nProvider>,
    ),
  );
  expect(host.childNodes).toHaveLength(0);
  expect(loader).not.toHaveBeenCalled();
  act(() =>
    root.render(
      <I18nProvider language="en">
        <TranscriptRenderModeProvider value="document">
          {shelf}
        </TranscriptRenderModeProvider>
      </I18nProvider>,
    ),
  );
  expect(host.childNodes).toHaveLength(0);
});

function entry(id: string, sessionId = 's') {
  const first = id === 'a';
  const result = parseDataResult(
    'data-result/v1 ' +
      JSON.stringify({
        resultId: 'shared',
        source: id,
        columns: ['key', 'qty', 'qty'].map((name) => ({ name, type: 'int' })),
        rows: first
          ? [
              [1, 2, 3],
              [null, 1, 1],
            ]
          : [
              [4, 1, 6],
              [5, 2, 7],
            ],
        truncated: first,
        ...(first ? { totalRows: 9 } : {}),
      }),
  )!;
  return { id, sessionId, result };
}
const a = entry('a');
const b = entry('b');
const c = entry('c');
const jump = vi.fn();
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement('div');
  root = createRoot(host);
  jump.mockClear();
});
afterEach(() => act(() => root.unmount()));
function render(entries = [a, b, c], sessionId = 's', syncing = false) {
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ResultShelf
          sessionId={sessionId}
          entries={entries}
          onJump={jump}
          syncing={syncing}
        />
      </I18nProvider>,
    ),
  );
}
const checks = () =>
  host.querySelectorAll<HTMLInputElement>('input[type=checkbox]');

it('uses one list in transcript order without pin, rename or comparison controls', () => {
  render();
  click(host.querySelectorAll<HTMLButtonElement>('li button')[2]);
  rename('local');
  click(checks()[0]);
  click(checks()[1]);
  click(host.querySelector('button')!);
  expect(host.querySelectorAll('li')).toHaveLength(3);
  expect(host.querySelector('input,select')).toBeNull();
  expect(host.textContent).not.toContain('local');
  expect(host.querySelector('li')?.textContent).toContain('#1 a');
  click(host.querySelector<HTMLButtonElement>('li button')!);
  expect(jump).toHaveBeenCalledWith('a');
  click(host.querySelector('button')!);
  expect(host.querySelector('li')?.textContent).toContain('#2 local');
});
function click(el: HTMLElement) {
  act(() => el.click());
}
function select(i: number, value: string) {
  act(() => {
    const el = host.querySelectorAll('select')[i];
    el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
function rename(value: string) {
  act(() => {
    const input = host.querySelector('input:not([type=checkbox])')!;
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('filters foreign and ambiguous occurrences, pins stably and jumps by occurrence, not provider ID', () => {
  render([a, b, c, c, entry('private', 'other')]);
  expect(checks()).toHaveLength(2);
  expect(host.textContent).not.toContain('private');
  click(host.querySelectorAll('li button')[2]);
  expect(host.querySelector('li')?.textContent).toContain('#2 b');
  rename(' Revised ');
  expect(host.querySelector('li')?.textContent).toContain('#2 Revised');
  click(host.querySelectorAll('li button')[1]);
  expect(jump).toHaveBeenCalledWith('b');
  rename('  ');
  expect(host.querySelector('li')?.textContent).toContain('#2 b');
  click(host.querySelectorAll('li button')[0]);
  expect(host.querySelector('li')?.textContent).toContain('#1 a');
});

it('requires both keys, reports preview scope, and only compares explicitly mapped fields', () => {
  render();
  expect(host.textContent).toContain('Rows shown: 2 / 9 · Truncated');
  expect(host.textContent).toContain('Total unknown');
  click(checks()[0]);
  click(checks()[1]);
  expect(checks()[2].disabled).toBe(true);
  expect(host.querySelector('select')?.value).toBe('');
  select(0, '0');
  expect(host.querySelector('[role=status]')).toBeNull();
  select(1, '1');
  expect(host.textContent).toContain('Matched keys: 1');
  expect(host.textContent).not.toContain('Changed:');
  expect(host.textContent).toContain('Empty keys skipped: 1');
  expect(host.textContent).toContain('Only here (1)');
  expect(host.querySelector('p > bdi')?.textContent).toBe('2');
  select(2, '0');
  expect(host.textContent).toContain('Changed: 1');
  expect(host.textContent).toContain('A · #2 qty (int): 2');
  expect(host.textContent).toContain('B · #1 key (int): 4');
  expect(
    host
      .querySelectorAll('select')[3]
      .querySelector<HTMLOptionElement>('option[value="0"]')?.disabled,
  ).toBe(true);
  select(0, '2');
  expect(host.textContent).not.toContain('Changed:');
  click(checks()[1]);
  expect(host.querySelector('select')).toBeNull();
});

it('keeps equal replays but forgets only the replaced result and its mappings', () => {
  render();
  click(host.querySelectorAll('li button')[2]);
  rename('keep');
  click(host.querySelectorAll('li button')[2]);
  rename('old');
  click(checks()[0]);
  click(checks()[1]);
  select(0, '0');
  select(1, '1');
  select(2, '0');
  render([
    {
      ...a,
      result: {
        ...a.result,
        columns: a.result.columns.map(({ name, type }) => ({ type, name })),
      },
    },
    entry('b'),
    { ...c, result: { ...c.result, revision: '2' } },
  ]);
  expect(host.textContent).toContain('Changed: 1');
  expect(host.textContent).toContain('old');
  render([
    {
      ...a,
      result: {
        ...a.result,
        rows: [
          [9, 2, 3],
          [null, 1, 1],
        ],
      },
    },
    b,
    c,
  ]);
  expect(host.textContent).not.toContain('old');
  expect(host.querySelector('li')?.textContent).toContain('#2 keep');
  expect([...checks()].map((box) => box.checked)).toEqual([true, false, false]);
  expect(host.querySelector('select')).toBeNull();
  click(checks()[1]);
  expect(host.querySelector('select')?.value).toBe('');
});

it('keeps v2 preferences across equivalent metadata replay and shows metadata in history', () => {
  const result = parseDataResult(
    'data-result/v2 ' +
      JSON.stringify({
        columns: [{ name: 'key', type: 'int' }],
        rows: [[1]],
        truncated: false,
        source: 'v2',
        displaySql: 'SELECT 1',
        execution: {
          status: 'success',
          durationMs: 10,
          timestamp: '2026-12-28T10:15:30Z',
          engine: 'DB',
        },
      }),
  )!;
  render([{ id: 'v2', sessionId: 's', result }]);
  rename('keep');
  const reordered = parseDataResult(
    'data-result/v2 ' +
      JSON.stringify({
        execution: {
          engine: 'DB',
          timestamp: '2026-12-28T10:15:30Z',
          durationMs: 10,
          status: 'success',
        },
        displaySql: 'SELECT 1',
        source: 'v2',
        truncated: false,
        rows: [[1]],
        columns: [{ type: 'int', name: 'key' }],
      }),
  )!;
  render([{ id: 'v2', sessionId: 's', result: reordered }]);
  expect(host.textContent).toContain('keep');
  click(
    [...host.querySelectorAll('button')].find(
      (button) => button.textContent === 'Analysis history',
    )!,
  );
  expect(host.textContent).toContain('Status: Succeeded');
  expect(host.textContent).toContain('Engine: DB');
  expect(host.querySelector('time')?.getAttribute('datetime')).toBe(
    '2026-12-28T10:15:30Z',
  );
  expect(host.textContent).not.toContain('Draft explanation request');
  click(
    [...host.querySelectorAll('button')].find(
      (button) => button.textContent === 'Session results',
    )!,
  );
  expect(host.textContent).toContain('keep');
});

it('revalidates an open comparison when replay replaces only one result', () => {
  render([a, b]);
  rename('keep');
  click(checks()[0]);
  click(checks()[1]);
  select(0, '0');
  select(1, '1');
  select(2, '0');
  render([], 's', true);
  expect(host.childNodes).toHaveLength(0);
  render([a, { ...b, result: { ...b.result, rows: [[1, 2, 3]] } }]);
  expect(host.textContent).toContain('keep');
  expect([...checks()].map((box) => box.checked)).toEqual([true, false]);
  click(checks()[1]);
  expect([...host.querySelectorAll('select')].map((el) => el.value)).toEqual([
    '',
    '',
  ]);
});

it('drops withdrawn state, switches sessions even with reused IDs and renders an empty state', () => {
  render();
  rename('private');
  click(host.querySelector<HTMLButtonElement>('li button')!);
  click(checks()[0]);
  click(checks()[1]);
  select(0, '0');
  select(1, '1');
  select(2, '0');
  render([b]);
  expect(host.textContent).not.toContain('private');
  expect(host.querySelector('select')).toBeNull();
  render();
  expect(checks()[0].checked).toBe(false);
  expect(host.textContent).not.toContain('private');
  expect(host.textContent).not.toContain('Unpin');
  rename('secret');
  render([entry('a', 'other'), entry('b', 'other')], 'other');
  expect(host.textContent).not.toContain('secret');
  expect(checks()[1].checked).toBe(false);
  render([]);
  expect(host.textContent).toContain('No results');
});

it('keeps comparison keys and mappings across history toggles', () => {
  render();
  click(checks()[0]);
  click(checks()[1]);
  select(0, '0');
  select(1, '1');
  select(2, '0');
  expect(host.textContent).toContain('Changed: 1');
  click(host.querySelector('button')!);
  expect(host.querySelector('select')).toBeNull();
  click(host.querySelector('button')!);
  expect(
    [...host.querySelectorAll<HTMLSelectElement>('select')].map(
      (element) => element.value,
    ),
  ).toEqual(['0', '1', '0', '']);
  expect(host.textContent).toContain('Changed: 1');
});

it('hides the comparison hint when it cannot be acted on', () => {
  render([a]);
  expect(host.textContent).not.toContain('Select two results');
  render([a, b]);
  expect(host.textContent).toContain('Select two results');
  click(checks()[0]);
  expect(host.textContent).toContain('Select two results');
  click(checks()[1]);
  expect(host.textContent).not.toContain('Select two results');
});

it('clears comparison mappings when a selected result is replaced in place', () => {
  render();
  click(checks()[0]);
  click(checks()[1]);
  select(0, '0');
  select(1, '1');
  select(2, '0');
  expect(host.textContent).toContain('Changed: 1');
  render([
    a,
    {
      ...b,
      result: {
        ...b.result,
        columns: b.result.columns.map((column, index) =>
          index === 0 ? { ...column, name: 'price' } : column,
        ),
      },
    },
    c,
  ]);
  expect(host.querySelector('select')).toBeNull();
  click(checks()[1]);
  expect(
    [...host.querySelectorAll<HTMLSelectElement>('select')].map(
      (element) => element.value,
    ),
  ).toEqual(['', '']);
  expect(host.textContent).not.toContain('Changed:');
  click(checks()[1]);
  click(checks()[1]);
  expect(
    [...host.querySelectorAll<HTMLSelectElement>('select')].map(
      (element) => element.value,
    ),
  ).toEqual(['', '']);
});

it('localizes wire tool names in analysis history', () => {
  act(() =>
    root.render(
      <I18nProvider language="zh-CN">
        <ResultShelf
          initialHistory
          sessionId="s"
          entries={[{ ...a, toolName: 'run_shell_command' }]}
          onJump={jump}
        />
      </I18nProvider>,
    ),
  );
  expect(host.querySelector('li')?.textContent).toContain('运行命令');
});

it('resets the disclosure summary when results disappear and return', () => {
  const tool = (callId: string): ACPToolCall => ({
    callId,
    toolName: 'query',
    status: 'completed',
    content: [
      {
        type: 'content',
        content: {
          type: 'text',
          text: 'data-result/v1 {"columns":[{"name":"n","type":"int"}],"rows":[[1]],"truncated":false}',
        },
      },
    ],
  });
  const list = {
    current: {
      scrollToMessage: vi.fn(() => true),
      scrollToBottom: vi.fn(),
    },
  };
  const show = (tools: ACPToolCall[]) =>
    act(() =>
      root.render(
        <I18nProvider language="en">
          <AcpResultShelf
            sessionId="s"
            list={list}
            messages={[{ id: 'msg', role: 'tool_group', tools }]}
          />
        </I18nProvider>,
      ),
    );
  show([tool('a')]);
  click(host.querySelector('summary')!);
  click(
    [...host.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === 'Session results',
    )!,
  );
  expect(host.querySelector('summary')!.textContent).toContain(
    'Session results',
  );
  show([]);
  show([tool('a')]);
  expect(host.querySelector('summary')!.textContent).toContain(
    'Analysis history',
  );
});
