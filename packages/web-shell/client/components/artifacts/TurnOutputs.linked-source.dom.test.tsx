// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { createHash } from 'node:crypto';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellCustomizationProvider } from '../../customization';
import type {
  WebShellLinkedSourceArtifact,
  WebShellSessionArtifact,
} from './session-artifact-contract';
import { ArtifactSourceProvider } from './artifact-source-context';
import {
  buildLinkedSourcesByArtifactId,
  resolveArtifactTabLinkedSource,
  syncPaneArtifactTabs,
  updatePaneArtifactSnapshots,
} from './artifact-source-map';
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

function mountCard() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const card = { root: createRoot(container), container };
  mounted.push(card);
  return card;
}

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
    onDownloadArtifact?: (artifact: WebShellSessionArtifact) => Promise<void>;
    filterArtifact?: (artifact: WebShellSessionArtifact) => boolean;
    onEditArtifact?: (path: string) => void;
    onArtifactUnavailable?: (source: WebShellSessionArtifact) => void;
  },
  { root, container } = mountCard(),
): HTMLElement {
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
            onEditArtifact={options?.onEditArtifact}
            onArtifactUnavailable={options?.onArtifactUnavailable}
            onError={vi.fn()}
            onOpenRequest={options?.onOpenRequest ?? (() => {})}
            onDownloadArtifact={options?.onDownloadArtifact}
            onOpenScheduledTask={() => {}}
          />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );
  });
  return container;
}

