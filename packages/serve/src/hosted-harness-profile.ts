/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolveManagedRuntimeBrokerBaseUrl } from './managed-runtime-broker-url.js';
import type { ServeOptions } from './types.js';
import {
  HOSTED_HARNESS_WORK_URL_ENV,
  isHostedHarnessCapabilityDigest,
} from './hosted-harness-contract.js';
import { resolveHostedHarnessWorkUrl } from './hosted-harness-work-poll.js';
import { isLoopbackBind } from './loopback-binds.js';

const HOSTED_HARNESS_MAX_SESSIONS_ENV = 'QWEN_HOSTED_HARNESS_MAX_SESSIONS';
const HOSTED_HARNESS_MAX_TURNS_ENV = 'QWEN_HOSTED_HARNESS_MAX_TURNS';
export const HOSTED_HARNESS_MAX_IMPORTS_ENV = 'QWEN_HOSTED_HARNESS_MAX_IMPORTS';
export const DEFAULT_HOSTED_HARNESS_MAX_IMPORTS = 2;
export const HOSTED_HARNESS_DRAIN_TIMEOUT_MS_ENV =
  'QWEN_HOSTED_HARNESS_DRAIN_TIMEOUT_MS';
export const DEFAULT_HOSTED_HARNESS_DRAIN_TIMEOUT_MS = 45_000;

export function isHostedHarnessPullMode(
  opts: Pick<ServeOptions, 'profile'>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    opts.profile === 'hosted-harness' &&
    env[HOSTED_HARNESS_WORK_URL_ENV] !== undefined
  );
}

function positiveLimit(name: string): number | undefined {
  const value = process.env[name];
  if (value === undefined) return undefined;
  if (!/^[1-9][0-9]{0,8}$/u.test(value))
    throw new Error(`${name} must be a positive integer.`);
  return Number(value);
}

export function hostedHarnessMaxSessions(): number | undefined {
  return positiveLimit(HOSTED_HARNESS_MAX_SESSIONS_ENV);
}

/** Turns this Harness runs at once before the control plane holds its prompts back. */
export function hostedHarnessMaxTurns(): number | undefined {
  return positiveLimit(HOSTED_HARNESS_MAX_TURNS_ENV);
}

/** Concurrent JSONL session imports this Harness runs at once. */
export function hostedHarnessMaxImports(): number {
  return (
    positiveLimit(HOSTED_HARNESS_MAX_IMPORTS_ENV) ??
    DEFAULT_HOSTED_HARNESS_MAX_IMPORTS
  );
}

const HOSTED_RECOVERY_IMAGE_ENV = 'QWEN_HOSTED_RECOVERY_IMAGE';

/**
 * How Hosted Sessions use recovery images: `publish` binds them at seal,
 * `shadow` also checks each one against a full replay, `read` restores from
 * them. Off when unset.
 */
export function hostedRecoveryImages():
  | 'publish'
  | 'shadow'
  | 'read'
  | undefined {
  const value = process.env[HOSTED_RECOVERY_IMAGE_ENV];
  if (
    value === undefined ||
    value === 'publish' ||
    value === 'shadow' ||
    value === 'read'
  )
    return value;
  throw new Error(
    `${HOSTED_RECOVERY_IMAGE_ENV} must be publish, shadow or read.`,
  );
}

export function hostedHarnessDrainTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const value = env[HOSTED_HARNESS_DRAIN_TIMEOUT_MS_ENV];
  if (value === undefined) return DEFAULT_HOSTED_HARNESS_DRAIN_TIMEOUT_MS;
  if (!/^[1-9][0-9]{0,8}$/u.test(value))
    throw new Error(
      `${HOSTED_HARNESS_DRAIN_TIMEOUT_MS_ENV} must be a positive integer.`,
    );
  return Number(value);
}

