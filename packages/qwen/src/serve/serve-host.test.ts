/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const unpackWebShell = vi.hoisted(() => vi.fn(() => '/unpacked'));
vi.mock('../aot/web-shell.js', () => ({ unpackWebShell }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('unpacks the Web Shell the build embedded beside its own directory', async () => {
  const embedded = { key: '1.0.0-abc', files: { 'index.html': 6 } };
  vi.stubGlobal('__QWEN_WEB_SHELL__', JSON.stringify(embedded));
  const { qwenServeHost } = await import('./serve-host.js');
  expect(qwenServeHost.unpackWebShell!('/cache')).toBe('/unpacked');
  expect(unpackWebShell).toHaveBeenCalledWith(
    embedded,
    path.resolve(import.meta.dirname, '..', 'web-shell'),
    '/cache',
  );
});

it('leaves Web Shell to the daemon on Node', async () => {
  const { qwenServeHost } = await import('./serve-host.js');
  expect(qwenServeHost.unpackWebShell).toBeUndefined();
});

it('keeps checkout eager until the ACP child can materialize worktrees', async () => {
  const { qwenServeHost } = await import('./serve-host.js');
  expect(qwenServeHost.supportsLazyWorktree).not.toBe(true);
});

it('omits context item and message reads until the ACP child implements them', async () => {
  const { qwenServeHost } = await import('./serve-host.js');
  expect(qwenServeHost.supportsContextUsageItem).not.toBe(true);
  expect(qwenServeHost.supportsContextUsageMessages).not.toBe(true);
});