function findCopyButton(root: HTMLElement) {
  return root.querySelector<HTMLButtonElement>(
    'button[aria-label^="Copy path: "]',
  );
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

describe('Continue editing', () => {
  it('allows retry after a transient failure and reports only the denied source', async () => {
    stat
      .mockRejectedValueOnce(new DaemonHttpError(500, undefined, 'Retry'))
      .mockRejectedValueOnce(new DaemonHttpError(403, undefined, 'Denied'));
    const onArtifactUnavailable = vi.fn();
    const card = renderOutputs(
      [makeLinkedCard('current', sourceHtmlArtifact)],
      {
        onEditArtifact: vi.fn(),
        onArtifactUnavailable,
      },
    );
    const download = Array.from(card.querySelectorAll('button')).find(
      (button) => button.textContent === 'Download',
    )!;
    await act(async () => download.click());
    expect(onArtifactUnavailable).not.toHaveBeenCalled();
    expect(card.textContent).toContain('Edit current source');
    await act(async () => download.click());
    expect(onArtifactUnavailable).toHaveBeenCalledExactlyOnceWith(
      sourceHtmlArtifact,
    );
  });

  it('references only the current source without opening or reading the snapshot', () => {
    const onEditArtifact = vi.fn();
    const onOpenRequest = vi.fn();
    const card = renderOutputs(
      [makeLinkedCard('changed', sourceHtmlArtifact)],
      { onEditArtifact, onOpenRequest },
    );
    const edit = Array.from(card.querySelectorAll('button')).find(
      (button) => button.textContent === 'Edit current source',
    );
    act(() => edit!.click());
    expect(onEditArtifact).toHaveBeenCalledWith('reports/report.html');
    expect(onOpenRequest).not.toHaveBeenCalled();
    expect(stat).not.toHaveBeenCalled();
    expect(readFileBytes).not.toHaveBeenCalled();
    expect(readSessionArtifactContent).not.toHaveBeenCalled();
  });

  it('offers Continue editing on a plain workspace card and references its path', () => {
    const onEditArtifact = vi.fn();
    const card = renderOutputs([sourceHtmlArtifact], { onEditArtifact });
    const edit = Array.from(card.querySelectorAll('button')).find(
      (button) => button.textContent === 'Continue editing',
    );
    expect(edit).toBeDefined();
    act(() => edit!.click());
    expect(onEditArtifact).toHaveBeenCalledWith('reports/report.html');
    expect(stat).not.toHaveBeenCalled();
    expect(readFileBytes).not.toHaveBeenCalled();
  });

  it('requires a readable same-session file and workspace authority', () => {
    const onEditArtifact = vi.fn();
    const current = makeLinkedCard('current', sourceHtmlArtifact);
    for (const item of [
      { ...current, linkedSource: undefined },
      makeLinkedCard('missing'),
      makeLinkedCard('current', { ...sourceHtmlArtifact, id: 'different' }),
      { ...sourceHtmlArtifact, sessionId: 'foreign' },
      { ...sourceHtmlArtifact, workspacePath: '../report.html' },
      { ...sourceHtmlArtifact, workspacePath: 'a\u202eb' },
      { ...sourceHtmlArtifact, canReadContent: false },
      { ...sourceHtmlArtifact, status: 'missing' },
      { ...sourceHtmlArtifact, contentStatus: 'oversized' },
      { ...sourceHtmlArtifact, storage: 'managed' },
    ] satisfies WebShellSessionArtifact[]) {
      expect(renderOutputs([item], { onEditArtifact }).textContent).not.toMatch(
        /Continue editing|Edit current source/,
      );
    }
    expect(
      renderOutputs([current], {
        onEditArtifact,
        filterArtifact: (item) => item.id === current.id,
      }).textContent,
    ).not.toContain('Edit current source');
    workspaceRuntimeMock.enabled = false;
    expect(
      renderOutputs([sourceHtmlArtifact], { onEditArtifact }).textContent,
    ).not.toContain('Continue editing');
  });
});

describe('TurnOutputs artifact summaries', () => {
  it('renders descriptions as text and copies only the registered path without reading bytes', async () => {
    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('denied'));
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const description = '<img src="https://example.org/art.png">';
    const card = renderOutputs([
      { ...sourceHtmlArtifact, description, status: 'changed' },
    ]);
    expect(card.textContent).toContain(description);
    expect(
      card.querySelector('img:not([data-artifact-icon]), iframe'),
    ).toBeNull();
    const copy = findCopyButton(card)!;
    expect(copy.getAttribute('aria-label')).toBe(
      'Copy path: reports/report.html',
    );
    const feedback = vi.fn();
    card.setAttribute('data-web-shell-root', '');
    card.addEventListener('qwen:toast-request', feedback);
    await act(async () => copy.click());
    expect(writeText).toHaveBeenCalledWith('reports/report.html');
    expect(feedback.mock.calls[0][0].detail.tone).toBe('success');
    await act(async () => copy.click());
    expect(feedback.mock.calls[1][0].detail.tone).toBe('error');
    expect(stat).not.toHaveBeenCalled();
    expect(readFileBytes).not.toHaveBeenCalled();
  });

  it.each([
    '',
    '  ',
    '/abs',
    'C:/abs',
    'a\\b',
    '../x',
    'a/./b',
    'a//b',
    'a\nb',
    'a\u200bb',
    'a\u202eb',
    'https://example.org',
  ])('rejects ambiguous paths: %j', (workspacePath) => {
    const card = renderOutputs([{ ...sourceHtmlArtifact, workspacePath }], {
      onEditArtifact: vi.fn(),
    });
    expect(findCopyButton(card)).toBeNull();
    expect(card.textContent).not.toContain('Continue editing');
  });

  it('never copies a snapshot hint, missing source or denied source', () => {
    const current = makeLinkedCard('current', sourceHtmlArtifact);
    expect(
      findCopyButton(renderOutputs([current]))?.getAttribute('title'),
    ).toContain('reports/report.html');
    for (const artifact of [
      { ...current, linkedSource: undefined },
      makeLinkedCard('missing', undefined),
      makeLinkedCard('current', { ...sourceHtmlArtifact, id: 'different' }),
      makeLinkedCard('current', {
        ...sourceHtmlArtifact,
        canReadContent: false,
      }),
      { ...sourceHtmlArtifact, contentStatus: 'oversized' },
      { ...sourceHtmlArtifact, storage: 'managed' },
      { ...sourceHtmlArtifact, status: 'missing' },
    ] as WebShellSessionArtifact[]) {
      expect(findCopyButton(renderOutputs([artifact]))).toBeNull();
    }
  });
});

