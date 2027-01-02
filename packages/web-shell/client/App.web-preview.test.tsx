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
  deferred,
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
  url = artifact.url,
) {
  return act(async () => {
    testState.latestMessageListProps!.onTurnOutputOpen!({
      kind: 'artifact',
      id: `artifact:${id}`,
      artifactId: id,
      title,
      artifact: { ...artifact, id, title, url },
      sourceSessionId,
      turnId: 'turn-1',
    });
  });
}

type StoredPanelState = {
  open?: boolean;
  activeTabId?: string | null;
  tabs?: Array<Record<string, unknown>>;
};

function storedPanelState(
  key = '/tmp/project\0session-1',
): StoredPanelState | undefined {
  const raw = window.localStorage.getItem(
    'qwen-code-web-shell-right-panel-state',
  );
  if (!raw) return undefined;
  return (JSON.parse(raw) as Record<string, StoredPanelState>)[key];
}

function storedPreviewTabs() {
  const raw = window.localStorage.getItem(
    'qwen-code-web-shell-right-panel-state',
  );
  if (!raw) return [];
  const stored = JSON.parse(raw) as Record<string, StoredPanelState>;
  return Object.values(stored).flatMap((state) =>
    (state?.tabs ?? []).filter((tab) => tab['kind'] === 'web_preview'),
  );
}

