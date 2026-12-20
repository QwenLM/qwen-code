/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const PRESENCE_PROBE_TIMEOUT_MS = 1_000;
const PRESENCE_LOCK_WAIT_MS = 2_000;

export type RuntimePresenceProbeResult =
  | { state: 'alive'; runtimeIncarnation?: string }
  | { state: 'absent' }
  | { state: 'unknown'; reason: string };

function presenceEndpoint(runtimeInstanceId: string): string {
  const digest = createHash('sha256')
    .update(runtimeInstanceId)
    .digest('hex')
    .slice(0, 32);
  const name = `qwen-pw-${digest}`;
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\${name}`;
  }
  const uid =
    typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  return path.join(os.tmpdir(), `qwen-personal-worker-${uid}`, `${name}.sock`);
}

async function ensurePresenceDirectory(endpoint: string): Promise<void> {
  if (process.platform === 'win32') {
    return;
  }
  const directory = path.dirname(endpoint);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory()) {
    throw new Error('Personal worker runtime directory is not a directory.');
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error('Personal worker runtime directory has a different owner.');
  }
  await fs.chmod(directory, 0o700);
}

export async function probeRuntimePresence(
  runtimeInstanceId: string,
): Promise<RuntimePresenceProbeResult> {
  const endpoint = presenceEndpoint(runtimeInstanceId);
  return await new Promise<RuntimePresenceProbeResult>((resolve) => {
    const socket = net.connect(endpoint);
    let settled = false;
    let connected = false;
    let data = '';
    const finish = (result: RuntimePresenceProbeResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setEncoding('utf8');
    socket.setTimeout(PRESENCE_PROBE_TIMEOUT_MS, () => {
      finish({ state: 'unknown', reason: 'presence_probe_timeout' });
    });
    socket.once('connect', () => {
      connected = true;
    });
    socket.on('data', (chunk: string) => {
      data += chunk;
    });
    socket.once('end', () => {
      if (settled) {
        return;
      }
      try {
        const parsed = JSON.parse(data) as {
          runtimeInstanceId?: unknown;
          runtimeIncarnation?: unknown;
        };
        if (
          parsed.runtimeInstanceId !== runtimeInstanceId ||
          typeof parsed.runtimeInstanceId !== 'string'
        ) {
          finish({ state: 'unknown', reason: 'presence_identity_mismatch' });
          return;
        }
        const incarnation =
          typeof parsed.runtimeIncarnation === 'string' &&
          parsed.runtimeIncarnation.length > 0
            ? parsed.runtimeIncarnation
            : undefined;
        finish({ state: 'alive', runtimeIncarnation: incarnation });
      } catch {
        finish({ state: 'unknown', reason: 'presence_reply_unreadable' });
      }
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (connected) {
        finish({ state: 'unknown', reason: 'presence_probe_failed' });
        return;
      }
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
        finish({ state: 'absent' });
        return;
      }
      finish({
        state: 'unknown',
        reason: `presence_probe_error:${error.code ?? 'unknown'}`,
      });
    });
    socket.once('close', () => {
      if (!settled) {
        finish({
          state: 'unknown',
          reason: connected
            ? 'presence_reply_closed_early'
            : 'presence_probe_failed',
        });
      }
    });
  });
}

async function acquirePresenceLock(
  runtimeInstanceId: string,
  endpoint: string,
): Promise<() => Promise<void>> {
  if (process.platform === 'win32') {
    return async () => {};
  }
  const lockDirectory = `${endpoint}.lock`;
  const ownerFile = path.join(lockDirectory, 'owner');
  const deadline = Date.now() + PRESENCE_LOCK_WAIT_MS;
  for (;;) {
    try {
      const owner = randomUUID();
      await fs.mkdir(lockDirectory, { mode: 0o700 });
      try {
        await fs.writeFile(ownerFile, owner, { mode: 0o600 });
      } catch (error) {
        await fs.rm(lockDirectory, { recursive: true, force: true });
        throw error;
      }
      return async () => {
        try {
          if ((await fs.readFile(ownerFile, 'utf8')) !== owner) {
            return;
          }
          await fs.rm(lockDirectory, { recursive: true, force: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error;
          }
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
    }
    const existing = await probeRuntimePresence(runtimeInstanceId);
    if (existing.state === 'alive') {
      throw new Error('Runtime is already active on this device.');
    }
    if (existing.state === 'unknown') {
      throw new Error('Unable to verify runtime ownership on this device.');
    }
    if (Date.now() >= deadline) {
      const staleLock = `${lockDirectory}.stale-${randomUUID()}`;
      try {
        await fs.rename(lockDirectory, staleLock);
        await fs.rm(staleLock, { recursive: true, force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          continue;
        }
        throw error;
      }
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export class RuntimePresenceLease {
  #closed = false;

  private constructor(
    private readonly endpoint: string,
    private readonly server: net.Server,
    private readonly unixSocket: boolean,
  ) {}

  static async acquire(
    runtimeInstanceId: string,
    runtimeIncarnation: string,
    agentBootId: string,
  ): Promise<RuntimePresenceLease> {
    const endpoint = presenceEndpoint(runtimeInstanceId);
    const unixSocket = process.platform !== 'win32';
    if (unixSocket) {
      await ensurePresenceDirectory(endpoint);
    }
    const releaseLock = await acquirePresenceLock(runtimeInstanceId, endpoint);
    let startedServer: net.Server | undefined;
    try {
      const existing = await probeRuntimePresence(runtimeInstanceId);
      if (existing.state === 'alive') {
        throw new Error('Runtime is already active on this device.');
      }
      if (existing.state === 'unknown') {
        throw new Error('Unable to verify runtime ownership on this device.');
      }
      if (unixSocket) {
        await fs.rm(endpoint, { force: true });
      }
      const identity =
        JSON.stringify({
          runtimeInstanceId,
          runtimeIncarnation,
          agentBootId,
        }) + '\n';
      const server = net.createServer((socket) => {
        socket.on('error', () => {});
        socket.end(identity);
      });
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
          reject(error);
        };
        server.once('error', onError);
        server.listen(endpoint, () => {
          server.removeListener('error', onError);
          startedServer = server;
          resolve();
        });
      });
      if (unixSocket) {
        await fs.chmod(endpoint, 0o600);
      }
      const lease = new RuntimePresenceLease(endpoint, server, unixSocket);
      startedServer = undefined;
      return lease;
    } catch (error) {
      if (startedServer?.listening) {
        const server = startedServer;
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      }
      throw error;
    } finally {
      await releaseLock();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
    if (this.unixSocket) {
      await fs.rm(this.endpoint, { force: true });
    }
  }
}
