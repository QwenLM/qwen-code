/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { delay } from '@qwen-code/qwen-code-core/utils/retry.js';
import {
  parseManagedContextBoot,
  type ManagedContextBoot,
} from '@qwen-code/serve/managed-context-envelope.js';
import { managedExtensionEnvironment } from '@qwen-code/serve/managed-extension-environment.js';
import {
  startManagedRuntimeAttestationWorker,
  type ManagedRuntimeAttestationWorkerHandle,
  type ManagedRuntimeExternalStorageOption,
} from '@qwen-code/serve/managed-runtime-attestation-worker.js';
import {
  EXTERNAL_PUBLICATION_ROUTES,
  PERSONAL_WORKER_BASE_RUNTIME_PATHS,
  PERSONAL_WORKER_SHELL_RUNTIME_PATHS,
} from '@qwen-code/serve/managed-runtime-worker-routes.js';
import { WORKSPACE_CAPABILITY_DIGEST } from '@qwen-code/serve/managed-workspace-activation.js';
import {
  assertPersonalWorkerShellTransportSecure,
  evaluateDirectoryAccess,
  hasControlChars,
  isLoopbackHost,
  isPathWithinRoots,
  type PersonalWorkerConfig,
} from './personal-worker-policy.js';
import { runPersonalWorkerWorkspaceGit } from './personal-worker-git.js';
import {
  handleWorkspaceGit as handleLegacyWorkspaceGit,
  workspaceIdentity,
} from './personal-worker-git-legacy.js';
import {
  diskFreeBytes,
  WorkerResourceSampler,
} from './personal-worker-resources.js';
import {
  RuntimePresenceLease,
  isSafePresenceBaseDirectory,
  probeRuntimePresence,
  retireDrainedRuntimePresence,
  stopRuntimePresence,
} from './personal-worker-runtime-presence.js';
import {
  runPersonalWorkerStreamSession,
  type RuntimeTerminalEndpoint,
} from './personal-worker-stream.js';

export {
  EXTERNAL_PUBLICATION_ROUTES,
  PERSONAL_WORKER_BASE_RUNTIME_PATHS,
  PERSONAL_WORKER_SHELL_RUNTIME_PATHS,
};

export const PERSONAL_WORKER_PROTOCOL_VERSION = 1;

const POLL_WAIT_MILLIS = 20_000;
const POLL_MAX_ITEMS = 4;
const WS_RETRY_INTERVAL_MS = 60_000;
const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const DRAINED_RUNTIME_RETIRE_MS = 5_000;
const DEFAULT_REPLACED_DRAIN_TIMEOUT_MS = 10 * 60_000;
const MAX_REMOTE_RETIRE_ATTEMPTS = 5;
const MAX_REMOTE_RETIRE_BACKOFF_MS = 30_000;
const FORWARD_HTTP_TIMEOUT_MS = 60_000;
const MAX_FORWARD_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_ROUTE_PATH_LENGTH = 4096;
const MAX_LISTED_DIRECTORIES = 256;
const MAX_LISTED_DIRECTORIES_BYTES = 512 * 1024;
const MAX_LISTED_DIRECTORY_NAME_LENGTH = 255;
const ABSOLUTE_HOST_PATH_PATTERN = /^(\/|[A-Za-z]:[\\/])/;
const EXTERNAL_STORAGE_IDENTIFIER = /^[A-Za-z0-9._-]{1,128}$/;

function isValidListedDirectoryName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= MAX_LISTED_DIRECTORY_NAME_LENGTH &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !hasControlChars(name)
  );
}

function isValidListedCanonicalPath(value: string): boolean {
  if (
    value.length === 0 ||
    value.startsWith('//') ||
    value.startsWith('/\\') ||
    !ABSOLUTE_HOST_PATH_PATTERN.test(value) ||
    Buffer.byteLength(value, 'utf8') > MAX_ROUTE_PATH_LENGTH ||
    hasControlChars(value)
  ) {
    return false;
  }
  const winDrive = /^[A-Za-z]:[\\/]/.test(value);
  const body = winDrive ? value.slice(3) : value.slice(1);
  if (body.length > 0) {
    for (const seg of body.split(/[\\/]/)) {
      if (seg === '.' || seg === '..') {
        return false;
      }
      if (winDrive && seg.length > 0) {
        const stripped = seg.replace(/[. ]+$/, '');
        if (stripped.length === 0 || stripped === '.' || stripped === '..') {
          return false;
        }
      }
    }
  }
  return true;
}
const ALLOWED_HTTP_METHODS = new Set([
  'GET',
  'POST',
  'PUT',
  'DELETE',
  'PATCH',
  'HEAD',
]);

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'x-qwen-personal-runtime-instance',
]);

// Matches worker-gateway's STRIPPED_OUTGOING_HEADERS so non-combinable headers
// like `set-cookie` (which contain commas in Expires) are never folded across
// the `Record<string, string>` relay wire contract.
const STRIPPED_RESPONSE_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  'location',
  'set-cookie',
]);

export interface RelayedWorkerRequest {
  requestId: string;
  kind:
    | 'PROBE_DIR'
    | 'LIST_DIR'
    | 'REGISTER_STORAGE'
    | 'WORKSPACE_GIT'
    | 'PROVISION'
    | 'OBSERVE'
    | 'STOP'
    | 'RUNTIME_HTTP'
    | string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
  expiresAt?: number;
}

export interface RelayedWorkerReply {
  connectionId: string;
  status: number;
  headers: Record<string, string>;
  body?: string;
  errorCode?: string;
}

export interface DevicePairingStartResponse {
  pairingId: string;
  deviceCode: string;
  userCode: string;
  verificationPath: string;
  pollIntervalSeconds: number;
  expiresAt: number;
}

export interface DevicePairingPollResponse {
  status: 'pending' | 'approved' | 'denied' | 'expired';
  nodeId?: string;
  deviceToken?: string;
  displayName: string;
  expiresAt: number;
}

export interface WorkerEnrollResponse {
  nodeId: string;
  deviceToken: string;
  displayName: string;
}

export interface WorkerRotateTokenResponse {
  nodeId: string;
  deviceToken: string;
  tokenGeneration: number;
}

export class PersonalWorkerHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PersonalWorkerHttpError';
  }
}

export interface PersonalWorkerAgentOptions {
  config: PersonalWorkerConfig;
  clientVersion: string;
  onLog?: (message: string) => void;
  fetchImpl?: typeof fetch;
  welcomeTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  pollWaitMillis?: number;
  wsRetryIntervalMs?: number;
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  drainedRuntimeRetireMs?: number;
  replacedDrainTimeoutMs?: number;
  preferLongPoll?: boolean;
}

async function makeCommandHomeWritable(directory: string): Promise<void> {
  await fs.chmod(directory, 0o700);
  const entries = await fs
    .readdir(directory, { withFileTypes: true })
    .catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await makeCommandHomeWritable(path.join(directory, entry.name));
    }
  }
}

