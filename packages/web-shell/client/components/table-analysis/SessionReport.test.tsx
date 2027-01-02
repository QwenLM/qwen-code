/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { act, StrictMode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTableChartHarness } from '../../test/tableChartHarness';
import SessionReport from './SessionReport';
import { TableAnalysisPanel } from './TableAnalysisPanel';
import { SelectionCopyMenu } from '../messages/SelectionCopyMenu';
import {
  snapshotBlocks,
  type ReportDocumentV1,
  type ReportTarget,
} from './session-report';
import { chartSample } from './chart-data';
import { resultSelection } from '../table-selection/result';
import { useSessionReport } from './useSessionReport';

const h = createTableChartHarness();
const doc: ReportDocumentV1 = {
  schemaVersion: 1,
  id: 'one',
  title: 'Recovered',
  description: '',
  revision: 3,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  blocks: [
    { type: 'text', title: 'A', text: 'alpha', id: 'a' },
    { type: 'text', title: 'B', text: 'beta', id: 'b' },
  ],
};
const get = vi.fn(),
  put = vi.fn(),
  remove = vi.fn(),
  prepare = vi.fn(),
  publish = vi.fn(),
  preview = vi.fn(),
  close = vi.fn();
const target: ReportTarget = {
  sessionId: 'one',
  api: { get, put, delete: remove, preview, prepare, publish },
  isCurrent: () => true,
};
beforeEach(() => {
  h.setup();
  get.mockResolvedValue({ revision: 3, document: doc });
  put.mockImplementation(async (_id, { document, expectedRevision }) => ({
    revision: expectedRevision + 1,
    document: { ...document, revision: expectedRevision + 1 },
  }));
});
afterEach(() => {
  h.cleanup();
  vi.useRealTimers();
});
it('adds only the selected plain text without requiring composer input', async () => {
  h.target.enabled = false;
  const add = vi.fn();
  h.target.openReport = add;
  await h.render(
    <SelectionCopyMenu
      enabled
      messageId="reply"
      className="reply"
      content="private hello"
      onQuote={vi.fn()}
    >
      <p>
        private <strong>hello</strong>
      </p>
    </SelectionCopyMenu>,
  );
  const strong = h.host.querySelector('strong')!;
  const pointer = (type: string) => {
    const event = new MouseEvent(type, { bubbles: true, button: 0 });
    Object.defineProperty(event, 'pointerType', { value: 'mouse' });
    strong.dispatchEvent(event);
  };
  act(() => pointer('pointerdown'));
  const range = document.createRange();
  range.selectNodeContents(strong);
  window.getSelection()!.addRange(range);
  await act(async () => pointer('pointerup'));
  await click('Add to session report');
  expect(add).toHaveBeenCalledWith([
    { id: expect.any(String), title: 'Text', type: 'text', text: 'hello' },
  ]);
});
it('rechecks permission after asynchronous snapshot creation', async () => {
  const add = vi.fn();
  h.target.openReport = add;
  let allowed = true;
  const canReport = vi.fn((recheck?: boolean) => !recheck || allowed);
  await h.render(
    <TableAnalysisPanel
      destination={h.portal}
      preview={false}
      closeRef={{ current: null }}
      sample={chartSample(h.selection)}
      source="CSV"
      canReport={canReport}
      valid
      onInvalidate={vi.fn()}
      onClose={vi.fn()}
      onCloseAutoFocus={vi.fn()}
    >
      {null}
    </TableAnalysisPanel>,
  );
  await click('Analysis report');
  act(() => h.portal.querySelector('input')!.click());
  const button = [...h.portal.querySelectorAll('button')].find(
    (b) => b.textContent === 'Add to session report',
  )!;
  expect(button.disabled).toBe(false);
  await act(async () => {
    button.click();
    allowed = false;
  });
  expect(canReport.mock.calls.filter(([recheck]) => recheck)).toHaveLength(2);
  expect(add).not.toHaveBeenCalled();
});
const mount = () =>
  h.render(<SessionReport target={target} additions={[]} close={close} />);
