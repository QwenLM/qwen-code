/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act, useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTableChartHarness } from '../../test/tableChartHarness';
import { ReportPublication } from './ReportPublication';
import SessionReport from './SessionReport';
import { useSessionReport } from './useSessionReport';
import type { ReportDocumentV1, ReportTarget } from './session-report';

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

it('shows confirmation when the browser clock is ahead of Serve', async () => {
  await mount();
  vi.useFakeTimers();
  vi.setSystemTime(10_000_000);
  prepare.mockResolvedValueOnce({ ...prepared(), expiresAt: 10_000_000 });
  publish.mockResolvedValueOnce(published);
  await click(review);
  await tick(1);
  expect(h.portal.textContent).toContain(confirm);
  expect(h.portal.querySelector('iframe')).not.toBeNull();
  await click(confirm);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(h.portal.textContent).toContain(
    'Registered only for the active session',
  );
});

it('does not schedule an overflowing confirmation expiry iframe timer', async () => {
  await mount();
  vi.useFakeTimers();
  vi.setSystemTime(0);
  prepare.mockResolvedValueOnce({ ...prepared(), expiresAt: 3_000_000_000 });
  await click(review);
  expect(h.portal.textContent).toContain(confirm);
  await tick(3_000_000_000);
  expect(h.portal.textContent).toContain(confirm);
});

const transientPrepareFailures = [
  ['busy', { status: 429 }],
  ['network', new Error('offline')],
] as const;
it.each(transientPrepareFailures)(
  'keeps review available after transient prepare failure (%s)',
  async (_kind, error) => {
    await mount();
    prepare.mockRejectedValueOnce(error).mockResolvedValueOnce(prepared());
    await click(review);
    expect(h.portal.querySelector('[role=alert]')?.textContent).toContain(
      'Could not check publication. Try again.',
    );
    const button = [...h.portal.querySelectorAll('button')].find(
      (b) => b.textContent === review,
    )!;
    expect(button.disabled).toBe(false);
    await click(review);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(h.portal.textContent).toContain(confirm);
  },
);

it.each(['report_busy', 'session_archiving'])(
  'lets the user retry a %s conflict without losing the confirmation',
  async (code) => {
    await mount();
    const busy = { status: 409, body: { code } };
    prepare.mockRejectedValueOnce(busy).mockResolvedValueOnce(prepared());
    publish.mockRejectedValueOnce(busy).mockResolvedValueOnce(published);
    await click(review);
    expect(h.portal.textContent).toContain('Report is busy');
    await click(review);
    expect(h.portal.textContent).not.toContain('Report is busy');
    await click(confirm);
    expect(h.portal.textContent).toContain('Report is busy');
    expect(h.portal.textContent).not.toContain('Publication outcome unknown');
    expect(publish).toHaveBeenCalledOnce();
    await click(confirm);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[1][1]).toEqual(publish.mock.calls[0][1]);
    expect(h.portal.textContent).toContain(published.url);
  },
);

it('clears the busy notice when cancelling a pending confirmation', async () => {
  await mount();
  prepare.mockResolvedValueOnce(prepared());
  publish.mockRejectedValueOnce({ status: 409, body: { code: 'report_busy' } });
  await click(review);
  await click(confirm);
  expect(h.portal.textContent).toContain('Report is busy');
  await click('cancel');
  expect(h.portal.textContent).not.toContain('Report is busy');
  expect(h.portal.textContent).not.toContain(confirm);
});

it('does not dismiss the dialog while publication is pending', async () => {
  await mount();
  prepare.mockResolvedValueOnce(prepared());
  const pending = Promise.withResolvers<typeof published>();
  publish.mockReturnValueOnce(pending.promise);
  await click(review);
  await click(confirm);
  expect(h.portal.textContent).toContain(
    'Publishing… Keep this dialog open until it finishes.',
  );
  const closeButton = h.portal.querySelector<HTMLButtonElement>(
    '[data-slot="dialog-close"]',
  )!;
  await act(async () => closeButton.click());
  expect(close).not.toHaveBeenCalled();
  await act(async () => pending.resolve(published));
  expect(h.portal.textContent).toContain('Registered only');
});