export function validateHostedHarnessProfile(
  opts: Omit<ServeOptions, 'workspace'>,
): void {
  if (
    opts.experimentalManagedAgents ||
    opts.experimentalManagedRuntimeWorker ||
    opts.experimentalManagedRuntimeAutoLocal ||
    opts.experimentalManagedRuntimeUrl !== undefined ||
    opts.experimentalManagedRuntimeToken !== undefined
  ) {
    throw new Error(
      'Experimental Managed Gateway and Runtime worker modes are not implemented.',
    );
  }
  if (opts.profile !== 'hosted-harness') {
    if (
      opts.managedRuntimeBrokerUrl === undefined &&
      opts.managedRuntimeBrokerToken === undefined &&
      opts.managedRuntimeBrokerRequireTls !== false &&
      opts.hostedHarnessCapabilityDigest === undefined
    ) {
      return;
    }
    throw new Error('Hosted Harness options require --profile hosted-harness.');
  }
  const workUrl = process.env[HOSTED_HARNESS_WORK_URL_ENV];
  if (workUrl === undefined && !isLoopbackBind(opts.hostname)) {
    throw new Error('--profile hosted-harness requires a loopback --hostname.');
  }
  if (opts.mode !== 'http-bridge') {
    throw new Error('--profile hosted-harness requires --http-bridge.');
  }
  if (!opts.token?.trim()) {
    throw new Error('--profile hosted-harness requires a bearer token.');
  }
  if (opts.serveWebShell !== false) {
    throw new Error('--profile hosted-harness requires --no-web.');
  }
  if (
    opts.enableSessionShell ||
    opts.channelSelection !== undefined ||
    opts.clientMcpOverWs ||
    opts.cdpTunnelOverWs
  ) {
    throw new Error(
      '--profile hosted-harness does not serve shells, channels, or WebSocket tunnels.',
    );
  }
  if (opts.allowOrigins?.length) {
    throw new Error(
      '--profile hosted-harness does not accept browser origins.',
    );
  }
  if (opts.experimentalPairedEngines) {
    throw new Error(
      '--profile hosted-harness does not pair execution engines.',
    );
  }
  if (
    opts.standbyOnly === true ||
    opts.standbyPoolSize !== undefined ||
    opts.standbyReplenish !== undefined
  ) {
    throw new Error(
      '--profile hosted-harness does not support standby mode options.',
    );
  }
  if (
    opts.managedRuntimeBrokerUrl !== undefined ||
    opts.managedRuntimeBrokerToken !== undefined
  ) {
    if (
      !opts.managedRuntimeBrokerUrl ||
      !opts.managedRuntimeBrokerToken?.trim()
    ) {
      throw new Error('Hosted Runtime Broker requires both URL and token.');
    }
    resolveManagedRuntimeBrokerBaseUrl(
      opts.managedRuntimeBrokerUrl,
      opts.managedRuntimeBrokerRequireTls,
    );
  }
  if (
    !opts.hostedHarnessCapabilityDigest ||
    !isHostedHarnessCapabilityDigest(opts.hostedHarnessCapabilityDigest)
  ) {
    throw new Error(
      '--profile hosted-harness requires a sha256 capability digest.',
    );
  }
  if (workUrl !== undefined) {
    resolveHostedHarnessWorkUrl(workUrl);
    if (process.env['QWEN_HOSTED_HARNESS_INSTANCE_ID'] === undefined)
      throw new Error(
        `${HOSTED_HARNESS_WORK_URL_ENV} requires QWEN_HOSTED_HARNESS_INSTANCE_ID.`,
      );
    if (opts.tlsCert !== undefined || opts.tlsKey !== undefined)
      throw new Error(
        `${HOSTED_HARNESS_WORK_URL_ENV} runs without a local HTTP listener and does not support TLS.`,
      );
  }
  hostedHarnessMaxSessions();
  hostedHarnessMaxTurns();
  hostedHarnessMaxImports();
  hostedHarnessDrainTimeoutMs();
  hostedRecoveryImages();
}
