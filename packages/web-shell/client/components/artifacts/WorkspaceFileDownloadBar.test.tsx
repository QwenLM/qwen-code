// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonWorkspaceActions } from '@qwen-code/web-shell/daemon-react-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { installBridge } from '../../test/download-bridge';
import { WorkspaceFileDownloadFrame } from './WorkspaceFileDownloadBar';

const { mockGetDocument } = vi.hoisted(() => ({
  mockGetDocument: vi.fn(),
}));

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  PDFDataRangeTransport: class MockRangeTransport {
    length: number;
    constructor(length: number) {
      this.length = length;
    }
    onDataRange(_begin: number, _chunk: Uint8Array) {}
    abort() {}
  },
  PDFWorker: class MockPdfWorker {
    static create() {
      return new MockPdfWorker();
    }
    destroy() {}
  },
  getDocument: mockGetDocument,
}));

vi.mock('./pdf-preview.worker?worker&inline', () => ({
  default: class MockWorker {
    addEventListener() {}
    removeEventListener() {}
    terminate() {}
  },
}));

const { default: WorkspacePdfRangePreview } = await import(
  './WorkspacePdfRangePreview'
);

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];
const createdBlobs: Blob[] = [];
const originalCreateObjectURL = Object.getOwnPropertyDescriptor(
  URL,
  'createObjectURL',
);
const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(
  URL,
  'revokeObjectURL',
);

beforeEach(() => {
  createdBlobs.length = 0;
  mockGetDocument.mockReset();
  mockGetDocument.mockImplementation(() => ({
    promise: new Promise(() => {}),
    destroy: vi.fn().mockResolvedValue(undefined),
  }));
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      return 'blob:workspace-download';
    }),
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: vi.fn(),
  });
});

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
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

function createActions(text = 'file-body') {
  const sizeBytes = Buffer.byteLength(text);
  const stat = vi.fn().mockResolvedValue({
    type: 'file',
    sizeBytes,
    modifiedMs: 1,
  });
  const readFileBytes = vi.fn().mockResolvedValue({
    contentBase64: Buffer.from(text, 'utf8').toString('base64'),
    offset: 0,
    returnedBytes: sizeBytes,
    sizeBytes,
  });
  return {
    stat,
    readFileBytes,
  } as unknown as Pick<DaemonWorkspaceActions, 'stat' | 'readFileBytes'> & {
    stat: ReturnType<typeof vi.fn>;
    readFileBytes: ReturnType<typeof vi.fn>;
  };
}