const invalidDestinations = [
  ['publicationId traversal', { publicationId: '../pub' }],
  ['empty publicationId', { publicationId: '' }],
  ['untrusted host', { destination: { ...destination, trustedHost: false } }],
  [
    'insecure destination',
    {
      destination: {
        ...destination,
        id: 'http://example.oss-cn-test.aliyuncs.com/reports',
      },
    },
  ],
  [
    'foreign destination',
    { destination: { ...destination, id: 'https://example.invalid/reports' } },
  ],
  [
    'local id mismatch',
    { destination: { target: 'local', visibility: 'local', id: 'other' } },
  ],
  [
    'local visibility mismatch',
    { destination: { ...destination, visibility: 'local' } },
  ],
] as const;
it.each(invalidDestinations)(
  'rejects an invalid publication destination (%s)',
  async (_name, override) => {
    await mount();
    prepare.mockResolvedValueOnce({ ...prepared(), ...override });
    await click(review);
    expect(h.portal.querySelector('[role=alert]')?.textContent).toContain(
      'unexpected destination',
    );
    expect(h.portal.textContent).not.toContain(confirm);
    expect(h.portal.querySelector('iframe')).toBeNull();
    expect(publish).not.toHaveBeenCalled();
  },
);

it('keeps focus in the editor when a publication notice changes', async () => {
  await mount();
  vi.useFakeTimers();
  prepare.mockResolvedValueOnce(prepared());
  await click(review);
  const field = title();
  act(() => field.focus());
  expect(document.activeElement).toBe(field);
  await tick(60000);
  expect(h.portal.textContent).toContain('expired');
  expect(document.activeElement).toBe(field);
});

it('does not move focus to an expired notice', async () => {
  await mount();
  vi.useFakeTimers();
  prepare.mockResolvedValueOnce(prepared());
  await click(review);
  const closeButton = h.portal.querySelector<HTMLButtonElement>(
    '[data-slot="dialog-close"]',
  )!;
  act(() => closeButton.focus());
  await tick(60000);
  expect(h.portal.textContent).toContain('expired');
  expect(document.activeElement).toBe(closeButton);
});

it('keeps the confirmation while previewing the saved revision', async () => {
  await mount();
  prepare.mockResolvedValueOnce(prepared());
  const pending = Promise.withResolvers<{ revision: number; html: string }>();
  preview.mockReturnValueOnce(pending.promise);
  await click(review);
  await click('Preview saved version');
  const confirmButton = [...h.portal.querySelectorAll('button')].find(
    (b) => b.textContent === confirm,
  )!;
  expect(confirmButton.disabled).toBe(true);
  expect(prepare).toHaveBeenCalledTimes(1);
  await act(async () => pending.resolve({ revision: 3, html: '<p>saved</p>' }));
  const restored = [...h.portal.querySelectorAll('button')].find(
    (b) => b.textContent === confirm,
  )!;
  expect(restored.disabled).toBe(false);
  expect(prepare).toHaveBeenCalledTimes(1);
});

it('does not start publication work after ownership is lost', async () => {
  let current = true;
  const owner = { ...target, isCurrent: () => current };
  await h.render(<SessionReport target={owner} additions={[]} close={close} />);
  current = false;
  await click(review);
  expect(prepare).not.toHaveBeenCalled();
});

it('drops a late preparation after ownership changes', async () => {
  let current = true;
  const owner = { ...target, isCurrent: () => current };
  const pending = Promise.withResolvers<ReturnType<typeof prepared>>();
  prepare.mockReturnValueOnce(pending.promise);
  await h.render(<SessionReport target={owner} additions={[]} close={close} />);
  await click(review);
  current = false;
  await act(async () => pending.resolve(prepared()));
  expect(h.portal.textContent).not.toContain(confirm);
  expect(h.portal.querySelector('iframe')).toBeNull();
  expect(publish).not.toHaveBeenCalled();
});

it('does not render a late direct publish result after ownership is lost', async () => {
  let current = true;
  const publishOnce = vi.fn();
  const onPublished = vi.fn();
  const pending = Promise.withResolvers<typeof published>();
  publishOnce.mockReturnValueOnce(pending.promise);
  const owner: ReportTarget = {
    sessionId: 'one',
    api: {
      get: vi.fn(),
      put: vi.fn(),
      delete: vi.fn(),
      preview: vi.fn(),
      prepare: vi.fn().mockResolvedValueOnce(prepared()),
      publish: publishOnce,
    },
    isCurrent: () => current,
  };
  await h.render(
    <ReportPublication
      target={owner}
      documentId="one"
      revision={3}
      blocks={[]}
      signal={new AbortController().signal}
      paused={false}
      disabled={false}
      busy={undefined}
      hasCurrentPublication={false}
      setBusy={vi.fn()}
      showPreview={vi.fn()}
      onFailure={vi.fn()}
      onPublished={onPublished}
    />,
  );
  const clickDirect = async (label: string) =>
    act(async () => {
      [...h.host.querySelectorAll('button')]
        .find(
          (b) =>
            b.textContent === label || b.getAttribute('aria-label') === label,
        )!
        .click();
    });
  await clickDirect(review);
  await clickDirect(confirm);
  current = false;
  await act(async () => pending.resolve(published));
  expect(onPublished).not.toHaveBeenCalled();
});

