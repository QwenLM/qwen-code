/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { setMaxListeners } from 'node:events';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  createDeferred,
  ProcessRegistry,
  ProcessExitError,
  ProcessTreeExitTimeoutError,
  type TrackedChildProcess,
} from '@qwen-code/acp-bridge';
import {
  MANAGED_RUNTIME_STARTUP_MS,
  ManagedRuntimeReleasedError,
  type ManagedRuntimeEndpoint,
  type ManagedRuntimeScope,
  type ManagedRuntimeUse,
  type ManagedWorkerBoot,
} from './managed-runtime-activator.js';
import { ManagedRuntimeProviderError } from './managed-runtime-provider-error.js';
import type { WorkspaceRuntime } from './workspace-registry.js';

// Bound the shared wait for late child exits after a successful Windows tree kill.
const LATE_RELEASE_GRACE_MS = 2_500;

export interface LocalProcessRuntimeActivatorOptions {
  readonly stateDir: string;
  readonly cliEntry: string;
  readonly launcher: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly maxWorkers?: number;
  readonly startupMs?: number;
  readonly log: (event: string, fields: Record<string, unknown>) => void;
}
interface Generation {
  readonly key: string;
  readonly scope: ManagedRuntimeScope;
  readonly boot: ManagedWorkerBoot;
  readonly controller: AbortController;
  readonly uses: Set<symbol>;
  readonly exited: Promise<void>;
  readonly resolveExit: () => void;
  readonly rejectExit: (error: unknown) => void;
  endpoint: Promise<ManagedRuntimeEndpoint>;
  child?: ChildProcess;
  tracked?: TrackedChildProcess;
  stop?: Promise<void>;
  lateRelease?: Promise<void>;
  ready: boolean;
  retiring: boolean;
  operations: number;
  lastUsed: number;
  readonly startedAt: number;
}

export function managedWorkerEnvironment(
  source: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  // Windows environment variable names are case-insensitive; match loosely so
  // e.g. "Path"/"SYSTEMROOT" still reach the worker.
  for (const [key, value] of Object.entries(source)) {
    if (
      /^(PATH|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|SystemRoot|WINDIR|COMSPEC|PATHEXT|TMP|TEMP|TMPDIR|LANG|LC_[A-Z_]+|TZ|WSL_INTEROP|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|QWEN_HOME|QWEN_CODE_TRUSTED_FOLDERS_PATH)$/i.test(
        key,
      )
    )
      result[key] = value;
  }
  for (const [key, value] of Object.entries(result)) {
    if (/^(QWEN_HOME|QWEN_CODE_TRUSTED_FOLDERS_PATH)$/i.test(key) && value)
      result[key] = path.resolve(value);
  }
  return result;
}

/**
 * Local-process ManagedRuntimeActivator for the Hosted Runtime worker fleet.
 *
 * Provisional surface: landed with the guarded Hosted Runtime foundations
 * (PR #12691) ahead of its consumer, the daemon-side gateway factory that
 * constructs it. Until that wiring lands, this class is exercised only by
 * its tests — treat the spawn/handshake contract as frozen pending the
 * follow-up integration.
 */
export class LocalProcessRuntimeActivator {
  private readonly incarnation = randomUUID();
  private readonly registry = new ProcessRegistry();
  private readonly generations = new Map<string, Generation>();
  private readonly epochs = new Map<string, number>();
  private firstCleanupFailure?: unknown;
  private readonly workspaceFailures = new WeakMap<WorkspaceRuntime, unknown>();
  private readonly pendingStops = new Map<Generation, Promise<void>>();
  private readonly draining = new Set<WorkspaceRuntime>();
  private readonly revoked = new Set<WorkspaceRuntime>();
  private readonly reloading = new Set<WorkspaceRuntime>();
  private closed = false;
  private closePromise?: Promise<void>;

  constructor(private readonly options: LocalProcessRuntimeActivatorOptions) {}

