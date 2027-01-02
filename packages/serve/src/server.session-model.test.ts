/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  baseOpts,
  createServeApp,
  fakeBridge,
  request,
} from './__tests__/server-test-fixture.js';

describe('POST /session/:id/model persistence', () => {
  it('accepts null model metadata without changing the default request', async () => {
    const bridge = fakeBridge();
    const app = createServeApp(baseOpts, undefined, { bridge });
    const res = await request(app)
      .post('/session/session-A/model')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ modelId: 'qwen3-coder', _meta: null });

    expect(res.status).toBe(200);
    expect(bridge.setModelCalls[0]?.req).toEqual({
      sessionId: 'session-A',
      modelId: 'qwen3-coder',
      _meta: null,
    });
  });

  it.each([false, true])(
    'maps persistDefault %s before the model mutation',
    async (persistDefault) => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/model')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          modelId: 'qwen3-coder',
          sessionId: 'forged-session',
          persistDefault,
          _meta: { unrelated: 'retained' },
        });
      expect(res.status).toBe(200);
      expect(bridge.setModelCalls[0]?.req).toMatchObject({
        sessionId: 'session-A',
        modelId: 'qwen3-coder',
        _meta: {
          unrelated: 'retained',
          'qwen.session.modelPersistDefault': persistDefault,
        },
      });
      expect(bridge.setModelCalls[0]?.req).not.toHaveProperty('persistDefault');
    },
  );

  it.each([
    { persistDefault: null },
    { persistDefault: 'false' },
    { persistDefault: 0 },
    {
      persistDefault: false,
      _meta: { 'qwen.session.modelPersistDefault': true },
    },
  ])(
    'rejects invalid or conflicting persistence before mutation: %j',
    async (options) => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/model')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ modelId: 'qwen3-coder', ...options });
      expect(res.status).toBe(400);
      expect(bridge.setModelCalls).toHaveLength(0);
    },
  );

  it('keeps sandboxed switches session-only even with explicit persistence', async () => {
    const bridge = fakeBridge();
    const app = createServeApp(baseOpts, undefined, {
      bridge,
      executionSandbox: {
        backend: 'bwrap',
        filesystem: 'workspace-write',
        network: 'closed',
      },
    });
    const res = await request(app)
      .post('/session/session-A/model')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({
        modelId: 'qwen3-coder',
        persistDefault: true,
        _meta: { unrelated: 'retained' },
      });

    expect(res.status).toBe(200);
    expect(bridge.setModelCalls[0]?.req).toEqual({
      sessionId: 'session-A',
      modelId: 'qwen3-coder',
      _meta: {
        unrelated: 'retained',
        'qwen.session.modelPersistDefault': false,
      },
    });
  });
});
