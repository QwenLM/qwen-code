// @vitest-environment jsdom
import {
  mockConnection,
  mockSessionActions,
  testState,
  renderApp,
  flush,
} from './test/app-fixture';
import { describe, expect, it } from 'vitest';
import { act } from 'react';

import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';

describe('web preview', () => {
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
