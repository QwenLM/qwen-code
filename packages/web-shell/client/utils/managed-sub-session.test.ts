/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonSessionSubSessionTaskStatus } from '@qwen-code/sdk/daemon';
import {
  getManagedSubSessionWorkspaceId,
  isManagedSubSessionTask,
} from './managed-sub-session';

const task = (
  overrides: Partial<DaemonSessionSubSessionTaskStatus>,
): DaemonSessionSubSessionTaskStatus =>
  ({
    kind: 'session',
    id: 'child',
    sessionId: 'child',
    workspaceCwd: '/ws',
    label: 'child',
    status: 'running',
    startTime: 0,
    runtimeMs: 0,
    byPerson: false,
    ...overrides,
  }) as DaemonSessionSubSessionTaskStatus;

describe('managed sub-session tasks', () => {
  it('recognises a Managed task by id or selector', () => {
    expect(isManagedSubSessionTask(task({ workspaceCwd: 'managed:w1' }))).toBe(
      true,
    );
    expect(isManagedSubSessionTask(task({ managedWorkspaceId: 'w1' }))).toBe(
      true,
    );
    expect(isManagedSubSessionTask(task({}))).toBe(false);
  });

  it('prefers the explicit workspace id and falls back to the selector', () => {
    expect(
      getManagedSubSessionWorkspaceId(
        task({ managedWorkspaceId: 'w1', workspaceCwd: 'managed:w1' }),
      ),
    ).toBe('w1');
    expect(
      getManagedSubSessionWorkspaceId(task({ workspaceCwd: 'managed:w2 ' })),
    ).toBe('w2');
  });

  it('drops a task whose id and selector disagree', () => {
    expect(
      getManagedSubSessionWorkspaceId(
        task({ managedWorkspaceId: 'w1', workspaceCwd: 'managed:w2' }),
      ),
    ).toBeUndefined();
    expect(
      getManagedSubSessionWorkspaceId(
        task({ managedWorkspaceId: 'w1', workspaceCwd: '/ws' }),
      ),
    ).toBe('w1');
  });

  it('never resolves a workspace for a linked task', () => {
    expect(
      getManagedSubSessionWorkspaceId(
        task({ daemonLink: 'devbox', managedWorkspaceId: 'w1' }),
      ),
    ).toBeUndefined();
  });
});
