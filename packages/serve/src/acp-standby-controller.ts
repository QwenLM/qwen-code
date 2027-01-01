/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChildHeapPolicy } from '@qwen-code/acp-bridge/childHeapPolicy';
import type { NdJsonStreamLimits } from '@qwen-code/acp-bridge/ndJsonStream';
import type { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import {
  createStderrForwarder,
  prepareAcpChildLaunch,
} from '@qwen-code/acp-bridge/spawnChannel';
import {
  StandbyChannelPool,
  type StandbyChannelPoolOptions,
  type StandbyReplenishMode,
} from '@qwen-code/acp-bridge/standbyChannelPool';

export const SERVE_ACP_STANDBY_ENV = 'QWEN_SERVE_ACP_STANDBY';

const DISABLED_ENV_VALUES = new Set(['0', 'false', 'off', 'no']);

export function isServeAcpStandbyEnabled(input: {
  enabled: boolean;
  env: Readonly<NodeJS.ProcessEnv>;
}): boolean {
  if (!input.enabled) return false;
  const raw = input.env[SERVE_ACP_STANDBY_ENV];
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (DISABLED_ENV_VALUES.has(normalized)) {
      return false;
    }
  }
  return true;
}

/**
 * A relative runtime dir resolves against the directory settings are loaded
 * for: the neutral pre-warm dir here versus each workspace on claim. The two
 * sides would pin different `QWEN_RUNTIME_DIR` values into the fingerprint, so
 * no workspace could ever claim the parked child.
 */
export function isStandbyRuntimeDirCwdRelative(configured: unknown): boolean {
  return (
    typeof configured === 'string' &&
    configured.length > 0 &&
    !path.isAbsolute(configured) &&
    configured !== '~' &&
    !configured.startsWith('~/') &&
    !configured.startsWith('~\\')
  );
}

/**
 * Whole-CLI sandboxing (`tools.sandbox` / `QWEN_SANDBOX`, outside an existing
 * `SANDBOX` session) immediately re-execs each ACP child into a fresh sandboxed
 * process, discarding the modules pre-loaded by a standby worker.
 */
export function isStandbyWholeCliSandboxConfigured(input: {
  configuredSandbox?: unknown;
  env: Readonly<NodeJS.ProcessEnv>;
}): boolean {
  if (input.env['SANDBOX']) {
    return false;
  }
  const envSandbox = input.env['QWEN_SANDBOX']?.toLowerCase().trim() ?? '';
  const effective =
    envSandbox.length > 0 ? envSandbox : input.configuredSandbox;
  if (typeof effective === 'boolean') {
    return effective;
  }
  if (typeof effective === 'string') {
    const normalized = effective.trim().toLowerCase();
    return (
      normalized.length > 0 && normalized !== '0' && normalized !== 'false'
    );
  }
  return false;
}

export interface ServeAcpStandbyPoolOptions {
  readonly enabled: boolean;
  readonly standbyOnly?: boolean;
  readonly standbyPoolSize?: number;
  readonly standbyReplenish?: StandbyReplenishMode;
  readonly hasLiveBoundChild?: () => boolean;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  /** User/system-scope `advanced.runtimeOutputDir`, if configured. */
  readonly configuredRuntimeOutputDir?: unknown;
  /** User/system-scope `tools.sandbox`, if configured. */
  readonly configuredSandbox?: unknown;
  readonly resolveEnv?: (standbyCwd: string) => Readonly<NodeJS.ProcessEnv>;
  /**
   * The daemon's shared child env overrides. Applying them at warmup keeps the
   * standby fingerprint equal to a cold spawn's for every workspace that uses
   * the same shared overrides; per-channel private keys stay excluded and are
   * delivered in the bind frame instead.
   */
  readonly childEnvOverrides?: Readonly<Record<string, string | undefined>>;
  readonly processRegistry: ProcessRegistry;
  readonly childHeapPolicy?: ChildHeapPolicy;
  readonly pipeLimits?: NdJsonStreamLimits;
  readonly extraArgs?: readonly string[];
  readonly onDiagnosticLine?: (
    line: string,
    level?: 'info' | 'warn' | 'error',
  ) => void;
  readonly poolOverrides?: Partial<
    Pick<
      StandbyChannelPoolOptions,
      | 'initialWarmupDelayMs'
      | 'replenishDelayMs'
      | 'readyTimeoutMs'
      | 'claimTimeoutMs'
      | 'idleTtlMs'
      | 'baseBackoffMs'
      | 'maxBackoffMs'
      | 'maxConsecutiveFailures'
      | 'spawnProcess'
    >
  >;
}

/**
 * Creates a daemon-scoped single-slot ACP standby pool backed by an isolated
 * empty temporary directory so parked workers never inspect any user workspace.
 */
