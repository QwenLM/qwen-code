/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import { createMutationGate } from './auth.js';
import { ClientMcpSenderRegistry } from './acp-http/client-mcp-sender-registry.js';
import { mountWorkspaceGenerationRoutes } from './workspace-generation.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';

function runtime(
  workspaceId: string,
  bridge: AcpSessionBridge,
  { primary = false, trusted = true } = {},
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd: `/workspace/${workspaceId}`,
    sessionRuntimeBaseDir: '/runtime',
    primary,
    trusted,
    bridge,
    env: { mode: 'parent-process', overlayKeys: [] },
    workspaceService: {} as WorkspaceRuntime['workspaceService'],
    routeFileSystemFactory: {} as WorkspaceRuntime['routeFileSystemFactory'],
    clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
  };
}

function buildApp(
  bridge: AcpSessionBridge,
  workspaceRegistry = createWorkspaceRegistry([
    runtime('primary', bridge, { primary: true }),
  ]),
) {
  const app = express();
  app.use(express.json());
  mountWorkspaceGenerationRoutes(app, {
    workspaceRegistry,
    mutate: createMutationGate({ tokenConfigured: true, requireAuth: false }),
    parseClientId: () => undefined,
    safeBody: (req) => req.body as Record<string, unknown>,
  });
  return app;
}

