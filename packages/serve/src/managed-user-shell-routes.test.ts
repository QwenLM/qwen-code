/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import {
  ManagedRuntimeTerminals,
  type UserShellEnvironmentFactory,
} from './managed-runtime-terminal.js';
import {
  MANAGED_USER_SHELL_WORKER_ROUTE,
  registerManagedUserShellRoutes,
} from './managed-user-shell-routes.js';

const IDENTITY = {
  token: 'test-token',
  leaseId: 'lease-1',
  epoch: 7,
  tenantId: 'tenant-a',
};
const AUTH_HEADERS = {
  Authorization: 'Bearer test-token',
  'Cache-Control': 'no-store',
  'X-Qwen-Managed-Lease-Id': 'lease-1',
  'X-Qwen-Managed-Lease-Epoch': '7',
  'Content-Type': 'application/json',
};

let server: Server | undefined;
let terminals: ManagedRuntimeTerminals | undefined;

afterEach(async () => {
  terminals?.dispose();
  terminals = undefined;
  if (server) {
    const closing = server;
    server = undefined;
    await new Promise<void>((resolve) => {
      closing.close(() => resolve());
      closing.closeAllConnections();
    });
  }
});

async function start(
  createEnvironment?: UserShellEnvironmentFactory,
): Promise<string> {
  terminals = new ManagedRuntimeTerminals(IDENTITY, process.cwd(), process.env);
  const app = express();
  registerManagedUserShellRoutes(app, IDENTITY, terminals, createEnvironment);
  server = createServer(app);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

async function post(
  origin: string,
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(origin + MANAGED_USER_SHELL_WORKER_ROUTE.path, {
    method: 'POST',
    headers: AUTH_HEADERS,
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

const commandId = (): string => `cmd-${Date.now()}-${randomUUID()}`;

const validBody = (overrides: Record<string, unknown> = {}) => ({
  protocolVersion: 1,
  sessionId: 'session-a',
  executionId: commandId(),
  cwdRelative: '.',
  command: 'echo ok',
  ...overrides,
});

describe('managed user-shell route', () => {
  it('refuses malformed bodies with managed_user_shell_invalid', async () => {
    const origin = await start();
    const cases = [
      ['an empty object', {}],
      ['an extra envelope key', { ...validBody(), extra: true }],
      ['a wrong protocol version', validBody({ protocolVersion: 2 })],
      ['an empty session id', validBody({ sessionId: '' })],
      ['a non-string execution id', validBody({ executionId: 7 })],
      ['an empty command', validBody({ command: '' })],
      ['a NUL byte in the command', validBody({ command: 'echo\0x' })],
    ];
    for (const [, body] of cases) {
      const answer = await post(origin, body);
      expect(answer.status).toBe(400);
      expect(answer.body).toEqual({ code: 'managed_user_shell_invalid' });
    }
  });

  it('refuses a path-traversal cwd before starting a PTY', async () => {
    const origin = await start();
    const answer = await post(origin, validBody({ cwdRelative: '../x' }));
    expect(answer.status).toBe(409);
    expect(answer.body).toEqual({ code: 'managed_user_shell_not_started' });
  });

  it('refuses a stale command id before starting a PTY', async () => {
    const origin = await start();
    const stale = `cmd-${Date.now() - 120_000}-${randomUUID()}`;
    const answer = await post(origin, validBody({ executionId: stale }));
    expect(answer.status).toBe(409);
    expect(answer.body).toEqual({ code: 'managed_user_shell_not_started' });
  });

  it('refuses a future-skewed command id before starting a PTY', async () => {
    const origin = await start();
    const future = `cmd-${Date.now() + 180_000}-${randomUUID()}`;
    const answer = await post(origin, validBody({ executionId: future }));
    expect(answer.status).toBe(409);
    expect(answer.body).toEqual({ code: 'managed_user_shell_not_started' });
  });

  it('refuses a second concurrent command for the same owner as not started', async () => {
    const origin = await start();
    const controller = new AbortController();
    const firstId = commandId();
    const first = terminals!.runCommand(
      'session-a',
      firstId,
      '.',
      'sleep 30',
      controller.signal,
    );
    try {
      const answer = await post(
        origin,
        validBody({ sessionId: 'session-a', command: 'echo second' }),
      );
      expect(answer.status).toBe(409);
      expect(answer.body).toEqual({ code: 'managed_user_shell_not_started' });

      // Duplicate delivery of an already-admitted executionId must remain
      // managed_user_shell_unavailable so the control plane keeps the hold.
      const duplicate = await post(
        origin,
        validBody({
          sessionId: 'session-a',
          executionId: firstId,
          command: 'sleep 30',
        }),
      );
      expect(duplicate.status).toBe(409);
      expect(duplicate.body).toEqual({
        code: 'managed_user_shell_unavailable',
      });
    } finally {
      controller.abort();
      await first.catch(() => {});
    }
  });

  it('keeps a completed command result when environment cleanup fails', async () => {
    const origin = await start(async () => ({
      env: { ...process.env, HOME: process.env['HOME'] ?? '/private' },
      cleanupPath: '/tmp/qwen-pw-command-fixture',
      dispose: async () => {
        throw Object.assign(new Error('fixture cleanup failed'), {
          code: 'EACCES',
        });
      },
    }));
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      const body = validBody({ command: 'echo done' });
      const answer = await post(origin, body);
      expect(answer.status).toBe(200);
      expect(answer.body).toMatchObject({
        executionId: body.executionId,
        exitCode: 0,
        output: expect.stringMatching(/^done\s*$/),
      });
      const reported = stderr.mock.calls
        .map(([chunk]) => String(chunk))
        .join('');
      expect(reported).toContain('EACCES');
      expect(reported).toContain('/tmp/qwen-pw-command-fixture');
    } finally {
      stderr.mockRestore();
    }
  });

  it('answers a completed command with the pinned envelope key set', async () => {
    const origin = await start();
    const body = validBody();
    const answer = await post(origin, body);
    expect(answer.status).toBe(200);
    // The TS↔Java envelope is hand-encoded on both sides; pin its key set so a
    // rename on either side reds this suite instead of drifting to a 409.
    expect(Object.keys(answer.body).sort()).toEqual(
      [
        'aborted',
        'executionId',
        'exitCode',
        'output',
        'protocolVersion',
        'timedOut',
        'truncated',
      ].sort(),
    );
    expect(answer.body).toMatchObject({
      protocolVersion: 1,
      executionId: body.executionId,
      output: expect.any(String),
      exitCode: expect.any(Number),
      truncated: false,
      timedOut: false,
      aborted: false,
    });
  });
});
