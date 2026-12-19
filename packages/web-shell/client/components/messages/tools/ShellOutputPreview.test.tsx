// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../../../adapters/types';
import { I18nProvider, type WebShellLanguage } from '../../../i18n';
import { ShellOutputPreview } from './ShellOutputPreview';
import { writeClipboardText } from '../../../utils/clipboard';

vi.mock('../../../utils/clipboard', () => ({
  writeClipboardText: vi.fn().mockResolvedValue(undefined),
}));
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
const command = 'printf "ok"';
function render(
  rawOutput: unknown,
  status: ACPToolCall['status'] = 'completed',
  language: WebShellLanguage = 'en',
  overrides: Partial<ACPToolCall> = {},
) {
  act(() =>
    root.render(
      <I18nProvider language={language}>
        <ShellOutputPreview
          tool={{
            callId: 'id',
            toolName: 'Shell',
            status,
            args: { command },
            rawOutput,
            ...overrides,
          }}
        />
      </I18nProvider>,
    ),
  );
}
function toggle() {
  act(() => container.querySelector('button')!.click());
}
const result = {
  type: 'shell_result',
  version: 1,
  text: 'legacy',
  output: 'ok',
  directory: '/',
  exitCode: 1,
  signal: null,
  pid: null,
  error: null,
  outcome: 'completed',
  notices: [],
  truncated: false,
  outputFiles: [],
};