describe('TurnOutputs linked HTML source + saved preview card', () => {
  it('shares changed state only for the same session and source version', async () => {
    mockWorkspaceHtmlDownload('<h1>Edited</h1>');
    const { root, container } = mountCard();
    const render = (revision: number) => {
      const card = makeLinkedCard('current', {
        ...sourceHtmlArtifact,
        revision,
      });
      act(() =>
        root.render(
          <I18nProvider language="en">
            <ArtifactSourceProvider>
              {['first', 'first', 'other'].map((session, index) => (
                <section key={index}>
                  <TurnOutputs
                    turnId={String(index)}
                    sourceSessionId={session}
                    workspaceCwd="/primary"
                    changes={[]}
                    artifacts={[card]}
                    scheduledTasks={[]}
                    onReviewChanges={vi.fn()}
                    onOpenScheduledTask={vi.fn()}
                  />
                </section>
              ))}
            </ArtifactSourceProvider>
          </I18nProvider>,
        ),
      );
    };
    render(1);
    const [first, same, other] = container.querySelectorAll('section');
    const download = Array.from(first!.querySelectorAll('button')).find(
      (button) => button.textContent === 'Download',
    );
    await act(async () => download!.click());
    expect(same!.textContent).toContain('Source modified since published');
    expect(other!.textContent).toContain('Current workspace file');
    render(1);
    expect(same!.textContent).toContain('Source modified since published');
    render(2);
    expect(same!.textContent).toContain('Current workspace file');
  });

  it('updates only the owning pane tab and clears a removed link', () => {
    const snapshot = makeLinkedCard('current', sourceHtmlArtifact);
    const tab = {
      kind: 'artifact' as const,
      id: 'pane:snapshot',
      title: snapshot.title,
      artifactId: snapshot.id,
      sourceSessionId: 'pane',
      linkedSource: snapshot.linkedSource,
    };
    const other = { ...tab, id: 'other:snapshot', sourceSessionId: 'other' };
    const original = updatePaneArtifactSnapshots(new Map(), 'pane', [snapshot]);
    expect(
      updatePaneArtifactSnapshots(original, 'pane', [
        makeLinkedCard('current', { ...sourceHtmlArtifact }),
      ]),
    ).toBe(original);
    const panes = updatePaneArtifactSnapshots(original, 'pane', [
      { ...snapshot, linkedSource: undefined },
    ]);
    const next = syncPaneArtifactTabs([tab, other], panes);
    expect(next[0]).toEqual({ ...tab, linkedSource: undefined });
    expect(next[1]).toBe(other);
    expect(syncPaneArtifactTabs(next, panes)).toBe(next);
    expect(updatePaneArtifactSnapshots(panes, 'pane', []).size).toBe(0);
  });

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
    expect(container.textContent).toContain('Current workspace file');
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

  it('never lets a linked source provider downloader bypass workspace hash verification', async () => {
    mockWorkspaceHtmlDownload('<!doctype html><h1>Edited</h1>');
    const providerDownload = vi.fn(async () => {});
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
    const container = renderOutputs(
      [makeLinkedCard('current', sourceHtmlArtifact)],
      { onDownloadArtifact: providerDownload },
    );
    const downloadBtn = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Download',
    );
    expect(downloadBtn?.disabled).toBe(false);
    await act(async () => {
      downloadBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(providerDownload).not.toHaveBeenCalled();
    expect(stat).toHaveBeenCalledWith('reports/report.html');
    expect(readFileBytes).toHaveBeenCalledWith(
      'reports/report.html',
      expect.objectContaining({ offset: 0 }),
    );
    expect(anchorClick).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Source modified since published');
    anchorClick.mockRestore();
  });

  it('keeps missing linked source downloads disabled even with a host provider downloader', () => {
    const providerDownload = vi.fn(async () => {});
    const container = renderOutputs(
      [
        makeLinkedCard('missing', {
          ...sourceHtmlArtifact,
          canReadContent: true,
        }),
      ],
      { onDownloadArtifact: providerDownload },
    );
    const download = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Download',
    );
    expect(download).toBeDefined();
    expect(download?.disabled).toBe(true);
    act(() => download?.click());
    expect(providerDownload).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Source file missing');
  });

  it('requires an explicit current-source download for a same-size edit after listing', async () => {
    mockWorkspaceHtmlDownload('<!doctype html><h1>Edited</h1>');
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
    const card = mountCard();
    const render = () =>
      renderOutputs(
        [makeLinkedCard('current', { ...sourceHtmlArtifact })],
        undefined,
        card,
      );
    const container = render();
    const button = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Download',
    )!;
    await act(async () => button.click());
    expect(click).not.toHaveBeenCalled();
    expect(button.textContent).toContain('Download current source');
    render();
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

  it('fails closed to unavailable when a linked source has an unsafe relative path', () => {
    const base = makeLinkedCard('current', sourceHtmlArtifact);
    const unsafe: WebShellSessionArtifact = {
      ...base,
      linkedSource: {
        ...base.linkedSource!,
        workspacePath: '../secret.html',
      },
    };
    const container = renderOutputs([unsafe]);
    const buttons = Array.from(container.querySelectorAll('button'));
    const download = buttons.find((b) => b.textContent?.trim() === 'Download');
    expect(download?.disabled).toBe(true);
    expect(container.textContent).toContain('Source file unavailable');
    expect(
      buttons.find((b) => b.textContent?.trim() === 'Preview')?.disabled,
    ).toBe(false);
    expect(stat).not.toHaveBeenCalled();
    expect(readFileBytes).not.toHaveBeenCalled();
  });

  it('preserves verified linked sources across multi-turn maps and clears unlinked live artifacts', () => {
    const linked = makeLinkedCard('current', sourceHtmlArtifact);
    const unlinked: WebShellSessionArtifact = {
      ...linked,
      id: 'snap-unlinked',
      linkedSource: undefined,
    };
    const listOnly: WebShellSessionArtifact = {
      ...unlinked,
      id: 'snap-list-only',
    };
    const map = buildLinkedSourcesByArtifactId(
      [linked, unlinked, listOnly],
      new Map([
        ['turn-1', [linked]],
        ['turn-2', [{ ...linked, linkedSource: undefined }, unlinked]],
      ]),
    );
    expect(map.get('snap-report')).toEqual(linked.linkedSource);
    expect(map.has('snap-unlinked')).toBe(true);
    expect(map.get('snap-unlinked')).toBeUndefined();
    expect(map.has('snap-list-only')).toBe(true);
    expect(map.get('snap-list-only')).toBeUndefined();
  });

  it('prefers live session-map linkedSource for active-session tabs and keeps the tab projection otherwise', () => {
    const tabSource = makeLinkedCard(
      'current',
      sourceHtmlArtifact,
    ).linkedSource!;
    const live: WebShellLinkedSourceArtifact = {
      ...tabSource,
      workspacePath: 'reports/live.html',
      state: 'changed',
    };
    const map = new Map<string, WebShellLinkedSourceArtifact | undefined>([
      ['snap-report', live],
      ['snap-cleared', undefined],
    ]);
    const tab = {
      artifactId: 'snap-report',
      sourceSessionId: 'session-1',
      linkedSource: tabSource,
    };
    expect(resolveArtifactTabLinkedSource(tab, 'session-1', map)).toBe(live);
    expect(
      resolveArtifactTabLinkedSource(
        { ...tab, artifactId: 'snap-cleared' },
        'session-1',
        map,
      ),
    ).toBeUndefined();
    expect(
      resolveArtifactTabLinkedSource(
        { ...tab, sourceSessionId: 'session-2' },
        'session-1',
        map,
      ),
    ).toBe(tabSource);
    expect(
      resolveArtifactTabLinkedSource(
        { ...tab, artifactId: 'snap-absent' },
        'session-1',
        map,
      ),
    ).toBe(tabSource);
  });
});
