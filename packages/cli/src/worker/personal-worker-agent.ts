/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import {
  parseManagedContextBoot,
  type ManagedContextBoot,
} from '../serve/managed-context-envelope.js';
import {
  startManagedRuntimeAttestationWorker,
  type ManagedRuntimeAttestationWorkerHandle,
} from '../serve/managed-runtime-attestation-worker.js';
import {
  PERSONAL_WORKER_BASE_RUNTIME_PATHS,
  PERSONAL_WORKER_SHELL_RUNTIME_PATHS,
} from '../serve/managed-runtime-worker-routes.js';
import {
  MEASURED_WORKSPACE_CAPABILITY_DIGEST,
  RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CAPABILITY_DIGEST,
} from '../serve/managed-workspace-activation.js';
import { RemoteShellResultPublisher } from '../serve/remote-shell-result-publication.js';
import {
  assertPersonalWorkerShellTransportSecure,
  evaluateDirectoryAccess,
  type PersonalWorkerConfig,
} from './personal-worker-policy.js';
import {
  probeRuntimePresence,
  RuntimePresenceLease,
  stopRuntimePresence,
  type RuntimePresenceStopOutcome,
} from './personal-worker-runtime-presence.js';
import {
  runPersonalWorkerStreamSession,
  type RuntimeTerminalEndpoint,
} from './personal-worker-stream.js';

export const PERSONAL_WORKER_PROTOCOL_VERSION = 1;
const MAX_FORWARD_RESPONSE_BYTES = 2 * 1024 * 1024;
const FORWARD_HTTP_TIMEOUT_MS = 30_000;
const WS_FALLBACK_POLL_ROUNDS = 3;
const FILES_ONLY_CAPABILITY_DIGESTS = new Set<string>([
  WORKSPACE_CAPABILITY_DIGEST,
  MEASURED_WORKSPACE_CAPABILITY_DIGEST,
  RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
]);
const SHELL_TOOL_NAMES = new Set([
  'run_shell_command',
  'shell',
  'bash',
  'command',
  'monitor',
  'managed_automation_gate',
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

export interface PairingStartResponse {
  pairingId: string;
  deviceCode: string;
  userCode: string;
  verificationPath: string;
  pollIntervalSeconds: number;
  expiresAt: number;
}

export interface PairingPollResponse {
  status: 'pending' | 'approved' | 'denied' | 'expired';
  nodeId?: string;
  deviceToken?: string;
  displayName?: string;
  expiresAt: number;
}

export interface EnrollResponse {
  nodeId: string;
  deviceToken: string;
  displayName: string;
}

export interface RelayedWorkerRequest {
  requestId: string;
  kind:
    | 'RUNTIME_HTTP'
    | 'PROVISION'
    | 'OBSERVE'
    | 'PROBE_DIR'
    | 'REGISTER_STORAGE';
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
  bindingId?: string;
  runtimeGeneration?: number;
  expiresAt?: number;
}

export interface RelayedWorkerReply {
  connectionId: string;
  status: number;
  headers: Record<string, string>;
  body?: string;
  errorCode?: string;
}

export class PersonalWorkerHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'PersonalWorkerHttpError';
    this.status = status;
    this.code = code;
  }
}

export class PersonalWorkerApiClient {
  readonly #serverUrl: string;
  readonly #fetchImpl: typeof fetch;

  constructor(serverUrl: string, fetchImpl: typeof fetch = fetch) {
    this.#serverUrl = serverUrl.replace(/\/+$/, '');
    this.#fetchImpl = fetchImpl;
  }

