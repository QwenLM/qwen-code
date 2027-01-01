/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  promises as fs,
  statSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const PRESENCE_PROBE_TIMEOUT_MS = 1_000;
const PRESENCE_STOP_TIMEOUT_MS = 5_000;
const PRESENCE_LEGACY_PROBE_DELAY_MS = 50;
const PRESENCE_LOCK_WAIT_MS = 2_000;
const FALLBACK_PRESENCE_DIRECTORY_ROOT = '/tmp';
const MAX_UNIX_PRESENCE_PATH_BYTES = 103;

export interface RuntimePresenceOwner {
  readonly runtimeInstanceId: string;
  readonly runtimeIncarnation: string;
  readonly agentBootId: string;
  readonly allowShell: boolean;
  readonly canonicalRoot?: string;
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
      canonicalRoot?: string;
    }
  | { state: 'absent' }
  | { state: 'unknown'; reason: string };

export type RuntimePresenceStopResult =
  | { outcome: 'stopped' }
  | { outcome: 'absent' }
  | { outcome: 'unverified'; reason: string }
  | { outcome: 'failed'; reason: string };

export type RuntimePresenceRetireResult =
  | { outcome: 'scheduled' }
  | { outcome: 'absent' }
  | { outcome: 'unsupported' }
  | { outcome: 'unverified'; reason: string }
  | { outcome: 'failed'; reason: string };

interface WindowsPresenceDescriptor {
  readonly port: number;
  readonly secret: string;
  readonly runtimeInstanceId: string;
}

function presenceDigest(runtimeInstanceId: string): string {
  return createHash('sha256')
    .update(runtimeInstanceId)
    .digest('hex')
    .slice(0, 24);
}

function windowsPresenceRoot(): string {
  const localAppData = process.env['LOCALAPPDATA'];
  const base =
    typeof localAppData === 'string' && localAppData.length > 0
      ? localAppData
      : path.join(os.homedir(), 'AppData', 'Local');
  return path.join(base, 'qwen-personal-worker', 'presence');
}

