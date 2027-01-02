/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type {
  InitializeRequest,
  InitializeResponse,
} from '@agentclientprotocol/sdk';
import { PRIVATE_PARENT_CAPABILITY_META_KEY } from '@qwen-code/qwen-code-core/utils/invocation-context.js';
import {
  DESKTOP_PROJECT_CAPABILITY,
  ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  CHANNEL_LIVENESS_META_KEY,
  SESSION_RETIREMENT_RECEIPT_META_KEY,
  CHANNEL_LIVENESS_VERSION,
  CHANNEL_STARTUP_PROFILE_META_KEY,
  CHANNEL_STARTUP_PROFILE_VERSION,
  clampActiveWorkIntervalMs,
  MODEL_ROUTE_HEALTH_META_KEY,
  type ActiveWorkHoldCategory,
} from '../bridgeTypes.js';
import {
  EXTERNAL_TOOL_GUARD_READY_META_KEY,
  EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
} from '../permission/externalToolGuard.js';
import {
  MOD_ROWS_CLIENT_CAPABILITY,
  WEB_SHELL_MOD_ROW_SITES,
} from '../status.js';
import {
  SAME_HOST_STAGING_CAPABILITY_META_KEY,
  type SameHostStagingCapability,
} from '../utils/same-host-staging.js';
import {
  DAEMON_SCHEDULED_TASKS_META_KEY,
  META_KEYS,
  QWEN_STRUCTURED_QUESTIONS_CAPABILITY_KEY,
  RECOVERED_SHELL_REPORTS_ACK_CAPABILITY_KEY,
} from '@qwen-code/acp-protocol/child/meta-keys.js';

interface NegotiatedChannelCapabilities {
  activeWork?: {
    intervalMs: number;
    categories: readonly ActiveWorkHoldCategory[];
  };
  channelLiveness: boolean;
  retirementReceipts: boolean;
  daemonScheduledTasks: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createChannelInitializeRequest(
  privateParentCapability: string,
  fileCapabilities: { readTextFile: boolean; writeTextFile: boolean },
  sameHostStaging?: SameHostStagingCapability,
  desktopProject?: boolean,
): InitializeRequest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    _meta: {
      [SESSION_RETIREMENT_RECEIPT_META_KEY]: 1,
      [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        intervalMs: ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
        categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
      },
      [CHANNEL_STARTUP_PROFILE_META_KEY]: {
        v: CHANNEL_STARTUP_PROFILE_VERSION,
      },
      [CHANNEL_LIVENESS_META_KEY]: {
        v: CHANNEL_LIVENESS_VERSION,
      },
      [MODEL_ROUTE_HEALTH_META_KEY]: 1,
      [DAEMON_SCHEDULED_TASKS_META_KEY]: 1,
      [PRIVATE_PARENT_CAPABILITY_META_KEY]: privateParentCapability,
    },
    clientCapabilities: {
      _meta: {
        [META_KEYS.goalProposals]: true,
        [META_KEYS.asyncQuestions]: true,
        [QWEN_STRUCTURED_QUESTIONS_CAPABILITY_KEY]: true,
        ...(fileCapabilities.writeTextFile
          ? { [META_KEYS.videoArtifacts]: true }
          : {}),
        [META_KEYS.mcpAppHost]: true,
        ...(desktopProject ? { [DESKTOP_PROJECT_CAPABILITY]: true } : {}),
        [MOD_ROWS_CLIENT_CAPABILITY]: WEB_SHELL_MOD_ROW_SITES,
        [RECOVERED_SHELL_REPORTS_ACK_CAPABILITY_KEY]: true,
        ...(sameHostStaging
          ? { [SAME_HOST_STAGING_CAPABILITY_META_KEY]: sameHostStaging }
          : {}),
      },
      fs: fileCapabilities,
    },
    clientInfo: { name: 'qwen-serve-bridge', version: '0' },
  };
}

export function negotiateChannelCapabilities(
  response: InitializeResponse,
  requireExternalToolGuard: boolean,
): NegotiatedChannelCapabilities {
  if (requireExternalToolGuard) {
    const guardAck = response._meta?.[EXTERNAL_TOOL_GUARD_READY_META_KEY];
    if (guardAck !== EXTERNAL_TOOL_GUARD_REQUIRED_VALUE) {
      throw new Error(
        `ACP child did not acknowledge the required external tool guard (received: ${JSON.stringify(guardAck)}).`,
      );
    }
  }
  let activeWork: NegotiatedChannelCapabilities['activeWork'];
  const activeWorkCapability = isRecord(response._meta)
    ? response._meta[ACTIVE_WORK_HEARTBEAT_META_KEY]
    : undefined;
  if (
    isRecord(activeWorkCapability) &&
    activeWorkCapability['v'] === ACTIVE_WORK_HEARTBEAT_VERSION
  ) {
    const advertised = activeWorkCapability['categories'];
    // Take the child's cadence rather than demanding it match ours,
    // but clamp it: an out-of-range value would either flood the
    // transport or make the freshness grade meaningless.
    activeWork = {
      intervalMs: clampActiveWorkIntervalMs(activeWorkCapability['intervalMs']),
      categories: Array.isArray(advertised)
        ? ACTIVE_WORK_HOLD_CATEGORIES.filter((category) =>
            advertised.includes(category),
          )
        : [],
    };
  }
  const channelLivenessCapability = isRecord(response._meta)
    ? response._meta[CHANNEL_LIVENESS_META_KEY]
    : undefined;
  return {
    activeWork,
    retirementReceipts:
      response._meta?.[SESSION_RETIREMENT_RECEIPT_META_KEY] === 1,
    daemonScheduledTasks:
      response._meta?.[DAEMON_SCHEDULED_TASKS_META_KEY] === 1,
    channelLiveness:
      isRecord(channelLivenessCapability) &&
      channelLivenessCapability['v'] === CHANNEL_LIVENESS_VERSION,
  };
}
