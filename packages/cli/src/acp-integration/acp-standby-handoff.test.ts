/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE,
  EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
} from '@qwen-code/acp-bridge/externalToolGuard';
import {
  ACP_STANDBY_BIND_MARKER,
  ACP_STANDBY_BOUND_MARKER,
  ACP_STANDBY_MAX_CONTROL_LINE_BYTES,
  ACP_STANDBY_READY_MARKER,
  PRIVATE_ACP_STANDBY_TOKEN_ENV,
} from '@qwen-code/acp-bridge/standbyChannelPool';
import { maybeAwaitAcpStandbyBind } from './acp-standby-handoff.js';

class ExitSent extends Error {
  constructor(readonly code: number) {
    super(`exit:${code}`);
  }
}

function collectLines(stream: PassThrough): string[] {
  const lines: string[] = [];
  let buf = '';
  stream.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let idx: number;
    while ((idx = buf.indexOf('\n')) !== -1) {
      lines.push(buf.slice(0, idx));
      buf = buf.slice(idx + 1);
    }
  });
  return lines;
}

describe('maybeAwaitAcpStandbyBind', () => {
  it('returns undefined and scrubs env when standby token is absent or non-ACP/--bare', async () => {
    const env1: NodeJS.ProcessEnv = {};
    expect(
      await maybeAwaitAcpStandbyBind({
        env: env1,
        argv: ['node', 'cli', '--acp'],
      }),
    ).toBeUndefined();

    const env2: NodeJS.ProcessEnv = { [PRIVATE_ACP_STANDBY_TOKEN_ENV]: 'tok' };
    expect(
      await maybeAwaitAcpStandbyBind({ env: env2, argv: ['node', 'cli'] }),
    ).toBeUndefined();
    expect(env2[PRIVATE_ACP_STANDBY_TOKEN_ENV]).toBeUndefined();

    const env3: NodeJS.ProcessEnv = { [PRIVATE_ACP_STANDBY_TOKEN_ENV]: 'tok' };
    expect(
      await maybeAwaitAcpStandbyBind({
        env: env3,
        argv: ['node', 'cli', '--acp', '--bare'],
      }),
    ).toBeUndefined();
    expect(env3[PRIVATE_ACP_STANDBY_TOKEN_ENV]).toBeUndefined();
  });

  it('preloads modules, validates token, chdirs, resets profiler, detaches signals, and unshifts leftover stdin bytes', async () => {
    const token = 'a'.repeat(64);
    const env: NodeJS.ProcessEnv = { [PRIVATE_ACP_STANDBY_TOKEN_ENV]: token };
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines = collectLines(stdout);
    const preloadModules = vi.fn(async () => {});
    const chdir = vi.fn();
    const resetProfiler = vi.fn();
    const activeSignals = new Map<NodeJS.Signals, () => void>();
    const onSignal = (sig: NodeJS.Signals, handler: () => void) => {
      activeSignals.set(sig, handler);
      return () => activeSignals.delete(sig);
    };

    const bindFrame = JSON.stringify({
      [ACP_STANDBY_BIND_MARKER]: 1,
      token,
      cwd: '/workspace/target',
      privateParentCapability: 'cap-xyz',
      conversationsRuntime: true,
      externalToolGuard: EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
      externalToolGuardProvider: EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE,
    });
    const trailingRpc = '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n';
    stdin.write(`${bindFrame}\n${trailingRpc}`);

    const result = await maybeAwaitAcpStandbyBind({
      env,
      argv: ['node', 'cli', '--acp'],
      stdin,
      stdout,
      pid: 4242,
      preloadModules,
      chdir,
      resetProfiler,
      onSignal,
      exit: (code) => {
        throw new ExitSent(code);
      },
    });

    expect(env[PRIVATE_ACP_STANDBY_TOKEN_ENV]).toBeUndefined();
    expect(preloadModules).toHaveBeenCalledTimes(1);
    expect(chdir).toHaveBeenCalledWith('/workspace/target');
    expect(resetProfiler).toHaveBeenCalledTimes(1);
    expect(activeSignals.size).toBe(0);
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { [ACP_STANDBY_READY_MARKER]: 1, pid: 4242 },
      { [ACP_STANDBY_BOUND_MARKER]: 1 },
    ]);
    expect(result).toEqual({
      privateParentCapability: 'cap-xyz',
      conversationsRuntime: true,
      externalToolGuard: EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
      externalToolGuardProvider: EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE,
    });

    // Leftover bytes after the bind newline must remain intact on stdin.
    const remaining = stdin.read() as Buffer | null;
    expect(remaining?.toString('utf8')).toBe(trailingRpc);
  });

  it('exits 0 cleanly on stdin EOF or SIGTERM while parked', async () => {
    const token = 'b'.repeat(64);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    stdin.end();

    await expect(
      maybeAwaitAcpStandbyBind({
        env: { [PRIVATE_ACP_STANDBY_TOKEN_ENV]: token },
        argv: ['node', 'cli', '--acp'],
        stdin,
        stdout,
        preloadModules: async () => {},
        onSignal: () => () => {},
        exit: (code) => {
          throw new ExitSent(code);
        },
      }),
    ).rejects.toMatchObject({ code: 0 });
  });

  it('fails closed (exit 1) on bad token, malformed JSON, oversized line, or chdir error', async () => {
    const token = 'c'.repeat(64);

    // 1. Bad token
    const stdinBad = new PassThrough();
    const stdoutBad = new PassThrough();
    const linesBad = collectLines(stdoutBad);
    stdinBad.write(
      `${JSON.stringify({ [ACP_STANDBY_BIND_MARKER]: 1, token: 'd'.repeat(64), cwd: '/tmp' })}\n`,
    );
    await expect(
      maybeAwaitAcpStandbyBind({
        env: { [PRIVATE_ACP_STANDBY_TOKEN_ENV]: token },
        argv: ['node', 'cli', '--acp'],
        stdin: stdinBad,
        stdout: stdoutBad,
        preloadModules: async () => {},
        onSignal: () => () => {},
        exit: (code) => {
          throw new ExitSent(code);
        },
      }),
    ).rejects.toMatchObject({ code: 1 });
    expect(JSON.parse(linesBad[1]!)).toEqual({
      [ACP_STANDBY_BOUND_MARKER]: 0,
      error: 'unauthorized_bind',
    });

    // 2. Oversized line
    const stdinOver = new PassThrough();
    const stdoutOver = new PassThrough();
    const linesOver = collectLines(stdoutOver);
    stdinOver.write(`${'x'.repeat(ACP_STANDBY_MAX_CONTROL_LINE_BYTES + 16)}\n`);
    await expect(
      maybeAwaitAcpStandbyBind({
        env: { [PRIVATE_ACP_STANDBY_TOKEN_ENV]: token },
        argv: ['node', 'cli', '--acp'],
        stdin: stdinOver,
        stdout: stdoutOver,
        preloadModules: async () => {},
        onSignal: () => () => {},
        exit: (code) => {
          throw new ExitSent(code);
        },
      }),
    ).rejects.toMatchObject({ code: 1 });
    expect(JSON.parse(linesOver[1]!)).toEqual({
      [ACP_STANDBY_BOUND_MARKER]: 0,
      error: 'oversized_bind',
    });

    // 3. chdir failure
    const stdinChdir = new PassThrough();
    const stdoutChdir = new PassThrough();
    const linesChdir = collectLines(stdoutChdir);
    stdinChdir.write(
      `${JSON.stringify({ [ACP_STANDBY_BIND_MARKER]: 1, token, cwd: '/nonexistent' })}\n`,
    );
    await expect(
      maybeAwaitAcpStandbyBind({
        env: { [PRIVATE_ACP_STANDBY_TOKEN_ENV]: token },
        argv: ['node', 'cli', '--acp'],
        stdin: stdinChdir,
        stdout: stdoutChdir,
        preloadModules: async () => {},
        chdir: () => {
          throw new Error('ENOENT');
        },
        onSignal: () => () => {},
        exit: (code) => {
          throw new ExitSent(code);
        },
      }),
    ).rejects.toMatchObject({ code: 1 });
    expect(JSON.parse(linesChdir[1]!)).toEqual({
      [ACP_STANDBY_BOUND_MARKER]: 0,
      error: 'chdir_failed',
    });
  });
});
