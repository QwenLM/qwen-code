/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError, type SessionModeState } from '@agentclientprotocol/sdk';
import type {
  ApprovalModeValue,
  SessionApprovalModeParams,
  SessionApprovalModeResult,
} from '@qwen-code/acp-protocol/child/families/mode-model.js';
import type { Config } from '@qwen-code/core';
import { asWireRecord } from '../child-protocol.js';
import { normalizeSessionId } from '../session-id.js';

// The daemon's name for each kernel permission mode. `plan` is missing: the
// kernel keeps it as a separate state.
const MODES = [
  { name: 'default', kernel: 'default' },
  { name: 'auto-edit', kernel: 'acceptEdits' },
  { name: 'auto', kernel: 'auto' },
  { name: 'yolo', kernel: 'yolo' },
] as const;

const DAEMON_AVAILABLE_MODES = [
  {
    id: 'plan',
    name: 'Plan',
    description: 'Analyze only, do not modify files or execute commands',
  },
  {
    id: 'default',
    name: 'Default',
    description: 'Require approval for file edits or shell commands',
  },
  {
    id: 'auto-edit',
    name: 'Auto Edit',
    description: 'Automatically approve file edits',
  },
  {
    id: 'auto',
    name: 'Auto',
    description: 'LLM classifier auto-approves safe actions, blocks risky ones',
  },
  {
    id: 'yolo',
    name: 'YOLO',
    description: 'Automatically approve all tools',
  },
] as const;

export function isDaemonApprovalMode(
  modeId: string,
): modeId is ApprovalModeValue {
  return DAEMON_AVAILABLE_MODES.some((entry) => entry.id === modeId);
}

type ModeConfig = Pick<Config, 'getPermissionMode' | 'isPlanMode'>;

export interface SessionApprovalModeHost {
  isLive(sessionId: string): boolean;
  config(
    sessionId: string,
  ): ModeConfig & Pick<Config, 'isPlanEnabled' | 'setPermissionMode'>;
  setPlanMode(sessionId: string, active: boolean): Promise<unknown>;
}

export async function handleSessionApprovalMode(
  params: SessionApprovalModeParams,
  host: SessionApprovalModeHost,
): Promise<SessionApprovalModeResult> {
  const raw = asWireRecord(params);
  const rawSessionId = raw['sessionId'];
  if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const requested = MODES.find(({ name }) => name === raw['mode']);
  if (!requested && raw['mode'] !== 'plan') {
    throw RequestError.invalidParams(
      undefined,
      `Invalid approval mode; allowed: plan, ${MODES.map(({ name }) => name).join(', ')}`,
    );
  }
  const planMode = raw['planMode'];
  if (planMode !== undefined && (typeof planMode !== 'boolean' || !requested)) {
    throw RequestError.invalidParams(
      undefined,
      'planMode must be a boolean with a non-plan execution mode',
    );
  }
  const sessionId = normalizeSessionId(rawSessionId);
  if (!host.isLive(sessionId)) {
    throw RequestError.invalidParams(
      undefined,
      `Session not found: ${sessionId}`,
    );
  }

  const config = host.config(sessionId);
  const plan = !requested || planMode === true;
  const previous = describeApprovalMode(config).mode;
  if (plan && !config.isPlanEnabled()) {
    throw RequestError.invalidParams(undefined, 'Plan mode is disabled.');
  }
  try {
    // The permission mode goes first: the kernel may refuse it, and a refused
    // request must change nothing. With plan enabled, only `dontAsk` can still
    // block plan, and no requested mode is `dontAsk`. Nothing is awaited in
    // between, so no tool call sees the new mode without plan.
    if (requested) {
      config.setPermissionMode(requested.kernel, { trigger: 'remote' });
    }
    if (plan !== config.isPlanMode()) await host.setPlanMode(sessionId, plan);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The kernel refuses for several reasons under one error class. The daemon
    // rebuilds its typed trust error from this kind.
    if (message.includes('untrusted folder')) {
      throw new RequestError(-32003, message, { errorKind: 'trust_gate' });
    }
    throw RequestError.invalidParams(undefined, message);
  }

  const current = describeApprovalMode(config);
  return {
    previous,
    current: current.mode,
    ...(current.planExecutionMode
      ? { planExecutionMode: current.planExecutionMode }
      : {}),
  };
}

/** The session's mode in the daemon's terms. */
export function describeApprovalMode(config: ModeConfig): {
  mode: ApprovalModeValue;
  planExecutionMode?: ApprovalModeValue;
} {
  const mode = normalizeKernelModeIdToDaemon(config.getPermissionMode());
  return config.isPlanMode()
    ? { mode: 'plan', planExecutionMode: mode }
    : { mode };
}

/** Maps a kernel permission mode ID into the daemon's approval-mode vocabulary. */
export function normalizeKernelModeIdToDaemon(
  modeId: string,
): ApprovalModeValue {
  if (modeId === 'plan') return 'plan';
  // The daemon has no name for `dontAsk`, which only settings or a direct
  // client can select.
  return (
    MODES.find(({ kernel, name }) => kernel === modeId || name === modeId)
      ?.name ?? 'default'
  );
}

/** Builds ACP `modes` in the daemon's approval-mode vocabulary. */
export function buildSessionModesData(config: ModeConfig): SessionModeState {
  const { mode, planExecutionMode } = describeApprovalMode(config);
  return {
    currentModeId: mode,
    ...(planExecutionMode ? { _meta: { planExecutionMode } } : {}),
    availableModes: DAEMON_AVAILABLE_MODES.map((entry) => ({ ...entry })),
  };
}

/** Builds ACP `modes` in the daemon's vocabulary from a raw mode ID. */
export function buildSessionModesDataFromId(modeId: string): SessionModeState {
  return {
    currentModeId: normalizeKernelModeIdToDaemon(modeId),
    availableModes: DAEMON_AVAILABLE_MODES.map((entry) => ({ ...entry })),
  };
}
