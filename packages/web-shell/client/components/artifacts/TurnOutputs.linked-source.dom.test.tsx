// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { createHash } from 'node:crypto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installBridge } from '../../test/download-bridge';
import { I18nProvider } from '../../i18n';
import { WebShellCustomizationProvider } from '../../customization';
import type { WebShellSessionArtifact } from './session-artifact-contract';
import type { TurnOutputOpenRequest } from './TurnOutputs';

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

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

beforeEach(() => {
  vi.stubGlobal('Blob', NodeBlob);
  workspaceRuntimeMock.enabled = true;
  readFileBytes.mockReset();
  stat.mockReset();
  workspaceByCwd.mockReset();
  readSessionArtifactContent.mockReset();
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn(() => 'blob:linked-card'),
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderOutputs(
  artifacts: readonly WebShellSessionArtifact[],
  options?: {
    onOpenRequest?: (req: TurnOutputOpenRequest) => void;
    filterArtifact?: (artifact: WebShellSessionArtifact) => boolean;
  },
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellCustomizationProvider
          value={{ filterArtifact: options?.filterArtifact }}
        >
          <TurnOutputs
            turnId="turn-1"
            sourceSessionId="sess-1"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={artifacts}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenRequest={options?.onOpenRequest ?? (() => {})}
            onOpenScheduledTask={() => {}}
          />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );
  });
  return container;
}

const sourceHtmlArtifact: WebShellSessionArtifact = {
  id: 'ws-report',
  title: 'report.html',
  kind: 'html',
  storage: 'workspace',
  source: 'tool',
  status: 'available',
  workspacePath: 'reports/report.html',
  mimeType: 'text/html',
  sizeBytes: 1024,
  retention: 'restorable',
  clientRetained: false,
  createdAt: '2026-12-22T02:00:00.000Z',
  updatedAt: '2026-12-22T02:00:00.000Z',
};

function makeLinkedCard(
  state: 'current' | 'changed' | 'missing',
  source?: WebShellSessionArtifact,
): WebShellSessionArtifact {
  return {
    id: 'snap-report',
    title: 'Quarterly Report',
    kind: 'html',
    storage: 'published',
    source: 'tool',
    status: 'available',
    toolName: 'artifact',
    sizeBytes: 1200,
    retention: 'restorable',
    clientRetained: false,
    createdAt: '2026-12-22T02:00:01.000Z',
    updatedAt: '2026-12-22T02:00:01.000Z',
    metadata: {
      artifactType: 'web_preview_snapshot',
      publishedUrl: 'file:///runtime/artifacts/r/index.html',
      'qwen.published.sourceWorkspacePath': 'reports/report.html',
      'qwen.published.sourceArtifactId': 'ws-report',
    },
    linkedSource: {
      ...(source ? { artifact: source } : {}),
      workspacePath: 'reports/report.html',
      sourceArtifactId: 'ws-report',
      sourceRevision: 1,
      sourceSha256: createHash('sha256')
        .update('<!doctype html><h1>Source</h1>')
        .digest('hex'),
      state,
    },
  };
}

function mockWorkspaceHtmlDownload(html: string) {
  const bytes = Buffer.from(html, 'utf8');
  stat.mockResolvedValue({
    type: 'file',
    sizeBytes: bytes.length,
    modifiedMs: 1_700_000_000_000,
  });
  readFileBytes.mockResolvedValue({
    contentBase64: bytes.toString('base64'),
    offset: 0,
    returnedBytes: bytes.length,
    sizeBytes: bytes.length,
  });
}

