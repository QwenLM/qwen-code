/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ManagedLocalPersonalWorker,
  readCliEntryPackageVersion,
} from './managed-local-personal-worker.js';

const cli = `
import { appendFileSync, writeFileSync } from 'node:fs';
const [command, action, ...args] = process.argv.slice(2);
const option = name => args.find(a => a.startsWith('--' + name + '=')).split('=')[1];
if (command !== 'worker' || process.env.QWEN_SERVER_TOKEN || process.env.QWEN_PERSONAL_WORKER_CONFIG || process.env.OPENAI_API_KEY || args.join(' ').includes('enrollment-secret')) process.exit(2);
const config = option('config');
const expectedHome = config.replace(/[\\/]config\\.json$/, '');
if (process.env.HOME !== expectedHome || process.env.USERPROFILE !== expectedHome) process.exit(7);
if (action === 'connect') {
  if (process.send || process.env.QWEN_MANAGED_WORKER_IPC) process.exit(5);
  let token = '';
  for await (const part of process.stdin) token += part;
  if (!args.includes('--token-stdin') || token !== 'enrollment-secret') process.exit(3);
  const serverUrl = option('server');
  writeFileSync(config, JSON.stringify({ version: 1, nodeId: 'node', deviceToken: 'device-secret', serverUrl, displayName: token, allowedRoots: args.filter(a => a.startsWith('--root=')).map(a => a.slice(7)), allowShell: !args.includes('--no-shell') }), { mode: 0o600 });
  writeFileSync(config + '.env.json', JSON.stringify({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }));
  if (serverUrl.endsWith('/fail')) { console.error(token); process.exit(1); }
  if (serverUrl.endsWith('/hang')) { writeFileSync('pending', ''); setInterval(() => {}, 1000); }
} else if (action === 'start') {
  if (!process.send || process.env.QWEN_MANAGED_WORKER_IPC !== '1') process.exit(6);
  process.on('message', event => {
    if (event === 'worker.listFiles') {
      process.send({
        type: 'worker.files',
        leases: [
          {},
          { storageId: 'x', leaseId: 'a'.repeat(2049), runtimeInstanceId: 'x' },
          { storageId: 'workspace', leaseId: '   ', runtimeInstanceId: 'runtime' },
          { storageId: 'workspace', leaseId: 'lease', runtimeInstanceId: 'runtime', token: 'not-forwarded' },
          { storageId: 'second', leaseId: 'lease2', runtimeInstanceId: 'runtime2' },
        ],
      });
    } else if (event === 'disconnect') process.disconnect();
    else if (typeof event === 'string') process.send({ type: 'worker.gateway', event, at: Date.now() });
    else if (event && typeof event === 'object') process.send({ type: 'worker.gateway', event: event.event, at: event.at ?? Date.now(), ...(event.clientVersion ? { clientVersion: event.clientVersion } : {}) });
  });
  appendFileSync('starts', process.pid + '\\n');
  setInterval(() => {}, 1000);
} else process.exit(4);
`;

