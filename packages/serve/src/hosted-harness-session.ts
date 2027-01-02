/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HostedHarnessReleaseReceipt } from '@qwen-code/qwen-code-core/managed-runtime/hosted-harness-release.js';
import { ManagedSessionStoreHttpError } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type { Application } from 'express';
import { randomUUID } from 'node:crypto';
import { runWithConcurrency } from './concurrency.js';
import type { HostedActionParkRefusal } from './hosted-action-parking.js';
import { HOSTED_UUID } from './hosted-file-history.js';
import type { HostedHarnessContract } from './hosted-harness-contract.js';
import { HostedHarnessInstance } from './hosted-harness-instance.js';
import { registerHostedAutomationRoutes } from './hosted-harness-session/automation-routes.js';
import {
  createHostedExtensionsManager,
  registerHostedConfigurationRoutes,
} from './hosted-harness-session/configuration-routes.js';
import { registerHostedEventPushRoute } from './hosted-harness-session/event-ingest.js';
import { registerHostedInteractionRoutes } from './hosted-harness-session/interaction-routes.js';
import {
  registerHostedCloseRoutes,
  registerHostedFileAndTitleRoutes,
  registerHostedLifecycleRoutes,
} from './hosted-harness-session/lifecycle-routes.js';
import { registerHostedObservationRoutes } from './hosted-harness-session/observation-routes.js';
import { createHostedRuntimeOwnership } from './hosted-harness-session/runtime-ownership.js';
import {
  error,
  identity,
  object,
} from './hosted-harness-session/session-http.js';
import { registerHostedSessionOpenRoutes } from './hosted-harness-session/session-open.js';
import type {
  HostedHarnessSessionOptions,
  HostedSession,
  HostedSessionOpenings,
  HostedSuspensionPollReport,
  HostedSuspensionStats,
} from './hosted-harness-session/session-state.js';
import {
  createHostedSessionSuspension,
  heldResources,
} from './hosted-harness-session/session-suspension.js';
import { registerHostedTakeoverRoutes } from './hosted-harness-session/takeover-routes.js';
import { registerHostedCancellationRoutes } from './hosted-harness-session/turn-cancellation.js';
import { registerHostedPromptRoute } from './hosted-harness-session/turn.js';
import { unconsumedInputs } from './hosted-wake-intake.js';
import { writeStderrLineSafe } from './support/utils/stdioHelpers.js';
import type { HostedWorkspaceBrokerOptions } from './hosted-workspace-broker.js';

export { reloadStableOwnerIds } from './hosted-harness-session/runtime-ownership.js';
export { parseChannelSubmitInput } from './hosted-harness-session/interaction-routes.js';
export { readHostedClassifierUserText } from './hosted-harness-session/wake-recovery.js';
export { wakeDispatchOwnsInput } from './hosted-harness-session/wake-recovery.js';
export { settleCrashedWakeTurnAftermath } from './hosted-harness-session/wake-recovery.js';
export { parkNeedsNoRuntimeSettlement } from './hosted-harness-session/turn-cancellation.js';
export { settleCancelledHookTurn } from './hosted-harness-session/turn-cancellation.js';
export { attributeShellReceipts } from './hosted-harness-session/workspace-restore.js';

// The most Turn slots the control plane accepts in one poll.
const MAX_TURN_SLOTS = 100;
// Writers renewed after a boot lease lapse re-acquire within this window.
const BOOT_LEASE_RENEW_SPREAD_MS = 10_000;
// Sessions one drain pass hands over at a time.
const OWNERSHIP_DRAIN_CONCURRENCY = 8;

function isSupersededPlacementStoreError(
  cause: unknown,
): cause is ManagedSessionStoreHttpError {
  if (!(cause instanceof ManagedSessionStoreHttpError)) return false;
  if (cause.status === 403)
    return cause.remoteCode === 'writer_credential_invalid';
  return (
    cause.status === 409 &&
    (cause.remoteCode === 'harness_placement_changed' ||
      cause.remoteCode === 'harness_placement_released' ||
      cause.remoteCode === 'managed_session_writer_conflict')
  );
}

