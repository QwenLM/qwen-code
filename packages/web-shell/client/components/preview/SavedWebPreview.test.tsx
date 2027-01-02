// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DaemonHttpError,
  type DaemonSessionArtifact,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { SavedWebPreview } from './SavedWebPreview';

const { readContent, client } = vi.hoisted(() => {
  const readContent = vi.fn();
  return { readContent, client: { readSessionArtifactContent: readContent } };
});
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client, baseUrl: 'http://127.0.0.1:4170' }),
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
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  readContent.mockReset();
  vi.restoreAllMocks();
});

describe('SavedWebPreview', () => {
  it('only offers the recorded publication and never guesses from the artifact URL', async () => {
    container = document.createElement('div');
    root = createRoot(container);
    readContent.mockResolvedValue('<p>Offline</p>');
    const open = vi.fn();
    const render = (
      publishedUrl?: string,
      overrides: Partial<DaemonSessionArtifact> = {},
    ) =>
      act(async () => {
        root.render(
          <I18nProvider language="en">
            <SavedWebPreview
              artifact={{
                ...artifact('same'),
                toolName: 'Artifact',
                ...overrides,
                url: 'https://example.test/unrelated',
                createdAt: 'invalid',
                metadata: {
                  artifactType: 'web_preview_snapshot',
                  publishedUrl: publishedUrl ?? null,
                },
              }}
              onOpenLivePage={open}
            />
          </I18nProvider>,
        );
      });
    const target = 'https://example.test/report?day=2#details';
    await render(target);
    expect(container.querySelector('time')).toBeNull();
    expect(container.textContent).not.toContain('Turn ID');
    expect(open).not.toHaveBeenCalled();
    const button = () =>
      Array.from(container.querySelectorAll('button')).find(
        (el) => el.textContent === 'Open live page',
      );
    button()!.click();
    expect(open).toHaveBeenCalledWith(target);
    for (const url of [
      undefined,
      'file:///tmp/page',
      'javascript:void(0)',
      'http://localhost:4170/private',
      window.location.href,
      'https://user@example.test',
    ]) {
      await render(url);
      expect(button()).toBeUndefined();
    }
    for (const override of [
      { toolName: 'Other' },
      { storage: 'workspace' },
      { kind: 'markdown' },
      { source: 'hook' },
    ] as const) {
      await render(target, override);
      expect(button()).toBeUndefined();
    }
  });

  it('shows only an unambiguous creation turn when attribution is recorded', async () => {
    container = document.createElement('div');
    root = createRoot(container);
    readContent.mockResolvedValue('');
    const item = artifact('history');
    const render = (turns: Array<[string, 'created' | 'updated']>) =>
      act(async () => {
        root.render(
          <I18nProvider language="en">
            <SavedWebPreview
              artifact={{
                ...item,
                turnId: 'later',
                turnAttributions: turns.map(([turnId, action], index) => ({
                  turnId,
                  action,
                  revision: index + 1,
                  updatedAt: item.createdAt,
                })),
              }}
            />
          </I18nProvider>,
        );
      });
    await render([['first', 'created']]);
    expect(container.textContent).toContain('Turn ID: first');
    await render([
      ['first', 'created'],
      ['later', 'updated'],
    ]);
    expect(container.textContent).toContain('Turn ID: first');
    await render([
      ['first', 'created'],
      ['second', 'created'],
    ]);
    expect(container.textContent).not.toContain('Turn ID');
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
      act(() => downloadButton!.click());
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
