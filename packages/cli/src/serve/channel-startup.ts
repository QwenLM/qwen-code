/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { sanitizeLogText } from '@qwen-code/channel-base';
import { channelSelectionNames } from './channel-selection.js';
import type { ChannelRestoreFailureInput } from './channel-restore-failures.js';
import { normalizeWorkerDiagnostic } from './channel-worker-diagnostics.js';
import type { ChannelWorkerGroupSnapshot } from './channel-worker-group.js';
import type {
  ChannelWorkerControlState,
  ChannelWorkerManager,
} from './channel-worker-manager.js';
import type {
  ChannelStartupAttemptFailure,
  ChannelWorkerSnapshot,
} from './channel-worker-supervisor.js';
import type { ChannelWorkspaceGroup } from './channel-workspace-grouping.js';
import { ExtraCaInspectionError } from './pem-certificate-blocks.js';
import type { ServeChannelSelection } from './types.js';
import type { WorkspaceRegistry } from './workspace-registry.js';

/**
 * Extracts the adapter-reported error message for each channel in a failed
 * startup attempt. Read structurally so callers do not need the lazily loaded
 * worker runtime module on the error path.
 */
export function extractChannelStartupMessages(
  err: unknown,
): Map<string, string> {
  const startupFailures = (err as { startupFailures?: unknown } | null)
    ?.startupFailures;
  // Keyed by channel alone: the supervisor stamps each attempt failure with
  // the workspace that defines the channel, which may differ from a borrower
  // workspace that listed it in `serve.channels`.
  return new Map(
    (Array.isArray(startupFailures)
      ? (startupFailures as ChannelStartupAttemptFailure[])
      : []
    ).map((failure) => [failure.channel, failure.message] as const),
  );
}

export function buildBootChannelRestoreFailures(
  selection: ServeChannelSelection | undefined,
  err: unknown,
  bootChannelClaimants: ReadonlyMap<string, readonly string[]>,
  fallbackWorkspace: string,
): ChannelRestoreFailureInput[] {
  if (selection?.mode !== 'names') return [];
  const reported = extractChannelStartupMessages(err);
  const message = err instanceof Error ? err.message : String(err);
  return selection.names.flatMap((channel) => {
    const owners = bootChannelClaimants.get(channel) ?? [fallbackWorkspace];
    return owners.map((workspaceCwd) => ({
      workspaceCwd,
      channel,
      message: reported.get(channel) ?? message,
    }));
  });
}

export function buildLateChannelRestoreFailures(
  workspaceCwd: string,
  requested: readonly string[],
  committedChannelNames: readonly string[],
  err: unknown,
): ChannelRestoreFailureInput[] {
  const committed = new Set(committedChannelNames);
  const reported = extractChannelStartupMessages(err);
  const message = err instanceof Error ? err.message : String(err);
  return requested
    .filter((channel) => !committed.has(channel))
    .map((channel) => ({
      workspaceCwd,
      channel,
      message: reported.get(channel) ?? message,
    }));
}

function startingSnapshotForSelection(
  selection: ServeChannelSelection,
): ChannelWorkerSnapshot {
  const channels = channelSelectionNames(selection);
  return {
    enabled: true,
    state: 'starting',
    channels,
    ...(selection.mode === 'names'
      ? { requestedChannels: [...selection.names] }
      : {}),
  };
}

export function buildPendingChannelWorkerSnapshot(
  selection: ServeChannelSelection,
  groups: readonly ChannelWorkspaceGroup[] | undefined,
  boundWorkspace: string,
): ChannelWorkerSnapshot | undefined {
  if (groups && groups.length > 0) {
    const primary = groups.find(
      (group) => group.workspaceCwd === boundWorkspace,
    );
    return primary
      ? startingSnapshotForSelection(primary.selection)
      : undefined;
  }
  return startingSnapshotForSelection(selection);
}

export function buildPendingChannelWorkerSnapshots(
  selection: ServeChannelSelection,
  groups: readonly ChannelWorkspaceGroup[] | undefined,
  boundWorkspace: string,
  registry: WorkspaceRegistry | undefined,
): ChannelWorkerGroupSnapshot[] {
  const targetGroups: readonly ChannelWorkspaceGroup[] =
    groups && groups.length > 0
      ? groups
      : [{ workspaceCwd: boundWorkspace, selection }];
  return targetGroups.map((group) => {
    const runtime = registry?.getByWorkspaceCwd(group.workspaceCwd);
    return {
      ...startingSnapshotForSelection(group.selection),
      workspaceId: runtime?.workspaceId ?? group.workspaceCwd,
      workspaceCwd: group.workspaceCwd,
      primary: runtime?.primary ?? group.workspaceCwd === boundWorkspace,
    };
  });
}