it('keeps only three meaningful escaped lines and defers the full output and command', () => {
  const text = 'first\n\x1b[31mred\x1b[0m\r\n\t\n<img>\r\nlast\u202e\n\x1b[0m';
  render(text);
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['red', '<img>', 'last\\u202e']);
  expect(container.querySelector('img, pre')).toBeNull();
  expect(container.textContent).not.toContain(command);
  toggle();
  expect(container.textContent).toContain('first');
  expect(container.textContent).toContain(command);
  expect(container.querySelector('pre span[style]')).not.toBeNull();
  toggle();
  expect(container.querySelector('pre')).toBeNull();
});
it('bounds a megabyte line after escaping without splitting emoji', () => {
  render('hidden\n' + 'x'.repeat(1_000_000) + '🙂'.repeat(160) + 'END');
  expect(container.querySelector('[dir="ltr"]')?.textContent).toBe(
    '…' + '🙂'.repeat(156) + 'END',
  );
  expect(container.textContent).not.toContain('hidden');
  render('\u0007'.repeat(5000) + 'END');
  expect(container.querySelector('[dir="ltr"]')?.textContent).toHaveLength(160);
});
it('does not leak an ANSI sequence cut by the tail window boundary', () => {
  render('a'.repeat(100) + '\x1b[31m' + '\n' + 'b'.repeat(4093));
  const lines = [...container.querySelectorAll('[dir="ltr"]')].map(
    (el) => el.textContent,
  );
  expect(lines).toEqual(['…' + 'b'.repeat(159)]);
});
it('does not leak a long CSI parameter run cut by the tail window boundary', () => {
  render(
    'P'.repeat(1000) + '\x1b[' + '0;'.repeat(200) + '31m\n' + 'C'.repeat(4090),
  );
  const lines = [...container.querySelectorAll('[dir="ltr"]')].map(
    (el) => el.textContent,
  );
  expect(lines).toEqual(['…' + 'C'.repeat(159)]);
});
it('does not leak a CSI parameter run longer than the tail window', () => {
  render(
    'P'.repeat(100) + '\x1b[' + '0;'.repeat(3000) + '31m\n' + 'C'.repeat(3000),
  );
  const lines = [...container.querySelectorAll('[dir="ltr"]')].map(
    (el) => el.textContent,
  );
  expect(lines).toEqual(['…' + 'C'.repeat(159)]);
});
it('skips an unterminated CSI sequence crossing the tail window boundary', () => {
  render(
    'P'.repeat(100) +
      '\x1b[' +
      '0;'.repeat(600) +
      '31' +
      '\n' +
      'D'.repeat(4000),
  );
  const lines = [...container.querySelectorAll('[dir="ltr"]')].map(
    (el) => el.textContent,
  );
  expect(lines).toEqual(['…' + 'D'.repeat(159)]);
});
it('does not leak a CSI sequence when the tail window starts at its bracket', () => {
  render('a'.repeat(100) + '\x1b[' + '31m\n' + 'b'.repeat(4091));
  const lines = [...container.querySelectorAll('[dir="ltr"]')].map(
    (el) => el.textContent,
  );
  expect(lines).toEqual(['…' + 'b'.repeat(159)]);
});
it.each([
  ['non-SGR CSI', '\x1b[2J'],
  ['private-mode CSI', '\x1b[?25l'],
  ['CSI cursor final', '\x1b[31H'],
  ['two-character escape', '\x1b7'],
  ['three-character escape', '\x1b(B'],
  ['C1 CSI', '\x9b2J'],
])('does not leak a %s cut by the tail window boundary', (_, sequence) => {
  render('P'.repeat(100) + sequence + '\n' + 'C'.repeat(4094));
  const lines = [...container.querySelectorAll('[dir="ltr"]')].map(
    (el) => el.textContent,
  );
  expect(lines).toEqual(['…' + 'C'.repeat(159)]);
});
it('does not leak an OSC title cut inside its payload', () => {
  render('P'.repeat(100) + '\x1b]0;mytitle\x07' + '\n' + 'C'.repeat(4090));
  const lines = [...container.querySelectorAll('[dir="ltr"]')].map(
    (el) => el.textContent,
  );
  expect(lines).toEqual(['…' + 'C'.repeat(159)]);
});
it('strips complete CSI, OSC, DCS and two-/three-character escapes', () => {
  render('before\n\x1b[2J\x1b]0;mytitle\x07\x1b7\x1b(Bok');
  const lines = [...container.querySelectorAll('[dir="ltr"]')].map(
    (el) => el.textContent,
  );
  expect(lines).toEqual(['before', 'ok']);
  render('before\n\x1bPdcs\x07still\x1b\\\x9dtitle\x9cok');
  const lines2 = [...container.querySelectorAll('[dir="ltr"]')].map(
    (el) => el.textContent,
  );
  expect(lines2).toEqual(['before', 'ok']);
});
it('keeps the over-cap backward scan bounded', () => {
  const text = '0'.repeat(4_000_000);
  const spy = vi.spyOn(String.prototype, 'charCodeAt');
  let calls = 0;
  try {
    render(text);
  } finally {
    calls = spy.mock.calls.length;
    spy.mockRestore();
  }
  expect(calls).toBeLessThan(100_000);
  expect(container.textContent).toContain('No preview available');
});
it('does not split a surrogate pair in a live frame tail', () => {
  render(
    {
      ansiOutput: [
        [{ text: 'a' + '\u{1F642}' + '\n' + 'y'.repeat(4089) }],
        [{ text: 'tail' }],
      ],
    },
    'in_progress',
  );
  const nodes = [...container.querySelectorAll('[dir="ltr"]')];
  expect(nodes.map((el) => el.textContent)).toEqual([
    '…' + 'y'.repeat(159),
    'tail',
  ]);
  for (const node of nodes) {
    const value = node.textContent ?? '';
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const low = value.charCodeAt(i + 1);
        expect(low).toBeGreaterThanOrEqual(0xdc00);
        expect(low).toBeLessThanOrEqual(0xdfff);
        i++;
      } else {
        expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
      }
    }
  }
});
it('drops a lone low surrogate at the joined live tail start', () => {
  render(
    {
      ansiOutput: [
        [
          { text: 'a'.repeat(100) + '\uD83D' },
          {
            text:
              '\uDE42' +
              'x'.repeat(10) +
              '\n' +
              'two' +
              '\n' +
              'z'.repeat(4080),
          },
        ],
      ],
    },
    'in_progress',
  );
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['…xxxxxxxxxx', 'two', '…' + 'z'.repeat(159)]);
});
it('drops consecutive leading lone low surrogates in a live tail', () => {
  render(
    { ansiOutput: [[{ text: '\uDE41' }, { text: '\uDE42ok' }]] },
    'in_progress',
  );
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['ok']);
});
it('drops a lone high surrogate at the joined live tail start', () => {
  render(
    {
      ansiOutput: [
        [
          { text: '\uD83D' },
          { text: 'x'.repeat(100) + '\uDE42' + 'ok\n' + 'y'.repeat(4092) },
        ],
      ],
    },
    'in_progress',
  );
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['…ok', '…' + 'y'.repeat(159)]);
});
it('keeps a valid surrogate pair at the joined live tail start', () => {
  render(
    { ansiOutput: [[{ text: '\uD83D' }, { text: '\uDE42ok' }]] },
    'in_progress',
  );
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['\u{1F642}ok']);
});
it('does not split a surrogate pair at the tail window boundary', () => {
  render('Z'.repeat(100) + '\u{1F642}' + '\n' + 'B'.repeat(4094));
  const nodes = [...container.querySelectorAll('[dir="ltr"]')];
  expect(nodes.map((el) => el.textContent)).toEqual(['…' + 'B'.repeat(159)]);
  for (const node of nodes) {
    const value = node.textContent ?? '';
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const low = value.charCodeAt(i + 1);
        expect(low).toBeGreaterThanOrEqual(0xdc00);
        expect(low).toBeLessThanOrEqual(0xdfff);
        i++;
      } else {
        expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
      }
    }
  }
});
it('splits lines on Unicode line separators', () => {
  render('A\u2028B\u2029C\nD\nE');
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['C', 'D', 'E']);
});
it('replaces live frames without traversing the whole token array', () => {
  const tokens = Array.from({ length: 10000 }, () => ({ text: '' }));
  Object.defineProperty(tokens, 0, {
    get() {
      throw Error('visited prefix');
    },
  });
  render(
    { ansiOutput: [tokens, [{ text: 'one' }, { text: ' two' }], []] },
    'in_progress',
  );
  expect(container.textContent).toContain('one two');
  render({ ansiOutput: [[{ text: 'replacement' }]] }, 'in_progress');
  expect(container.textContent).toContain('replacement');
  expect(container.textContent).not.toContain('one two');
  render({ ...result, output: 'final' });
  expect(container.textContent).toContain('final');
  expect(container.textContent).not.toContain('replacement');
});
it('uses outcome, not code or legacy footer text, and escapes structured diagnostics', () => {
  render({ ...result, output: 'Error: log\nExit Code: 42' });
  expect(container.textContent).toContain('Completed');
  expect(container.textContent).toContain('Exit code: 1');
  expect(container.textContent).not.toContain('Exited with code');
  render({
    ...result,
    exitCode: 7,
    outcome: 'failed',
    error: 'bad\u0007',
    truncated: true,
  });
  expect(container.textContent).toContain('Exited with code 7');
  expect(container.textContent).toContain('bad\\u0007');
  expect(container.textContent).toContain('Output preview truncated');
  expect(container.textContent).not.toContain('legacy');
  toggle();
  expect(container.textContent).toContain('bad\\u0007');
});
it.each(['cancelled', 'timed_out'])(
  'suppresses synthetic zero on %s',
  (outcome) => {
    render({ ...result, outcome, exitCode: 0 });
    expect(container.textContent).not.toContain('Exit code');
    expect(container.textContent).not.toContain('Succeeded');
  },
);
it('distinguishes missing, waiting and recorded empty results', () => {
  render(undefined);
  expect(container.textContent).toContain('Output is unavailable');
  render(undefined, 'pending');
  expect(container.textContent).toContain('Waiting for output');
  render('');
  expect(container.textContent).toContain('No output');
});
it('does not claim an empty result when only the tail is blank or the version is unknown', () => {
  render('prefix' + '\n'.repeat(5000));
  expect(container.textContent).toContain('No preview available');
  render({ type: 'shell_result', version: 2, data: 'future' });
  expect(container.textContent).toContain('No preview available');
  expect(container.textContent).not.toContain('future');
  toggle();
  expect(container.textContent).toContain('future');
});
it('copies the command separately even when already embedded in legacy output', async () => {
  render(`Command: ${command}\nOutput: ok`);
  toggle();
  const button = container.querySelector<HTMLButtonElement>(
    'button:not([aria-expanded])',
  )!;
  expect(button.querySelector('.lucide-copy')).not.toBeNull();
  expect(button.querySelector('.lucide-check')).toBeNull();
  await act(async () => button.click());
  expect(writeClipboardText).toHaveBeenCalledWith(command);
  expect(button.querySelector('.lucide-check')).not.toBeNull();
  expect(button.querySelector('.lucide-copy')).toBeNull();
});
it.each([
  ['en', 'View command and output', 'Hide details', 'No preview available'],
  ['zh-CN', '查看命令和输出', '收起详情', '暂无可预览内容'],
  ['zh-TW', '檢視命令和輸出', '收合詳情', '暫無可預覽內容'],
  [
    'ru',
    'Показать команду и вывод',
    'Скрыть подробности',
    'Предпросмотр недоступен',
  ],
  ['ar', 'عرض الأمر والمخرجات', 'إخفاء التفاصيل', 'المعاينة غير متاحة'],
] as const)('labels the disclosure in %s', (lang, show, hide, unavailable) => {
  render(
    { ansiOutput: [[{ text: 'not a snapshot' }]], extra: true },
    'in_progress',
    lang,
  );
  expect(container.textContent).toContain(unavailable);
  expect(container.textContent).not.toContain('not a snapshot');
  expect(container.querySelector('button')?.textContent).toBe(show);
  toggle();
  expect(container.querySelector('[aria-expanded="true"]')?.textContent).toBe(
    hide,
  );
});
it('does not cut a control escape in half at the 160-character cap', () => {
  render('A' + '\u0007'.repeat(100));
  const line = container.querySelector('[dir="ltr"]')?.textContent ?? '';
  expect(line).toMatch(/^…(?:\\u0007)+$/);
  expect(line.length).toBeLessThanOrEqual(160);
});
it('marks a tail-window cut line with an ellipsis even when the fragment is short', () => {
  render('A'.repeat(5000) + '\n' + 'b'.repeat(4000) + '\n' + 'c');
  const rows = [...container.querySelectorAll('[dir="ltr"]')].map(
    (el) => el.textContent ?? '',
  );
  expect(rows.map((row) => row.length)).toEqual([94, 160, 1]);
  expect(rows[0]).toBe('…' + 'A'.repeat(93));
});
it('marks a live-tail cut line with an ellipsis even when the fragment is short', () => {
  render(
    {
      ansiOutput: [
        [{ text: 'A'.repeat(5000) + '\n' + 'b'.repeat(4000) + '\n' + 'c' }],
      ],
    },
    'in_progress',
  );
  const rows = [...container.querySelectorAll('[dir="ltr"]')].map(
    (el) => el.textContent ?? '',
  );
  expect(rows.map((row) => row.length)).toEqual([94, 160, 1]);
  expect(rows[0]).toBe('…' + 'A'.repeat(93));
});
it.each([
  ['malformed line', { ansiOutput: [null] }],
  ['malformed token', { ansiOutput: [[null]] }],
  ['non-string token text', { ansiOutput: [[{ text: 42 }]] }],
])('degrades %s to the waiting label', (_, rawOutput) => {
  render(rawOutput, 'in_progress');
  expect(container.textContent).toContain('Waiting for output');
  expect(container.querySelector('[dir="ltr"]')).toBeNull();
});
it('unmounts the preview header and tail while desktop details are expanded', () => {
  render('ok');
  expect(container.querySelectorAll('div[dir="ltr"]')).toHaveLength(1);
  expect(
    container.querySelectorAll('[class*="expandedCardHeader"]'),
  ).toHaveLength(1);
  toggle();
  expect(container.querySelectorAll('div[dir="ltr"]')).toHaveLength(0);
  expect(
    container.querySelectorAll('[class*="expandedCardHeader"]'),
  ).toHaveLength(1);
  toggle();
  expect(container.querySelectorAll('div[dir="ltr"]')).toHaveLength(1);
  expect(
    container.querySelectorAll('[class*="expandedCardHeader"]'),
  ).toHaveLength(1);
});
it.each([
  { name: 'signal', rawOutput: { ...result, exitCode: 0, signal: 9 } },
  { name: 'error', rawOutput: { ...result, exitCode: 0, error: 'bad' } },
  {
    name: 'failed status',
    rawOutput: { ...result, exitCode: 0 },
    status: 'failed' as const,
  },
  {
    name: 'cancelled',
    rawOutput: { ...result, exitCode: 0 },
    overrides: { wasCancelled: true },
  },
])(
  'omits the preview exit code on $name',
  ({ rawOutput, status, overrides }) => {
    render(rawOutput, status, 'en', overrides);
    expect(container.textContent).not.toContain('Exit code');
  },
);
it('renders the preview signal row only for non-zero signals', () => {
  render({ ...result, signal: 15 });
  expect(container.textContent).toContain('Signal: 15');
  render({ ...result, signal: 0 });
  expect(container.textContent).not.toContain('Signal');
});
it.each([
  ['OSC with BEL', '\x1b]0;', '\x07'],
  ['DCS with ST', '\x1bP', '\x1b\\'],
  ['C1 OSC with BEL', '\x9d', '\x07'],
  ['SOS with ST', '\x1bX', '\x1b\\'],
  ['PM with ST', '\x1b^', '\x1b\\'],
  ['APC with ST', '\x1b_', '\x1b\\'],
  ['C1 DCS with ST', '\x90', '\x9c'],
  ['C1 SOS with ST', '\x98', '\x9c'],
  ['C1 PM with ST', '\x9e', '\x9c'],
  ['C1 APC with ST', '\x9f', '\x9c'],
])(
  'drops an over-cap %s payload whose opener is beyond the lookback window',
  (_, opener, terminator) => {
    render(
      'P'.repeat(100) +
        opener +
        'A'.repeat(20000) +
        terminator +
        '\n' +
        'C'.repeat(4000),
    );
    const lines = [...container.querySelectorAll('[dir="ltr"]')].map(
      (el) => el.textContent,
    );
    expect(lines).toEqual(['…' + 'C'.repeat(159)]);
  },
);
it('fails closed on an unterminated over-cap string control', () => {
  render('P'.repeat(100) + '\x1b]0;' + 'A'.repeat(20000));
  expect(container.textContent).toContain('No preview available');
  expect(container.querySelector('[dir="ltr"]')).toBeNull();
});
it('does not mark the next line when the cut line is whitespace only', () => {
  const text =
    'A'.repeat(100) +
    ' '.repeat(100) +
    '\n' +
    'bbbbbbbbbb' +
    '\n' +
    'c'.repeat(4034);
  render(text);
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['bbbbbbbbbb', '…' + 'c'.repeat(159)]);
  render({ ansiOutput: [[{ text }]] }, 'in_progress');
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['bbbbbbbbbb', '…' + 'c'.repeat(159)]);
});
it('does not resume inside an OSC payload that contains a CSI opener', () => {
  render(
    'P'.repeat(100) + '\x1b]0;title \x1b[' + '0'.repeat(4100) + 'hello\x07',
  );
  expect(container.textContent).toContain('No preview available');
  expect(container.querySelector('[dir="ltr"]')).toBeNull();
  render(
    'P'.repeat(100) + '\x1b]0;title \x9b' + '0'.repeat(4100) + 'hello\x07',
  );
  expect(container.textContent).toContain('No preview available');
  expect(container.querySelector('[dir="ltr"]')).toBeNull();
});
it('skips a DCS payload with an inner OSC and BEL through its ST terminator', () => {
  render(
    '\x1bP' +
      'x'.repeat(100) +
      '\x1b]' +
      'y'.repeat(100) +
      '\x07' +
      'z'.repeat(4000) +
      '\x9c' +
      'TAIL',
  );
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['TAIL']);
});
it('does not consume a final-range byte after an over-cap body-byte run', () => {
  render(' '.repeat(13000) + 'WORLD');
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['…WORLD']);
  render('0'.repeat(13000) + 'END');
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['…END']);
  render('\x1b]0;' + ' '.repeat(13000) + 'TITLE');
  expect(container.textContent).toContain('No preview available');
  expect(container.textContent).not.toContain('TITLE');
});
it('does not leak an escape sequence cut by the live tail token boundary', () => {
  render(
    {
      ansiOutput: [
        [
          {
            text: 'P'.repeat(100) + '\x1b[31m' + '\n' + 'C'.repeat(4092),
          },
        ],
      ],
    },
    'in_progress',
  );
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['…' + 'C'.repeat(159)]);
});
it('keeps the leading ellipsis when the live token budget runs out mid-line', () => {
  render(
    {
      ansiOutput: [
        [{ text: 'head' }],
        [
          ...Array.from({ length: 400 }, () => ({ text: 'a' })),
          ...Array.from({ length: 400 }, () => ({ text: '' })),
        ],
      ],
    },
    'in_progress',
  );
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['…' + 'a'.repeat(112)]);
});
it('stops at a line boundary when no newline budget remains', () => {
  render(
    {
      ansiOutput: [
        [{ text: 'HEAD' }],
        [
          { text: 'TAIL' },
          ...Array.from({ length: 510 }, () => ({ text: '' })),
        ],
      ],
    },
    'in_progress',
  );
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['TAIL']);
});
it('does not splice an older token after a live low-surrogate cut', () => {
  render(
    {
      ansiOutput: [
        [
          { text: 'Z' },
          {
            text: 'a'.repeat(100) + '\uD83D\uDE42' + '\n' + 'b'.repeat(4094),
          },
        ],
      ],
    },
    'in_progress',
  );
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['…' + 'b'.repeat(159)]);
});
it('does not mark a complete line when the cut aligns with a line break', () => {
  render('A'.repeat(100) + '\n' + '\n'.repeat(4090) + 'short');
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['short']);
});
it('does not mark lines after an escape-only dropped prefix', () => {
  render('\x1b[0m'.repeat(1100) + 'A'.repeat(20));
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['A'.repeat(20)]);
});
it('shows the first error line instead of the tail', () => {
  render({ ...result, error: '\nfirst error line\nsecond error line' });
  expect(container.textContent).toContain('first error line');
  expect(container.textContent).not.toContain('second error line');
});
it('resolves a spanning string control after an earlier complete one', () => {
  render(
    '\x1b]0;first\x07' +
      'P'.repeat(100) +
      '\x1b]0;' +
      'A'.repeat(20000) +
      '\x07' +
      '\n' +
      'C'.repeat(4000),
  );
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['…' + 'C'.repeat(159)]);
});
it('skips unrelated CSI escapes while resolving a distant string control', () => {
  const text = '\x1b]0;title\x07' + '\x1b[m'.repeat(50_000) + 'TAIL';
  const spy = vi.spyOn(String.prototype, 'charCodeAt');
  let calls = 0;
  try {
    render(text);
  } finally {
    calls = spy.mock.calls.length;
    spy.mockRestore();
  }
  expect(calls).toBeLessThan(60_000);
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['…TAIL']);
});
it('drops over-cap OSC and DCS payloads in live frames', () => {
  render(
    {
      ansiOutput: [
        [
          {
            text:
              'P'.repeat(100) +
              '\x1b]0;' +
              'A'.repeat(20000) +
              '\x07' +
              '\n' +
              'C'.repeat(4000),
          },
        ],
      ],
    },
    'in_progress',
  );
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['…' + 'C'.repeat(159)]);
  render(
    {
      ansiOutput: [
        [
          {
            text:
              'P'.repeat(100) +
              '\x1b]0;' +
              'A'.repeat(5000) +
              '\x07' +
              '\n' +
              'C'.repeat(100),
          },
        ],
      ],
    },
    'in_progress',
  );
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['C'.repeat(100)]);
  render(
    {
      ansiOutput: [
        [
          {
            text:
              'P'.repeat(100) +
              '\x1bP' +
              'A'.repeat(5000) +
              '\x1b\\' +
              '\n' +
              'C'.repeat(100),
          },
        ],
      ],
    },
    'in_progress',
  );
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['C'.repeat(100)]);
});
it('recovers a live CSI cut at the token boundary', () => {
  render(
    {
      ansiOutput: [
        [
          {
            text: 'A'.repeat(100) + '\x1b[31m' + 'ok\n' + 'b'.repeat(4090),
          },
        ],
      ],
    },
    'in_progress',
  );
  expect(
    [...container.querySelectorAll('[dir="ltr"]')].map((el) => el.textContent),
  ).toEqual(['…ok', '…' + 'b'.repeat(159)]);
});