const MAX_REOPEN_SAMPLES = 64;

export function createHostedSuspensionMetrics(): {
  readonly stats: HostedSuspensionStats;
  readonly snapshot: () => HostedSuspensionStats;
  readonly recordApprovalColdOpen: (storeMs: number, totalMs: number) => void;
  readonly recordApprovalRecoveryStart: (durationMs: number) => void;
  readonly peekReport: () =>
    | {
        readonly report: HostedSuspensionPollReport;
        readonly ack: () => void;
      }
    | undefined;
} {
  let nextSampleSeq = 0;
  type ReopenSampleEntry = { readonly seq: number; readonly ms: number };
  const approvalColdOpenStoreSamples: ReopenSampleEntry[] = [];
  const approvalColdOpenTotalSamples: ReopenSampleEntry[] = [];
  const approvalRecoveryStartSamples: ReopenSampleEntry[] = [];

  const pushSample = (bucket: ReopenSampleEntry[], value: number): void => {
    const clamped = Math.max(0, Math.round(value));
    if (bucket.length >= MAX_REOPEN_SAMPLES) bucket.shift();
    bucket.push({ seq: ++nextSampleSeq, ms: clamped });
  };

  const dropSamplesThrough = (
    bucket: ReopenSampleEntry[],
    throughSeq: number,
  ): void => {
    while (bucket.length > 0 && bucket[0].seq <= throughSeq) bucket.shift();
  };

  const stats: HostedSuspensionStats = {
    cleanSuspensions: 0,
    revertedAttempts: 0,
    eligibilityFailures: 0,
    blockedTeardowns: 0,
    reconciledGates: 0,
    openBusyRefusals: 0,
    coldOpens: 0,
    coldOpenTotalMs: 0,
    coldOpenStoreMs: 0,
    mcpReadyMs: 0,
    approvalColdOpens: 0,
    approvalColdOpenTotalMs: 0,
    approvalColdOpenStoreMs: 0,
    approvalRecoveryStarts: 0,
    approvalRecoveryStartMs: 0,
    parkRefusals: {} as Partial<Record<HostedActionParkRefusal, number>>,
  };

  const ackedStats = {
    cleanSuspensions: 0,
    revertedAttempts: 0,
    eligibilityFailures: 0,
    blockedTeardowns: 0,
    reconciledGates: 0,
    openBusyRefusals: 0,
    coldOpens: 0,
    parkRefusals: {} as Partial<Record<HostedActionParkRefusal, number>>,
  };

  const recordApprovalColdOpen = (storeMs: number, totalMs: number): void => {
    const clampedStore = Math.max(0, Math.round(storeMs));
    const clampedTotal = Math.max(0, Math.round(totalMs));
    stats.approvalColdOpens += 1;
    stats.approvalColdOpenStoreMs += clampedStore;
    stats.approvalColdOpenTotalMs += clampedTotal;
    pushSample(approvalColdOpenStoreSamples, clampedStore);
    pushSample(approvalColdOpenTotalSamples, clampedTotal);
  };

  const recordApprovalRecoveryStart = (durationMs: number): void => {
    const clamped = Math.max(0, Math.round(durationMs));
    stats.approvalRecoveryStarts += 1;
    stats.approvalRecoveryStartMs += clamped;
    pushSample(approvalRecoveryStartSamples, clamped);
  };

  const peekReport = () => {
    const storeThrough = approvalColdOpenStoreSamples.at(-1)?.seq ?? 0;
    const totalThrough = approvalColdOpenTotalSamples.at(-1)?.seq ?? 0;
    const recoveryThrough = approvalRecoveryStartSamples.at(-1)?.seq ?? 0;
    const parkRefusals: Partial<Record<HostedActionParkRefusal, number>> = {};
    let hasRefusalDelta = false;
    for (const [reason, total] of Object.entries(stats.parkRefusals) as Array<
      [HostedActionParkRefusal, number | undefined]
    >) {
      const delta = (total ?? 0) - (ackedStats.parkRefusals[reason] ?? 0);
      if (delta > 0) {
        parkRefusals[reason] = delta;
        hasRefusalDelta = true;
      }
    }
    const report: HostedSuspensionPollReport = {
      cleanSuspensions: Math.max(
        0,
        stats.cleanSuspensions - ackedStats.cleanSuspensions,
      ),
      revertedAttempts: Math.max(
        0,
        stats.revertedAttempts - ackedStats.revertedAttempts,
      ),
      eligibilityFailures: Math.max(
        0,
        stats.eligibilityFailures - ackedStats.eligibilityFailures,
      ),
      blockedTeardowns: Math.max(
        0,
        stats.blockedTeardowns - ackedStats.blockedTeardowns,
      ),
      reconciledGates: Math.max(
        0,
        stats.reconciledGates - ackedStats.reconciledGates,
      ),
      openBusyRefusals: Math.max(
        0,
        stats.openBusyRefusals - ackedStats.openBusyRefusals,
      ),
      coldOpens: Math.max(0, stats.coldOpens - ackedStats.coldOpens),
      parkRefusals,
      approvalColdOpenStoreSamplesMs: approvalColdOpenStoreSamples.map(
        (entry) => entry.ms,
      ),
      approvalColdOpenTotalSamplesMs: approvalColdOpenTotalSamples.map(
        (entry) => entry.ms,
      ),
      approvalRecoveryStartSamplesMs: approvalRecoveryStartSamples.map(
        (entry) => entry.ms,
      ),
    };
    const hasData =
      hasRefusalDelta ||
      report.cleanSuspensions > 0 ||
      report.revertedAttempts > 0 ||
      report.eligibilityFailures > 0 ||
      report.blockedTeardowns > 0 ||
      report.reconciledGates > 0 ||
      report.openBusyRefusals > 0 ||
      report.coldOpens > 0 ||
      report.approvalColdOpenStoreSamplesMs.length > 0 ||
      report.approvalColdOpenTotalSamplesMs.length > 0 ||
      report.approvalRecoveryStartSamplesMs.length > 0;
    if (!hasData) return undefined;
    let acknowledged = false;
    return {
      report,
      ack: () => {
        if (acknowledged) return;
        acknowledged = true;
        ackedStats.cleanSuspensions += report.cleanSuspensions;
        ackedStats.revertedAttempts += report.revertedAttempts;
        ackedStats.eligibilityFailures += report.eligibilityFailures;
        ackedStats.blockedTeardowns += report.blockedTeardowns;
        ackedStats.reconciledGates += report.reconciledGates;
        ackedStats.openBusyRefusals += report.openBusyRefusals;
        ackedStats.coldOpens += report.coldOpens;
        for (const [reason, delta] of Object.entries(parkRefusals) as Array<
          [HostedActionParkRefusal, number | undefined]
        >) {
          ackedStats.parkRefusals[reason] =
            (ackedStats.parkRefusals[reason] ?? 0) + (delta ?? 0);
        }
        if (storeThrough > 0)
          dropSamplesThrough(approvalColdOpenStoreSamples, storeThrough);
        if (totalThrough > 0)
          dropSamplesThrough(approvalColdOpenTotalSamples, totalThrough);
        if (recoveryThrough > 0)
          dropSamplesThrough(approvalRecoveryStartSamples, recoveryThrough);
      },
    };
  };

  return {
    stats,
    snapshot: () => ({
      ...stats,
      parkRefusals: { ...stats.parkRefusals },
    }),
    recordApprovalColdOpen,
    recordApprovalRecoveryStart,
    peekReport,
  };
}

