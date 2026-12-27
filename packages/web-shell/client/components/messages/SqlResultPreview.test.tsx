// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { WebShellLanguage } from '../../i18n-language';
import { writeClipboardText } from '../../utils/clipboard';
import type { DataResult } from './data-result';
import { dataResultMessages } from './data-result-messages';
import { SqlResultPreview } from './SqlResultPreview';

vi.mock('../../utils/clipboard', () => ({ writeClipboardText: vi.fn() }));

const displaySql = "  -- ***\nSELECT\t'<img>', '***';  \n";
const result: DataResult = {
  columns: [{ name: 'id', type: 'text' }],
  rows: [['private row']],
  truncated: true,
  displaySql,
};
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.resetAllMocks();
});

function render(
  data: DataResult,
  onDraft?: (text: string) => void,
  language: WebShellLanguage = 'en',
) {
  act(() =>
    root.render(
      <I18nProvider language={language}>
        <SqlResultPreview result={data} onDraft={onDraft} />
      </I18nProvider>,
    ),
  );
}

async function click(label: string) {
  const button = [...host.querySelectorAll('button')].find(
    (node) => node.textContent === label,
  )!;
  expect(button.type).toBe('button');
  await act(async () => button.click());
}

it('does not reconstruct omitted SQL or offer drafts without a host', () => {
  render(
    { ...result, displaySql: undefined, source: 'SELECT secret' },
    vi.fn(),
  );
  expect(host.childElementCount).toBe(0);
  render(result);
  expect(host.querySelectorAll('button')).toHaveLength(2);
  expect(host.textContent).toContain('Preview');
  expect(host.textContent).toContain('Rows shown: 1');
  expect(host.textContent).toContain('Total unknown');
  expect(host.textContent).not.toContain('private row');
  expect(host.querySelector('img')).toBeNull();
  expect(host.textContent).not.toMatch(/Status:|Duration:|Engine:/);
});

it('shows bounded execution metadata without rendering HTML or direction controls', () => {
  render(
    {
      ...result,
      execution: {
        status: 'success',
        durationMs: 1250,
        timestamp: '2026-12-28T10:15:30Z',
        engine: 'DuckDB\u202e<img src=x>',
      },
    },
    undefined,
    'en',
  );
  expect(host.textContent).toContain('Status: Succeeded');
  expect(host.textContent).toContain(
    'Duration: ' +
      new Intl.NumberFormat('en-US', {
        style: 'unit',
        unit: 'second',
        unitDisplay: 'short',
        maximumFractionDigits: 1,
      }).format(1.25),
  );
  const time = host.querySelector('time')!;
  expect(time.getAttribute('datetime')).toBe('2026-12-28T10:15:30Z');
  expect(time.closest('bdi')).not.toBeNull();
  expect(time.textContent).toBe(
    new Date('2026-12-28T10:15:30Z').toLocaleString('en-US'),
  );
  expect(host.textContent).toContain('Engine: DuckDB\\u202e<img src=x>');
  expect(host.querySelector('img')).toBeNull();
  render(
    {
      ...result,
      execution: { status: 'cancelled', durationMs: 0, engine: 'SQLite' },
    },
    undefined,
    'zh-CN',
  );
  expect(host.textContent).toContain('状态: 已取消');
  expect(host.textContent).toContain('耗时: ');
  expect(host.textContent).toContain('0');
  expect(host.textContent).toContain('引擎: SQLite');
});

it.each(['en', 'zh-CN', 'zh-TW', 'ja', 'ru', 'ar'] as const)(
  'localizes execution metadata labels in %s',
  (language) => {
    render(
      {
        ...result,
        execution: {
          status: 'error',
          durationMs: 500,
          timestamp: '2026-12-28T10:15:30Z',
          engine: 'DB',
        },
      },
      undefined,
      language,
    );
    const messages = dataResultMessages[language];
    expect(host.textContent).toContain(
      `${messages.status}: ${messages.failed}`,
    );
    expect(host.textContent).toContain(`${messages.duration}:`);
    expect(host.textContent).toContain(`${messages.time}:`);
    expect(host.textContent).toContain(`${messages.engine}: DB`);
  },
);

