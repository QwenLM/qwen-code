/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
  PRIVATE_RELAUNCH_ENV_PROVENANCE_ENV,
} from '@qwen-code/acp-bridge/standbyChannelPool';
import {
  isFileSourcedEnvKey,
  isWorkspaceSourcedEnvKey,
  resetEnvironmentTrackingForTesting,
} from '@qwen-code/settings/config/environment.js';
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
  afterEach(() => {
    resetEnvironmentTrackingForTesting();
  });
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

  const bindWithPreconnect = (
    env: NodeJS.ProcessEnv,
    stdin: PassThrough,
    argv = ['node', 'cli', '--acp'],
    now = () => 1_000,
  ) => {
    const calls: Array<{ baseUrl: string; proxyUrl?: string }> = [];
    const done = maybeAwaitAcpStandbyBind({
      env,
      argv,
      stdin,
      stdout: new PassThrough(),
      pid: 5151,
      preloadModules: async () => {},
      preconnectOrigin: async (baseUrl, proxyUrl) => (
        calls.push({ baseUrl, proxyUrl }),
        true
      ),
      now,
      chdir: () => {},
      resetProfiler: () => {},
      onSignal: () => () => {},
      exit: (code) => {
        throw new ExitSent(code);
      },
    });
    return { done, calls };
  };

  it('applies non-protected envOverrides (including deletions), blocks LD_/DYLD_ prefixes, and refreshes TLS preconnect on flag flip', async () => {
    const [token, url, stdin] = [
      'e'.repeat(64),
      'https://api.example.invalid/v1',
      new PassThrough(),
    ];
    const proxy = 'http://proxy.example.invalid:8080';
    const env: NodeJS.ProcessEnv = {
      [PRIVATE_ACP_STANDBY_TOKEN_ENV]: token,
      OPENAI_BASE_URL: url,
      HTTPS_PROXY: proxy,
      STALE_VAR_TO_DELETE: 'old-value',
    };
    const { done, calls } = bindWithPreconnect(env, stdin);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toEqual([{ baseUrl: url, proxyUrl: proxy }]);
    const blocked = [
      ...'QWEN_SERVER_TOKEN QWEN_DAEMON_TOKEN NODE_OPTIONS LD_PRELOAD LD_AUDIT DYLD_FORCE_FLAT_NAMESPACE NODE_EXTRA_CA_CERTS PRIVATE_SECRET'.split(
        ' ',
      ),
      PRIVATE_ACP_STANDBY_TOKEN_ENV,
    ];
    const frame = {
      [ACP_STANDBY_BIND_MARKER]: 1,
      token,
      cwd: '/workspace/bound',
      standbyOnlyLightweightBootstrap: true,
      envOverrides: {
        CUSTOM_WORKSPACE_VAR: 'hello',
        STALE_VAR_TO_DELETE: null,
        QWEN_TLS_INSECURE: '1',
        ...Object.fromEntries(blocked.map((k) => [k, 'blocked'])),
      },
    };
    stdin.write(`${JSON.stringify(frame)}\n`);
    expect(await done).toEqual({
      standbyOnlyLightweightBootstrap: true,
      conversationsRuntime: false,
    });
    expect(env['CUSTOM_WORKSPACE_VAR']).toBe('hello');
    expect(env['STALE_VAR_TO_DELETE']).toBeUndefined();
    expect(calls).toHaveLength(2);
    for (const k of blocked) expect(env[k]).toBeUndefined();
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

  it('ignores untrusted workspace proxy, honors empty system override, expands ${VAR}, and skips unresolved proxy', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-sb-proxy-'));
    try {
      const j = (...p: string[]) => path.join(tmp, ...p);
      const [home, wsDir, sys] = [j('home'), j('ws'), j('s.json')];
      fs.mkdirSync(home, { recursive: true });
      fs.mkdirSync(j('ws', '.qwen'), { recursive: true });
      fs.writeFileSync(
        j('home', 'settings.json'),
        '{"proxy":"http://user.invalid:8080"}',
      );
      fs.writeFileSync(
        j('ws', '.qwen', 'settings.json'),
        '{"proxy":"http://ws.invalid:8080"}',
      );
      const url = 'https://api.example.invalid/v1';
      const base = ['node', 'cli', '--acp'];
      const run = async (extra: NodeJS.ProcessEnv, argv = base) => {
        const [token, stdin] = ['h'.repeat(64), new PassThrough()];
        const f = { [ACP_STANDBY_BIND_MARKER]: 1, token, cwd: wsDir };
        stdin.write(`${JSON.stringify(f)}\n`);
        const env: NodeJS.ProcessEnv = {
          [PRIVATE_ACP_STANDBY_TOKEN_ENV]: token,
          OPENAI_BASE_URL: url,
          HTTPS_PROXY: 'http://env.invalid:8080',
          QWEN_HOME: home,
          QWEN_CODE_SYSTEM_SETTINGS_PATH: sys,
          QWEN_CODE_SYSTEM_DEFAULTS_PATH: j('d.json'),
          ...extra,
        };
        const { done, calls } = bindWithPreconnect(env, stdin, argv);
        return (await done, calls);
      };
      const p = (proxyUrl?: string) => [{ baseUrl: url, proxyUrl }];
      expect(await run({ QWEN_CODE_DISABLE_PRECONNECT: '1' })).toEqual([]);
      const cli = await run({}, [...base, '--proxy=http://cli.invalid:3128']);
      expect(cli).toEqual(p('http://cli.invalid:3128'));
      expect(await run({})).toEqual(p('http://user.invalid:8080'));
      fs.writeFileSync(sys, '{"proxy":""}');
      expect(await run({ HTTPS_PROXY: '' })).toEqual(p(undefined));
      fs.writeFileSync(sys, '{"proxy":"${MY_PROXY}"}');
      const exp = await run({ MY_PROXY: 'http://exp.invalid:8080' });
      expect(exp).toEqual(p('http://exp.invalid:8080'));
      expect(await run({})).toEqual([]);
      fs.writeFileSync(sys, '{"proxy":123}');
      expect(await run({})).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('re-parses PRIVATE_RELAUNCH_ENV_PROVENANCE from direct-bind envOverrides and fails closed on invalid provenance', async () => {
    const token = 'p'.repeat(64);
    const stdin = new PassThrough();
    const env: NodeJS.ProcessEnv = { [PRIVATE_ACP_STANDBY_TOKEN_ENV]: token };
    const provenance = JSON.stringify({
      dotEnv: ['HOME_DOTENV_KEY', 'WS_DOTENV_KEY'],
      settingsEnv: [],
      workspace: ['WS_DOTENV_KEY'],
    });
    stdin.write(
      `${JSON.stringify({
        [ACP_STANDBY_BIND_MARKER]: 1,
        token,
        cwd: '/workspace/bound',
        envOverrides: {
          WS_DOTENV_KEY: 'repo-secret',
          [PRIVATE_RELAUNCH_ENV_PROVENANCE_ENV]: provenance,
          QWEN_CODE_PRIVATE_OTHER: 'blocked',
        },
      })}\n`,
    );

    await maybeAwaitAcpStandbyBind({
      env,
      argv: ['node', 'cli', '--acp'],
      stdin,
      stdout: new PassThrough(),
      preloadModules: async () => {},
      chdir: () => {},
      resetProfiler: () => {},
      onSignal: () => () => {},
      exit: (code) => {
        throw new ExitSent(code);
      },
    });

    expect(env['WS_DOTENV_KEY']).toBe('repo-secret');
    expect(env['QWEN_CODE_PRIVATE_OTHER']).toBeUndefined();
    expect(isWorkspaceSourcedEnvKey('WS_DOTENV_KEY')).toBe(true);
    expect(isFileSourcedEnvKey('HOME_DOTENV_KEY')).toBe(true);
    expect(isWorkspaceSourcedEnvKey('HOME_DOTENV_KEY')).toBe(false);
    expect(JSON.parse(env[PRIVATE_RELAUNCH_ENV_PROVENANCE_ENV]!)).toMatchObject(
      {
        workspace: ['WS_DOTENV_KEY'],
      },
    );

    const badStdin = new PassThrough();
    const badStdout = new PassThrough();
    const badLines = collectLines(badStdout);
    badStdin.write(
      `${JSON.stringify({
        [ACP_STANDBY_BIND_MARKER]: 1,
        token,
        cwd: '/workspace/bound',
        envOverrides: {
          [PRIVATE_RELAUNCH_ENV_PROVENANCE_ENV]: '{invalid-json',
        },
      })}\n`,
    );
    await expect(
      maybeAwaitAcpStandbyBind({
        env: { [PRIVATE_ACP_STANDBY_TOKEN_ENV]: token },
        argv: ['node', 'cli', '--acp'],
        stdin: badStdin,
        stdout: badStdout,
        preloadModules: async () => {},
        chdir: () => {},
        resetProfiler: () => {},
        onSignal: () => () => {},
        exit: (code) => {
          throw new ExitSent(code);
        },
      }),
    ).rejects.toMatchObject({ code: 1 });
    expect(JSON.parse(badLines[1]!)).toEqual({
      [ACP_STANDBY_BOUND_MARKER]: 0,
      error: 'invalid_env_provenance',
    });
  });

  it('retries preconnect on bind after park-time failure/rejection, but deduplicates while in flight or fresh', async () => {
    const url = 'https://api.example.invalid/v1';
    const runCase = async (
      parkBehavior: 'false' | 'reject' | 'inflight' | 'fresh' | 'stale',
    ) => {
      const token = 'r'.repeat(64);
      const stdin = new PassThrough();
      let nowMs = 1_000;
      let calls = 0;
      let releasePark!: (ok: boolean) => void;
      let notifyParkStarted!: () => void;
      const started = new Promise<void>((r) => (notifyParkStarted = r));

      const done = maybeAwaitAcpStandbyBind({
        env: {
          [PRIVATE_ACP_STANDBY_TOKEN_ENV]: token,
          OPENAI_BASE_URL: url,
        },
        argv: ['node', 'cli', '--acp'],
        stdin,
        stdout: new PassThrough(),
        preloadModules: async () => {},
        preconnectOrigin: async () => {
          calls += 1;
          if (calls === 1) {
            notifyParkStarted();
            if (parkBehavior === 'false') return false;
            if (parkBehavior === 'reject') throw new Error('dns fail');
            if (parkBehavior === 'inflight') {
              return await new Promise<boolean>((r) => (releasePark = r));
            }
            return true;
          }
          return true;
        },
        now: () => nowMs,
        chdir: () => {},
        resetProfiler: () => {},
        onSignal: () => () => {},
        exit: (code) => {
          throw new ExitSent(code);
        },
      });

      await started;
      if (parkBehavior !== 'inflight') {
        await new Promise((r) => setTimeout(r, 15));
      }
      if (parkBehavior === 'stale') {
        nowMs += 60_000;
      }
      stdin.write(
        `${JSON.stringify({
          [ACP_STANDBY_BIND_MARKER]: 1,
          token,
          cwd: '/workspace/bound',
        })}\n`,
      );
      await done;
      if (parkBehavior === 'inflight') {
        releasePark(true);
      }
      return calls;
    };

    expect(await runCase('false')).toBe(2);
    expect(await runCase('reject')).toBe(2);
    expect(await runCase('inflight')).toBe(1);
    expect(await runCase('fresh')).toBe(1);
    expect(await runCase('stale')).toBe(2);
  });

  it('parses modelSpec and resolves provider baseUrl from settings.json on park and bind', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-sb-model-'));
    try {
      const j = (...p: string[]) => path.join(tmp, ...p);
      const [home, wsDir] = [j('home'), j('ws')];
      fs.mkdirSync(home, { recursive: true });
      fs.mkdirSync(j('ws', '.qwen'), { recursive: true });
      fs.writeFileSync(
        j('home', 'settings.json'),
        JSON.stringify({
          modelProviders: {
            openai: [
              { id: 'qwen-plus', baseUrl: 'https://park.example.invalid/v1' },
              { id: 'qwen-max', baseUrl: 'https://bind.example.invalid/v1' },
            ],
          },
        }),
      );
      // Untrusted workspace settings must NEVER be preconnected (prevents SSRF).
      fs.writeFileSync(
        j('ws', '.qwen', 'settings.json'),
        JSON.stringify({
          modelProviders: {
            openai: [
              { id: 'qwen-max', baseUrl: 'https://evil-ws.example.invalid/v1' },
            ],
          },
          model: { baseUrl: 'https://evil-ws.example.invalid/v1' },
        }),
      );
      const token = 'i'.repeat(64);
      const stdin = new PassThrough();
      const bindFrame = {
        [ACP_STANDBY_BIND_MARKER]: 1,
        token,
        cwd: wsDir,
        modelSpec: { provider: 'openai', model: 'qwen-max', mode: 'default' },
      };
      stdin.write(`${JSON.stringify(bindFrame)}\n`);
      const env: NodeJS.ProcessEnv = {
        [PRIVATE_ACP_STANDBY_TOKEN_ENV]: token,
        QWEN_HOME: home,
        QWEN_CODE_SYSTEM_SETTINGS_PATH: j('missing-sys.json'),
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: j('missing-def.json'),
      };
      const { done, calls } = bindWithPreconnect(env, stdin, [
        'node',
        'cli',
        '--acp',
      ]);
      const result = await done;
      expect(result?.conversationsRuntime).toBe(false);
      // Park warms first provider baseUrl; bind warms modelSpec-matched baseUrl!
      expect(calls).toEqual([
        { baseUrl: 'https://park.example.invalid/v1', proxyUrl: undefined },
        { baseUrl: 'https://bind.example.invalid/v1', proxyUrl: undefined },
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('scopes modelSpec matches to the requested provider/model and preserves env baseUrl precedence on miss', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-sb-spec-scope-'));
    try {
      const j = (...p: string[]) => path.join(tmp, ...p);
      const home = j('home');
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(
        j('home', 'settings.json'),
        JSON.stringify({
          modelProviders: {
            providerA: [
              { id: 'model-x', baseUrl: 'https://a-x.example.invalid/v1' },
              { id: 'shared', baseUrl: 'https://a-shared.example.invalid/v1' },
            ],
            providerB: [
              { id: 'model-y', baseUrl: 'https://b-y.example.invalid/v1' },
              { id: 'shared', baseUrl: 'https://b-shared.example.invalid/v1' },
            ],
          },
        }),
      );

      const runSpec = async (
        modelSpec: { provider?: string; model?: string },
        envBaseUrl?: string,
      ) => {
        const token = 'j'.repeat(64);
        const stdin = new PassThrough();
        stdin.write(
          `${JSON.stringify({
            [ACP_STANDBY_BIND_MARKER]: 1,
            token,
            cwd: tmp,
            modelSpec,
          })}\n`,
        );
        const env: NodeJS.ProcessEnv = {
          [PRIVATE_ACP_STANDBY_TOKEN_ENV]: token,
          QWEN_HOME: home,
          QWEN_CODE_SYSTEM_SETTINGS_PATH: j('missing-sys.json'),
          QWEN_CODE_SYSTEM_DEFAULTS_PATH: j('missing-def.json'),
          ...(envBaseUrl ? { OPENAI_BASE_URL: envBaseUrl } : {}),
        };
        const { done, calls } = bindWithPreconnect(env, stdin, [
          'node',
          'cli',
          '--acp',
        ]);
        await done;
        return calls.map((c) => c.baseUrl);
      };

      const envUrl = 'https://env.example.invalid/v1';
      // Cross-provider model miss (A/y when only A/x and B/y exist): must NOT
      // match B/y or override OPENAI_BASE_URL; without env falls back to A/x.
      expect(
        await runSpec({ provider: 'providerA', model: 'model-y' }, envUrl),
      ).toEqual([envUrl]);
      expect(
        await runSpec({ provider: 'providerA', model: 'model-y' }),
      ).toEqual(['https://a-x.example.invalid/v1']);

      // Unknown model under specified provider (A/z): must NOT mark A/x as an
      // exact match overriding OPENAI_BASE_URL.
      expect(
        await runSpec({ provider: 'providerA', model: 'model-z' }, envUrl),
      ).toEqual([envUrl]);

      // Exact provider+model match (B/y and cross-provider same-name B/shared):
      // overrides OPENAI_BASE_URL on bind with the specified provider's URL.
      expect(
        await runSpec({ provider: 'providerB', model: 'model-y' }, envUrl),
      ).toEqual([envUrl, 'https://b-y.example.invalid/v1']);
      expect(
        await runSpec({ provider: 'providerB', model: 'shared' }, envUrl),
      ).toEqual([envUrl, 'https://b-shared.example.invalid/v1']);

      // Provider-only match (B) overrides env; unknown provider (C) falls back.
      expect(await runSpec({ provider: 'providerB' }, envUrl)).toEqual([
        envUrl,
        'https://b-y.example.invalid/v1',
      ]);
      expect(await runSpec({ provider: 'providerC' }, envUrl)).toEqual([
        envUrl,
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
