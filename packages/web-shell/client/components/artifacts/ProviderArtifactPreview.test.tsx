// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { WebShellCustomizationProvider } from '../../customization';
import { ArtifactPanel } from './ArtifactPanel';
import {
  canOpenArtifactWithoutWorkspace,
  canReadArtifactViaProvider,
  inferProviderArtifactMimeType,
  resolveProviderArtifactPreviewKind,
} from './ProviderArtifactPreview';
import type {
  WebShellArtifactsProvider,
  WebShellSessionArtifact,
} from './session-artifact-contract';

const mockWorkspaceActions = vi.hoisted(() => ({
  readFileBytes: vi.fn(),
  readWorkspaceFile: vi.fn(),
  stat: vi.fn(),
  listDirectory: vi.fn(),
  listScheduledTasks: vi.fn(),
  updateScheduledTask: vi.fn(),
  deleteScheduledTask: vi.fn(),
}));

vi.mock(
  '@qwen-code/web-shell/daemon-react-sdk',
  async (importOriginal: () => Promise<Record<string, unknown>>) => ({
    ...(await importOriginal()),
    useActions: () => ({
      cancelTask: vi.fn(),
      getTasks: vi.fn(),
      getTaskRuntime: vi.fn(),
    }),
    useWorkspace: () => ({
      capabilities: {
        features: [] as string[],
        workspaceCwd: undefined,
        workspaces: [],
      },
      client: {
        workspaceByCwd: vi.fn(),
        readSessionArtifactContent: vi.fn(),
      },
    }),
    useConnection: () => ({
      sessionId: 'standalone-session',
      clientId: 'standalone-viewer',
    }),
    useWorkspaceActions: () => mockWorkspaceActions,
  }),
);

