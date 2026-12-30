// @vitest-environment jsdom
import { bytesToHex } from '@noble/hashes/utils';
import { sha256 } from '@noble/hashes/sha2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DaemonHttpError,
  type DaemonSessionArtifact,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import type { ArtifactWorkspaceActions } from '../artifacts/artifact-workspace-target';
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

function linkedSource(state: 'current' | 'changed' | 'missing') {
  return {
    workspacePath: 'reports/report.html',
    sourceArtifactId: 'source-1',
    sourceRevision: 1,
    sourceSha256: bytesToHex(
      sha256(new TextEncoder().encode('<h1>Current</h1>')),
    ),
    state,
  } as const;
}

function sourceView(
  state: 'current' | 'changed' | 'missing',
  workspaceActions?: ArtifactWorkspaceActions,
) {
  return (
    <I18nProvider language="en">
      <SavedWebPreview
        artifact={artifact('source')}
        sourceSessionId="original-session"
        linkedSource={linkedSource(state)}
        workspaceActions={workspaceActions}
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

async function waitForCheck(check: () => void, attempts = 40): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      check();
      return;
    } catch (error) {
      if (attempt >= attempts) throw error;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
    }
  }
}

describe('SavedWebPreview', () => {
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
        Object.defineProperty(URL, 'revokeObjectURL', {
          configurable: true,
          value: vi.fn(),
        });
      }
    }
  });

  it('shows source state and keeps saved preview independent from current source', async () => {
    readContent.mockResolvedValue('<h1>Saved</h1>');
    const readWorkspaceFile = vi.fn().mockResolvedValue({
      kind: 'file',
      path: 'reports/report.html',
      content: '<h1>Current</h1>',
      encoding: 'utf-8',
      bom: false,
      lineEnding: 'lf',
      sizeBytes: 16,
      returnedBytes: 16,
      truncated: false,
      hash: `sha256:${bytesToHex(sha256(new TextEncoder().encode('<h1>Current</h1>')))}` as `sha256:${string}`,
    });
    const workspaceActions = {
      readWorkspaceFile,
      readFileBytes: vi.fn().mockResolvedValue({
        contentBase64: btoa('<h1>Current</h1>'),
        offset: 0,
        returnedBytes: 16,
        sizeBytes: 16,
      }),
      stat: vi.fn().mockResolvedValue({
        type: 'file',
        sizeBytes: 16,
        modifiedMs: 1,
      }),
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(sourceView('current', workspaceActions)));
    expect(
      container.querySelector('[data-source-state="current"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Current workspace file');
    expect(container.textContent).toContain('Saved version');
    const preview = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('View current source'),
    );
    await act(async () => {
      preview?.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(readWorkspaceFile).not.toHaveBeenCalled();
    expect(workspaceActions.readFileBytes).toHaveBeenCalled();
    expect(container.querySelectorAll('iframe')).toHaveLength(1);
    expect(container.querySelector('iframe')?.srcdoc).toContain('Current');
    expect(container.querySelector('iframe')?.srcdoc).not.toContain('Saved');
    const savedButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('View saved preview'),
    );
    await act(async () => savedButton?.click());
    expect(container.querySelectorAll('iframe')).toHaveLength(1);
    expect(container.querySelector('iframe')?.srcdoc).toContain('Saved');
  });

  it('resets source preview when the linked snapshot changes', async () => {
    readContent.mockResolvedValue('<h1>Saved one</h1>');
    const workspaceActions = {
      readFileBytes: vi.fn().mockResolvedValue({
        contentBase64: btoa('<h1>Current one</h1>'),
        offset: 0,
        returnedBytes: 20,
        sizeBytes: 20,
      }),
      stat: vi.fn().mockResolvedValue({
        type: 'file',
        sizeBytes: 20,
        modifiedMs: 1,
      }),
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(sourceView('current', workspaceActions)));
    const preview = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('View current source'),
    );
    await act(async () => {
      preview?.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(container.querySelector('iframe')?.srcdoc).toContain('Current one');
    readContent.mockResolvedValue('<h1>Saved two</h1>');
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <SavedWebPreview
            artifact={artifact('source-two')}
            sourceSessionId="original-session"
            linkedSource={{
              ...linkedSource('current'),
              workspacePath: 'reports/two.html',
            }}
            workspaceActions={workspaceActions}
          />
        </I18nProvider>,
      ),
    );
    expect(container.querySelector('iframe')?.srcdoc).toContain('Saved two');
    expect(container.querySelector('iframe')?.srcdoc).not.toContain(
      'Current one',
    );
  });

  it('downgrades current to changed when source bytes no longer match', async () => {
    readContent.mockResolvedValue('<h1>Saved</h1>');
    const workspaceActions = {
      readFileBytes: vi.fn().mockResolvedValue({
        contentBase64: btoa('<h1>Different</h1>'),
        offset: 0,
        returnedBytes: 19,
        sizeBytes: 19,
      }),
      stat: vi.fn().mockResolvedValue({
        type: 'file',
        sizeBytes: 19,
        modifiedMs: 1,
      }),
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(sourceView('current', workspaceActions)));
    const download = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Download current source'),
    );
    await act(async () => {
      download?.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(
      container.querySelector('[data-source-state="changed"]'),
    ).not.toBeNull();
    expect(container.querySelectorAll('iframe')).toHaveLength(1);
    expect(container.querySelector('iframe')?.srcdoc).toContain('Saved');
  });

  it('does not expose source actions for missing or unavailable states', async () => {
    readContent.mockResolvedValue('<h1>Saved</h1>');
    for (const [state, expected] of [
      ['missing', 'missing'],
      ['current', 'unavailable'],
    ] as const) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => root.render(sourceView(state)));
      expect(
        container.querySelector(`[data-source-state="${expected}"]`),
      ).not.toBeNull();
      expect(container.textContent).not.toContain('View current source');
      expect(container.textContent).not.toContain('Download current source');
      act(() => root.unmount());
      container.remove();
    }
  });

  it('keeps changed state when viewing a modified source and across fresh linkedSource references', async () => {
    readContent.mockResolvedValue('<h1>Saved</h1>');
    const workspaceActions = {
      readFileBytes: vi.fn().mockResolvedValue({
        contentBase64: btoa('<h1>Modified</h1>'),
        offset: 0,
        returnedBytes: 17,
        sizeBytes: 17,
      }),
      stat: vi.fn().mockResolvedValue({
        type: 'file',
        sizeBytes: 17,
        modifiedMs: 2,
      }),
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(sourceView('changed', workspaceActions)));
    expect(
      container.querySelector('[data-source-state="changed"]'),
    ).not.toBeNull();
    const preview = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('View current source'),
    );
    await act(async () => {
      preview?.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(
      container.querySelector('[data-source-state="changed"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Source modified since published');
    expect(container.querySelector('iframe')?.srcdoc).toContain('Modified');

    await act(async () => root.render(sourceView('current', workspaceActions)));
    const currentPreview = Array.from(
      container.querySelectorAll('button'),
    ).find((button) => button.textContent?.includes('View current source'));
    await act(async () => {
      currentPreview?.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(
      container.querySelector('[data-source-state="changed"]'),
    ).not.toBeNull();
    await act(async () => root.render(sourceView('current', workspaceActions)));
    expect(
      container.querySelector('[data-source-state="changed"]'),
    ).not.toBeNull();
  });

  it('returns to the saved snapshot when a source operation fails while viewing source', async () => {
    readContent.mockResolvedValue('<h1>Saved</h1>');
    let deleted = false;
    const workspaceActions = {
      readFileBytes: vi.fn().mockResolvedValue({
        contentBase64: btoa('<h1>Current</h1>'),
        offset: 0,
        returnedBytes: 16,
        sizeBytes: 16,
      }),
      stat: vi.fn(async () => {
        if (deleted) {
          throw new DaemonHttpError(
            404,
            { error: 'source deleted' },
            'source deleted',
          );
        }
        return { type: 'file' as const, sizeBytes: 16, modifiedMs: 1 };
      }),
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(sourceView('current', workspaceActions)));
    const preview = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('View current source'),
    );
    await act(async () => {
      preview?.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(container.querySelector('iframe')?.srcdoc).toContain('Current');

    deleted = true;
    const download = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Download current source'),
    );
    await act(async () => {
      download?.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(
      container.querySelector('[data-source-state="unavailable"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain('View saved preview');
    expect(container.textContent).not.toContain('View current source');
    expect(container.textContent).not.toContain('Download current source');
    expect(container.textContent).toContain('source deleted');
    expect(container.querySelectorAll('iframe')).toHaveLength(1);
    expect(container.querySelector('iframe')?.srcdoc).toContain('Saved');
  });

  it('keeps source actions after a transient source failure and retries', async () => {
    readContent.mockResolvedValue('<h1>Saved</h1>');
    let failOnce = true;
    const stat = vi.fn(async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('File changed while loading. Please retry.');
      }
      return { type: 'file' as const, sizeBytes: 16, modifiedMs: 1 };
    });
    const workspaceActions = {
      readFileBytes: vi.fn().mockResolvedValue({
        contentBase64: btoa('<h1>Current</h1>'),
        offset: 0,
        returnedBytes: 16,
        sizeBytes: 16,
      }),
      stat,
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(sourceView('current', workspaceActions)));
    const preview = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('View current source'),
    );
    await act(async () => {
      preview?.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(
      container.querySelector('[data-source-state="current"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('File changed while loading');
    const callsAfterFailure = stat.mock.calls.length;
    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('View current source'),
    );
    expect(retry).toBeDefined();
    await act(async () => {
      retry?.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(stat.mock.calls.length).toBeGreaterThan(callsAfterFailure);
    expect(container.querySelector('iframe')?.srcdoc).toContain('Current');
  });

  it('retries a failed saved snapshot while current source is displayed', async () => {
    readContent
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce('<h1>Recovered</h1>');
    const workspaceActions = {
      readFileBytes: vi.fn().mockResolvedValue({
        contentBase64: btoa('<h1>Current</h1>'),
        offset: 0,
        returnedBytes: 16,
        sizeBytes: 16,
      }),
      stat: vi.fn().mockResolvedValue({
        type: 'file',
        sizeBytes: 16,
        modifiedMs: 1,
      }),
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(sourceView('current', workspaceActions)));
    const preview = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('View current source'),
    );
    await act(async () => {
      preview?.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(container.querySelector('iframe')?.srcdoc).toContain('Current');
    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Try again',
    );
    expect(retry).toBeDefined();
    await act(async () => {
      retry?.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(readContent).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain('Try again');
  });

  it('requires explicit confirmation before rendering a large linked source', async () => {
    readContent.mockResolvedValue('<h1>Saved</h1>');
    const largeHtml = `<h1>Large source</h1><p>${'x'.repeat(1024 * 1024)}</p>`;
    const largeBytes = new TextEncoder().encode(largeHtml);
    const workspaceActions = {
      readFileBytes: vi.fn(
        async (
          _path: string,
          opts?: { offset?: number; maxBytes?: number },
        ) => {
          const offset = opts?.offset ?? 0;
          const maxBytes = opts?.maxBytes ?? largeBytes.length;
          const chunk = largeBytes.slice(offset, offset + maxBytes);
          return {
            contentBase64: Buffer.from(chunk).toString('base64'),
            offset,
            returnedBytes: chunk.length,
            sizeBytes: largeBytes.length,
          };
        },
      ),
      stat: vi.fn().mockResolvedValue({
        type: 'file',
        sizeBytes: largeBytes.length,
        modifiedMs: 1,
      }),
    };
    const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(sourceView('current', workspaceActions)));
    const parseCallsAfterSaved = parse.mock.calls.length;
    const preview = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('View current source'),
    );
    act(() => preview?.click());
    await waitForCheck(() =>
      expect(container.textContent).toContain(
        'This file is large. Render the full preview to view it.',
      ),
    );
    expect(container.querySelector('iframe')).toBeNull();
    expect(parse).toHaveBeenCalledTimes(parseCallsAfterSaved);
    const render = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Render full preview'),
    );
    expect(render).toBeDefined();
    act(() => render?.click());
    await waitForCheck(() =>
      expect(container.querySelector('iframe')?.srcdoc).toContain(
        'Large source',
      ),
    );
    expect(container.querySelector('iframe')?.getAttribute('sandbox')).toBe(
      'allow-scripts',
    );
    expect(parse).toHaveBeenCalledTimes(parseCallsAfterSaved + 1);
  });

  it('fails closed to unavailable for unsafe linked workspace paths', async () => {
    readContent.mockResolvedValue('<h1>Saved</h1>');
    const workspaceActions = {
      readFileBytes: vi.fn(),
      stat: vi.fn(),
    };
    for (const badPath of ['../secret.html', '/etc/passwd', 'a\\b.html']) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <SavedWebPreview
              artifact={artifact('unsafe-path')}
              sourceSessionId="original-session"
              linkedSource={{
                ...linkedSource('current'),
                workspacePath: badPath,
              }}
              workspaceActions={workspaceActions}
            />
          </I18nProvider>,
        ),
      );
      expect(
        container.querySelector('[data-source-state="unavailable"]'),
      ).not.toBeNull();
      expect(container.textContent).not.toContain('View current source');
      expect(container.textContent).not.toContain('Download current source');
      act(() => root.unmount());
      container.remove();
    }
    expect(workspaceActions.stat).not.toHaveBeenCalled();
    expect(workspaceActions.readFileBytes).not.toHaveBeenCalled();
  });

  it('ignores stale async source reads after switching snapshots', async () => {
    readContent.mockResolvedValue('<h1>Saved one</h1>');
    let resolveStat!: (value: {
      type: 'file';
      sizeBytes: number;
      modifiedMs: number;
    }) => void;
    const workspaceActions = {
      readFileBytes: vi.fn().mockResolvedValue({
        contentBase64: btoa('<h1>Stale one</h1>'),
        offset: 0,
        returnedBytes: 18,
        sizeBytes: 18,
      }),
      stat: vi.fn(
        () =>
          new Promise<{
            type: 'file';
            sizeBytes: number;
            modifiedMs: number;
          }>((resolve) => {
            resolveStat = resolve;
          }),
      ),
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(sourceView('current', workspaceActions)));
    const preview = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('View current source'),
    );
    act(() => preview?.click());

    readContent.mockResolvedValue('<h1>Saved two</h1>');
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <SavedWebPreview
            artifact={artifact('source-two')}
            sourceSessionId="original-session"
            linkedSource={{
              ...linkedSource('current'),
              workspacePath: 'reports/two.html',
            }}
            workspaceActions={workspaceActions}
          />
        </I18nProvider>,
      ),
    );
    await act(async () => {
      resolveStat({ type: 'file', sizeBytes: 18, modifiedMs: 1 });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(container.querySelector('iframe')?.srcdoc).toContain('Saved two');
    expect(container.querySelector('iframe')?.srcdoc).not.toContain(
      'Stale one',
    );
  });

  it('ignores stale source failures after switching snapshots', async () => {
    readContent.mockResolvedValue('<h1>Saved one</h1>');
    let rejectStat!: (reason?: unknown) => void;
    const workspaceActions = {
      readFileBytes: vi.fn(),
      stat: vi.fn(
        () =>
          new Promise<{
            type: 'file';
            sizeBytes: number;
            modifiedMs: number;
          }>((_, reject) => {
            rejectStat = reject;
          }),
      ),
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(sourceView('current', workspaceActions)));
    const preview = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('View current source'),
    );
    act(() => preview?.click());

    readContent.mockResolvedValue('<h1>Saved two</h1>');
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <SavedWebPreview
            artifact={artifact('source-two')}
            sourceSessionId="original-session"
            linkedSource={{
              ...linkedSource('current'),
              workspacePath: 'reports/two.html',
            }}
            workspaceActions={workspaceActions}
          />
        </I18nProvider>,
      ),
    );
    await act(async () => {
      rejectStat(new Error('stale source failure'));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(container.querySelector('iframe')?.srcdoc).toContain('Saved two');
    expect(container.textContent).not.toContain('stale source failure');
    expect(
      container.querySelector('[data-source-state="current"]'),
    ).not.toBeNull();
  });

  it('localizes linked source strip copy across all six supported languages', async () => {
    readContent.mockResolvedValue('<h1>Saved</h1>');
    const workspaceActions = {
      readFileBytes: vi.fn(),
      stat: vi.fn(),
    };
    const expected: Record<string, [string, string]> = {
      en: ['Current workspace file', 'View current source'],
      'zh-CN': ['当前工作区文件', '查看当前源文件'],
      'zh-TW': ['目前工作區檔案', '檢視目前原始檔案'],
      ja: ['現在のワークスペースファイル', '現在のソースを表示'],
      ru: ['Текущий файл рабочей области', 'Просмотреть текущий исходный файл'],
      ar: ['ملف مساحة العمل الحالي', 'عرض الملف المصدر الحالي'],
    };
    for (const [language, [label, action]] of Object.entries(expected)) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () =>
        root.render(
          <I18nProvider
            language={language as 'en' | 'zh-CN' | 'zh-TW' | 'ja' | 'ru' | 'ar'}
          >
            <SavedWebPreview
              artifact={artifact(`lang-${language}`)}
              sourceSessionId="original-session"
              linkedSource={linkedSource('current')}
              workspaceActions={workspaceActions}
            />
          </I18nProvider>,
        ),
      );
      expect(container.textContent).toContain(label);
      expect(container.textContent).toContain(action);
      expect(container.textContent).not.toContain('turnOutputs.');
      act(() => root.unmount());
      container.remove();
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
