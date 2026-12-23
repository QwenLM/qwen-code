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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { parseArguments } from '../config/parse-arguments.js';
import { PersonalWorkerAgent } from '../worker/personal-worker-agent.js';
import { connectPersonalWorker } from './worker.js';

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
                  displayName: 'Test',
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