  activate(scope: ManagedRuntimeScope): ManagedRuntimeUse {
    const key = JSON.stringify([
      scope.tenantId,
      scope.runtime.workspaceId,
      scope.runtime.workspaceCwd,
    ]);
    let generation = this.generations.get(key);
    if (
      this.closed ||
      this.draining.has(scope.runtime) ||
      this.revoked.has(scope.runtime) ||
      this.reloading.has(scope.runtime) ||
      generation?.retiring ||
      (generation && generation.scope.runtime !== scope.runtime)
    ) {
      return this.unavailable('managed_runtime_unavailable');
    }
    if (!generation) {
      const limit = this.options.maxWorkers ?? 4;
      // Unverified process trees still count. Directory removal uses no slot.
      const admitted = this.generations.size;
      let eviction: Promise<void> | undefined;
      if (admitted > limit)
        return this.unavailable('managed_runtime_capacity_exhausted');
      if (admitted >= limit) {
        const idle = [...this.generations.values()]
          .filter((g) => !g.retiring && g.uses.size === 0 && g.operations === 0)
          .sort((a, b) => a.lastUsed - b.lastUsed)[0];
        if (!idle)
          return this.unavailable('managed_runtime_capacity_exhausted');
        eviction = this.stop(
          idle,
          new ManagedRuntimeReleasedError('Managed Runtime evicted.'),
        );
      }
      const epoch = (this.epochs.get(key) ?? 0) + 1;
      this.epochs.set(key, epoch);
      const leaseId = randomUUID();
      let resolveExit!: () => void;
      let rejectExit!: (error: unknown) => void;
      const exited = new Promise<void>((resolve, reject) => {
        resolveExit = resolve;
        rejectExit = reject;
      });
      void exited.catch(() => {});
      generation = {
        key,
        scope,
        boot: {
          type: 'boot',
          cliEntry: this.options.cliEntry,
          version: 1,
          gatewayIncarnation: this.incarnation,
          leaseId,
          epoch,
          tenantId: scope.tenantId,
          workspaceId: scope.runtime.workspaceId,
          workspaceCwd: scope.runtime.workspaceCwd,
          token: randomBytes(32).toString('hex'),
          outputRoot: path.join(this.options.stateDir, 'workers', leaseId),
        },
        controller: new AbortController(),
        uses: new Set(),
        exited,
        resolveExit,
        rejectExit,
        endpoint: Promise.resolve(undefined as never),
        ready: false,
        retiring: false,
        operations: 0,
        lastUsed: Date.now(),
        startedAt: Date.now(),
      };
      setMaxListeners(0, generation.controller.signal);
      this.generations.set(key, generation);
      const active = generation;
      active.endpoint = this.start(active, eviction);
      void active.endpoint.catch((error) => {
        void this.stop(
          active,
          error instanceof Error
            ? error
            : new Error('Managed Runtime startup failed.'),
        ).catch(() => {});
      });
    } else this.log(generation, 'reuse');
    const active = generation;
    const id = Symbol('runtime-use');
    active.uses.add(id);
    let released = false;
    const prepareDeadline = active.ready
      ? Date.now() + (this.options.startupMs ?? MANAGED_RUNTIME_STARTUP_MS)
      : undefined;
    return {
      endpoint: active.endpoint.then((endpoint) =>
        prepareDeadline === undefined
          ? endpoint
          : { ...endpoint, deadline: prepareDeadline },
      ),
      signal: active.controller.signal,
      exited: active.exited,
      release: (reason) => {
        if (released) return;
        released = true;
        active.uses.delete(id);
        active.lastUsed = Date.now();
        if (
          active.uses.size === 0 &&
          (active.retiring || (!active.ready && reason !== 'completed'))
        ) {
          void this.stop(
            active,
            new ManagedRuntimeReleasedError('Managed Runtime use ended.'),
          ).catch(() => {});
        }
      },
      beginOperation: () => {
        active.controller.signal.throwIfAborted();
        active.operations++;
        let state: 'active' | 'uncertain' | 'finished' = 'active';
        return (certain) => {
          if (state === 'finished') return;
          if (certain) {
            state = 'finished';
            active.operations--;
          } else {
            state = 'uncertain';
            active.retiring = true;
          }
          if (active.retiring && active.uses.size === 0)
            void this.stop(
              active,
              new ManagedRuntimeReleasedError(
                'Managed Runtime uncertain execution contained.',
              ),
            ).catch(() => {});
        };
      },
    };
  }

