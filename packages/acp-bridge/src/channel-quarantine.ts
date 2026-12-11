/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BridgeChannelUnavailableReason } from './bridgeErrors.js';
import type {
  BridgeExecutionEngine,
  BridgeTelemetryAttributes,
} from './bridgeOptions.js';
import type { BridgeChannelQuarantineSnapshot } from './bridgeTypes.js';

export interface ChannelQuarantine {
  readonly startedAt: number;
  readonly reason: BridgeChannelUnavailableReason;
  drainTimer?: ReturnType<typeof setTimeout>;
  exitTimer?: ReturnType<typeof setTimeout>;
  exitUnverified: boolean;
  /**
   * Paired channels retire strictly on entry (sticky reason, immediate prompt
   * refusal, eager drain of settled siblings). Single-factory channels stay
   * non-strict before the drain deadline so live siblings can finish or an
   * overdue settlement can clear cleanly, then lock strict once termination
   * starts or the deadline fires.
   */
  strict: boolean;
}

export interface ChannelQuarantineSubject {
  readonly id: string;
  readonly harness: {
    readonly executionEngine?: BridgeExecutionEngine;
    readonly isDying: boolean;
  };
  readonly sessionIds: ReadonlySet<string>;
  readonly quarantine?: ChannelQuarantine;
}

export function buildChannelQuarantineTelemetry(
  ci: ChannelQuarantineSubject,
  episode: ChannelQuarantine,
): BridgeTelemetryAttributes {
  return {
    'qwen-code.daemon.acp_channel.id': ci.id,
    'qwen-code.daemon.acp_channel.execution_engine':
      ci.harness.executionEngine ?? 'legacy',
    'qwen-code.daemon.acp_channel.quarantine_reason': episode.reason,
    'qwen-code.daemon.acp_channel.quarantine_age_ms':
      Date.now() - episode.startedAt,
    'qwen-code.daemon.acp_channel.session_count': ci.sessionIds.size,
  };
}

export function collectQuarantinedChannelSnapshots<
  T extends ChannelQuarantineSubject,
>(
  channels: Iterable<T>,
  getUnavailableReason: (ci: T) => BridgeChannelUnavailableReason | undefined,
  quarantineDrainTimeoutMs: number,
): BridgeChannelQuarantineSnapshot[] {
  const snapshots: BridgeChannelQuarantineSnapshot[] = [];
  for (const ci of new Set(channels)) {
    if (ci.harness.isDying && !ci.quarantine) continue;
    const reason = getUnavailableReason(ci);
    if (reason === undefined) continue;
    const episode = ci.quarantine;
    snapshots.push({
      channelId: ci.id,
      reason,
      startedAt: episode?.startedAt ?? null,
      drainDeadlineAt:
        episode?.drainTimer !== undefined
          ? episode.startedAt + quarantineDrainTimeoutMs
          : null,
      exitUnverified: episode?.exitUnverified === true,
      ...(ci.harness.executionEngine
        ? { executionEngine: ci.harness.executionEngine }
        : {}),
    });
  }
  return snapshots;
}
