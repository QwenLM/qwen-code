// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { LocalRuntimeResources } from './LocalRuntimeResources';
import { managedSelectionFromUrl } from './managed-session-storage';

vi.mock('../../navigation', () => ({
  useWebShellNavigation: () => ({ basePath: '/shell' }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const request =
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
const item = {
  id: 'runtime-one',
  workspaceName: 'Project',
  workspaceId: 'w',
  sessions: [{ id: 's&1', title: 'First session' }],
  state: 'idle',
  rssBytes: 1024,
};
let host: HTMLDivElement;
let root: Root;

function Resources() {
  const [open, setOpen] = useState(false);
  return (
    <LocalRuntimeResources
      request={request}
      open={open}
      onOpenChange={setOpen}
    />
  );
}

beforeEach(async () => {
  request.mockReset();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <Resources />
      </I18nProvider>,
    );
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function click(label: string) {
  const button = Array.from(host.querySelectorAll('button')).find(
    (b) => b.textContent === label,
  )!;
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
}

it('loads on demand and keeps unsupported services read-only', async () => {
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await click('Runtime resources');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    'diagnostics remain available',
  );
  expect(host.textContent).not.toContain('Release');
  expect(request).toHaveBeenCalledTimes(1);
});

it('opens the managed chat route without carrying local targets or credentials', async () => {
  const original = location.href;
  try {
    history.replaceState(
      null,
      '',
      '/shell/settings?category=general&workspace=old&managed=0&token=private#token=private',
    );
    request.mockResolvedValueOnce(Response.json({ items: [item] }));
    await click('Runtime resources');
    const link = new URL(host.querySelector('a')!.href);
    expect(link.pathname).toBe('/shell');
    expect(link.href).not.toContain('private');
    expect(link.searchParams.has('workspace')).toBe(false);
    expect(link.searchParams.has('category')).toBe(false);
    history.replaceState(null, '', link);
    expect(managedSelectionFromUrl()).toEqual({
      open: true,
      sessionId: item.sessions[0].id,
    });
  } finally {
    history.replaceState(null, '', original);
  }
});

it.each([
  [{ ...item, sessions: null }],
  [{ ...item, id: '' }],
  [{ ...item, sessions: [{ id: 'broken', title: {} }] }],
  [item, { ...item, workspaceId: 'other' }],
  [{ ...item, external: true }],
  [{ ...item, canReleaseExternal: true }],
  [
    { ...item, external: true, state: 'unknown' },
    { ...item, external: true, state: 'unknown', canReleaseExternal: true },
  ],
  [
    { ...item, state: 'unknown', external: true },
    { ...item, state: 'unknown', external: false },
  ],
  [
    {
      ...item,
      external: true,
      state: 'busy',
      canReleaseExternal: true,
    },
  ],
  [
    {
      ...item,
      external: true,
      state: 'unknown',
      canReleaseExternal: true,
      pid: 42,
    },
  ],
])('fails closed on malformed inventory %#', async (...items) => {
  request.mockResolvedValueOnce(Response.json({ items }));
  await click('Runtime resources');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    'diagnostics remain available',
  );
  expect(host.textContent).not.toContain('Release');
});

it('pages all resources and searches shared sessions by title', async () => {
  const items = Array.from({ length: 51 }, (_, i) => ({
    ...item,
    id: `runtime-${i}`,
    rssBytes: i,
    sessions: [],
  }));
  request.mockResolvedValueOnce(
    Response.json({
      items: [
        ...items,
        item,
        { ...item, sessions: [{ id: 's2', title: 'Another title' }] },
        { ...item, id: 'old-runtime', state: 'retired' },
      ],
    }),
  );
  await click('Runtime resources');
  expect(host.textContent).toContain('1 / 3 · 52');
  expect(host.textContent).not.toContain('old-runtime');
  expect(
    new URL(host.querySelector('a')!.href).searchParams.get('managedSession'),
  ).toBe('s&1');
  await click('next');
  await click('next');
  expect(host.textContent).toContain('runtime-0');
  await act(async () => {
    const search = host.querySelector('input[type="search"]')!;
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(search, 'another');
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(host.textContent).toContain('First session');
  expect(host.textContent).toContain('Another title');
  expect(host.textContent).not.toContain('Release all matching idle (1)');
  expect(host.textContent).not.toContain('Release idle in workspace (1)');
  expect(host.querySelectorAll('button[aria-expanded]')).toHaveLength(1);
  expect(
    Array.from(host.querySelectorAll('button')).filter(
      (b) => b.textContent === 'Release',
    ),
  ).toHaveLength(1);
  expect(host.textContent).not.toContain('runtime-0');
});

it('counts a shared process once and excludes still occupied processes', async () => {
  request.mockResolvedValueOnce(
    Response.json({
      items: [
        { ...item, pid: 1 },
        { ...item, pid: 1, id: 'second' },
        { ...item, pid: 2, id: 'third' },
        { ...item, pid: 2, id: 'busy', state: 'busy' },
      ],
    }),
  );
  await click('Runtime resources');
  expect(host.textContent).toContain('Identified processes: 2');
  expect(host.textContent).toContain('RSS: 2.0 KiB');
  expect(host.textContent).toContain('Estimated reclaimable memory: 1.0 KiB');
  expect(host.textContent).toContain('Shared process');
  await click('Release all matching idle (3)');
  expect(host.querySelector('strong')?.textContent).toMatch(/RSS: 1(\.0)? K/i);
});

it('keeps ambiguous shared runtimes visible but read-only', async () => {
  request.mockResolvedValueOnce(
    Response.json({ items: [item, { ...item, state: 'busy' }] }),
  );
  await click('Runtime resources');
  expect(host.textContent).toContain('Unknown');
  expect(host.textContent).not.toContain('Release');
  expect(host.querySelectorAll('a')).toHaveLength(1);
});

it('does not resubmit or report success for an ambiguous release', async () => {
  let resolve!: (response: Response) => void;
  request
    .mockResolvedValueOnce(Response.json({ items: [item] }))
    .mockReturnValueOnce(
      new Promise<Response>((done) => {
        resolve = done;
      }),
    )
    .mockResolvedValueOnce(Response.json({ items: [] }));
  await click('Runtime resources');
  await click('Release');
  await click('Confirm release');
  expect(
    host.querySelector<HTMLButtonElement>('button[aria-expanded]')?.disabled,
  ).toBe(true);
  expect(host.querySelector('button:not(:disabled)')).toBeNull();
  await act(async () =>
    resolve(
      Response.json({
        results: [
          { id: item.id, released: false },
          { id: item.id, released: true },
        ],
      }),
    ),
  );
  expect(host.textContent).toContain('runtime-one · Unknown');
  expect(request).toHaveBeenCalledTimes(3);
});

it('confirms the exact idle snapshot and reports partial failures after reload', async () => {
  const items = [
    item,
    { ...item, id: 'second' },
    { ...item, id: 'running', state: 'busy' },
    { ...item, id: 'uncertain', state: 'unknown' },
    { ...item, id: 'third', workspaceId: 'other', workspaceName: 'Other' },
  ];
  request
    .mockResolvedValueOnce(Response.json({ items }))
    .mockResolvedValueOnce(
      Response.json({
        results: [
          { id: 'second', released: false },
          { id: item.id, released: true },
        ],
      }),
    )
    .mockResolvedValueOnce(Response.json({ items: [] }));
  await click('Runtime resources');
  await click('Release');
  expect(host.textContent).toContain('Estimated RSS: 1.0 KiB');
  await click('cancel');
  await click('Release all matching idle (3)');
  expect(host.textContent).toContain('Estimated RSS: 3.0 KiB');
  await click('cancel');
  await click('Release idle in workspace (2)');
  expect(host.textContent).toContain('Estimated RSS: 2.0 KiB');
  expect(host.textContent).not.toContain('third');
  expect(request).toHaveBeenCalledTimes(1);
  await click('Confirm release');
  expect(request).toHaveBeenNthCalledWith(
    2,
    '/managed/local/resources/release',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ ids: [item.id, 'second'] }),
    }),
  );
  expect(host.textContent).toContain('runtime-one · Released');
  expect(host.textContent).toContain('second · Not released');
  expect(host.textContent).toContain('No runtime resources yet');
});

const remote = {
  ...item,
  rssBytes: undefined,
  id: 'bound:4',
  state: 'unknown',
  external: true,
  canReleaseExternal: true,
};

it('renders a non-idle external runtime read-only as Unknown', async () => {
  request.mockResolvedValueOnce(
    Response.json({
      items: [{ ...item, external: true, state: 'unknown' }],
    }),
  );
  await click('Runtime resources');
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).toContain('Unknown');
  expect(host.textContent).not.toContain('Release remote runtime');
});