it('drops a late publish result after ownership changes', async () => {
  let current = true;
  const owner = { ...target, isCurrent: () => current };
  prepare.mockResolvedValueOnce(prepared());
  const pending = Promise.withResolvers<typeof published>();
  publish.mockReturnValueOnce(pending.promise);
  await h.render(<SessionReport target={owner} additions={[]} close={close} />);
  await click(review);
  await click(confirm);
  current = false;
  await act(async () => pending.resolve(published));
  expect(h.portal.textContent).not.toContain('Registered only');
  expect(h.portal.textContent).not.toContain(published.url);
});

const publishRejections = [
  [
    { status: 422, body: { code: 'report_credential' } },
    'Remove credentials before publishing.',
  ],
  [
    { status: 422, body: { code: 'report_image_metadata' } },
    'Replace charts containing image metadata',
  ],
  [
    { status: 422, body: { code: 'report_destination_unavailable' } },
    'Publication destination unavailable',
  ],
  [
    { status: 500, body: { code: 'report_destination_unavailable' } },
    'Publication destination unavailable',
  ],
  [
    { status: 404, body: { code: 'report_not_found' } },
    'Reload server version',
  ],
  [
    { status: 422, body: { code: 'report_replacement_required' } },
    'Reload server version',
  ],
  [{ status: 409 }, 'Confirmation expired or invalid. Review again.'],
] as const;
it.each(publishRejections)(
  'maps publish %o rejection to its recovery notice',
  async (error, notice) => {
    await mount();
    prepare.mockResolvedValueOnce(prepared());
    publish.mockRejectedValueOnce(error);
    await click(review);
    await click(confirm);
    expect(h.portal.textContent).toContain(notice);
    expect(h.portal.textContent).not.toContain(confirm);
    expect(h.portal.textContent).not.toContain(destination.id);
  },
);

it('renders sensitive column warnings with labels and 1-based fallbacks', async () => {
  const table = {
    id: 'table',
    title: 'Data',
    type: 'table',
    scope: {
      sourceType: 'CSV',
      selection: 'A1',
      capturedAt: '2026-01-01T00:00:00Z',
      actualRows: 0,
      actualColumns: 3,
      availableRows: null,
      availableColumns: null,
      sampled: true,
      truncated: false,
    },
    columns: [
      { key: 'a', label: 'Email' },
      { key: 'b', label: 'Name' },
      { key: 'c', label: '' },
    ],
    rows: [],
  };
  get.mockResolvedValueOnce({
    revision: 3,
    document: { ...doc, blocks: [table] },
  });
  prepare.mockResolvedValueOnce({
    ...prepared(),
    checks: {
      sensitiveHeader: false,
      blocks: [
        {
          blockId: 'table',
          sampled: true,
          truncated: false,
          sensitiveText: false,
          sensitiveColumns: [0, 2],
        },
      ],
    },
  });
  await mount();
  await click(review);
  expect(h.portal.textContent).toContain(
    'Data: Analysis sample · Possibly sensitive columns: Email, 3',
  );
});

