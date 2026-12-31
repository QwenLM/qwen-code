// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  LocalWorkersContext,
  LocalWorkersPage,
  useLocalWorkersNavigation,
} from './LocalWorkersPage';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function workers(
  items: unknown[],
  truncated = false,
  itemsTruncated = false,
  rssSampled: number | null = 2,
) {
  return {
    workers: {
      total: items.length,
      alive: items.filter((i) => (i as { alive: boolean }).alive).length,
      ready: 0,
      stale: 0,
      retired: 0,
      truncated,
      itemsTruncated,
      totalRssBytes: 1048576,
      ...(rssSampled === null ? {} : { rssSampled }),
      items,
    },
  };
}

function click(host: HTMLElement, label: string) {
  const button = [...host.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === label,
  );
  expect(button, `button ${label}`).toBeDefined();
  return act(async () => button!.click());
}

it('groups live records by PID and reports each truncation flag separately', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const request = vi.fn(async () =>
    Response.json(
      workers(
        [
          { id: 'live-a', pid: 11, state: 'READY', alive: true, version: 3 },
          { id: 'live-b', pid: 11, state: 'READY', alive: true, version: 3 },
          { id: 'live-c', pid: 22, state: 'READY', alive: true, version: 3 },
          { id: 'old', pid: 11, state: 'RETIRED', alive: false, version: 3 },
        ],
        true,
        false,
      ),
    ),
  );
  try {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <LocalWorkersContext.Provider value={request}>
            <LocalWorkersPage close={vi.fn()} />
          </LocalWorkersContext.Provider>
        </I18nProvider>,
      ),
    );
    const articles = host.querySelectorAll('article');
    expect(articles).toHaveLength(2);
    expect(articles[0].textContent).toContain('live-a');
    expect(articles[0].textContent).toContain('live-b');
    expect(articles[0].textContent).not.toContain('live-c');
    expect(articles[1].textContent).toContain('live-c');
    expect(host.querySelector('details')?.textContent).toContain('old');
    expect(host.querySelector('details')?.textContent).not.toContain('live-a');
    const counts = [...host.querySelectorAll('dd')].map((d) => d.textContent);
    expect(counts[0]).toBe('2');
    expect(counts[1]).toBe('4');
    expect(host.textContent).toContain('256 newest');
    expect(host.textContent).not.toContain('first 50');
    expect(host.textContent).toContain('2 sampled');
    expect(document.activeElement?.getAttribute('aria-label')).toBe(
      'Worker management',
    );
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('reports a summarized-page truncation without claiming a scan cap', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const request = vi.fn(async () =>
    Response.json(
      workers(
        [
          {
            id: 'live',
            pid: 11,
            state: 'READY',
            alive: true,
            version: 3,
          },
        ],
        false,
        true,
        null,
      ),
    ),
  );
  try {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <LocalWorkersContext.Provider value={request}>
            <LocalWorkersPage close={vi.fn()} />
          </LocalWorkersContext.Provider>
        </I18nProvider>,
      ),
    );
    expect(host.textContent).toContain('first 50');
    expect(host.textContent).not.toContain('256 newest');
    expect(host.textContent).not.toContain('sampled');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('closes the page before running a wrapped navigation action', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const action = vi.fn();
  const onDismiss = vi.fn();
  const request = vi.fn(async () => Response.json(workers([])));
  function Probe() {
    const nav = useLocalWorkersNavigation(() => {}, onDismiss);
    return (
      <>
        {nav.entry}
        {nav.page}
        <button type="button" onClick={nav.leave(action)}>
          go
        </button>
      </>
    );
  }
  try {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <LocalWorkersContext.Provider value={request}>
            <Probe />
          </LocalWorkersContext.Provider>
        </I18nProvider>,
      ),
    );
    await click(host, 'Worker management');
    expect(
      host.querySelector('section[aria-label="Worker management"]'),
    ).not.toBeNull();
    await click(host, 'go');
    expect(action).toHaveBeenCalledTimes(1);
    expect(
      host.querySelector('section[aria-label="Worker management"]'),
    ).toBeNull();
    await click(host, 'Worker management');
    const closeButton = host.querySelector<HTMLButtonElement>(
      'button[aria-label="close"]',
    );
    expect(closeButton).not.toBeNull();
    await act(async () => {
      closeButton!.click();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(
      host.querySelector('section[aria-label="Worker management"]'),
    ).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('closes when the bound session changes', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const request = vi.fn(async () => Response.json(workers([])));
  function Probe({ session }: { session: string }) {
    const nav = useLocalWorkersNavigation(() => {}, undefined, session);
    return (
      <>
        {nav.entry}
        {nav.page}
      </>
    );
  }
  const tree = (session: string) => (
    <I18nProvider language="en">
      <LocalWorkersContext.Provider value={request}>
        <Probe session={session} />
      </LocalWorkersContext.Provider>
    </I18nProvider>
  );
  try {
    await act(async () => root.render(tree('a')));
    await click(host, 'Worker management');
    expect(
      host.querySelector('section[aria-label="Worker management"]'),
    ).not.toBeNull();
    await act(async () => root.render(tree('b')));
    expect(
      host.querySelector('section[aria-label="Worker management"]'),
    ).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('uses current-boot metadata and flags previous-boot records under one PID', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const request = vi.fn(async () =>
    Response.json(
      workers([
        {
          id: 'prev',
          pid: 11,
          state: 'READY',
          alive: true,
          sameBoot: false,
          rssBytes: 1048576,
          startedAt: '2020-01-01T00:00:00.000Z',
        },
        {
          id: 'cur',
          pid: 11,
          state: 'READY',
          alive: true,
          sameBoot: true,
          rssBytes: 2097152,
          startedAt: '2026-12-30T00:00:00.000Z',
        },
      ]),
    ),
  );
  try {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <LocalWorkersContext.Provider value={request}>
            <LocalWorkersPage close={vi.fn()} />
          </LocalWorkersContext.Provider>
        </I18nProvider>,
      ),
    );
    const article = host.querySelector('article')!;
    expect(host.querySelectorAll('article')).toHaveLength(1);
    expect([...host.querySelectorAll('dd')][0].textContent).toBe('1');
    expect(article.textContent).toContain('2.0 MiB');
    expect(article.textContent).not.toContain('1.0 MiB');
    expect(article.textContent).toContain('previous boot');
    expect(article.textContent).toContain(
      new Date('2026-12-30T00:00:00.000Z').toLocaleString('en'),
    );
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('does not show a placeholder PID for records that never started', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const request = vi.fn(async () =>
    Response.json(
      workers([
        {
          id: 'launch',
          pid: 0,
          state: 'LAUNCHING',
          alive: false,
          sameBoot: true,
        },
      ]),
    ),
  );
  try {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <LocalWorkersContext.Provider value={request}>
            <LocalWorkersPage close={vi.fn()} />
          </LocalWorkersContext.Provider>
        </I18nProvider>,
      ),
    );
    expect(host.querySelector('details')?.textContent).toContain('LAUNCHING');
    expect(host.querySelector('details')?.textContent).not.toContain('PID');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('closes when switching from a session to no session', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const request = vi.fn(async () => Response.json(workers([])));
  function Probe({ session }: { session?: string }) {
    const nav = useLocalWorkersNavigation(() => {}, undefined, session);
    return (
      <>
        {nav.entry}
        {nav.page}
      </>
    );
  }
  const tree = (session?: string) => (
    <I18nProvider language="en">
      <LocalWorkersContext.Provider value={request}>
        <Probe session={session} />
      </LocalWorkersContext.Provider>
    </I18nProvider>
  );
  try {
    await act(async () => root.render(tree('a')));
    await click(host, 'Worker management');
    expect(
      host.querySelector('section[aria-label="Worker management"]'),
    ).not.toBeNull();
    await act(async () => root.render(tree(undefined)));
    expect(
      host.querySelector('section[aria-label="Worker management"]'),
    ).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
