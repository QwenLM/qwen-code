// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The copy-link action has two observable outcomes: the link it writes and the
 * toast it shows when the clipboard rejects. Both are pinned here.
 */

import { afterEach, expect, it, vi } from 'vitest';
import { getTranslator } from '../../i18n';
import { copyManagedSessionLink } from './managed-session-details';

const toast = vi.hoisted(() => vi.fn());
vi.mock('../ToastHost', () => ({ requestToast: toast }));

const clipboard = vi.hoisted(() => vi.fn());
vi.mock('../../utils/clipboard', () => ({ writeClipboardText: clipboard }));

afterEach(() => {
  vi.unstubAllGlobals();
  toast.mockReset();
  clipboard.mockReset();
});

it('writes a managed deep link that keeps the deployment base path', async () => {
  vi.stubGlobal('location', { href: 'https://host.example/app/session/s1' });
  clipboard.mockResolvedValue(undefined);
  const ok = await copyManagedSessionLink('sess-42', getTranslator('en'));
  expect(ok).toBe(true);
  expect(clipboard).toHaveBeenCalledWith(
    'https://host.example/app/?managed=1&managedSession=sess-42',
  );
  expect(toast).toHaveBeenCalledWith('success', expect.any(String), undefined);
});

it('reports a failure instead of a success when the clipboard rejects', async () => {
  vi.stubGlobal('location', { href: 'https://host.example/app/' });
  clipboard.mockRejectedValue(new Error('denied'));
  const ok = await copyManagedSessionLink('sess-42', getTranslator('en'));
  expect(ok).toBe(false);
  expect(toast).toHaveBeenCalledWith('error', expect.any(String), undefined);
  expect(toast).not.toHaveBeenCalledWith(
    'success',
    expect.any(String),
    undefined,
  );
});

it('reports a failure when the link cannot be built', async () => {
  vi.stubGlobal('location', { href: 'javascript:alert(1)' });
  const ok = await copyManagedSessionLink('sess-42', getTranslator('en'));
  expect(ok).toBe(false);
  expect(clipboard).not.toHaveBeenCalled();
  expect(toast).toHaveBeenCalledWith('error', expect.any(String), undefined);
});
