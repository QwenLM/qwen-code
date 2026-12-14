/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PassThrough, Readable, Writable } from 'node:stream';
import {
  AgentSideConnection,
  ClientSideConnection,
  ndJsonStream,
  type Agent,
} from '@agentclientprotocol/sdk';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isExpectedGenerationAbort,
  runCancellableGeneration,
} from './generation-cancel.js';

describe('isExpectedGenerationAbort', () => {
  it('returns true for DOMException AbortError, ABORT_ERR, APIUserAbortError, signal reason, and wrapped causes when controller aborted', () => {
    const controller = new AbortController();
    controller.abort(new Error('client cancelled'));

    expect(
      isExpectedGenerationAbort(controller.signal, controller.signal.reason),
    ).toBe(true);
    expect(
      isExpectedGenerationAbort(
        controller.signal,
        new DOMException('This operation was aborted', 'AbortError'),
      ),
    ).toBe(true);
    expect(
      isExpectedGenerationAbort(
        controller.signal,
        Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }),
      ),
    ).toBe(true);

    class APIUserAbortError extends Error {}
    expect(
      isExpectedGenerationAbort(controller.signal, new APIUserAbortError()),
    ).toBe(true);

    const wrapped = new Error('stream failed', {
      cause: new DOMException('aborted', 'AbortError'),
    });
    expect(isExpectedGenerationAbort(controller.signal, wrapped)).toBe(true);
  });

  it('returns false when controller was NOT aborted (e.g. timeout or external abort) or when error is a non-abort bug', () => {
    const liveController = new AbortController();
    expect(
      isExpectedGenerationAbort(
        liveController.signal,
        new DOMException('timed out', 'TimeoutError'),
      ),
    ).toBe(false);
    expect(
      isExpectedGenerationAbort(
        liveController.signal,
        new DOMException('aborted', 'AbortError'),
      ),
    ).toBe(false);

    const cancelledController = new AbortController();
    cancelledController.abort();
    expect(
      isExpectedGenerationAbort(
        cancelledController.signal,
        new TypeError('cannot read property of undefined'),
      ),
    ).toBe(false);
    expect(
      isExpectedGenerationAbort(
        cancelledController.signal,
        new Error('HTTP 500 upstream failure'),
      ),
    ).toBe(false);
  });
});

describe('AgentSideConnection generation/start abort vs failure logging', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createWirePair(extMethod: NonNullable<Agent['extMethod']>): {
    client: ClientSideConnection;
    cleanup: () => void;
  } {
    const clientToAgent = new PassThrough();
    const agentToClient = new PassThrough();
    const agentStream = ndJsonStream(
      Writable.toWeb(agentToClient) as WritableStream<Uint8Array>,
      Readable.toWeb(clientToAgent) as ReadableStream<Uint8Array>,
    );
    const clientStream = ndJsonStream(
      Writable.toWeb(clientToAgent) as WritableStream<Uint8Array>,
      Readable.toWeb(agentToClient) as ReadableStream<Uint8Array>,
    );

    const stubAgent = {
      initialize: async () => ({ protocolVersion: 1 }),
      authenticate: async () => ({}),
      newSession: async () => ({ sessionId: 's1' }),
      prompt: async () => ({ stopReason: 'end_turn' as const }),
      cancel: async () => {},
      extMethod,
    } as unknown as Agent;

    new AgentSideConnection(() => stubAgent, agentStream);
    const client = new ClientSideConnection(
      () => ({
        requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
        sessionUpdate: async () => {},
      }),
      clientStream,
    );
    return {
      client,
      cleanup: () => {
        clientToAgent.end();
        agentToClient.end();
      },
    };
  }

  it('produces zero console.error WARN dumps when expected cancel resolves cleanly, while real failures still emit Error handling request', async () => {
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const debugSpy = vi.fn();
    const controllers = new Map<string, AbortController>();

    const { client, cleanup } = createWirePair(async (method, params) => {
      if (method === SERVE_CONTROL_EXT_METHODS.sessionGenerationStart) {
        const requestId = String(params['requestId']);
        const sessionId = String(params['sessionId']);
        const mode = String(params['prompt']);
        const controller = new AbortController();
        controllers.set(requestId, controller);
        return runCancellableGeneration({
          controller,
          timeoutMs: mode === 'timeout' ? 25 : 5_000,
          label: `[ACP] session generation cancelled: sessionId=${sessionId} requestId=${requestId}`,
          cancelledFields: { sessionId, requestId },
          logger: { debug: debugSpy },
          run: async (signal) => {
            if (mode === 'fail') {
              throw new Error('upstream 500');
            }
            await new Promise<void>((_, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), {
                once: true,
              });
            });
            return { sessionId, requestId, model: 'm', modelSource: 'fast' };
          },
          onCleanup: () => {
            controllers.delete(requestId);
          },
        });
      }
      if (method === SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel) {
        const requestId = String(params['requestId']);
        const c = controllers.get(requestId);
        c?.abort();
        return { requestId, cancelled: Boolean(c) };
      }
      return {};
    });

    try {
      // 1) Client cancel: zero console.error, logged at DEBUG, clean response.
      const startPromise = client.extMethod(
        SERVE_CONTROL_EXT_METHODS.sessionGenerationStart,
        { sessionId: 's1', requestId: 'req-cancel', prompt: 'cancel-me' },
      );
      await vi.waitFor(() => expect(controllers.has('req-cancel')).toBe(true));
      await client.extMethod(
        SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel,
        { sessionId: 's1', requestId: 'req-cancel' },
      );
      await expect(startPromise).resolves.toEqual({
        sessionId: 's1',
        requestId: 'req-cancel',
        cancelled: true,
      });
      expect(consoleErrorSpy).not.toHaveBeenCalled();
      expect(debugSpy).toHaveBeenCalledTimes(1);

      // 2) Timeout (controller NOT aborted): still rejects and logs error.
      await expect(
        client.extMethod(SERVE_CONTROL_EXT_METHODS.sessionGenerationStart, {
          sessionId: 's1',
          requestId: 'req-timeout',
          prompt: 'timeout',
        }),
      ).rejects.toThrow();
      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
      expect(consoleErrorSpy.mock.calls[0]?.[0]).toBe('Error handling request');

      // 3) Real provider error: still rejects and logs error.
      await expect(
        client.extMethod(SERVE_CONTROL_EXT_METHODS.sessionGenerationStart, {
          sessionId: 's1',
          requestId: 'req-fail',
          prompt: 'fail',
        }),
      ).rejects.toThrow();
      expect(consoleErrorSpy).toHaveBeenCalledTimes(2);
      expect(controllers.size).toBe(0);
    } finally {
      cleanup();
    }
  });
});
