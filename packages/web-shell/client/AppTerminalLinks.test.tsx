/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import { act } from 'react';
import {
  mockConnection,
  mockWorkspace,
  testState,
  renderApp,
  flush,
} from './test/app-fixture';
import { filePreviewId } from './components/artifacts/daemon-workspace-files';

function setupWorkspace() {
  mockConnection.sessionId = 'session-1';
  mockConnection.workspaceCwd = '/tmp/project';
  mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
  mockConnection.capabilities.features = ['web_terminal'];
  mockWorkspace.capabilities = {
    workspaceCwd: '/tmp/project',
    features: [],
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
}

async function openPanel() {
  const view = renderApp({
    rightPanel: { items: ['terminal', 'webPreview'] },
  });
  await flush();
  act(() => {
    view.container
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Toggle right panel"]',
      )
      ?.click();
  });
  await flush();
  expect(testState.latestArtifactPanelProps).not.toBeNull();
  return view;
}

describe('App terminal link wiring', () => {
  it('exposes terminal file links without a Files item and stores the location', async () => {
    setupWorkspace();
    await openPanel();
    const links = testState.latestArtifactPanelProps!.terminalLinks;
    expect(links).toBeDefined();
    expect(links?.openFile).toEqual(expect.any(Function));
    expect(links?.openWeb).toEqual(expect.any(Function));

    await act(async () => {
      links!.openFile!('src/foo\\bar.ts', { line: 12, column: 3 });
    });

    const tab = testState.latestArtifactPanelProps!.tabs.find(
      (item) => item.kind === 'file',
    );
    expect(tab).toMatchObject({
      id: filePreviewId('files:primary', 'src/foo\\bar.ts'),
      kind: 'file',
      title: 'src/foo\\bar.ts',
      workspacePath: 'src/foo\\bar.ts',
      workspaceCwd: '/tmp/project',
      workspaceId: 'primary',
      location: { line: 12, column: 3 },
    });
  });

  it('stores terminal web preview URLs in a new preview tab', async () => {
    setupWorkspace();
    await openPanel();
    const links = testState.latestArtifactPanelProps!.terminalLinks;
    expect(links?.openWeb).toEqual(expect.any(Function));

    await act(async () => {
      links!.openWeb!('http://localhost:5173/app');
    });

    const tab = testState.latestArtifactPanelProps!.tabs.find(
      (item) => item.kind === 'web_preview',
    );
    expect(tab).toMatchObject({
      kind: 'web_preview',
      url: 'http://localhost:5173/app',
    });
  });
});
