/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import * as acp from '@agentclientprotocol/sdk';
import type { Config } from '@qwen-code/core';
import { describe, expect, it, vi } from 'vitest';
import type { CliArgs } from '../config/config.js';
import type { ThreadManager } from '../thread-manager/threadManager.js';
import { AcpServer, createAcpStream } from './acpServer.js';
import type { AcpSessionState } from './acpSessionHost.js';

const prompt: acp.PromptRequest = {
  sessionId: 'session-1',
  prompt: [{ type: 'text', text: 'hello' }],
};
const quota = { total_credits: 12 };

function fixture() {
  const session = { requireConfig: () => ({}) as Config };
  const read = vi
    .fn<
      (
        id: string,
        bound?: typeof session,
      ) => Promise<Record<string, unknown> | undefined>
    >()
    .mockResolvedValue(quota);
  const authenticate = vi.fn(async () => {});
  const complete = vi
    .fn<() => Promise<acp.PromptResponse>>()
    .mockResolvedValue({ stopReason: 'end_turn' });
  const submit = vi.fn(async () => {});
  const fail = vi.fn<(error: unknown) => void>();
  const get = vi.fn(() => session);
  const cancelPendingPrompts = vi.fn(async () => {});
  class Server extends AcpServer {
    protected override readSessionQuota = read;
    protected override ensureAuthenticated = authenticate;
    protected override findBlockedPromptCommand(
      parts: readonly acp.ContentBlock[],
    ) {
      return parts[0]?.type === 'text' && parts[0].text === '/blocked'
        ? 'blocked'
        : null;
    }
  }
  const server = new Server({
    argv: {} as CliArgs,
    connection: {} as acp.AgentSideConnection,
    manager: {
      provideHost: vi.fn(),
      subscribe: vi.fn(),
      get,
      requireSession: () => session,
      submitMessage: submit,
      interrupt: vi.fn(),
    } as unknown as ThreadManager,
    managerReady: Promise.resolve(),
  });
  const state = {
    sessionId: prompt.sessionId,
    abortController: new AbortController(),
    host: {
      beginPrompt: () => ({ promise: complete(), fail }),
      sendDirectText: complete,
      cancelPendingPrompts,
    },
  } as unknown as AcpSessionState;
  (
    server as unknown as { sessions: Map<string, AcpSessionState> }
  ).sessions.set(prompt.sessionId, state);
  return {
    server,
    session,
    get,
    read,
    submit,
    fail,
    complete,
    cancelPendingPrompts,
    authenticate,
  };
}

// Verify the actual error/result envelope produced by the pinned ACP SDK.
async function wirePrompt(server: AcpServer, params = prompt) {
  const input = new TransformStream<Uint8Array>();
  const output = new TransformStream<Uint8Array>();
  const writer = input.writable.getWriter();
  const reader = output.readable.getReader();
  const connection = new acp.AgentSideConnection(
    () => server,
    createAcpStream(output.writable, input.readable),
  );
  try {
    const message = { id: 7, method: 'session/prompt', jsonrpc: '2.0', params };
    await writer.write(
      new TextEncoder().encode(JSON.stringify(message) + '\n'),
    );
    const { value } = await reader.read();
    return JSON.parse(new TextDecoder().decode(value));
  } finally {
    await writer.close();
    await connection.closed;
    await reader.cancel();
  }
}