  async startPairing(params: {
    displayName: string;
    platform: string;
    clientVersion: string;
    protocolVersion?: number;
  }): Promise<PairingStartResponse> {
    return this.#postJson<PairingStartResponse>('/v1/worker/v1/pairing/start', {
      displayName: params.displayName,
      platform: params.platform,
      clientVersion: params.clientVersion,
      protocolVersion:
        params.protocolVersion ?? PERSONAL_WORKER_PROTOCOL_VERSION,
    });
  }

  async pollPairing(deviceCode: string): Promise<PairingPollResponse> {
    return this.#postJson<PairingPollResponse>('/v1/worker/v1/pairing/poll', {
      deviceCode,
    });
  }

  async enrollWithToken(params: {
    enrollmentToken: string;
    displayName: string;
    platform: string;
    clientVersion: string;
    protocolVersion?: number;
  }): Promise<EnrollResponse> {
    return this.#postJson<EnrollResponse>('/v1/worker/v1/enroll', {
      enrollmentToken: params.enrollmentToken,
      displayName: params.displayName,
      platform: params.platform,
      clientVersion: params.clientVersion,
      protocolVersion:
        params.protocolVersion ?? PERSONAL_WORKER_PROTOCOL_VERSION,
    });
  }

  async poll(
    deviceToken: string,
    body: {
      connectionId: string;
      agentBootId: string;
      hostBootId?: string;
      protocolVersion: number;
      clientVersion: string;
      platform: string;
      capabilities: string[];
      allowedRoots: string[];
      maxItems: number;
      waitMillis: number;
    },
    signal?: AbortSignal,
  ): Promise<{ nodeId: string; requests: RelayedWorkerRequest[] }> {
    return this.#postJson('/v1/worker/v1/poll', body, deviceToken, signal);
  }

  async reply(
    deviceToken: string,
    requestId: string,
    payload: RelayedWorkerReply,
  ): Promise<{ accepted: boolean; requestId: string }> {
    return this.#postJson(
      `/v1/worker/v1/requests/${encodeURIComponent(requestId)}:reply`,
      payload,
      deviceToken,
    );
  }

  async #postJson<T>(
    routePath: string,
    body: unknown,
    bearerToken?: string,
    signal?: AbortSignal,
  ): Promise<T> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (bearerToken) {
      headers['Authorization'] = `Bearer ${bearerToken}`;
    }
    const response = await this.#fetchImpl(`${this.#serverUrl}${routePath}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
    const text = await response.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
    }
    if (!response.ok) {
      const errorObj =
        parsed['error'] && typeof parsed['error'] === 'object'
          ? (parsed['error'] as Record<string, unknown>)
          : parsed;
      const code =
        typeof errorObj['code'] === 'string'
          ? errorObj['code']
          : `http_${response.status}`;
      const message =
        typeof errorObj['message'] === 'string'
          ? errorObj['message']
          : `Request to ${routePath} failed with HTTP ${response.status}`;
      throw new PersonalWorkerHttpError(response.status, code, message);
    }
    return parsed as T;
  }
}

interface LiveRuntimeEntry {
  runtimeInstanceId: string;
  runtimeIncarnation: string;
  canonicalRoot: string;
  handle: ManagedRuntimeAttestationWorkerHandle;
  presence: RuntimePresenceLease;
}

export type PersonalWorkerTransportMode = 'auto' | 'ws' | 'http';

export interface PersonalWorkerAgentOptions {
  config: PersonalWorkerConfig;
  clientVersion: string;
  pollWaitMillis?: number;
  transport?: PersonalWorkerTransportMode;
  fetchImpl?: typeof fetch;
  onLog?: (message: string) => void;
}

export class PersonalWorkerAgent {
  readonly #config: PersonalWorkerConfig;
  readonly #clientVersion: string;
  readonly #pollWaitMillis: number;
  readonly #transport: PersonalWorkerTransportMode;
  readonly #api: PersonalWorkerApiClient;
  readonly #onLog: (message: string) => void;
  readonly #agentBootId = `pwboot_${randomUUID()}`;
  #connectionId = `pwconn_${randomUUID()}`;
  readonly #runtimes = new Map<string, LiveRuntimeEntry>();

