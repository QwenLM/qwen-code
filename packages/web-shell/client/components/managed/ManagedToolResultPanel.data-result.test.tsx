// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  TableComposerProvider,
  type TableComposer,
} from '../table-selection/TableSelectionAction';
import { ManagedToolResultContent } from './ManagedToolResultPanel';
import { artifact, result } from './managed-tool-result.test-fixtures';
import type {
  ManagedToolResult,
  ManagedToolResultReader,
  ManagedToolResultResponse,
} from './managed-tool-result-types';

const text =
  'data-result/v1 {"columns":[{"name":"city","type":"text"}],"rows":[["東京"]],"truncated":false,"totalRows":1}\n';
const bytes = new TextEncoder().encode(text);
const stdout = {
  ...artifact,
  media_type: 'application/octet-stream',
  byte_length: bytes.length,
};
const stderr = {
  ...stdout,
  stream_role: 'stderr' as const,
  id: 'stderr',
  byte_length: 0,
};
const preview = {
  text,
  source_start: 0,
  source_end: bytes.length,
  truncated: false,
  stream_id: 'stdout' as const,
};
const success: ManagedToolResult = {
  ...result,
  preview,
  artifacts: [stdout, stderr],
};
const access = { can_read_content: true };
const denied = { can_read_content: false };
let root: Root;
let host: HTMLDivElement;
let reader: ManagedToolResultReader;
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  reader = {
    canDownload: false,
    getResult: vi.fn().mockResolvedValue({ result: success, access }),
    getArtifact: vi.fn(async (_, id) => ({
      artifact: id === stdout.id ? stdout : stderr,
      access,
    })),
    readRange: vi.fn().mockResolvedValue(bytes),
    listArtifacts: vi.fn(),
    downloadArtifact: vi.fn(),
  };
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
async function render(
  sessionId = 'session-1',
  clientId = 'client',
  itemId = 'item-1',
  target?: TableComposer,
) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <TableComposerProvider value={target}>
          <ManagedToolResultContent
            reader={reader}
            sessionId={sessionId}
            clientId={clientId}
            itemId={itemId}
          />
        </TableComposerProvider>
      </I18nProvider>,
    ),
  );
}

it('keeps approved Managed SQL read-only and removes it on denial', async () => {
  const sqlText = text.replace(
    '"totalRows":1',
    '"totalRows":1,"displaySql":"SELECT 1"',
  );
  const body = new TextEncoder().encode(sqlText);
  const file = { ...stdout, byte_length: body.length };
  const item = {
    ...success,
    preview: { ...preview, text: sqlText, source_end: body.length },
    artifacts: [file, stderr],
  };
  vi.mocked(reader.getResult).mockResolvedValue({ result: item, access });
  vi.mocked(reader.getArtifact).mockResolvedValue({ artifact: file, access });
  vi.mocked(reader.readRange).mockResolvedValue(body);
  const insertText = vi.fn();
  const target = {
    scope: 'session-1',
    enabled: true,
    isCurrent: () => true,
    editor: {
      current: {
        insertText,
        addTags: vi.fn(),
        getText: () => '',
        isShellMode: () => false,
        focus: vi.fn(),
      },
    },
  };
  await render('session-1', 'client', 'item-1', target);
  const sql = [...host.querySelectorAll('button')].find(
    (b) => b.textContent === 'SQL',
  )!;
  await act(async () => sql.click());
  expect(host.querySelector('[aria-label="SQL"] code')?.textContent).toBe(
    'SELECT 1',
  );
  expect(host.textContent).not.toMatch(/Draft explanation|Draft change/);
  reader = {
    ...reader,
    getResult: vi.fn().mockResolvedValue({ result: item, access: denied }),
  };
  await render('session-1', 'client', 'item-1', target);
  expect(host.querySelector('[aria-label="SQL"]')).toBeNull();
  expect(
    [...host.querySelectorAll('button')].some((b) => b.textContent === 'SQL'),
  ).toBe(false);
  reader = {
    ...reader,
    getResult: vi.fn().mockResolvedValue({
      result: { ...item, preview: undefined },
      access: denied,
    }),
    getArtifact: vi.fn().mockResolvedValue({ artifact: file, access: denied }),
    readRange: vi.fn(),
  };
  await render('session-1', 'client', 'item-1', target);
  expect(reader.readRange).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain('SELECT 1');
  expect(insertText).not.toHaveBeenCalled();
});

