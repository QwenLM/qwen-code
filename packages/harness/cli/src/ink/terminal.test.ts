/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { Writable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Diff } from './frame.js';
import { optimize } from './optimizer.js';
import type { Terminal } from './terminal.js';
import {
  CURSOR_HOME,
  cursorDown,
  cursorUp,
  ERASE_LINE,
} from './termio/csi.js';
import { LINK_END } from './termio/osc.js';
import { PhysicalTerminalModel } from './testing/physical-terminal-model.js';

const SGR_RESET = '\x1b[0m';
const BSU = '\x1b[?2026h';
const ESU = '\x1b[?2026l';

type WriteDiffToTerminal =
  typeof import('./terminal.js').writeDiffToTerminal;

function createTerminal() {
  const write = vi.fn();
  return {
    write,
    terminal: {
      stdout: { write } as unknown as Writable,
      stderr: { write: vi.fn() } as unknown as Writable,
    },
  };
}

function serialize(
  writeDiffToTerminal: WriteDiffToTerminal,
  diff: Diff,
): string {
  let output = '';
  const createSink = (capture: boolean) =>
    new Writable({
      write(chunk, _encoding, callback) {
        if (capture) output += chunk.toString();
        callback();
      },
    });
  const terminal: Terminal = {
    stdout: createSink(true),
    stderr: createSink(false),
  };

  writeDiffToTerminal(terminal, diff, true);
  return output;
}