export function buildPendingChannelWorkerControl(
  selection: ServeChannelSelection,
  workers: ChannelWorkerGroupSnapshot[],
): ChannelWorkerControlState {
  return {
    enabled: true,
    selection: null,
    pendingSelection:
      selection.mode === 'all'
        ? { mode: 'all' }
        : { mode: 'names', names: [...selection.names] },
    transition: 'starting',
    workers,
  };
}

export interface HandleBackgroundChannelStartupFailureOptions {
  selection: ServeChannelSelection;
  error: unknown;
  isDraining: boolean;
  isSupersededByOperator: boolean;
  managerCreated: boolean;
  bootChannelClaimants: ReadonlyMap<string, readonly string[]>;
  boundWorkspace: string;
  recordRestoreFailures: (failures: ChannelRestoreFailureInput[]) => void;
  clearChannelSelection: () => void;
  reportFailure: (error: unknown) => void;
  releaseUnownedLease: () => void;
}

export function handleBackgroundChannelStartupFailure(
  options: HandleBackgroundChannelStartupFailureOptions,
): void {
  if (options.isDraining) {
    if (!options.managerCreated) {
      try {
        options.releaseUnownedLease();
      } catch {
        // Shutdown path already owns final lease cleanup.
      }
    }
    return;
  }
  if (!options.isSupersededByOperator) {
    const failures = buildBootChannelRestoreFailures(
      options.selection,
      options.error,
      options.bootChannelClaimants,
      options.boundWorkspace,
    );
    if (failures.length > 0) {
      options.recordRestoreFailures(failures);
    }
    options.clearChannelSelection();
  }
  options.reportFailure(options.error);
  const rollbackError = (
    options.error as { rollbackError?: unknown } | null | undefined
  )?.rollbackError;
  if (typeof rollbackError === 'string' && rollbackError) {
    options.reportFailure(new Error(rollbackError));
  }
  if (!options.managerCreated) {
    try {
      options.releaseUnownedLease();
    } catch (cleanupError) {
      options.reportFailure(cleanupError);
    }
  }
}

export interface ChannelWorkerTlsTrustCheckOptions {
  tlsCert: Buffer;
  tlsCertPath: string;
  workerDaemonUrl: string;
  resolveWorkerCaCertPath: (
    tlsCertPath: string,
    operatorCaCertPath?: string,
  ) => string;
  describeGaps: (opts: {
    cert: Buffer;
    certPath: string;
    certSourcePath: string;
    daemonUrl: string;
    operatorCaCertPath?: string;
    operatorCaCert?: Buffer;
    operatorCaCertSourcePath?: string;
    operatorCaCertReadError?: string;
  }) => string[];
  verifyTrust: (opts: {
    daemonUrl: string;
    caCertPath: string;
  }) => Promise<{ code: string; message: string } | undefined>;
  isAborted: () => boolean;
  warn: (message: string) => void;
}

export async function runChannelWorkerTlsTrustCheck(
  options: ChannelWorkerTlsTrustCheckOptions,
): Promise<void> {
  if (process.env['NODE_TLS_REJECT_UNAUTHORIZED'] === '0') {
    // Workers inherit this variable unscrubbed and dial via fetch, which
    // honors it — whereas the handshake probe hardcodes strict verification.
    options.warn(
      `NODE_TLS_REJECT_UNAUTHORIZED=0 disables certificate ` +
        `verification for channel workers; skipping the worker TLS ` +
        `trust check.`,
    );
    return;
  }
  const operatorCaCertPath = process.env['NODE_EXTRA_CA_CERTS'];
  let operatorCaCert: Buffer | undefined;
  let operatorCaCertReadError: string | undefined;
  if (operatorCaCertPath) {
    try {
      operatorCaCert = fs.readFileSync(operatorCaCertPath);
    } catch (error) {
      operatorCaCertReadError =
        (error as NodeJS.ErrnoException)?.code ?? 'read failed';
    }
  }
  let predictedGaps: string[] = [];
  try {
    predictedGaps = options.describeGaps({
      cert: options.tlsCert,
      certPath: options.tlsCertPath,
      certSourcePath: options.tlsCertPath,
      daemonUrl: options.workerDaemonUrl,
      ...(operatorCaCertPath ? { operatorCaCertPath } : {}),
      ...(operatorCaCert
        ? { operatorCaCert, operatorCaCertSourcePath: operatorCaCertPath }
        : {}),
      ...(operatorCaCertReadError ? { operatorCaCertReadError } : {}),
    });
  } catch (error) {
    if (!(error instanceof ExtraCaInspectionError)) throw error;
    options.warn(
      `Channel worker TLS trust-gap inspection could not run: ` +
        `${error.message} Continuing with the live handshake probe only.`,
    );
  }
  const workerCaCertPath = options.resolveWorkerCaCertPath(
    options.tlsCertPath,
    operatorCaCertPath,
  );
  const trustFailure = await options.verifyTrust({
    daemonUrl: options.workerDaemonUrl,
    caCertPath: workerCaCertPath,
  });
  if (options.isAborted()) {
    throw new Error(
      'Daemon stopped while the channel worker TLS trust check was running.',
    );
  }
  if (!trustFailure) return;
  if (predictedGaps.length > 0) {
    for (const gap of predictedGaps) options.warn(gap);
    return;
  }
  options.warn(
    `Channel worker TLS verification failed against the exact ` +
      `CA bundle workers receive (${sanitizeLogText(normalizeWorkerDiagnostic(trustFailure.code), 80)}): ` +
      `${sanitizeLogText(normalizeWorkerDiagnostic(trustFailure.message), 300)}`,
  );
}