  beginDrain(runtime: WorkspaceRuntime): void {
    this.draining.add(runtime);
  }
  cancelDrain(runtime: WorkspaceRuntime): void {
    this.draining.delete(runtime);
  }
  workspaceActivity(runtime: WorkspaceRuntime): number {
    return [...this.generations.values()]
      .filter((g) => g.scope.runtime === runtime)
      .reduce((n, g) => n + g.uses.size + g.operations, 0);
  }
  revokeWorkspace(runtime: WorkspaceRuntime): Promise<void> {
    this.revoked.add(runtime);
    return this.stopWorkspace(runtime);
  }
  reloadWorkspace(runtime: WorkspaceRuntime): Promise<void> {
    this.reloading.add(runtime);
    return this.stopWorkspace(runtime);
  }
  completeReload(runtime: WorkspaceRuntime): void {
    this.reloading.delete(runtime);
  }
  private async stopWorkspace(runtime: WorkspaceRuntime): Promise<void> {
    // The worker slot is released before its output directory is removed.
    const targets = new Set([
      ...this.generations.values(),
      ...this.pendingStops.keys(),
    ]);
    const results = await Promise.allSettled(
      [...targets]
        .filter((g) => g.scope.runtime === runtime)
        .map((g) =>
          this.stop(
            g,
            new ManagedRuntimeReleasedError(
              'Managed Runtime workspace invalidated.',
            ),
          ),
        ),
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
    // Releasing the slot does not prove that the worker's output was removed.
    if (this.workspaceFailures.has(runtime))
      throw this.workspaceFailures.get(runtime);
  }
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    // An abort listener can call close() synchronously during the first stop.
    const closing = createDeferred<void>();
    this.closePromise = closing.promise;
    void this.closeWorkers().then(closing.resolve, closing.reject);
    return this.closePromise;
  }
  private async closeWorkers(): Promise<void> {
    const current = [...this.generations.values()].filter((g) => !g.stop);
    for (const g of current) {
      void this.stop(
        g,
        new ManagedRuntimeReleasedError('Managed Runtime Gateway stopped.'),
      );
    }
    await Promise.allSettled(this.pendingStops.values());
    // Shutdown reuses cached termination failures. Give timed-out workers
    // a bounded chance to leave the registry before it reports survivors.
    await this.waitForLateReleases();
    try {
      await this.registry.shutdown();
    } finally {
      // A late release starts directory removal, which must finish too.
      await Promise.allSettled(this.pendingStops.values());
    }
    // Read each current result again since a late release replaces the timeout.
    await Promise.all(current.map((g) => g.stop));
    if (this.firstCleanupFailure !== undefined) throw this.firstCleanupFailure;
  }
  private async waitForLateReleases(): Promise<void> {
    const releases = [...this.generations.values()].flatMap(
      (g) => g.lateRelease ?? [],
    );
    if (!releases.length) return;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, LATE_RELEASE_GRACE_MS);
    });
    try {
      await Promise.race([Promise.all(releases), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
  killAllSync(): void {
    this.closed = true;
    this.registry.killAllSync();
  }

  private unavailable(
    code: 'managed_runtime_capacity_exhausted' | 'managed_runtime_unavailable',
  ): ManagedRuntimeUse {
    this.options.log(code, {});
    const endpoint = Promise.reject<ManagedRuntimeEndpoint>(
      new ManagedRuntimeProviderError(
        code,
        'Managed Runtime cannot accept a new use.',
        true,
      ),
    );
    void endpoint.catch(() => {});
    return {
      endpoint,
      signal: new AbortController().signal,
      exited: Promise.resolve(),
      release: () => {},
      beginOperation: () => () => {},
    };
  }
  private async start(
    g: Generation,
    eviction?: Promise<void>,
  ): Promise<ManagedRuntimeEndpoint> {
    const deadline =
      g.startedAt + (this.options.startupMs ?? MANAGED_RUNTIME_STARTUP_MS);
    await eviction;
    g.controller.signal.throwIfAborted();
    await mkdir(g.boot.outputRoot, { recursive: true, mode: 0o700 });
    g.controller.signal.throwIfAborted();
    if (Date.now() >= deadline)
      throw new Error('Managed Runtime startup timed out.');
    let endpointUrl: string | undefined;
    const reservation = this.registry.reserve();
    try {
      const child = spawn(process.execPath, [...this.options.launcher], {
        cwd: g.boot.workspaceCwd,
        env: managedWorkerEnvironment(this.options.env),
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      g.child = child;
      g.tracked = reservation.attach(child, { ownsProcessTree: true });
      // Drain without echoing arbitrary worker output (which may contain secrets).
      child.stdout?.resume();
      child.stderr?.resume();
      child.once('exit', () => {
        if (!g.retiring)
          void this.stop(
            g,
            new Error('Managed Runtime worker exited unexpectedly.'),
          ).catch(() => {});
      });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => done(new Error('Managed Runtime startup timed out.')),
          Math.max(0, deadline - Date.now()),
        );
        const aborted = () => done(g.controller.signal.reason);
        const error = () =>
          done(new Error('Managed Runtime worker could not start.'));
        const exited = () =>
          done(new Error('Managed Runtime worker exited during startup.'));
        const message = (value: unknown) => {
          const ready = value as Partial<Omit<ManagedWorkerBoot, 'type'>> & {
            type?: string;
            url?: unknown;
          };
          if (
            ready?.type !== 'ready' ||
            ready.version !== 1 ||
            ready.leaseId !== g.boot.leaseId ||
            ready.epoch !== g.boot.epoch ||
            ready.gatewayIncarnation !== this.incarnation ||
            ready.workspaceId !== g.boot.workspaceId ||
            ready.workspaceCwd !== g.boot.workspaceCwd ||
            ready.tenantId !== g.boot.tenantId ||
            typeof ready.url !== 'string'
          )
            return done(
              new Error(
                'Managed Runtime worker returned an invalid handshake.',
              ),
            );
          let url: URL;
          try {
            url = new URL(ready.url);
          } catch {
            done(new Error('Managed Runtime worker returned an invalid URL.'));
            return;
          }
          if (
            url.protocol !== 'http:' ||
            url.hostname !== '127.0.0.1' ||
            !url.port ||
            url.username ||
            url.password ||
            url.pathname !== '/' ||
            url.search ||
            url.hash
          )
            return done(
              new Error('Managed Runtime worker returned an invalid endpoint.'),
            );
          endpointUrl = url.origin;
          done();
        };
        const done = (error?: unknown) => {
          clearTimeout(timer);
          g.controller.signal.removeEventListener('abort', aborted);
          child.removeListener('message', message);
          child.removeListener('error', errorHandler);
          child.removeListener('exit', exited);
          if (error) reject(error);
          else resolve();
        };
        const errorHandler = error;
        child.on('message', message);
        child.once('error', errorHandler);
        child.once('exit', exited);
        g.controller.signal.addEventListener('abort', aborted, { once: true });
        if (g.controller.signal.aborted) aborted();
        else
          child.send(g.boot, (err) => {
            if (err) error();
          });
      });
      g.controller.signal.throwIfAborted();
      g.ready = true;
      this.log(g, 'started');
      return { url: endpointUrl!, boot: g.boot, deadline };
    } finally {
      reservation.cancel();
    }
  }
  private stop(g: Generation, reason: Error): Promise<void> {
    if (g.stop) return g.stop;
    g.retiring = true;
    const stop = (async () => {
      await g.endpoint.catch(() => {});
      if (g.tracked) {
        try {
          await g.tracked.terminate();
        } catch (error) {
          if (!(error instanceof ProcessExitError)) throw error;
          this.log(g, 'terminated');
        }
      }
      await this.removeOutput(g);
      g.resolveExit();
    })();
    this.trackStop(g, stop);
    // Abort listeners can synchronously request another stop.
    g.controller.abort(reason);
    return stop;
  }
  private async removeOutput(g: Generation): Promise<void> {
    if (this.generations.get(g.key) === g) this.generations.delete(g.key);
    await rm(g.boot.outputRoot, { recursive: true, force: true });
    this.log(g, 'released');
  }
  private trackStop(g: Generation, stop: Promise<void>): void {
    g.stop = stop;
    this.pendingStops.set(g, stop);
    const settled = () => this.pendingStops.delete(g);
    void stop.then(settled, (error: unknown) => {
      settled();
      g.rejectExit(error);
      if (error instanceof ProcessTreeExitTimeoutError && g.tracked) {
        // Until release, retries see the rejected stop. Once released they
        // join directory removal, without retaining a recovered timeout.
        g.lateRelease = g.tracked.registryReleased.then(() => {
          this.trackStop(g, this.removeOutput(g));
        });
      } else {
        this.workspaceFailures.set(g.scope.runtime, error);
        this.firstCleanupFailure ??= error;
      }
      try {
        this.log(g, 'cleanup_failed');
      } catch {
        // Failure reporting must preserve the original teardown error.
      }
    });
  }
  private log(g: Generation, event: string): void {
    this.options.log(event, {
      workspaceId: g.boot.workspaceId,
      generation: g.boot.epoch,
      elapsedMs: Date.now() - g.startedAt,
      pid: g.child?.pid,
    });
  }
}