it('shows copied feedback briefly and restarts it after reset', async () => {
  await mount();
  vi.useFakeTimers();
  prepare.mockResolvedValueOnce(prepared());
  publish.mockResolvedValueOnce(published);
  await click(review);
  await click(confirm);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await click('Copy link');
  expect(h.portal.textContent).toContain('Copied!');
  await tick(2000);
  expect(h.portal.textContent).not.toContain('Copied!');
  await click('Copy link');
  expect(h.portal.textContent).toContain('Copied!');
  expect(writeText).toHaveBeenCalledTimes(2);
});
it('keeps a published link through edits and updates it on a new publication', async () => {
  await mount();
  vi.useFakeTimers();
  prepare.mockResolvedValueOnce(prepared());
  publish.mockResolvedValueOnce(published);
  await click(review);
  await click(confirm);
  expect(h.portal.textContent).toContain(published.url);
  expect(h.portal.textContent).not.toContain('Check the scope and data');
  expect(h.portal.textContent).not.toContain('Confirm before');
  expect(h.portal.textContent?.split(destination.id)).toHaveLength(3);
  expect(
    [...h.portal.querySelectorAll('button')].filter((b) =>
      [review, confirm, 'Publish publicly'].includes(b.textContent ?? ''),
    ),
  ).toHaveLength(0);
  expect(publish).toHaveBeenCalledTimes(1);
  input('Changed title');
  expect(h.portal.textContent).toContain(published.url);
  expect(h.portal.textContent).not.toContain(confirm);
  await tick(500);
  expect(h.portal.textContent).toContain(published.url);
  expect(h.portal.textContent).toContain('v3');
  expect(put).toHaveBeenCalledTimes(1);
  expect(
    [...h.portal.querySelectorAll('button')].some(
      (b) => b.textContent === review,
    ),
  ).toBe(true);
  const nextPublicationId = 'pub2';
  prepare.mockResolvedValueOnce({
    ...prepared(),
    revision: 4,
    publicationId: nextPublicationId,
  });
  publish.mockResolvedValueOnce({
    ...published,
    publicationId: nextPublicationId,
    url: `${destination.id}/${nextPublicationId}/index.html`,
  });
  await click(review);
  await click(confirm);
  expect(h.portal.textContent).toContain(
    `${destination.id}/${nextPublicationId}/index.html`,
  );
  expect(h.portal.textContent).toContain(published.url);
  expect(h.portal.textContent).toContain('v4');
  for (const revision of [3, 4]) {
    expect(
      h.portal.querySelector(`button[aria-label="Copy link · v${revision}"]`),
    ).not.toBeNull();
  }
});

it('keeps a published link after closing and reopening the dialog', async () => {
  prepare.mockResolvedValueOnce(prepared());
  publish.mockResolvedValueOnce(published);
  function Host() {
    const report = useSessionReport({ ...target, cwd: '/test' }, false);
    return (
      <>
        <button onClick={report.openFromHeader}>Open report</button>
        {report.editor}
      </>
    );
  }
  await h.render(<Host />);
  await act(async () => {
    h.host.querySelector('button')!.click();
    await import('./SessionReport');
  });
  await vi.waitFor(() =>
    expect(h.portal.querySelector('input')).not.toBeNull(),
  );
  await click(review);
  await click(confirm);
  expect(h.portal.textContent).toContain(published.url);
  const closeButton = h.portal.querySelector<HTMLButtonElement>(
    '[data-slot="dialog-close"]',
  )!;
  await act(async () => closeButton.click());
  expect(h.portal.querySelector('[data-web-shell-session-report]')).toBeNull();
  await act(async () => h.host.querySelector('button')!.click());
  await vi.waitFor(() =>
    expect(
      h.portal.querySelector('[data-web-shell-session-report]'),
    ).not.toBeNull(),
  );
  expect(h.portal.textContent).toContain(published.url);
});

it('isolates published links when the API client changes', async () => {
  prepare.mockResolvedValueOnce(prepared());
  publish.mockResolvedValueOnce({
    publicationId: published.publicationId,
    status: 'published',
    registration: 'failed',
    url: published.url,
  });
  const apiB = {
    ...target.api,
    get: vi
      .fn()
      .mockRejectedValueOnce({ status: 403 })
      .mockResolvedValueOnce({ revision: doc.revision, document: doc }),
  };
  let switchClient!: () => void;
  function Host() {
    const [useB, setUseB] = useState(false);
    switchClient = () => setUseB(true);
    const report = useSessionReport(
      { ...target, api: useB ? apiB : target.api, cwd: '/test' },
      false,
    );
    return (
      <>
        <button onClick={report.openFromHeader}>Open report</button>
        {report.editor}
      </>
    );
  }
  await h.render(<Host />);
  await act(async () => {
    h.host.querySelector('button')!.click();
    await import('./SessionReport');
  });
  await vi.waitFor(() =>
    expect(h.portal.querySelector('input')).not.toBeNull(),
  );
  await click(review);
  await click(confirm);
  expect(h.portal.textContent).toContain(published.url);
  const closeButton = h.portal.querySelector<HTMLButtonElement>(
    '[data-slot="dialog-close"]',
  )!;
  await act(async () => closeButton.click());
  await act(async () => switchClient());
  await act(async () => h.host.querySelector('button')!.click());
  await vi.waitFor(() => expect(h.portal.textContent).toContain('Retry'));
  expect(h.portal.textContent).not.toContain(published.url);
  expect(h.portal.querySelector('button[aria-label^="Copy link"]')).toBeNull();
  await click('Retry');
  expect(title().value).toBe(doc.title);
  expect(h.portal.textContent).not.toContain(published.url);
  expect(h.portal.textContent).toContain(review);
});

