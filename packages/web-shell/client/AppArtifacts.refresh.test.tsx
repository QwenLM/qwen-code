// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  mockWorkspaceActions,
  testState,
  renderApp,
  flush,
} from './test/app-fixture';
import { expect, it } from 'vitest';
import { act } from 'react';

async function openWorkspaceReport() {
  mockConnection.capabilities = {
    ...mockConnection.capabilities,
    features: ['session_artifacts'],
  };
  mockWorkspace.capabilities = {
    ...mockWorkspace.capabilities,
    workspaceCwd: '/tmp/project',
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
  const artifact = {
    id: 'cached-report',
    title: 'Cached report',
    kind: 'file',
    storage: 'workspace',
    workspacePath: 'report.md',
    status: 'available',
    source: 'tool',
  };
  mockSessionActions.loadArtifacts.mockResolvedValue({ artifacts: [artifact] });
  const { container, rerender } = renderApp();
  await flush();
  await act(async () => {
    container
      .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
      ?.click();
  });
  await act(async () => {
    testState.latestSplitViewProps?.onRightPanelOpen?.({
      id: 'artifact:cached-report',
      kind: 'artifact',
      title: artifact.title,
      artifactId: artifact.id,
      artifact,
      workspaceCwd: '/tmp/project',
      workspaceId: 'primary',
    });
  });
  await flush();
  return rerender;
}

it('shows an unavailable preview without exposing a missing file path', async () => {
  mockWorkspaceActions.stat.mockRejectedValue(
    new Error("GET /stat: ENOENT: lstat '/private/old-worktree/report.md'"),
  );
  await openWorkspaceReport();
  expect(document.body.textContent).toContain(
    'Saved panel content is unavailable',
  );
  expect(document.body.textContent).not.toMatch(/ENOENT|old-worktree/);
  expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
});

it('retires a cached workspace preview only after a successful refresh', async () => {
  mockWorkspaceActions.stat.mockResolvedValue({ type: 'file', sizeBytes: 8 });
  mockWorkspaceActions.readWorkspaceFile.mockResolvedValue({
    content: 'Old text',
  });
  const rerender = await openWorkspaceReport();
  const refresh = async (artifactsVersion: number) => {
    testState.workspaceEventSignals = {
      ...testState.workspaceEventSignals,
      artifactsVersion,
    };
    await act(async () => rerender());
    await flush();
  };
  mockSessionActions.loadArtifacts.mockRejectedValueOnce(new Error('offline'));
  await refresh(1);
  expect(document.body.textContent).toContain('Old text');
  mockSessionActions.loadArtifacts.mockResolvedValue({ artifacts: [] });
  await refresh(2);
  expect(document.body.textContent).toContain('Artifact not found.');
  expect(document.body.textContent).not.toContain('Old text');
});