describe('ManagedLocalPersonalWorker', () => {
  let directory: string;
  let entry: string;
  let worker: ManagedLocalPersonalWorker;
  const file = (name: string) => path.join(directory, 'personal-worker', name);
  const input = {
    serverUrl: 'https://gateway.example',
    token: 'enrollment-secret',
    allowedRoots: [path.resolve('first root'), path.resolve('second')],
    allowShell: false,
  };
  const empty = {
    paired: false,
    running: false,
    enabled: false,
    gatewayState: 'offline',
  };

  beforeEach(async () => {
    directory = await mkdtemp(path.resolve('.worker-test-'));
    entry = path.join(directory, 'cli.mjs');
    await writeFile(entry, cli);
    worker = new ManagedLocalPersonalWorker(directory, entry, process.env);
    vi.stubEnv('QWEN_SERVER_TOKEN', 'private');
    vi.stubEnv('OPENAI_API_KEY', 'private');
    vi.stubEnv(
      'QWEN_PERSONAL_WORKER_CONFIG',
      path.join(directory, 'standalone'),
    );
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('pairs privately, serializes grants and returns only public fields', async () => {
    expect(await worker.status()).toEqual(empty);
    await expect(worker.start()).rejects.toThrow();
    const first = worker.pair(input);
    await expect(worker.pair(input)).rejects.toThrow(/Disconnect/);
    expect(await first).toEqual({
      paired: true,
      running: false,
      enabled: false,
      gatewayState: 'offline',
      serverUrl: input.serverUrl,
      allowedRoots: input.allowedRoots,
      allowShell: false,
    });
    expect(existsSync(path.join(directory, 'standalone'))).toBe(false);
    if (process.platform !== 'win32') {
      expect(statSync(file('')).mode & 0o777).toBe(0o700);
      expect(statSync(file('config.json')).mode & 0o777).toBe(0o600);
    }
    await worker.resume();
    expect((await worker.status()).running).toBe(false);
    expect(await worker.disconnect()).toEqual(empty);
    expect(existsSync(file('config.json'))).toBe(false);
    expect((await worker.pair({ ...input, allowShell: true })).allowShell).toBe(
      true,
    );
  });

  it.each([
    { capability: null, probe: 200, drain: 404, calls: 1, error: false },
    { capability: '2', probe: 200, drain: 404, calls: 1, error: false },
    { capability: null, probe: 404, drain: 200, calls: 1, error: true },
    { capability: '1', probe: 200, drain: 404, calls: 3, error: true },
    { capability: '1', probe: 200, drain: 200, calls: 3, error: false },
  ])(
    'negotiates personal drain: $capability, probe $probe, drain $drain',
    async ({ capability, probe, drain, calls, error }) => {
      worker = new ManagedLocalPersonalWorker(directory, entry, process.env, {
        internalUrl: 'http://127.0.0.1:20001',
        harnessToken: 'internal',
        isAlive: () => true,
      });
      await worker.pair(input);
      await worker.start();
      const child = worker['child']!;
      child.send('ack');
      await vi.waitFor(async () =>
        expect((await worker.status()).gatewayState).toBe('online'),
      );
      const ops = 'http://127.0.0.1:20001/internal/managed-ops/v1';
      const request = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async (url, init) => {
          expect(child.connected).toBe(true);
          expect(init?.redirect).toBe('error');
          expect(new Headers(init?.headers).get('Authorization')).toBe(
            'Bearer internal',
          );
          if (url === `${ops}/status`) {
            expect(init?.body).toBeUndefined();
            return new Response(null, {
              status: probe,
              headers: capability
                ? { 'X-Qwen-Personal-Files-Drain': capability }
                : {},
            });
          }
          expect(url).toBe(`${ops}/resources/drain-personal-files`);
          expect(init?.method).toBe('POST');
          return new Response(null, { status: drain });
        });
      try {
        if (error) await expect(worker.close()).rejects.toThrow('HTTP 404');
        else await worker.close();
        expect(request).toHaveBeenCalledTimes(calls);
        expect(request.mock.calls[0][0]).toBe(`${ops}/status`);
        if (calls > 1)
          expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toEqual({
            storageId: 'workspace',
            leaseId: 'lease',
            runtimeInstanceId: 'runtime',
          });
        expect(child.connected).toBe(false);
      } finally {
        request.mockRestore();
        worker = new ManagedLocalPersonalWorker(directory, entry, process.env);
      }
    },
  );

  async function startForDrain(isAlive = () => true) {
    worker = new ManagedLocalPersonalWorker(directory, entry, process.env, {
      internalUrl: 'http://127.0.0.1:20001',
      harnessToken: 'internal',
      isAlive,
    });
    await worker.pair(input);
    await worker.start();
    const child = worker['child']!;
    if (process.platform !== 'win32')
      expect(process.kill(-child.pid!, 0)).toBe(true);
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(null, {
        headers: { 'X-Qwen-Personal-Files-Drain': '1' },
      }),
    );
    vi.stubGlobal('fetch', request);
    return { child, request };
  }

  it.each(['stop', 'disconnect'] as const)(
    'drains once on %s without requiring a cached ACK',
    async (action) => {
      const { child, request } = await startForDrain();
      request.mockImplementation(async () => {
        expect(child.connected).toBe(true);
        return new Response(null);
      });
      expect(await worker[action]()).toMatchObject({
        running: false,
        enabled: false,
        paired: action === 'stop',
      });
      await worker.close();
      expect(request).toHaveBeenCalledTimes(3);
      expect(request.mock.calls[1][1]?.signal).not.toBe(
        request.mock.calls[2][1]?.signal,
      );
    },
  );

  it('continues after a dropped request and still disconnects on failure', async () => {
    const { child, request } = await startForDrain();
    request
      .mockRejectedValueOnce(new Error('reset'))
      .mockResolvedValueOnce(new Response(null));
    await expect(worker.disconnect()).rejects.toThrow('reset');
    expect(JSON.parse(String(request.mock.calls[2][1]?.body)).leaseId).toBe(
      'lease2',
    );
    expect(child.connected).toBe(false);
    expect(await worker.status()).toEqual(empty);
  });

  it('keeps the first failure when a later request disconnects', async () => {
    const { request } = await startForDrain();
    request
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockRejectedValueOnce(new Error('reset'));
    await expect(worker.stop()).rejects.toThrow('HTTP 404');
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('reports interruption after opt-in if the broker exits mid-batch', async () => {
    let alive = true;
    const { request } = await startForDrain(() => alive);
    request.mockImplementationOnce(async () => {
      alive = false;
      return new Response(null);
    });
    await expect(worker.stop()).rejects.toThrow('interrupted');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each(['timeout', 'empty'])(
    'terminates without probing on an IPC %s',
    async (reply) => {
      const { child, request } = await startForDrain();
      const send = vi.spyOn(child, 'send').mockImplementation(() => {
        if (reply === 'empty')
          child.emit('message', { type: 'worker.files', leases: [] });
        return true;
      });
      await worker.close();
      expect(send).toHaveBeenCalledWith(
        'worker.listFiles',
        expect.any(Function),
      );
      expect(child.connected).toBe(false);
      expect(request).not.toHaveBeenCalled();
    },
  );

  it('does not probe an unavailable broker', async () => {
    const { request } = await startForDrain(() => false);
    await worker.close();
    expect(request).not.toHaveBeenCalled();
  });

  it('starts once, preserves opt-in across shutdown and disables on stop', async () => {
    await worker.pair(input);
    await Promise.all([worker.start(), worker.start(), worker.resume()]);
    const pids = () =>
      readFileSync(file('starts'), 'utf8').trim().split('\n').map(Number);
    await vi.waitFor(() => expect(pids()).toHaveLength(1));
    await Promise.all([worker.close(), worker.close()]);
    expect(() => process.kill(pids()[0], 0)).toThrow();
    expect(await worker.status()).toMatchObject({
      running: false,
      enabled: true,
    });
    await expect(worker.start()).rejects.toThrow();
    worker = new ManagedLocalPersonalWorker(directory, entry, process.env);
    await worker.resume();
    await vi.waitFor(() => expect(pids()).toHaveLength(2));
    expect(await worker.stop()).toMatchObject({
      running: false,
      enabled: false,
    });
    await worker.close();
    worker = new ManagedLocalPersonalWorker(directory, entry, process.env);
    await worker.resume();
    expect((await worker.status()).running).toBe(false);
    await worker.start();
    expect(await worker.disconnect()).toEqual(empty);
  });

  it('isolates exits and permits restart without losing the preference', async () => {
    await worker.pair(input);
    await writeFile(entry, 'process.exit(1);');
    await worker.start();
    await vi.waitFor(async () =>
      expect(await worker.status()).toMatchObject({
        running: false,
        enabled: true,
        gatewayState: 'offline',
      }),
    );
    await writeFile(entry, cli);
    expect((await worker.start()).running).toBe(true);
  });

  it('expires confirmations and isolates them across crashes and manual restarts', async () => {
    await worker.pair(input);
    expect(await worker.start()).toMatchObject({ gatewayState: 'connecting' });
    const child = worker['child']!;
    const expectState = async (gatewayState: string) => {
      await vi.waitFor(async () => {
        const status = await worker.status();
        expect(status.gatewayState).toBe(gatewayState);
        expect(status).not.toHaveProperty('displayName');
        expect(JSON.stringify(status)).not.toContain(input.token);
        if (gatewayState !== 'online')
          expect(status).not.toHaveProperty('lastGatewayAckAt');
      });
    };
    const before = Date.now();
    child.send('ack');
    await expectState('online');
    const ack = (await worker.status()).lastGatewayAckAt!;
    expect(ack).toBeGreaterThanOrEqual(before);
    expect(ack).toBeLessThanOrEqual(Date.now());
    const clock = vi.spyOn(Date, 'now').mockReturnValue(ack + 45_000);
    try {
      expect((await worker.status()).gatewayState).toBe('unknown');
      expect(await worker.status()).not.toHaveProperty('lastGatewayAckAt');
    } finally {
      clock.mockRestore();
    }
    child.send('ack');
    await expectState('online');
    child.send('reconnecting');
    await expectState('reconnecting');
    const reconnectClock = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Date.now() + 45_000);
    try {
      expect((await worker.status()).gatewayState).toBe('unknown');
    } finally {
      reconnectClock.mockRestore();
    }
    child.send('ack');
    await expectState('online');
    child.kill('SIGKILL');
    await expectState('offline');
    expect(await worker.status()).toMatchObject({
      running: false,
      enabled: true,
    });
    await worker.start();
    child.emit('message', {
      type: 'worker.gateway',
      event: 'ack',
      at: Date.now(),
    });
    await expectState('connecting');
    worker['child']!.send('ack');
    await expectState('online');
    worker['child']!.send('disconnect');
    await expectState('unknown');
    expect((await worker.status()).running).toBe(true);
    await worker.stop();
    await expectState('offline');
  });

  it.skipIf(process.platform === 'win32')(
    'escalates to SIGKILL on the whole detached process group when SIGTERM is ignored',
    async () => {
      await writeFile(
        entry,
        `
import { appendFileSync, writeFileSync } from 'node:fs';
const [, action, ...args] = process.argv.slice(2);
const option = name => args.find(a => a.startsWith('--' + name + '=')).split('=')[1];
const config = option('config');
if (action === 'connect') {
  let token = '';
  for await (const part of process.stdin) token += part;
  writeFileSync(config, JSON.stringify({ version: 1, nodeId: 'node', deviceToken: 'device-secret', serverUrl: option('server'), displayName: token, allowedRoots: args.filter(a => a.startsWith('--root=')).map(a => a.slice(7)), allowShell: !args.includes('--no-shell') }), { mode: 0o600 });
  writeFileSync(config + '.env.json', JSON.stringify({ PATH: process.env.PATH }));
} else if (action === 'start') {
  process.on('SIGTERM', () => {});
  const { spawn } = await import('node:child_process');
  const grand = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  appendFileSync('grand', String(grand.pid) + '\\n');
  process.on('message', () => process.send({ type: 'worker.files', leases: [] }));
  setInterval(() => {}, 1000);
}
`,
      );
      const timeouts: Array<() => void> = [];
      const realSetTimeout = globalThis.setTimeout;
      const timeoutSpy = vi
        .spyOn(globalThis, 'setTimeout')
        .mockImplementation(((
          handler: TimerHandler,
          delay?: number,
          ...rest: unknown[]
        ) => {
          if (delay === 5_000 && typeof handler === 'function') {
            timeouts.push(() =>
              (handler as (...a: unknown[]) => void)(...rest),
            );
            return 0 as unknown as ReturnType<typeof setTimeout>;
          }
          return realSetTimeout(handler, delay, ...rest);
        }) as typeof setTimeout);
      try {
        await worker.pair(input);
        await worker.start();
        const child = worker['child']!;
        await vi.waitFor(
          () => expect(readFileSync(file('grand'), 'utf8')).toMatch(/^\d+\n$/),
          { timeout: 5_000 },
        );
        const grandPid = Number(readFileSync(file('grand'), 'utf8').trim());
        expect(process.kill(-child.pid!, 0)).toBe(true);
        const closing = worker.close();
        await vi.waitFor(() => expect(timeouts).toHaveLength(1), {
          timeout: 5_000,
        });
        timeouts.pop()!();
        await closing;
        await vi.waitFor(
          () => {
            expect(() => process.kill(child.pid!, 0)).toThrow();
            expect(() => process.kill(grandPid, 0)).toThrow();
          },
          { timeout: 5_000 },
        );
      } finally {
        timeoutSpy.mockRestore();
      }
    },
  );

  it('cleans failed enrollment and masks malformed credentials', async () => {
    await expect(
      worker.pair({ ...input, serverUrl: input.serverUrl + '/fail' }),
    ).rejects.toThrow(/^Personal worker pairing failed\.$/);
    expect(await worker.status()).toEqual(empty);
    await worker.pair(input);
    await writeFile(file('config.json'), 'device-secret');
    await expect(worker.resume()).resolves.toBeUndefined();
    await expect(worker.status()).rejects.toThrow(
      /^Invalid personal worker configuration\.$/,
    );
    expect(await worker.disconnect()).toEqual(empty);
  });

  it('rejects future-dated IPC acknowledgments without suppressing later offline state', async () => {
    await worker.pair(input);
    await worker.start();
    const child = worker['child']!;
    const received = once(child, 'message');
    child.send({ event: 'ack', at: Date.now() + 60_000 });
    await received;
    expect((await worker.status()).gatewayState).not.toBe('online');
    child.send('offline');
    await vi.waitFor(async () => {
      expect(await worker.status()).toMatchObject({
        running: true,
        gatewayState: 'offline',
      });
    });
  });

  it('resolves PATH and SystemRoot case-insensitively from a plain env object', async () => {
    await worker.close();
    worker = new ManagedLocalPersonalWorker(directory, entry, {
      Path: 'mixed-path',
      systemroot: 'mixed-root',
    });
    await worker.pair(input);
    expect(
      JSON.parse(readFileSync(`${file('config.json')}.env.json`, 'utf8')),
    ).toEqual({ PATH: 'mixed-path', SystemRoot: 'mixed-root' });
  });

  it('replaces a damaged private configuration by pairing again', async () => {
    await worker.pair(input);
    await writeFile(file('config.json'), 'broken', { mode: 0o600 });
    await expect(worker.status()).rejects.toThrow(
      /^Invalid personal worker configuration\.$/,
    );
    expect((await worker.pair(input)).paired).toBe(true);
  });

  it('cancels in-flight enrollment and prevents a queued start on close', async () => {
    const pairing = worker.pair({
      ...input,
      serverUrl: input.serverUrl + '/hang',
    });
    const pending = Promise.allSettled([pairing, worker.start()]);
    await vi.waitFor(() => expect(existsSync(file('pending'))).toBe(true));
    expect(await worker.status()).toEqual(empty);
    await worker.close();
    await expect(worker.disconnect()).rejects.toThrow(/closed/);
    expect((await pending).map((r) => r.status)).toEqual([
      'rejected',
      'rejected',
    ]);
    expect(await worker.status()).toEqual(empty);
  });

  it('kills an in-flight pairing child when its gateway dies', async () => {
    const pairing = worker.pair({
      ...input,
      serverUrl: input.serverUrl + '/hang',
    });
    await vi.waitFor(() => expect(existsSync(file('pending'))).toBe(true));
    const startedAt = Date.now();
    await worker.stopIfPairedTo(input.serverUrl);
    await expect(pairing).rejects.toThrow(/^Personal worker pairing failed\.$/);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it('keeps a disabled bundled gateway pairing idle without blocking other gateways', async () => {
    const origin = 'http://127.0.0.1:54321';
    await worker.pair({ ...input, serverUrl: origin + '/' });
    await writeFile(file('enabled'), '');
    await worker.resume(['http://127.0.0.1:54999', origin], null);
    expect(await worker.status()).toMatchObject({
      enabled: true,
      running: false,
      serverUrl: origin + '/',
    });
    await worker.resume(['http://[::1]:54321'], null);
    expect((await worker.status()).running).toBe(true);
  });

  it('resumes loopback host aliases on the active port and unrecorded loopback gateways when disabled', async () => {
    await worker.pair({ ...input, serverUrl: 'http://localhost:8780' });
    await writeFile(file('enabled'), '');
    await worker.resume([], 'http://127.0.0.1:8780');
    expect((await worker.status()).running).toBe(true);
    await worker.disconnect();

    await worker.pair({ ...input, serverUrl: 'http://[::1]:8780' });
    await writeFile(file('enabled'), '');
    await worker.resume([], 'http://127.0.0.1:8780');
    expect((await worker.status()).running).toBe(true);
    await worker.disconnect();

    await worker.pair({ ...input, serverUrl: 'http://127.0.0.1:9000' });
    await writeFile(file('enabled'), '');
    await worker.resume([], null);
    expect((await worker.status()).running).toBe(true);
    await worker.disconnect();

    await worker.pair({ ...input, serverUrl: 'http://127.0.0.1:54321' });
    await writeFile(file('enabled'), '');
    const raw = JSON.parse(readFileSync(file('config.json'), 'utf8')) as {
      serverUrl: string;
    };
    await writeFile(
      file('config.json'),
      JSON.stringify({ ...raw, serverUrl: 'http://127.0.0.1:54321//sub' }),
      { mode: 0o600 },
    );
    await worker.resume(['http://127.0.0.1:54321'], null);
    expect((await worker.status()).running).toBe(false);

    await writeFile(
      file('config.json'),
      JSON.stringify({
        ...raw,
        serverUrl: 'http://[::ffff:127.0.0.1]:54321',
      }),
      { mode: 0o600 },
    );
    await worker.resume(['http://127.0.0.1:54321'], 'http://127.0.0.1:54322');
    expect((await worker.status()).running).toBe(false);
    await worker.resume(['http://127.0.0.1:54321'], null);
    expect((await worker.status()).running).toBe(false);
    await writeFile(
      file('config.json'),
      JSON.stringify({ ...raw, serverUrl: 'http://localhost:54321' }),
      { mode: 0o600 },
    );
    await worker.resume(['http://127.0.0.1:54321'], null);
    expect((await worker.status()).running).toBe(false);
  });

  it('refuses manual start() and pair() for a dead bundled gateway without blocking distinct loopback hosts', async () => {
    let alive = false;
    const guarded = new ManagedLocalPersonalWorker(
      directory,
      entry,
      {},
      undefined,
      undefined,
      { origins: ['http://127.0.0.1:8780'], isAlive: () => alive },
    );
    try {
      await expect(
        guarded.pair({ ...input, serverUrl: 'http://localhost:8780' }),
      ).rejects.toThrow(/Bundled Worker Gateway is not running/);
      alive = true;
      await guarded.pair({ ...input, serverUrl: 'http://localhost:8780' });
      alive = false;
      await expect(guarded.start()).rejects.toThrow(
        /Bundled Worker Gateway is not running/,
      );
      alive = true;
      expect((await guarded.start()).running).toBe(true);
      await guarded.disconnect();

      // An independent gateway on [::1]:8780 must not be killed or blocked when
      // 127.0.0.1:8780 exits.
      await guarded.pair({ ...input, serverUrl: 'http://[::1]:8780' });
      expect((await guarded.start()).running).toBe(true);
      alive = false;
      await guarded.stopIfPairedTo('http://127.0.0.1:8780');
      expect((await guarded.status()).running).toBe(true);
      await guarded.disconnect();

      // Dual-stack localhost inactiveOrigin must still pause [::1]:8780 when
      // activeOrigin is single-stack 127.0.0.1:8780, and external localhost
      // activeOrigin must not exempt inactive 127.0.0.1:8780.
      await guarded.pair({ ...input, serverUrl: 'http://[::1]:8780' });
      await writeFile(file('enabled'), '');
      await guarded.resume(['http://localhost:8780'], 'http://127.0.0.1:8780');
      expect((await guarded.status()).running).toBe(false);
      await guarded.disconnect();

      const externalGuarded = new ManagedLocalPersonalWorker(
        directory,
        entry,
        {},
        undefined,
        undefined,
        {
          isAlive: () => false,
          getActiveOrigin: () => 'http://localhost:8780',
          getInactiveOrigins: () => ['http://127.0.0.1:8780'],
        },
      );
      try {
        await expect(
          externalGuarded.pair({
            ...input,
            serverUrl: 'http://127.0.0.1:8780',
          }),
        ).rejects.toThrow(/Bundled Worker Gateway is not running/);
        await externalGuarded.pair({
          ...input,
          serverUrl: 'http://localhost:8780',
        });
        expect((await externalGuarded.start()).running).toBe(true);
      } finally {
        await externalGuarded.close();
      }
    } finally {
      await guarded.close();
    }
  });

  it('stops a running worker only when paired to the dead bundled gateway port', async () => {
    await worker.pair({ ...input, serverUrl: 'http://localhost:8780' });
    await writeFile(file('enabled'), '');
    await worker.resume([], 'http://127.0.0.1:8780');
    expect((await worker.status()).running).toBe(true);
    await worker.stopIfPairedTo('http://127.0.0.1:9999');
    expect((await worker.status()).running).toBe(true);
    await worker.stopIfPairedTo('http://127.0.0.1:8780');
    expect(await worker.status()).toMatchObject({
      enabled: true,
      running: false,
    });
  });

  it.each(['[::1]', '127.0.0.2', 'localhost'])(
    'preserves a different gateway on the same port at %s',
    async (host) => {
      const serverUrl = `http://${host}:54321`;
      await worker.pair({ ...input, serverUrl });
      expect(
        await worker.repointBundledGateway(
          'http://127.0.0.1:54321',
          'http://127.0.0.1:54999',
        ),
      ).toBe(false);
      expect((await worker.status()).serverUrl).toBe(serverUrl);
    },
  );

  it.each([
    ['https://gateway.example.test', 'http://127.0.0.1:54999'],
    ['http://gateway.example.test', 'http://127.0.0.1:54999'],
    ['http://127.0.0.1:54321', 'https://gateway.example.test'],
    ['http://127.0.0.1:54321', 'http://127.0.0.1:0'],
  ])('rejects an invalid bundled migration from %s to %s', async (from, to) => {
    await worker.pair({ ...input, serverUrl: from });
    const before = readFileSync(file('config.json'), 'utf8');
    expect(await worker.repointBundledGateway(from, to)).toBe(false);
    expect(readFileSync(file('config.json'), 'utf8')).toBe(before);
  });

  it('repoints a paired loopback bundled gateway URL on port reallocation without touching external gateways', async () => {
    await worker.pair({ ...input, serverUrl: 'http://127.0.0.1:54321' });
    expect(
      await worker.repointBundledGateway(
        'http://127.0.0.1:54321',
        'http://127.0.0.1:54999',
      ),
    ).toBe(true);
    expect((await worker.status()).serverUrl).toBe('http://127.0.0.1:54999');
    expect(
      await worker.repointBundledGateway(
        'http://127.0.0.1:54321',
        'http://127.0.0.1:55000',
      ),
    ).toBe(false);
    expect((await worker.status()).serverUrl).toBe('http://127.0.0.1:54999');
    await worker.disconnect();
    await worker.pair({ ...input, serverUrl: 'https://gateway.example.test' });
    expect(
      await worker.repointBundledGateway(
        'http://127.0.0.1:54999',
        'http://127.0.0.1:55001',
      ),
    ).toBe(false);
    expect((await worker.status()).serverUrl).toBe(
      'https://gateway.example.test',
    );
  });

  it('tracks cliVersion and runningVersion across IPC updates, package upgrades, and stop', async () => {
    await worker.close();
    let currentCliVersion = '0.35.0';
    worker = new ManagedLocalPersonalWorker(
      directory,
      entry,
      process.env,
      undefined,
      () => currentCliVersion,
    );
    expect(await worker.status()).toMatchObject({
      paired: false,
      running: false,
      cliVersion: '0.35.0',
    });
    expect((await worker.status()).runningVersion).toBeUndefined();

    await worker.pair(input);
    await worker.start();
    expect(await worker.status()).toMatchObject({
      paired: true,
      running: true,
      cliVersion: '0.35.0',
      runningVersion: '0.35.0',
    });

    worker['child']!.send({ event: 'ack', clientVersion: 'v0.35.0-ipc' });
    await vi.waitFor(async () => {
      expect(await worker.status()).toMatchObject({
        gatewayState: 'online',
        runningVersion: '0.35.0-ipc',
      });
    });

    // Reject control/BiDi chars and future timestamps without mutating runningVersion.
    const echoed = once(worker['child']!, 'message');
    worker['child']!.send({
      event: 'ack',
      clientVersion: '0.99.0\u202e\x1b[31m',
    });
    await echoed;
    worker['child']!.send({
      event: 'ack',
      at: Date.now() + 60_000,
      clientVersion: '0.99.9',
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect((await worker.status()).runningVersion).toBe('0.35.0-ipc');

    // A stale event must still report the version (per-child invariant) but must
    // not move the gateway state backwards. Use a NEW value so reverting the
    // "version before staleness check" ordering fails this assertion.
    const staleEcho = once(worker['child']!, 'message');
    worker['child']!.send({
      event: 'reconnecting',
      at: 1,
      clientVersion: '0.35.1-stale',
    });
    await staleEcho;
    await vi.waitFor(async () => {
      expect(await worker.status()).toMatchObject({
        gatewayState: 'online',
        runningVersion: '0.35.1-stale',
      });
    });

    currentCliVersion = '0.36.0';
    expect(await worker.status()).toMatchObject({
      running: true,
      cliVersion: '0.36.0',
      runningVersion: '0.35.1-stale',
    });

    await worker.stop();
    const stopped = await worker.status();
    expect(stopped.running).toBe(false);
    expect(stopped.cliVersion).toBe('0.36.0');
    expect(stopped.runningVersion).toBeUndefined();
  });

  it('reads qwen package version next to, above, or behind a symlinked cliEntry and rejects unrelated/invalid manifests', async () => {
    expect(readCliEntryPackageVersion('')).toBeUndefined();
    expect(readCliEntryPackageVersion('   ')).toBeUndefined();

    const pkgRoot = path.join(directory, 'pkg');
    const distDir = path.join(pkgRoot, 'dist');
    const binDir = path.join(directory, 'bin');
    await mkdir(distDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    const distEntry = path.join(distDir, 'cli.js');
    const symlinkEntry = path.join(binDir, 'qwen');
    await writeFile(distEntry, '');
    await symlink(distEntry, symlinkEntry);

    // Unrelated package name must be ignored.
    await writeFile(
      path.join(pkgRoot, 'package.json'),
      JSON.stringify({ name: 'other-app', version: '9.9.9' }),
    );
    expect(readCliEntryPackageVersion(distEntry)).toBeUndefined();

    // Near-miss names must not be accepted. `@qwen-code/cli` is the Harness
    // kernel shipped as 1.0.0-rc.0; accepting it would mark every 0.x Worker
    // as outdated.
    for (const nearMiss of [
      '@qwen-code/qwen',
      '@qwen-code/qwen-code-',
      '@qwen-code/cli',
    ]) {
      await writeFile(
        path.join(pkgRoot, 'package.json'),
        JSON.stringify({ name: nearMiss, version: '9.9.9' }),
      );
      expect(readCliEntryPackageVersion(distEntry)).toBeUndefined();
    }

    // Every allowlisted CLI package name must resolve.
    for (const allowedName of [
      '@qwen-code/qwen-code',
      '@qwen-code/qwen-code-next',
    ]) {
      await writeFile(
        path.join(pkgRoot, 'package.json'),
        JSON.stringify({ name: allowedName, version: '0.35.1' }),
      );
      expect(readCliEntryPackageVersion(distEntry)).toBe('0.35.1');
    }

    await writeFile(
      path.join(pkgRoot, 'package.json'),
      JSON.stringify({ name: '@qwen-code/qwen-code', version: 'v0.35.1' }),
    );
    expect(readCliEntryPackageVersion(distEntry)).toBe('0.35.1');
    expect(readCliEntryPackageVersion(symlinkEntry)).toBe('0.35.1');

    // Sibling package.json takes precedence over parent when valid.
    await writeFile(
      path.join(distDir, 'package.json'),
      JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.36.2' }),
    );
    expect(readCliEntryPackageVersion(distEntry)).toBe('0.36.2');

    // Invalid/unknown sibling falls back to parent.
    await writeFile(
      path.join(distDir, 'package.json'),
      JSON.stringify({ name: '@qwen-code/qwen-code', version: 'UNKNOWN' }),
    );
    expect(readCliEntryPackageVersion(distEntry)).toBe('0.35.1');

    await writeFile(
      path.join(pkgRoot, 'package.json'),
      JSON.stringify({ name: '@qwen-code/qwen-code', version: 'unknown' }),
    );
    expect(readCliEntryPackageVersion(distEntry)).toBeUndefined();
  });
});