it('keeps the destination visible and offers review again after an unknown outcome', async () => {
  await mount();
  vi.useFakeTimers();
  prepare.mockResolvedValueOnce(prepared());
  publish.mockResolvedValueOnce({ publicationId: 'pub', status: 'unknown' });
  await click(review);
  await click(confirm);
  expect(h.portal.textContent).toContain(
    'Publication outcome unknown. Check the destination before publishing again.',
  );
  expect(h.portal.textContent).toContain(destination.id);
  expect(h.portal.textContent).not.toContain('Check the scope and data');
  expect(h.portal.textContent).not.toContain('Confirm before');
  expect(
    [...h.portal.querySelectorAll('button')].filter(
      (b) => b.textContent === review,
    ),
  ).toHaveLength(1);
  expect(
    [...h.portal.querySelectorAll('button')].some(
      (b) => (b.textContent ?? '').toLowerCase() === 'cancel',
    ),
  ).toBe(false);
  await tick(60000);
  expect(h.portal.textContent).toContain(
    'Publication outcome unknown. Check the destination before publishing again.',
  );
  expect(h.portal.textContent).not.toContain('Confirmation expired or invalid');
  expect(h.portal.textContent).toContain(destination.id);
  prepare.mockResolvedValueOnce({ ...prepared(), publicationId: 'pub2' });
  await click(review);
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(h.portal.textContent).toContain(confirm);
});
it('routes a rejected forced re-prepare to the conflict alert', async () => {
  await mount();
  prepare.mockResolvedValueOnce(prepared());
  publish.mockResolvedValueOnce({ publicationId: 'pub', status: 'unknown' });
  await click(review);
  await click(confirm);
  prepare.mockRejectedValueOnce({ status: 409 });
  await click(review);
  vi.useFakeTimers();
  input('Keep my local change');
  await tick(500);
  expect(put).not.toHaveBeenCalled();
  expect(h.portal.textContent).toContain('The server version changed');
  expect(h.portal.textContent).not.toContain('Confirmation expired or invalid');
  expect(h.portal.textContent).not.toContain(confirm);
});

it('keeps the unknown outcome after autosave remounts the publication control', async () => {
  await mount();
  vi.useFakeTimers();
  prepare.mockResolvedValueOnce(prepared());
  publish.mockResolvedValueOnce({ publicationId: 'pub', status: 'unknown' });
  await click(review);
  await click(confirm);
  expect(h.portal.textContent).toContain('Publication outcome unknown');
  input('Changed title');
  await tick(500);
  expect(h.portal.textContent).toContain('Publication outcome unknown');
  expect(h.portal.textContent).toContain(published.url);
  prepare.mockResolvedValueOnce({
    ...prepared(),
    revision: 4,
    publicationId: 'later',
  });
  publish.mockResolvedValueOnce({
    ...published,
    publicationId: 'later',
    url: destination.id + '/later/index.html',
  });
  await click(review);
  await click(confirm);
  expect(h.portal.textContent).toContain('Publication outcome unknown');
  expect(h.portal.textContent).toContain(published.url);
  expect(h.portal.textContent).toContain('/later/index.html');
});

