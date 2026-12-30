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
import { LocalWorkersContext, LocalWorkersPage } from './LocalWorkersPage';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it('keeps inactive records out of live PID groups and flags partial scans', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const request = vi.fn(async () =>
    Response.json({
      workers: {
        total: 51,
        alive: 2,
        ready: 2,
        stale: 0,
        retired: 49,
        truncated: true,
        itemsTruncated: true,
        items: [
          { id: 'live', pid: 11, state: 'READY', alive: true, version: 3 },
          { id: 'old', pid: 11, state: 'RETIRED', alive: false, version: 3 },
        ],
      },
    }),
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
    expect(host.querySelector('article')?.textContent).toContain('live');
    expect(host.querySelector('article')?.textContent).not.toContain('RETIRED');
    expect(host.querySelector('details')?.textContent).toContain('RETIRED');
    expect(host.textContent).toContain('256');
    expect(host.textContent).toContain('50');
    expect(host.textContent).not.toContain('undefined');
  } finally {
    act(() => root.unmount());
  }
});