async function createPersonalCommandEnvironment(
  canonicalRoot: string,
  allowedRoots: readonly string[],
) {
  const tmp = os.tmpdir();
  if (!path.isAbsolute(tmp)) throw new Error('Invalid temporary directory');
  const parent = await fs.realpath(tmp);
  let workspaceRoot: string;
  try {
    workspaceRoot = await fs.realpath(canonicalRoot);
  } catch {
    throw new Error('Unavailable user command workspace');
  }
  const roots: string[] = [];
  for (const root of allowedRoots) {
    try {
      roots.push(await fs.realpath(root));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const uid = process.getuid?.();
  if (
    isPathWithinRoots(parent, [workspaceRoot, ...roots]) ||
    (process.platform !== 'win32' &&
      (uid === undefined || !isSafePresenceBaseDirectory(parent, uid)))
  ) {
    throw new Error('Unsafe user command temporary directory');
  }
  const home = await fs.mkdtemp(path.join(parent, 'qwen-pw-command-'));
  try {
    const created = await fs.lstat(home, { bigint: true });
    if (!created.isDirectory() || (await fs.realpath(home)) !== home) {
      throw new Error('Invalid user command home');
    }
    const env = managedExtensionEnvironment(process.env, home, {
      TMPDIR: home,
      TEMP: home,
      TMP: home,
    });
    if (process.platform === 'win32' && process.env['SystemRoot']) {
      env['SystemRoot'] = process.env['SystemRoot'];
    }
    return {
      env,
      async dispose() {
        // The command can move its HOME. Never touch a replacement directory.
        const stillOwned = async () => {
          const current = await fs
            .lstat(home, { bigint: true })
            .catch((error) => {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                return undefined;
              }
              throw error;
            });
          return (
            current?.isDirectory() === true &&
            current.dev === created.dev &&
            current.ino === created.ino &&
            current.birthtimeNs === created.birthtimeNs
          );
        };
        if (!(await stillOwned())) return;
        try {
          await fs.rm(home, { recursive: true, force: true });
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'EACCES' && code !== 'EPERM') throw error;
          if (!(await stillOwned())) return;
          await makeCommandHomeWritable(home);
          if (!(await stillOwned())) return;
          await fs.rm(home, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    await fs.rmdir(home);
    throw error;
  }
}

interface PendingProvisionEntry {
  readonly runtimeIncarnation: string;
  readonly leaseId: string;
  readonly canonicalRoot: string;
  readonly task: Promise<RelayedWorkerReply>;
}

interface ManagedLocalRuntime {
  readonly filesStorageId?: string;
  readonly runtimeInstanceId: string;
  readonly runtimeIncarnation: string;
  readonly leaseId: string;
  readonly canonicalRoot: string;
  readonly allowShell: boolean;
  readonly handle: ManagedRuntimeAttestationWorkerHandle;
  readonly presence: RuntimePresenceLease;
  retireTimer?: ReturnType<typeof setTimeout>;
}

export async function startDevicePairing(
  serverUrl: string,
  options: {
    displayName?: string;
    clientVersion: string;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<DevicePairingStartResponse> {
  const fetcher = options.fetchImpl ?? fetch;
  const response = await fetcher(`${serverUrl}/v1/worker/v1/pairing/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      displayName: options.displayName ?? os.hostname(),
      platform: process.platform,
      clientVersion: options.clientVersion,
      protocolVersion: PERSONAL_WORKER_PROTOCOL_VERSION,
    }),
    signal: options.signal,
  });
  return readJsonOrThrow<DevicePairingStartResponse>(response);
}

export async function pollDevicePairing(
  serverUrl: string,
  deviceCode: string,
  options?: { fetchImpl?: typeof fetch; signal?: AbortSignal },
): Promise<DevicePairingPollResponse> {
  const fetcher = options?.fetchImpl ?? fetch;
  const response = await fetcher(`${serverUrl}/v1/worker/v1/pairing/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceCode }),
    signal: options?.signal,
  });
  return readJsonOrThrow<DevicePairingPollResponse>(response);
}

export async function enrollWithToken(
  serverUrl: string,
  enrollmentToken: string,
  options: {
    displayName?: string;
    clientVersion: string;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<WorkerEnrollResponse> {
  const fetcher = options.fetchImpl ?? fetch;
  const response = await fetcher(`${serverUrl}/v1/worker/v1/enroll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      enrollmentToken,
      displayName: options.displayName ?? os.hostname(),
      platform: process.platform,
      clientVersion: options.clientVersion,
      protocolVersion: PERSONAL_WORKER_PROTOCOL_VERSION,
    }),
    signal: options.signal,
  });
  return readJsonOrThrow<WorkerEnrollResponse>(response);
}

export async function rotateWorkerToken(
  config: PersonalWorkerConfig,
  options?: { fetchImpl?: typeof fetch; signal?: AbortSignal },
): Promise<WorkerRotateTokenResponse> {
  const fetcher = options?.fetchImpl ?? fetch;
  const response = await fetcher(
    `${config.serverUrl}/v1/worker/v1/token:rotate`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.deviceToken}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
      signal: options?.signal,
    },
  );
  return readJsonOrThrow<WorkerRotateTokenResponse>(response);
}

function reportGateway(event: 'ack' | 'reconnecting' | 'offline') {
  if (process.env['QWEN_MANAGED_WORKER_IPC'] !== '1' || !process.connected)
    return;
  process.send?.({ type: 'worker.gateway', event, at: Date.now() }, () => {});
}

export class PersonalWorkerAgent {
  readonly #config: PersonalWorkerConfig;
  readonly #clientVersion: string;
  readonly #onLog: (message: string) => void;
  readonly #fetch: typeof fetch;
  readonly #agentBootId = `boot_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  readonly #connectionId = `conn_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  readonly #welcomeTimeoutMs?: number;
  readonly #resources = new WorkerResourceSampler();
  readonly #heartbeatIntervalMs?: number;
  readonly #pollWaitMillis: number;
  readonly #wsRetryIntervalMs: number;
  readonly #initialReconnectDelayMs: number;
  readonly #maxReconnectDelayMs: number;
  readonly #drainedRuntimeRetireMs: number;
  readonly #replacedDrainTimeoutMs: number;
  readonly #preferLongPoll: boolean;
  readonly #runtimes = new Map<string, ManagedLocalRuntime>();
  readonly #pendingProvisions = new Map<string, PendingProvisionEntry>();
  readonly #remoteRetireTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  #stopped = false;
  #internalAbort: AbortController | undefined;
  #runtimesDrainedWaiter: (() => void) | undefined;

  constructor(options: PersonalWorkerAgentOptions) {
    assertPersonalWorkerShellTransportSecure(
      options.config.serverUrl,
      options.config.allowShell,
    );
    this.#config = options.config;
    this.#clientVersion = options.clientVersion;
    this.#onLog = options.onLog ?? (() => {});
    this.#fetch = options.fetchImpl ?? fetch;
    this.#welcomeTimeoutMs = options.welcomeTimeoutMs;
    this.#heartbeatIntervalMs = options.heartbeatIntervalMs;
    this.#pollWaitMillis = options.pollWaitMillis ?? POLL_WAIT_MILLIS;
    this.#wsRetryIntervalMs = options.wsRetryIntervalMs ?? WS_RETRY_INTERVAL_MS;
    this.#initialReconnectDelayMs =
      options.initialReconnectDelayMs ?? INITIAL_RECONNECT_DELAY_MS;
    this.#maxReconnectDelayMs =
      options.maxReconnectDelayMs ?? MAX_RECONNECT_DELAY_MS;
    this.#drainedRuntimeRetireMs =
      options.drainedRuntimeRetireMs ?? DRAINED_RUNTIME_RETIRE_MS;
    this.#replacedDrainTimeoutMs =
      options.replacedDrainTimeoutMs ?? DEFAULT_REPLACED_DRAIN_TIMEOUT_MS;
    this.#preferLongPoll = options.preferLongPoll === true;
  }

  get connectionId(): string {
    return this.#connectionId;
  }

  get activeRuntimeCount(): number {
    return this.#runtimes.size;
  }

  capabilities(): string[] {
    return this.#config.allowShell
      ? [
          'files/1',
          'files/list-dir/1',
          'workspace/git/1',
          'fg-shell/1',
          'terminal/1',
        ]
      : ['files/1', 'files/list-dir/1', 'workspace/git/1'];
  }

  async start(externalSignal?: AbortSignal): Promise<void> {
    this.#stopped = false;
    const controller = new AbortController();
    this.#internalAbort = controller;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, {
          once: true,
        });
      }
    }

    const reportLeases = (message: unknown) => {
      if (message !== 'worker.listFiles' || !process.connected) return;
      const leases = [];
      for (const {
        filesStorageId,
        leaseId,
        runtimeInstanceId,
      } of this.#runtimes.values()) {
        if (filesStorageId)
          leases.push({
            storageId: filesStorageId,
            leaseId,
            runtimeInstanceId,
          });
      }
      process.send?.({ type: 'worker.files', leases }, () => {});
    };
    if (process.env['QWEN_MANAGED_WORKER_IPC'] === '1')
      process.on('message', reportLeases);
    let useLongPoll = this.#preferLongPoll;
    let nextWsRetryAt = 0;
    let reconnectDelayMs = this.#initialReconnectDelayMs;

    try {
      while (!controller.signal.aborted) {
        if (!useLongPoll || Date.now() >= nextWsRetryAt) {
          useLongPoll = false;
          const outcome = await runPersonalWorkerStreamSession({
            config: this.#config,
            resources: this.#resources,
            connectionId: this.#connectionId,
            agentBootId: this.#agentBootId,
            clientVersion: this.#clientVersion,
            capabilities: this.capabilities(),
            handleRequest: (req) => this.handleRequest(req),
            getRuntimeEndpoint: (runtimeInstanceId) =>
              this.#resolveTerminalEndpoint(runtimeInstanceId),
            onLog: this.#onLog,
            onGatewayAck: () => reportGateway('ack'),
            signal: controller.signal,
            welcomeTimeoutMs: this.#welcomeTimeoutMs,
            heartbeatIntervalMs: this.#heartbeatIntervalMs,
          });

          if (outcome.outcome === 'replaced') {
            reportGateway('offline');
            this.#onLog(
              'Personal worker connection was replaced by a newer session (4409); draining active runtimes.',
            );
            await this.#waitUntilRuntimesDrained(controller.signal);
            return;
          }

          if (controller.signal.aborted) {
            return;
          }

          reportGateway('reconnecting');
          if (outcome.outcome === 'fallback') {
            this.#onLog(
              `WSS stream unavailable (${outcome.reason}); falling back to HTTPS long-poll.`,
            );
            useLongPoll = true;
            nextWsRetryAt = Date.now() + this.#wsRetryIntervalMs;
            reconnectDelayMs = this.#initialReconnectDelayMs;
            continue;
          }

          if (outcome.welcomed) {
            reconnectDelayMs = this.#initialReconnectDelayMs;
          }
          const delayMs = withJitter(reconnectDelayMs);
          this.#onLog(
            `Personal worker stream disconnected (${outcome.reason}); reconnecting in ${delayMs}ms.`,
          );
          await sleepResolvingOnAbort(delayMs, controller.signal);
          reconnectDelayMs = Math.min(
            reconnectDelayMs * 2,
            this.#maxReconnectDelayMs,
          );
          continue;
        }

        try {
          await this.#runLongPollStep(controller.signal);
          reconnectDelayMs = this.#initialReconnectDelayMs;
        } catch (error) {
          if (
            error instanceof PersonalWorkerHttpError &&
            (error.status === 401 || error.status === 426)
          ) {
            throw error;
          }
          if (controller.signal.aborted) {
            return;
          }
          reportGateway('reconnecting');
          const delayMs = withJitter(reconnectDelayMs);
          this.#onLog(
            `Long-poll error (${error instanceof Error ? error.message : 'unknown'}); retrying in ${delayMs}ms.`,
          );
          await sleepResolvingOnAbort(delayMs, controller.signal);
          reconnectDelayMs = Math.min(
            reconnectDelayMs * 2,
            this.#maxReconnectDelayMs,
          );
        }
      }
    } finally {
      process.off('message', reportLeases);
      reportGateway('offline');
      externalSignal?.removeEventListener('abort', onExternalAbort);
      await this.stop();
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#internalAbort?.abort();
    for (const timer of this.#remoteRetireTimers.values()) {
      clearTimeout(timer);
    }
    this.#remoteRetireTimers.clear();
    const runtimes = [...this.#runtimes.values()];
    this.#runtimes.clear();
    await Promise.allSettled(
      runtimes.map(async (runtime) => {
        if (runtime.retireTimer) {
          clearTimeout(runtime.retireTimer);
          runtime.retireTimer = undefined;
        }
        await runtime.handle.close().catch(() => {});
        await runtime.presence.close().catch(() => {});
      }),
    );
    this.#notifyIfDrained();
  }

  async handleRequest(req: RelayedWorkerRequest): Promise<RelayedWorkerReply> {
    const kind = (req.kind ?? '').trim().toUpperCase();
    if (kind === 'RUNTIME_HTTP') {
      return this.#handleRuntimeHttp(req);
    }
    const pathname = kind === '' ? extractPathname(req.path) : '';

    if (kind === 'PROBE_DIR' || pathname === '/probe-directory') {
      return this.#handleProbeDirectory(req);
    }
    if (kind === 'LIST_DIR' || pathname === '/list-directory') {
      return this.#handleListDirectory(req);
    }
    if (kind === 'REGISTER_STORAGE' || pathname === '/register-storage') {
      return this.#handleRegisterStorage(req);
    }
    if (kind === 'WORKSPACE_GIT' || pathname === '/workspace-git') {
      return this.#handleWorkspaceGit(req);
    }
    if (kind === 'PROVISION' || pathname === '/provision') {
      return this.#handleProvision(req);
    }
    if (kind === 'OBSERVE' || pathname === '/observe') {
      return this.#handleObserve(req);
    }
    if (kind === 'STOP' || pathname === '/stop') {
      return this.#handleStop(req);
    }

    return this.#jsonReply(
      404,
      {
        error: 'Unsupported worker request kind.',
        code: 'unsupported_request',
      },
      'unsupported_request',
    );
  }

  async #runLongPollStep(signal: AbortSignal): Promise<void> {
    const response = await this.#fetch(
      `${this.#config.serverUrl}/v1/worker/v1/poll`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.#config.deviceToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          connectionId: this.#connectionId,
          agentBootId: this.#agentBootId,
          hostBootId: `${os.hostname()}:${os.platform()}`,
          protocolVersion: PERSONAL_WORKER_PROTOCOL_VERSION,
          clientVersion: this.#clientVersion,
          platform: process.platform,
          capabilities: this.capabilities(),
          allowedRoots: this.#config.allowedRoots,
          resources: await this.#resources.sample(this.#config.allowedRoots),
          maxItems: POLL_MAX_ITEMS,
          waitMillis: this.#pollWaitMillis,
        }),
        signal,
      },
    );
    const payload = await readJsonOrThrow<{
      nodeId?: string;
      requests?: RelayedWorkerRequest[];
    }>(response);
    if (!signal.aborted) {
      reportGateway(
        payload.nodeId === this.#config.nodeId &&
          Array.isArray(payload.requests)
          ? 'ack'
          : 'reconnecting',
      );
    }
    const requests = Array.isArray(payload.requests) ? payload.requests : [];
    await Promise.all(
      requests.map(async (req) => {
        const reply = await this.handleRequest(req).catch(() =>
          this.#jsonReply(
            500,
            { error: 'Personal worker request handler failed.' },
            'personal_worker_internal_error',
          ),
        );
        await this.#submitLongPollReply(req.requestId, reply, signal);
      }),
    );
  }

  async #submitLongPollReply(
    requestId: string,
    reply: RelayedWorkerReply,
    signal: AbortSignal,
  ): Promise<void> {
    const encodedId = encodeURIComponent(requestId);
    const response = await this.#fetch(
      `${this.#config.serverUrl}/v1/worker/v1/requests/${encodedId}:reply`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.#config.deviceToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          connectionId: reply.connectionId,
          status: reply.status,
          headers: reply.headers,
          ...(reply.body !== undefined ? { body: reply.body } : {}),
          ...(reply.errorCode !== undefined
            ? { errorCode: reply.errorCode }
            : {}),
        }),
        signal,
      },
    );
    if (!response.ok) {
      await readJsonOrThrow(response);
    }
  }

  async #handleProbeDirectory(
    req: RelayedWorkerRequest,
  ): Promise<RelayedWorkerReply> {
    const body = parseJsonObject(req.body);
    const targetPath = typeof body?.['path'] === 'string' ? body['path'] : '';
    const access = await evaluateDirectoryAccess(
      targetPath,
      this.#config.allowedRoots,
    );
    if (!access.allowed || !access.canonicalPath) {
      return this.#jsonReply(200, access);
    }
    return this.#jsonReply(200, {
      ...access,
      diskFreeBytes: await diskFreeBytes(access.canonicalPath),
    });
  }

  async #handleListDirectory(
    req: RelayedWorkerRequest,
  ): Promise<RelayedWorkerReply> {
    const body = parseJsonObject(req.body);
    const targetPath = typeof body?.['path'] === 'string' ? body['path'] : '';
    const access = await evaluateDirectoryAccess(
      targetPath,
      this.#config.allowedRoots,
    );
    if (
      !access.allowed ||
      !access.canonicalPath ||
      access.canonicalPath.length > 1024 ||
      !isValidListedCanonicalPath(access.canonicalPath)
    ) {
      return this.#jsonReply(200, {
        exists: false,
        isDirectory: false,
        allowed: false,
        reason: access.allowed
          ? 'path_unsupported'
          : (access.reason ?? 'outside_allowed_roots'),
        directories: [],
        truncated: false,
      });
    }

    let entries: Array<{
      name: string;
      isDirectory(): boolean;
      isSymbolicLink(): boolean;
    }>;
    try {
      entries = await fs.readdir(access.canonicalPath, { withFileTypes: true });
    } catch {
      return this.#jsonReply(200, {
        exists: true,
        isDirectory: true,
        allowed: false,
        reason: 'directory_unreadable',
        directories: [],
        truncated: false,
      });
    }

    const canonicalRoots: string[] = [];
    for (const root of this.#config.allowedRoots) {
      try {
        canonicalRoots.push(await fs.realpath(root));
      } catch {
        // Skip roots that disappeared locally; fail-closed below.
      }
    }
    if (canonicalRoots.length === 0) {
      return this.#jsonReply(200, {
        exists: false,
        isDirectory: false,
        allowed: false,
        reason: 'no_allowed_roots_configured',
        directories: [],
        truncated: false,
      });
    }

    const directories: Array<{ name: string; canonicalPath: string }> = [];
    let listedBytes = 0;
    let truncated = false;
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (
        (!entry.isDirectory() && !entry.isSymbolicLink()) ||
        !isValidListedDirectoryName(entry.name)
      ) {
        continue;
      }
      let canonicalPath: string;
      try {
        canonicalPath = await fs.realpath(
          path.join(access.canonicalPath, entry.name),
        );
      } catch {
        continue;
      }
      if (
        canonicalPath.length > 1024 ||
        canonicalPath !== canonicalPath.trim() ||
        !isValidListedCanonicalPath(canonicalPath) ||
        !isPathWithinRoots(canonicalPath, canonicalRoots)
      ) {
        continue;
      }
      try {
        const stat = await fs.stat(canonicalPath);
        if (!stat.isDirectory()) {
          continue;
        }
        await fs.access(canonicalPath, fsConstants.R_OK | fsConstants.X_OK);
      } catch {
        continue;
      }
      const item = { name: entry.name, canonicalPath };
      const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
      if (
        directories.length >= MAX_LISTED_DIRECTORIES ||
        listedBytes + itemBytes > MAX_LISTED_DIRECTORIES_BYTES
      ) {
        truncated = true;
        break;
      }
      directories.push(item);
      listedBytes += itemBytes;
    }

    return this.#jsonReply(200, {
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: access.canonicalPath,
      diskFreeBytes: await diskFreeBytes(access.canonicalPath),
      directories,
      truncated,
    });
  }

  async #handleRegisterStorage(
    req: RelayedWorkerRequest,
  ): Promise<RelayedWorkerReply> {
    const body = parseJsonObject(req.body);
    const targetPath = typeof body?.['path'] === 'string' ? body['path'] : '';
    const displayName =
      typeof body?.['displayName'] === 'string'
        ? body['displayName'].trim()
        : '';
    const access = await evaluateDirectoryAccess(
      targetPath,
      this.#config.allowedRoots,
    );
    if (!access.allowed || !access.canonicalPath) {
      return this.#jsonReply(
        403,
        {
          allowed: false,
          reason: access.reason ?? 'local_policy_denied',
          code: 'local_policy_denied',
        },
        'local_policy_denied',
      );
    }
    return this.#jsonReply(200, {
      allowed: true,
      canonicalRoot: access.canonicalPath,
      displayName: displayName || path.basename(access.canonicalPath),
      markerId: (await workspaceIdentity(access.canonicalPath)).markerId,
    });
  }

  async #handleWorkspaceGit(
    req: RelayedWorkerRequest,
  ): Promise<RelayedWorkerReply> {
    const body = parseJsonObject(req.body);
    if (body && typeof body['protocolVersion'] === 'number') {
      const reply = await runPersonalWorkerWorkspaceGit({
        body,
        allowedRoots: this.#config.allowedRoots,
        clientVersion: this.#clientVersion,
      });
      return this.#jsonReply(reply.status, reply.body, reply.errorCode);
    }
    const reply = await handleLegacyWorkspaceGit(
      req,
      this.#config.allowedRoots,
    );
    return this.#jsonReply(reply.status, reply.body, reply.errorCode);
  }

  async #handleProvision(
    req: RelayedWorkerRequest,
  ): Promise<RelayedWorkerReply> {
    const payload = parseJsonObject(req.body);
    if (!payload) {
      return this.#jsonReply(
        400,
        { error: 'Provision payload must be a JSON object.' },
        'invalid_provision_payload',
      );
    }
    const rawCanonicalRoot =
      typeof payload['canonicalRoot'] === 'string'
        ? payload['canonicalRoot']
        : '';
    const rootAccess = await evaluateDirectoryAccess(
      rawCanonicalRoot,
      this.#config.allowedRoots,
    );
    if (!rootAccess.allowed || !rootAccess.canonicalPath) {
      return this.#jsonReply(
        403,
        {
          error: 'Workspace directory is outside allowed roots.',
          code: 'local_policy_denied',
          reason: rootAccess.reason,
        },
        'local_policy_denied',
      );
    }

    let boot: ManagedContextBoot;
    try {
      boot = parseManagedContextBoot(payload['boot']);
    } catch {
      return this.#jsonReply(
        400,
        { error: 'Managed runtime boot document is invalid.' },
        'invalid_boot_document',
      );
    }

    // Re-verify boot.mountRoot independently against allowedRoots and bind it
    // strictly to the canonicalized workspace root so virtual-to-host path
    // mismatches, symlink escapes, or parent traversal cannot cross boundaries.
    const bootRootAccess = await evaluateDirectoryAccess(
      boot.mountRoot,
      this.#config.allowedRoots,
    );
    if (
      !bootRootAccess.allowed ||
      !bootRootAccess.canonicalPath ||
      bootRootAccess.canonicalPath !== rootAccess.canonicalPath
    ) {
      return this.#jsonReply(
        403,
        {
          error:
            'Boot mountRoot does not match the authorized canonical workspace root.',
          code: 'local_policy_denied',
        },
        'local_policy_denied',
      );
    }

    if (!this.#config.allowShell && boot.managedExtensions !== undefined) {
      return this.#jsonReply(
        403,
        {
          error: 'Managed extensions are disabled by local --no-shell policy.',
          code: 'local_policy_denied',
        },
        'local_policy_denied',
      );
    }

    let externalStorage: ManagedRuntimeExternalStorageOption | undefined;
    if (payload['externalStorage'] !== undefined) {
      externalStorage = parseProvisionExternalStorage(
        payload['externalStorage'],
      );
      if (!externalStorage) {
        return this.#jsonReply(
          400,
          { error: 'Provision externalStorage descriptor is invalid.' },
          'invalid_external_storage',
        );
      }
    }

    const normalizedBoot: ManagedContextBoot = {
      ...boot,
      mountRoot: rootAccess.canonicalPath,
    };

    const existing = this.#runtimes.get(normalizedBoot.runtimeInstanceId);
    if (existing) {
      if (
        existing.runtimeIncarnation === normalizedBoot.runtimeIncarnation &&
        existing.leaseId === normalizedBoot.leaseId &&
        existing.canonicalRoot === rootAccess.canonicalPath
      ) {
        return this.#jsonReply(200, existing.handle.ready);
      }
      return this.#jsonReply(
        409,
        { error: 'Runtime instance identity conflicts with active worker.' },
        'runtime_identity_conflict',
      );
    }

    const inFlight = this.#pendingProvisions.get(
      normalizedBoot.runtimeInstanceId,
    );
    if (inFlight) {
      if (
        inFlight.runtimeIncarnation === normalizedBoot.runtimeIncarnation &&
        inFlight.leaseId === normalizedBoot.leaseId &&
        inFlight.canonicalRoot === rootAccess.canonicalPath
      ) {
        return inFlight.task;
      }
      return this.#jsonReply(
        409,
        {
          error: 'Runtime instance identity conflicts with pending provision.',
        },
        'runtime_identity_conflict',
      );
    }

    if (this.#stopped) {
      return this.#jsonReply(
        503,
        { error: 'Personal worker is stopping.', code: 'worker_stopping' },
        'worker_stopping',
      );
    }

    const task = this.#startProvisionedRuntime(
      normalizedBoot,
      rootAccess.canonicalPath,
      externalStorage,
    );
    const entry: PendingProvisionEntry = {
      runtimeIncarnation: normalizedBoot.runtimeIncarnation,
      leaseId: normalizedBoot.leaseId,
      canonicalRoot: rootAccess.canonicalPath,
      task,
    };
    this.#pendingProvisions.set(normalizedBoot.runtimeInstanceId, entry);
    try {
      return await task;
    } finally {
      if (
        this.#pendingProvisions.get(normalizedBoot.runtimeInstanceId) === entry
      ) {
        this.#pendingProvisions.delete(normalizedBoot.runtimeInstanceId);
      }
    }
  }

  async #startProvisionedRuntime(
    boot: ManagedContextBoot,
    canonicalRoot: string,
    externalStorage: ManagedRuntimeExternalStorageOption | undefined,
  ): Promise<RelayedWorkerReply> {
    let presence: RuntimePresenceLease;
    try {
      presence = await RuntimePresenceLease.acquire({
        runtimeInstanceId: boot.runtimeInstanceId,
        runtimeIncarnation: boot.runtimeIncarnation,
        agentBootId: this.#agentBootId,
        allowShell: this.#config.allowShell,
        canonicalRoot,
      });
    } catch {
      return this.#jsonReply(
        409,
        { error: 'Runtime is already active on this device.' },
        'runtime_already_active',
      );
    }

    if (this.#stopped) {
      await presence.close().catch(() => {});
      return this.#jsonReply(
        503,
        { error: 'Personal worker is stopping.', code: 'worker_stopping' },
        'worker_stopping',
      );
    }

    let handle: ManagedRuntimeAttestationWorkerHandle;
    try {
      handle = await startManagedRuntimeAttestationWorker(
        boot,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          disableShell: !this.#config.allowShell,
          createUserShellEnvironment: () =>
            createPersonalCommandEnvironment(
              canonicalRoot,
              this.#config.allowedRoots,
            ),
          ...(externalStorage ? { externalStorage } : {}),
        },
      );
    } catch {
      await presence.close().catch(() => {});
      return this.#jsonReply(
        500,
        { error: 'Failed to start local Managed Runtime worker.' },
        'personal_worker_provision_failed',
      );
    }

    if (this.#stopped) {
      await handle.close().catch(() => {});
      await presence.close().catch(() => {});
      return this.#jsonReply(
        503,
        { error: 'Personal worker is stopping.', code: 'worker_stopping' },
        'worker_stopping',
      );
    }

    presence.publishRuntimeUrl(handle.ready.url);
    const record: ManagedLocalRuntime = {
      filesStorageId:
        boot.isolationClass === 'session' &&
        boot.capabilityDigest === WORKSPACE_CAPABILITY_DIGEST
          ? boot.storageId
          : undefined,
      runtimeInstanceId: boot.runtimeInstanceId,
      runtimeIncarnation: boot.runtimeIncarnation,
      leaseId: boot.leaseId,
      canonicalRoot,
      allowShell: this.#config.allowShell,
      handle,
      presence,
    };
    presence.setStopHandler(
      async () => {
        if (record.retireTimer) {
          clearTimeout(record.retireTimer);
          record.retireTimer = undefined;
        }
        if (this.#runtimes.get(boot.runtimeInstanceId) === record) {
          this.#runtimes.delete(boot.runtimeInstanceId);
        }
        try {
          await handle.close();
          return { stopped: true };
        } catch {
          this.#notifyIfDrained();
          return { stopped: false, reason: 'runtime_close_failed' };
        }
      },
      () => {
        this.#notifyIfDrained();
      },
    );
    presence.setRetireDrainedHandler(() => {
      this.#scheduleDrainedRuntimeRetirement(boot.runtimeInstanceId);
    });
    this.#runtimes.set(boot.runtimeInstanceId, record);

    return this.#jsonReply(200, handle.ready);
  }

  async #handleObserve(req: RelayedWorkerRequest): Promise<RelayedWorkerReply> {
    const body = parseJsonObject(req.body);
    const runtimeInstanceId =
      typeof body?.['runtimeInstanceId'] === 'string'
        ? body['runtimeInstanceId'].trim()
        : '';
    if (!runtimeInstanceId) {
      return this.#jsonReply(
        400,
        { error: 'runtimeInstanceId is required.' },
        'invalid_observe_request',
      );
    }

    const local = this.#runtimes.get(runtimeInstanceId);
    if (local) {
      return this.#jsonReply(200, {
        state: 'alive',
        runtimeInstanceId: local.runtimeInstanceId,
        runtimeIncarnation: local.runtimeIncarnation,
      });
    }

    const probed = await probeRuntimePresence(runtimeInstanceId);
    if (probed.state === 'alive') {
      return this.#jsonReply(200, {
        state: 'alive',
        runtimeInstanceId,
        ...(probed.runtimeIncarnation
          ? { runtimeIncarnation: probed.runtimeIncarnation }
          : {}),
      });
    }
    if (probed.state === 'absent') {
      return this.#jsonReply(200, {
        state: 'absent',
        runtimeInstanceId,
      });
    }
    return this.#jsonReply(200, {
      state: 'unknown',
      runtimeInstanceId,
      reason: probed.reason,
    });
  }

  async #handleStop(req: RelayedWorkerRequest): Promise<RelayedWorkerReply> {
    const body = parseJsonObject(req.body);
    const runtimeInstanceId =
      typeof body?.['runtimeInstanceId'] === 'string'
        ? body['runtimeInstanceId'].trim()
        : '';
    if (!runtimeInstanceId) {
      return this.#jsonReply(
        400,
        { error: 'runtimeInstanceId is required.' },
        'invalid_stop_request',
      );
    }

    const pendingRemoteTimer = this.#remoteRetireTimers.get(runtimeInstanceId);
    if (pendingRemoteTimer) {
      clearTimeout(pendingRemoteTimer);
      this.#remoteRetireTimers.delete(runtimeInstanceId);
    }

    const local = this.#runtimes.get(runtimeInstanceId);
    if (local) {
      if (local.retireTimer) {
        clearTimeout(local.retireTimer);
        local.retireTimer = undefined;
      }
      this.#runtimes.delete(runtimeInstanceId);
      try {
        await local.handle.close();
      } finally {
        await local.presence.close().catch(() => {});
        this.#notifyIfDrained();
      }
      return this.#jsonReply(200, { stopped: true, runtimeInstanceId });
    }

    const probed = await probeRuntimePresence(runtimeInstanceId);
    if (probed.state === 'absent') {
      return this.#jsonReply(200, { stopped: true, runtimeInstanceId });
    }
    if (probed.state === 'unknown') {
      return this.#jsonReply(
        503,
        {
          stopped: false,
          runtimeInstanceId,
          reason: probed.reason,
          code: 'runtime_presence_unverified',
        },
        'runtime_presence_unverified',
      );
    }

    const stopOutcome = await stopRuntimePresence(runtimeInstanceId);
    if (stopOutcome.outcome === 'stopped' || stopOutcome.outcome === 'absent') {
      return this.#jsonReply(200, { stopped: true, runtimeInstanceId });
    }
    return this.#jsonReply(
      503,
      {
        stopped: false,
        runtimeInstanceId,
        reason: stopOutcome.reason,
        code: 'runtime_presence_unverified',
      },
      'runtime_presence_unverified',
    );
  }

  async #handleRuntimeHttp(
    req: RelayedWorkerRequest,
  ): Promise<RelayedWorkerReply> {
    const normalizedRoute = validateRuntimeRoutePath(req.path);
    if (!normalizedRoute) {
      return this.#jsonReply(
        403,
        {
          error: 'Runtime route path is not allowed.',
          code: 'route_not_allowed',
        },
        'route_not_allowed',
      );
    }

    const runtimeInstanceId = getHeaderIgnoreCase(
      req.headers,
      'x-qwen-personal-runtime-instance',
    );
    if (!runtimeInstanceId) {
      return this.#jsonReply(
        400,
        {
          error: 'Missing target runtime instance header.',
          code: 'missing_runtime_instance',
        },
        'missing_runtime_instance',
      );
    }

    const target = await this.#resolveRuntimeEndpoint(runtimeInstanceId);
    if (!target) {
      return this.#jsonReply(
        404,
        { error: 'Target runtime instance was not found.' },
        'runtime_not_found',
      );
    }
    if (!isLoopbackEndpoint(target.url)) {
      return this.#jsonReply(
        403,
        { error: 'Target runtime endpoint must be loopback.' },
        'local_policy_denied',
      );
    }

    const permitted =
      PERSONAL_WORKER_BASE_RUNTIME_PATHS.has(normalizedRoute.pathname) ||
      (target.allowShell &&
        PERSONAL_WORKER_SHELL_RUNTIME_PATHS.has(normalizedRoute.pathname));
    if (!permitted) {
      return this.#jsonReply(
        403,
        {
          error: 'Route is not permitted by personal worker policy.',
          code: 'route_not_allowed',
        },
        'route_not_allowed',
      );
    }

    const method = (req.method || 'POST').trim().toUpperCase();
    if (!ALLOWED_HTTP_METHODS.has(method)) {
      return this.#jsonReply(
        405,
        { error: 'HTTP method is not permitted.', code: 'method_not_allowed' },
        'method_not_allowed',
      );
    }

    const forwardedHeaders = filterForwardedHeaders(req.headers);
    try {
      const result = await forwardLoopbackHttp(
        target.url,
        method,
        `${normalizedRoute.pathname}${normalizedRoute.search}`,
        forwardedHeaders,
        req.body,
      );
      if (
        (normalizedRoute.pathname ===
          '/internal/managed-runtime/v2/publication:stop-drained' ||
          normalizedRoute.pathname ===
            '/internal/managed-runtime/v2/stop-drained') &&
        result.status >= 200 &&
        result.status < 300
      ) {
        const parsed = parseJsonObject(result.body);
        if (parsed?.['state'] === 'drained') {
          await this.#scheduleDrainedRuntimeRetirementOrNotifyOwner(
            runtimeInstanceId,
          );
        }
      }
      return {
        connectionId: this.#connectionId,
        status: result.status,
        headers: result.headers,
        body: result.body,
      };
    } catch (error) {
      const code =
        error instanceof PersonalWorkerHttpError
          ? error.code
          : 'local_runtime_forward_failed';
      const status =
        error instanceof PersonalWorkerHttpError ? error.status : 502;
      return this.#jsonReply(
        status,
        { error: 'Failed to forward request to local runtime worker.', code },
        code,
      );
    }
  }

  async #resolveRuntimeEndpoint(
    runtimeInstanceId: string,
  ): Promise<
    { url: string; allowShell: boolean; canonicalRoot?: string } | undefined
  > {
    const local = this.#runtimes.get(runtimeInstanceId);
    if (local) {
      return {
        url: local.handle.ready.url,
        allowShell: local.allowShell && this.#config.allowShell,
        canonicalRoot: local.canonicalRoot,
      };
    }
    const probed = await probeRuntimePresence(runtimeInstanceId);
    if (probed.state === 'alive' && probed.runtimeUrl) {
      return {
        url: probed.runtimeUrl,
        allowShell: probed.allowShell === true && this.#config.allowShell,
        canonicalRoot: probed.canonicalRoot,
      };
    }
    return undefined;
  }

  async #resolveTerminalEndpoint(
    runtimeInstanceId: string,
  ): Promise<RuntimeTerminalEndpoint | undefined> {
    const target = await this.#resolveRuntimeEndpoint(runtimeInstanceId);
    if (!target) {
      return undefined;
    }
    return {
      url: target.url,
      allowShell: target.allowShell,
      canonicalRoot: target.canonicalRoot,
      denied: !target.allowShell,
    };
  }

  async #scheduleDrainedRuntimeRetirementOrNotifyOwner(
    runtimeInstanceId: string,
  ): Promise<void> {
    if (this.#runtimes.has(runtimeInstanceId)) {
      this.#scheduleDrainedRuntimeRetirement(runtimeInstanceId);
      return;
    }
    const outcome = await retireDrainedRuntimePresence(runtimeInstanceId);
    if (outcome.outcome === 'scheduled' || outcome.outcome === 'absent') {
      return;
    }
    this.#armRemoteRetireRetry(
      runtimeInstanceId,
      1,
      this.#drainedRuntimeRetireMs,
      outcome.outcome === 'unsupported',
      formatRemoteRetireOutcome(outcome),
    );
  }

  #armRemoteRetireRetry(
    runtimeInstanceId: string,
    attempt: number,
    delayMs: number,
    legacyPeer: boolean,
    lastOutcome: string,
  ): void {
    if (this.#stopped || this.#remoteRetireTimers.has(runtimeInstanceId)) {
      return;
    }
    if (attempt > MAX_REMOTE_RETIRE_ATTEMPTS) {
      this.#onLog(
        `Personal worker gave up retiring drained runtime ${runtimeInstanceId} after ${MAX_REMOTE_RETIRE_ATTEMPTS} attempts (last outcome: ${lastOutcome}).`,
      );
      return;
    }
    const timer = setTimeout(() => {
      this.#remoteRetireTimers.delete(runtimeInstanceId);
      if (this.#stopped) {
        return;
      }
      void this.#attemptRemoteRetire(
        runtimeInstanceId,
        attempt,
        delayMs,
        legacyPeer,
      ).catch((error) => {
        const message =
          error instanceof Error ? error.message : 'unknown error';
        this.#onLog(
          `Personal worker remote retirement attempt ${attempt} for ${runtimeInstanceId} failed unexpectedly: ${message}`,
        );
        this.#armRemoteRetireRetry(
          runtimeInstanceId,
          attempt + 1,
          Math.min(delayMs * 2, MAX_REMOTE_RETIRE_BACKOFF_MS),
          legacyPeer,
          `error:${message}`,
        );
      });
    }, delayMs);
    timer.unref?.();
    this.#remoteRetireTimers.set(runtimeInstanceId, timer);
  }

  async #attemptRemoteRetire(
    runtimeInstanceId: string,
    attempt: number,
    delayMs: number,
    legacyPeer: boolean,
  ): Promise<void> {
    const rearm = (lastOutcome: string, nextLegacy = legacyPeer): void => {
      this.#armRemoteRetireRetry(
        runtimeInstanceId,
        attempt + 1,
        Math.min(delayMs * 2, MAX_REMOTE_RETIRE_BACKOFF_MS),
        nextLegacy,
        lastOutcome,
      );
    };
    if (!legacyPeer) {
      const retireOutcome =
        await retireDrainedRuntimePresence(runtimeInstanceId);
      if (
        retireOutcome.outcome === 'scheduled' ||
        retireOutcome.outcome === 'absent'
      ) {
        return;
      }
      const retireLabel = formatRemoteRetireOutcome(retireOutcome);
      if (retireOutcome.outcome === 'unsupported') {
        const stopOutcome = await stopRuntimePresence(runtimeInstanceId);
        if (
          stopOutcome.outcome === 'stopped' ||
          stopOutcome.outcome === 'absent'
        ) {
          return;
        }
        rearm(
          `${retireLabel}, stop=${formatRemoteRetireOutcome(stopOutcome)}`,
          true,
        );
        return;
      }
      rearm(retireLabel, false);
      return;
    }
    const stopOutcome = await stopRuntimePresence(runtimeInstanceId);
    if (stopOutcome.outcome === 'stopped' || stopOutcome.outcome === 'absent') {
      return;
    }
    rearm(formatRemoteRetireOutcome(stopOutcome), true);
  }

  #scheduleDrainedRuntimeRetirement(runtimeInstanceId: string): void {
    const record = this.#runtimes.get(runtimeInstanceId);
    if (!record || record.retireTimer) {
      return;
    }
    // worker-gateway marks the lease STOPPED after a 2xx stop-drained without
    // sending a separate STOP control frame; retire the local worker after a
    // short grace window so immediate idempotent retries succeed while ensuring
    // listeners, presence sockets, and tmpdir spools are reclaimed.
    record.retireTimer = setTimeout(() => {
      record.retireTimer = undefined;
      if (this.#runtimes.get(runtimeInstanceId) !== record) {
        return;
      }
      this.#runtimes.delete(runtimeInstanceId);
      void record.handle
        .close()
        .catch(() => {})
        .finally(async () => {
          await record.presence.close().catch(() => {});
          this.#notifyIfDrained();
        });
    }, this.#drainedRuntimeRetireMs);
    record.retireTimer.unref?.();
  }

  #notifyIfDrained(): void {
    if (this.#runtimes.size === 0 && this.#runtimesDrainedWaiter) {
      const resolve = this.#runtimesDrainedWaiter;
      this.#runtimesDrainedWaiter = undefined;
      resolve();
    }
  }

  async #waitUntilRuntimesDrained(signal: AbortSignal): Promise<void> {
    if (this.#runtimes.size === 0 || signal.aborted) {
      return;
    }
    await new Promise<void>((resolve) => {
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        if (deadlineTimer) {
          clearTimeout(deadlineTimer);
          deadlineTimer = undefined;
        }
        signal.removeEventListener('abort', done);
        if (this.#runtimesDrainedWaiter === done) {
          this.#runtimesDrainedWaiter = undefined;
        }
        resolve();
      };
      this.#runtimesDrainedWaiter = done;
      signal.addEventListener('abort', done, { once: true });
      if (this.#replacedDrainTimeoutMs > 0) {
        deadlineTimer = setTimeout(() => {
          this.#onLog(
            `Replaced personal worker drain timed out after ${this.#replacedDrainTimeoutMs}ms; retiring remaining local runtimes.`,
          );
          done();
        }, this.#replacedDrainTimeoutMs);
        deadlineTimer.unref?.();
      }
      if (this.#runtimes.size === 0) {
        done();
      }
    });
  }

  #jsonReply(
    status: number,
    payload: unknown,
    errorCode?: string,
  ): RelayedWorkerReply {
    return {
      connectionId: this.#connectionId,
      status,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      },
      body: JSON.stringify(payload),
      ...(errorCode ? { errorCode } : {}),
    };
  }
}

function isCanonicalVirtualPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 2048 &&
    value.startsWith('/') &&
    value !== '/' &&
    path.posix.normalize(value) === value &&
    value
      .slice(1)
      .split('/')
      .every(
        (part) =>
          EXTERNAL_STORAGE_IDENTIFIER.test(part) &&
          part !== '.' &&
          part !== '..',
      )
  );
}

function parseProvisionExternalStorage(
  value: unknown,
): ManagedRuntimeExternalStorageOption | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  if (
    keys.join(',') !==
    'aliasPath,kind,mountRoot,physicalKey,registrationRevision'
  ) {
    return undefined;
  }
  if (
    obj['kind'] !== 'external' ||
    typeof obj['physicalKey'] !== 'string' ||
    !EXTERNAL_STORAGE_IDENTIFIER.test(obj['physicalKey']) ||
    !isCanonicalVirtualPath(obj['aliasPath']) ||
    !isCanonicalVirtualPath(obj['mountRoot']) ||
    typeof obj['registrationRevision'] !== 'number' ||
    !Number.isSafeInteger(obj['registrationRevision']) ||
    obj['registrationRevision'] < 1
  ) {
    return undefined;
  }
  return Object.freeze({
    kind: 'external',
    physicalKey: obj['physicalKey'],
    aliasPath: obj['aliasPath'],
    mountRoot: obj['mountRoot'],
    registrationRevision: obj['registrationRevision'],
  });
}

