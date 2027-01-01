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

function storedPreviewTabs() {
  const raw = window.localStorage.getItem(
    'qwen-code-web-shell-right-panel-state',
  );
  if (!raw) return [];
  const stored = JSON.parse(raw) as Record<
    string,
    { tabs: Array<Record<string, unknown>> }
  >;
  return Object.values(stored).flatMap((state) =>
    (state?.tabs ?? []).filter((tab) => tab['kind'] === 'web_preview'),
  );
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

  it('keeps liveSource across viewport changes and clears it after navigation', async () => {
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/tmp/project',
    };
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.capabilities.features = ['session_artifacts'];
    mockSessionActions.loadArtifacts.mockResolvedValue({ artifacts: [] });
    const view = await renderOpenPreview();
    await flush();
    const initial = storedPreviewTabs();
    expect(initial).toHaveLength(1);
    expect(typeof initial[0]!['liveSource']).toBe('string');
    const mobile = view.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Mobile width (390 px)"]',
    );
    expect(mobile).not.toBeNull();
    await act(async () => {
      mobile!.click();
    });
    await flush();
    const afterViewport = storedPreviewTabs();
    expect(afterViewport[0]?.['viewport']).toBe('mobile');
    expect(afterViewport[0]?.['liveSource']).toBe(initial[0]!['liveSource']);
    const input = view.container.querySelector<HTMLInputElement>(
      'input[aria-label="Development URL"]',
    );
    expect(input).not.toBeNull();
    const setValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!;
    await act(async () => {
      setValue.call(input, 'https://preview.example/other.html');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input!
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    await flush();
    const afterNavigation = storedPreviewTabs();
    expect(afterNavigation[0]?.['url']).toBe(
      'https://preview.example/other.html',
    );
    expect(afterNavigation[0]?.['liveSource']).toBeUndefined();
    view.unmount();
  });
});