export function registerHostedHarnessSessionRoutes(
  app: Application,
  contract: HostedHarnessContract,
  cwd: string,
  brokerOptions?: HostedWorkspaceBrokerOptions,
  options?: HostedHarnessSessionOptions,
): {
  owns: (id: string) => boolean;
  accepting: () => boolean;
  beginDrain: () => void;
  instanceState: () => 'ACCEPTING' | 'QUIESCING' | 'DRAINED';
  isDrained: () => boolean;
  freeClaimSlots: () => number;
  freeTurnSlots: (delivering: ReadonlySet<string>) => number | undefined;
  stopWriterRenewal: (id: string) => void;
  renewWriters: () => void;
  beginOperation?: () => () => void;
  suspensionStats: () => HostedSuspensionStats;
  peekSuspensionReport: () =>
    | {
        readonly report: HostedSuspensionPollReport;
        readonly ack: () => void;
      }
    | undefined;
} {
  // The owed mount handbacks of recovery-blocked turns (#13800) outlive
  // their Session, whose close never frees a parked turn's mount; the
  // daemon owns them and stops them at shutdown.
  let ownershipDrainTimer: ReturnType<typeof setInterval> | undefined;

  let ownershipDrainStopped = false;

  const mountHandbacks = new Set<() => void>();

  (
    app.locals as { stopHostedMountHandbacks?: () => void }
  ).stopHostedMountHandbacks = () => {
    ownershipDrainStopped = true;
    if (ownershipDrainTimer) clearInterval(ownershipDrainTimer);
    for (const stop of [...mountHandbacks]) stop();
  };

  if (brokerOptions) brokerOptions = { ...brokerOptions, mountHandbacks };

  const sessions = new Map<string, HostedSession>();

  const {
    stats: suspensionStats,
    snapshot: suspensionStatsSnapshot,
    recordApprovalColdOpen,
    recordApprovalRecoveryStart,
    peekReport: peekSuspensionReport,
  } = createHostedSuspensionMetrics();

  const openings: HostedSessionOpenings = {
    inFlight: new Set(),
    unresolved: new Set(),
    reconciliations: 0,
  };

  const epoch = contract.bootId.replaceAll('-', '_');

  const released = new Map<
    string,
    { clientId: string; receipt: HostedHarnessReleaseReceipt }
  >();

  const instance =
    contract.instanceId === undefined
      ? undefined
      : new HostedHarnessInstance(
          { ...contract, instanceId: contract.instanceId },
          () => ({
            attachedSessions: sessions.size,
            activeTurns: [...sessions.values()].filter(
              (session) => session.active,
            ).length,
            openingSessions:
              openings.inFlight.size +
              openings.unresolved.size +
              openings.reconciliations,
            pendingInputs: [...sessions.values()].reduce(
              (sum, session) =>
                sum +
                unconsumedInputs(
                  session.managed.authority.eventOutline(
                    session.managed.authority.committedSequence,
                  ),
                ).length,
              0,
            ),
            heldResources: [...sessions.values()].reduce(
              (sum, session) => sum + heldResources(session),
              mountHandbacks.size,
            ),
            pendingPublications: [...sessions.values()].filter(
              (session) =>
                session.shell?.publisher || session.backgroundLane?.publisher,
            ).length,
          }),
          () => startOwnershipDrain(),
          () => suspensionStats,
        );

  const acceptingWork = () => instance?.accepting !== false;

  const ownership = createHostedRuntimeOwnership(brokerOptions);
  const {
    releaseLeaseNow,
    releaseOrphanedConfigOwners,
    releaseRecoveredRuntime,
    cleanupOriginalRecovery,
  } = ownership;
  const suspension = createHostedSessionSuspension({
    sessions,
    openings,
    released,
    instance,
    options,
    brokerOptions,
    suspensionStats,
    releaseLeaseNow,
  });
  const {
    releaseIdleOwner,
    parkWaitingTurn,
    evictSupersededResident,
    dropSuspension,
  } = suspension;
  const extensionsManager = createHostedExtensionsManager(
    brokerOptions,
    contract,
  );

  if (instance) {
    instance.register(app);
    app.use('/session', instance.track);
    app.post('/session/:id/ownership:release', async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const body = object(req.body);
      const operationId = body?.['operationId'];
      const placementEpoch = body?.['placementEpoch'];
      if (
        !body ||
        Object.keys(body).sort().join(',') !== 'operationId,placementEpoch' ||
        typeof operationId !== 'string' ||
        !HOSTED_UUID.test(operationId) ||
        !Number.isSafeInteger(placementEpoch) ||
        (placementEpoch as number) < 1
      )
        return error(res, 400, 'invalid_hosted_ownership_release');
      const previous = released.get(req.params['id']);
      if (
        previous &&
        previous.clientId === req.get('X-Qwen-Client-Id') &&
        previous.receipt.operationId === operationId &&
        previous.receipt.placementEpoch === placementEpoch
      )
        return res.json(previous.receipt);
      const session = identity(req, sessions);
      if (!session) return error(res, 404, 'hosted_session_not_found');
      if (
        instance.accepting ||
        session.placement?.placementEpoch !== placementEpoch
      )
        return error(res, 409, 'hosted_ownership_release_conflict');
      if (
        session.ownershipRelease &&
        session.ownershipRelease.operationId !== operationId
      )
        return error(res, 409, 'hosted_ownership_release_conflict');
      try {
        const receipt = await releaseIdleOwner(
          req.params['id'],
          session,
          operationId,
        );
        if (!receipt) return error(res, 409, 'hosted_ownership_release_busy');
        res.json(receipt);
      } catch {
        error(res, 503, 'hosted_ownership_release_unresolved');
      }
    });
  }

  function startOwnershipDrain(): void {
    if (ownershipDrainTimer || ownershipDrainStopped) return;
    const releasing = new Set<string>();
    // Passes overlap, so an owner that is slow to close delays no Session that
    // becomes idle after it.
    const pass = async () => {
      if (ownershipDrainStopped) return;
      await runWithConcurrency(
        [...sessions],
        OWNERSHIP_DRAIN_CONCURRENCY,
        async ([sessionId, session]) => {
          if (releasing.has(sessionId) || sessions.get(sessionId) !== session)
            return;
          releasing.add(sessionId);
          try {
            await parkWaitingTurn(sessionId);
            await releaseIdleOwner(
              sessionId,
              session,
              session.ownershipRelease?.operationId ?? randomUUID(),
            );
          } catch {
            // Unknown work or a missing Store keeps this owner attached.
          } finally {
            releasing.delete(sessionId);
          }
        },
        { shouldStop: () => ownershipDrainStopped },
      );
      if (instance?.snapshot().state === 'DRAINED' && ownershipDrainTimer) {
        clearInterval(ownershipDrainTimer);
        ownershipDrainTimer = undefined;
      }
    };
    ownershipDrainTimer = setInterval(() => {
      void pass();
    }, 500);
    ownershipDrainTimer.unref();
    void pass();
  }

  const { freeColdOpenSlots } = registerHostedSessionOpenRoutes({
    app,
    sessions,
    openings,
    contract,
    cwd,
    brokerOptions,
    instance,
    options,
    epoch,
    acceptingWork,
    suspensionStats,
    recordApprovalColdOpen,
    recordApprovalRecoveryStart,
    suspension,
    ownership,
    extensionsManager,
  });
  registerHostedLifecycleRoutes({
    app,
    sessions,
    contract,
    brokerOptions,
    releaseOrphanedConfigOwners,
    releaseLeaseNow,
  });
  registerHostedPromptRoute({
    app,
    sessions,
    epoch,
    instance,
    brokerOptions,
    suspensionStats,
    cwd,
    releaseRecoveredRuntime,
    evictSupersededResident,
  });
  registerHostedConfigurationRoutes({
    app,
    sessions,
    brokerOptions,
    contract,
    extensionsManager,
  });
  registerHostedInteractionRoutes(app, sessions);
  registerHostedTakeoverRoutes({
    app,
    sessions,
    epoch,
    cwd,
    brokerOptions,
    releaseRecoveredRuntime,
  });
  registerHostedObservationRoutes({
    app,
    sessions,
    epoch,
    options,
    cleanupOriginalRecovery,
  });
  registerHostedEventPushRoute(app, sessions, epoch);
  registerHostedCancellationRoutes(app, sessions);
  registerHostedFileAndTitleRoutes({ app, sessions, brokerOptions });
  registerHostedAutomationRoutes(app, sessions);
  registerHostedCloseRoutes({
    app,
    sessions,
    brokerOptions,
    releaseOrphanedConfigOwners,
    releaseLeaseNow,
    dropSuspension,
  });

  return {
    accepting: acceptingWork,
    beginDrain: () => {
      instance?.beginDrain();
    },
    instanceState: () => instance?.state() ?? 'ACCEPTING',
    isDrained: () =>
      instance ? instance.snapshot().state === 'DRAINED' : sessions.size === 0,
    freeClaimSlots: () => {
      if (!acceptingWork()) return 0;
      const max = options?.maxSessions;
      if (max === undefined) return freeColdOpenSlots();
      // Counts only claims: a push create past the limit is still served.
      // A reopening resident appears in both collections until its open finishes.
      const held = new Set([...sessions.keys(), ...openings.inFlight]).size;
      return Math.max(0, Math.min(freeColdOpenSlots(), max - held));
    },
    // Undefined without a limit or while draining, so prompts are not held
    // back: a draining Harness refuses them at once.
    freeTurnSlots: (delivering) => {
      const max = options?.maxTurns;
      if (max === undefined || !acceptingWork()) return undefined;
      const busy = new Set([...delivering].map((id) => id.toLowerCase()));
      for (const [id, session] of sessions)
        if (
          session.active
            ? !session.active.childWaits
            : session.recoveredTurn !== undefined
        )
          busy.add(id.toLowerCase());
      return Math.min(MAX_TURN_SLOTS, Math.max(0, max - busy.size));
    },
    stopWriterRenewal: (id) => {
      const session =
        sessions.get(id) ??
        [...sessions.entries()].find(
          ([candidate]) => candidate.toLowerCase() === id.toLowerCase(),
        )?.[1];
      if (!session) return;
      // Activation renewal calls /writers:renew too, which extends both leases.
      // Paused, not stopped: a boot lease at a new epoch resumes both.
      session.stores?.pauseWriterRenewal();
      session.managed.pauseRenewal();
    },
    renewWriters: () => {
      for (const [id, session] of sessions) {
        // Spread over the window, so a boot holding many Sessions does not
        // re-acquire them all at once.
        const timer = setTimeout(
          () => {
            if (
              sessions.get(id) !== session ||
              session.suspension?.teardownStarted === true ||
              session.suspension?.gate === 'blocked'
            )
              return;
            void session.stores
              ?.resumeWriterRenewal()
              .then((renewing) => {
                if (renewing && sessions.get(id) === session)
                  session.managed.resumeRenewal();
              })
              .catch((cause: unknown) => {
                if (
                  session.placement !== undefined &&
                  isSupersededPlacementStoreError(cause)
                ) {
                  void evictSupersededResident(
                    id,
                    session,
                    `renewal:${cause.remoteCode}`,
                  )
                    .then((outcome) => {
                      if (outcome !== 'evicted')
                        writeStderrLineSafe(
                          `qwen serve: skipped eviction of superseded Hosted Session ${id} (${cause.remoteCode}): ${outcome}.`,
                        );
                    })
                    .catch((evictCause: unknown) =>
                      writeStderrLineSafe(
                        `qwen serve: evicting superseded Hosted Session ${id} after ${cause.remoteCode} failed: ${evictCause instanceof Error ? evictCause.message : String(evictCause)}`,
                      ),
                    );
                  return;
                }
                writeStderrLineSafe(
                  `qwen serve: renewing the writer of Session ${id} after a boot lease lapse failed: ${cause instanceof Error ? cause.message : String(cause)}`,
                );
              });
          },
          Math.floor(Math.random() * BOOT_LEASE_RENEW_SPREAD_MS),
        );
        timer.unref();
      }
    },
    beginOperation: instance?.beginOperation,
    owns: (id) =>
      [...sessions.keys(), ...openings.inFlight].some(
        (candidate) => candidate.toLowerCase() === id.toLowerCase(),
      ),
    suspensionStats: suspensionStatsSnapshot,
    peekSuspensionReport,
  };
}