function validateRuntimeRoutePath(
  rawPath: unknown,
): { pathname: string; search: string } | null {
  if (
    typeof rawPath !== 'string' ||
    rawPath.length === 0 ||
    rawPath.length > MAX_ROUTE_PATH_LENGTH ||
    !rawPath.startsWith('/') ||
    rawPath.startsWith('//') ||
    hasControlChars(rawPath)
  ) {
    return null;
  }
  const queryIndex = rawPath.indexOf('?');
  const rawPathname = queryIndex >= 0 ? rawPath.slice(0, queryIndex) : rawPath;
  if (
    rawPathname.includes('\\') ||
    rawPathname.includes('//') ||
    rawPathname.includes('#') ||
    rawPathname.includes(';') ||
    /\s/.test(rawPathname) ||
    /%2e|%2f|%5c|%00/i.test(rawPathname)
  ) {
    return null;
  }
  const segments = rawPathname.split('/');
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawPath, 'http://localhost');
  } catch {
    return null;
  }
  if (parsed.origin !== 'http://localhost' || parsed.pathname !== rawPathname) {
    return null;
  }
  return { pathname: parsed.pathname, search: parsed.search };
}

function extractPathname(rawPath: unknown): string {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/')) {
    return '';
  }
  try {
    return new URL(rawPath, 'http://localhost').pathname;
  } catch {
    return '';
  }
}

