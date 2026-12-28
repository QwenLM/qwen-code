/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ stalled: false }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: (...args: Parameters<typeof actual.open>) =>
      state.stalled ? new Promise(() => {}) : actual.open(...args),
  };
});

const { createAccessAuditSink } = await import('./audit-sink.js');

it('bounds close and flush when the log filesystem stalls', async () => {
  state.stalled = true;
  const sink = createAccessAuditSink('daemon.log');
  sink.write({
    kind: 'http_request',
    timestamp: new Date().toISOString(),
    requestId: 'stalled',
    transport: 'http',
    method: 'GET',
    route: '/',
    status: 200,
    durationMs: 1,
    outcome: 'allowed',
  });
  const started = Date.now();
  await sink.close();
  expect(Date.now() - started).toBeLessThan(1_500);
});
