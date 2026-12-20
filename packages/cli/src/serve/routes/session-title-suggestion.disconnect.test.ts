/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import express, { type RequestHandler } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerSessionTitleSuggestionRoutes } from './session-title-suggestion.js';

// Holds the workspace route's async runtime resolution open so a client can
// disconnect *before* executeSuggestion attaches its `close` listener. The
// gate defaults to resolved so resolution is a passthrough for every other
// case; only the disconnect test opens it.
const gate = vi.hoisted(() => {
  let promise: Promise<void> = Promise.resolve();
  let release: () => void = () => {};
  let started = false;
  return {
    open() {
      started = false;
      promise = new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    markStarted() {
      started = true;
    },
    isStarted: () => started,
    wait: () => promise,
    release: () => release(),
  };
});

vi.mock('../workspace-route-runtime.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../workspace-route-runtime.js')>();
  return {
    ...actual,
    resolveWorkspaceRuntimeFromParamAsync: async (
      ...args: Parameters<typeof actual.resolveWorkspaceRuntimeFromParamAsync>
    ) => {
      gate.markStarted();
      await gate.wait();
      return actual.resolveWorkspaceRuntimeFromParamAsync(...args);
    },
  };
});

const SESSION_A = '11111111-1111-4111-8111-111111111111';

describe('session-title-suggestion disconnect during workspace resolution', () => {
  let wsA: string;

  beforeEach(() => {
    wsA = '/tmp/ws-a';
    gate.open();
  });

  afterEach(() => {
    gate.release();
  });

  it('aborts the bridge signal when the client disconnects before the listener is attached', async () => {
    const suggest = vi.fn(
      async (
        sessionId: string,
        _options?: { signal?: AbortSignal },
      ): Promise<{ sessionId: string; title: string | null }> => ({
        sessionId,
        title: 'should not be delivered',
      }),
    );
    const bridge = {
      getSessionSummary: vi.fn((id: string) => {
        if (id !== SESSION_A) throw new SessionNotFoundError(id);
        return { sessionId: id };
      }),
      suggestSessionTitle: suggest,
    } as unknown as AcpSessionBridge;
    const runtime = {
      workspaceId: 'ws-a',
      workspaceCwd: wsA,
      sessionRuntimeBaseDir: '/tmp/qwen-home',
      primary: true,
      trusted: true,
      bridge,
      dispose: vi.fn(async () => undefined),
    } as unknown as WorkspaceRuntime;

    const registry = createWorkspaceRegistry([runtime]);
    const app = express();
    app.use(express.json());
    const pass: RequestHandler = (_req, _res, next) => next();
    registerSessionTitleSuggestionRoutes(app, {
      workspaceRegistry: registry,
      archiveCoordinator: new SessionArchiveCoordinator(),
      mutate: () => pass,
      sendBridgeError,
    });
    const server = http.createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const clientReq = http.request({
        hostname: '127.0.0.1',
        port,
        path: `/workspaces/${encodeURIComponent(wsA)}/session/${SESSION_A}/title/suggest`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      clientReq.on('error', () => undefined);
      clientReq.end('{}');

      // Wait until the handler is parked inside the gated resolution.
      await vi.waitFor(() => expect(gate.isStarted()).toBe(true));
      clientReq.destroy();
      // Let the socket close event fire while no listener is attached yet.
      await new Promise((resolve) => setTimeout(resolve, 50));
      gate.release();

      await vi.waitFor(() => expect(suggest).toHaveBeenCalled());
      const signal = suggest.mock.calls[0]?.[1]?.signal;
      expect(signal?.aborted).toBe(true);
    } finally {
      gate.release();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
