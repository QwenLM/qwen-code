/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application } from 'express';
import type { DaemonLogger } from './daemon-logger.js';
import type { HostedHarnessContract } from './hosted-harness-contract.js';
import {
  hostedHarnessDrainTimeoutMs,
  hostedHarnessMaxImports,
  hostedHarnessMaxSessions,
  hostedHarnessMaxTurns,
} from './hosted-harness-profile.js';
import { registerHostedHarnessSessionRoutes } from './hosted-harness-session.js';
import {
  attachHostedHarnessWorkPull,
  resolveHostedHarnessWorkUrl,
} from './hosted-harness-work-poll.js';
import { registerHostedPackagePreparation } from './hosted-package-preparation.js';
import { registerHostedSessionImport } from './hosted-session-import.js';
import { registerHostedSideQueryRoutes } from './hosted-side-query.js';
import { formatHostForAuthority } from './loopback-binds.js';
import type { SseAdmissionCaps } from './daemon-status.js';
import type { ServeOptions } from './types.js';

export interface MountHostedHarnessSubsystemInput {
  /** Router or Express application on which hosted-harness routes are mounted. */
  routeTarget: Application;
  /** Parent Express application owning `app.locals` and local dispatch. */
  parentApp: Application;
  hostedHarness: HostedHarnessContract;
  opts: ServeOptions;
  getPort: () => number;
  primaryBoundWorkspace: string;
  configuredWorkUrl: string | undefined;
  sseAdmissionCaps: SseAdmissionCaps;
  daemonLog?: DaemonLogger;
}

export interface MountedHostedHarnessSubsystem {
  stopHostedPackagePreparation?: () => Promise<void>;
  stopHostedSessionImport?: () => Promise<void>;
  stopHostedWorkPoll?: () => Promise<void>;
  drainHostedHarness?: () => Promise<void>;
}

/**
 * Mounts the Hosted Harness HTTP routes, package preparation, side-query
 * endpoints, health reporter, and optional pull-mode work poller. Kept in its
 * own module so default local `qwen serve` daemons never evaluate the hosted
 * runtime, `@google/genai`, or CLI `Config` loader at startup.
 */
export function mountHostedHarnessSubsystem(
  input: MountHostedHarnessSubsystemInput,
): MountedHostedHarnessSubsystem {
  const {
    routeTarget,
    parentApp,
    hostedHarness,
    opts,
    getPort,
    primaryBoundWorkspace,
    configuredWorkUrl,
    sseAdmissionCaps,
    daemonLog,
  } = input;

  let stopHostedWorkPoll: (() => Promise<void>) | undefined;
  let drainHostedHarness: (() => Promise<void>) | undefined;

  const { instanceId } = hostedHarness;
  const workUrl =
    configuredWorkUrl !== undefined && instanceId !== undefined
      ? resolveHostedHarnessWorkUrl(configuredWorkUrl)
      : undefined;
  const broker =
    opts.managedRuntimeBrokerUrl && opts.managedRuntimeBrokerToken
      ? {
          baseUrl: opts.managedRuntimeBrokerUrl,
          token: opts.managedRuntimeBrokerToken,
          requireTls: opts.managedRuntimeBrokerRequireTls,
        }
      : undefined;
  const ordinary = registerHostedHarnessSessionRoutes(
    routeTarget,
    hostedHarness,
    primaryBoundWorkspace,
    broker,
    {
      sseAdmissionCaps,
      daemonLog,
      maxSessions: hostedHarnessMaxSessions(),
      maxTurns: hostedHarnessMaxTurns(),
      // Only the validated work origin may carry both plaintext protocols.
      ...(workUrl?.protocol === 'http:'
        ? { insecureSessionStoreOrigin: workUrl.origin }
        : {}),
    },
  );
  const preparation = registerHostedPackagePreparation(
    routeTarget,
    hostedHarness,
    ordinary,
  );
  const stopHostedPackagePreparation = preparation.close;
  const sessionImports = registerHostedSessionImport(
    routeTarget,
    hostedHarness,
    ordinary,
    {
      maxConcurrentImports: hostedHarnessMaxImports(),
      ...(workUrl?.protocol === 'http:'
        ? { insecureOrigin: workUrl.origin }
        : {}),
    },
  );
  const stopHostedSessionImport = sessionImports.close;
  registerHostedSideQueryRoutes(routeTarget, hostedHarness, ordinary);

  if (workUrl !== undefined && instanceId !== undefined) {
    ({ stopHostedWorkPoll, drainHostedHarness } = attachHostedHarnessWorkPull({
      app: parentApp,
      workUrl,
      instanceId,
      token: opts.token!,
      host: formatHostForAuthority(opts.hostname),
      getPort,
      contract: hostedHarness,
      drainTimeoutMs: hostedHarnessDrainTimeoutMs,
      ordinary,
      preparation,
      sessionImports,
    }));
  }

  return {
    stopHostedPackagePreparation,
    stopHostedSessionImport,
    stopHostedWorkPoll,
    drainHostedHarness,
  };
}
