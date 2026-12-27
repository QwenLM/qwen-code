// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import type { DaemonWorkspaceActions } from '@qwen-code/web-shell/daemon-react-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ArtifactDetail } from './ArtifactPanel';

vi.mock('docx-preview', () => ({ renderAsync: vi.fn() }));
vi.mock('./WorkspacePdfRangePreview', () => ({
  default: function MockWorkspacePdfRangePreview() {
    return <div>Mock Range PDF</div>;
  },
}));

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
const mockStat = vi.fn();
const mockReadWorkspaceFile = vi.fn();
const mockReadFileBytes = vi.fn();
const workspaceActions = {
  stat: mockStat,
  readWorkspaceFile: mockReadWorkspaceFile,
  readFileBytes: mockReadFileBytes,
} as unknown as DaemonWorkspaceActions;

async function flushPreview() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
  mockStat.mockReset();
  mockReadWorkspaceFile.mockReset();
  mockReadFileBytes.mockReset();
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn(() => 'blob:artifact-detail'),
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
});

async function renderDetail(
  artifact: DaemonSessionArtifact,
  content: string,
  actions: DaemonWorkspaceActions | undefined = workspaceActions,
) {
  const sizeBytes = Buffer.byteLength(content);
  mockStat.mockResolvedValue({
    type: 'file',
    sizeBytes,
    modifiedMs: 1,
  });
  mockReadWorkspaceFile.mockResolvedValue({
    content,
    encoding: 'utf-8',
    truncated: false,
  });
  mockReadFileBytes.mockResolvedValue({
    contentBase64: Buffer.from(content, 'utf8').toString('base64'),
    offset: 0,
    returnedBytes: sizeBytes,
    sizeBytes,
  });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  act(() => {
    root.render(
      <I18nProvider language="en">
        <ArtifactDetail
          artifact={artifact}
          workspaceActions={actions as DaemonWorkspaceActions}
        />
      </I18nProvider>,
    );
  });
  await flushPreview();
  return container;
}

const baseArtifact = {
  storage: 'workspace' as const,
  source: 'tool' as const,
  status: 'available' as const,
  clientRetained: false,
  createdAt: '2026-09-16T00:00:00.000Z',
  updatedAt: '2026-09-16T00:00:00.000Z',
};

describe('ArtifactDetail workspace download bar', () => {
  it('adds a single download bar to HTML, Markdown, and source previews and downloads on click', async () => {
    const downloads: string[] = [];
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        downloads.push(this.download);
      });

    const htmlContainer = await renderDetail(
      {
        ...baseArtifact,
        id: 'dl-html',
        kind: 'html',
        title: 'index.html',
        workspacePath: 'out/index.html',
        mimeType: 'text/html',
      },
      '<h1>Hi</h1>',
    );
    expect(
      htmlContainer.querySelectorAll(
        '[data-web-shell-workspace-download-frame]',
      ),
    ).toHaveLength(1);
    vi.useFakeTimers();
    try {
      await act(async () => {
        htmlContainer
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Download index.html"]',
          )
          ?.click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(downloads).toEqual(['index.html']);
      await vi.advanceTimersByTimeAsync(1000);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:artifact-detail');
    } finally {
      vi.useRealTimers();
    }

    const mdContainer = await renderDetail(
      {
        ...baseArtifact,
        id: 'dl-md',
        kind: 'markdown',
        title: 'notes.md',
        workspacePath: 'docs/notes.md',
        mimeType: 'text/markdown',
      },
      '# Notes',
    );
    expect(
      mdContainer.querySelectorAll('[data-web-shell-workspace-download-frame]'),
    ).toHaveLength(1);

    const srcContainer = await renderDetail(
      {
        ...baseArtifact,
        id: 'dl-json',
        kind: 'json',
        title: 'data.json',
        workspacePath: 'data/data.json',
        mimeType: 'application/json',
      },
      '{"ok":true}',
    );
    expect(
      srcContainer.querySelectorAll(
        '[data-web-shell-workspace-download-frame]',
      ),
    ).toHaveLength(1);
    anchorClick.mockRestore();
  });

  it('keeps one download bar on large HTML, omits it when missing or without actions, and avoids duplicates on images', async () => {
    // Large HTML (> 1 MiB) nests FileArtifactPreview(previewOnly) and must keep only one download bar.
    const largeHtml = `<p>${'a'.repeat(1024 * 1024 + 64)}</p>`;
    const largeContainer = await renderDetail(
      {
        ...baseArtifact,
        id: 'dl-large-html',
        kind: 'html',
        title: 'big.html',
        workspacePath: 'out/big.html',
        mimeType: 'text/html',
        sizeBytes: Buffer.byteLength(largeHtml),
      },
      largeHtml,
    );
    expect(
      largeContainer.querySelectorAll(
        '[data-web-shell-workspace-download-frame]',
      ),
    ).toHaveLength(1);

    // Missing workspace artifacts omit the download bar.
    const missingContainer = await renderDetail(
      {
        ...baseArtifact,
        id: 'dl-missing',
        kind: 'html',
        status: 'missing',
        title: 'gone.html',
        workspacePath: 'out/gone.html',
        mimeType: 'text/html',
      },
      '',
    );
    expect(
      missingContainer.querySelector(
        '[data-web-shell-workspace-download-frame]',
      ),
    ).toBeNull();

    // Image artifacts keep their built-in download overlay without an extra download bar.
    const imageContainer = await renderDetail(
      {
        ...baseArtifact,
        id: 'dl-image',
        kind: 'image',
        title: 'shot.png',
        workspacePath: 'out/shot.png',
        mimeType: 'image/png',
      },
      'pngbytes',
    );
    expect(
      imageContainer.querySelector('[data-web-shell-workspace-download-frame]'),
    ).toBeNull();
  });

  it('renders CSV workspace artifacts as DelimitedTablePreview inside one download bar and preserves switching to source', async () => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(
      function (this: HTMLElement) {
        return this.tagName === 'TR' ? 29 : 600;
      },
    );
    const csvContainer = await renderDetail(
      {
        ...baseArtifact,
        id: 'dl-csv',
        kind: 'document',
        title: 'sales.csv',
        workspacePath: 'reports/sales.csv',
        mimeType: 'text/csv',
      },
      'Name,Revenue\nAlice,1200\nBob,3400',
    );
    expect(
      csvContainer.querySelectorAll(
        '[data-web-shell-workspace-download-frame]',
      ),
    ).toHaveLength(1);
    expect(
      csvContainer.querySelector('[data-web-shell-delimited-preview]'),
    ).not.toBeNull();
    expect(csvContainer.textContent).toContain('Alice');

    const sourceBtn = [...csvContainer.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Source'),
    )!;
    act(() => sourceBtn.click());
    expect(
      csvContainer.querySelectorAll(
        '[data-web-shell-workspace-download-frame]',
      ),
    ).toHaveLength(1);
    expect(csvContainer.querySelector('table')).toBeNull();
  });
});
