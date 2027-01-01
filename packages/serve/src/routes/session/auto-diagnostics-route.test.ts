/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { sendAutoDiagnostics } from './auto-diagnostics-route.js';

it.each(['missing', 'untrusted', 'moved', 'closed', 'error'])(
  'withholds diagnostics when %s',
  async (reason) => {
    const res = {
      set: vi.fn(),
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    };
    const stage = { source: 'mainModel', model: 'main' };
    const read = vi.fn(async () => {
      if (reason === 'error') throw new Error('private');
      return {
        sessionId: 'a',
        autoDiagnostics: {
          stage1: stage,
          stage2: stage,
          mainFallback: null,
          health: { state: 'closed' },
          findings: [],
        },
      };
    });
    const runtime = {
      trusted: reason !== 'untrusted',
      bridge: { getSessionAutoDiagnostics: read },
      generationGuard: {
        assertOpen() {
          if (reason === 'closed' && read.mock.calls.length)
            throw new Error('closed');
        },
      },
    };
    const registry = {
      resolveLiveSessionOwner: () => ({
        kind: 'found',
        runtime:
          reason === 'missing' || (reason === 'moved' && read.mock.calls.length)
            ? {}
            : runtime,
      }),
    };
    await sendAutoDiagnostics(
      res as never,
      'a',
      runtime as never,
      registry as never,
    );
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(read).toHaveBeenCalledTimes(
      reason === 'untrusted' || reason === 'missing' ? 0 : 1,
    );
    expect(res.json).toHaveBeenCalledWith(
      reason === 'missing'
        ? { autoDiagnostics: null }
        : { sessionId: 'a', autoDiagnostics: null },
    );
  },
);