describe('TurnOutputs linked HTML source + saved preview card', () => {
  it('renders one report.html card where Download fetches the workspace source and Preview opens the saved snapshot', async () => {
    mockWorkspaceHtmlDownload('<!doctype html><h1>Source</h1>');
    const downloads: string[] = [];
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        downloads.push(this.download);
      });
    const onOpenRequest = vi.fn();

    const container = renderOutputs(
      [makeLinkedCard('current', sourceHtmlArtifact)],
      { onOpenRequest },
    );

    expect(container.textContent).toContain('report.html');
    expect(container.textContent).toContain('HTML · Saved version · 1.0 KB');

    const buttons = Array.from(container.querySelectorAll('button'));
    const downloadBtn = buttons.find(
      (b) => b.textContent?.trim() === 'Download',
    );
    const previewBtn = buttons.find((b) => b.textContent?.trim() === 'Preview');
    expect(downloadBtn).toBeDefined();
    expect(downloadBtn?.disabled).toBe(false);
    expect(downloadBtn?.getAttribute('title')).toBe('Download report.html');
    expect(previewBtn).toBeDefined();
    expect(previewBtn?.disabled).toBe(false);

    await act(async () => {
      downloadBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(stat).toHaveBeenCalledWith('reports/report.html');
    expect(readFileBytes).toHaveBeenCalledWith(
      'reports/report.html',
      expect.objectContaining({ offset: 0 }),
    );
    expect(readSessionArtifactContent).not.toHaveBeenCalled();
    expect(downloads).toEqual(['report.html']);

    act(() => {
      previewBtn!.click();
    });
    expect(onOpenRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'artifact:snap-report',
        kind: 'artifact',
        artifactId: 'snap-report',
        title: 'report.html',
      }),
    );
    anchorClick.mockRestore();
  });

  it('sends the verified workspace bytes to Android without opening a browser download', async () => {
    const html = '<!doctype html><h1>Source</h1>';
    mockWorkspaceHtmlDownload(html);
    const { bridge, frames } = installBridge();
    const container = renderOutputs([
      makeLinkedCard('current', sourceHtmlArtifact),
    ]);
    const button = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Download',
    )!;
    await act(async () => button.click());
    expect(bridge.postMessage).toHaveBeenCalledTimes(3);
    expect(
      JSON.parse(String(bridge.postMessage.mock.calls[0]![0])),
    ).toMatchObject({ op: 'begin', name: 'report.html', mime: 'text/html' });
    expect(new TextDecoder().decode(frames[0]!.slice(36))).toBe(html);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(readFileBytes).toHaveBeenCalledOnce();
    expect(readSessionArtifactContent).not.toHaveBeenCalled();
  });

  it('requires an explicit current-source download for a same-size edit after listing', async () => {
    mockWorkspaceHtmlDownload('<!doctype html><h1>Edited</h1>');
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
    const container = renderOutputs([
      makeLinkedCard('current', sourceHtmlArtifact),
    ]);
    const button = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Download',
    )!;
    await act(async () => button.click());
    expect(click).not.toHaveBeenCalled();
    expect(button.textContent).toContain('Download current source');
    await act(async () => button.click());
    expect(click).toHaveBeenCalledTimes(1);
    expect(readSessionArtifactContent).not.toHaveBeenCalled();
  });

  it('explains denied source access without disabling preview', () => {
    const source = { ...sourceHtmlArtifact, canReadContent: false };
    const container = renderOutputs([makeLinkedCard('current', source)]);
    const buttons = Array.from(container.querySelectorAll('button'));
    const download = buttons.find((b) => b.textContent?.trim() === 'Download');
    expect(download?.disabled).toBe(true);
    expect(download?.getAttribute('aria-label')).toContain(
      'Source file unavailable',
    );
    expect(
      buttons.find((b) => b.textContent?.trim() === 'Preview')?.disabled,
    ).toBe(false);
    expect(container.textContent).toContain('Source file unavailable');
  });

  it('shows a clear modified state on Download when the workspace source changed while keeping Preview on the saved version', async () => {
    mockWorkspaceHtmlDownload('<!doctype html><h1>Updated</h1>');
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
    const onOpenRequest = vi.fn();

    const container = renderOutputs(
      [makeLinkedCard('changed', sourceHtmlArtifact)],
      { onOpenRequest },
    );

    expect(container.textContent).toContain('Source modified since published');
    const buttons = Array.from(container.querySelectorAll('button'));
    const downloadBtn = buttons.find(
      (b) => b.textContent?.trim() === 'Download current source',
    );
    const previewBtn = buttons.find((b) => b.textContent?.trim() === 'Preview');
    expect(downloadBtn?.disabled).toBe(false);
    expect(downloadBtn?.getAttribute('title')).toBe(
      'Download report.html (workspace file modified since published)',
    );
    expect(previewBtn?.disabled).toBe(false);

    await act(async () => {
      downloadBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(stat).toHaveBeenCalledWith('reports/report.html');
    expect(readFileBytes).toHaveBeenCalledWith(
      'reports/report.html',
      expect.objectContaining({ offset: 0 }),
    );

    act(() => {
      previewBtn!.click();
    });
    expect(onOpenRequest).toHaveBeenCalledWith(
      expect.objectContaining({ artifactId: 'snap-report' }),
    );
    anchorClick.mockRestore();
  });

  it('disables Download with a clear missing-source tooltip and keeps Preview enabled when the source file is gone', () => {
    const onOpenRequest = vi.fn();
    const container = renderOutputs([makeLinkedCard('missing', undefined)], {
      onOpenRequest,
    });

    expect(container.textContent).toContain('report.html');
    expect(container.textContent).toContain('Source file missing');

    const buttons = Array.from(container.querySelectorAll('button'));
    const downloadBtn = buttons.find(
      (b) => b.textContent?.trim() === 'Download',
    );
    const previewBtn = buttons.find((b) => b.textContent?.trim() === 'Preview');
    expect(downloadBtn?.disabled).toBe(true);
    expect(downloadBtn?.parentElement?.getAttribute('title')).toBe(
      'Source file not found in the workspace: reports/report.html',
    );
    expect(previewBtn?.disabled).toBe(false);

    act(() => {
      previewBtn!.click();
    });
    expect(onOpenRequest).toHaveBeenCalledWith(
      expect.objectContaining({ artifactId: 'snap-report' }),
    );
    expect(readFileBytes).not.toHaveBeenCalled();
    expect(readSessionArtifactContent).not.toHaveBeenCalled();
  });

  it('falls back cleanly when host filterArtifact hides one side of a linked card', () => {
    const card = makeLinkedCard('current', sourceHtmlArtifact);

    const onlyWorkspace = renderOutputs([card], {
      filterArtifact: (artifact) => artifact.storage === 'workspace',
    });
    expect(onlyWorkspace.textContent).toContain('report.html');
    expect(onlyWorkspace.textContent).not.toContain('Saved version');

    const onlySnapshot = renderOutputs([card], {
      filterArtifact: (artifact) => artifact.storage === 'published',
    });
    expect(onlySnapshot.textContent).toContain('Quarterly Report');
    expect(onlySnapshot.textContent).toContain('Saved version');
  });
});
