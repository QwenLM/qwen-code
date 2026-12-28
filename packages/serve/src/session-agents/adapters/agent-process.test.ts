/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  LineTooLongError,
  readJsonLines,
  scrubAgentEnv,
  terminateAgentProcess,
} from './agent-process.js';

describe('readJsonLines', () => {
  it('splits chunks into lines, including a final unterminated one', async () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    const done = readJsonLines(stream, (line) => lines.push(line));
    stream.write('{"a":1}\n{"b"');
    stream.write(':2}\n\n  \n');
    stream.end('{"c":3}');
    await done;
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  it('rejects a line over the cap and keeps draining', async () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    const done = readJsonLines(stream, (line) => lines.push(line), 10);
    stream.write('short\n');
    stream.write('x'.repeat(50));
    await expect(done).rejects.toBeInstanceOf(LineTooLongError);
    expect(lines).toEqual(['short']);
    // The writer is not blocked once the reader gave up.
    expect(stream.write('more\n')).toBe(true);
  });
});

describe('scrubAgentEnv', () => {
  it('drops Claude Code runtime markers and inherited send tokens only', () => {
    expect(
      scrubAgentEnv(
        {
          PATH: '/bin',
          CLAUDECODE: '1',
          CLAUDECODE_FOO: '1',
          CLAUDE_CODE_ENTRYPOINT: 'cli',
          CLAUDE_CODE_SESSION_ID: 's',
          CLAUDE_CODE_GIT_BASH_PATH: 'C:\\bash.exe',
          QWEN_SESSION_SEND_TOKEN: 'old',
        },
        { EXTRA: 'x' },
      ),
    ).toEqual({
      PATH: '/bin',
      CLAUDE_CODE_GIT_BASH_PATH: 'C:\\bash.exe',
      EXTRA: 'x',
    });
  });
});

describe.skipIf(process.platform === 'win32')('terminateAgentProcess', () => {
  it('does not signal a recycled pid group after the child has exited', async () => {
    const unrelated = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)'],
      { detached: true, stdio: 'ignore' },
    );
    await new Promise<void>((resolve, reject) => {
      unrelated.once('error', reject);
      unrelated.once('spawn', () => resolve());
    });
    const pid = unrelated.pid!;
    try {
      const exitedChild = {
        pid,
        exitCode: 0,
        signalCode: null,
        stdin: null,
        kill: () => true,
      } as unknown as Parameters<typeof terminateAgentProcess>[0];
      await terminateAgentProcess(exitedChild, 20);
      expect(unrelated.signalCode).toBeNull();
      expect(() => process.kill(pid, 0)).not.toThrow();
    } finally {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
      if (unrelated.exitCode === null && unrelated.signalCode === null) {
        await new Promise((resolve) => unrelated.once('exit', resolve));
      }
    }
  });
});
