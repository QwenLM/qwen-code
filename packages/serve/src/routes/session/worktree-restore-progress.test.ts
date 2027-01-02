/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { expect, it, vi } from 'vitest';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../../workspace-registry.js';
import { createRestoreProgressRegistry } from './worktree-restore-progress.js';

it('isolates simultaneous observations and fails closed when ownership changes', () => {
  const runtime = {
    workspaceCwd: '/secondary',
    trusted: true,
  } as WorkspaceRuntime;
  const resolveWorkspaceCwd = vi.fn(() => runtime);
  const resolveLiveSessionOwner = vi.fn<
    WorkspaceRegistry['resolveLiveSessionOwner']
  >(() => ({ kind: 'not_found' }));
  const progress = createRestoreProgressRegistry({
    resolveWorkspaceCwd,
    resolveLiveSessionOwner,
  } as unknown as WorkspaceRegistry);
  const makeRequest = () =>
    ({
      params: { id: 'same' },
      query: { cwd: runtime.workspaceCwd, operationId: randomUUID() },
      get: () => 'client',
    }) as unknown as Request;
  const a = makeRequest();
  const b = makeRequest();
  const guard = vi.fn();
  const first = progress.start(a, a.query, runtime, 'same', guard)!;
  const second = progress.start(b, b.query, runtime, 'same')!;
  first.update({ stage: 'extracting', percent: 45 });
  second.update({ stage: 'loading' });
  expect(progress.start(a, a.query, runtime, 'same')).toBeUndefined();
  expect(progress.read(a)).toEqual({
    sample: { stage: 'extracting', percent: 45 },
    workspaceCwd: runtime.workspaceCwd,
  });
  resolveWorkspaceCwd.mockReturnValueOnce({ ...runtime });
  expect(progress.read(a)).toBeUndefined();
  resolveLiveSessionOwner.mockReturnValueOnce({
    kind: 'ambiguous',
    runtimes: [runtime, { ...runtime }],
  });
  expect(progress.read(a)).toBeUndefined();
  guard.mockImplementation(() => {
    throw new Error('generation closed');
  });
  expect(progress.read(a)).toBeUndefined();
  first.clear();
  expect(progress.read(b)).toEqual({
    sample: { stage: 'loading' },
    workspaceCwd: runtime.workspaceCwd,
  });
  second.clear();
  expect(progress.read(b)).toBeUndefined();
});
