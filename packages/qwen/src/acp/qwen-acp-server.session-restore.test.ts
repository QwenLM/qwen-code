/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  RequestError,
  type ForkSessionRequest,
  type LoadSessionRequest,
  type ResumeSessionRequest,
} from '@agentclientprotocol/sdk';
import { AcpServer } from '@qwen-code/cli/acp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
} from './qwen-acp-server.test-helpers.js';

const SESSION_ID = '4c8b15a9-f86e-45b2-8e4f-429f674349ea';

afterEach(async () => {
  await disposeCreatedQwenAcpServers();
  vi.restoreAllMocks();
});

describe('session/load and session/resume error normalization', () => {
  const worktreeListing = Array.from(
    { length: 60 },
    (_, i) => `    - /Users/test/repo.worktrees/wt-${i}-${'x'.repeat(100)}`,
  ).join('\n');
  const hugeMissingMessage =
    `Invalid session identifier "${SESSION_ID}".\n` +
    `  Searched current project and same-repo worktrees:\n${worktreeListing}\n` +
    '  Use --list-sessions to see available sessions.';

  it.each(['loadSession', 'resumeSession', 'unstable_forkSession'] as const)(
    'maps missing-session INVALID_SESSION_IDENTIFIER in %s to bounded -32002 resourceNotFound',
    async (method) => {
      vi.spyOn(AcpServer.prototype, method).mockRejectedValue(
        new RequestError(-32602, hugeMissingMessage, {
          code: 'INVALID_SESSION_IDENTIFIER',
          sessionId: SESSION_ID,
          projectRoot: '/work',
        }),
      );
      const { server } = setupQwenAcpServer();
      const params: LoadSessionRequest &
        ResumeSessionRequest &
        ForkSessionRequest = {
        sessionId: SESSION_ID,
        cwd: '/work',
        mcpServers: [],
      };

      const err = await server[method](params).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RequestError);
      const rpcErr = err as RequestError;
      expect(rpcErr.code).toBe(-32002);
      expect(rpcErr.message).toBe(`Resource not found: session:${SESSION_ID}`);
      expect(rpcErr.data).toEqual({ uri: `session:${SESSION_ID}` });
      expect(Buffer.byteLength(rpcErr.message, 'utf8')).toBeLessThanOrEqual(
        1024,
      );
    },
  );

  it('maps NO_SESSIONS_FOUND to -32002 resourceNotFound with canonical session URI', async () => {
    vi.spyOn(AcpServer.prototype, 'loadSession').mockRejectedValue(
      new RequestError(-32002, 'No previous sessions found for /work.', {
        code: 'NO_SESSIONS_FOUND',
        sessionId: SESSION_ID,
        projectRoot: '/work',
      }),
    );
    const { server } = setupQwenAcpServer();

    await expect(
      server.loadSession({
        sessionId: SESSION_ID,
        cwd: '/work',
        mcpServers: [],
      }),
    ).rejects.toMatchObject({
      code: -32002,
      message: `Resource not found: session:${SESSION_ID}`,
      data: { uri: `session:${SESSION_ID}` },
    });
  });

  it('keeps -32602 for unsafe session identifiers while bounding message bytes <= 1024', async () => {
    const unsafeId = '../escape';
    vi.spyOn(AcpServer.prototype, 'loadSession').mockRejectedValue(
      new RequestError(
        -32602,
        `Invalid session identifier "${unsafeId}".\n${worktreeListing}`,
        {
          code: 'INVALID_SESSION_IDENTIFIER',
          sessionId: unsafeId,
          projectRoot: '/work',
        },
      ),
    );
    const { server } = setupQwenAcpServer();

    const err = await server
      .loadSession({ sessionId: unsafeId, cwd: '/work', mcpServers: [] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RequestError);
    const rpcErr = err as RequestError;
    expect(rpcErr.code).toBe(-32602);
    expect(Buffer.byteLength(rpcErr.message, 'utf8')).toBeLessThanOrEqual(1024);
    expect(rpcErr.message.endsWith('...')).toBe(true);
  });

  it('truncates oversized non-missing RequestError messages below 1024 UTF-8 bytes without splitting multi-byte chars', async () => {
    const oversizedUtf8 = '中'.repeat(500);
    vi.spyOn(AcpServer.prototype, 'resumeSession').mockRejectedValue(
      new RequestError(500, oversizedUtf8, { detail: 'overflow' }),
    );
    const { server } = setupQwenAcpServer();

    const err = await server
      .resumeSession({ sessionId: SESSION_ID, cwd: '/work', mcpServers: [] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RequestError);
    const rpcErr = err as RequestError;
    expect(rpcErr.code).toBe(500);
    expect(rpcErr.data).toEqual({ detail: 'overflow' });
    expect(Buffer.byteLength(rpcErr.message, 'utf8')).toBeLessThanOrEqual(1024);
    expect(rpcErr.message.endsWith('...')).toBe(true);
    expect(rpcErr.message).not.toContain('\uFFFD');
  });

  it('bounds oversized non-RequestError Error messages into a truncated -32603 RequestError', async () => {
    vi.spyOn(AcpServer.prototype, 'loadSession').mockRejectedValue(
      new Error(`EACCES: ${'a'.repeat(2000)}`),
    );
    const { server } = setupQwenAcpServer();

    const err = await server
      .loadSession({ sessionId: SESSION_ID, cwd: '/work', mcpServers: [] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RequestError);
    const rpcErr = err as RequestError;
    expect(rpcErr.code).toBe(-32603);
    expect(Buffer.byteLength(rpcErr.message, 'utf8')).toBeLessThanOrEqual(1024);
    expect(rpcErr.message.endsWith('...')).toBe(true);
  });
});
