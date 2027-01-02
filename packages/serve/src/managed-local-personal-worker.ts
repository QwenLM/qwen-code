/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { isLoopbackBind } from './loopback-binds.js';

// Allow two 20s polls or three 15s stream heartbeats before losing confidence.
const GATEWAY_ACK_TTL_MS = 45_000;
const IPV4_MAPPED_HEX_LOOPBACK_RE =
  /^\[::ffff:(7f[0-9a-f]{2}):([0-9a-f]{1,4})\]$/iu;
const IPV4_MAPPED_DOT_LOOPBACK_RE = /^\[::ffff:(127\.\d+\.\d+\.\d+)\]$/iu;

function canonicalMappedIpv4Host(hostname: string): string | undefined {
  const hexMatch = IPV4_MAPPED_HEX_LOOPBACK_RE.exec(hostname);
  if (hexMatch) {
    const hi = parseInt(hexMatch[1]!, 16);
    const lo = parseInt(hexMatch[2]!, 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return IPV4_MAPPED_DOT_LOOPBACK_RE.exec(hostname)?.[1];
}

function isLoopbackUrlHost(hostname: string): boolean {
  return (
    isLoopbackBind(hostname) || canonicalMappedIpv4Host(hostname) !== undefined
  );
}

function normalizedBundledHost(hostname: string): string {
  const mapped = canonicalMappedIpv4Host(hostname);
  if (mapped) return mapped;
  return hostname.toLowerCase();
}

/**
 * Symmetric loopback origin match used across inactive-origin gating, dead
 * bundled-gateway guards, and pairing migration. `localhost` matches both
 * `127.0.0.1` and `[::1]` (since OS resolution can hit either stack), and
 * IPv4-mapped IPv6 (`[::ffff:127.x.x.x]`) normalizes to IPv4, while `[::1]`,
 * `127.0.0.2`, and `127.0.0.1` remain distinct hosts.
 */
export function matchesBundledOrigin(a: URL, b: URL): boolean {
  if (a.protocol !== 'http:' || b.protocol !== 'http:') {
    return a.origin === b.origin;
  }
  if ((a.port || '80') !== (b.port || '80')) return false;
  const hostA = normalizedBundledHost(a.hostname);
  const hostB = normalizedBundledHost(b.hostname);
  if (hostA === hostB) return true;
  if (hostA === 'localhost' && (hostB === '127.0.0.1' || hostB === '[::1]')) {
    return true;
  }
  if (hostB === 'localhost' && (hostA === '127.0.0.1' || hostA === '[::1]')) {
    return true;
  }
  return false;
}
const MAX_VERSION_LENGTH = 64;
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;
const DISALLOWED_VERSION_CHAR_RE =
  /[\p{Cc}\p{Cf}\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\u2028\u2029]/u;
const ALLOWED_CLI_PACKAGE_NAMES = new Set([
  '@qwen-code/qwen-code',
  '@qwen-code/qwen-code-next',
]);

function normalizeWorkerVersion(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_VERSION_LENGTH ||
    DISALLOWED_VERSION_CHAR_RE.test(trimmed)
  ) {
    return undefined;
  }
  const stripped = /^[vV]\d/.test(trimmed) ? trimmed.slice(1) : trimmed;
  const lowered = stripped.toLowerCase();
  if (lowered === 'unknown' || lowered === 'dev' || lowered === 'test') {
    return undefined;
  }
  return stripped;
}

export function readCliEntryPackageVersion(
  cliEntry: string,
): string | undefined {
  if (!cliEntry.trim()) return undefined;
  let resolvedEntry = cliEntry;
  try {
    resolvedEntry = realpathSync(cliEntry);
  } catch {
    // Fall back to the provided path when realpath is unavailable.
  }
  const entryDir = path.dirname(resolvedEntry);
  for (const candidate of [
    path.join(entryDir, 'package.json'),
    path.join(entryDir, '..', 'package.json'),
  ]) {
    try {
      const stat = lstatSync(candidate, { throwIfNoEntry: false });
      if (
        !stat ||
        stat.isSymbolicLink() ||
        !stat.isFile() ||
        stat.size > MAX_PACKAGE_JSON_BYTES
      ) {
        continue;
      }
      const parsed: unknown = JSON.parse(readFileSync(candidate, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (
          typeof record['name'] !== 'string' ||
          !ALLOWED_CLI_PACKAGE_NAMES.has(record['name'])
        ) {
          continue;
        }
        const version = normalizeWorkerVersion(record['version']);
        if (version) return version;
      }
    } catch {
      // Try next candidate.
    }
  }
  return undefined;
}

type GatewayState =
  | 'connecting'
  | 'online'
  | 'reconnecting'
  | 'offline'
  | 'unknown';

interface WorkerStatus {
  paired: boolean;
  running: boolean;
  enabled: boolean;
  serverUrl?: string;
  gatewayState?: GatewayState;
  lastGatewayAckAt?: number;
  allowedRoots?: string[];
  allowShell?: boolean;
  cliVersion?: string;
  runningVersion?: string;
}

export class ManagedLocalPersonalWorker {
  private readonly home: string;
  private readonly config: string;
  private readonly enabled: string;
  private readonly childEnv: {
    PATH?: string;
    SystemRoot?: string;
  };
  private child?: ChildProcess;
  private runningVersion?: string;
  private gatewayState: GatewayState = 'offline';
  private gatewayEventAt = 0;
  private pairing?: ChildProcess;
  private pairingTarget?: string;
  private queue = Promise.resolve();
  private closed = false;

  constructor(
    directory: string,
    private readonly cliEntry: string,
    launcherEnv: NodeJS.ProcessEnv,
    private readonly broker?: {
      internalUrl: string;
      harnessToken: string;
      isAlive: () => boolean;
    },
    private readonly resolveCliVersion?: () => string | undefined,
    private readonly bundledGateway?: {
      origin?: string;
      isAlive: () => boolean;
      getInactiveOrigins?: () => readonly string[];
      getActiveOrigin?: () => string | null;
    },
  ) {
    this.home = path.join(directory, 'personal-worker');
    this.config = path.join(this.home, 'config.json');
    this.enabled = path.join(this.home, 'enabled');
    const envValue = (name: string): string | undefined => {
      const key = Object.keys(launcherEnv).find(
        (candidate) => candidate.toLowerCase() === name.toLowerCase(),
      );
      return key ? launcherEnv[key] : undefined;
    };
    this.childEnv = {
      PATH: envValue('PATH'),
      SystemRoot: envValue('SystemRoot'),
    };
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed)
      return Promise.reject(new Error('Personal worker controller closed.'));
    const result = this.queue.then(operation);
    this.queue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  private checkDirectory() {
    const dir = lstatSync(this.home, { throwIfNoEntry: false });
    if (
      dir &&
      (!dir.isDirectory() || (process.platform !== 'win32' && dir.mode & 0o077))
    ) {
      throw new Error('Invalid personal worker directory.');
    }
  }

  private readCliVersion(): string | undefined {
    try {
      return normalizeWorkerVersion(this.resolveCliVersion?.());
    } catch {
      return undefined;
    }
  }

  private versionFields(running: boolean): {
    cliVersion?: string;
    runningVersion?: string;
  } {
    const cliVersion = this.readCliVersion();
    const runningVersion = running ? this.runningVersion : undefined;
    return {
      ...(cliVersion ? { cliVersion } : {}),
      ...(runningVersion ? { runningVersion } : {}),
    };
  }

  async status(): Promise<WorkerStatus> {
    this.checkDirectory();
    const running = !!this.child;
    const versions = this.versionFields(running);
    const file = lstatSync(this.config, { throwIfNoEntry: false });
    if (this.pairing || !file)
      return {
        paired: false,
        running,
        enabled: false,
        gatewayState: 'offline',
        ...versions,
      };
    const age = Date.now() - this.gatewayEventAt;
    if (
      (this.gatewayState === 'online' ||
        this.gatewayState === 'connecting' ||
        this.gatewayState === 'reconnecting') &&
      (age < 0 || age >= GATEWAY_ACK_TTL_MS)
    ) {
      this.gatewayState = 'unknown';
    }
    try {
      if (
        !file.isFile() ||
        (process.platform !== 'win32' && file.mode & 0o077)
      ) {
        throw new Error();
      }
      const {
        version,
        serverUrl,
        displayName,
        allowedRoots,
        allowShell,
        nodeId,
        deviceToken,
      } = JSON.parse(readFileSync(this.config, 'utf8'));
      if (
        version !== 1 ||
        typeof serverUrl !== 'string' ||
        typeof displayName !== 'string' ||
        typeof allowShell !== 'boolean' ||
        typeof nodeId !== 'string' ||
        !nodeId ||
        typeof deviceToken !== 'string' ||
        !deviceToken ||
        !Array.isArray(allowedRoots) ||
        !allowedRoots.length ||
        !allowedRoots.every(
          (root: unknown) => typeof root === 'string' && path.isAbsolute(root),
        )
      )
        throw new Error();
      return {
        paired: true,
        running,
        enabled:
          lstatSync(this.enabled, { throwIfNoEntry: false })?.isFile() ?? false,
        gatewayState: this.gatewayState,
        ...(this.gatewayState === 'online'
          ? { lastGatewayAckAt: this.gatewayEventAt }
          : {}),
        serverUrl,
        allowedRoots,
        allowShell,
        ...versions,
      };
    } catch {
      throw new Error('Invalid personal worker configuration.');
    }
  }

  private launch(args: string[], token?: string) {
    if (this.closed) throw new Error('Personal worker controller closed.');
    const child = spawn(
      process.execPath,
      [this.cliEntry, 'worker', ...args, `--config=${this.config}`],
      {
        cwd: this.home,
        env: {
          ...this.childEnv,
          HOME: this.home,
          USERPROFILE: this.home,
          QWEN_HOME: this.home,
          QWEN_MANAGED_WORKER_IPC: args[0] === 'start' ? '1' : undefined,
        },
        // The launcher drains the worker before forwarding termination.
        detached: args[0] === 'start' && process.platform !== 'win32',
        stdio:
          args[0] === 'start'
            ? ['ignore', 'ignore', 'ignore', 'ipc']
            : ['pipe', 'ignore', 'ignore'],
        windowsHide: true,
      },
    );
    child.on('error', () => {
      // Spawn failures are handled by once(); later signal errors must not crash serve.
    });
    child.stdin?.on('error', () => child.kill('SIGKILL'));
    child.stdin?.end(token);
    return child;
  }

  private isBlockedGatewayTarget(
    url: URL,
    activeOrigin: string | null | undefined,
    inactiveOrigins: readonly string[],
  ): boolean {
    if (
      this.bundledGateway?.origin &&
      !this.bundledGateway.isAlive() &&
      matchesBundledOrigin(url, new URL(this.bundledGateway.origin))
    ) {
      return true;
    }
    const activeUrl = activeOrigin ? new URL(activeOrigin) : undefined;
    const activeIsLiveBundled = Boolean(
      activeUrl &&
        this.bundledGateway?.origin &&
        this.bundledGateway.isAlive() &&
        activeUrl.origin === new URL(this.bundledGateway.origin).origin,
    );
    return inactiveOrigins.some((origin) => {
      let inactiveUrl: URL;
      try {
        inactiveUrl = new URL(origin);
      } catch {
        return url.origin === origin;
      }
      if (!matchesBundledOrigin(url, inactiveUrl)) return false;
      if (!activeUrl) return true;
      if (url.origin === activeUrl.origin) return false;
      // Only exempt loopback host aliases when the active origin is this
      // instance's own live bundled gateway; for external gateways, require an
      // exact origin match so single-stack localhost cannot exempt the other stack.
      return !(activeIsLiveBundled && matchesBundledOrigin(url, activeUrl));
    });
  }

  pair(input: {
    serverUrl: string;
    token: string;
    allowedRoots: string[];
    allowShell: boolean;
  }): Promise<WorkerStatus> {
    return this.serialize(async () => {
      let existingPaired = false;
      try {
        existingPaired = (await this.status()).paired;
      } catch {
        // A damaged private configuration can be replaced by pairing again.
      }
      if (existingPaired || this.child) {
        throw new Error('Disconnect the personal worker before pairing again.');
      }
      if (this.closed || !input.allowedRoots.length || !input.token.trim()) {
        throw new Error('Cannot pair personal worker.');
      }
      const checkPairTargetBlocked = (): boolean => {
        if (!this.bundledGateway) return false;
        let targetUrl: URL;
        try {
          targetUrl = new URL(input.serverUrl);
        } catch {
          return false;
        }
        return this.isBlockedGatewayTarget(
          targetUrl,
          this.bundledGateway.getActiveOrigin?.(),
          this.bundledGateway.getInactiveOrigins?.() ?? [],
        );
      };
      if (checkPairTargetBlocked()) {
        throw new Error('Bundled Worker Gateway is not running.');
      }
      mkdirSync(this.home, { recursive: true, mode: 0o700 });
      rmSync(this.enabled, { force: true });
      const child = this.launch(
        [
          'connect',
          `--server=${input.serverUrl}`,
          ...input.allowedRoots.map((root) => `--root=${root}`),
          input.allowShell ? '--shell' : '--no-shell',
          '--token-stdin',
        ],
        input.token,
      );
      this.pairing = child;
      this.pairingTarget = input.serverUrl;
      const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
      try {
        const [code] = await once(child, 'close');
        this.pairing = undefined;
        this.pairingTarget = undefined;
        const result = await this.status();
        if (
          this.closed ||
          checkPairTargetBlocked() ||
          code !== 0 ||
          !result.paired
        ) {
          throw new Error();
        }
        return result;
      } catch {
        rmSync(this.config, { force: true });
        throw new Error('Personal worker pairing failed.');
      } finally {
        clearTimeout(timer);
        this.pairing = undefined;
        this.pairingTarget = undefined;
      }
    });
  }

  start(): Promise<WorkerStatus> {
    return this.serialize(() => this.startWorker());
  }

  private async startWorker(resume?: {
    inactiveOrigins: readonly string[];
    /** null means no gateway is active at all. */
    activeOrigin?: string | null;
  }): Promise<WorkerStatus> {
    const status = await this.status();
    if (status.serverUrl) {
      const url = new URL(status.serverUrl);
      const effectiveActive =
        resume !== undefined
          ? resume.activeOrigin
          : this.bundledGateway?.getActiveOrigin?.();
      const effectiveInactive =
        resume !== undefined
          ? resume.inactiveOrigins
          : (this.bundledGateway?.getInactiveOrigins?.() ?? []);
      if (
        this.isBlockedGatewayTarget(url, effectiveActive, effectiveInactive)
      ) {
        if (resume) return status;
        throw new Error('Bundled Worker Gateway is not running.');
      }
      if (resume) {
        if (!status.enabled) return status;
        const activeUrl = effectiveActive
          ? new URL(effectiveActive)
          : undefined;
        // When this instance serves a loopback bundled gateway, match loopback
        // pairings by port so localhost/[::1] aliases on the active port still
        // resume while stale bundled ports stay paused. When no gateway is
        // active (activeOrigin === null) or an external non-loopback gateway is
        // used, only recorded inactiveOrigins are paused so operator-managed
        // loopback gateways keep resuming.
        if (
          activeUrl &&
          url.protocol === 'http:' &&
          isLoopbackUrlHost(url.hostname) &&
          activeUrl.protocol === 'http:' &&
          isLoopbackUrlHost(activeUrl.hostname) &&
          (url.port || '80') !== (activeUrl.port || '80')
        ) {
          return status;
        }
      }
    } else if (resume) {
      return status;
    }
    if (!status.paired || this.closed)
      throw new Error('Cannot start personal worker.');
    if (!this.child) {
      const child = this.launch(['start']);
      this.child = child;
      this.runningVersion = this.readCliVersion();
      this.gatewayState = 'connecting';
      this.gatewayEventAt = Date.now();
      child.on('message', (message: unknown) => {
        if (this.child !== child || !child.connected || child.killed) return;
        if (!message || typeof message !== 'object') return;
        const { type, event, at, clientVersion } = message as Record<
          string,
          unknown
        >;
        if (
          type !== 'worker.gateway' ||
          typeof at !== 'number' ||
          !Number.isSafeInteger(at) ||
          at > Date.now()
        )
          return;
        const validEvent =
          event === 'ack' || event === 'reconnecting' || event === 'offline';
        if (!validEvent) return;
        const reportedVersion = normalizeWorkerVersion(clientVersion);
        if (reportedVersion) this.runningVersion = reportedVersion;
        if (at < this.gatewayEventAt) return;
        this.gatewayState = event === 'ack' ? 'online' : event;
        this.gatewayEventAt = at;
      });
      child.once('disconnect', () => {
        if (this.child === child) this.gatewayState = 'unknown';
      });
      child.once('close', () => {
        if (this.child !== child) return;
        this.child = undefined;
        this.runningVersion = undefined;
        this.gatewayState = 'offline';
      });
      try {
        await once(child, 'spawn');
        if (!status.enabled)
          writeFileSync(this.enabled, '', { flag: 'wx', mode: 0o600 });
      } catch {
        await this.terminate();
        throw new Error('Personal worker start failed.');
      }
    }
    return this.status();
  }

  async readPairingIdentity(): Promise<
    { serverUrl: string; nodeId: string } | undefined
  > {
    return this.serialize(async () => {
      this.checkDirectory();
      const file = lstatSync(this.config, { throwIfNoEntry: false });
      if (!file) return undefined;
      if (
        !file.isFile() ||
        (process.platform !== 'win32' && file.mode & 0o077)
      ) {
        throw new Error('Invalid personal worker configuration.');
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(this.config, 'utf8'));
      } catch {
        throw new Error('Invalid personal worker configuration.');
      }
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        (parsed as Record<string, unknown>)['version'] !== 1 ||
        typeof (parsed as Record<string, unknown>)['serverUrl'] !== 'string' ||
        typeof (parsed as Record<string, unknown>)['nodeId'] !== 'string' ||
        !(parsed as Record<string, unknown>)['nodeId']
      ) {
        throw new Error('Invalid personal worker configuration.');
      }
      const record = parsed as Record<string, unknown>;
      return {
        serverUrl: record['serverUrl'] as string,
        nodeId: record['nodeId'] as string,
      };
    });
  }

  async repointBundledGateway(
    previousOrigin: string,
    nextPublicUrl: string,
  ): Promise<boolean> {
    return this.serialize(async () => {
      this.checkDirectory();
      const file = lstatSync(this.config, { throwIfNoEntry: false });
      if (!file) return false;
      if (
        !file.isFile() ||
        (process.platform !== 'win32' && file.mode & 0o077)
      ) {
        throw new Error('Invalid personal worker configuration.');
      }
      const parsed: unknown = JSON.parse(readFileSync(this.config, 'utf8'));
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        (parsed as Record<string, unknown>)['version'] !== 1 ||
        typeof (parsed as Record<string, unknown>)['serverUrl'] !== 'string'
      ) {
        throw new Error('Invalid personal worker configuration.');
      }
      const record = parsed as Record<string, unknown>;
      const currentUrl = new URL(record['serverUrl'] as string);
      if (currentUrl.href !== `${previousOrigin}/`) return false;
      const temp = path.join(
        this.home,
        `.config.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
      );
      try {
        writeFileSync(
          temp,
          `${JSON.stringify({ ...record, serverUrl: nextPublicUrl }, null, 2)}\n`,
          { flag: 'wx', mode: 0o600 },
        );
        renameSync(temp, this.config);
      } catch (error) {
        rmSync(temp, { force: true });
        throw error;
      }
      return true;
    });
  }

  async resume(
    inactiveOrigins: readonly string[] = [],
    activeOrigin?: string | null,
  ): Promise<void> {
    try {
      await this.serialize(() =>
        this.startWorker({ inactiveOrigins, activeOrigin }),
      );
    } catch {
      // An optional worker must never block managed-local startup.
    }
  }

  private async terminate() {
    const child = this.child;
    if (!child) return;
    const closed = new Promise<void>((resolve) =>
      child.once('close', () => resolve()),
    );
    const timer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (process.platform !== 'win32' && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
        }
      }
      child.kill('SIGKILL');
    }, 5_000);
    try {
      child.kill('SIGTERM');
      await closed;
    } finally {
      clearTimeout(timer);
    }
  }

  private async drainAndTerminate() {
    try {
      await this.drainFiles();
    } finally {
      await this.terminate();
    }
  }

  private async disable() {
    try {
      this.checkDirectory();
      rmSync(this.enabled, { force: true });
    } finally {
      await this.drainAndTerminate();
    }
  }

  stop(): Promise<WorkerStatus> {
    return this.serialize(async () => {
      await this.disable();
      return this.status();
    });
  }

  disconnect(): Promise<WorkerStatus> {
    return this.serialize(async () => {
      try {
        await this.disable();
      } finally {
        this.checkDirectory();
        rmSync(this.config, { force: true });
      }
      return this.status();
    });
  }

  private async drainFiles() {
    const child = this.child;
    const broker = this.broker;
    if (!broker || !child?.connected) return;
    const deadline = AbortSignal.timeout(50_000);
    const requestSignal = () =>
      AbortSignal.any([deadline, AbortSignal.timeout(10_000)]);
    const leases = await new Promise<unknown[]>((resolve) => {
      const finish = (items: unknown[]) => {
        clearTimeout(timer);
        child.off('message', receive);
        resolve(items);
      };
      const receive = (message: unknown) => {
        if (
          message &&
          typeof message === 'object' &&
          'type' in message &&
          message.type === 'worker.files' &&
          'leases' in message &&
          Array.isArray(message.leases)
        )
          finish(message.leases);
      };
      const timer = setTimeout(() => finish([]), 1000);
      child.on('message', receive);
      child.send('worker.listFiles', (error) => {
        if (error) finish([]);
      });
    });
    if (!leases.length || !child.connected || !broker.isAlive()) return;
    const ops = `${broker.internalUrl}/internal/managed-ops/v1`;
    const authorization = `Bearer ${broker.harnessToken}`;
    const status = await fetch(`${ops}/status`, {
      headers: { Authorization: authorization },
      redirect: 'error',
      cache: 'no-store',
      signal: requestSignal(),
    });
    await status.body?.cancel();
    if (!status.ok) {
      throw new Error(
        `Personal worker capability check failed (HTTP ${status.status}).`,
      );
    }
    if (status.headers.get('X-Qwen-Personal-Files-Drain') !== '1') return;
    let failure: Error | undefined;
    for (const lease of leases) {
      if (!lease || typeof lease !== 'object') continue;
      const { storageId, leaseId, runtimeInstanceId } = lease as Record<
        string,
        unknown
      >;
      if (
        ![storageId, leaseId, runtimeInstanceId].every(
          (id) =>
            typeof id === 'string' && id.length <= 2048 && id.trim() !== '',
        )
      )
        continue;
      if (deadline.aborted || !child.connected || !broker.isAlive()) {
        failure ??= new Error('Personal worker drain was interrupted.');
        break;
      }
      try {
        const response = await fetch(`${ops}/resources/drain-personal-files`, {
          method: 'POST',
          redirect: 'error',
          signal: requestSignal(),
          headers: {
            Authorization: authorization,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ storageId, leaseId, runtimeInstanceId }),
        });
        if (!response.ok)
          failure ??= new Error(
            `Personal worker drain failed (HTTP ${response.status}).`,
          );
        await response.body?.cancel();
      } catch (error) {
        failure ??= error instanceof Error ? error : new Error(String(error));
      }
    }
    if (failure) throw failure;
  }

  async stopIfPairedTo(origin: string): Promise<void> {
    if (this.pairing && this.pairingTarget) {
      try {
        if (
          matchesBundledOrigin(new URL(this.pairingTarget), new URL(origin))
        ) {
          this.pairing.kill('SIGKILL');
        }
      } catch {
        // Ignore unparseable URLs.
      }
    }
    await this.serialize(async () => {
      if (!this.child) return;
      const status = await this.status().catch(() => undefined);
      if (!status?.serverUrl) return;
      let url: URL;
      let target: URL;
      try {
        url = new URL(status.serverUrl);
        target = new URL(origin);
      } catch {
        return;
      }
      if (matchesBundledOrigin(url, target)) {
        // The bundled gateway already exited; terminate immediately instead of
        // waiting up to 50s in drainFiles() while the worker reconnects.
        await this.terminate();
      }
    });
  }

  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.pairing?.kill('SIGKILL');
      this.queue = this.queue.then(() => this.drainAndTerminate());
    }
    return this.queue;
  }
}