it('keeps the unknown outcome after closing and reopening the dialog', async () => {
  prepare.mockResolvedValueOnce(prepared());
  publish.mockResolvedValueOnce({ publicationId: 'pub', status: 'unknown' });
  function Host() {
    const report = useSessionReport({ ...target, cwd: '/test' }, false);
    return (
      <>
        <button onClick={report.openFromHeader}>Open report</button>
        {report.editor}
      </>
    );
  }
  await h.render(<Host />);
  await act(async () => {
    h.host.querySelector('button')!.click();
    await import('./SessionReport');
  });
  await vi.waitFor(() =>
    expect(h.portal.querySelector('input')).not.toBeNull(),
  );
  await click(review);
  await click(confirm);
  expect(h.portal.textContent).toContain('Publication outcome unknown');
  const closeButton = h.portal.querySelector<HTMLButtonElement>(
    '[data-slot="dialog-close"]',
  )!;
  await act(async () => closeButton.click());
  expect(h.portal.querySelector('[data-web-shell-session-report]')).toBeNull();
  await act(async () => h.host.querySelector('button')!.click());
  await vi.waitFor(() =>
    expect(h.portal.querySelector('input')).not.toBeNull(),
  );
  expect(h.portal.textContent).toContain('Publication outcome unknown');
  expect(h.portal.textContent).toContain(destination.id);
});

it('keeps the destination visible when a forced re-prepare fails', async () => {
  await mount();
  prepare.mockResolvedValueOnce(prepared());
  publish.mockResolvedValueOnce({ publicationId: 'pub', status: 'unknown' });
  await click(review);
  await click(confirm);
  prepare.mockRejectedValueOnce(new Error('offline'));
  await click(review);
  expect(h.portal.textContent).toContain(
    'Could not check publication. Try again.',
  );
  expect(h.portal.textContent).toContain(published.url);
  expect(h.portal.textContent).toContain('Publication outcome unknown');
  expect(publish).toHaveBeenCalledOnce();
});

it('focuses the review content and then the published result', async () => {
  await mount();
  prepare.mockResolvedValueOnce({
    ...prepared(),
    destination: { ...destination, visibility: 'public-read' },
  });
  await click(review);
  expect(document.activeElement).not.toBe(document.body);
  expect(document.activeElement?.textContent).toContain(destination.id);
  expect(document.activeElement?.textContent).toContain(
    'Public: anyone with the link can read this report.',
  );
  publish.mockResolvedValueOnce(published);
  await click('Publish publicly');
  expect(document.activeElement).not.toBe(document.body);
  expect(document.activeElement?.textContent).toContain(published.url);
});

const renderPaused = (paused: boolean) =>
  h.render(
    <SessionReport
      target={target}
      additions={[]}
      close={close}
      paused={paused}
    />,
  );

it('announces an expired review when the stream pauses', async () => {
  await renderPaused(false);
  prepare.mockResolvedValueOnce(prepared());
  await click(review);
  expect(h.portal.textContent).toContain('Check the scope and data');
  await renderPaused(true);
  expect(h.portal.textContent).toContain(
    'Confirmation expired or invalid. Review again.',
  );
});

it('keeps an unknown publication destination across a stream pause', async () => {
  await renderPaused(false);
  prepare.mockResolvedValueOnce(prepared());
  publish.mockResolvedValueOnce({ publicationId: 'pub', status: 'unknown' });
  await click(review);
  await click(confirm);
  expect(h.portal.textContent).toContain('Publication outcome unknown');
  await renderPaused(true);
  expect(h.portal.textContent).toContain('Publication outcome unknown');
  expect(h.portal.textContent).toContain(destination.id);
});

it('hides publication controls when the capability is off', async () => {
  await h.render(
    <SessionReport
      target={{ ...target, publishEnabled: false }}
      additions={[]}
      close={close}
    />,
  );
  expect(h.portal.querySelector('input')).not.toBeNull();
  expect(
    [...h.portal.querySelectorAll('button')].some(
      (b) => b.textContent === review,
    ),
  ).toBe(false);
});

it('keeps a review retry after a forbidden response', async () => {
  await mount();
  prepare
    .mockRejectedValueOnce({ status: 403 })
    .mockResolvedValueOnce(prepared());
  await click(review);
  expect(h.portal.textContent).toContain(
    'Publication is unavailable right now',
  );
  const button = [...h.portal.querySelectorAll('button')].find(
    (b) => b.textContent === review,
  )!;
  expect(button.disabled).toBe(false);
  await click(review);
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(h.portal.textContent).toContain(confirm);
});

it.each([400, 413])(
  'reports prepare %i without the draft limit alert',
  async (status) => {
    await mount();
    prepare.mockRejectedValueOnce({ status }).mockResolvedValueOnce(prepared());
    await click(review);
    expect(h.portal.textContent).toContain(
      'Publication rejected: the report is too large or invalid.',
    );
    expect(h.portal.textContent).not.toContain('Check titles and limits');
    const button = [...h.portal.querySelectorAll('button')].find(
      (b) => b.textContent === review,
    )!;
    expect(button.disabled).toBe(false);
    await click(review);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(h.portal.textContent).toContain(confirm);
  },
);