it.each([
  ['Release all matching idle (3)', [item.id, 'second', 'third']],
  ['Release idle in workspace (2)', [item.id, 'second']],
] as const)('excludes remote runtimes from %s', async (action, ids) => {
  const items = [
    item,
    remote,
    { ...item, id: 'second' },
    { ...item, id: 'third', workspaceId: 'other', workspaceName: 'Other' },
  ];
  request
    .mockResolvedValueOnce(Response.json({ items }))
    .mockResolvedValueOnce(Response.json({ results: [] }))
    .mockResolvedValueOnce(Response.json({ items }));
  await click('Runtime resources');
  await click(action);
  expect(host.textContent).not.toContain(remote.id);
  await click('Confirm release');
  expect(request).toHaveBeenNthCalledWith(
    2,
    '/managed/local/resources/release',
    expect.objectContaining({ body: JSON.stringify({ ids }) }),
  );
});

it('labels releasable remote rows apart from bulk-matching idle rows', async () => {
  const items = [
    item,
    remote,
    { ...item, id: 'second' },
    { ...item, id: 'third' },
  ];
  request.mockResolvedValueOnce(Response.json({ items }));
  await click('Runtime resources');
  expect(host.textContent).toContain('Idle (remote)');
  expect(host.textContent).toContain('Release all matching idle (3)');
});

it('previews one remote release without including it in bulk selection', async () => {
  request
    .mockResolvedValueOnce(Response.json({ items: [item, remote] }))
    .mockResolvedValueOnce(
      Response.json({ results: [{ id: 'external/bound:4', released: true }] }),
    )
    .mockResolvedValueOnce(Response.json({ items: [] }));
  await click('Runtime resources');
  expect(host.textContent).not.toContain('Release all matching idle');
  expect(host.textContent).toContain('Idle (remote)');
  expect(host.textContent).toContain('RSS: Unknown');
  await click('Release remote runtime');
  expect(host.textContent).toContain('Release remote runtime');
  expect(host.textContent).not.toContain('Estimated RSS');
  expect(host.textContent).toContain(
    'Sessions and workspace files are preserved',
  );
  await click('cancel');
  expect(request).toHaveBeenCalledTimes(1);
  await click('Release remote runtime');
  await click('Confirm release');
  expect(host.textContent).toContain('bound:4 · Released');
  expect(host.textContent).not.toContain('external/bound:4');
  expect(request).toHaveBeenCalledTimes(3);
  expect(request).toHaveBeenNthCalledWith(
    2,
    '/managed/local/resources/release',
    expect.objectContaining({
      body: JSON.stringify({ ids: ['external/bound:4'] }),
    }),
  );
});
