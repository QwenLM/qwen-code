/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const PRESENCE_PROBE_TIMEOUT_MS = 1_000;
const PRESENCE_STOP_TIMEOUT_MS = 5_000;
const PRESENCE_LEGACY_PROBE_DELAY_MS = 50;
const PRESENCE_LOCK_WAIT_MS = 2_000;
const PRESENCE_DIRECTORY_ROOT = '/tmp';
const MAX_UNIX_PRESENCE_PATH_BYTES = 103;

export interface RuntimePresenceOwner {
  readonly runtimeInstanceId: string;
  readonly runtimeIncarnation: string;
  readonly agentBootId: string;
  readonly allowShell: boolean;
  runtimeUrl?: string;
}

export interface RuntimePresenceStopOutcome {
  stopped: boolean;
  reason?: string;
}

export type RuntimePresenceProbeResult =
  | {
      state: 'alive';
      runtimeIncarnation?: string;
      runtimeUrl?: string;
      allowShell?: boolean;
    }
  | { state: 'absent' }
  | { state: 'unknown'; reason: string };

export type RuntimePresenceStopResult =
  | { outcome: 'stopped' }
  | { outcome: 'absent' }
  | { outcome: 'unverified'; reason: string }
  | { outcome: 'failed'; reason: string };

export function runtimePresenceEndpoint(runtimeInstanceId: string): string {
  const digest = createHash('sha256')
    .update(runtimeInstanceId)
    .digest('hex')
    .slice(0, 24);
  const name = `qwen-pw-${digest}`;
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\${name}`;
  }
  const uid =
    typeof process.getuid === 'function' ? String(process.getuid()) : null;
  if (uid === null) {
    throw new Error(
      'Unable to determine the current user for personal worker runtime presence.',
    );
  }
  const endpoint = path.join(
    PRESENCE_DIRECTORY_ROOT,
    `qwen-pw-${uid}`,
    `${name}.sock`,
  );
  if (Buffer.byteLength(endpoint, 'utf8') > MAX_UNIX_PRESENCE_PATH_BYTES) {
    throw new Error('Personal worker runtime socket path is too long.');
  }
  return endpoint;
}

async function presenceDirectoryState(
  directory: string,
): Promise<'ok' | 'missing' | 'invalid'> {
  try {
    const stat = await fs.lstat(directory);
    if (
      !stat.isDirectory() ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
      (stat.mode & 0o077) !== 0
    ) {
      return 'invalid';
    }
    return 'ok';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return 'invalid';
    }
    try {
      if (!(await fs.stat(PRESENCE_DIRECTORY_ROOT)).isDirectory()) {
        return 'invalid';
      }
    } catch {
      return 'invalid';
    }
    return 'missing';
  }
}

async function ensurePresenceDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') {
    return;
  }
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(directory);
  if (
    !stat.isDirectory() ||
    (typeof process.getuid === 'function' && stat.uid !== process.getuid())
  ) {
    throw new Error(
      'Personal worker runtime directory is not owned by the current user.',
    );
  }
  await fs.chmod(directory, 0o700);
}

export async function probeRuntimePresence(
  runtimeInstanceId: string,
): Promise<RuntimePresenceProbeResult> {
  let endpoint: string;
  try {
    endpoint = runtimePresenceEndpoint(runtimeInstanceId);
  } catch {
    return { state: 'unknown', reason: 'presence_endpoint_unavailable' };
  }
  if (process.platform !== 'win32') {
    const directoryState = await presenceDirectoryState(path.dirname(endpoint));
    if (directoryState === 'missing') {
      return { state: 'absent' };
    }
    if (directoryState !== 'ok') {
      return { state: 'unknown', reason: 'presence_directory_unverified' };
    }
  }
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
      try {
        socket.write(JSON.stringify({ command: 'probe' }) + '\n');
      } catch {
        finish({ state: 'unknown', reason: 'presence_probe_write_failed' });
      }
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
          runtimeUrl?: unknown;
          allowShell?: unknown;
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
        const runtimeUrl =
          typeof parsed.runtimeUrl === 'string' && parsed.runtimeUrl.length > 0
            ? parsed.runtimeUrl
            : undefined;
        const allowShell =
          typeof parsed.allowShell === 'boolean'
            ? parsed.allowShell
            : undefined;
        finish({
          state: 'alive',
          runtimeIncarnation: incarnation,
          runtimeUrl,
          allowShell,
        });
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

export async function stopRuntimePresence(
  runtimeInstanceId: string,
): Promise<RuntimePresenceStopResult> {
  let endpoint: string;
  try {
    endpoint = runtimePresenceEndpoint(runtimeInstanceId);
  } catch {
    return { outcome: 'unverified', reason: 'presence_endpoint_unavailable' };
  }
  if (process.platform !== 'win32') {
    const directoryState = await presenceDirectoryState(path.dirname(endpoint));
    if (directoryState === 'missing') {
      return { outcome: 'absent' };
    }
    if (directoryState !== 'ok') {
      return { outcome: 'unverified', reason: 'presence_directory_unverified' };
    }
  }
  return await new Promise<RuntimePresenceStopResult>((resolve) => {
    const socket = net.connect(endpoint);
    let settled = false;
    let connected = false;
    let data = '';
    const finish = (result: RuntimePresenceStopResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setEncoding('utf8');
    socket.setTimeout(PRESENCE_STOP_TIMEOUT_MS, () => {
      finish({ outcome: 'unverified', reason: 'presence_stop_timeout' });
    });
    socket.once('connect', () => {
      connected = true;
      try {
        socket.write(
          JSON.stringify({ command: 'stop', runtimeInstanceId }) + '\n',
        );
      } catch {
        finish({ outcome: 'unverified', reason: 'presence_stop_write_failed' });
      }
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
          type?: unknown;
          runtimeInstanceId?: unknown;
          stopped?: unknown;
          reason?: unknown;
        };
        if (
          parsed.type === 'stop_receipt' &&
          parsed.runtimeInstanceId === runtimeInstanceId &&
          typeof parsed.stopped === 'boolean'
        ) {
          if (parsed.stopped) {
            finish({ outcome: 'stopped' });
          } else {
            finish({
              outcome: 'failed',
              reason:
                typeof parsed.reason === 'string' && parsed.reason.length > 0
                  ? parsed.reason
                  : 'runtime_stop_failed',
            });
          }
          return;
        }
        if (
          parsed.runtimeInstanceId === runtimeInstanceId &&
          typeof parsed.stopped !== 'boolean'
        ) {
          finish({ outcome: 'failed', reason: 'presence_stop_unsupported' });
          return;
        }
        finish({
          outcome: 'unverified',
          reason: 'presence_stop_reply_invalid',
        });
      } catch {
        finish({
          outcome: 'unverified',
          reason: 'presence_stop_reply_unreadable',
        });
      }
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (connected) {
        finish({ outcome: 'unverified', reason: 'presence_stop_failed' });
        return;
      }
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
        finish({ outcome: 'absent' });
        return;
      }
      finish({
        outcome: 'unverified',
        reason: `presence_stop_error:${error.code ?? 'unknown'}`,
      });
    });
    socket.once('close', () => {
      if (!settled) {
        finish({
          outcome: 'unverified',
          reason: connected
            ? 'presence_stop_closed_early'
            : 'presence_stop_failed',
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
  #stopHandler?: () => Promise<RuntimePresenceStopOutcome>;
  #stopInFlight?: Promise<RuntimePresenceStopOutcome>;
  readonly #server: net.Server;
  readonly #owner: RuntimePresenceOwner;

  private constructor(server: net.Server, owner: RuntimePresenceOwner) {
    this.#server = server;
    this.#owner = owner;
  }

  static async acquire(
    owner: RuntimePresenceOwner,
  ): Promise<RuntimePresenceLease> {
    const endpoint = runtimePresenceEndpoint(owner.runtimeInstanceId);
    const unixSocket = process.platform !== 'win32';
    if (unixSocket) {
      await ensurePresenceDirectory(path.dirname(endpoint));
    }
    const releaseLock = await acquirePresenceLock(
      owner.runtimeInstanceId,
      endpoint,
    );
    let startedServer: net.Server | undefined;
    let lease: RuntimePresenceLease | undefined;
    try {
      const existing = await probeRuntimePresence(owner.runtimeInstanceId);
      if (existing.state === 'alive') {
        throw new Error('Runtime is already active on this device.');
      }
      if (existing.state === 'unknown') {
        throw new Error('Unable to verify runtime ownership on this device.');
      }
      if (unixSocket) {
        await fs.rm(endpoint, { force: true });
      }
      const server = net.createServer((socket) => {
        if (lease) {
          lease.#handleConnection(socket);
          return;
        }
        socket.on('error', () => {});
        socket.end(JSON.stringify(owner) + '\n');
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
      lease = new RuntimePresenceLease(server, owner);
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

  #handleConnection(socket: net.Socket): void {
    socket.on('error', () => {});
    let buffer = '';
    let responded = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clearTimer = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const send = (payload: unknown): void => {
      clearTimer();
      if (responded) {
        return;
      }
      responded = true;
      if (socket.destroyed) {
        return;
      }
      try {
        socket.end(JSON.stringify(payload) + '\n');
      } catch {
        socket.destroy();
      }
    };
    // Legacy probe clients connect without sending a command.
    timer = setTimeout(() => send(this.#owner), PRESENCE_LEGACY_PROBE_DELAY_MS);
    socket.once('close', clearTimer);
    socket.on('data', (chunk: Buffer | string) => {
      if (responded) {
        return;
      }
      buffer += chunk.toString();
      if (buffer.length > 4096) {
        clearTimer();
        socket.destroy();
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) {
        return;
      }
      clearTimer();
      const line = buffer.slice(0, newline).trim();
      let command: { command?: unknown; runtimeInstanceId?: unknown } = {};
      try {
        const parsed: unknown = JSON.parse(line);
        if (typeof parsed === 'object' && parsed !== null) {
          command = parsed as {
            command?: unknown;
            runtimeInstanceId?: unknown;
          };
        }
      } catch {
        send(this.#owner);
        return;
      }
      if (command.command === 'stop') {
        if (command.runtimeInstanceId !== this.#owner.runtimeInstanceId) {
          send({
            type: 'stop_receipt',
            runtimeInstanceId: this.#owner.runtimeInstanceId,
            stopped: false,
            reason: 'runtime_identity_mismatch',
          });
          return;
        }
        void this.#handleStopRequest(send);
        return;
      }
      send(this.#owner);
    });
  }

  async #handleStopRequest(send: (payload: unknown) => void): Promise<void> {
    let outcome: RuntimePresenceStopOutcome;
    const handler = this.#stopHandler;
    if (!handler) {
      outcome = { stopped: false, reason: 'runtime_not_ready' };
    } else {
      this.#stopInFlight ??= Promise.resolve()
        .then(() => handler())
        .catch(() => ({ stopped: false, reason: 'runtime_stop_failed' }));
      outcome = await this.#stopInFlight;
      if (!outcome.stopped) {
        this.#stopInFlight = undefined;
      }
    }
    if (outcome.stopped) {
      void this.close();
    }
    send({
      type: 'stop_receipt',
      runtimeInstanceId: this.#owner.runtimeInstanceId,
      stopped: outcome.stopped,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
    });
  }

  setStopHandler(handler: () => Promise<RuntimePresenceStopOutcome>): void {
    this.#stopHandler = handler;
  }

  publishRuntimeUrl(runtimeUrl: string): void {
    this.#owner.runtimeUrl = runtimeUrl;
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    await new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
    });
  }
}
