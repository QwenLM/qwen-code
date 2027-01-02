// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  editorRestoreImages,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  testState,
  renderApp,
  flush,
} from './test/app-fixture';
import { describe, expect, it } from 'vitest';
import { act, type ContextType } from 'react';
import { PreviewDraftContext } from './components/preview/WebPreviewCapture';

import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';

describe('web preview', () => {
  it('rejects a staged capture after the editor switches to shell mode', async () => {
    let draft: ContextType<typeof PreviewDraftContext>;
    renderApp({
      renderChatHeader: () => (
        <PreviewDraftContext.Consumer>
          {(value) => {
            draft = value;
            return null;
          }}
        </PreviewDraftContext.Consumer>
      ),
    });
    await flush();
    testState.chatEditorShellMode = true;
    const image = { data: 'YQ==', media_type: 'image/png' };
    expect(draft!.attach(image)).toBe(false);
    expect(editorRestoreImages).not.toHaveBeenCalled();
    testState.chatEditorShellMode = false;
    act(() => expect(draft!.attach(image)).toBe(true));
    expect(editorRestoreImages).toHaveBeenCalledWith([image]);
  });

  it('reactivates one live preview when opening a saved version twice', async () => {
    mockConnection.capabilities.features = ['session_artifacts'];
    mockWorkspace.baseUrl = 'http://127.0.0.1:4170';
    const publishedUrl = 'https://preview.example/report?token=private#details';
    const artifact: DaemonSessionArtifact = {
      id: 'saved-page',
      kind: 'html',
      storage: 'published',
      source: 'tool',
      toolName: 'Artifact',
      status: 'available',
      title: 'Saved report',
      metadata: { artifactType: 'web_preview_snapshot', publishedUrl },
      retention: 'restorable',
      clientRetained: false,
      createdAt: '2026-09-07T00:00:00.000Z',
      updatedAt: '2026-09-07T00:00:00.000Z',
    };
    mockSessionActions.loadArtifacts.mockResolvedValue({
      artifacts: [artifact],
    });
    const { container } = renderApp({ rightPanel: { items: ['webPreview'] } });
    await flush();
    await act(async () => {
      testState.latestMessageListProps!.onTurnOutputOpen!({
        kind: 'artifact',
        id: 'artifact:saved-page',
        artifactId: artifact.id,
        title: artifact.title,
        artifact,
        sourceSessionId: 'session-1',
        turnId: 'turn-1',
      });
    });
    await flush();
    const open = () =>
      act(async () => {
        Array.from(container.querySelectorAll('button'))
          .find((button) => button.textContent === 'Open live page')!
          .click();
      });
    const tabs = () => container.querySelectorAll<HTMLElement>('[role="tab"]');
    const frames = () =>
      container.querySelectorAll('iframe[title="Web preview frame"]');
    await open();
    const original = frames()[0];
    await act(async () => tabs()[0]!.click());
    await open();
    expect(tabs()).toHaveLength(2);
    expect(tabs()[1]!.getAttribute('aria-selected')).toBe('true');
    expect(tabs()[1]!.textContent).toBe('preview.example/report');
    expect(frames()).toHaveLength(1);
    expect(frames()[0]).toBe(original);
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Development URL"]',
      )?.value,
    ).toBe(publishedUrl);
    for (const sourceSessionId of ['session-2', 'session-1']) {
      await act(async () => {
        testState.latestMessageListProps!.onTurnOutputOpen!({
          kind: 'artifact',
          id: 'artifact:live',
          artifactId: 'live',
          title: 'Live report',
          artifact: {
            ...artifact,
            id: 'live',
            metadata: {},
            url: publishedUrl,
          },
          sourceSessionId,
          turnId: 'turn-2',
        });
      });
      expect(frames()).toHaveLength(2);
      expect(tabs()[1]!.getAttribute('aria-selected')).toBe(
        String(sourceSessionId === 'session-1'),
      );
      expect(frames()[0]).toBe(original);
    }
  });

  it.each(['workspace', 'standalone', 'live'] as const)(
    'uses a restorable panel kind for published webpages in %s sessions',
    async (kind) => {
      mockConnection.sessionContext =
        kind === 'workspace' ? { kind, cwd: '/tmp/project' } : { kind };
      mockConnection.workspaceCwd = kind === 'workspace' ? '/tmp/project' : '';
      mockConnection.capabilities.features = ['session_artifacts'];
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
      mockSessionActions.loadArtifacts.mockResolvedValue({
        artifacts: [artifact],
      });
      const props = { rightPanel: { items: ['webPreview'] as const } };
      const first = renderApp(props);
      await flush();
      expect(testState.latestMessageListProps?.onTurnOutputOpen).toBeTypeOf(
        'function',
      );
      await act(async () => {
        testState.latestMessageListProps!.onTurnOutputOpen!({
          kind: 'artifact',
          id: 'artifact:published-page',
          artifactId: artifact.id,
          title: artifact.title,
          artifact,
          sourceSessionId: 'session-1',
          turnId: 'turn-1',
        });
      });
      await flush();
      expect(
        first.container.querySelector('[data-web-shell-web-preview]') !== null,
      ).toBe(kind === 'workspace');
      expect(
        first.container.querySelector('[role="tab"]')?.textContent,
      ).toContain(artifact.title);
      expect(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state'),
      ).toContain(
        `"kind":"${kind === 'workspace' ? 'web_preview' : 'artifact'}"`,
      );
      act(() => first.unmount());
      const restored = renderApp(props);
      await flush();
      await flush();
      expect(
        restored.container.querySelector('[data-web-shell-web-preview]') !==
          null,
      ).toBe(kind === 'workspace');
      expect(
        restored.container.querySelector('[role="tab"]')?.textContent,
      ).toContain(artifact.title);
      if (kind === 'workspace') {
        const frames = () =>
          restored.container.querySelectorAll(
            'iframe[title="Web preview frame"]',
          );
        const original = frames()[0];
        expect(original).toBeDefined();
        for (const sourceSessionId of ['session-1', 'session-2']) {
          await act(async () => {
            testState.latestMessageListProps!.onTurnOutputOpen!({
              kind: 'artifact',
              id: 'artifact:updated',
              artifactId: 'updated',
              title: 'Updated',
              artifact: { ...artifact, id: 'updated', title: 'Updated' },
              sourceSessionId,
              turnId: 'turn-2',
            });
          });
          expect(frames()).toHaveLength(
            sourceSessionId === 'session-1' ? 1 : 2,
          );
          expect(frames()[0]).toBe(original);
        }
      } else {
        expect(restored.container.textContent).toContain(
          'This workspace may have been removed or the link is no longer valid.',
        );
        expect(
          window.localStorage.getItem('qwen-code-web-shell-right-panel-state'),
        ).not.toContain('"kind":"web_preview"');
      }
    },
  );

  it('restores preview settings under their owning session', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        v: 1,
        '/tmp/project\0session-2': {
          open: true,
          activeTabId: 'web-preview:second',
          tabs: [
            {
              id: 'web-preview:second',
              kind: 'web_preview',
              title: 'Second page',
              url: 'http://localhost:6544/second',
              viewport: 'desktop',
            },
          ],
        },
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'web-preview:stored',
          tabs: [
            {
              id: 'web-preview:stored',
              kind: 'web_preview',
              title: 'Web preview',
              url: 'http://localhost:6543/settings',
              viewport: 'mobile',
              html: 'do not persist page content',
            },
          ],
        },
      }),
    );
    const { container, rerender } = renderApp({
      rightPanel: { items: ['webPreview'] },
    });
    await flush();
    await flush();
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Development URL"]',
      )?.value,
    ).toBe('http://localhost:6543/settings');
    expect(
      container.querySelector<HTMLIFrameElement>(
        'iframe[title="Web preview frame"]',
      )?.style.width,
    ).toBe('390px');
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Viewport"]')!
        .click();
    });
    await flush();
    act(() => {
      Array.from(document.querySelectorAll('button'))
        .find((button) => button.textContent === 'Desktop width')!
        .click();
    });
    await flush();
    expect(
      JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
          '{}',
      )['/tmp/project\0session-1'].tabs,
    ).toEqual([
      {
        id: 'web-preview:stored',
        kind: 'web_preview',
        title: 'Web preview',
        url: 'http://localhost:6543/settings',
        viewport: 'desktop',
      },
    ]);
    mockConnection.sessionId = 'session-2';
    rerender();
    await flush();
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Development URL"]',
      )?.value,
    ).toBe('http://localhost:6544/second');
    expect(container.innerHTML).not.toContain('http://localhost:6543/settings');
    mockConnection.sessionId = 'session-1';
    rerender();
    await flush();
    await flush();
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Development URL"]',
      )?.value,
    ).toBe('http://localhost:6543/settings');
  });
});
