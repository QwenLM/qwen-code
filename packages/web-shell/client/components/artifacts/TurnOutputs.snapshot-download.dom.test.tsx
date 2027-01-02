// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installBridge } from '../../test/download-bridge';
import { I18nProvider } from '../../i18n';

const { readFileBytes, stat, workspaceByCwd, readSessionArtifactContent } =
  vi.hoisted(() => ({
    readFileBytes: vi.fn(),
    stat: vi.fn(),
    workspaceByCwd: vi.fn(),
    readSessionArtifactContent: vi.fn(),
  }));

const workspaceRuntimeMock = vi.hoisted(() => ({
  enabled: true,
  value: {
    actions: { readFileBytes, stat },
    client: { workspaceByCwd, readSessionArtifactContent },
    capabilities: {
      workspaceCwd: '/primary',
      workspaces: [
        {
          id: 'primary-id',
          cwd: '/primary',
          primary: true,
          trusted: true,
        },
      ],
    },
  },
}));

vi.mock('../../utils/workspace-context.js', () => ({
  useOptionalWorkspaceRuntime: () =>
    workspaceRuntimeMock.enabled ? workspaceRuntimeMock.value : undefined,
}));

const { TurnOutputs } = await import('./TurnOutputs');

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const originalCreateObjectURL = Object.getOwnPropertyDescriptor(
  URL,
  'createObjectURL',
);
const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(
  URL,
  'revokeObjectURL',
);

const createdBlobs: Blob[] = [];
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

beforeEach(() => {
  workspaceRuntimeMock.enabled = true;
  createdBlobs.length = 0;
  readFileBytes.mockReset();
  stat.mockReset();
  workspaceByCwd.mockReset();
  readSessionArtifactContent.mockReset();
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      return 'blob:snapshot-card';
    }),
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: vi.fn(),
  });
});

afterEach(() => {
  while (mounted.length > 0) {
    const item = mounted.pop()!;
    act(() => item.root.unmount());
    item.container.remove();
  }
  if (originalCreateObjectURL) {
    Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL);
  } else {
    Reflect.deleteProperty(URL, 'createObjectURL');
  }
  if (originalRevokeObjectURL) {
    Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURL);
  } else {
    Reflect.deleteProperty(URL, 'revokeObjectURL');
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const snapshotArtifact: DaemonSessionArtifact = {
  id: 'snap-1',
  title: 'Revenue / Chart',
  kind: 'html',
  storage: 'published',
  source: 'tool',
  status: 'available',
  retention: 'restorable',
  clientRetained: false,
  createdAt: '2026-09-07T00:00:00.000Z',
  updatedAt: '2026-09-07T00:00:00.000Z',
  metadata: { artifactType: 'web_preview_snapshot' },
};

const remotePublished: DaemonSessionArtifact = {
  id: 'pub-remote',
  title: 'Remote App',
  kind: 'html',
  storage: 'published',
  source: 'tool',
  status: 'available',
  url: 'https://example.com/app',
  createdAt: '2026-09-07T00:00:00.000Z',
  updatedAt: '2026-09-07T00:00:00.000Z',
};

describe('TurnOutputs saved webpage snapshot downloads', () => {
  it('sends the original snapshot to Android and reports a failed write', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const { bridge, frames, reply } = installBridge(false);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(
      () => undefined,
    );
    const html = '<h1>Revenue £</h1>';
    readSessionArtifactContent.mockResolvedValueOnce(html);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const onError = vi.fn();
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-snap"
            sourceSessionId="sess-snap"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[snapshotArtifact]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
            onError={onError}
          />
        </I18nProvider>,
      ),
    );
    const button = container.querySelector<HTMLButtonElement>(
      'button[title="Download Revenue / Chart"]',
    )!;
    await act(async () => button.click());
    expect(bridge.postMessage).toHaveBeenCalledTimes(3);
    expect(
      JSON.parse(String(bridge.postMessage.mock.calls[0]![0])),
    ).toMatchObject({
      op: 'begin',
      name: 'Revenue - Chart.html',
      size: new TextEncoder().encode(html).length,
    });
    expect(new TextDecoder().decode(frames[0]!.slice(36))).toBe(html);
    expect(createdBlobs).toHaveLength(0);
    expect(onError).not.toHaveBeenCalled();
    await act(async () => reply('error', { error: 'Write failed' }));
    expect(onError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.stringContaining('Write failed'),
    );
  });

  it('downloads authorized snapshot cards, reports unavailable errors, and aborts cleanly on unmount', async () => {
    const rawHtml = '<!doctype html><h1>Saved Snapshot</h1>';
    readSessionArtifactContent.mockResolvedValueOnce(rawHtml);
    const downloads: string[] = [];
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        downloads.push(this.download);
      });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const onError = vi.fn();

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-snap"
            sourceSessionId="sess-snap"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[snapshotArtifact, remotePublished]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
            onError={onError}
          />
        </I18nProvider>,
      );
    });

    const downloadButtons = Array.from(
      container.querySelectorAll('button'),
    ).filter((button) => button.textContent?.trim() === 'Download');
    // Only the saved web preview snapshot gets Download, not the remote published link.
    expect(downloadButtons).toHaveLength(1);
    expect(downloadButtons[0]?.getAttribute('title')).toBe(
      'Download Revenue / Chart',
    );

    await act(async () => {
      downloadButtons[0]!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(readSessionArtifactContent).toHaveBeenCalledWith(
      'sess-snap',
      'snap-1',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(downloads).toEqual(['Revenue - Chart.html']);
    expect(createdBlobs).toHaveLength(1);
    const savedHtml = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(createdBlobs[0]!);
    });
    expect(savedHtml).toBe(rawHtml);

    // Snapshot unavailable error maps to the localized savedUnavailable message.
    readSessionArtifactContent.mockRejectedValueOnce(
      Object.assign(new Error('missing'), {
        name: 'DaemonHttpError',
        status: 404,
        body: { code: 'artifact_snapshot_unavailable' },
      }),
    );
    await act(async () => {
      downloadButtons[0]!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onError).toHaveBeenCalledWith(
      expect.any(Error),
      'This saved version is missing or has changed. It cannot be opened.',
    );

    // Unmounting mid-download aborts the request and does not trigger a save.
    let capturedSignal: AbortSignal | undefined;
    let resolvePending!: (html: string) => void;
    readSessionArtifactContent.mockImplementationOnce(
      (_sid, _aid, opts?: { signal?: AbortSignal }) => {
        capturedSignal = opts?.signal;
        return new Promise<string>((resolve) => {
          resolvePending = resolve;
        });
      },
    );
    act(() => downloadButtons[0]!.click());
    expect(capturedSignal?.aborted).toBe(false);
    act(() => root.unmount());
    expect(capturedSignal?.aborted).toBe(true);
    await act(async () => {
      resolvePending('<html>late</html>');
      await Promise.resolve();
    });
    expect(downloads).toEqual(['Revenue - Chart.html']);
    anchorClick.mockRestore();
  });

  it('hides snapshot Download for untrusted/unknown workspaces', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-untrusted-snap"
            sourceSessionId="sess-untrusted"
            workspaceCwd="/untrusted"
            changes={[]}
            artifacts={[snapshotArtifact]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });
    const buttons = Array.from(container.querySelectorAll('button')).filter(
      (button) => button.textContent?.trim() === 'Download',
    );
    expect(buttons).toHaveLength(0);
  });
});