export function isSafePresenceBaseDirectory(
  dirPath: string,
  uid: number,
): boolean {
  if (!dirPath || !path.isAbsolute(dirPath)) {
    return false;
  }
  try {
    const stat = statSync(dirPath);
    if (!stat.isDirectory()) {
      return false;
    }
    if (stat.uid !== uid && stat.uid !== 0) {
      return false;
    }
    const sticky = (stat.mode & 0o1000) !== 0;
    const groupOrOtherWritable = (stat.mode & 0o022) !== 0;
    if (groupOrOtherWritable && !sticky) {
      return false;
    }
    accessSync(dirPath, fsConstants.W_OK | fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function presenceCandidateLeafDirs(uidNum: number): string[] {
  const uid = String(uidNum);
  const dirs: string[] = [];
  const seen = new Set<string>();
  const add = (base: string | undefined, leaf: string): void => {
    if (!base || !isSafePresenceBaseDirectory(base, uidNum)) {
      return;
    }
    const dir = path.join(base, leaf);
    if (!seen.has(dir)) {
      seen.add(dir);
      dirs.push(dir);
    }
  };
  if (process.platform === 'linux') {
    add(path.join('/run/user', uid), 'qwen-pw');
  }
  add(process.env['XDG_RUNTIME_DIR']?.trim(), 'qwen-pw');
  const tmpDir = os.tmpdir();
  if (tmpDir && tmpDir !== FALLBACK_PRESENCE_DIRECTORY_ROOT) {
    add(tmpDir, `qwen-pw-${uid}`);
  }
  add(FALLBACK_PRESENCE_DIRECTORY_ROOT, `qwen-pw-${uid}`);
  return dirs;
}

function presenceCandidateEndpoints(runtimeInstanceId: string): string[] {
  const name = `qwen-pw-${presenceDigest(runtimeInstanceId)}`;
  if (process.platform === 'win32') {
    return [path.join(windowsPresenceRoot(), `${name}.json`)];
  }
  const uidNum = typeof process.getuid === 'function' ? process.getuid() : null;
  if (uidNum === null) {
    throw new Error(
      'Unable to determine the current user for personal worker runtime presence.',
    );
  }
  const endpoints: string[] = [];
  for (const dir of presenceCandidateLeafDirs(uidNum)) {
    const candidate = path.join(dir, `${name}.sock`);
    if (Buffer.byteLength(candidate, 'utf8') <= MAX_UNIX_PRESENCE_PATH_BYTES) {
      endpoints.push(candidate);
    }
  }
  return endpoints;
}

export function runtimePresenceEndpoint(runtimeInstanceId: string): string {
  const endpoints = presenceCandidateEndpoints(runtimeInstanceId);
  if (endpoints.length === 0) {
    throw new Error(
      'Personal worker runtime socket path is too long or no safe presence directory is available.',
    );
  }
  return endpoints[0]!;
}

async function presenceDirectoryState(
  directory: string,
): Promise<'ok' | 'missing' | 'invalid'> {
  if (process.platform === 'win32') {
    try {
      const stat = await fs.lstat(directory);
      return stat.isDirectory() ? 'ok' : 'invalid';
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? 'missing'
        : 'invalid';
    }
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (uid === null) {
    return 'invalid';
  }
  if (!isSafePresenceBaseDirectory(path.dirname(directory), uid)) {
    return 'invalid';
  }
  try {
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
      return 'invalid';
    }
    return 'ok';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? 'missing'
      : 'invalid';
  }
}

async function ensurePresenceDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') {
    await fs.mkdir(directory, { recursive: true });
    return;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const parent = path.dirname(directory);
  if (uid === null || !isSafePresenceBaseDirectory(parent, uid)) {
    throw new Error(
      `Personal worker runtime parent directory "${parent}" is not safe; it must be owned by the current user or root and not group/world-writable unless sticky.`,
    );
  }
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  if (!isSafePresenceBaseDirectory(parent, uid)) {
    throw new Error(
      `Personal worker runtime parent directory "${parent}" changed during setup and is no longer safe.`,
    );
  }
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.uid !== uid) {
    throw new Error(
      `Personal worker runtime directory "${directory}" is not a directory owned by the current user (uid=${uid}); set XDG_RUNTIME_DIR or remove the foreign directory.`,
    );
  }
  await fs.chmod(directory, 0o700);
}

async function readWindowsDescriptor(
  descriptorPath: string,
  runtimeInstanceId: string,
): Promise<
  | { state: 'ok'; descriptor: WindowsPresenceDescriptor }
  | { state: 'absent' }
  | { state: 'unknown'; reason: string }
> {
  try {
    const raw = await fs.readFile(descriptorPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<WindowsPresenceDescriptor>;
    if (
      typeof parsed.port !== 'number' ||
      !Number.isInteger(parsed.port) ||
      parsed.port <= 0 ||
      parsed.port > 65535 ||
      typeof parsed.secret !== 'string' ||
      parsed.secret.length < 32 ||
      parsed.runtimeInstanceId !== runtimeInstanceId
    ) {
      return { state: 'unknown', reason: 'presence_descriptor_invalid' };
    }
    return {
      state: 'ok',
      descriptor: {
        port: parsed.port,
        secret: parsed.secret,
        runtimeInstanceId: parsed.runtimeInstanceId,
      },
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { state: 'absent' };
    }
    return { state: 'unknown', reason: 'presence_descriptor_unreadable' };
  }
}

function connectPresence(
  endpoint: string,
  windowsDescriptor?: WindowsPresenceDescriptor,
): net.Socket {
  if (windowsDescriptor) {
    return net.connect({ host: '127.0.0.1', port: windowsDescriptor.port });
  }
  return net.connect(endpoint);
}

async function probeRuntimePresenceAtEndpoint(
  runtimeInstanceId: string,
  endpoint: string,
): Promise<RuntimePresenceProbeResult> {
  const directoryState = await presenceDirectoryState(path.dirname(endpoint));
  if (directoryState === 'missing') {
    return { state: 'absent' };
  }
  if (directoryState !== 'ok') {
    return { state: 'unknown', reason: 'presence_directory_unverified' };
  }
  let windowsDescriptor: WindowsPresenceDescriptor | undefined;
  if (process.platform === 'win32') {
    const loaded = await readWindowsDescriptor(endpoint, runtimeInstanceId);
    if (loaded.state === 'absent') {
      return { state: 'absent' };
    }
    if (loaded.state === 'unknown') {
      return loaded;
    }
    windowsDescriptor = loaded.descriptor;
  }
  return await new Promise<RuntimePresenceProbeResult>((resolve) => {
    const socket = connectPresence(endpoint, windowsDescriptor);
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
        const commandPayload = windowsDescriptor
          ? { command: 'probe', secret: windowsDescriptor.secret }
          : { command: 'probe' };
        socket.write(JSON.stringify(commandPayload) + '\n');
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
          canonicalRoot?: unknown;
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
        const canonicalRoot =
          typeof parsed.canonicalRoot === 'string' &&
          parsed.canonicalRoot.length > 0
            ? parsed.canonicalRoot
            : undefined;
        finish({
          state: 'alive',
          runtimeIncarnation: incarnation,
          runtimeUrl,
          allowShell,
          canonicalRoot,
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

async function stopRuntimePresenceAtEndpoint(
  runtimeInstanceId: string,
  endpoint: string,
): Promise<RuntimePresenceStopResult> {
  const directoryState = await presenceDirectoryState(path.dirname(endpoint));
  if (directoryState === 'missing') {
    return { outcome: 'absent' };
  }
  if (directoryState !== 'ok') {
    return { outcome: 'unverified', reason: 'presence_directory_unverified' };
  }
  let windowsDescriptor: WindowsPresenceDescriptor | undefined;
  if (process.platform === 'win32') {
    const loaded = await readWindowsDescriptor(endpoint, runtimeInstanceId);
    if (loaded.state === 'absent') {
      return { outcome: 'absent' };
    }
    if (loaded.state === 'unknown') {
      return { outcome: 'unverified', reason: loaded.reason };
    }
    windowsDescriptor = loaded.descriptor;
  }
  return await new Promise<RuntimePresenceStopResult>((resolve) => {
    const socket = connectPresence(endpoint, windowsDescriptor);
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
        const stopPayload = windowsDescriptor
          ? {
              command: 'stop',
              runtimeInstanceId,
              secret: windowsDescriptor.secret,
            }
          : { command: 'stop', runtimeInstanceId };
        socket.write(JSON.stringify(stopPayload) + '\n');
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
  const lockDirectory = `${endpoint}.lock`;
  const ownerFile = path.join(lockDirectory, 'owner');
  let deadline = Date.now() + PRESENCE_LOCK_WAIT_MS;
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
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
      }
      deadline = Date.now() + PRESENCE_LOCK_WAIT_MS;
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function retireDrainedRuntimePresenceAtEndpoint(
  runtimeInstanceId: string,
  endpoint: string,
): Promise<RuntimePresenceRetireResult> {
  const directoryState = await presenceDirectoryState(path.dirname(endpoint));
  if (directoryState === 'missing') {
    return { outcome: 'absent' };
  }
  if (directoryState !== 'ok') {
    return { outcome: 'unverified', reason: 'presence_directory_unverified' };
  }
  let windowsDescriptor: WindowsPresenceDescriptor | undefined;
  if (process.platform === 'win32') {
    const loaded = await readWindowsDescriptor(endpoint, runtimeInstanceId);
    if (loaded.state === 'absent') {
      return { outcome: 'absent' };
    }
    if (loaded.state === 'unknown') {
      return { outcome: 'unverified', reason: loaded.reason };
    }
    windowsDescriptor = loaded.descriptor;
  }
  return await new Promise<RuntimePresenceRetireResult>((resolve) => {
    const socket = connectPresence(endpoint, windowsDescriptor);
    let settled = false;
    let connected = false;
    let data = '';
    const finish = (result: RuntimePresenceRetireResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setEncoding('utf8');
    socket.setTimeout(PRESENCE_PROBE_TIMEOUT_MS, () => {
      finish({ outcome: 'unverified', reason: 'presence_retire_timeout' });
    });
    socket.once('connect', () => {
      connected = true;
      try {
        const retirePayload = windowsDescriptor
          ? {
              command: 'retire_drained',
              runtimeInstanceId,
              secret: windowsDescriptor.secret,
            }
          : { command: 'retire_drained', runtimeInstanceId };
        socket.write(JSON.stringify(retirePayload) + '\n');
      } catch {
        finish({
          outcome: 'unverified',
          reason: 'presence_retire_write_failed',
        });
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
          scheduled?: unknown;
          reason?: unknown;
        };
        if (
          parsed.type === 'retire_receipt' &&
          parsed.runtimeInstanceId === runtimeInstanceId &&
          typeof parsed.scheduled === 'boolean'
        ) {
          if (parsed.scheduled) {
            finish({ outcome: 'scheduled' });
          } else {
            finish({
              outcome: 'failed',
              reason:
                typeof parsed.reason === 'string' && parsed.reason.length > 0
                  ? parsed.reason
                  : 'runtime_retire_failed',
            });
          }
          return;
        }
        if (parsed.runtimeInstanceId === runtimeInstanceId) {
          finish({ outcome: 'unsupported' });
          return;
        }
        finish({
          outcome: 'unverified',
          reason: 'presence_retire_reply_invalid',
        });
      } catch {
        finish({
          outcome: 'unverified',
          reason: 'presence_retire_reply_unreadable',
        });
      }
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (connected) {
        finish({ outcome: 'unverified', reason: 'presence_retire_failed' });
        return;
      }
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
        finish({ outcome: 'absent' });
        return;
      }
      finish({
        outcome: 'unverified',
        reason: `presence_retire_error:${error.code ?? 'unknown'}`,
      });
    });
    socket.once('close', () => {
      if (!settled) {
        finish({
          outcome: 'unverified',
          reason: connected
            ? 'presence_retire_closed_early'
            : 'presence_retire_failed',
        });
      }
    });
  });
}

async function probeRuntimePresenceOnEndpoints(
  runtimeInstanceId: string,
  endpoints: readonly string[],
  skipAllUnverifiedDirs = false,
): Promise<RuntimePresenceProbeResult> {
  let firstUnknown: RuntimePresenceProbeResult | undefined;
  for (const [index, endpoint] of endpoints.entries()) {
    const result = await probeRuntimePresenceAtEndpoint(
      runtimeInstanceId,
      endpoint,
    );
    if (result.state === 'alive') {
      return result;
    }
    if (result.state === 'unknown') {
      const skipUnverifiedDir =
        result.reason === 'presence_directory_unverified' &&
        (skipAllUnverifiedDirs || index > 0);
      if (!skipUnverifiedDir && !firstUnknown) {
        firstUnknown = result;
      }
    }
  }
  return firstUnknown ?? { state: 'absent' };
}

export async function probeRuntimePresence(
  runtimeInstanceId: string,
): Promise<RuntimePresenceProbeResult> {
  let endpoints: string[];
  try {
    endpoints = presenceCandidateEndpoints(runtimeInstanceId);
  } catch {
    return { state: 'unknown', reason: 'presence_endpoint_unavailable' };
  }
  if (endpoints.length === 0) {
    return { state: 'unknown', reason: 'presence_endpoint_unavailable' };
  }
  return probeRuntimePresenceOnEndpoints(runtimeInstanceId, endpoints);
}

export async function stopRuntimePresence(
  runtimeInstanceId: string,
): Promise<RuntimePresenceStopResult> {
  let endpoints: string[];
  try {
    endpoints = presenceCandidateEndpoints(runtimeInstanceId);
  } catch {
    return { outcome: 'unverified', reason: 'presence_endpoint_unavailable' };
  }
  if (endpoints.length === 0) {
    return { outcome: 'unverified', reason: 'presence_endpoint_unavailable' };
  }
  let stopped = false;
  let failure: RuntimePresenceStopResult | undefined;
  let unverified: RuntimePresenceStopResult | undefined;
  for (const [index, endpoint] of endpoints.entries()) {
    const result = await stopRuntimePresenceAtEndpoint(
      runtimeInstanceId,
      endpoint,
    );
    if (result.outcome === 'stopped') {
      stopped = true;
    } else if (result.outcome === 'failed' && !failure) {
      failure = result;
    } else if (
      result.outcome === 'unverified' &&
      !(index > 0 && result.reason === 'presence_directory_unverified') &&
      !unverified
    ) {
      unverified = result;
    }
  }
  if (stopped) {
    return { outcome: 'stopped' };
  }
  if (failure) {
    return failure;
  }
  if (unverified) {
    return unverified;
  }
  return { outcome: 'absent' };
}

export async function retireDrainedRuntimePresence(
  runtimeInstanceId: string,
): Promise<RuntimePresenceRetireResult> {
  let endpoints: string[];
  try {
    endpoints = presenceCandidateEndpoints(runtimeInstanceId);
  } catch {
    return { outcome: 'unverified', reason: 'presence_endpoint_unavailable' };
  }
  if (endpoints.length === 0) {
    return { outcome: 'unverified', reason: 'presence_endpoint_unavailable' };
  }
  let scheduled = false;
  let failure: RuntimePresenceRetireResult | undefined;
  let unsupported = false;
  let unverified: RuntimePresenceRetireResult | undefined;
  for (const [index, endpoint] of endpoints.entries()) {
    const result = await retireDrainedRuntimePresenceAtEndpoint(
      runtimeInstanceId,
      endpoint,
    );
    if (result.outcome === 'scheduled') {
      scheduled = true;
    } else if (result.outcome === 'failed' && !failure) {
      failure = result;
    } else if (result.outcome === 'unsupported') {
      unsupported = true;
    } else if (
      result.outcome === 'unverified' &&
      !(index > 0 && result.reason === 'presence_directory_unverified') &&
      !unverified
    ) {
      unverified = result;
    }
  }
  if (scheduled) {
    return { outcome: 'scheduled' };
  }
  if (failure) {
    return failure;
  }
  if (unsupported) {
    return { outcome: 'unsupported' };
  }
  if (unverified) {
    return unverified;
  }
  return { outcome: 'absent' };
}

function secretsEqual(expected: string, actual: unknown): boolean {
  if (typeof actual !== 'string') {
    return false;
  }
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export class RuntimePresenceLease {
  #closed = false;
  #stopHandler?: () => Promise<RuntimePresenceStopOutcome>;
  #onStopped?: () => void;
  #stopInFlight?: Promise<RuntimePresenceStopOutcome>;
  #retireDrainedHandler?: () => void;
  readonly #server: net.Server;
  readonly #owner: RuntimePresenceOwner;
  readonly #sockets = new Set<net.Socket>();
  readonly #windowsSecret?: string;
  readonly #windowsDescriptorPath?: string;

  private constructor(
    server: net.Server,
    owner: RuntimePresenceOwner,
    windowsSecret?: string,
    windowsDescriptorPath?: string,
  ) {
    this.#server = server;
    this.#owner = owner;
    this.#windowsSecret = windowsSecret;
    this.#windowsDescriptorPath = windowsDescriptorPath;
  }

  static async acquire(
    owner: RuntimePresenceOwner,
  ): Promise<RuntimePresenceLease> {
    const endpoints = presenceCandidateEndpoints(owner.runtimeInstanceId);
    if (endpoints.length === 0) {
      throw new Error(
        'Personal worker runtime socket path is too long or no safe presence directory is available.',
      );
    }
    const endpoint = endpoints[0]!;
    const otherEndpoints = endpoints.slice(1);
    const isWindows = process.platform === 'win32';
    await ensurePresenceDirectory(path.dirname(endpoint));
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
        if (existing.reason === 'presence_directory_unverified') {
          throw new Error(
            `Unable to verify runtime ownership on this device: presence directory "${path.dirname(endpoint)}" is not a safe directory owned by the current user (uid=${typeof process.getuid === 'function' ? process.getuid() : 'unknown'}). Remove the foreign directory or set XDG_RUNTIME_DIR.`,
          );
        }
        throw new Error('Unable to verify runtime ownership on this device.');
      }
      await fs.rm(endpoint, { force: true });
      const windowsSecret = isWindows
        ? randomBytes(32).toString('hex')
        : undefined;
      const server = net.createServer((socket) => {
        if (lease) {
          lease.#handleConnection(socket);
          return;
        }
        socket.on('error', () => {});
        if (windowsSecret) {
          socket.destroy();
          return;
        }
        socket.end(JSON.stringify(owner) + '\n');
      });
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
          reject(error);
        };
        server.once('error', onError);
        const onListening = () => {
          server.removeListener('error', onError);
          startedServer = server;
          resolve();
        };
        if (isWindows) {
          server.listen(0, '127.0.0.1', onListening);
        } else {
          server.listen(endpoint, onListening);
        }
      });
      if (isWindows) {
        const address = server.address();
        if (!address || typeof address !== 'object') {
          throw new Error('Unable to bind Windows runtime presence socket.');
        }
        const descriptor: WindowsPresenceDescriptor = {
          port: address.port,
          secret: windowsSecret!,
          runtimeInstanceId: owner.runtimeInstanceId,
        };
        const tempPath = `${endpoint}.tmp-${randomUUID()}`;
        await fs.writeFile(tempPath, JSON.stringify(descriptor), {
          mode: 0o600,
        });
        await fs.rename(tempPath, endpoint);
      } else {
        await fs.chmod(endpoint, 0o600);
      }
      if (otherEndpoints.length > 0) {
        const conflict = await probeRuntimePresenceOnEndpoints(
          owner.runtimeInstanceId,
          otherEndpoints,
          true,
        );
        if (conflict.state === 'alive') {
          throw new Error('Runtime is already active on this device.');
        }
        if (conflict.state === 'unknown') {
          throw new Error('Unable to verify runtime ownership on this device.');
        }
      }
      lease = new RuntimePresenceLease(
        server,
        owner,
        windowsSecret,
        isWindows ? endpoint : undefined,
      );
      startedServer = undefined;
      return lease;
    } catch (error) {
      if (startedServer) {
        const server = startedServer;
        if (server.listening) {
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
          });
        }
        if (!isWindows) {
          await fs.rm(endpoint, { force: true }).catch(() => {});
        }
      }
      throw error;
    } finally {
      await releaseLock();
    }
  }

  #handleConnection(socket: net.Socket): void {
    this.#sockets.add(socket);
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
    const send = (payload: unknown, onFinished?: () => void): void => {
      clearTimer();
      if (responded) {
        return;
      }
      responded = true;
      if (socket.destroyed) {
        onFinished?.();
        return;
      }
      try {
        socket.end(JSON.stringify(payload) + '\n', () => {
          onFinished?.();
        });
      } catch {
        socket.destroy();
        onFinished?.();
      }
    };
    if (this.#windowsSecret) {
      timer = setTimeout(() => {
        clearTimer();
        socket.destroy();
      }, PRESENCE_PROBE_TIMEOUT_MS);
    } else {
      timer = setTimeout(
        () => send(this.#owner),
        PRESENCE_LEGACY_PROBE_DELAY_MS,
      );
    }
    socket.once('close', () => {
      clearTimer();
      this.#sockets.delete(socket);
    });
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
      let command: {
        command?: unknown;
        runtimeInstanceId?: unknown;
        secret?: unknown;
      } = {};
      try {
        const parsed: unknown = JSON.parse(line);
        if (typeof parsed === 'object' && parsed !== null) {
          command = parsed as {
            command?: unknown;
            runtimeInstanceId?: unknown;
            secret?: unknown;
          };
        }
      } catch {
        if (this.#windowsSecret) {
          socket.destroy();
          return;
        }
        send(this.#owner);
        return;
      }
      if (
        this.#windowsSecret &&
        !secretsEqual(this.#windowsSecret, command.secret)
      ) {
        socket.destroy();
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
      if (command.command === 'retire_drained') {
        if (command.runtimeInstanceId !== this.#owner.runtimeInstanceId) {
          send({
            type: 'retire_receipt',
            runtimeInstanceId: this.#owner.runtimeInstanceId,
            scheduled: false,
            reason: 'runtime_identity_mismatch',
          });
          return;
        }
        const handler = this.#retireDrainedHandler;
        if (!handler) {
          send({
            type: 'retire_receipt',
            runtimeInstanceId: this.#owner.runtimeInstanceId,
            scheduled: false,
            reason: 'runtime_not_ready',
          });
          return;
        }
        handler();
        send({
          type: 'retire_receipt',
          runtimeInstanceId: this.#owner.runtimeInstanceId,
          scheduled: true,
        });
        return;
      }
      send(this.#owner);
    });
  }

  async #handleStopRequest(
    send: (payload: unknown, onFinished?: () => void) => void,
  ): Promise<void> {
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
    send(
      {
        type: 'stop_receipt',
        runtimeInstanceId: this.#owner.runtimeInstanceId,
        stopped: outcome.stopped,
        ...(outcome.reason ? { reason: outcome.reason } : {}),
      },
      outcome.stopped
        ? () => {
            void this.close().finally(() => {
              this.#onStopped?.();
            });
          }
        : undefined,
    );
  }

  setStopHandler(
    handler: () => Promise<RuntimePresenceStopOutcome>,
    onStopped?: () => void,
  ): void {
    this.#stopHandler = handler;
    this.#onStopped = onStopped;
  }

  setRetireDrainedHandler(handler: () => void): void {
    this.#retireDrainedHandler = handler;
  }

  publishRuntimeUrl(runtimeUrl: string): void {
    this.#owner.runtimeUrl = runtimeUrl;
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    const closing = new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
    });
    for (const socket of this.#sockets) {
      socket.destroy();
    }
    this.#sockets.clear();
    await closing;
    if (this.#windowsDescriptorPath && this.#windowsSecret) {
      try {
        const raw = await fs.readFile(this.#windowsDescriptorPath, 'utf8');
        const parsed = JSON.parse(raw) as { secret?: unknown };
        if (secretsEqual(this.#windowsSecret, parsed.secret)) {
          await fs.rm(this.#windowsDescriptorPath, { force: true });
        }
      } catch {
        // Ignore missing/unreadable descriptor during cleanup.
      }
    }
  }
}
