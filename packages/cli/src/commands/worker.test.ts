/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import yargs from 'yargs';
import { WebSocketServer } from 'ws';
import { parseArguments } from '../config/parse-arguments.js';
import {
  PERSONAL_WORKER_PROTOCOL_VERSION,
  PersonalWorkerAgent,
} from '../worker/personal-worker-agent.js';
import { connectPersonalWorker, workerCommand } from './worker.js';

const tempDirs: string[] = [];
const servers: http.Server[] = [];
const wsServers: WebSocketServer[] = [];

afterEach(async () => {
  process.exitCode = undefined;
  for (const wss of wsServers.splice(0)) {
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise<void>((r) => wss.close(() => r()));
  }
  for (const srv of servers.splice(0)) {
    await new Promise<void>((r) => {
      srv.close(() => r());
      srv.closeAllConnections();
    });
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), prefix)),
  );
  tempDirs.push(dir);
  return dir;
}

describe('worker connect --token-stdin', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function setup(chunks: string[]) {
    const root = await makeTempDir('qwen-worker-stdin-');
    const config = path.join(
      await makeTempDir('qwen-worker-stdin-cfg-'),
      'worker.json',
    );
    const stdin = Readable.from(chunks.map((chunk) => Buffer.from(chunk)));
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(
      stdin as typeof process.stdin,
    );
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const request = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected request'));
    const run = async (...extra: string[]) =>
      yargs([
        'worker',
        'connect',
        '--server=http://127.0.0.1:18080',
        `--root=${root}`,
        '--no-shell',
        '--token-stdin',
        `--config=${config}`,
        ...extra,
      ])
        .command(workerCommand)
        .exitProcess(false)
        .fail((message, error) => {
          throw error ?? new Error(message);
        })
        .parseAsync();
    return {
      root,
      config,
      run,
      request,
      output: () => [...stdout.mock.calls, ...stderr.mock.calls].join(''),
    };
  }

  it('enrolls once with trimmed input and saves the requested files-only config', async () => {
    const { root, config, run, request, output } = await setup([
      'tok_',
      'once\r\n',
    ]);
    request.mockResolvedValue(
      Response.json({
        nodeId: 'pw_test',
        displayName: 'tok_once',
        deviceToken: 'device_secret',
      }),
    );
    await run();
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:18080/v1/worker/v1/enroll');
    expect(JSON.parse(String(init?.body)).enrollmentToken).toBe('tok_once');
    expect(JSON.parse(await fs.readFile(config, 'utf8'))).toMatchObject({
      allowedRoots: [root],
      allowShell: false,
      deviceToken: 'device_secret',
      displayName: os.hostname(),
    });
    await yargs(['worker', 'status', `--config=${config}`])
      .command(workerCommand)
      .parseAsync();
    expect(output()).toContain('pw_test');
    expect(output()).not.toMatch(/tok_once|device_secret/);
  });

  it.each([
    ['Laptop tok_once (online)', 'Local'],
    ['Laptop device_secret (online)', 'Local'],
    ['Gateway name', 'Gateway name'],
  ])('protects standalone enrollment metadata: %s', async (name, expected) => {
    const { root, config, request, output } = await setup([]);
    request.mockResolvedValue(
      Response.json({
        nodeId: 'pw_test',
        displayName: name,
        deviceToken: ' device_secret ',
      }),
    );
    await yargs([
      'worker',
      'connect',
      '--server=http://127.0.0.1:18080',
      `--root=${root}`,
      '--name=Local',
      '--token=tok_once',
      `--config=${config}`,
    ])
      .command(workerCommand)
      .parseAsync();
    expect(JSON.parse(await fs.readFile(config, 'utf8'))).toMatchObject({
      displayName: expected,
      allowShell: true,
    });
    expect(output()).toContain(expected);
    expect(output()).not.toMatch(/tok_once|device_secret/);
  });

  it('rejects credentials in the required node ID before saving', async () => {
    const { run, request, config, output } = await setup(['tok_once']);
    request.mockResolvedValue(
      Response.json({ nodeId: 'pw_tok_once', deviceToken: 'device_secret' }),
    );
    await expect(run()).rejects.toThrow(
      /^Personal worker enrollment failed\.$/,
    );
    await expect(fs.stat(config)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(output()).not.toMatch(/tok_once|device_secret/);
  });

  it.each([
    { chunks: [], error: /non-empty/ },
    { chunks: ['  \n'], error: /non-empty/ },
    { chunks: ['界'.repeat(1365), 'aa'], error: /4096/ },
    {
      chunks: ['tok_once'],
      extra: '--token=another',
      error: /mutually exclusive/,
    },
  ])(
    'rejects invalid input without starting device pairing ($#)',
    async ({ chunks, extra, error }) => {
      const { run, request, config } = await setup(chunks);
      await expect(extra ? run(extra) : run()).rejects.toThrow(error);
      expect(request).not.toHaveBeenCalled();
      await expect(fs.stat(config)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it('does not print tokens echoed by gateway errors', async () => {
    const { run, request, output } = await setup(['tok_once']);
    request.mockResolvedValue(
      Response.json({ message: 'Denied tok_once' }, { status: 403 }),
    );
    await expect(run()).rejects.toThrow(
      /^Personal worker enrollment failed\.$/,
    );
    expect(output()).not.toContain('tok_once');
  });
});

describe('worker CLI command lifecycle and cancellation', () => {
  it('exits with code 0 after `worker status` instead of falling through to main flow', async () => {
    const dir = await makeTempDir('qwen-worker-cli-');
    const missingCfg = path.join(dir, 'missing.json');
    const origArgv = process.argv;
    const stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    try {
      process.argv = [
        'node',
        'qwen',
        'worker',
        'status',
        '--config',
        missingCfg,
      ];
      await expect(parseArguments()).rejects.toThrow('process.exit called');
      expect(exitSpy).toHaveBeenCalledWith(0);
      const output = stdoutSpy.mock.calls.map(([c]) => String(c)).join('');
      expect(output).toContain('Not connected');
    } finally {
      process.argv = origArgv;
      stdoutSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  it('does not create or overwrite config when connect is aborted mid-request (enroll and device poll)', async () => {
    const dir = await makeTempDir('qwen-worker-abort-');
    const root = path.join(dir, 'ws');
    await fs.mkdir(root);

    // 1. In-flight enrollment token request aborted before server resolves -> must not create config.
    const enrollCfg = path.join(dir, 'enroll.json');
    const enrollAbort = new AbortController();
    const enrollFetch = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        expect(init?.signal).toBe(enrollAbort.signal);
        enrollAbort.abort();
        return new Response(
          JSON.stringify({
            nodeId: 'pw_aborted',
            deviceToken: 'qpw_should_not_save',
            displayName: 'Aborted',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    ) as unknown as typeof fetch;

    await expect(
      connectPersonalWorker({
        serverUrl: 'http://127.0.0.1:18080',
        roots: [root],
        enrollmentToken: 'tok_once',
        allowShell: false,
        configPath: enrollCfg,
        fetchImpl: enrollFetch,
        signal: enrollAbort.signal,
        onLog: () => {},
      }),
    ).rejects.toThrow(/cancelled/i);
    await expect(fs.stat(enrollCfg)).rejects.toThrow();

    // 2. In-flight Device Flow poll aborted before response -> must not overwrite existing config.
    const pollCfg = path.join(dir, 'existing.json');
    const sentinel = '{"keep":true}\n';
    await fs.writeFile(pollCfg, sentinel, 'utf8');
    const pollAbort = new AbortController();
    const pollFetch = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        expect(init?.signal).toBe(pollAbort.signal);
        if (String(url).endsWith('/pairing/start')) {
          return new Response(
            JSON.stringify({
              pairingId: 'p1',
              deviceCode: 'dc1',
              userCode: '1234',
              verificationPath: '/personal-workers/pair',
              pollIntervalSeconds: 1,
              expiresAt: Date.now() + 60_000,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        pollAbort.abort();
        return new Response(
          JSON.stringify({
            status: 'approved',
            nodeId: 'pw_aborted_poll',
            deviceToken: 'qpw_should_not_overwrite',
            displayName: 'Aborted Poll',
            expiresAt: Date.now() + 60_000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    ) as unknown as typeof fetch;

    await expect(
      connectPersonalWorker({
        serverUrl: 'http://127.0.0.1:18080',
        roots: [root],
        allowShell: false,
        configPath: pollCfg,
        fetchImpl: pollFetch,
        signal: pollAbort.signal,
        onLog: () => {},
      }),
    ).rejects.toThrow(/cancelled/i);
    expect(await fs.readFile(pollCfg, 'utf8')).toBe(sentinel);
  });

  it('does not log a device code echoed in the approval URL', async () => {
    const root = await makeTempDir('qwen-worker-device-');
    const onLog = vi.fn();
    await expect(
      connectPersonalWorker({
        serverUrl: 'http://127.0.0.1:18080',
        roots: [root],
        configPath: path.join(
          await makeTempDir('qwen-worker-device-cfg-'),
          'config.json',
        ),
        allowShell: false,
        onLog,
        fetchImpl: async () =>
          Response.json({
            deviceCode: 'private_code',
            userCode: 'ABCD',
            verificationPath: '/pair?code=private_code',
          }),
      }),
    ).rejects.toThrow(/^Personal worker enrollment failed\.$/);
    expect(onLog).not.toHaveBeenCalled();
  });

  it('pairs via live loopback Device Flow, enforces same-origin verification URL, saves 0600 config, and never logs secrets', async () => {
    const token = `qpw_pair_${randomUUID().replaceAll('-', '')}`;
    const deviceCode = `dev_${randomUUID().replaceAll('-', '')}`;
    let polls = 0;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (url.pathname === '/v1/worker/v1/pairing/start') {
          res.end(
            JSON.stringify({
              pairingId: 'pair_1',
              deviceCode,
              userCode: 'ABCD-1234',
              verificationPath: 'https://evil.example/phish',
              pollIntervalSeconds: 1,
              expiresAt: Date.now() + 60_000,
            }),
          );
          return;
        }
        polls += 1;
        res.end(
          JSON.stringify(
            polls === 1
              ? {
                  status: 'pending',
                  displayName: 'Test',
                  expiresAt: Date.now() + 60_000,
                }
              : {
                  status: 'approved',
                  nodeId: 'pw_node_paired',
                  deviceToken: token,
                  displayName: `Worker ${token}`,
                  expiresAt: Date.now() + 60_000,
                },
          ),
        );
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const workspace = await makeTempDir('qwen-pw-pair-ws-');
    const cfgPath = path.join(
      await makeTempDir('qwen-pw-pair-cfg-'),
      'worker.json',
    );
    const logs: string[] = [];

    const config = await connectPersonalWorker({
      serverUrl: baseUrl,
      roots: [workspace],
      displayName: 'Test',
      allowShell: true,
      configPath: cfgPath,
      onLog: (line) => logs.push(line),
    });
    expect(config.nodeId).toBe('pw_node_paired');
    expect(config.deviceToken).toBe(token);
    const out = logs.join('\n');
    expect(out).toContain('ABCD-1234');
    expect(out).toContain(`${baseUrl}/personal-workers/pair`);
    expect(out).not.toContain('evil.example');
    expect(out).not.toContain(token);
    if (process.platform !== 'win32') {
      expect((await fs.stat(cfgPath)).mode & 0o777).toBe(0o600);
    }
  });

  it('resolves agent.start cleanly when aborted during reconnect backoff', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    wsServers.push(wss);
    await new Promise<void>((r) => wss.once('listening', r));
    let markDropped!: () => void;
    const dropped = new Promise<void>((r) => {
      markDropped = r;
    });
    wss.on('connection', (ws) => {
      ws.on('message', (data) => {
        const frame = JSON.parse(data.toString()) as {
          type?: string;
          connectionId?: string;
        };
        if (frame.type === 'hello') {
          ws.send(
            JSON.stringify({
              type: 'welcome',
              nodeId: 'pw_node_abort',
              connectionId: frame.connectionId,
              tokenGeneration: 1,
            }),
          );
          setTimeout(() => {
            ws.close(1011, 'simulated_drop');
            markDropped();
          }, 10);
        }
      });
    });
    const port = (wss.address() as AddressInfo).port;
    const workspace = await makeTempDir('qwen-pw-abort-backoff-');
    const agent = new PersonalWorkerAgent({
      config: {
        version: 1,
        serverUrl: `http://127.0.0.1:${port}`,
        nodeId: 'pw_node_abort',
        deviceToken: 'tok_abort',
        displayName: 'Abort Test',
        allowedRoots: [workspace],
        allowShell: false,
      },
      clientVersion: '0.31.0',
      initialReconnectDelayMs: 60_000,
      maxReconnectDelayMs: 60_000,
    });
    const abort = new AbortController();
    const run = agent.start(abort.signal);
    await dropped;
    await new Promise((r) => setTimeout(r, 100));
    abort.abort();
    await expect(run).resolves.toBeUndefined();
  });
});

describe('managed worker parent IPC disconnect', () => {
  const connectedDescriptor = Object.getOwnPropertyDescriptor(
    process,
    'connected',
  );

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    Object.defineProperty(process, 'connected', {
      configurable: true,
      value: connectedDescriptor?.value,
    });
  });

  async function runStart(connected: boolean, onStart?: () => void) {
    const root = await makeTempDir('qwen-pw-parent-');
    const config = path.join(root, 'worker.json');
    await fs.writeFile(
      config,
      JSON.stringify({
        version: 1,
        serverUrl: 'http://127.0.0.1:18080',
        nodeId: 'pw_node_parent',
        deviceToken: 'parent-test-token',
        displayName: 'Parent test',
        allowedRoots: [root],
        allowShell: false,
      }),
    );
    vi.stubEnv('QWEN_MANAGED_WORKER_IPC', '1');
    Object.defineProperty(process, 'connected', {
      configurable: true,
      value: connected,
    });
    const start = vi
      .spyOn(PersonalWorkerAgent.prototype, 'start')
      .mockImplementation(async (signal) => {
        onStart?.();
        if (signal?.aborted) return;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('Worker was not aborted')),
            1000,
          );
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      });
    await Promise.race([
      yargs(['worker', 'start', `--config=${config}`])
        .command(workerCommand)
        .exitProcess(false)
        .fail((message, error) => {
          throw error ?? new Error(message);
        })
        .parseAsync(),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error('Worker start did not settle')),
          1500,
        ),
      ),
    ]);
    return start;
  }

  it('aborts the worker when its parent IPC channel disconnects', async () => {
    const start = await runStart(true, () => {
      process.emit('disconnect');
    });
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0]?.[0]?.aborted).toBe(true);
  });

  it('does not connect when IPC is already closed during initialization', async () => {
    const start = await runStart(false);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0]?.[0]?.aborted).toBe(true);
  });
});

describe('worker status', () => {
  it('prints clientVersion and protocolVersion in worker status JSON output', async () => {
    const root = await makeTempDir('qwen-pw-status-');
    const config = path.join(root, 'worker.json');
    await fs.writeFile(
      config,
      JSON.stringify({
        version: 1,
        serverUrl: 'http://127.0.0.1:18080',
        nodeId: 'pw_node_status',
        deviceToken: 'status-test-token',
        displayName: 'Status Node',
        allowedRoots: [root],
        allowShell: false,
      }),
    );
    let output = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      output += String(chunk);
      return true;
    }) as typeof process.stdout.write);
    const previousCliVersion = process.env['CLI_VERSION'];
    process.env['CLI_VERSION'] = '0.99.1-test';
    try {
      await yargs(['worker', 'status', `--config=${config}`])
        .command(workerCommand)
        .exitProcess(false)
        .fail((message, error) => {
          throw error ?? new Error(message);
        })
        .parseAsync();
    } finally {
      if (previousCliVersion === undefined) {
        delete process.env['CLI_VERSION'];
      } else {
        process.env['CLI_VERSION'] = previousCliVersion;
      }
    }

    const parsed = JSON.parse(output) as Record<string, unknown>;
    expect(parsed['nodeId']).toBe('pw_node_status');
    // The version describes the querying CLI, not the worker config, so it is
    // nested the same way `worker service status` reports it.
    expect(parsed['queryingCli']).toEqual({
      clientVersion: '0.99.1-test',
      protocolVersion: PERSONAL_WORKER_PROTOCOL_VERSION,
    });
    expect(parsed['clientVersion']).toBeUndefined();
    expect(parsed['protocolVersion']).toBeUndefined();
    expect(parsed['deviceToken']).toBeUndefined();
  });
});