const title = () => h.portal.querySelector('input')!;
const input = (value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(title(), value);
    title().dispatchEvent(new Event('input', { bubbles: true }));
  });
const tick = async (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const click = async (label: string) =>
  act(async () => {
    [...h.portal.querySelectorAll('button')]
      .find(
        (b) =>
          b.textContent === label || b.getAttribute('aria-label') === label,
      )!
      .click();
  });

const destination = {
  target: 'oss',
  id: 'https://example.oss-cn-test.aliyuncs.com/reports',
  visibility: 'private',
  trustedHost: true,
};
const prepared = () => ({
  revision: 3,
  publicationId: 'pub',
  expiresAt: Date.now() + 60000,
  html: '<p>Final</p>',
  destination,
  checks: {
    sensitiveHeader: true,
    blocks: [
      {
        blockId: 'a',
        sampled: true,
        truncated: true,
        sensitiveText: true,
        sensitiveColumns: [],
      },
    ],
  },
});
const published = {
  publicationId: 'pub',
  status: 'published',
  registration: 'ephemeral',
  artifactId: 'artifact',
  url: `${destination.id}/pub/index.html`,
};
const review = 'Review publication';
const confirm = 'Confirm publication';

it('uses the exact checked document, warns and consumes a private confirmation once', async () => {
  await mount();
  expect(prepare).not.toHaveBeenCalled();
  prepare.mockResolvedValueOnce(prepared());
  await click(review);
  expect(prepare).toHaveBeenCalledWith('one', 3, expect.anything());
  expect(h.portal.querySelector('iframe')?.getAttribute('srcdoc')).toBe(
    '<p>Final</p>',
  );
  expect(h.portal.textContent).toContain(
    'Private. Access requires permission.',
  );
  expect(h.portal.textContent).toContain('Possibly sensitive title');
  expect(h.portal.textContent).toContain(
    'A: Analysis sample · Result truncated · Possibly sensitive text',
  );
  expect(publish).not.toHaveBeenCalled();
  publish.mockResolvedValueOnce(published);
  const button = [...h.portal.querySelectorAll('button')].find(
    (b) => b.textContent === confirm,
  )!;
  await act(async () => {
    button.click();
    button.click();
  });
  expect(publish).toHaveBeenCalledOnce();
  expect(publish).toHaveBeenCalledWith(
    'one',
    { publicationId: 'pub', revision: 3, confirmed: true },
    expect.anything(),
  );
  expect(h.portal.textContent).toContain(
    'Registered only for the active session',
  );
  expect(h.portal.textContent).toContain(published.url);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await click('Copy link');
  expect(writeText).toHaveBeenCalledWith(published.url);
  expect(h.portal.textContent).not.toContain(confirm);
});

it('invalidates review on cancellation, timeout and edit even after autosave', async () => {
  await mount();
  vi.useFakeTimers();
  prepare.mockImplementation(async () => prepared());
  await click(review);
  await click('cancel');
  expect(h.portal.textContent).not.toContain(confirm);
  await click(review);
  await tick(60000);
  expect(h.portal.textContent).toContain('expired');
  await click(review);
  input('new version');
  expect(h.portal.textContent).not.toContain(confirm);
  expect(
    h.portal.querySelector('[role="region"][aria-label="Review publication"]'),
  ).toBeNull();
  await tick(500);
  expect(h.portal.textContent).toContain(review);
  expect(h.portal.textContent).not.toContain(confirm);
  expect(h.portal.querySelector('iframe')).toBeNull();
  expect(publish).not.toHaveBeenCalled();
});

it('discards a late preparation across disconnection and never submits it', async () => {
  const additions: ReportDocumentV1['blocks'] = [];
  const render = (paused: boolean) =>
    h.render(
      <SessionReport
        target={target}
        additions={additions}
        paused={paused}
        close={close}
      />,
    );
  const pending = Promise.withResolvers<ReturnType<typeof prepared>>();
  prepare.mockReturnValueOnce(pending.promise);
  await render(false);
  await click(review);
  await render(true);
  await render(false);
  await act(async () => pending.resolve(prepared()));
  expect(h.portal.textContent).not.toContain(confirm);
  expect(h.portal.textContent).toContain(review);
  expect(h.portal.querySelector('iframe')).toBeNull();
  expect(publish).not.toHaveBeenCalled();
  const rejected = Promise.withResolvers<ReturnType<typeof prepared>>();
  prepare.mockReturnValueOnce(rejected.promise);
  await click(review);
  await render(true);
  await render(false);
  await act(async () => rejected.reject(new Error('offline')));
  expect(h.portal.querySelector('[role=alert]')).toBeNull();
  const button = [...h.portal.querySelectorAll('button')].find(
    (b) => b.textContent === review,
  )!;
  expect(button.disabled).toBe(false);
});

it('rejects mismatched revisions before showing any confirmation', async () => {
  await mount();
  prepare.mockResolvedValueOnce({ ...prepared(), revision: 2 });
  await click(review);
  expect(h.portal.textContent).toContain('Reload server version');
  expect(h.portal.textContent).not.toContain(confirm);
  expect(h.portal.querySelector('iframe')).toBeNull();
});

it('preserves the only link after registration fails and the same revision is previewed', async () => {
  await mount();
  prepare.mockResolvedValueOnce(prepared());
  publish.mockResolvedValueOnce({ ...published, registration: 'failed' });
  await click(review);
  await click(confirm);
  preview.mockResolvedValueOnce({ revision: 3, html: prepared().html });
  await click('Preview saved version');
  expect(h.portal.textContent).toContain('artifact registration failed');
  expect(h.portal.textContent).toContain(published.url);
  expect(h.portal.textContent).toContain('Copy link');
  expect(publish).toHaveBeenCalledOnce();
});

it('keeps a saved download available when publication is disabled', async () => {
  await mount();
  preview.mockResolvedValueOnce({ revision: 3, html: '<p>saved</p>' });
  await click('Preview saved version');
  prepare.mockRejectedValueOnce({ status: 403 });
  await click(review);
  expect(h.portal.textContent).toContain(
    'Publication is unavailable right now',
  );
  expect(h.portal.textContent).toContain('Download HTML');
  expect(h.portal.textContent).not.toContain(confirm);
});

it.each(['unknown', 'offline', 'local', 'unsafe'])(
  'handles %s without retry or sharing an unsafe URL',
  async (kind) => {
    await mount();
    const local = kind === 'local';
    prepare.mockResolvedValueOnce({
      ...prepared(),
      destination: local
        ? { target: 'local', visibility: 'local', id: 'report-artifacts' }
        : destination,
    });
    await click(review);
    if (kind === 'offline') publish.mockRejectedValueOnce(new Error('offline'));
    else
      publish.mockResolvedValueOnce(
        kind === 'unknown'
          ? { publicationId: 'pub', status: 'unknown' }
          : {
              ...published,
              registration: 'failed',
              url: local ? 'file:///report.html' : `${published.url}?secret`,
            },
      );
    await click(confirm);
    expect(h.portal.textContent).toContain(
      local
        ? 'Not a share link'
        : kind === 'unsafe'
          ? 'unexpected destination'
          : 'outcome unknown',
    );
    expect(h.portal.textContent).toContain(
      local ? 'report-artifacts' : destination.id,
    );
    if (local)
      expect(h.portal.textContent).toContain('report-artifacts/pub/index.html');
    expect(h.portal.textContent).not.toMatch(
      /Copy link|secret|file:|Confirm publication/,
    );
    expect(publish).toHaveBeenCalledOnce();
  },
);

it('restores, coalesces text and serializes structural changes behind the pending revision', async () => {
  await mount();
  expect(title().value).toBe('Recovered');
  vi.useFakeTimers();
  const pending = Promise.withResolvers<{
    revision: number;
    document: ReportDocumentV1;
  }>();
  put.mockReturnValueOnce(pending.promise);
  input('first');
  await tick(300);
  input('second');
  await tick(499);
  expect(put).not.toHaveBeenCalled();
  await tick(1);
  expect(put.mock.calls[0]![1]).toMatchObject({
    expectedRevision: 3,
    document: { title: 'second' },
  });
  const closeButton = () =>
    h.portal.querySelector('[data-slot="dialog-close"]');
  expect(closeButton()).not.toBeNull();
  await click('Move down 1');
  await tick(500);
  expect(put).toHaveBeenCalledOnce();
  await act(async () =>
    pending.resolve({
      revision: 4,
      document: { ...doc, title: 'second', revision: 4 },
    }),
  );
  await tick(0);
  expect(put.mock.calls[1]![1]).toMatchObject({
    expectedRevision: 4,
    document: { title: 'second', blocks: [{ id: 'b' }, { id: 'a' }] },
  });
  expect(closeButton()).not.toBeNull();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  await click('Delete 1');
  await tick(0);
  expect(put).toHaveBeenCalledTimes(2);
  expect(h.portal.querySelectorAll('section')).toHaveLength(2);
  confirm.mockReturnValue(true);
  await click('Delete 1');
  await tick(0);
  expect(put.mock.calls[2]![1]).toMatchObject({
    expectedRevision: 5,
    document: { blocks: [{ id: 'a' }] },
  });
  await click('Delete report?');
  expect(remove).toHaveBeenCalledWith('one', 6, expect.anything());
  expect(close).toHaveBeenCalledOnce();
});
it('retains edits and never retries a conflict or previews the wrong revision', async () => {
  await mount();
  vi.useFakeTimers();
  put.mockRejectedValueOnce({ status: 409 });
  input('mine');
  await tick(500);
  expect(title().value).toBe('mine');
  expect(h.portal.querySelector('[role=alert]')?.textContent).toContain(
    'server version changed',
  );
  input('still mine');
  await tick(1000);
  await click('Preview saved version');
  expect(preview).not.toHaveBeenCalled();
  expect(put).toHaveBeenCalledOnce();
  expect(title().value).toBe('still mine');
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  get.mockRejectedValueOnce(new Error('Offline'));
  await click('Reload server version');
  expect(h.portal.querySelector('[role=alert]')?.textContent).toContain(
    'Reload failed. Your edits are still here.',
  );
  input('retained');
  await tick(600);
  expect(put).toHaveBeenCalledOnce();
  expect(title().value).toBe('retained');
  await click('Reload server version');
  expect(title().value).toBe('Recovered');
});
it('defers closing until an in-flight save settles', async () => {
  await mount();
  vi.useFakeTimers();
  const pending = Promise.withResolvers<{
    revision: number;
    document: ReportDocumentV1;
  }>();
  put.mockReturnValueOnce(pending.promise);
  input('changed');
  await tick(500);
  expect(put).toHaveBeenCalledOnce();
  await act(async () => {
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(close).not.toHaveBeenCalled();
  expect(h.portal.querySelector('[data-slot="dialog-close"]')).not.toBeNull();
  await act(async () =>
    pending.resolve({
      revision: 4,
      document: { ...doc, title: 'changed', revision: 4 },
    }),
  );
  await tick(0);
  expect(close).toHaveBeenCalledOnce();
});
it('loads only once in strict mode and pauses rather than discarding pending edits', async () => {
  const additions: ReportDocumentV1['blocks'] = [];
  const render = (paused: boolean) =>
    h.render(
      <StrictMode>
        <SessionReport
          target={target}
          additions={additions}
          paused={paused}
          close={close}
        />
      </StrictMode>,
    );
  await render(false);
  expect(get).toHaveBeenCalledOnce();
  vi.useFakeTimers();
  input('pending');
  await render(true);
  await tick(600);
  expect(put).not.toHaveBeenCalled();
  expect(title().value).toBe('pending');
  await render(false);
  await tick(0);
  expect(put).toHaveBeenCalledOnce();
  expect(get).toHaveBeenCalledOnce();
});
it('keeps a loaded draft readable while paused and announces the pause instead of loading', async () => {
  const render = (paused: boolean) =>
    h.render(
      <SessionReport
        target={target}
        additions={[]}
        paused={paused}
        close={close}
      />,
    );
  await render(false);
  expect(get).toHaveBeenCalledOnce();
  await render(true);
  expect(h.portal.textContent).not.toContain('Loading…');
  expect(h.portal.textContent).toContain(
    'Editing is paused until this session is ready.',
  );
  expect(title().matches(':disabled')).toBe(false);
  expect(title().readOnly).toBe(true);
});
it('holds off loading while paused and resumes pending edits exactly once', async () => {
  const additions: ReportDocumentV1['blocks'] = [];
  const render = (hidden: boolean) =>
    h.render(
      <SessionReport
        target={target}
        additions={additions}
        paused={hidden}
        hidden={hidden}
        close={close}
      />,
    );
  await render(true);
  expect(get).not.toHaveBeenCalled();
  await render(false);
  vi.useFakeTimers();
  input('pending');
  await render(true);
  await tick(600);
  expect(title()).toBeNull();
  expect(put).not.toHaveBeenCalled();
  await render(false);
  await tick(0);
  expect(title().value).toBe('pending');
  expect(get).toHaveBeenCalledOnce();
  expect(put).toHaveBeenCalledOnce();
  expect(put.mock.calls[0]![1]).toMatchObject({
    expectedRevision: 3,
    document: { title: 'pending' },
  });
});

it('rejects invisible titles and oversized headers before saving', async () => {
  const [table] = await snapshotBlocks(
    chartSample(h.selection),
    'CSV',
    'Sample',
    '',
    '',
    'selection',
  );
  if (table?.type !== 'table') throw new Error('Expected table');
  table.columns[1]!.label = '😀'.repeat(4001);
  await h.render(
    <SessionReport target={target} additions={[table]} close={close} />,
  );
  await click('Save');
  expect(put).not.toHaveBeenCalled();
  expect(h.portal.querySelector('[role=alert]')?.textContent).toContain(
    'Block 3, column 2',
  );
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  await click('Delete 3');
  input('\u200b');
  await click('Save');
  expect(put).not.toHaveBeenCalled();
  expect(h.portal.querySelector('[role=alert]')?.textContent).toContain(
    'Check titles',
  );
});

it('shows oversized captured text in full and lets the user shorten it', async () => {
  const block = {
    type: 'text' as const,
    id: 'c',
    title: 'C',
    text: '😀'.repeat(4001),
  };
  await h.render(
    <SessionReport target={target} additions={[block]} close={close} />,
  );
  const field = h.portal.querySelector<HTMLTextAreaElement>(
    'textarea[aria-invalid=true]',
  )!;
  expect(field.value).toBe(block.text);
  expect(h.portal.querySelector('[role=alert]')?.textContent).toContain(
    'Block 3',
  );
  await click('Save');
  expect(put).not.toHaveBeenCalled();
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!.call(field, 'edited');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(h.portal.querySelector('[role=alert]')).toBeNull();
  await click('Save');
  expect(put.mock.calls[0]![1].document.blocks[2].text).toBe('edited');
});

it('retries a failed load without asking to discard pending additions', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  get
    .mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValueOnce({ revision: 0, document: null });
  await h.render(
    <SessionReport target={target} additions={doc.blocks} close={close} />,
  );
  await click('Retry');
  expect(confirm).not.toHaveBeenCalled();
  expect(h.portal.querySelectorAll('section')).toHaveLength(2);
});

it('rejects oversize edits without truncation', async () => {
  await mount();
  vi.useFakeTimers();
  input('x'.repeat(4001));
  await tick(500);
  expect(title().value).toHaveLength(4001);
  expect(put).not.toHaveBeenCalled();
  expect(h.portal.querySelector('[role=alert]')?.textContent).toContain(
    '4,000',
  );
});
it.each(['😀', 'x'])(
  'locates the first oversized cell (%s) in display order and saves intact after removal',
  async (character) => {
    const [table] = await snapshotBlocks(
      chartSample(h.selection),
      'CSV',
      'Sample',
      '',
      '',
      'selection',
    );
    if (table?.type !== 'table') throw new Error('Expected table');
    const limit = character.repeat(4000);
    const over = limit + character;
    table.rows[0] = [null, 42, limit];
    const invalid = {
      ...table,
      id: 'invalid',
      rows: [table.rows[0], [1, 2, over], [over, over, null], [1, 2, 3]],
    };
    await h.render(
      <SessionReport
        target={target}
        additions={[invalid, table]}
        close={close}
      />,
    );
    const alert = () => h.portal.querySelector('[role=alert]')?.textContent;
    await click('Save');
    expect(alert()).toContain('Block 3, row 2, column 3 exceeds 4,000');
    expect(h.portal.querySelectorAll('td')[5]?.textContent).toBe(over);
    await click('Move up 3');
    expect(alert()).toContain('Block 2, row 2, column 3 exceeds 4,000');
    await click('Save');
    expect(put).not.toHaveBeenCalled();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await click('Delete 2');
    expect(alert()).toBeUndefined();
    await click('Save');
    expect(put).toHaveBeenCalledOnce();
    expect(put.mock.calls[0]![1].document.blocks).toEqual([
      ...doc.blocks,
      table,
    ]);
    expect(put.mock.calls[0]![1].document.blocks[2].rows[0][2]).toBe(limit);
  },
);
it.each([400, 413])('keeps server %i errors generic', async (status) => {
  await mount();
  vi.useFakeTimers();
  put.mockRejectedValueOnce({ status, message: 'private server details' });
  input('changed');
  await tick(500);
  const alert = h.portal.querySelector('[role=alert]')?.textContent;
  expect(alert).toContain('Check titles and limits');
  expect(alert).not.toContain('private server details');
});
const legacy = {
  code: 'report_replacement_required',
  revision: 7,
  error: 'private',
};
const rejected = (body: unknown = legacy, status = 422) =>
  new DaemonHttpError(status, body, 'private');

it.each([
  rejected(null),
  rejected([legacy]),
  rejected('private'),
  rejected(legacy, 500),
  rejected({ ...legacy, code: 'other' }),
  ...[undefined, '7', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map((revision) =>
    rejected({ ...legacy, revision }),
  ),
])('does not offer recovery for malformed errors #%#', async (error) => {
  get.mockRejectedValueOnce(error);
  await mount();
  expect(h.portal.textContent).toContain('Request failed');
  expect(h.portal.textContent).not.toMatch(
    /private|Start new draft|Delete old draft/,
  );
  expect(title()).toBeNull();
  expect(put).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it('reloads the legacy revision and confirms deletion without retrying a stale delete', async () => {
  get
    .mockRejectedValueOnce(rejected())
    .mockRejectedValueOnce(rejected({ ...legacy, revision: 9 }));
  await mount();
  expect(h.portal.textContent).not.toContain('private');
  await click('Reload server version');
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  await click('Delete old draft');
  expect(remove).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  remove.mockRejectedValueOnce(rejected({ revision: 10 }, 409));
  await click('Delete old draft');
  expect(remove).toHaveBeenCalledWith('one', 9, expect.anything());
  expect(h.portal.textContent).toContain('server version changed');
  expect(h.portal.textContent).not.toMatch(/Start new draft|Delete old draft/);
  expect(close).not.toHaveBeenCalled();
  get.mockRejectedValueOnce(rejected({ ...legacy, revision: 10 }));
  await click('Reload server version');
  await click('Delete old draft');
  expect(remove).toHaveBeenCalledTimes(2);
  expect(remove).toHaveBeenLastCalledWith('one', 10, expect.anything());
  expect(close).toHaveBeenCalledOnce();
  expect(put).not.toHaveBeenCalled();
});

it('protects pending additions before a legacy draft can be opened', async () => {
  get.mockRejectedValueOnce(rejected());
  await h.render(
    <SessionReport target={target} additions={doc.blocks} close={close} />,
  );
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  await h.pressEscape();
  expect(confirm).toHaveBeenCalledWith('Discard unsaved changes?');
  expect(close).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  remove.mockResolvedValueOnce({ revision: 8, document: null });
  await click('Delete old draft');
  expect(close).not.toHaveBeenCalled();
  expect(h.portal.querySelectorAll('section')).toHaveLength(2);
  expect(put).not.toHaveBeenCalled();
  await click('Save');
  expect(put.mock.calls[0]![1]).toMatchObject({
    expectedRevision: 8,
    document: { blocks: doc.blocks },
  });
});

it('keeps additions local across a pause and cancellation until replacement is confirmed', async () => {
  get.mockRejectedValueOnce(rejected());
  const render = (paused: boolean) =>
    h.render(
      <SessionReport
        target={target}
        additions={doc.blocks}
        paused={paused}
        close={close}
      />,
    );
  await render(false);
  await click('Start new draft');
  vi.useFakeTimers();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  input('new');
  await click('Move down 1');
  await tick(600);
  await render(true);
  await click('Save');
  expect(confirm).not.toHaveBeenCalled();
  await render(false);
  await tick(600);
  await click('Save');
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Replace'));
  expect(put).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(title().value).toBe('new');
  confirm.mockReturnValue(true);
  await click('Save');
  expect(put).toHaveBeenCalledOnce();
  expect(put.mock.calls[0]![1]).toMatchObject({
    expectedRevision: 7,
    document: {
      schemaVersion: 1,
      revision: 7,
      title: 'new',
      blocks: [{ id: 'b' }, { id: 'a' }],
    },
  });
  input('next');
  await tick(500);
  expect(put.mock.calls[1]![1].expectedRevision).toBe(8);
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(get).toHaveBeenCalledOnce();
});

it('never rebases or retries a conflicting replacement and keeps local input', async () => {
  get.mockRejectedValueOnce(rejected());
  await mount();
  await click('Start new draft');
  vi.useFakeTimers();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  input('x'.repeat(4001));
  await click('Save');
  expect(confirm).not.toHaveBeenCalled();
  input('mine');
  put.mockRejectedValueOnce(rejected({ revision: 8 }, 409));
  await click('Save');
  expect(title().value).toBe('mine');
  input('still mine');
  await tick(600);
  await click('Save');
  confirm.mockReturnValue(false);
  await click('Reload server version');
  expect(title().value).toBe('still mine');
  expect(get).toHaveBeenCalledOnce();
  expect(put).toHaveBeenCalledOnce();
  expect(remove).not.toHaveBeenCalled();
});

it('drops the legacy revision if a reload returns a malformed error', async () => {
  get
    .mockRejectedValueOnce(rejected())
    .mockRejectedValueOnce(rejected({ ...legacy, revision: null }));
  await mount();
  await click('Reload server version');
  expect(h.portal.textContent).toContain('Request failed');
  expect(h.portal.textContent).not.toMatch(
    /private|Start new draft|Delete old draft/,
  );
  expect(remove).not.toHaveBeenCalled();
});

it('does not write if ownership changes during confirmation', async () => {
  let current = true;
  const owner = { ...target, isCurrent: () => current };
  get.mockRejectedValueOnce(rejected());
  await h.render(<SessionReport target={owner} additions={[]} close={close} />);
  await click('Start new draft');
  input('mine');
  vi.spyOn(window, 'confirm').mockImplementation(() => {
    current = false;
    return true;
  });
  await click('Save');
  expect(put).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it('records the actual reduction of a wide chart without changing table scope', async () => {
  vi.stubGlobal(
    'Image',
    class {
      naturalWidth = 12000;
      naturalHeight = 600;
      decode = async () => {};
    },
  );
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage,
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(
    'data:image/png;base64,AA==',
  );
  const [table, chart] = await snapshotBlocks(
    chartSample({ ...h.selection, totalColumns: 8 }),
    'CSV',
    'Sample',
    'Chart',
    '<svg/>',
    'selection',
  );
  expect(drawImage).toHaveBeenCalledWith(expect.any(Image), 0, 0, 4096, 205);
  expect(table).toMatchObject({
    scope: {
      actualColumns: 3,
      availableColumns: 8,
      selection: expect.not.stringContaining('PNG'),
    },
  });
  expect(chart).toMatchObject({
    scope: {
      selection: expect.stringContaining('PNG 12000 × 600 → 4096 × 205'),
    },
  });
});

it('records complete column totals from data-result snapshots', async () => {
  const columns = Array.from({ length: 25 }, (_, i) => ({
    name: `c${i}`,
    type: 'int',
  }));
  const result = {
    columns,
    rows: [0, 1].map((row) => columns.map((_, col) => row * 100 + col)),
    truncated: false,
    totalRows: 40,
  };
  const sample = chartSample(resultSelection(result, 'data-result/v1'));
  expect(sample.scope.totalColumns).toBe(25);
  expect(sample.columns).toHaveLength(20);
  const blocks = await snapshotBlocks(
    sample,
    'data-result/v1',
    'Result',
    '',
    '',
    'selection',
  );
  expect(blocks[0]).toMatchObject({
    type: 'table',
    scope: { availableRows: 40, availableColumns: 25 },
  });
});

it('captures sampled cells without source path or hidden columns', async () => {
  const sample = chartSample({
    ...h.selection,
    rowCount: 101,
    previewTruncated: true,
  });
  const blocks = await snapshotBlocks(
    sample,
    'CSV',
    'Sample',
    '',
    '',
    'selection',
  );
  expect(blocks[0]).toMatchObject({
    type: 'table',
    scope: {
      sampled: true,
      truncated: true,
      actualRows: 100,
      actualColumns: 3,
      availableRows: null,
      availableColumns: null,
    },
  });
  expect(JSON.stringify(blocks)).not.toContain('orders.csv');
});
it.each(['session', 'workspace', 'client', 'access'])(
  'drops a delayed GET on %s change and does not fetch for ordinary navigation',
  async (change) => {
    const pending = Promise.withResolvers<{
      revision: number;
      document: ReportDocumentV1;
    }>();
    get.mockReturnValueOnce(pending.promise);
    function Host({ id }: { id: string }) {
      const changed = id === 'two';
      const report = useSessionReport(
        changed && change === 'access'
          ? undefined
          : {
              ...target,
              sessionId: change === 'session' ? id : target.sessionId,
              cwd: changed && change === 'workspace' ? '/other' : '/test',
              api:
                changed && change === 'client' ? { ...target.api } : target.api,
            },
      );
      return (
        <>
          <button onClick={report.openFromHeader}>Open</button>
          {report.editor}
        </>
      );
    }
    await h.render(<Host id="one" />);
    expect(get).not.toHaveBeenCalled();
    await act(async () => {
      h.host.querySelector('button')!.click();
      await import('./SessionReport');
    });
    await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
    await h.render(<Host id="two" />);
    expect(get.mock.calls[0]![1].signal.aborted).toBe(true);
    await act(async () => pending.resolve({ revision: 3, document: doc }));
    expect(h.portal.textContent).not.toContain('Recovered');
    expect(title()).toBeNull();
    expect(get).toHaveBeenCalledOnce();
  },
);
