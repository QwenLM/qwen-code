// @vitest-environment jsdom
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

it('retires a cached workspace preview only after a successful refresh', async () => {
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
  mockWorkspaceActions.stat.mockResolvedValue({ type: 'file', sizeBytes: 8 });
  mockWorkspaceActions.readWorkspaceFile.mockResolvedValue({
    content: 'Old text',
  });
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