  constructor(options: PersonalWorkerAgentOptions) {
    assertPersonalWorkerShellTransportSecure(
      options.config.serverUrl,
      options.config.allowShell,
    );
    this.#config = options.config;
    this.#clientVersion = options.clientVersion;
    this.#pollWaitMillis = options.pollWaitMillis ?? 20_000;
    this.#transport = options.transport ?? 'auto';
    this.#api = new PersonalWorkerApiClient(
      options.config.serverUrl,
      options.fetchImpl,
    );
    this.#onLog = options.onLog ?? (() => {});
  }

  get connectionId(): string {
    return this.#connectionId;
  }

  get agentBootId(): string {
    return this.#agentBootId;
  }

  capabilities(streamActive = false): string[] {
    if (!this.#config.allowShell) {
      return ['files/1'];
    }
    return streamActive
      ? ['files/1', 'fg-shell/1', 'bg-shell/1', 'terminal/1']
      : ['files/1', 'fg-shell/1', 'bg-shell/1'];
  }

  async runOnce(signal?: AbortSignal): Promise<number> {
    const batch = await this.#api.poll(
      this.#config.deviceToken,
      {
        connectionId: this.#connectionId,
        agentBootId: this.#agentBootId,
        hostBootId: `${os.hostname()}:${os.platform()}`,
        protocolVersion: PERSONAL_WORKER_PROTOCOL_VERSION,
        clientVersion: this.#clientVersion,
        platform: process.platform,
        capabilities: this.capabilities(false),
        allowedRoots: this.#config.allowedRoots,
        maxItems: 4,
        waitMillis: this.#pollWaitMillis,
      },
      signal,
    );
    for (const req of batch.requests) {
      const reply = await this.handleRequest(req);
      await this.#api.reply(this.#config.deviceToken, req.requestId, reply);
    }
    return batch.requests.length;
  }

  async start(signal?: AbortSignal): Promise<void> {
    let backoffMs = 1_000;
    let fallbackPollRoundsRemaining = 0;
    this.#onLog(
      `Personal worker "${this.#config.displayName}" (${this.#config.nodeId}) connecting outbound to ${this.#config.serverUrl} (transport=${this.#transport})`,
    );
    while (!signal?.aborted) {
      try {
        const useWs =
          this.#transport === 'ws' ||
          (this.#transport === 'auto' && fallbackPollRoundsRemaining === 0);
        if (useWs) {
          this.#connectionId = `conn_${randomUUID().slice(0, 12)}`;
          const wsResult = await runPersonalWorkerStreamSession({
            config: this.#config,
            connectionId: this.#connectionId,
            agentBootId: this.#agentBootId,
            clientVersion: this.#clientVersion,
            capabilities: this.capabilities(true),
            handleRequest: (req) => this.handleRequest(req),
            getRuntimeEndpoint: (id) => this.#resolveRuntimeEndpoint(id),
            onLog: this.#onLog,
            signal,
          });
          if (wsResult.welcomed) {
            backoffMs = 1_000;
          }
          if (signal?.aborted) {
            break;
          }
          if (wsResult.outcome === 'replaced') {
            this.#onLog(
              `WSS stream replaced by another worker (${wsResult.reason}); preserving ${this.#runtimes.size} local runtime(s) without reconnecting`,
            );
            while (!signal?.aborted && this.#runtimes.size > 0) {
              await sleep(100, signal);
            }
            break;
          }
          if (wsResult.outcome === 'fallback' && this.#transport === 'auto') {
            this.#onLog(
              `WSS stream unavailable (${wsResult.reason}); falling back to HTTPS long-poll`,
            );
            fallbackPollRoundsRemaining = WS_FALLBACK_POLL_ROUNDS;
            continue;
          }
          this.#onLog(
            `WSS stream ended (${wsResult.outcome}: ${wsResult.reason}); reconnecting in ${backoffMs}ms`,
          );
          await sleep(backoffMs, signal);
          backoffMs = Math.min(backoffMs * 2, 30_000);
          continue;
        }
        await this.runOnce(signal);
        if (fallbackPollRoundsRemaining > 0) {
          fallbackPollRoundsRemaining--;
        }
        backoffMs = 1_000;
      } catch (error) {
        if (signal?.aborted) {
          break;
        }
        if (
          error instanceof PersonalWorkerHttpError &&
          (error.status === 401 || error.status === 426)
        ) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        this.#onLog(`Connection error (${detail}); retrying in ${backoffMs}ms`);
        await sleep(backoffMs, signal);
        backoffMs = Math.min(backoffMs * 2, 30_000);
      }
    }
  }

  async handleRequest(req: RelayedWorkerRequest): Promise<RelayedWorkerReply> {
    if (this.#requestExpired(req)) {
      return this.#expiredRequestReply();
    }
    try {
      switch (req.kind) {
        case 'PROBE_DIR':
          return await this.#handleProbeDirectory(req);
        case 'REGISTER_STORAGE':
          return await this.#handleRegisterStorage(req);
        case 'PROVISION':
          return await this.#handleProvision(req);
        case 'OBSERVE':
          return await this.#handleObserveOrStop(req);
        case 'RUNTIME_HTTP':
          return await this.#handleRuntimeHttp(req);
        default:
          return this.#jsonReply(
            400,
            { code: 'unsupported_kind', error: `Unknown kind: ${req.kind}` },
            'unsupported_kind',
          );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return this.#jsonReply(
        500,
        { code: 'personal_worker_internal_error', error: message },
        'personal_worker_internal_error',
      );
    }
  }

  async close(): Promise<void> {
    const closing = [...this.#runtimes.values()];
    this.#runtimes.clear();
    await Promise.allSettled(
      closing.map(async (entry) => {
        try {
          await entry.handle.close();
        } finally {
          await entry.presence.close();
        }
      }),
    );
  }

  async #handleProbeDirectory(
    req: RelayedWorkerRequest,
  ): Promise<RelayedWorkerReply> {
    const payload = parseJsonRecord(req.body);
    const target = typeof payload['path'] === 'string' ? payload['path'] : '';
    const result = await evaluateDirectoryAccess(
      target,
      this.#config.allowedRoots,
    );
    return this.#jsonReply(200, result);
  }

  async #handleRegisterStorage(
    req: RelayedWorkerRequest,
  ): Promise<RelayedWorkerReply> {
    const payload = parseJsonRecord(req.body);
    const target = typeof payload['path'] === 'string' ? payload['path'] : '';
    const access = await evaluateDirectoryAccess(
      target,
      this.#config.allowedRoots,
    );
    if (!access.allowed || !access.canonicalPath) {
      return this.#jsonReply(
        403,
        {
          allowed: false,
          reason: access.reason ?? 'outside_allowed_roots',
        },
        'local_policy_denied',
      );
    }
    const markerId = createHash('sha256')
      .update(`${this.#config.nodeId}:${access.canonicalPath}`)
      .digest('hex')
      .slice(0, 32);
    return this.#jsonReply(200, {
      allowed: true,
      canonicalRoot: access.canonicalPath,
      markerId,
    });
  }

  async #handleProvision(
    req: RelayedWorkerRequest,
  ): Promise<RelayedWorkerReply> {
    const payload = parseJsonRecord(req.body);
    const canonicalRoot =
      typeof payload['canonicalRoot'] === 'string'
        ? payload['canonicalRoot']
        : '';
    const access = await evaluateDirectoryAccess(
      canonicalRoot,
      this.#config.allowedRoots,
    );
    if (!access.allowed || !access.canonicalPath) {
      return this.#jsonReply(
        403,
        {
          code: 'local_policy_denied',
          error: 'Requested root is not permitted by local worker policy.',
        },
        'local_policy_denied',
      );
    }
    const bootRaw = payload['boot'];
    let parsedBoot: ManagedContextBoot;
    try {
      parsedBoot = parseManagedContextBoot(bootRaw);
    } catch {
      return this.#jsonReply(
        400,
        {
          code: 'invalid_boot_document',
          error: 'Invalid managed-context boot document.',
        },
        'invalid_boot_document',
      );
    }
    if (parsedBoot.mountRoot !== access.canonicalPath) {
      return this.#jsonReply(
        403,
        {
          code: 'local_policy_denied',
          error: 'Boot mountRoot does not match authorized canonicalRoot.',
        },
        'local_policy_denied',
      );
    }
    if (parsedBoot.managedExtensions !== undefined) {
      return this.#jsonReply(
        403,
        {
          code: 'local_policy_denied',
          error: 'Managed extensions are not permitted on personal workers.',
        },
        'local_policy_denied',
      );
    }
    if (
      !this.#config.allowShell &&
      !FILES_ONLY_CAPABILITY_DIGESTS.has(parsedBoot.capabilityDigest)
    ) {
      return this.#jsonReply(
        403,
        {
          code: 'local_policy_denied',
          error:
            'Shell or terminal capability is disabled by local worker policy.',
        },
        'local_policy_denied',
      );
    }
    const existing = this.#runtimes.get(parsedBoot.runtimeInstanceId);
    if (existing) {
      return this.#jsonReply(200, existing.handle.ready);
    }
    let presence: RuntimePresenceLease;
    try {
      presence = await RuntimePresenceLease.acquire({
        runtimeInstanceId: parsedBoot.runtimeInstanceId,
        runtimeIncarnation: parsedBoot.runtimeIncarnation,
        agentBootId: this.#agentBootId,
        allowShell: this.#config.allowShell,
        canonicalRoot: access.canonicalPath,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return this.#jsonReply(
        409,
        { code: 'runtime_instance_not_available', error: message },
        'runtime_instance_not_available',
      );
    }
    const publicationPublisher = new RemoteShellResultPublisher({
      publicBaseUrl: this.#config.serverUrl,
      bearerToken: this.#config.deviceToken,
    });
    let handle: ManagedRuntimeAttestationWorkerHandle;
    try {
      handle = await startManagedRuntimeAttestationWorker(
        parsedBoot,
        publicationPublisher,
        undefined,
        undefined,
        undefined,
        { disableShell: !this.#config.allowShell },
      );
    } catch (error) {
      await presence.close();
      throw error;
    }
    this.#runtimes.set(parsedBoot.runtimeInstanceId, {
      runtimeInstanceId: parsedBoot.runtimeInstanceId,
      runtimeIncarnation: parsedBoot.runtimeIncarnation,
      canonicalRoot: access.canonicalPath,
      handle,
      presence,
    });
    presence.setStopHandler(async (): Promise<RuntimePresenceStopOutcome> => {
      const entry = this.#runtimes.get(parsedBoot.runtimeInstanceId);
      if (!entry) {
        return { stopped: false, reason: 'runtime_not_found' };
      }
      try {
        await entry.handle.close();
      } catch {
        return { stopped: false, reason: 'runtime_close_failed' };
      }
      this.#runtimes.delete(parsedBoot.runtimeInstanceId);
      return { stopped: true };
    });
    presence.publishRuntimeUrl(handle.ready.url);
    return this.#jsonReply(200, handle.ready);
  }

  async #handleObserveOrStop(
    req: RelayedWorkerRequest,
  ): Promise<RelayedWorkerReply> {
    const payload = parseJsonRecord(req.body);
    const runtimeInstanceId =
      typeof payload['runtimeInstanceId'] === 'string'
        ? payload['runtimeInstanceId']
        : '';
    const existing = this.#runtimes.get(runtimeInstanceId);
    if (req.path === '/stop') {
      if (existing) {
        await existing.handle.close();
        this.#runtimes.delete(runtimeInstanceId);
        await existing.presence.close();
        return this.#jsonReply(200, { stopped: true, runtimeInstanceId });
      }
      const observed = await probeRuntimePresence(runtimeInstanceId);
      if (observed.state === 'absent') {
        return this.#jsonReply(200, { stopped: true, runtimeInstanceId });
      }
      if (observed.state === 'alive') {
        const stopped = await stopRuntimePresence(runtimeInstanceId);
        if (stopped.outcome === 'stopped' || stopped.outcome === 'absent') {
          return this.#jsonReply(200, { stopped: true, runtimeInstanceId });
        }
        return this.#jsonReply(
          503,
          {
            code: 'runtime_presence_unverified',
            error:
              stopped.outcome === 'failed'
                ? `Runtime owner did not confirm stop (${stopped.reason}).`
                : 'Unable to confirm runtime stop on this device.',
          },
          'runtime_presence_unverified',
        );
      }
      return this.#jsonReply(
        503,
        {
          code: 'runtime_presence_unverified',
          error: 'Unable to verify runtime ownership on this device.',
        },
        'runtime_presence_unverified',
      );
    }
    if (existing) {
      return this.#jsonReply(200, {
        state: 'alive',
        runtimeInstanceId: existing.runtimeInstanceId,
        runtimeIncarnation: existing.runtimeIncarnation,
      });
    }
    const observed = await probeRuntimePresence(runtimeInstanceId);
    if (observed.state === 'alive') {
      return this.#jsonReply(200, {
        state: 'alive',
        runtimeInstanceId,
        ...(observed.runtimeIncarnation
          ? { runtimeIncarnation: observed.runtimeIncarnation }
          : {}),
      });
    }
    if (observed.state === 'absent') {
      return this.#jsonReply(200, { state: 'absent', runtimeInstanceId });
    }
    return this.#jsonReply(
      503,
      {
        code: 'runtime_presence_unverified',
        error: 'Unable to verify runtime ownership on this device.',
      },
      'runtime_presence_unverified',
    );
  }

  async #handleRuntimeHttp(
    req: RelayedWorkerRequest,
  ): Promise<RelayedWorkerReply> {
    const runtimeInstanceId = headerLookup(
      req.headers,
      'x-qwen-personal-runtime-instance',
    );
    const entry = runtimeInstanceId
      ? this.#runtimes.get(runtimeInstanceId)
      : undefined;
    let runtimeUrl: string | undefined;
    let ownerAllowShell = this.#config.allowShell;
    if (entry) {
      runtimeUrl = entry.handle.ready.url;
    } else if (runtimeInstanceId) {
      const observed = await probeRuntimePresence(runtimeInstanceId);
      if (observed.state === 'alive') {
        if (
          !observed.runtimeUrl ||
          !isLoopbackRuntimeUrl(observed.runtimeUrl)
        ) {
          return this.#jsonReply(
            503,
            {
              code: 'runtime_presence_unverified',
              error: 'Runtime owner endpoint is unavailable on this device.',
            },
            'runtime_presence_unverified',
          );
        }
        if (!observed.canonicalRoot) {
          return this.#jsonReply(
            403,
            {
              code: 'local_policy_denied',
              error:
                'Runtime workspace root could not be verified against allowedRoots.',
            },
            'local_policy_denied',
          );
        }
        const rootAccess = await evaluateDirectoryAccess(
          observed.canonicalRoot,
          this.#config.allowedRoots,
        );
        if (!rootAccess.allowed) {
          return this.#jsonReply(
            403,
            {
              code: 'local_policy_denied',
              error:
                rootAccess.reason ??
                'Runtime workspace root is outside current worker allowedRoots.',
            },
            'local_policy_denied',
          );
        }
        runtimeUrl = observed.runtimeUrl;
        ownerAllowShell = observed.allowShell === true;
      } else if (observed.state === 'unknown') {
        return this.#jsonReply(
          503,
          {
            code: 'runtime_presence_unverified',
            error: 'Unable to verify runtime ownership on this device.',
          },
          'runtime_presence_unverified',
        );
      }
    }
    if (this.#requestExpired(req)) {
      return this.#expiredRequestReply();
    }
    if (!runtimeUrl) {
      return this.#jsonReply(
        404,
        { code: 'runtime_not_found', error: 'Local runtime worker not found.' },
        'runtime_not_found',
      );
    }
    let runtimeOrigin: string | undefined;
    let resolvedRuntimeUrl: URL | undefined;
    try {
      runtimeOrigin = new URL(runtimeUrl).origin;
      resolvedRuntimeUrl = req.path.startsWith('/')
        ? new URL(req.path, runtimeUrl)
        : undefined;
    } catch {
      resolvedRuntimeUrl = undefined;
    }
    if (
      !runtimeOrigin ||
      !resolvedRuntimeUrl ||
      resolvedRuntimeUrl.origin !== runtimeOrigin
    ) {
      return this.#jsonReply(
        400,
        {
          code: 'invalid_runtime_path',
          error: 'Runtime request path must stay on the runtime origin.',
        },
        'invalid_runtime_path',
      );
    }
    const effectiveAllowShell = this.#config.allowShell && ownerAllowShell;
    if (
      !isAllowedRuntimeRoute(resolvedRuntimeUrl.pathname, effectiveAllowShell)
    ) {
      return this.#jsonReply(
        403,
        {
          code: 'local_policy_denied',
          error: 'Runtime route is not permitted by local worker policy.',
        },
        'local_policy_denied',
      );
    }
    if (!effectiveAllowShell && isShellExecutionRequest(req)) {
      return this.#jsonReply(
        403,
        {
          code: 'local_policy_denied',
          error: 'Shell execution is disabled by local worker policy.',
        },
        'local_policy_denied',
      );
    }
    const forwardedHeaders = stripHopByHopHeaders(req.headers);
    let localResponse: {
      status: number;
      headers: Record<string, string>;
      body: string;
    };
    try {
      localResponse = await forwardLoopbackHttp(
        runtimeUrl,
        req.method,
        req.path,
        forwardedHeaders,
        req.body,
      );
    } catch (error) {
      if (entry) {
        throw error;
      }
      return this.#jsonReply(
        503,
        {
          code: 'runtime_presence_unverified',
          error: 'Runtime owner is unreachable on this device.',
        },
        'runtime_presence_unverified',
      );
    }
    return {
      connectionId: this.#connectionId,
      status: localResponse.status,
      headers: localResponse.headers,
      body: localResponse.body,
    };
  }

  #resolveRuntimeEndpoint(
    runtimeInstanceId: string,
  ):
    | RuntimeTerminalEndpoint
    | undefined
    | Promise<RuntimeTerminalEndpoint | undefined> {
    const entry = this.#runtimes.get(runtimeInstanceId);
    if (entry) {
      return {
        url: entry.handle.ready.url,
        allowShell: this.#config.allowShell,
      };
    }
    if (!runtimeInstanceId) {
      return undefined;
    }
    return this.#probeRemoteRuntimeEndpoint(runtimeInstanceId);
  }

  async #probeRemoteRuntimeEndpoint(
    runtimeInstanceId: string,
  ): Promise<RuntimeTerminalEndpoint | undefined> {
    const observed = await probeRuntimePresence(runtimeInstanceId);
    if (
      observed.state !== 'alive' ||
      !observed.runtimeUrl ||
      !isLoopbackRuntimeUrl(observed.runtimeUrl)
    ) {
      return undefined;
    }
    if (!observed.canonicalRoot) {
      return { url: observed.runtimeUrl, allowShell: false, denied: true };
    }
    const rootAccess = await evaluateDirectoryAccess(
      observed.canonicalRoot,
      this.#config.allowedRoots,
    );
    if (!rootAccess.allowed) {
      return { url: observed.runtimeUrl, allowShell: false, denied: true };
    }
    return {
      url: observed.runtimeUrl,
      allowShell: observed.allowShell === true,
    };
  }

  #requestExpired(req: RelayedWorkerRequest): boolean {
    return (
      typeof req.expiresAt === 'number' &&
      req.expiresAt > 0 &&
      Date.now() >= req.expiresAt
    );
  }

  #expiredRequestReply(): RelayedWorkerReply {
    return this.#jsonReply(
      504,
      {
        code: 'personal_worker_request_expired',
        error: 'Relayed request expired before local execution started.',
      },
      'personal_worker_request_expired',
    );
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
      errorCode,
    };
  }
}

