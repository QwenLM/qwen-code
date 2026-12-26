/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as sleep } from 'node:timers/promises';
import type * as Kernel from '@qwen-code/core/dist/src/services/terminal/terminalPtyProcess.js';

// Used only by the single-file executable, whose build puts this module in
// place of the kernel's terminalPtyProcess. The kernel runs node-pty in a
// system `node`, because node-pty delivers no output under Bun, and a user of
// the executable may not have Node.

interface BunTerminal {
  write(data: string): number;
  resize(cols: number, rows: number): void;
  close(): void;
}

interface BunSubprocess {
  readonly pid: number;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly exited: Promise<number>;
  readonly terminal: BunTerminal;
}

declare const Bun: {
  spawn(
    command: string[],
    options: {
      cwd: string;
      env: Record<string, string>;
      terminal: {
        name: string;
        cols: number;
        rows: number;
        data(terminal: BunTerminal, data: Uint8Array): void;
        exit(): void;
      };
    },
  ): BunSubprocess;
};

export const ENV_TERMINAL_PTY_BACKEND: typeof Kernel.ENV_TERMINAL_PTY_BACKEND =
  'QWEN_TERMINAL_PTY_BACKEND';
export const ENV_TERMINAL_NODE: typeof Kernel.ENV_TERMINAL_NODE =
  'QWEN_TERMINAL_NODE';

// A process the command left behind can hold the terminal open, so its last
// output is not waited for longer than this.
const DRAIN_MS = 500;
// A command that ignores the signal must not block closing the session.
const KILL_MS = 250;

export const spawnTerminalPtyProcess: typeof Kernel.spawnTerminalPtyProcess =
  async (program, args, options) => {
    const onData = new Set<(data: string) => void>();
    const onExit = new Set<
      (event: { exitCode: number; signal: number }) => void
    >();
    // The caller subscribes some time after the spawn; what happens until then
    // is kept for its first handler.
    let early = '';
    let exitEvent: { exitCode: number; signal: number } | undefined;
    const decoder = new StringDecoder('utf8');
    let drained!: () => void;
    const drain = new Promise<void>((resolve) => (drained = resolve));

    const child = Bun.spawn([program, ...args], {
      cwd: options.cwd,
      env: { ...options.env, TERM: options.name },
      terminal: {
        name: options.name,
        cols: options.cols,
        rows: options.rows,
        data(_terminal, data) {
          const text = decoder.write(Buffer.from(data));
          if (onData.size === 0) early += text;
          for (const handler of onData) handler(text);
        },
        exit: () => drained(),
      },
    });

    let exited = false;
    void child.exited.then(async () => {
      exited = true;
      await Promise.race([drain, sleep(DRAIN_MS)]);
      child.terminal.close();
      exitEvent = {
        exitCode: child.exitCode ?? 0,
        signal: child.signalCode ? os.constants.signals[child.signalCode] : 0,
      };
      for (const handler of onExit) handler(exitEvent);
    });

    const subscribe = <T>(handlers: Set<T>, handler: T) => {
      handlers.add(handler);
      return { dispose: () => void handlers.delete(handler) };
    };

    return {
      pid: child.pid,
      async write(data) {
        if (exited) throw new Error('The terminal has exited.');
        child.terminal.write(data);
      },
      resize(cols, rows) {
        if (!exited) child.terminal.resize(cols, rows);
      },
      async kill(signal = 'SIGHUP') {
        if (exited) return;
        try {
          process.kill(child.pid, signal as NodeJS.Signals);
        } catch {
          // Not ours to signal, for example sudo; closing its terminal is.
        }
        await Promise.race([child.exited, sleep(KILL_MS)]);
        if (!exited) child.terminal.close();
      },
      onData(handler) {
        const text = early;
        early = '';
        if (text) handler(text);
        return subscribe(onData, handler);
      },
      onExit(handler) {
        if (exitEvent) handler(exitEvent);
        return subscribe(onExit, handler);
      },
    };
  };