export interface BackgroundChannelStarterOptions {
  getManager: () => ChannelWorkerManager | undefined;
  ensureManager: () => Promise<ChannelWorkerManager>;
  getOperatorEpoch: () => number;
  isDraining: () => boolean;
  bootChannelClaimants: ReadonlyMap<string, readonly string[]>;
  boundWorkspace: string;
  recordRestoreFailures: (failures: ChannelRestoreFailureInput[]) => void;
  clearChannelSelection: () => void;
  reportFailure: (error: unknown) => void;
  releaseUnownedLease: () => void;
  onReady: () => void;
}

export interface BackgroundChannelStarter {
  activeSelection(): ServeChannelSelection | undefined;
  launch(selection: ServeChannelSelection): void;
  attachPending(manager: ChannelWorkerManager): void;
  waitForSettlement(): Promise<void>;
}

export function createBackgroundChannelStarter(
  options: BackgroundChannelStarterOptions,
): BackgroundChannelStarter {
  let activeSelection: ServeChannelSelection | undefined;
  let pendingStart:
    | {
        selection: ServeChannelSelection;
        startEpoch: number;
        attached?: Promise<void>;
      }
    | undefined;
  let inFlight: Promise<void> | undefined;

  const onFailure = (
    selection: ServeChannelSelection,
    startEpoch: number,
    managerCreated: boolean,
    error: unknown,
  ): void => {
    activeSelection = undefined;
    handleBackgroundChannelStartupFailure({
      selection,
      error,
      isDraining: options.isDraining(),
      isSupersededByOperator: options.getOperatorEpoch() !== startEpoch,
      managerCreated,
      bootChannelClaimants: options.bootChannelClaimants,
      boundWorkspace: options.boundWorkspace,
      recordRestoreFailures: options.recordRestoreFailures,
      clearChannelSelection: options.clearChannelSelection,
      reportFailure: options.reportFailure,
      releaseUnownedLease: options.releaseUnownedLease,
    });
  };

  const attach = (
    manager: ChannelWorkerManager,
    selection: ServeChannelSelection,
    startEpoch: number,
  ): Promise<void> =>
    manager.startInitial(selection, { releaseLeaseOnFailure: true }).then(
      () => {
        activeSelection = undefined;
        options.onReady();
      },
      (error: unknown) => onFailure(selection, startEpoch, true, error),
    );

  return {
    activeSelection: () => activeSelection,
    attachPending(manager) {
      if (!pendingStart) return;
      const pending = pendingStart;
      pendingStart = undefined;
      pending.attached = attach(manager, pending.selection, pending.startEpoch);
    },
    launch(selection) {
      const startEpoch = options.getOperatorEpoch();
      activeSelection = selection;
      const existing = options.getManager();
      if (existing) {
        inFlight = attach(existing, selection, startEpoch);
        return;
      }
      const pending: {
        selection: ServeChannelSelection;
        startEpoch: number;
        attached?: Promise<void>;
      } = { selection, startEpoch };
      pendingStart = pending;
      inFlight = options.ensureManager().then(
        (manager) => {
          if (pending.attached) return pending.attached;
          if (pendingStart === pending) pendingStart = undefined;
          return attach(manager, selection, startEpoch);
        },
        (error: unknown) => {
          if (pendingStart === pending) pendingStart = undefined;
          onFailure(selection, startEpoch, false, error);
        },
      );
    },
    async waitForSettlement() {
      await inFlight?.catch(() => undefined);
    },
  };
}