function parseJsonRecord(raw?: string): Record<string, unknown> {
  if (!raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function headerLookup(
  headers: Record<string, string>,
  targetLower: string,
): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === targetLower) {
      return value;
    }
  }
  return undefined;
}

function isAllowedRuntimeRoute(pathname: string, allowShell: boolean): boolean {
  if (PERSONAL_WORKER_BASE_RUNTIME_PATHS.has(pathname)) {
    return true;
  }
  return allowShell && PERSONAL_WORKER_SHELL_RUNTIME_PATHS.has(pathname);
}

function stripHopByHopHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const extraHop = new Set<string>();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'connection') {
      for (const token of value.split(',')) {
        const trimmed = token.trim().toLowerCase();
        if (trimmed) {
          extraHop.add(trimmed);
        }
      }
    }
  }
  const forwarded: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || extraHop.has(lower)) {
      continue;
    }
    forwarded[key] = value;
  }
  return forwarded;
}

function isShellExecutionRequest(req: RelayedWorkerRequest): boolean {
  if (req.path.includes('/user-shell')) {
    return true;
  }
  const normalizedPath = req.path.split('?')[0] ?? req.path;
  if (
    !normalizedPath.endsWith('/execute') &&
    !normalizedPath.includes('/tools/execute')
  ) {
    return false;
  }
  const payload = parseJsonRecord(req.body);
  for (const field of ['toolName', 'tool', 'name'] as const) {
    const candidate = payload[field];
    if (
      typeof candidate === 'string' &&
      SHELL_TOOL_NAMES.has(candidate.toLowerCase())
    ) {
      return true;
    }
  }
  return false;
}

function isLoopbackRuntimeUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'http:' ||
      url.username !== '' ||
      url.password !== '' ||
      (url.pathname !== '/' && url.pathname !== '') ||
      url.search !== '' ||
      url.hash !== ''
    ) {
      return false;
    }
    const host = url.hostname.toLowerCase();
    return (
      host === '127.0.0.1' ||
      host === 'localhost' ||
      host === '::1' ||
      host === '[::1]'
    );
  } catch {
    return false;
  }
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
        if (total <= MAX_FORWARD_RESPONSE_BYTES) {
          chunks.push(chunk);
        }
      });
      res.on('end', () => {
        const outHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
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

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