it('shows approved v2 execution metadata read-only without extra reads', async () => {
  const v2 =
    'data-result/v2 ' +
    JSON.stringify({
      columns: [{ name: 'city', type: 'text' }],
      rows: [['東京']],
      truncated: false,
      totalRows: 1,
      displaySql: 'SELECT 1',
      execution: {
        status: 'success',
        durationMs: 0,
        timestamp: '2026-12-28T10:15:30Z',
        engine: 'SQLite 3.45',
      },
    }) +
    '\n';
  const body = new TextEncoder().encode(v2);
  const file = { ...stdout, byte_length: body.length };
  const item = {
    ...success,
    preview: { ...preview, text: v2, source_end: body.length },
    artifacts: [file, stderr],
  };
  vi.mocked(reader.getResult).mockResolvedValue({ result: item, access });
  vi.mocked(reader.getArtifact).mockResolvedValue({ artifact: file, access });
  vi.mocked(reader.readRange).mockResolvedValue(body);
  await render();
  expect(host.querySelector('td')?.textContent).toBe('東京');
  const sql = [...host.querySelectorAll('button')].find(
    (button) => button.textContent === 'SQL',
  )!;
  await act(async () => sql.click());
  expect(host.querySelector('[aria-label="SQL"] code')?.textContent).toBe(
    'SELECT 1',
  );
  expect(host.textContent).toContain('Status: Succeeded');
  expect(host.textContent).toMatch(/Duration: 0/);
  expect(host.textContent).toContain('Engine: SQLite 3.45');
  expect(host.querySelector('time')?.getAttribute('datetime')).toBe(
    '2026-12-28T10:15:30Z',
  );
  expect(host.textContent).not.toMatch(/Draft explanation|Draft change/);
  expect(reader.getResult).toHaveBeenCalledTimes(1);
  expect(reader.getArtifact).toHaveBeenCalledTimes(1);
  expect(reader.readRange).toHaveBeenCalledTimes(1);
});

it('only promotes the matching complete stdout already read for the panel', async () => {
  await render();
  expect(host.querySelector('td')?.textContent).toBe('東京');
  expect(host.querySelector('[data-web-shell-table-chart-trigger]')).toBeNull();
  expect(host.querySelector('[data-table-add]')).toBeNull();
  expect(host.textContent).toContain('All rows shown');
  expect(
    host.querySelector('[aria-label="Approved preview"] pre')?.textContent,
  ).toBe(text);
  expect(reader.getResult).toHaveBeenCalledTimes(1);
  expect(reader.getArtifact).toHaveBeenCalledTimes(1);
  expect(reader.readRange).toHaveBeenCalledTimes(1);
  expect(reader.downloadArtifact).not.toHaveBeenCalled();
  const button = [...host.querySelectorAll('button')].find((b) =>
    b.textContent?.startsWith('stderr'),
  )!;
  await act(async () => button.click());
  expect(host.querySelector('table')).toBeNull();
  expect(host.textContent).toContain('Empty output');
});

it.each([
  { execution_status: 'error' },
  { execution_status: 'cancelled' },
  { capture_status: 'partial' },
  { capture_status: null },
  { capture_scope: 'process_pty' },
  { delivery_status: 'blocked' },
  { delivery_status: 'pending' },
  { reason_code: 'size_limit' },
  { upstream_truncated: true },
  { upstream_truncated: null },
  { projection_revision: 2 },
  { session_id: 'other' },
  { item_id: 'other' },
  { turn_id: '' },
  { id: 'other' },
  { preview: { ...preview, truncated: true } },
  { preview: { ...preview, truncated: undefined } },
  { preview: { ...preview, stream_id: 'stderr' } },
  { preview: { ...preview, source_start: 1 } },
  { preview: { ...preview, source_end: text.length } },
  { artifacts: [stdout, { ...stdout, id: 'another-stdout' }] },
  { artifacts: [{ ...stdout, session_id: 'other' }] },
  { artifacts: [{ ...stdout, availability: 'unavailable' }] },
  { artifacts: [] },
])(
  'leaves the existing approved preview intact without proof %#',
  async (change) => {
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...success, ...change } as ManagedToolResult,
      access,
    });
    await render();
    expect(host.querySelector('table')).toBeNull();
    expect(
      host.querySelector('[aria-label="Approved preview"] pre')?.textContent,
    ).toBe(text);
    if (change.preview?.truncated)
      expect(host.textContent).toContain('Preview clipped');
  },
);