async function flush(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function managedArtifact(
  patch: Partial<WebShellSessionArtifact> = {},
): WebShellSessionArtifact {
  return {
    id: 'artifact-1',
    sessionId: 'session-1',
    kind: 'file',
    storage: 'managed',
    source: 'tool',
    status: 'available',
    title: 'report.md',
    workspacePath: 'reports/report.md',
    mimeType: 'text/markdown',
    retention: 'session',
    clientRetained: false,
    canReadContent: true,
    contentStatus: 'available',
    createdAt: '2026-08-13T06:13:59.048Z',
    updatedAt: '2026-08-13T06:13:59.048Z',
    ...patch,
  };
}

describe('ProviderArtifactPreview helpers', () => {
  it('checks provider readability and workspace bypass rules', () => {
    const provider: WebShellArtifactsProvider = {
      listArtifacts: vi.fn(async () => ({ artifacts: [] })),
      readArtifactContent: vi.fn(async () => new Blob(['ok'])),
    };
    const readableManaged = managedArtifact();
    const blockedManaged = managedArtifact({
      canReadContent: false,
      contentStatus: 'unavailable',
    });
    const workspaceOnly = managedArtifact({
      storage: 'workspace',
      canReadContent: undefined,
      contentStatus: undefined,
    });

    expect(canReadArtifactViaProvider(readableManaged, provider)).toBe(true);
    expect(canReadArtifactViaProvider(blockedManaged, provider)).toBe(false);
    expect(canReadArtifactViaProvider(workspaceOnly, provider)).toBe(false);
    expect(canReadArtifactViaProvider(readableManaged, undefined)).toBe(false);

    expect(canOpenArtifactWithoutWorkspace(readableManaged, provider)).toBe(
      true,
    );
    expect(canOpenArtifactWithoutWorkspace(blockedManaged, provider)).toBe(
      true,
    );
    expect(canOpenArtifactWithoutWorkspace(workspaceOnly, provider)).toBe(
      false,
    );
    expect(canOpenArtifactWithoutWorkspace(workspaceOnly, provider, true)).toBe(
      true,
    );
    expect(canOpenArtifactWithoutWorkspace(readableManaged, undefined)).toBe(
      false,
    );
  });

  it('infers MIME types and preview kinds from artifact metadata and blobs', () => {
    const csvMeta = managedArtifact({
      title: 'metrics',
      workspacePath: undefined,
      mimeType: 'application/octet-stream',
      metadata: { artifactType: 'csv' },
    });
    const mime = inferProviderArtifactMimeType(csvMeta, '');
    expect(mime).toBe('text/csv');
    expect(
      resolveProviderArtifactPreviewKind(csvMeta, 'metrics', mime, undefined),
    ).toBe('delimited');

    const htmlBlob = managedArtifact({
      title: 'preview',
      workspacePath: undefined,
      mimeType: undefined,
      metadata: {},
    });
    const htmlMime = inferProviderArtifactMimeType(htmlBlob, 'text/html');
    expect(htmlMime).toBe('text/html');
    expect(
      resolveProviderArtifactPreviewKind(
        htmlBlob,
        'preview',
        htmlMime,
        undefined,
      ),
    ).toBe('html');
  });
});

describe('ArtifactPanel standalone provider preview', () => {
  const mounted: Array<{ root: Root; container: HTMLElement }> = [];

  afterEach(() => {
    for (const item of mounted.splice(0)) {
      act(() => item.root.unmount());
      item.container.remove();
    }
    vi.clearAllMocks();
  });

  function renderStandalonePanel(
    artifact: WebShellSessionArtifact,
    artifactsProvider?: WebShellArtifactsProvider,
    previewContent?: string,
  ): HTMLElement {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{ artifactsProvider }}>
            <ArtifactPanel
              artifacts={[artifact]}
              tabs={[
                {
                  id: `artifact:${artifact.id}`,
                  kind: 'artifact',
                  title: artifact.title,
                  artifactId: artifact.id,
                  sourceSessionId: artifact.sessionId,
                  previewContent,
                },
              ]}
              activeTabId={`artifact:${artifact.id}`}
              reviewChanges={[]}
              selectedReviewPath={null}
              onSelectTab={() => {}}
              onCloseTab={() => {}}
              onOpenFilePreview={() => {}}
              onClose={() => {}}
            />
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
    });
    return container;
  }

  it('previews a standalone managed Markdown artifact via readArtifactContent without a workspace', async () => {
    const calls: Array<{ id: string; sessionId?: string }> = [];
    class ClassProvider implements WebShellArtifactsProvider {
      private readonly prefix = '# Weekly Summary';
      async listArtifacts() {
        return { artifacts: [] };
      }
      async readArtifactContent(
        artifact: WebShellSessionArtifact,
        options?: { sessionId?: string; signal?: AbortSignal },
      ) {
        calls.push({ id: artifact.id, sessionId: options?.sessionId });
        return new Blob([`${this.prefix}\n\nAll checks passed.`], {
          type: 'text/markdown',
        });
      }
    }

    const container = renderStandalonePanel(
      managedArtifact(),
      new ClassProvider(),
    );
    await flush();

    expect(calls).toEqual([{ id: 'artifact-1', sessionId: 'session-1' }]);
    expect(container.textContent).toContain('Weekly Summary');
    expect(container.textContent).toContain('All checks passed.');
    expect(container.textContent).not.toContain(
      'This workspace may have been removed',
    );
    expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
  });

  it('previews a standalone managed HTML artifact in a sandboxed iframe', async () => {
    const provider: WebShellArtifactsProvider = {
      listArtifacts: vi.fn(async () => ({ artifacts: [] })),
      readArtifactContent: vi.fn(
        async () =>
          new Blob(['<html><body><h1>Standalone Report</h1></body></html>'], {
            type: 'text/html',
          }),
      ),
    };

    const container = renderStandalonePanel(
      managedArtifact({
        id: 'artifact-html',
        kind: 'html',
        title: 'dashboard.html',
        workspacePath: 'reports/dashboard.html',
        mimeType: 'text/html',
      }),
      provider,
    );
    await flush();

    const iframe = container.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe?.getAttribute('srcdoc')).toContain('Standalone Report');
    expect(container.textContent).not.toContain(
      'This workspace may have been removed',
    );
  });

  it('previews a standalone managed CSV artifact as a table without a workspace', async () => {
    const provider: WebShellArtifactsProvider = {
      listArtifacts: vi.fn(async () => ({ artifacts: [] })),
      readArtifactContent: vi.fn(
        async () =>
          new Blob(['name,score\nalpha,98\nbeta,91\n'], { type: 'text/csv' }),
      ),
    };

    const container = renderStandalonePanel(
      managedArtifact({
        id: 'artifact-csv',
        title: 'scores.csv',
        workspacePath: 'exports/scores.csv',
        mimeType: 'text/csv',
      }),
      provider,
    );
    await flush();

    expect(container.textContent).toContain('CSV');
    expect(container.textContent).toContain('2 rows');
    expect(container.textContent).toContain('name');
    expect(container.textContent).toContain('score');
    expect(container.textContent).not.toContain(
      'This workspace may have been removed',
    );
  });

  it('shows an error alert and retries loading when readArtifactContent fails', async () => {
    const readArtifactContent = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary read failure'))
      .mockResolvedValueOnce(
        new Blob(['# Recovered\n\nLoaded on retry.'], {
          type: 'text/markdown',
        }),
      );
    const provider: WebShellArtifactsProvider = {
      listArtifacts: vi.fn(async () => ({ artifacts: [] })),
      readArtifactContent,
    };

    const container = renderStandalonePanel(managedArtifact(), provider);
    await flush();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'temporary read failure',
    );

    const retryButton = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Try again',
    );
    expect(retryButton).toBeDefined();
    act(() => {
      retryButton?.click();
    });
    await flush();

    expect(readArtifactContent).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Loaded on retry.');
  });

  it('uses inline previewContent without invoking readArtifactContent', async () => {
    const readArtifactContent = vi.fn(async () => new Blob(['unused']));
    const provider: WebShellArtifactsProvider = {
      listArtifacts: vi.fn(async () => ({ artifacts: [] })),
      readArtifactContent,
    };

    const container = renderStandalonePanel(
      managedArtifact(),
      provider,
      '# Inline Markdown\n\nAlready available.',
    );
    await flush();

    expect(readArtifactContent).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Inline Markdown');
    expect(container.textContent).toContain('Already available.');
  });

  it('renders metadata detail instead of workspace-not-found for blocked managed artifacts', async () => {
    const readArtifactContent = vi.fn(async () => new Blob(['should not run']));
    const provider: WebShellArtifactsProvider = {
      listArtifacts: vi.fn(async () => ({ artifacts: [] })),
      readArtifactContent,
    };

    const container = renderStandalonePanel(
      managedArtifact({
        canReadContent: false,
        contentStatus: 'unavailable',
      }),
      provider,
    );
    await flush();

    expect(readArtifactContent).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain(
      'This workspace may have been removed',
    );
    expect(container.textContent).toContain('Unavailable');
    expect(container.textContent).toContain('reports/report.md');
  });

  it('still fails closed for workspace-only artifacts without a workspace owner', async () => {
    const provider: WebShellArtifactsProvider = {
      listArtifacts: vi.fn(async () => ({ artifacts: [] })),
      readArtifactContent: vi.fn(async () => new Blob(['nope'])),
    };

    const container = renderStandalonePanel(
      managedArtifact({
        storage: 'workspace',
        canReadContent: undefined,
        contentStatus: undefined,
      }),
      provider,
    );
    await flush();

    expect(container.textContent).toContain(
      'This workspace may have been removed',
    );
  });
});
