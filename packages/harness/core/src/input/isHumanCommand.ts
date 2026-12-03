/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MessageOrigin, QueuedCommand } from './types.js';

export function isHumanCommand(
  command: QueuedCommand,
  origin: MessageOrigin | undefined,
): boolean {
  if (
    command.commandMode === 'task-notification' ||
    command.commandMode === 'orphaned-permission' ||
    command.bridgeOrigin ||
    command.targetAgentId !== undefined ||
    command.isMeta === true
  )
    return false;
  if (command.origin !== undefined) return origin?.kind === 'human';
  if (origin && origin.kind !== 'human') return false;
  return command.commandMode === 'prompt' || command.commandMode === 'bash';
}

export function isGoalHumanInput(
  command: QueuedCommand,
  origin: MessageOrigin | undefined,
): boolean {
  return (
    command.commandMode === 'prompt' &&
    command.shouldQuery !== false &&
    isHumanCommand(command, origin)
  );
}