it('unmounts an open chart on reader revocation even with an injected draft target', async () => {
  const addTags = vi.fn();
  const target = {
    scope: 'session-1',
    enabled: true,
    isCurrent: () => true,
    editor: {
      current: {
        addTags,
        getText: () => '',
        isShellMode: () => false,
        focus: vi.fn(),
      },
    },
  };
  await render('session-1', 'client', 'item-1', target);
  const trigger = host.querySelector<HTMLButtonElement>(
    '[data-web-shell-table-chart-trigger]',
  )!;
  expect(host.querySelector('[data-table-add]')).not.toBeNull();
  await act(async () => trigger.click());
  const dialog = () =>
    document.querySelector('[data-web-shell-table-chart-dialog]');
  expect(dialog()).not.toBeNull();
  expect(reader.getResult).toHaveBeenCalledTimes(1);
  expect(reader.getArtifact).toHaveBeenCalledTimes(1);
  expect(reader.readRange).toHaveBeenCalledTimes(1);
  reader = {
    ...reader,
    getResult: vi.fn().mockResolvedValue({ result: success, access: denied }),
  };
  await render('session-1', 'client', 'item-1', target);
  expect(dialog()).toBeNull();
  expect(host.querySelector('[data-table-add]')).toBeNull();
  expect(host.querySelector('table')).toBeNull();
  expect(addTags).not.toHaveBeenCalled();
});

it('requires the result and current artifact permissions independently', async () => {
  vi.mocked(reader.getResult).mockResolvedValueOnce({
    result: success,
    access: denied,
  });
  await render();
  expect(host.querySelector('table')).toBeNull();
  vi.mocked(reader.getArtifact).mockResolvedValueOnce({
    artifact: stdout,
    access: denied,
  });
  await render('session-1', 'next');
  expect(host.querySelector('table')).toBeNull();
  expect(reader.readRange).toHaveBeenCalledTimes(1);
});

it('rejects stale metadata and sanitized or short stream bytes even with matching flags', async () => {
  vi.mocked(reader.getArtifact).mockResolvedValueOnce({
    artifact: { ...stdout, result_id: 'other' },
    access,
  });
  await render();
  expect(host.querySelector('table')).toBeNull();
  vi.mocked(reader.readRange).mockResolvedValueOnce(
    new TextEncoder().encode(text.replace('東京', '京都')),
  );
  await render('session-1', 'second');
  expect(host.querySelector('table')).toBeNull();
  expect(host.textContent).toContain('京都');
  vi.mocked(reader.readRange).mockResolvedValueOnce(bytes.slice(1));
  await render('session-1', 'third');
  expect(host.querySelector('table')).toBeNull();
});

it('retires the card across client, item, session and reader changes, including late resolves', async () => {
  await render();
  expect(host.querySelector('table')).not.toBeNull();
  let settle!: (detail: ManagedToolResultResponse) => void;
  vi.mocked(reader.getResult).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        settle = resolve;
      }),
  );
  await render('session-1', 'next');
  expect(host.textContent).not.toContain('東京');
  await render('session-1', 'next', 'other');
  expect(host.querySelector('table')).toBeNull();
  await render('session-2');
  expect(host.querySelector('table')).toBeNull();
  reader = {
    ...reader,
    getResult: vi.fn().mockRejectedValue(Error('revoked')),
  };
  await render('session-2');
  await act(async () => settle({ result: success, access }));
  expect(host.textContent).not.toContain('東京');
});
