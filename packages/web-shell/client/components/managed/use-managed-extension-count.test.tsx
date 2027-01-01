/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDeferred } from '../../test/deferred';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { useManagedExtensionCount } from './use-managed-extension-count';

const list = vi.fn();
const provider = {
  extensions: { list },
} as unknown as ManagedAgentProvider;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  list.mockReset();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

function Probe() {
  const value = useManagedExtensionCount(provider, 'client', 'a', 'a1');
  return (
    <span data-probe="">
      {value ? `total:${value.extensions.total}` : 'none'}
    </span>
  );
}

const text = () => host.querySelector('[data-probe]')?.textContent;

it('ignores the aborted first read after a strict-mode remount', async () => {
  const first = createDeferred<{ supported: boolean; extensions: [] }>();
  const second = createDeferred<{ supported: boolean; extensions: [] }>();
  list.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  await act(async () =>
    root.render(
      <StrictMode>
        <Probe />
      </StrictMode>,
    ),
  );
  await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  await act(async () => second.resolve({ supported: false, extensions: [] }));
  await act(async () => first.resolve({ supported: true, extensions: [] }));
  expect(text()).toBe('none');
});
