/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebTerminalRegistry } from '@qwen-code/qwen-code-core/services/web-terminal-registry.js';
import {
  ManagedRuntimeTerminals,
  type UserShellEnvironmentFactory,
} from './managed-runtime-terminal.js';

const identity = {
  tenantId: 'test',
  leaseId: 'lease',
  epoch: 1,
  token: 'test',
};
const original = { HOME: '/fixture', ORIGINAL: 'marker' };
let terminals: ManagedRuntimeTerminals;

beforeEach(() => {
  terminals = new ManagedRuntimeTerminals(identity, process.cwd(), original);
  vi.spyOn(WebTerminalRegistry.prototype, 'create').mockResolvedValue({
    error: 'fixture spawn failed',
  });
});

afterEach(() => {
  terminals.dispose();
  vi.restoreAllMocks();
});

const commandId = () => `cmd-${Date.now()}-${randomUUID()}`;

it('keeps the original environment only when no factory was supplied', async () => {
  const run = (factory?: UserShellEnvironmentFactory) =>
    terminals.runCommand(
      'owner',
      commandId(),
      '.',
      'echo ok',
      new AbortController().signal,
      factory,
    );
  await expect(run()).rejects.toThrow('could not start');
  const dispose = vi.fn(async () => {});
  const env = { HOME: '/private' };
  await expect(run(async () => ({ env, dispose }))).rejects.toThrow(
    'could not start',
  );
  expect(
    vi
      .mocked(WebTerminalRegistry.prototype.create)
      .mock.calls.map(([input]) => input.env),
  ).toEqual([original, env]);
  expect(dispose).toHaveBeenCalledOnce();
});

it('never spawns with an absent or empty factory result or after setup failure', async () => {
  const dispose = vi.fn(async () => {});
  for (const result of [
    undefined,
    null,
    { env: undefined, dispose },
    { env: {}, dispose },
  ]) {
    await expect(
      terminals.runCommand(
        'owner',
        commandId(),
        '.',
        'echo ok',
        new AbortController().signal,
        async () => result as never,
      ),
    ).rejects.toThrow();
  }
  await expect(
    terminals.runCommand(
      'owner',
      commandId(),
      '.',
      'echo ok',
      new AbortController().signal,
      async () => {
        throw new Error('fixture setup failed');
      },
    ),
  ).rejects.toThrow('fixture setup failed');
  expect(WebTerminalRegistry.prototype.create).not.toHaveBeenCalled();
});

it.each(['abort', 'terminate', 'dispose', 'timeout', 'expired'])(
  'does not spawn after %s while awaiting the command environment',
  async (reason) => {
    const id = commandId();
    const client = new AbortController();
    const timeout = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const dispose = vi.fn(async () => {});
    const factory = vi.fn(async () => {
      await gate;
      return { env: { HOME: '/private' }, dispose };
    });
    const run = () =>
      terminals.runCommand('owner', id, '.', 'echo ok', client.signal, factory);
    const result = run();
    try {
      await vi.waitFor(() => expect(factory).toHaveBeenCalledOnce());
      await expect(run()).rejects.toThrow('already admitted');
      if (reason === 'abort') client.abort();
      if (reason === 'timeout') timeout.abort();
      if (reason === 'expired')
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
      if (reason === 'dispose') terminals.dispose();
      if (reason === 'terminate') {
        expect(
          terminals.control({
            kind: 'terminal-terminate',
            operationId: 'terminate',
            sessionKey: { tenantId: identity.tenantId, sessionId: 'owner' },
            targetOperationId: id,
          }),
        ).toMatchObject({ state: 'exited', evidence: { exitCode: 143 } });
      }
    } finally {
      resume();
      await expect(result).rejects.toThrow('workspace unavailable');
    }
    expect(WebTerminalRegistry.prototype.create).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
  },
);
