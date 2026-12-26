/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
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

  it('parses deferMcpDiscovery & modelSpec and resolves provider baseUrl from settings.json on park and bind', async () => {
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
        deferMcpDiscovery: true,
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
      expect(result?.deferMcpDiscovery).toBe(true);
      // Park warms first provider baseUrl; bind warms modelSpec-matched baseUrl!
      expect(calls).toEqual([
        { baseUrl: 'https://park.example.invalid/v1', proxyUrl: undefined },
        { baseUrl: 'https://bind.example.invalid/v1', proxyUrl: undefined },
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('prewarmToolDeclarations warms openAIToolSchemaCache, calls dispose, isolates throws, and leaves env/cwd untouched', async () => {
    const { prewarmToolDeclarations } = await import(
      './standby-tool-schema-prewarm.js'
    );
    const { convertLlmToolsToOpenAI, resetToolSchemaCacheForTesting } =
      await import(
        '@qwen-code/qwen-code-core/core/openaiContentGenerator/converter.js'
      );
    const { SchemaValidator } = await import(
      '@qwen-code/qwen-code-core/utils/schemaValidator.js'
    );

    resetToolSchemaCacheForTesting();
    const envBefore = {
      session: process.env['QWEN_CODE_SESSION_ID'],
      projectDir: process.env['QWEN_CODE_PROJECT_DIR'],
      model: process.env['QWEN_CODE_MODEL'],
    };
    const cwdBefore = process.cwd();
    const disposed = vi.fn();

    const sampleSchema = {
      name: 'read_file',
      description: 'Read a file',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          file_path: { type: 'string' },
          offset: { type: ['integer', 'null'] },
        },
        required: ['file_path'],
        additionalProperties: false,
      },
    };
    const teamSchema = {
      name: 'agent_team_probe',
      description: 'Agent team variant',
      parametersJsonSchema: {
        type: 'object',
        properties: { prompt: { type: 'string' }, name: { type: 'string' } },
        required: ['prompt'],
        additionalProperties: false,
      },
    };

    const warmedCount = await prewarmToolDeclarations([
      (stub) => {
        expect(stub.isAgentTeamEnabled()).toBe(false);
        expect(stub.isTodoWriteEnabled()).toBe(true);
        expect(stub.getCronRecurringMaxAgeDays()).toBe(7);
        expect(stub.getSubagentManager().getAvailableModelGrades()).toEqual(
          new Map(),
        );
        return { schema: sampleSchema, dispose: disposed };
      },
      (_, teamStub) => {
        expect(teamStub.isAgentTeamEnabled()).toBe(true);
        return { schema: teamSchema };
      },
      () => {
        throw new Error('simulated optional tool init error');
      },
    ]);

    expect(warmedCount).toBe(2);
    expect(disposed).toHaveBeenCalledTimes(1);
    expect(process.env['QWEN_CODE_SESSION_ID']).toBe(envBefore.session);
    expect(process.env['QWEN_CODE_PROJECT_DIR']).toBe(envBefore.projectDir);
    expect(process.env['QWEN_CODE_MODEL']).toBe(envBefore.model);
    expect(process.cwd()).toBe(cwdBefore);

    const compileSpy = vi.spyOn(SchemaValidator, 'compileStrict');
    try {
      await convertLlmToolsToOpenAI(
        [{ functionDeclarations: [sampleSchema, teamSchema] }],
        'auto',
        false,
      );
      await convertLlmToolsToOpenAI(
        [{ functionDeclarations: [sampleSchema, teamSchema] }],
        'auto',
        true,
      );
      expect(compileSpy).not.toHaveBeenCalled();
    } finally {
      compileSpy.mockRestore();
    }
  });
});
