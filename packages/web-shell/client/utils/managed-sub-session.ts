/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSubSessionTaskStatus } from '@qwen-code/sdk/daemon';

type Target = Pick<
  DaemonSessionSubSessionTaskStatus,
  'managedWorkspaceId' | 'workspaceCwd' | 'daemonLink'
>;

export function isManagedSubSessionTask(task: Target): boolean {
  return (
    task.managedWorkspaceId !== undefined ||
    task.workspaceCwd.startsWith('managed:')
  );
}

export function getManagedSubSessionWorkspaceId(
  task: Target,
): string | undefined {
  if (task.daemonLink) return undefined;
  const selector = task.workspaceCwd.startsWith('managed:')
    ? task.workspaceCwd.slice('managed:'.length).trim()
    : undefined;
  const explicit = task.managedWorkspaceId?.trim();
  if (explicit !== undefined && selector !== undefined && explicit !== selector)
    return undefined;
  return (explicit ?? selector) || undefined;
}
