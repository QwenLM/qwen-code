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

  it('applies non-protected envOverrides (including deletions), blocks LD_/DYLD_ prefixes, and refreshes stale TLS preconnect on bind', async () => {
    const token = 'e'.repeat(64);
    const env: NodeJS.ProcessEnv = {
      [PRIVATE_ACP_STANDBY_TOKEN_ENV]: token,
      OPENAI_BASE_URL: 'https://api.example.invalid/v1',
      HTTPS_PROXY: 'http://proxy.example.invalid:8080',
      STALE_VAR_TO_DELETE: 'old-value',
    };
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const preconnectCalls: Array<{ baseUrl: string; proxyUrl?: string }> = [];
    let currentTime = 10_000;

    const parked = maybeAwaitAcpStandbyBind({
      env,
      argv: ['node', 'cli', '--acp'],
      stdin,
      stdout,
      pid: 5151,
      preloadModules: async () => {},
      preconnectOrigin: async (baseUrl, proxyUrl) => {
        preconnectCalls.push({ baseUrl, proxyUrl });
        return true;
      },
      now: () => currentTime,
      chdir: () => {},
      resetProfiler: () => {},
      onSignal: () => () => {},
      exit: (code) => {
        throw new ExitSent(code);
      },
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(preconnectCalls).toEqual([
      {
        baseUrl: 'https://api.example.invalid/v1',
        proxyUrl: 'http://proxy.example.invalid:8080',
      },
    ]);

    // Advance past 55s staleness window before sending bind frame.
    currentTime += 60_000;
    stdin.write(
      `${JSON.stringify({
        [ACP_STANDBY_BIND_MARKER]: 1,
        token,
        cwd: '/workspace/bound',
        standbyOnlyLightweightBootstrap: true,
        envOverrides: {
          CUSTOM_WORKSPACE_VAR: 'hello',
          STALE_VAR_TO_DELETE: null,
          QWEN_SERVER_TOKEN: 'must-be-ignored',
          QWEN_DAEMON_TOKEN: 'must-be-ignored',
          NODE_OPTIONS: '--require=evil',
          LD_PRELOAD: '/tmp/evil.so',
          LD_AUDIT: '/tmp/evil-audit.so',
          DYLD_FORCE_FLAT_NAMESPACE: '1',
          NODE_EXTRA_CA_CERTS: '/tmp/evil.pem',
          PRIVATE_SECRET: 'must-be-ignored',
          [PRIVATE_ACP_STANDBY_TOKEN_ENV]: 'must-be-ignored',
        },
      })}\n`,
    );

    const result = await parked;
    expect(env['CUSTOM_WORKSPACE_VAR']).toBe('hello');
    expect(env['STALE_VAR_TO_DELETE']).toBeUndefined();
    expect(env['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(env['QWEN_DAEMON_TOKEN']).toBeUndefined();
    expect(env['NODE_OPTIONS']).toBeUndefined();
    expect(env['LD_PRELOAD']).toBeUndefined();
    expect(env['LD_AUDIT']).toBeUndefined();
    expect(env['DYLD_FORCE_FLAT_NAMESPACE']).toBeUndefined();
    expect(env['NODE_EXTRA_CA_CERTS']).toBeUndefined();
    expect(env['PRIVATE_SECRET']).toBeUndefined();
    expect(env[PRIVATE_ACP_STANDBY_TOKEN_ENV]).toBeUndefined();
    expect(preconnectCalls).toHaveLength(2);
    expect(result).toEqual({
      standbyOnlyLightweightBootstrap: true,
      conversationsRuntime: false,
    });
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

  it('exits 0 through the registered SIGTERM/SIGINT handler and detaches both', async () => {
    const activeSignals = new Map<NodeJS.Signals, () => void>();
    const detached: NodeJS.Signals[] = [];
    const stdin = new PassThrough();
    const stdout = new PassThrough();

    const parked = maybeAwaitAcpStandbyBind({
      env: { [PRIVATE_ACP_STANDBY_TOKEN_ENV]: 'e'.repeat(64) },
      argv: ['node', 'cli', '--acp'],
      stdin,
      stdout,
      preloadModules: async () => {},
      onSignal: (sig, handler) => {
        activeSignals.set(sig, handler);
        return () => {
          detached.push(sig);
          activeSignals.delete(sig);
        };
      },
      exit: (code) => {
        throw new ExitSent(code);
      },
    });
    const settled = parked.catch((error: unknown) => error);
    // Wait until the child is parked (ready line emitted, handlers installed).
    await vi.waitFor(() => expect(activeSignals.size).toBe(2));
    expect([...activeSignals.keys()].sort()).toEqual(['SIGINT', 'SIGTERM']);

    // Each parked-signal handler must terminate the child with code 0.
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      let code: number | undefined;
      try {
        activeSignals.get(signal)!();
      } catch (error) {
        code = (error as ExitSent).code;
      }
      expect(code).toBe(0);
    }

    // Settle the parked read so the temporary handlers are detached.
    stdin.end();
    expect(await settled).toMatchObject({ code: 0 });
    expect(detached.sort()).toEqual(['SIGINT', 'SIGTERM']);
    expect(activeSignals.size).toBe(0);
  });

  it('fails closed with malformed_bind on an unparseable or non-object frame', async () => {
    for (const frame of ['not json at all', '[1,2,3]']) {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const lines = collectLines(stdout);
      stdin.write(`${frame}\n`);
      await expect(
        maybeAwaitAcpStandbyBind({
          env: { [PRIVATE_ACP_STANDBY_TOKEN_ENV]: 'f'.repeat(64) },
          argv: ['node', 'cli', '--acp'],
          stdin,
          stdout,
          preloadModules: async () => {},
          onSignal: () => () => {},
          exit: (code) => {
            throw new ExitSent(code);
          },
        }),
      ).rejects.toMatchObject({ code: 1 });
      expect(JSON.parse(lines[1]!)).toEqual({
        [ACP_STANDBY_BOUND_MARKER]: 0,
        error: 'malformed_bind',
      });
    }
  });

  it('reports the preload failure on stderr before exiting 1', async () => {
    const stderr = new PassThrough();
    const chunks: string[] = [];
    stderr.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));

    await expect(
      maybeAwaitAcpStandbyBind({
        env: { [PRIVATE_ACP_STANDBY_TOKEN_ENV]: 'g'.repeat(64) },
        argv: ['node', 'cli', '--acp'],
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr,
        preloadModules: async () => {
          throw new Error('cannot import acpAgent');
        },
        onSignal: () => () => {},
        exit: (code) => {
          throw new ExitSent(code);
        },
      }),
    ).rejects.toMatchObject({ code: 1 });
    expect(chunks.join('')).toContain('cannot import acpAgent');
  });
});
