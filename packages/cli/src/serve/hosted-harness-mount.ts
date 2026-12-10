/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application } from 'express';
import type { DaemonLogger } from './daemon-logger.js';
import type { HostedHarnessContract } from './hosted-harness-contract.js';
import {
  HostedHarnessHealthReporter,
  resolveHostedHarnessHealthFile,
} from './hosted-harness-health.js';
import { createHostedHarnessLocalDispatch } from './hosted-harness-local-dispatch.js';
import {
  hostedHarnessDrainTimeoutMs,
  hostedHarnessMaxSessions,
  hostedHarnessMaxTurns,
} from './hosted-harness-profile.js';
import { registerHostedHarnessSessionRoutes } from './hosted-harness-session.js';
import {
  resolveHostedHarnessWorkUrl,
  startHostedHarnessWorkPoll,
} from './hosted-harness-work-poll.js';
import { registerHostedPackagePreparation } from './hosted-package-preparation.js';
import { registerHostedSideQueryRoutes } from './hosted-side-query.js';
import { formatHostForAuthority } from './loopback-binds.js';
import type { SseAdmissionCaps } from './daemon-status.js';
import type { ServeOptions } from './types.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

  let stopHostedPackagePreparation: (() => Promise<void>) | undefined;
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
  stopHostedPackagePreparation = preparation.close;
  registerHostedSideQueryRoutes(routeTarget, hostedHarness, ordinary);

  if (workUrl !== undefined && instanceId !== undefined) {
    const host = formatHostForAuthority(opts.hostname);
    const health = new HostedHarnessHealthReporter(
      resolveHostedHarnessHealthFile(),
      instanceId,
      hostedHarness.bootId,
      ordinary.instanceState,
    );
    const dispatch = createHostedHarnessLocalDispatch(parentApp, {
      token: opts.token!,
      host: () => `${host}:${getPort()}`,
    });
    const stop = startHostedHarnessWorkPoll({
      workUrl,
      dispatch,
      token: opts.token!,
      contract: { ...hostedHarness, instanceId },
      freeSlots: ordinary.freeClaimSlots,
      preparationSlots: preparation.freeSlots,
      turnSlots: ordinary.freeTurnSlots,
      owns: ordinary.owns,
      stopWriterRenewal: ordinary.stopWriterRenewal,
      health,
    });
    stopHostedWorkPoll = stop;
    let hostedHarnessDrain: Promise<void> | undefined;
    drainHostedHarness = () => {
      hostedHarnessDrain ??= (async () => {
        ordinary.beginDrain();
        health.record();
        const deadline = Date.now() + hostedHarnessDrainTimeoutMs();
        while (
          (!ordinary.isDrained() ||
            preparation.activeCount() > 0 ||
            stop.inFlightCount() > 0) &&
          Date.now() < deadline
        ) {
          await delay(Math.min(100, Math.max(1, deadline - Date.now())));
        }
        await preparation.close();
        await stop();
        (
          parentApp.locals as { stopHostedMountHandbacks?: () => void }
        ).stopHostedMountHandbacks?.();
      })();
      return hostedHarnessDrain;
    };
    (
      parentApp.locals as {
        drainHostedHarness?: () => Promise<void>;
        stopHostedWorkPoll?: () => void;
      }
    ).drainHostedHarness = drainHostedHarness;
    // A runtime app disposed without its app drain stops here.
    (
      parentApp.locals as { stopHostedWorkPoll?: () => void }
    ).stopHostedWorkPoll = () => void stop();
  }

  return {
    stopHostedPackagePreparation,
    stopHostedWorkPoll,
    drainHostedHarness,
  };
}