it('reports only supplied facts including zero and escapes untrusted labels', () => {
  render({
    ...result,
    totalRows: 23,
    source: 'sales\u202e',
    revision: 'v3',
    resultId: 'r2',
  });
  for (const text of [
    '1 / 23',
    'Source: sales\\u202e',
    'Revision: v3',
    'ID: r2',
  ])
    expect(host.textContent).toContain(text);
  render({ ...result, rows: [], truncated: false, totalRows: 0 });
  expect(host.textContent).toContain('0 / 0');
  expect(host.textContent).not.toMatch(/Preview|unknown|sales/);
});

it('changes only soft wrap, not literal clipboard text', async () => {
  render(result);
  const code = host.querySelector('pre')!;
  const region = host.querySelector('[role=region]')!;
  expect(region.getAttribute('dir')).toBe('ltr');
  expect(region.getAttribute('tabindex')).toBe('0');
  expect(
    [...host.querySelectorAll('button')]
      .find((button) => button.textContent === 'Wrap lines')
      ?.getAttribute('aria-pressed'),
  ).toBe('true');
  expect(code.classList.contains('whitespace-pre-wrap')).toBe(true);
  await click('Wrap lines');
  expect(code.classList.contains('whitespace-pre')).toBe(true);
  expect(
    [...host.querySelectorAll('button')]
      .find((button) => button.textContent === 'Wrap lines')
      ?.getAttribute('aria-pressed'),
  ).toBe('false');
  expect(code.textContent).toBe(displaySql);
  await click('Copy SQL');
  expect(writeClipboardText).toHaveBeenCalledWith(displaySql);
  expect(host.querySelector('[role=status]')?.textContent).toMatch(/copied/i);
});

it('ignores a second copy while the first clipboard write is pending', async () => {
  const gate = Promise.withResolvers<void>();
  vi.mocked(writeClipboardText).mockReturnValueOnce(gate.promise);
  render(result);
  const copy = [...host.querySelectorAll('button')].find(
    (button) => button.textContent === 'Copy SQL',
  )!;
  act(() => copy.click());
  expect(copy.getAttribute('aria-disabled')).toBe('true');
  act(() => copy.click());
  expect(writeClipboardText).toHaveBeenCalledOnce();
  await act(async () => {
    gate.resolve();
    await gate.promise;
  });
  expect(host.querySelector('[role=status]')?.textContent).toMatch(/copied/i);
});

it('reports failure and resets feedback when the displayed SQL changes', async () => {
  vi.mocked(writeClipboardText).mockRejectedValueOnce(new Error('denied'));
  render(result, undefined, 'zh-CN');
  await click('复制 SQL');
  expect(host.textContent).toContain('无法复制内容');
  render({ ...result, displaySql: 'SELECT 2' }, undefined, 'zh-CN');
  expect(host.querySelector('[role=status]')?.textContent).toBe('');
});

it('only drafts on request, using displayed SQL without rows or source', async () => {
  const draft = vi.fn();
  const data = {
    ...result,
    source: 'sensitive label',
    displaySql: 'SELECT\u001b\u202e ***',
  };
  render(data, draft, 'zh-CN');
  await click('复制 SQL');
  const safe = 'SELECT\\u001b\\u202e ***';
  expect(host.querySelector('code')?.textContent).toBe(safe);
  expect(writeClipboardText).toHaveBeenCalledWith(safe);
  expect(draft).not.toHaveBeenCalled();
  await click('起草解释请求');
  await click('起草修改请求');
  expect(draft.mock.calls).toEqual([
    [`请解释以下 SQL，不要执行：\n\n${safe}`],
    [`请先询问我的修改需求，再建议如何修改以下 SQL，不要执行：\n\n${safe}`],
  ]);
  render(data, undefined, 'zh-CN');
  expect(host.textContent).not.toContain('起草');
});