describe('WorkspaceFileDownloadFrame', () => {
  it('downloads the file, prevents concurrent clicks, and cancels on path switch', async () => {
    const downloads: string[] = [];
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        downloads.push(this.download);
      });

    let resolveRead!: (value: {
      contentBase64: string;
      offset: number;
      returnedBytes: number;
      sizeBytes: number;
    }) => void;
    const actions = createActions('abc');
    actions.readFileBytes.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceFileDownloadFrame
            workspacePath="reports/first.md"
            workspaceActions={actions}
            mimeType="text/markdown"
          >
            <div>preview</div>
          </WorkspaceFileDownloadFrame>
        </I18nProvider>,
      );
    });

    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Download first.md"]',
    );
    expect(button).not.toBeNull();

    await act(async () => {
      button!.click();
      button!.click();
      await Promise.resolve();
    });
    expect(button!.disabled).toBe(true);
    expect(actions.stat).toHaveBeenCalledTimes(1);
    expect(actions.readFileBytes).toHaveBeenCalledTimes(1);

    // Switching to another file invalidates the in-flight download so it does not save.
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceFileDownloadFrame
            workspacePath="reports/second.md"
            workspaceActions={actions}
            mimeType="text/markdown"
          >
            <div>preview 2</div>
          </WorkspaceFileDownloadFrame>
        </I18nProvider>,
      );
    });

    await act(async () => {
      resolveRead({
        contentBase64: Buffer.from('abc', 'utf8').toString('base64'),
        offset: 0,
        returnedBytes: 3,
        sizeBytes: 3,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(downloads).toEqual([]);

    const secondButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Download second.md"]',
    );
    expect(secondButton?.disabled).toBe(false);
    await act(async () => {
      secondButton!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(downloads).toEqual(['second.md']);
    const savedText = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(createdBlobs[0]!);
    });
    expect(savedText).toBe('abc');
    anchorClick.mockRestore();
  });

  it('shows download errors and clears them when switching files', async () => {
    const actions = createActions();
    actions.stat.mockRejectedValueOnce(new Error('disk offline'));

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceFileDownloadFrame
            workspacePath="notes.txt"
            workspaceActions={actions}
          >
            <div>body</div>
          </WorkspaceFileDownloadFrame>
        </I18nProvider>,
      );
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'disk offline',
    );

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceFileDownloadFrame
            workspacePath="other.txt"
            workspaceActions={actions}
          >
            <div>body 2</div>
          </WorkspaceFileDownloadFrame>
        </I18nProvider>,
      );
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('only confirms a workspace download after Android saves it', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const { frames, reply } = installBridge(false);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceFileDownloadFrame
            workspacePath="reports/summary.md"
            workspaceActions={createActions()}
          >
            <div>preview</div>
          </WorkspaceFileDownloadFrame>
        </I18nProvider>,
      );
    });
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Download summary.md"]',
    )!;

    await act(async () => button.click());
    expect(button.disabled).toBe(true);
    await act(async () => reply('cancelled'));
    expect(button.disabled).toBe(false);
    expect(button.dataset.downloaded).toBeUndefined();
    expect(container.querySelector('[role="alert"]')).toBeNull();

    await act(async () => button.click());
    expect(frames).toHaveLength(2);
    expect(button.dataset.downloaded).toBeUndefined();
    await act(async () => reply('saved'));
    expect(button.dataset.downloaded).toBe('true');
  });

  it('displays the workspace path in the header bar and shows a transient download confirmation', async () => {
    vi.useFakeTimers();
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
    const actions = createActions('hello');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WorkspaceFileDownloadFrame
              workspacePath="reports/q4/summary.md"
              workspaceActions={actions}
              mimeType="text/markdown"
            >
              <div>body</div>
            </WorkspaceFileDownloadFrame>
          </I18nProvider>,
        );
      });

      const pathLabel = container.querySelector<HTMLElement>(
        '[title="reports/q4/summary.md"]',
      );
      expect(pathLabel?.textContent).toBe('reports/q4/summary.md');

      const button = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Download summary.md"]',
      )!;
      expect(button.dataset.downloaded).toBeUndefined();

      await act(async () => {
        button.click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(button.dataset.downloaded).toBe('true');

      act(() => {
        vi.advanceTimersByTime(1500);
      });
      expect(button.dataset.downloaded).toBeUndefined();
    } finally {
      anchorClick.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('WorkspacePdfRangePreview download action', () => {
  it('offers a direct Download button next to Open full without loading the full preview first', async () => {
    const downloads: string[] = [];
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        downloads.push(this.download);
      });

    const actions = createActions('%PDF-1.7');
    const onOpenFull = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkspacePdfRangePreview
            workspacePath="docs/manual.pdf"
            workspaceActions={actions}
            initialStat={{ sizeBytes: 5 * 1024 * 1024, modifiedMs: 1 }}
            onOpenFull={onOpenFull}
          />
        </I18nProvider>,
      );
    });

    const downloadButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Download manual.pdf"]',
    );
    expect(downloadButton).not.toBeNull();

    await act(async () => {
      downloadButton!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onOpenFull).not.toHaveBeenCalled();
    expect(downloads).toEqual(['manual.pdf']);
    expect(createdBlobs[0]?.type).toBe('application/pdf');
    anchorClick.mockRestore();
  });

  it('omits pagination arrows for single-page PDFs and renders compact icon buttons with aria-labels for multi-page PDFs', async () => {
    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({} as unknown as CanvasRenderingContext2D);
    const mockPage = {
      getViewport: () => ({ width: 100, height: 100 }),
      render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
      cleanup: vi.fn(),
    };
    const makeDoc = (numPages: number) => ({
      numPages,
      getPage: vi.fn().mockResolvedValue(mockPage),
      destroy: vi.fn().mockResolvedValue(undefined),
    });

    const actions = createActions('%PDF-1.7');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    try {
      mockGetDocument.mockReturnValueOnce({
        promise: Promise.resolve(makeDoc(1)),
        destroy: vi.fn().mockResolvedValue(undefined),
      });
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <WorkspacePdfRangePreview
              workspacePath="docs/one-page.pdf"
              workspaceActions={actions}
              initialStat={{ sizeBytes: 5 * 1024 * 1024, modifiedMs: 1 }}
              onOpenFull={() => {}}
            />
          </I18nProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.textContent).toContain('1 / 1');
      expect(
        container.querySelector('button[aria-label="Previous page"]'),
      ).toBeNull();
      expect(
        container.querySelector('button[aria-label="Next page"]'),
      ).toBeNull();

      mockGetDocument.mockReturnValueOnce({
        promise: Promise.resolve(makeDoc(4)),
        destroy: vi.fn().mockResolvedValue(undefined),
      });
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <WorkspacePdfRangePreview
              workspacePath="docs/four-pages.pdf"
              workspaceActions={actions}
              initialStat={{ sizeBytes: 5 * 1024 * 1024, modifiedMs: 2 }}
              onOpenFull={() => {}}
            />
          </I18nProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.textContent).toContain('1 / 4');
      const prevBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Previous page"]',
      );
      const nextBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Next page"]',
      );
      expect(prevBtn).not.toBeNull();
      expect(nextBtn).not.toBeNull();
      // Icon-only pagination keeps toolbar compact on narrow viewports.
      expect(prevBtn?.textContent?.trim()).toBe('');
      expect(nextBtn?.textContent?.trim()).toBe('');
    } finally {
      getContextSpy.mockRestore();
    }
  });
});