it('keeps the published link when reopening after a failed draft reload', async () => {
  prepare.mockResolvedValueOnce(prepared());
  publish.mockResolvedValueOnce(published);
  function Host() {
    const report = useSessionReport({ ...target, cwd: '/test' }, false);
    return (
      <>
        <button onClick={report.openFromHeader}>Open report</button>
        {report.editor}
      </>
    );
  }
  await h.render(<Host />);
  await act(async () => {
    h.host.querySelector('button')!.click();
    await import('./SessionReport');
  });
  await vi.waitFor(() =>
    expect(h.portal.querySelector('input')).not.toBeNull(),
  );
  await click(review);
  await click(confirm);
  expect(h.portal.textContent).toContain(published.url);
  const closeButton = h.portal.querySelector<HTMLButtonElement>(
    '[data-slot="dialog-close"]',
  )!;
  await act(async () => closeButton.click());
  expect(h.portal.querySelector('[data-web-shell-session-report]')).toBeNull();
  get.mockRejectedValueOnce(new Error('offline'));
  await act(async () => h.host.querySelector('button')!.click());
  await vi.waitFor(() =>
    expect(
      h.portal.querySelector('[data-web-shell-session-report]'),
    ).not.toBeNull(),
  );
  await vi.waitFor(() => expect(h.portal.textContent).toContain(published.url));
});

it.each([502, 504])(
  'retains the attempted path after HTTP %i and a later success',
  async (status) => {
    await mount();
    prepare
      .mockResolvedValueOnce(prepared())
      .mockResolvedValueOnce({ ...prepared(), publicationId: 'another' });
    publish.mockRejectedValueOnce({ status }).mockResolvedValueOnce({
      ...published,
      publicationId: 'another',
      url: destination.id + '/another/index.html',
    });
    await click(review);
    await click(confirm);
    expect(h.portal.textContent).toContain('Publication outcome unknown');
    expect(h.portal.textContent).toContain(published.url);
    expect(h.portal.textContent).not.toContain('Copy link');
    expect(publish).toHaveBeenCalledOnce();
    await click(review);
    await click(confirm);
    expect(h.portal.textContent).toContain(published.url);
    expect(h.portal.textContent).toContain('/another/index.html');
    expect(publish).toHaveBeenCalledTimes(2);
  },
);

it.each(['unknown', 'failed'])(
  'keeps the %s publication after deleting and replacing its draft',
  async (kind) => {
    function Host() {
      const report = useSessionReport({ ...target, cwd: '/test' });
      return (
        <>
          <button onClick={report.openFromHeader}>Open report</button>
          {report.editor}
        </>
      );
    }
    const open = async () => {
      await act(async () => h.host.querySelector('button')!.click());
      await vi.waitFor(() =>
        expect(h.portal.querySelector('input')).not.toBeNull(),
      );
    };
    await h.render(<Host />);
    await open();
    prepare.mockResolvedValueOnce(prepared());
    publish.mockResolvedValueOnce(
      kind === 'unknown'
        ? { publicationId: 'pub', status: 'unknown' }
        : { ...published, registration: 'failed' },
    );
    await click(review);
    await click(confirm);
    const prompt = vi.spyOn(window, 'confirm').mockReturnValue(true);
    await click('Delete report?');
    expect(prompt).toHaveBeenCalledWith(
      expect.stringContaining('does not revoke'),
    );
    expect(remove).toHaveBeenCalledOnce();
    get.mockResolvedValueOnce({ revision: 4, document: null });
    await open();
    expect(h.portal.textContent).toContain(published.url);
    await act(async () =>
      h.portal
        .querySelector<HTMLButtonElement>('[data-slot="dialog-close"]')!
        .click(),
    );
    get.mockResolvedValueOnce({
      revision: 5,
      document: { ...doc, id: 'new', revision: 5 },
    });
    await open();
    expect(h.portal.textContent).toContain(published.url);
    expect(h.portal.textContent).toContain(
      kind === 'unknown'
        ? 'Publication outcome unknown'
        : 'artifact registration failed',
    );
    expect(h.portal.textContent).toContain(review);
    expect(publish).toHaveBeenCalledOnce();
  },
);
