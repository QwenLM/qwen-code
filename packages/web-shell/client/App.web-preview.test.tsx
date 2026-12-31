// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import {
  flush,
  mockConnection,
  mockSessionActions,
  renderApp,
  testState,
} from './test/app-fixture';

const artifact: DaemonSessionArtifact = {
  id: 'published-page',
  kind: 'html',
  storage: 'published',
  source: 'tool',
  toolName: 'Artifact',
  status: 'available',
  title: 'Published webpage',
  url: 'https://preview.example/report.html',
  retention: 'restorable',
  clientRetained: false,
  createdAt: '2026-09-07T00:00:00.000Z',
  updatedAt: '2026-09-07T00:00:00.000Z',
};

function openArtifact(
  title: string,
  id: string,
  sourceSessionId = 'session-1',
) {
  return act(async () => {
    testState.latestMessageListProps!.onTurnOutputOpen!({
      kind: 'artifact',
      id: `artifact:${id}`,
      artifactId: id,
      title,
      artifact: { ...artifact, id, title },
      sourceSessionId,
      turnId: 'turn-1',
    });
  });
}

async function renderOpenPreview() {
  const view = renderApp({ rightPanel: { items: ['webPreview'] } });
  await flush();
  await flush();
  await openArtifact(artifact.title, artifact.id);
  await flush();
  await vi.waitFor(() => {
    expect(testState.latestArtifactPanelProps).not.toBeNull();
  });
  return view;
}

describe('web preview App integration', () => {
  it('updates the reused live tab title from a later turn', async () => {
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.capabilities.features = ['session_artifacts'];
    mockSessionActions.loadArtifacts.mockResolvedValue({ artifacts: [] });
    const view = await renderOpenPreview();
    expect(view.container.querySelector('[role="tab"]')?.textContent).toContain(
      'Published webpage',
    );
    await openArtifact('Updated webpage', 'updated');
    await flush();
    expect(view.container.querySelector('[role="tab"]')?.textContent).toContain(
      'Updated webpage',
    );
    expect(
      view.container.querySelectorAll('iframe[title="Web preview frame"]'),
    ).toHaveLength(1);
    view.unmount();
  });

  it('passes previewSources for a loaded workspace session', async () => {
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.capabilities.features = ['session_artifacts'];
    mockSessionActions.loadArtifacts.mockResolvedValue({
      artifacts: [artifact],
    });
    const view = await renderOpenPreview();
    expect(testState.latestArtifactPanelProps?.previewSources).toBeDefined();
    view.unmount();
  });

  it.each(['standalone', 'live'] as const)(
    'withholds previewSources for a %s session',
    async (kind) => {
      mockConnection.sessionContext = { kind };
      mockConnection.workspaceCwd = '';
      mockConnection.capabilities.features = ['session_artifacts'];
      mockSessionActions.loadArtifacts.mockResolvedValue({
        artifacts: [artifact],
      });
      const view = await renderOpenPreview();
      expect(
        testState.latestArtifactPanelProps?.previewSources,
      ).toBeUndefined();
      view.unmount();
    },
  );

  it('withholds previewSources while the transcript is restoring', async () => {
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.loadingTranscript = true;
    mockConnection.capabilities.features = ['session_artifacts'];
    mockSessionActions.loadArtifacts.mockResolvedValue({
      artifacts: [artifact],
    });
    const view = await renderOpenPreview();
    expect(testState.latestArtifactPanelProps?.previewSources).toBeUndefined();
    view.unmount();
  });
});
