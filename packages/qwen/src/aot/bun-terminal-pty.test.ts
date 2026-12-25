/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { spawnTerminalPtyProcess } from './bun-terminal-pty.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function stubBun(exited: Promise<number>) {
  const terminal = { write: vi.fn(), resize: vi.fn(), close: vi.fn() };
  const spawn = vi.fn((_command: string[], _options: unknown) => ({
    pid: 123,
    exitCode: 0,
    signalCode: null,
    exited,
    terminal,
  }));
  vi.stubGlobal('Bun', { spawn });
  return { spawn, terminal };
}

const options = { name: 'xterm', cols: 80, rows: 24, cwd: '/', env: {} };

it('delivers output and exit from before the caller subscribed', async () => {
  const { spawn } = stubBun(Promise.resolve(0));
  const pty = await spawnTerminalPtyProcess('true', [], options);
  const { terminal } = spawn.mock.calls[0]![1] as {
    terminal: { data(t: unknown, d: Uint8Array): void; exit(): void };
  };
  terminal.data(undefined, Buffer.from('hi'));
  terminal.exit();
  await sleep(10);

  const onData = vi.fn();
  const onExit = vi.fn();
  pty.onData(onData);
  pty.onExit(onExit);
  expect(onData.mock.calls).toEqual([['hi']]);
  expect(onExit.mock.calls).toEqual([[{ exitCode: 0, signal: 0 }]]);
});

it('closes the terminal of a command it cannot stop', async () => {
  const { terminal } = stubBun(new Promise(() => {}));
  vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
  });
  const pty = await spawnTerminalPtyProcess('sudo', [], options);
  await pty.kill();
  expect(terminal.close).toHaveBeenCalledOnce();
});