describe('writeDiffToTerminal', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
  });

  it('seals every frame with hard SGR resets', async () => {
    vi.stubEnv('TERM_PROGRAM', 'Apple_Terminal');
    const { writeDiffToTerminal } = await import('./terminal.js');
    const { terminal, write } = createTerminal();
    const diff: Diff = [{ type: 'stdout', content: 'plain text' }];

    writeDiffToTerminal(terminal, diff);

    expect(write).toHaveBeenCalledExactlyOnceWith(
      `${SGR_RESET}plain text${SGR_RESET}`,
    );
  });

  it('does not write reset-only frames when there are no patches', async () => {
    const { writeDiffToTerminal } = await import('./terminal.js');
    const { terminal, write } = createTerminal();

    writeDiffToTerminal(terminal, []);

    expect(write).not.toHaveBeenCalled();
  });

  it('keeps the SGR reset boundary inside synchronized output', async () => {
    vi.stubEnv('TERM_PROGRAM', 'iTerm.app');
    const { writeDiffToTerminal } = await import('./terminal.js');
    const { terminal, write } = createTerminal();
    const diff: Diff = [
      { type: 'styleStr', str: '\x1b[2m' },
      { type: 'stdout', content: 'dim text' },
    ];

    writeDiffToTerminal(terminal, diff);

    expect(write).toHaveBeenCalledExactlyOnceWith(
      `${BSU}${SGR_RESET}\x1b[2mdim text${SGR_RESET}${ESU}`,
    );
  });

  it('keeps frame resets when synchronized markers are disabled', async () => {
    vi.stubEnv('TERM_PROGRAM', 'iTerm.app');
    const { writeDiffToTerminal } = await import('./terminal.js');
    const { terminal, write } = createTerminal();
    const diff: Diff = [{ type: 'stdout', content: 'plain text' }];

    writeDiffToTerminal(terminal, diff, true);

    expect(write).toHaveBeenCalledExactlyOnceWith(
      `${SGR_RESET}plain text${SGR_RESET}`,
    );
  });

  it('clamps vertical cursor movement to the active viewport', async () => {
    const { writeDiffToTerminal } = await import('./terminal.js');
    const { terminal, write } = createTerminal();
    const diff: Diff = [
      { type: 'cursorMove', x: 0, y: 20 },
      { type: 'cursorMove', x: 0, y: -20 },
    ];

    writeDiffToTerminal(terminal, diff, true, 8);

    expect(write).toHaveBeenCalledExactlyOnceWith(
      `${SGR_RESET}${cursorDown(7)}${cursorUp(7)}${SGR_RESET}`,
    );
  });

  it('serializes eraseViewport without clearing screen or scrollback', async () => {
    const { writeDiffToTerminal } = await import('./terminal.js');
    const output = serialize(writeDiffToTerminal, [
      { type: 'eraseViewport', rows: 4, reason: 'offscreen' },
    ]);

    expect(output).toContain(LINK_END);
    expect(output).toContain(SGR_RESET);
    expect(output).not.toContain('\x1b[2J');
    expect(output).not.toContain('\x1b[3J');
    expect(output.split(ERASE_LINE)).toHaveLength(5);
    expect(output.endsWith(CURSOR_HOME + SGR_RESET)).toBe(true);

    const terminal = new PhysicalTerminalModel(20, 4);
    terminal.write(output);
    expect(terminal.cursor).toEqual({ x: 0, y: 0 });
  });

  it('retains destructive clear behavior for clearTerminal', async () => {
    const { writeDiffToTerminal } = await import('./terminal.js');
    const output = serialize(writeDiffToTerminal, [
      { type: 'clearTerminal', reason: 'clear' },
    ]);

    expect(output).toContain('\x1b[2J');
    expect(output).toContain('\x1b[3J');
    expect(output.endsWith(CURSOR_HOME + SGR_RESET)).toBe(true);
  });

  it('does not reorder or merge patches across a viewport reset', async () => {
    const { writeDiffToTerminal } = await import('./terminal.js');
    const diff = optimize([
      { type: 'stdout', content: 'before' },
      { type: 'eraseViewport', rows: 3, reason: 'recovery' },
      { type: 'stdout', content: 'after' },
    ]);

    expect(diff.map((patch) => patch.type)).toEqual([
      'stdout',
      'eraseViewport',
      'stdout',
    ]);
    const output = serialize(writeDiffToTerminal, diff);
    expect(output.indexOf('before')).toBeLessThan(output.indexOf(ERASE_LINE));
    expect(output.indexOf(ERASE_LINE)).toBeLessThan(output.indexOf('after'));
  });

  it('skips writes when stdout is destroyed or ended', async () => {
    const { writeDiffToTerminal } = await import('./terminal.js');
    const write = vi.fn();
    const diff: Diff = [{ type: 'stdout', content: 'hello' }];

    writeDiffToTerminal(
      {
        stdout: { write, destroyed: true } as unknown as Writable,
        stderr: { write: vi.fn() } as unknown as Writable,
      },
      diff,
    );
    writeDiffToTerminal(
      {
        stdout: { write, writableEnded: true } as unknown as Writable,
        stderr: { write: vi.fn() } as unknown as Writable,
      },
      diff,
    );

    expect(write).not.toHaveBeenCalled();
  });

  it.each(['EIO', 'EPIPE', 'EBADF', 'ENXIO'] as const)(
    'swallows %s disconnect errors and invokes onDisconnect without throwing',
    async (code) => {
      const { writeDiffToTerminal, isTerminalDisconnectError } = await import(
        './terminal.js'
      );
      const err = Object.assign(new Error(`${code}: write failed`), { code });
      const write = vi.fn(() => {
        throw err;
      });
      const onDisconnect = vi.fn();
      const diff: Diff = [{ type: 'stdout', content: 'frame' }];

      expect(isTerminalDisconnectError(err)).toBe(true);
      expect(isTerminalDisconnectError(new Error('wrap', { cause: err }))).toBe(
        true,
      );
      expect(
        isTerminalDisconnectError(Object.assign(new Error('other'), { code: 'EINVAL' })),
      ).toBe(false);

      expect(() =>
        writeDiffToTerminal(
          {
            stdout: { write } as unknown as Writable,
            stderr: { write: vi.fn() } as unknown as Writable,
          },
          diff,
          true,
          undefined,
          onDisconnect,
        ),
      ).not.toThrow();
      expect(onDisconnect).toHaveBeenCalledExactlyOnceWith(err);
    },
  );

  it('distinguishes stdio/TTY disconnects from unrelated child-pipe or disk errnos', async () => {
    const { isStdioTerminalDisconnectError } = await import('./terminal.js');
    const healthyTty = {
      stdin: { destroyed: false, isTTY: true },
      stdout: { destroyed: false, writable: true, writableEnded: false, isTTY: true },
      stderr: { destroyed: false, isTTY: true },
    };

    // Unrelated child/MCP pipe EPIPE or disk file EIO while stdio is healthy must NOT kill the CLI
    expect(
      isStdioTerminalDisconnectError(
        Object.assign(new Error('write EPIPE'), { code: 'EPIPE', syscall: 'write' }),
        healthyTty,
      ),
    ).toBe(false);
    expect(
      isStdioTerminalDisconnectError(
        Object.assign(new Error('EIO on nfs'), {
          code: 'EIO',
          syscall: 'write',
          path: '/mnt/nfs/data',
        }),
        healthyTty,
      ),
    ).toBe(false);

    // Revoked TTY write EIO, fd 1 error, or already-destroyed stdout MUST match
    expect(
      isStdioTerminalDisconnectError(
        Object.assign(new Error('EIO: i/o error, write'), {
          code: 'EIO',
          syscall: 'write',
        }),
        healthyTty,
      ),
    ).toBe(true);
    expect(
      isStdioTerminalDisconnectError(
        Object.assign(new Error('EBADF'), { code: 'EBADF', fd: 1 }),
        healthyTty,
      ),
    ).toBe(true);
    expect(
      isStdioTerminalDisconnectError(
        Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }),
        { ...healthyTty, stdout: { ...healthyTty.stdout, destroyed: true } },
      ),
    ).toBe(true);
  });

  it('does not blindly enable synchronized output solely from SSH env vars', async () => {
    vi.stubEnv('SSH_CONNECTION', '10.0.0.1 54321 10.0.0.2 22');
    vi.stubEnv('SSH_TTY', '/dev/pts/1');
    vi.stubEnv('TERM_PROGRAM', 'herdr');
    vi.stubEnv('TERM', 'xterm-256color');
    vi.stubEnv('TMUX', '');
    vi.stubEnv('WT_SESSION', '');
    vi.stubEnv('ZED_TERM', '');
    vi.stubEnv('KITTY_WINDOW_ID', '');
    vi.stubEnv('VTE_VERSION', '');

    const { writeDiffToTerminal, setXtversionName } = await import(
      './terminal.js'
    );
    const { terminal, write } = createTerminal();
    const diff: Diff = [{ type: 'stdout', content: 'ssh text' }];

    writeDiffToTerminal(terminal, diff);
    expect(write).toHaveBeenLastCalledWith(
      `${SGR_RESET}ssh text${SGR_RESET}`,
    );

    // Unknown XTVERSION reply keeps BSU/ESU disabled.
    setXtversionName('herdr 0.9.5');
    writeDiffToTerminal(terminal, diff);
    expect(write).toHaveBeenLastCalledWith(
      `${SGR_RESET}ssh text${SGR_RESET}`,
    );
  });

  it('upgrades synchronized output over SSH once XTVERSION confirms a capable terminal', async () => {
    vi.stubEnv('SSH_CONNECTION', '10.0.0.1 54321 10.0.0.2 22');
    vi.stubEnv('TERM_PROGRAM', '');
    vi.stubEnv('TERM', 'xterm-256color');
    vi.stubEnv('TMUX', '');
    vi.stubEnv('WT_SESSION', '');
    vi.stubEnv('ZED_TERM', '');
    vi.stubEnv('KITTY_WINDOW_ID', '');
    vi.stubEnv('VTE_VERSION', '');

    const { writeDiffToTerminal, setXtversionName } = await import(
      './terminal.js'
    );
    const { terminal, write } = createTerminal();
    const diff: Diff = [{ type: 'stdout', content: 'ssh text' }];

    writeDiffToTerminal(terminal, diff);
    expect(write).toHaveBeenLastCalledWith(
      `${SGR_RESET}ssh text${SGR_RESET}`,
    );

    setXtversionName('iTerm2 3.5.0');
    writeDiffToTerminal(terminal, diff);
    expect(write).toHaveBeenLastCalledWith(
      `${BSU}${SGR_RESET}ssh text${SGR_RESET}${ESU}`,
    );
  });
});