describe('ACP session quota', () => {
  it('reads the bound session at completion and preserves token quota and other metadata', async () => {
    const f = fixture();
    f.complete.mockImplementation(async () => {
      expect(f.read).not.toHaveBeenCalled();
      return {
        stopReason: 'end_turn',
        _meta: { extension: true, quota: { input_tokens: 23 } },
      };
    });
    expect(await wirePrompt(f.server)).toMatchObject({
      id: 7,
      result: {
        stopReason: 'end_turn',
        _meta: { extension: true, quota: { input_tokens: 23, ...quota } },
      },
    });
    expect(f.read).toHaveBeenCalledExactlyOnceWith(prompt.sessionId, f.session);
  });

  it.each([10, 12])(
    'returns %s on the original prompt after session/cancel',
    async (total) => {
      const f = fixture();
      f.read.mockResolvedValue({ total_credits: total });
      f.complete.mockImplementation(
        () =>
          new Promise((resolve) => {
            f.cancelPendingPrompts.mockImplementation(async () =>
              resolve({ stopReason: 'cancelled' }),
            );
          }),
      );
      const response = wirePrompt(f.server);
      await vi.waitFor(() => expect(f.submit).toHaveBeenCalledOnce());
      await f.server.cancel({ sessionId: prompt.sessionId });
      expect(await response).toMatchObject({
        result: {
          stopReason: 'cancelled',
          _meta: { quota: { total_credits: total } },
        },
      });
    },
  );

  it('adds zero credits to a direct response before turn submission', async () => {
    const f = fixture();
    f.read.mockResolvedValue({ total_credits: 0 });
    const response = await f.server.prompt({
      ...prompt,
      prompt: [{ type: 'text', text: '/blocked' }],
    });
    expect(response).toEqual({
      stopReason: 'end_turn',
      _meta: { quota: { total_credits: 0 } },
    });
    expect(f.submit).not.toHaveBeenCalled();
  });

  it('retains the status and business data of a prompt content error', async () => {
    const f = fixture();
    const response = await wirePrompt(f.server, {
      ...prompt,
      prompt: [{ type: 'audio', data: '', mimeType: 'audio/wav' }],
    });
    expect(response.error).toMatchObject({
      code: -32602,
      data: { mimeType: 'audio/wav', _meta: { quota } },
    });
    expect(f.submit).not.toHaveBeenCalled();
  });

  it('preserves a submission failure when host.fail also rejects the pending turn', async () => {
    const f = fixture();
    f.complete.mockImplementation(
      () =>
        new Promise((_, reject) => {
          f.fail.mockImplementation(reject);
        }),
    );
    f.submit.mockRejectedValue(new Error('submission failed'));
    expect((await wirePrompt(f.server)).error).toMatchObject({
      code: 500,
      message: 'submission failed',
      data: { _meta: { quota } },
    });
  });

  it.each([
    [
      new acp.RequestError(429, 'rate limited'),
      429,
      'rate limited',
      { _meta: { quota } },
    ],
    [
      new acp.RequestError(500, 'failed', {
        field: 1,
        _meta: { a: true, quota: { b: 2 } },
      }),
      500,
      'failed',
      { field: 1, _meta: { a: true, quota: { b: 2, ...quota } } },
    ],
    [
      new Error('failure before protocol error mapping'),
      -32603,
      'Internal error',
      { details: 'failure before protocol error mapping', _meta: { quota } },
    ],
  ])(
    'preserves prompt errors in the SDK wire envelope',
    async (error, code, message, data) => {
      const f = fixture();
      f.complete.mockRejectedValue(error);
      expect(await wirePrompt(f.server)).toEqual({
        id: 7,
        jsonrpc: '2.0',
        error: { code, message, data },
      });
    },
  );

  it.each(
    [
      null,
      'status',
      ['custom'],
      { _meta: null },
      { _meta: { quota: 'existing' } },
    ].map((original) => ({ original })),
  )(
    'preserves error data that cannot carry quota fields',
    async ({ original }) => {
      const f = fixture();
      f.complete.mockRejectedValue(
        new acp.RequestError(429, 'limited', original),
      );
      expect((await wirePrompt(f.server)).error).toEqual({
        code: 429,
        message: 'limited',
        data: original,
      });
    },
  );

  it('leaves the original response and failure alone if quota is unknown or the reader fails', async () => {
    const f = fixture();
    f.read
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('quota read failed'));
    expect(await f.server.prompt(prompt)).toEqual({ stopReason: 'end_turn' });
    const error = acp.RequestError.invalidParams({ prior: true });
    f.complete.mockRejectedValueOnce(error);
    await expect(f.server.prompt(prompt)).rejects.toBe(error);
  });

  it('authenticates and requires this connection to own the session before reading any data', async () => {
    const f = fixture();
    expect(
      (await wirePrompt(f.server, { ...prompt, sessionId: 'other' })).error,
    ).toEqual({
      code: -32603,
      message: 'Internal error',
      data: { details: 'Session not found: other' },
    });
    f.authenticate.mockRejectedValue(acp.RequestError.authRequired());
    await expect(f.server.prompt(prompt)).rejects.toMatchObject({
      code: -32000,
    });
    expect(f.get).not.toHaveBeenCalled();
    expect(f.read).not.toHaveBeenCalled();
  });
});