function parseJsonObject(
  raw: string | undefined,
): Record<string, unknown> | null {
  if (!raw || raw.trim().length === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through.
  }
  return null;
}

function getHeaderIgnoreCase(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) {
    return undefined;
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === 'string' && v.trim()) {
      return v.trim();
    }
  }
  return undefined;
}

function filterForwardedHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) {
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value !== 'string') {
      continue;
    }
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) {
      continue;
    }
    if (hasControlChars(key) || hasControlChars(value)) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

function isLoopbackEndpoint(endpoint: string): boolean {
  try {
    const parsed = new URL(endpoint);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      isLoopbackHost(parsed.hostname)
    );
  } catch {
    return false;
  }
}

async function readJsonOrThrow<T>(response: Response): Promise<T> {
  const text = await response.text();
  let parsed: Record<string, unknown> | undefined;
  if (text.trim().length > 0) {
    try {
      const candidate: unknown = JSON.parse(text);
      if (
        candidate &&
        typeof candidate === 'object' &&
        !Array.isArray(candidate)
      ) {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      // Ignore malformed JSON on error paths.
    }
  }
  if (!response.ok) {
    const errorObj =
      parsed &&
      typeof parsed['error'] === 'object' &&
      parsed['error'] !== null &&
      !Array.isArray(parsed['error'])
        ? (parsed['error'] as Record<string, unknown>)
        : undefined;
    const code =
      typeof errorObj?.['code'] === 'string'
        ? errorObj['code']
        : typeof parsed?.['code'] === 'string'
          ? parsed['code']
          : `http_${response.status}`;
    const message =
      typeof errorObj?.['message'] === 'string'
        ? errorObj['message']
        : typeof parsed?.['message'] === 'string'
          ? parsed['message']
          : `Worker gateway returned HTTP ${response.status}.`;
    throw new PersonalWorkerHttpError(response.status, code, message);
  }
  return (parsed ?? {}) as T;
}

async function forwardLoopbackHttp(
  endpoint: string,
  method: string,
  routePath: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  const url = new URL(routePath, endpoint);
  const bodyBuffer = body !== undefined ? Buffer.from(body, 'utf8') : undefined;
  const reqHeaders: Record<string, string> = { ...headers };
  if (bodyBuffer) {
    reqHeaders['Content-Length'] = String(bodyBuffer.byteLength);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (result: {
      status: number;
      headers: Record<string, string>;
      body: string;
    }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const finishReject = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const req = http.request(url, { method, headers: reqHeaders }, (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer) => {
        total += chunk.byteLength;
        if (total > MAX_FORWARD_RESPONSE_BYTES) {
          res.destroy();
          req.destroy();
          finishReject(
            new PersonalWorkerHttpError(
              502,
              'response_too_large',
              'Local runtime HTTP response exceeded size limit.',
            ),
          );
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const outHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (STRIPPED_RESPONSE_HEADERS.has(k.toLowerCase())) {
            continue;
          }
          if (typeof v === 'string') {
            outHeaders[k] = v;
          } else if (Array.isArray(v) && v.length > 0) {
            outHeaders[k] = v.join(', ');
          }
        }
        finishResolve({
          status: res.statusCode ?? 502,
          headers: outHeaders,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
      res.on('aborted', () => {
        finishReject(new Error('Local runtime HTTP response aborted.'));
      });
      res.on('error', (error) => {
        finishReject(error);
      });
    });
    req.setTimeout(FORWARD_HTTP_TIMEOUT_MS, () => {
      req.destroy(new Error('Local runtime HTTP request timed out.'));
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      finishReject(
        new Error('Protocol upgrades are not permitted over RUNTIME_HTTP.'),
      );
    });
    req.on('error', (error) => {
      finishReject(error);
    });
    req.on('close', () => {
      if (!settled) {
        finishReject(
          new Error('Local runtime HTTP connection closed unexpectedly.'),
        );
      }
    });
    if (bodyBuffer) {
      req.write(bodyBuffer);
    }
    req.end();
  });
}

function withJitter(baseMs: number): number {
  const spread = Math.floor(baseMs * 0.25);
  if (spread <= 0) {
    return baseMs;
  }
  return baseMs + Math.floor(Math.random() * spread);
}

function formatRemoteRetireOutcome(
  outcome:
    | {
        readonly outcome: 'scheduled' | 'absent' | 'unsupported';
      }
    | { readonly outcome: 'failed' | 'unverified'; readonly reason: string }
    | { readonly outcome: 'stopped'; readonly reason?: string },
): string {
  return 'reason' in outcome && outcome.reason
    ? `${outcome.outcome}:${outcome.reason}`
    : outcome.outcome;
}

async function sleepResolvingOnAbort(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted || ms <= 0) {
    return;
  }
  try {
    await delay(ms, signal);
  } catch {
    // Core `delay` rejects on abort; resolve cleanly so the reconnect loop
    // exits through `finally { await this.stop() }` and signal exit codes stay
    // 130/143 instead of surfacing a retry error.
  }
}
