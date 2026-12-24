/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import type { Config } from '@qwen-code/core';
import { normalizeSessionId } from '../session-id.js';

// The daemon's name for each kernel permission mode, and the name the kernel's
// thread API takes. `plan` is missing: the kernel keeps it as a separate state.
const MODES = [
  { name: 'default', kernel: 'default', wire: 'default' },
  { name: 'auto-edit', kernel: 'acceptEdits', wire: 'acceptEdits' },
  { name: 'auto', kernel: 'auto', wire: 'auto' },
  { name: 'yolo', kernel: 'yolo', wire: 'bypassPermissions' },
] as const;

export interface SessionApprovalModeHost {
  isLive(sessionId: string): boolean;
  config(
    sessionId: string,
  ): Pick<Config, 'getPermissionMode' | 'isPlanMode' | 'isTrustedFolder'>;
  setPermissionMode(
    sessionId: string,
    mode: string,
    preservePlanMode: boolean,
  ): Promise<void>;
  enterPlanMode(sessionId: string): Promise<unknown>;
}

export async function handleSessionApprovalMode(
  params: Record<string, unknown>,
  host: SessionApprovalModeHost,
): Promise<Record<string, unknown>> {
  const rawSessionId = params['sessionId'];
  if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const requested = MODES.find(({ name }) => name === params['mode']);
  if (!requested && params['mode'] !== 'plan') {
    throw RequestError.invalidParams(
      undefined,
      `Invalid approval mode; allowed: plan, ${MODES.map(({ name }) => name).join(', ')}`,
    );
  }
  const planMode = params['planMode'];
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
  const previous = currentMode(config);
  try {
    // Plan first: if the second step fails, the session is left in the more
    // restrictive state.
    if (plan) await host.enterPlanMode(sessionId);
    if (requested) {
      await host.setPermissionMode(sessionId, requested.wire, plan);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      requested &&
      requested.name !== 'default' &&
      !config.isTrustedFolder()
    ) {
      // The daemon rebuilds its typed trust error from this kind.
      throw new RequestError(-32003, message, { errorKind: 'trust_gate' });
    }
    throw RequestError.invalidParams(undefined, message);
  }

  const current = currentMode(config);
  return {
    previous,
    current,
    ...(current === 'plan' ? { planExecutionMode: executionMode(config) } : {}),
  };
}

function currentMode(
  config: Pick<Config, 'getPermissionMode' | 'isPlanMode'>,
): string {
  return config.isPlanMode() ? 'plan' : executionMode(config);
}

function executionMode(config: Pick<Config, 'getPermissionMode'>): string {
  const mode = config.getPermissionMode();
  // The daemon has no name for `dontAsk`, which only a direct client can set.
  return MODES.find(({ kernel }) => kernel === mode)?.name ?? 'default';
}
