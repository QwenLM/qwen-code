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
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';
import { PREVIEW_BRIDGE_CHANNEL } from './components/preview/preview-bridge';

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
  overrides: Partial<DaemonSessionArtifact> = {},
) {
  return act(async () => {
    testState.latestMessageListProps!.onTurnOutputOpen!({
      kind: 'artifact',
      id: `artifact:${id}`,
      artifactId: id,
      title,
      artifact: { ...artifact, id, title, ...overrides },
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

  it('cancels armed Inspect before App escape intent when the composer has a draft', async () => {
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.capabilities.features = ['session_artifacts'];
    mockSessionActions.loadArtifacts.mockResolvedValue({ artifacts: [] });
    mockWorkspace.baseUrl = 'http://127.0.0.1:49152';
    const fetchMock = vi
      .fn()
      .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        if (
          String(input).endsWith('/api/preview-bridge/sessions') &&
          init?.method === 'POST'
        ) {
          return Promise.resolve({
            ok: true,
            status: 201,
            json: async () => ({
              bridgeId: 'bridge-1',
              proxyUrl: 'http://localhost:55101/',
              proxyOrigin: 'http://localhost:55101',
              nonce: 'nonce-1',
            }),
          });
        }
        return Promise.resolve({ ok: true, status: 204 });
      });
    vi.stubGlobal('fetch', fetchMock);
    const view = renderApp({ rightPanel: { items: ['webPreview'] } });
    try {
      await flush();
      await flush();
      await openArtifact('Local webpage', 'local-page', 'session-1', {
        url: 'http://localhost:4000/',
      });
      await flush();
      await vi.waitFor(() => {
        expect(testState.latestArtifactPanelProps).not.toBeNull();
      });
      const panel = view.container.querySelector<HTMLElement>(
        '[data-web-shell-web-preview]',
      )!;
      const inspectButton = () =>
        Array.from(panel.querySelectorAll('button')).find(
          (button) => button.textContent?.trim() === 'Inspect',
        )!;
      expect(inspectButton().disabled).toBe(false);
      await act(async () => {
        inspectButton().click();
        await Promise.resolve();
      });
      await flush();
      const frame = panel.querySelector<HTMLIFrameElement>(
        'iframe[title="Web preview frame"]',
      )!;
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: 'http://localhost:55101',
            source: frame.contentWindow,
            data: {
              channel: PREVIEW_BRIDGE_CHANNEL,
              nonce: 'nonce-1',
              type: 'bridge-ready',
              payload: { href: 'http://localhost:55101/' },
            },
          }),
        );
        await Promise.resolve();
      });
      await flush();
      expect(inspectButton().getAttribute('aria-pressed')).toBe('true');

      testState.prompt = 'keep draft';
      const event = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        panel.dispatchEvent(event);
      });
      await flush();
      expect(event.defaultPrevented).toBe(true);
      expect(inspectButton().getAttribute('aria-pressed')).toBe('false');
      expect(testState.prompt).toBe('keep draft');
      expect(testState.latestChatEditorProps?.cancelArmed).toBe(false);
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
    }
  });
});
