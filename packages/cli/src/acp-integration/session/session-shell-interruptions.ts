/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type MovedShellInterruptionReason =
  | 'session_dispose'
  | 'daemon_shutdown';

export type SessionCloseMode = 'user' | 'gate' | 'shutdown';

export function shutdownInterruptionReason(
  prepared: boolean,
): 'daemon_shutdown' | 'session_dispose' {
  return prepared ? 'daemon_shutdown' : 'session_dispose';
}

export interface MovedShellMoveState {
  shellId?: string;
  stopRequested?: true;
  interruptedBy?: MovedShellInterruptionReason;
}

interface MovedShellRegistry {
  requestCancel(
    shellId: string,
    interruptedBy?: MovedShellInterruptionReason,
  ): void;
}

export function movedShellReasonForCloseMode(
  mode?: SessionCloseMode,
): MovedShellInterruptionReason | undefined {
  if (mode === 'gate') return undefined;
  return mode === 'shutdown' ? 'daemon_shutdown' : 'session_dispose';
}

export function requestMovedShellCancel(
  registry: MovedShellRegistry,
  move: MovedShellMoveState,
): void {
  if (!move.shellId) return;
  if (move.interruptedBy) {
    registry.requestCancel(move.shellId, move.interruptedBy);
  } else {
    registry.requestCancel(move.shellId);
  }
}

export function stopMovedShell(
  move: MovedShellMoveState | undefined,
  interruptedBy: MovedShellInterruptionReason | undefined,
  registry: MovedShellRegistry,
): void {
  if (!move || move.stopRequested) return;
  move.stopRequested = true;
  if (interruptedBy) move.interruptedBy = interruptedBy;
  requestMovedShellCancel(registry, move);
}