describe('workspace generation route', () => {
  it('streams the session-compatible generation envelope', async () => {
    const bridge = {
      async *generateWorkspaceContent() {
        yield {
          type: 'started',
          requestId: 'request-1',
          model: 'qwen-plus',
          modelSource: 'fast',
        };
        yield {
          type: 'delta',
          requestId: 'request-1',
          seq: 0,
          text: 'hello',
        };
        yield {
          type: 'done',
          requestId: 'request-1',
          model: 'qwen-plus',
          modelSource: 'fast',
          inputTokens: 2,
          outputTokens: 1,
        };
      },
    } as unknown as AcpSessionBridge;

    const res = await request(buildApp(bridge))
      .post('/workspace/generate')
      .send({ prompt: 'Say hello' });

    expect(res.status).toBe(200);
    expect(res.type).toBe('text/event-stream');
    expect(res.text).toContain(': connected\n\n');
    expect(res.text).toContain(
      'event: started\ndata: {"v":1,"type":"started","requestId":"request-1","model":"qwen-plus","modelSource":"fast"}',
    );
    expect(res.text).toContain(
      'event: delta\ndata: {"v":1,"type":"delta","requestId":"request-1","seq":0,"text":"hello"}',
    );
    expect(res.text).toContain('event: done');
  });

  it('returns 501 when the bridge does not support generation', async () => {
    const bridge = {} as AcpSessionBridge;
    const res = await request(buildApp(bridge))
      .post('/workspace/generate')
      .send({ prompt: 'Say hello' });

    expect(res.status).toBe(501);
    expect(res.body.code).toBe('generation_not_supported');
  });

  it('passes generation options to the selected workspace bridge', async () => {
    const primary = {
      generateWorkspaceContent: vi.fn(),
    } as unknown as AcpSessionBridge;
    const generateWorkspaceContent = vi.fn(async function* () {
      yield {
        type: 'done',
        requestId: 'request-2',
        model: 'secondary-fast',
        modelSource: 'fast',
      };
    });
    const secondary = {
      generateWorkspaceContent,
    } as unknown as AcpSessionBridge;
    const registry = createWorkspaceRegistry([
      runtime('primary', primary, { primary: true }),
      runtime('secondary', secondary),
    ]);
    const res = await request(buildApp(primary, registry))
      .post('/workspace/generate')
      .send({
        prompt: '  Say hello  ',
        workspaceId: 'secondary',
        modelPolicy: 'fast-only',
        reasoningEffort: 'low',
      });

    expect(res.status).toBe(200);
    expect(res.text).toContain('"model":"secondary-fast"');
    expect(generateWorkspaceContent).toHaveBeenCalledExactlyOnceWith(
      'Say hello',
      expect.any(AbortSignal),
      undefined,
      { modelPolicy: 'fast-only', reasoningEffort: 'low' },
    );
    expect(primary.generateWorkspaceContent).not.toHaveBeenCalled();
  });

  it.each([
    ['unknown', 400, 'workspace_mismatch'],
    ['/workspace/secondary', 400, 'workspace_mismatch'],
    ['untrusted', 403, 'untrusted_workspace'],
    ['untrusted-draining', 403, 'untrusted_workspace'],
    ['secondary', 503, 'workspace_runtime_unavailable'],
  ])(
    'rejects unavailable selector %s without contacting a bridge',
    async (workspaceId, status, code) => {
      const generateWorkspaceContent = vi.fn();
      const bridge = {
        generateWorkspaceContent,
      } as unknown as AcpSessionBridge;
      const draining = runtime('untrusted-draining', bridge, {
        trusted: false,
      });
      const registry = createWorkspaceRegistry([
        runtime('primary', bridge, { primary: true }),
        runtime('secondary', bridge),
        runtime('untrusted', bridge, { trusted: false }),
        draining,
      ]);
      expect(registry.beginDrain(draining)).toBe(true);
      registry.beginReplacement(
        registry.getEntryByWorkspaceId('secondary')!,
        'next',
      );
      const res = await request(buildApp(bridge, registry))
        .post('/workspace/generate')
        .send({ prompt: 'Say hello', workspaceId });

      expect(res.status).toBe(status);
      expect(res.body.code).toBe(code);
      expect(generateWorkspaceContent).not.toHaveBeenCalled();
    },
  );

  it.each(['fast_model_unavailable', 'reasoning_not_supported'])(
    'streams a safe terminal %s error before any model events',
    async (errorKind) => {
      const bridge = {
        async *generateWorkspaceContent() {
          yield await Promise.reject(
            Object.assign(new Error('provider details'), {
              data: { errorKind },
            }),
          );
        },
      } as unknown as AcpSessionBridge;
      const res = await request(buildApp(bridge))
        .post('/workspace/generate')
        .send({ prompt: 'Say hello', modelPolicy: 'fast-only' });

      expect(res.status).toBe(200);
      expect(res.text.match(/^event: /gm)).toEqual(['event: ']);
      expect(res.text).toContain(`"code":"${errorKind}"`);
      expect(res.text).not.toContain('provider details');
    },
  );

  it('streams an error event when generation fails', async () => {
    const bridge = {
      async *generateWorkspaceContent() {
        yield {
          type: 'started',
          requestId: 'request-1',
          model: 'qwen-plus',
          modelSource: 'fast',
        };
        throw new Error('upstream failed');
      },
    } as unknown as AcpSessionBridge;

    const res = await request(buildApp(bridge))
      .post('/workspace/generate')
      .send({ prompt: 'Say hello' });

    expect(res.status).toBe(200);
    expect(res.text).toContain('event: started');
    expect(res.text).toContain('event: error');
    expect(res.text).toContain('"type":"error"');
    expect(res.text).toContain('"code":"generation_failed"');
  });

  it.each([
    { prompt: '' },
    { prompt: '   ' },
    { prompt: 42 },
    { prompt: 'x'.repeat(32 * 1024 + 1) },
  ])('rejects invalid prompts before starting the bridge', async (body) => {
    const generateWorkspaceContent = vi.fn();
    const bridge = {
      generateWorkspaceContent,
    } as unknown as AcpSessionBridge;
    const res = await request(buildApp(bridge))
      .post('/workspace/generate')
      .send(body);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_prompt');
    expect(generateWorkspaceContent).not.toHaveBeenCalled();
  });

  it.each([
    { workspaceId: ' ' },
    { workspaceId: [] },
    { modelPolicy: 'main' },
    { reasoningEffort: 'default' },
    { reasoningEffort: null },
  ])('rejects invalid options before starting the bridge', async (options) => {
    const generateWorkspaceContent = vi.fn();
    const bridge = { generateWorkspaceContent } as unknown as AcpSessionBridge;
    const res = await request(buildApp(bridge))
      .post('/workspace/generate')
      .send({ prompt: 'Say hello', ...options });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_generation_options');
    expect(generateWorkspaceContent).not.toHaveBeenCalled();
  });
});
