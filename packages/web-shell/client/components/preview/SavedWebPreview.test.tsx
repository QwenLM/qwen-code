// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Blob as NodeBlob } from 'node:buffer';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DaemonHttpError,
  type DaemonSessionArtifact,
} from '@qwen-code/sdk/daemon';
import { installBridge } from '../../test/download-bridge';
import { I18nProvider } from '../../i18n';
import { SavedWebPreview } from './SavedWebPreview';

const { readContent, client } = vi.hoisted(() => {
  const readContent = vi.fn();
  return { readContent, client: { readSessionArtifactContent: readContent } };
});
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client }),
  useConnection: () => ({ sessionId: 'active-session', clientId: 'viewer' }),
}));
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
const artifact = (id: string): DaemonSessionArtifact => ({
  id,
  title: 'Page',
  kind: 'html',
  storage: 'published',
  source: 'tool',
  status: 'available',
  retention: 'restorable',
  clientRetained: false,
  createdAt: '2026-09-07T00:00:00.000Z',
  updatedAt: '2026-09-07T00:00:00.000Z',
  metadata: { artifactType: 'web_preview_snapshot' },
});
function view(id: string, sourceSessionId = 'original-session') {
  return (
    <I18nProvider language="en">
      <SavedWebPreview
        artifact={artifact(id)}
        sourceSessionId={sourceSessionId}
      />
    </I18nProvider>
  );
}
function setupAndroid() {
  vi.stubGlobal('Blob', NodeBlob);
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL = vi.fn(() => 'blob:snapshot');
      static override revokeObjectURL = vi.fn();
    },
  );
  const click = vi
    .spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(() => undefined);
  return { ...installBridge(false), click };
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  readContent.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('SavedWebPreview', () => {
  it.each(['saved', 'cancelled', 'error'])(
    'waits for Android before confirming a saved page: %s',
    async (state) => {
      const { bridge, frames, reply, click } = setupAndroid();
      const html = '<h1>Résumé 你好</h1>';
      readContent.mockResolvedValue(html);
      container = document.createElement('div');
      root = createRoot(container);
      await act(async () => root.render(view('native')));
      const download = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Download Page.html"]',
      )!;
      await act(async () => download.click());
      expect(bridge.postMessage).toHaveBeenCalledTimes(3);
      expect(
        JSON.parse(String(bridge.postMessage.mock.calls[0]![0])),
      ).toMatchObject({
        op: 'begin',
        name: 'Page.html',
        size: new TextEncoder().encode(html).length,
      });
      expect(new TextDecoder().decode(frames[0]!.slice(36))).toBe(html);
      expect(click).not.toHaveBeenCalled();
      expect(readContent).toHaveBeenCalledTimes(1);
      expect(download.dataset.downloaded).toBeUndefined();
      expect(download.disabled).toBe(true);
      await act(async () => reply(state, { error: 'Write failed' }));
      expect(download.disabled).toBe(false);
      expect(download.dataset.downloaded).toBe(
        state === 'saved' ? 'true' : undefined,
      );
      const error = container.querySelector('[role="alert"]');
      if (state === 'error')
        expect(error?.textContent).toContain('Write failed');
      else expect(error).toBeNull();
    },
  );

  it('ignores a late save confirmation after switching snapshots', async () => {
    const { reply } = setupAndroid();
    readContent.mockResolvedValue('<h1>Page</h1>');
    container = document.createElement('div');
    root = createRoot(container);
    await act(async () => root.render(view('first')));
    const button = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Download Page.html"]',
      )!;
    await act(async () => button().click());
    expect(button().disabled).toBe(true);
    await act(async () => root.render(view('second')));
    await act(async () => reply('saved'));
    expect(button().disabled).toBe(false);
    expect(button().dataset.downloaded).toBeUndefined();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('reads the original session and cannot display a stale response in another version', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    let finishFirst!: (value: string) => void;
    readContent.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finishFirst = resolve;
        }),
    );
    readContent.mockResolvedValueOnce(
      '<h1>Version two</h1><script>let count=0</script>',
    );
    await act(async () => {
      root.render(view('one'));
    });
    const firstSignal = readContent.mock.calls[0]![2].signal as AbortSignal;
    expect(readContent).toHaveBeenCalledWith('original-session', 'one', {
      clientId: undefined,
      signal: firstSignal,
    });
    await act(async () => {
      root.render(view('two'));
    });
    expect(firstSignal.aborted).toBe(true);
    await act(async () => {
      finishFirst('<h1>Version one</h1>');
    });
    const iframe = container.querySelector('iframe')!;
    const contentFrame = new DOMParser()
      .parseFromString(iframe.srcdoc, 'text/html')
      .querySelector('iframe')!;
    expect(contentFrame.srcdoc).toContain('Version two');
    expect(contentFrame.srcdoc).not.toContain('Version one');
    expect(contentFrame.srcdoc).toContain('<script>let count=0</script>');
    expect(contentFrame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.srcdoc).toContain("frame-src 'none'");
    expect(iframe.sandbox?.value ?? iframe.getAttribute('sandbox')).toBe(
      'allow-scripts',
    );
    expect(iframe.srcdoc).toContain("default-src 'none'");
    expect(iframe.srcdoc).toContain('font-src data:');
    expect(container.textContent).toContain('Saved version');
  });

  it('shows an unavailable version without loading a current URL', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    readContent.mockRejectedValue(
      new DaemonHttpError(
        404,
        { error: 'artifact_snapshot_unavailable' },
        'missing',
      ),
    );
    await act(async () => {
      root.render(view('missing'));
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'missing or has changed',
    );
    expect(container.querySelector('iframe')).toBeNull();
    expect(readContent).toHaveBeenCalledTimes(1);
    // A terminal unavailable verdict must not offer another attempt.
    expect(container.querySelector('button')).toBeNull();
  });
  it('uses the active session identity locally and memoizes unchanged HTML', async () => {
    container = document.createElement('div');
    root = createRoot(container);
    readContent.mockResolvedValue('<h1>Local</h1>');
    const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');
    await act(async () => root.render(view('local', 'active-session')));
    expect(readContent.mock.calls[0]![2].clientId).toBe('viewer');
    expect(parse).toHaveBeenCalledTimes(1);
    await act(async () => root.render(view('local', 'active-session')));
    expect(readContent).toHaveBeenCalledTimes(1);
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it('refreshes loaded HTML from memory without another server read', async () => {
    container = document.createElement('div');
    root = createRoot(container);
    readContent
      .mockResolvedValueOnce('<h1>Version one</h1>')
      .mockRejectedValue(new DaemonHttpError(503, {}, 'busy'));
    await act(async () => root.render(view('one')));
    const originalFrame = container.querySelector('iframe')!;
    const originalDocument = originalFrame.srcdoc;
    await act(async () => container.querySelector('button')!.click());
    const refreshedFrame = container.querySelector('iframe')!;
    expect(refreshedFrame).not.toBe(originalFrame);
    expect(refreshedFrame.srcdoc).toBe(originalDocument);
    expect(refreshedFrame.srcdoc).toContain('Version one');
    expect(readContent).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it.each([
    new DaemonHttpError(503, {}, 'busy'),
    new DaemonHttpError(
      404,
      { code: 'session_not_found' },
      'session unavailable',
    ),
    new Error('timeout'),
  ])('retries transient failures: %s', async (error) => {
    container = document.createElement('div');
    root = createRoot(container);
    readContent
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce('<h1>Recovered</h1>');
    await act(async () => root.render(view('recover')));
    expect(container.textContent).toContain('Could not load');
    expect(container.textContent).not.toContain('missing or has changed');
    const retry = container.querySelector('button')!;
    expect(retry.textContent).toBe('Try again');
    await act(async () => retry.click());
    expect(readContent).toHaveBeenCalledTimes(2);
    expect(container.querySelector('iframe')!.srcdoc).toContain('Recovered');
  });

  it('downloads the raw saved HTML document with a sanitized filename', async () => {
    const rawHtml = '<!doctype html><main><h1>Quarterly Report</h1></main>';
    readContent.mockResolvedValue(rawHtml);
    const originalCreateObjectURL = Object.getOwnPropertyDescriptor(
      URL,
      'createObjectURL',
    );
    const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(
      URL,
      'revokeObjectURL',
    );
    const createdBlobs: Blob[] = [];
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn((blob: Blob) => {
        createdBlobs.push(blob);
        return 'blob:saved-preview';
      }),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
    const downloads: string[] = [];
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        downloads.push(this.download);
      });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <SavedWebPreview
              artifact={{ ...artifact('dl'), title: 'Q4 / Report: Summary' }}
              sourceSessionId="original-session"
            />
          </I18nProvider>,
        ),
      );

      const buttons = Array.from(container.querySelectorAll('button'));
      expect(buttons[0]?.dataset.variant).toBe('ghost');
      const downloadButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Download Q4 - Report- Summary.html"]',
      );
      expect(downloadButton).not.toBeNull();
      expect(downloadButton?.dataset.variant).toBe('outline');
      await act(async () => downloadButton!.click());
      expect(downloadButton?.dataset.downloaded).toBe('true');

      expect(downloads).toEqual(['Q4 - Report- Summary.html']);
      expect(createdBlobs).toHaveLength(1);
      expect(createdBlobs[0]?.type).toMatch(/^text\/html;\s*charset=utf-8$/);
      const savedHtml = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(createdBlobs[0]!);
      });
      expect(savedHtml).toBe(rawHtml);
    } finally {
      anchorClick.mockRestore();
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
    }
  });

  it('does not render Download when loading or when the request fails', async () => {
    readContent.mockRejectedValue(new Error('network down'));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(view('failed')));
    expect(
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Download'),
      ),
    ).toBeUndefined();
  });
});
