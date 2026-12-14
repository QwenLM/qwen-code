/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { AcpSessionBridge } from '@qwen-code/acp-bridge';
import { createServeApp } from '../server.js';

function makeBridge() {
  const getSessionTaskRuntime = vi.fn(
    async (
      sessionId: string,
      taskId: string,
      options?: { tailBytes?: number },
    ) => ({
      v: 1 as const,
      sessionId,
      taskId,
      runtime: {
        outputTail:
          options?.tailBytes !== undefined
            ? `tail:${options.tailBytes}`
            : 'tail:default',
      },
    }),
  );
  const bridge = {
    getSession: vi.fn((id: string) =>
      id === 'sess-1' ? { sessionId: 'sess-1', workspaceCwd: '/tmp' } : null,
    ),
    getSessionTaskRuntime,
    isChannelLive: () => true,
  } as unknown as AcpSessionBridge;
  return { bridge, getSessionTaskRuntime };
}

describe('GET /session/:id/tasks/:taskId/runtime tailBytes validation', () => {
  it('calls bridge with 2 arguments when tailBytes is omitted and forwards valid tailBytes', async () => {
    const { bridge, getSessionTaskRuntime } = makeBridge();
    const app = createServeApp(
      {
        hostname: '127.0.0.1',
        port: 4182,
        workspace: '/tmp',
        requireAuth: false,
        mode: 'http-bridge',
      },
      undefined,
      { bridge },
    );

    const defaultRes = await request(app)
      .get('/session/sess-1/tasks/bg_1/runtime')
      .set('Host', '127.0.0.1:4182');
    expect(defaultRes.status).toBe(200);
    expect(defaultRes.body.runtime.outputTail).toBe('tail:default');
    expect(getSessionTaskRuntime).toHaveBeenNthCalledWith(1, 'sess-1', 'bg_1');

    const expandedRes = await request(app)
      .get('/session/sess-1/tasks/bg_1/runtime?tailBytes=65536')
      .set('Host', '127.0.0.1:4182');
    expect(expandedRes.status).toBe(200);
    expect(expandedRes.body.runtime.outputTail).toBe('tail:65536');
    expect(getSessionTaskRuntime).toHaveBeenNthCalledWith(2, 'sess-1', 'bg_1', {
      tailBytes: 65536,
    });
  });

  it.each(['0', '-10', 'abc', '12.5', '999999999999999999999', ''])(
    'rejects invalid tailBytes=%s with 400 without calling bridge',
    async (bad) => {
      const { bridge, getSessionTaskRuntime } = makeBridge();
      const app = createServeApp(
        {
          hostname: '127.0.0.1',
          port: 4182,
          workspace: '/tmp',
          requireAuth: false,
          mode: 'http-bridge',
        },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .get(
          `/session/sess-1/tasks/bg_1/runtime?tailBytes=${encodeURIComponent(bad)}`,
        )
        .set('Host', '127.0.0.1:4182');
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('tailBytes');
      expect(getSessionTaskRuntime).not.toHaveBeenCalled();
    },
  );
});