export function createServeAcpStandbyPool(
  options: ServeAcpStandbyPoolOptions,
): StandbyChannelPool | undefined {
  if (!options.enabled) {
    return undefined;
  }
  if (
    options.standbyPoolSize !== undefined &&
    (!Number.isInteger(options.standbyPoolSize) ||
      options.standbyPoolSize !== 1)
  ) {
    throw new RangeError('--standby-pool-size currently supports only 1.');
  }
  const standbyOnly = options.standbyOnly === true;
  if (
    !isServeAcpStandbyEnabled({ enabled: options.enabled, env: options.env })
  ) {
    return undefined;
  }
  // Under --standby-only, direct-bind forwards the workspace env delta
  // (including QWEN_RUNTIME_DIR and QWEN_CODE_MEMORY_BASE_DIR) without
  // requiring a fingerprint match, so relative runtime dirs only disable
  // non-standby-only pre-warming.
  if (!standbyOnly) {
    const runtimeEnvKey = [
      'QWEN_RUNTIME_DIR',
      'QWEN_CODE_MEMORY_BASE_DIR',
    ].find((key) => isStandbyRuntimeDirCwdRelative(options.env[key]));
    const relativeSource = isStandbyRuntimeDirCwdRelative(
      options.configuredRuntimeOutputDir,
    )
      ? 'advanced.runtimeOutputDir'
      : runtimeEnvKey;
    if (relativeSource) {
      options.onDiagnosticLine?.(
        `ACP standby pre-warming disabled: ${relativeSource} is workspace-relative, so a pre-warmed child could never be claimed`,
        'info',
      );
      return undefined;
    }
  }
  if (
    isStandbyWholeCliSandboxConfigured({
      configuredSandbox: options.configuredSandbox,
      env: options.env,
    })
  ) {
    options.onDiagnosticLine?.(
      'ACP standby pre-warming disabled: whole-CLI sandbox is configured, so a pre-warmed child would re-exec into the sandbox',
      'info',
    );
    return undefined;
  }

  let standbyCwd: string | undefined;
  let disposed = false;
  const ensureStandbyDir = (): string | undefined => {
    if (disposed) return undefined;
    if (standbyCwd !== undefined && fs.existsSync(standbyCwd)) {
      return standbyCwd;
    }
    standbyCwd = undefined;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-acp-standby-'));
    // Record before chmod so a chmod failure still leaves the directory
    // reachable by removeStandbyDir(); otherwise every retry leaks one.
    standbyCwd = dir;
    try {
      if (process.platform !== 'win32') {
        fs.chmodSync(dir, 0o700);
      }
    } catch (error) {
      standbyCwd = undefined;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of empty standby dir.
      }
      options.onDiagnosticLine?.(
        `ACP standby directory permissions unavailable: ${error instanceof Error ? error.message : String(error)}`,
        'warn',
      );
      // Rethrow so the pool backs off and eventually trips the breaker rather
      // than treating an unusable directory as "nothing to do".
      throw error;
    }
    return dir;
  };

  const removeStandbyDir = () => {
    disposed = true;
    const dir = standbyCwd;
    if (dir === undefined) return;
    standbyCwd = undefined;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of empty standby dir.
    }
  };

  const policy = options.childHeapPolicy?.snapshot();
  const enforcedCeiling =
    policy?.mode === 'enforce' &&
    policy.perChildCeilingMb !== null &&
    Number.isInteger(policy.perChildCeilingMb) &&
    policy.perChildCeilingMb > 0
      ? policy.perChildCeilingMb
      : undefined;

  return new StandbyChannelPool({
    processRegistry: options.processRegistry,
    childHeapPolicy: options.childHeapPolicy,
    onDiagnosticLine: options.onDiagnosticLine,
    createStandbyStderrSink: (pid) =>
      createStderrForwarder({
        prefix: `[serve pid=${pid} cwd=<standby>] `,
        onDiagnosticLine: options.onDiagnosticLine,
      }),
    resolveLaunchSpec: () => {
      const dir = ensureStandbyDir();
      if (!dir) return undefined;
      try {
        const sourceEnv = options.resolveEnv
          ? options.resolveEnv(dir)
          : options.env;
        const launch = prepareAcpChildLaunch({
          sourceEnv,
          childEnvOverrides: options.childEnvOverrides,
          enforcedCeiling,
          extraArgs: options.extraArgs,
        });
        return {
          execPath: process.execPath,
          cliEntry: launch.cliEntry,
          nodeArgs: launch.nodeArgs,
          cliArgs: launch.cliArgs,
          childEnv: launch.childEnv,
          standbyCwd: dir,
          pipeLimits: options.pipeLimits,
        };
      } catch (error) {
        // Rethrow so the pool accounts for the failure (backoff + breaker);
        // swallowing here would silently disable pre-warming for the daemon's
        // lifetime with no diagnostic.
        options.onDiagnosticLine?.(
          `ACP standby launch spec unavailable: ${error instanceof Error ? error.message : String(error)}`,
          'warn',
        );
        throw error;
      }
    },
    onDispose: removeStandbyDir,
    ...(standbyOnly
      ? {
          initialWarmupDelayMs: 0,
          idleTtlMs: 0,
          allowSingleChildCapacity: true,
          replenishMode: options.standbyReplenish ?? 'idle',
        }
      : options.standbyReplenish !== undefined
        ? { replenishMode: options.standbyReplenish }
        : {}),
    ...(options.hasLiveBoundChild
      ? { hasLiveBoundChild: options.hasLiveBoundChild }
      : {}),
    ...options.poolOverrides,
  });
}