async function submitPreviewUrl(container: HTMLElement, value: string) {
  const input = container.querySelector<HTMLInputElement>(
    'input[aria-label="Development URL"]',
  );
  expect(input).not.toBeNull();
  const setValue = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )!.set!;
  await act(async () => {
    setValue.call(input, value);
    input!.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    input!
      .closest('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await flush();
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

async function renderRestoringPreview({
  includeMonitor = true,
  extraTabs = [],
  viewport = 'mobile',
}: {
  includeMonitor?: boolean;
  extraTabs?: Array<Record<string, unknown>>;
  viewport?:
    | 'desktop'
    | 'mobile'
    | { width: number; height: number; zoom: 'fit' | 50 | 75 | 100 };
} = {}) {
  const tasks =
    deferred<Awaited<ReturnType<typeof mockSessionActions.getTasks>>>();
  mockSessionActions.getTasks.mockReturnValue(tasks.promise);
  const preview = {
    id: 'web-preview:saved',
    kind: 'web_preview',
    title: artifact.title,
    url: artifact.url,
    viewport,
    liveSource: JSON.stringify([null, '/tmp/project', 'session-1']),
  };
  window.localStorage.setItem(
    'qwen-code-web-shell-right-panel-state',
    JSON.stringify({
      '/tmp/project\0session-1': {
        open: true,
        activeTabId: preview.id,
        tabs: [
          ...(includeMonitor
            ? [{ id: 'monitor:m', kind: 'monitor', title: 'Dev', taskId: 'm' }]
            : []),
          ...extraTabs,
          preview,
        ],
      },
    }),
  );

  const view = await renderOpenPreview();
  expect(mockSessionActions.getTasks).toHaveBeenCalled();
  expect(testState.latestArtifactPanelProps?.restoring).toBe(true);
  const finishRestore = async () => {
    await act(async () => {
      tasks.resolve({ v: 1, sessionId: 'session-1', now: 1, tasks: [] });
      await tasks.promise;
    });
    await flush();
  };
  return { ...view, preview, finishRestore };
}

describe('web preview App integration', () => {
  it('restores a persisted fixed viewport', async () => {
    const fixed = { width: 768, height: 1024, zoom: 75 as const };
    const view = await renderRestoringPreview({ viewport: fixed });
    await view.finishRestore();
    expect(storedPreviewTabs()[0]?.['viewport']).toEqual(fixed);
    const frame = view.container.querySelector<HTMLIFrameElement>(
      'iframe[title="Web preview frame"]',
    );
    expect(frame?.style.width).toBe('768px');
    expect(frame?.style.height).toBe('1024px');
    expect(frame?.style.transform).toBe('scale(0.75)');
    view.unmount();
  });

  it('reuses the saved preview while the panel is waiting for tasks', async () => {
    const view = await renderRestoringPreview();
    const { preview } = view;
    const frames = () =>
      view.container.querySelectorAll('iframe[title="Web preview frame"]');
    const original = frames()[0];
    expect(original).toBeDefined();
    await view.finishRestore();
    expect(frames()).toHaveLength(1);
    expect(frames()[0]).toBe(original);
    expect(storedPreviewTabs()).toEqual([preview]);
    await openArtifact('Updated webpage', 'updated');
    expect(frames()).toHaveLength(1);
    expect(frames()[0]).toBe(original);
    expect(storedPreviewTabs()).toEqual([
      { ...preview, title: 'Updated webpage' },
    ]);
    view.unmount();
  });

  it.each([false, true])(
    'keeps a preview closed during restore (switch sessions: %s)',
    async (switchSessions) => {
      const view = await renderRestoringPreview();
      const close = view.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Close Published webpage"]',
      );
      expect(close).not.toBeNull();
      await act(async () => close!.click());
      await flush();
      const stateAfterClose = storedPanelState();
      expect(stateAfterClose?.tabs?.map((tab) => tab['id'])).toContain(
        'monitor:m',
      );
      expect(stateAfterClose?.activeTabId).toBe('monitor:m');
      expect(stateAfterClose?.open).toBe(true);
      if (switchSessions) {
        mockConnection.sessionId = 'session-2';
        view.rerender();
        await flush();
        mockConnection.sessionId = 'session-1';
        view.rerender();
        await flush();
        expect(mockSessionActions.getTasks).toHaveBeenCalledTimes(2);
      }
      await view.finishRestore();
      expect(storedPreviewTabs()).toEqual([]);
      expect(
        view.container.querySelector('iframe[title="Web preview frame"]'),
      ).toBeNull();
      view.unmount();
    },
  );

  it('keeps a preview closed during a second restore closed', async () => {
    const view = await renderRestoringPreview();
    mockConnection.sessionId = 'session-2';
    view.rerender();
    await flush();
    mockConnection.sessionId = 'session-1';
    view.rerender();
    await flush();
    expect(mockSessionActions.getTasks).toHaveBeenCalledTimes(2);
    await openArtifact(artifact.title, artifact.id);
    await flush();
    const close = view.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close Published webpage"]',
    );
    expect(close).not.toBeNull();
    await act(async () => close!.click());
    await flush();
    await view.finishRestore();
    expect(storedPreviewTabs()).toEqual([]);
    expect(
      view.container.querySelector('iframe[title="Web preview frame"]'),
    ).toBeNull();
    view.unmount();
  });

  it('keeps a navigated URL when a pending restore resolves', async () => {
    const view = await renderRestoringPreview();
    await submitPreviewUrl(
      view.container,
      'https://preview.example/other.html',
    );
    await view.finishRestore();
    expect(
      view.container.querySelector<HTMLInputElement>(
        'input[aria-label="Development URL"]',
      )?.value,
    ).toBe('https://preview.example/other.html');
    const tabs = storedPreviewTabs();
    expect(tabs).toHaveLength(1);
    expect(tabs[0]?.['url']).toBe('https://preview.example/other.html');
    expect(tabs[0]?.['liveSource']).toBeUndefined();
    view.unmount();
  });

  it('keeps an extra preview opened during restore across session switches', async () => {
    const view = await renderRestoringPreview();
    await openArtifact('Second webpage', 'second', 'session-2');
    await flush();
    mockConnection.sessionId = 'session-2';
    view.rerender();
    await flush();
    mockConnection.sessionId = 'session-1';
    view.rerender();
    await flush();
    expect(mockSessionActions.getTasks).toHaveBeenCalledTimes(2);
    await view.finishRestore();
    expect(
      view.container.querySelectorAll(
        'button[aria-label="Close Second webpage"]',
      ),
    ).toHaveLength(1);
    expect(
      storedPreviewTabs().filter((tab) => tab['title'] === 'Second webpage'),
    ).toHaveLength(1);
    view.unmount();
  });

  it('removes an artifact tab closed during restore from pending state', async () => {
    const view = await renderRestoringPreview({
      extraTabs: [
        {
          id: 'artifact:foo',
          kind: 'artifact',
          artifactId: 'foo',
          title: 'Artifact',
        },
      ],
    });
    await act(async () => {
      testState.latestArtifactPanelProps!.onOpenArtifact!('foo');
    });
    await flush();
    await act(async () => {
      testState.latestArtifactPanelProps!.onCloseTab!('artifact:foo');
    });
    await flush();
    expect(storedPanelState()?.tabs?.map((tab) => tab['id'])).not.toContain(
      'artifact:foo',
    );
    await view.finishRestore();
    expect(storedPanelState()?.tabs?.map((tab) => tab['id'])).not.toContain(
      'artifact:foo',
    );
    expect(
      view.container.querySelector('button[aria-label="Close Artifact"]'),
    ).toBeNull();
    view.unmount();
  });

  it.each([false, true])('close during restore, reopen=%s', async (reopen) => {
    const tasks =
      deferred<Awaited<ReturnType<typeof mockSessionActions.getTasks>>>();
    mockSessionActions.getTasks.mockReturnValue(tasks.promise);
    mockConnection.capabilities.features = ['session_tasks'];
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'artifact:foo',
          tabs: [
            {
              id: 'artifact:foo',
              kind: 'artifact',
              artifactId: 'foo',
              title: 'Artifact',
            },
            {
              id: 'scheduled:1',
              kind: 'scheduled_task',
              title: 'Scheduled task',
              toolCallId: 'scheduled:session:cron:task-1',
            },
          ],
        },
      }),
    );
    const view = renderApp({ rightPanel: { items: ['webPreview'] } });
    await flush();
    await flush();
    expect(mockSessionActions.getTasks).toHaveBeenCalled();
    expect(testState.latestArtifactPanelProps?.restoring).toBe(true);
    const open = () =>
      act(async () => {
        testState.latestArtifactPanelProps!.onOpenArtifact!('foo');
      });
    await open();
    await act(async () => {
      testState.latestArtifactPanelProps!.onCloseTab!('artifact:foo');
    });
    await flush();
    if (reopen) await open();
    const artifactTabs = () =>
      view.container.querySelectorAll('button[aria-label="Close Artifact"]');
    expect(artifactTabs()).toHaveLength(reopen ? 1 : 0);
    await act(async () => {
      tasks.resolve({ v: 1, sessionId: 'session-1', now: 1, tasks: [] });
      await tasks.promise;
    });
    await flush();
    expect(
      (storedPanelState()?.tabs ?? []).filter(
        (tab) => tab['id'] === 'artifact:foo',
      ),
    ).toHaveLength(reopen ? 1 : 0);
    expect(artifactTabs()).toHaveLength(reopen ? 1 : 0);
    view.unmount();
  });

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
      await openArtifact(
        'Local webpage',
        'local-page',
        'session-1',
        'http://localhost:4000/',
      );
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

  it('keeps mounted preview order when saved previews restore in another order', async () => {
    const tasks =
      deferred<Awaited<ReturnType<typeof mockSessionActions.getTasks>>>();
    mockSessionActions.getTasks.mockReturnValue(tasks.promise);
    const liveSource = JSON.stringify([null, '/tmp/project', 'session-1']);
    const previewA = {
      id: 'web-preview:a',
      kind: 'web_preview',
      title: 'Page A',
      url: 'https://preview.example/a.html',
      viewport: 'desktop',
      liveSource,
    };
    const previewB = {
      id: 'web-preview:b',
      kind: 'web_preview',
      title: 'Page B',
      url: 'https://preview.example/b.html',
      viewport: 'desktop',
      liveSource,
    };
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: previewA.id,
          tabs: [
            { id: 'monitor:m', kind: 'monitor', title: 'Dev', taskId: 'm' },
            previewA,
            previewB,
          ],
        },
      }),
    );
    const view = renderApp({ rightPanel: { items: ['webPreview'] } });
    await flush();
    await flush();
    await openArtifact(
      'Page B',
      'b',
      'session-1',
      'https://preview.example/b.html',
    );
    await flush();
    await openArtifact(
      'Page A',
      'a',
      'session-1',
      'https://preview.example/a.html',
    );
    await flush();
    const frames = () =>
      Array.from(
        view.container.querySelectorAll<HTMLIFrameElement>(
          'iframe[title="Web preview frame"]',
        ),
      );
    const pageName = (frame: HTMLIFrameElement) =>
      frame.getAttribute('srcdoc')?.includes('/b.html') ? 'b' : 'a';
    const frameB = frames().find((frame) => pageName(frame) === 'b');
    const frameA = frames().find((frame) => pageName(frame) === 'a');
    expect(frameB).toBeDefined();
    expect(frameA).toBeDefined();
    expect(frames().map(pageName)).toEqual(['b', 'a']);
    await act(async () => {
      tasks.resolve({ v: 1, sessionId: 'session-1', now: 1, tasks: [] });
      await tasks.promise;
    });
    await flush();
    expect(frames().map(pageName)).toEqual(['b', 'a']);
    expect(frames()[0]).toBe(frameB);
    expect(frames()[1]).toBe(frameA);
    view.unmount();
  });
});
