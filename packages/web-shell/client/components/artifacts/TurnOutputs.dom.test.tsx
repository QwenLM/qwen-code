// @vitest-environment jsdom
import {
  WebShellCustomizationProvider,
  type ArtifactActionsRenderInfo,
} from '../../customization';
import { TOAST_REQUEST_EVENT } from '../ToastHost';
import { act, startTransition, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';

const {
  readFileBytes,
  stat,
  secondaryReadFileBytes,
  secondaryReadWorkspaceFile,
  secondaryStat,
  workspaceByCwd,
  readSessionArtifactContent,
} = vi.hoisted(() => ({
  readFileBytes: vi.fn(),
  stat: vi.fn(),
  secondaryReadFileBytes: vi.fn(),
  secondaryReadWorkspaceFile: vi.fn(),
  secondaryStat: vi.fn(),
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
        {
          id: 'secondary-id',
          cwd: '/secondary',
          primary: false,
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
const styles = (await import('./TurnOutputs.module.css')).default;

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const createdBlobs: Blob[] = [];

beforeEach(() => {
  createdBlobs.length = 0;
  stat.mockResolvedValue({ sizeBytes: 3, modifiedMs: 1 });
  readFileBytes.mockResolvedValue({
    contentBase64: btoa('abc'),
    offset: 0,
    returnedBytes: 3,
    sizeBytes: 3,
  });
  secondaryStat.mockResolvedValue({ sizeBytes: 9, modifiedMs: 2 });
  secondaryReadFileBytes.mockResolvedValue({
    contentBase64: btoa('secondary'),
    offset: 0,
    returnedBytes: 9,
    sizeBytes: 9,
  });
  workspaceByCwd.mockReturnValue({
    readWorkspaceFile: secondaryReadWorkspaceFile,
    readWorkspaceFileBytes: secondaryReadFileBytes,
    fileStat: secondaryStat,
  });
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      return 'blob:artifact';
    }),
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: vi.fn(),
  });
});

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  readFileBytes.mockReset();
  stat.mockReset();
  secondaryReadFileBytes.mockReset();
  secondaryReadWorkspaceFile.mockReset();
  secondaryStat.mockReset();
  workspaceByCwd.mockReset();
  readSessionArtifactContent.mockReset();
});

describe('TurnOutputs artifact downloads', () => {
  it('shows Download for available and changed workspace artifact kinds', () => {
    const kinds = [
      'file',
      'link',
      'html',
      'image',
      'video',
      'audio',
      'pdf',
      'notebook',
      'document',
      'other',
    ];
    const artifacts = kinds.flatMap((kind, index) =>
      ['available', 'changed'].map(
        (status) =>
          ({
            id: `artifact-${index}-${status}`,
            kind,
            storage: 'workspace',
            status,
            title: `${kind} ${status} artifact`,
            workspacePath: `output/${kind}`,
          }) as DaemonSessionArtifact,
      ),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-1"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={artifacts}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    expect(
      Array.from(container.querySelectorAll('button')).filter(
        (button) => button.textContent?.trim() === 'Download',
      ),
    ).toHaveLength(3);

    const showMore = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('more artifacts'),
    );
    expect(showMore).toBeTruthy();
    act(() => {
      showMore?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(
      Array.from(container.querySelectorAll('button')).filter(
        (button) => button.textContent?.trim() === 'Download',
      ),
    ).toHaveLength(artifacts.length);

    act(() => root.unmount());
  });

  it('downloads current changed workspace bytes with the artifact basename', async () => {
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-1"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'artifact-1',
                kind: 'pdf',
                storage: 'workspace',
                status: 'changed',
                title: 'Report',
                sizeBytes: 3,
                metadata: { 'qwen.workspace.sizeBytes': 2 },
                workspacePath: 'reports/report.pdf',
                mimeType: 'application/pdf',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    await act(async () => {
      const download = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Download',
      );
      download?.click();
      await Promise.resolve();
    });

    expect(readFileBytes).toHaveBeenCalledWith('reports/report.pdf', {
      offset: 0,
      maxBytes: 256 * 1024,
    });
    expect(click).toHaveBeenCalledOnce();
    expect(click.mock.instances[0]?.download).toBe('report.pdf');
    expect(createdBlobs[0]?.type).toBe('application/pdf');
    const savedContent = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(reader.error);
      reader.readAsText(createdBlobs[0]!);
    });
    expect(savedContent).toBe('abc');

    act(() => root.unmount());
  });

  it('routes a secondary workspace download through its qualified client', async () => {
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <StrictMode>
          <I18nProvider language="en">
            <TurnOutputs
              turnId="turn-secondary"
              workspaceCwd="/secondary"
              changes={[]}
              artifacts={[
                {
                  id: 'secondary-artifact',
                  kind: 'file',
                  storage: 'workspace',
                  status: 'available',
                  title: 'Secondary report',
                  workspacePath: 'report.txt',
                } as DaemonSessionArtifact,
              ]}
              scheduledTasks={[]}
              onReviewChanges={() => {}}
              onOpenArtifact={() => {}}
              onOpenScheduledTask={() => {}}
            />
          </I18nProvider>
        </StrictMode>,
      );
    });

    await act(async () => {
      const download = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Download',
      );
      download?.click();
      await Promise.resolve();
    });

    expect(workspaceByCwd).toHaveBeenCalledWith('/secondary');
    expect(secondaryReadFileBytes).toHaveBeenCalledWith('report.txt', {
      offset: 0,
      maxBytes: 256 * 1024,
    });
    expect(readFileBytes).not.toHaveBeenCalled();
    expect(click).toHaveBeenCalledOnce();

    act(() => root.unmount());
  });

  it('hides Download when the artifact workspace cannot be resolved', () => {
    workspaceByCwd.mockReturnValue(undefined);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-unknown"
            workspaceCwd="/unknown"
            changes={[]}
            artifacts={[
              {
                id: 'unknown-artifact',
                kind: 'file',
                storage: 'workspace',
                status: 'available',
                title: 'Unknown report',
                workspacePath: 'report.txt',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    expect(
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Download',
      ),
    ).toBeUndefined();
    expect(readFileBytes).not.toHaveBeenCalled();
    expect(secondaryReadFileBytes).not.toHaveBeenCalled();

    act(() => root.unmount());
  });

  it('stamps secondary ownership onto every panel open request', () => {
    const onOpenRequest = vi.fn();
    const artifact = {
      id: 'secondary-artifact',
      kind: 'file',
      storage: 'workspace',
      status: 'available',
      title: 'Secondary artifact',
      workspacePath: 'report.txt',
    } as DaemonSessionArtifact;
    const scheduledTask = {
      id: 'secondary-task',
      toolCallId: 'task-call',
      title: 'Secondary schedule',
      cron: '0 9 * * *',
      prompt: 'secondary only',
      recurring: true,
      durable: true,
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-secondary"
            workspaceCwd="/secondary"
            changes={[
              {
                path: 'changed.ts',
                status: 'modified',
                toolCallId: 'change-call',
                isArtifact: false,
                diffs: [],
              },
            ]}
            artifacts={[artifact]}
            scheduledTasks={[scheduledTask]}
            onOpenRequest={onOpenRequest}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[title="changed.ts"]')
        ?.click();
      container
        .querySelector<HTMLElement>('[title="report.txt"]')
        ?.querySelector('button')
        ?.click();
      container
        .querySelector<HTMLButtonElement>('button[title="Secondary schedule"]')
        ?.click();
    });

    expect(onOpenRequest).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        kind: 'review',
        workspaceCwd: '/secondary',
        workspaceId: 'secondary-id',
      }),
    );
    expect(onOpenRequest).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        kind: 'artifact',
        artifact,
        workspaceCwd: '/secondary',
        workspaceId: 'secondary-id',
      }),
    );
    expect(onOpenRequest).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        kind: 'scheduled_task',
        task: expect.objectContaining({
          id: 'secondary-task',
          workspaceId: 'secondary-id',
        }),
        workspaceCwd: '/secondary',
        workspaceId: 'secondary-id',
      }),
    );

    act(() => root.unmount());
  });

  it('disables repeated downloads and reports failures through the toast callback', async () => {
    let rejectStat: ((error: Error) => void) | undefined;
    stat.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectStat = reject;
      }),
    );
    const onError = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-1"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'artifact-1',
                kind: 'file',
                storage: 'workspace',
                status: 'available',
                title: 'Report',
                workspacePath: 'report.txt',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
            onError={onError}
          />
        </I18nProvider>,
      );
    });

    const download = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Download',
    );
    act(() => download?.click());
    expect(download?.disabled).toBe(true);
    expect(download?.textContent).toContain('Downloading');

    act(() => download?.click());
    expect(stat).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectStat?.(new Error('read denied'));
      await Promise.resolve();
    });
    expect(download?.disabled).toBe(false);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Download failed: read denied' }),
      'Download failed: read denied',
    );

    act(() => root.unmount());
  });

  it('does not show Download for managed, unavailable, or pathless artifacts', () => {
    const artifacts = [
      {
        id: 'workspace-1',
        kind: 'file',
        storage: 'workspace',
        status: 'available',
        title: 'workspace artifact',
        workspacePath: 'output/file.txt',
      },
      {
        id: 'managed-1',
        kind: 'file',
        storage: 'managed',
        status: 'available',
        title: 'managed artifact',
        workspacePath: 'output/managed.txt',
      },
      {
        id: 'pending-1',
        kind: 'file',
        storage: 'workspace',
        status: 'pending',
        title: 'pending artifact',
        workspacePath: 'output/pending.txt',
      },
      {
        id: 'missing-1',
        kind: 'file',
        storage: 'workspace',
        status: 'missing',
        title: 'missing artifact',
        workspacePath: 'output/missing.txt',
      },
      {
        id: 'pathless-1',
        kind: 'file',
        storage: 'workspace',
        status: 'available',
        title: 'pathless artifact',
      },
    ] as DaemonSessionArtifact[];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-1"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={artifacts}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const showMore = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('more artifacts'),
    );
    expect(showMore).toBeTruthy();
    act(() => {
      showMore?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(
      Array.from(container.querySelectorAll('button')).filter(
        (button) => button.textContent?.trim() === 'Download',
      ),
    ).toHaveLength(1);

    act(() => root.unmount());
  });

  it('cancels the read and skips the save when the card unmounts mid-download', async () => {
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
    let resolveRead: ((value: unknown) => void) | undefined;
    readFileBytes.mockReturnValue(
      new Promise((resolve) => {
        resolveRead = resolve;
      }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-1"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'artifact-1',
                kind: 'file',
                storage: 'workspace',
                status: 'available',
                title: 'Report',
                workspacePath: 'report.txt',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const download = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Download',
    );
    act(() => download?.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readFileBytes).toHaveBeenCalledTimes(1);

    act(() => root.unmount());

    await act(async () => {
      resolveRead?.({
        contentBase64: btoa('abc'),
        offset: 0,
        returnedBytes: 3,
        sizeBytes: 3,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(click).not.toHaveBeenCalled();
  });

  it('disables Open for a missing workspace artifact without showing its path', () => {
    const onOpenArtifact = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-missing"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'missing-artifact',
                kind: 'file',
                storage: 'workspace',
                status: 'missing',
                title: 'Missing report',
                workspacePath: 'w/agent/report.csv',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={onOpenArtifact}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const open = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Open',
    );
    expect(open?.disabled).toBe(true);
    expect(open?.querySelector('svg')).not.toBeNull();
    expect(container.textContent).not.toContain('w/agent/report.csv');
    expect(open?.title).toBe('');
    expect(open?.parentElement?.title).toBe(
      'File not found in the workspace · w/agent/report.csv',
    );

    act(() => open?.click());
    expect(onOpenArtifact).not.toHaveBeenCalled();

    act(() => root.unmount());
  });

  it('labels a rendered HTML artifact Preview and opens the preview tab', () => {
    const onOpenRequest = vi.fn();
    const onOpenArtifact = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-html"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'html-artifact',
                kind: 'html',
                storage: 'workspace',
                status: 'available',
                title: 'ask-details.html',
                workspacePath: '.qwen/tmp/ask-details.html',
                mimeType: 'text/html',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onOpenRequest={onOpenRequest}
            onReviewChanges={() => {}}
            onOpenArtifact={onOpenArtifact}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    const preview = buttons.find(
      (button) => button.textContent?.trim() === 'Preview',
    );
    expect(preview).toBeDefined();
    expect(preview?.disabled).toBe(false);
    // The rendered action carries the eye icon, not the external-link icon.
    expect(preview?.querySelector('svg.lucide-eye')).not.toBeNull();
    expect(
      preview?.querySelector('svg.lucide-square-arrow-out-up-right'),
    ).toBeNull();
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Open'),
    ).toBeUndefined();

    act(() => preview?.click());
    expect(onOpenRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'artifact',
        artifactId: 'html-artifact',
      }),
    );

    act(() => root.unmount());
  });

  it('keeps Open for a non-rendered artifact', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-csv"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'csv-artifact',
                kind: 'file',
                storage: 'workspace',
                status: 'available',
                title: 'report.csv',
                workspacePath: 'reports/report.csv',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Open'),
    ).toBeDefined();
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Preview'),
    ).toBeUndefined();

    act(() => root.unmount());
  });

  it.each(['notes.md', 'notes.markdown'])(
    'labels a rendered Markdown artifact Preview (%s)',
    (workspacePath) => {
      // Markdown reaches `rendered` only through isRenderedFilePath, so pin the
      // label itself: dropping .md/.markdown from that predicate must red this.
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      act(() => {
        root.render(
          <I18nProvider language="en">
            <TurnOutputs
              turnId="turn-markdown"
              workspaceCwd="/primary"
              changes={[]}
              artifacts={[
                {
                  id: 'markdown-artifact',
                  kind: 'file',
                  storage: 'workspace',
                  status: 'available',
                  title: workspacePath,
                  workspacePath,
                } as DaemonSessionArtifact,
              ]}
              scheduledTasks={[]}
              onReviewChanges={() => {}}
              onOpenArtifact={() => {}}
              onOpenScheduledTask={() => {}}
            />
          </I18nProvider>,
        );
      });

      const buttons = Array.from(container.querySelectorAll('button'));
      const preview = buttons.find(
        (button) => button.textContent?.trim() === 'Preview',
      );
      expect(preview).toBeDefined();
      expect(preview?.querySelector('svg.lucide-eye')).not.toBeNull();
      expect(
        buttons.find((button) => button.textContent?.trim() === 'Open'),
      ).toBeUndefined();

      act(() => root.unmount());
    },
  );

  it('disables Preview for a missing HTML artifact', () => {
    const onOpenRequest = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-html-missing"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'html-missing',
                kind: 'html',
                storage: 'workspace',
                status: 'missing',
                title: 'ask-details.html',
                workspacePath: '.qwen/tmp/ask-details.html',
                mimeType: 'text/html',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onOpenRequest={onOpenRequest}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const preview = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Preview',
    );
    expect(preview?.disabled).toBe(true);
    act(() => preview?.click());
    expect(onOpenRequest).not.toHaveBeenCalled();

    act(() => root.unmount());
  });

  it('labels a rendered HTML artifact Preview in zh-CN', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="zh-CN">
          <TurnOutputs
            turnId="turn-html-zh"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'html-artifact-zh',
                kind: 'html',
                storage: 'workspace',
                status: 'available',
                title: 'ask-details.html',
                workspacePath: '.qwen/tmp/ask-details.html',
                mimeType: 'text/html',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    const preview = buttons.find(
      (button) => button.textContent?.trim() === '预览',
    );
    expect(preview).toBeDefined();
    expect(preview?.querySelector('svg.lucide-eye')).not.toBeNull();

    act(() => root.unmount());
  });

  it('labels an image artifact identified by mime alone Preview', () => {
    // The panel renders an image/* mime even when the path has no extension;
    // the card must agree rather than fall back to Open.
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-image-mime"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'image-mime-artifact',
                kind: 'image',
                storage: 'workspace',
                status: 'available',
                title: 'diagram',
                workspacePath: 'out/diagram',
                mimeType: 'image/png',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Preview'),
    ).toBeDefined();
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Open'),
    ).toBeUndefined();

    act(() => root.unmount());
  });

  it('labels an HTML artifact with a charset mime parameter Preview', () => {
    // text/html; charset=utf-8 normalises to text/html, which the panel
    // renders; the card must not keep Open on the raw parameterised string.
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-html-charset"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'html-charset-artifact',
                kind: 'file',
                storage: 'workspace',
                status: 'available',
                title: 'page-param',
                workspacePath: 'out/page-param',
                mimeType: 'text/html; charset=utf-8',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Preview'),
    ).toBeDefined();
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Open'),
    ).toBeUndefined();

    act(() => root.unmount());
  });

  it('keeps Open for an external-URL image that only shows metadata', () => {
    // record_artifact accepts an image with a url and no workspace path, which
    // lands as storage:'external_url'. The panel shows metadata and an Open
    // link for it (no rendered preview), so the card must not promise Preview.
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-external-image"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'external-image-artifact',
                kind: 'image',
                storage: 'external_url',
                status: 'available',
                title: 'External diagram',
                url: 'https://example.com/diagram.png',
                mimeType: 'image/png',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Open'),
    ).toBeDefined();
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Preview'),
    ).toBeUndefined();

    act(() => root.unmount());
  });

  it('keeps Open for a managed artifact that only shows metadata', () => {
    // record_artifact accepts {kind:'image', managedId, mimeType} which lands as
    // storage:'managed'. The default panel shows only metadata and the managed
    // ID (no content), so the card must not promise Preview without a host.
    const onOpenRequest = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-managed-image"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'managed-image-artifact',
                kind: 'image',
                storage: 'managed',
                status: 'available',
                title: 'Diagram',
                managedId: 'ext-123',
                mimeType: 'image/png',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onOpenRequest={onOpenRequest}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    const open = buttons.find(
      (button) => button.textContent?.trim() === 'Open',
    );
    expect(open).toBeDefined();
    expect(open?.disabled).toBe(false);
    expect(open?.querySelector('svg.lucide-eye')).toBeNull();
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Preview'),
    ).toBeUndefined();

    // The open path is unchanged: still a plain artifact panel request.
    act(() => open?.click());
    expect(onOpenRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'artifact',
        artifactId: 'managed-image-artifact',
        managedId: 'ext-123',
      }),
    );

    act(() => root.unmount());
  });

  it('labels a managed artifact Preview when the host claims the preview', () => {
    // An embedding host that claims right-panel opens may render the managed
    // artifact itself, so Preview is truthful in that case.
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <WebShellCustomizationProvider
          value={{ hostOwnsArtifactPreview: true }}
        >
          <I18nProvider language="en">
            <TurnOutputs
              turnId="turn-managed-host"
              workspaceCwd="/primary"
              changes={[]}
              artifacts={[
                {
                  id: 'managed-image-artifact',
                  kind: 'image',
                  storage: 'managed',
                  status: 'available',
                  title: 'Diagram',
                  managedId: 'ext-123',
                  mimeType: 'image/png',
                } as DaemonSessionArtifact,
              ]}
              scheduledTasks={[]}
              onReviewChanges={() => {}}
              onOpenArtifact={() => {}}
              onOpenScheduledTask={() => {}}
            />
          </I18nProvider>
        </WebShellCustomizationProvider>,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    const preview = buttons.find(
      (button) => button.textContent?.trim() === 'Preview',
    );
    expect(preview).toBeDefined();
    expect(preview?.querySelector('svg.lucide-eye')).not.toBeNull();
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Open'),
    ).toBeUndefined();

    act(() => root.unmount());
  });

  it.each([
    ['file:///tmp/diagram.html', false, 'Open'],
    ['file:///tmp/diagram.html', true, 'Preview'],
    ['https://example.com/diagram.html', false, 'Open'],
    ['https://example.com/diagram.html', true, 'Preview'],
  ])(
    'labels a published artifact (url=%s, snapshot=%s) %s',
    (url, snapshot, label) => {
      // Only a saved web-preview snapshot promises Preview; a live preview
      // tab also needs the webPreview panel and an accepted URL, which the
      // card cannot verify, so any other publication keeps Open regardless
      // of its URL scheme.
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      act(() => {
        root.render(
          <I18nProvider language="en">
            <TurnOutputs
              turnId="turn-published"
              workspaceCwd="/primary"
              changes={[]}
              artifacts={[
                {
                  id: 'published-artifact',
                  kind: 'html',
                  storage: 'published',
                  status: 'available',
                  title: 'diagram.html',
                  url,
                  ...(snapshot
                    ? { metadata: { artifactType: 'web_preview_snapshot' } }
                    : {}),
                } as DaemonSessionArtifact,
              ]}
              scheduledTasks={[]}
              onReviewChanges={() => {}}
              onOpenArtifact={() => {}}
              onOpenScheduledTask={() => {}}
            />
          </I18nProvider>,
        );
      });

      const buttons = Array.from(container.querySelectorAll('button'));
      expect(
        buttons.find((button) => button.textContent?.trim() === label),
      ).toBeDefined();
      expect(
        buttons.find(
          (button) =>
            button.textContent?.trim() ===
            (label === 'Preview' ? 'Open' : 'Preview'),
        ),
      ).toBeUndefined();

      act(() => root.unmount());
    },
  );

  it('marks only changed workspace artifacts as modified since recorded', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-changed"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={(['available', 'changed'] as const).map(
              (status) =>
                ({
                  id: `${status}-artifact`,
                  kind: 'file',
                  storage: 'workspace',
                  status,
                  title: `${status}.csv`,
                  workspacePath: `reports/${status}.csv`,
                }) as DaemonSessionArtifact,
            )}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    expect(
      Array.from(
        container.querySelectorAll(`.${styles.artifactMeta}`),
        (meta) => meta.textContent?.includes('Modified since recorded'),
      ),
    ).toEqual([false, true]);

    act(() => root.unmount());
  });

  it('opens a recorded link through the external opener instead of the panel', () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke } };
    const onOpenRequest = vi.fn();
    const onOpenArtifact = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-link"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'recorded-link',
                kind: 'link',
                storage: 'external_url',
                status: 'available',
                title: 'Recorded link',
                url: 'https://platform.example.com/detail?id=7',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onOpenRequest={onOpenRequest}
            onReviewChanges={() => {}}
            onOpenArtifact={onOpenArtifact}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    // The card keeps a single control: the address it opens.
    expect(container.querySelectorAll('button, a')).toHaveLength(1);
    const link = container.querySelector('a');
    expect(link?.textContent?.trim()).toBe('Open');
    expect(link?.getAttribute('href')).toBe(
      'https://platform.example.com/detail?id=7',
    );
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');

    act(() => {
      link?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }),
      );
    });
    expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
      url: 'https://platform.example.com/detail?id=7',
    });
    expect(onOpenRequest).not.toHaveBeenCalled();
    expect(onOpenArtifact).not.toHaveBeenCalled();

    act(() => root.unmount());
    delete (window as { __TAURI__?: unknown }).__TAURI__;
  });

  it('shows a workspace file by its filename and keeps a link title', () => {
    const onOpenRequest = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const workspaceArtifact = {
      id: 'pptx',
      kind: 'document',
      storage: 'workspace',
      status: 'available',
      title: 'artifact_test 节点创建报告 PPT',
      workspacePath: 'w/agent/artifact_test_节点创建报告.pptx',
    } as DaemonSessionArtifact;

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-1"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              workspaceArtifact,
              {
                id: 'link-1',
                kind: 'link',
                storage: 'external_url',
                status: 'available',
                title: 'Table details',
                url: 'https://example.com/orders',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onOpenRequest={onOpenRequest}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('artifact_test_节点创建报告.pptx');
    expect(container.textContent).not.toContain(
      'artifact_test 节点创建报告 PPT',
    );
    expect(container.textContent).toContain('Table details');
    expect(
      container.querySelector('[title="artifact_test_节点创建报告.pptx"]'),
    ).not.toBeNull();
    const download = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Download',
    );
    expect(download?.getAttribute('title')).toBe(
      'Download artifact_test_节点创建报告.pptx',
    );

    const open = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Open',
    );
    act(() => open?.click());
    expect(onOpenRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'artifact',
        title: 'artifact_test_节点创建报告.pptx',
        artifact: workspaceArtifact,
      }),
    );

    act(() => root.unmount());
  });

  it('ellipsizes artifact names without clamping scheduled-task titles', () => {
    const taskTitle =
      'Daily dependency audit and summary post for the platform team';
    const artifact = {
      id: 'artifact-1',
      kind: 'file',
      storage: 'workspace',
      status: 'available',
      title: 'Quarterly report',
      workspacePath: 'reports/summary.html',
    } as DaemonSessionArtifact;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-titles"
            changes={[]}
            artifacts={[artifact]}
            scheduledTasks={[
              {
                id: 'task-1',
                toolCallId: 'task-call',
                title: taskTitle,
                cron: '0 9 * * *',
                prompt: 'audit',
                recurring: true,
                durable: true,
              },
            ]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const nodes = [...container.querySelectorAll('div')];
    const artifactTitle = nodes.find(
      (node) => node.textContent === 'summary.html',
    );
    const scheduledTitle = nodes.find((node) => node.textContent === taskTitle);
    expect(artifactTitle?.className.split(/\s+/)).toEqual(
      expect.arrayContaining([styles.title, styles.artifactTitle]),
    );
    expect(scheduledTitle?.className.split(/\s+/)).toContain(styles.title);
    expect(scheduledTitle?.className.split(/\s+/)).not.toContain(
      styles.artifactTitle,
    );

    act(() => root.unmount());
  });
});

describe('host artifact visibility', () => {
  it('filters before counting and updates without mutating the source artifacts', () => {
    const artifacts = Array.from({ length: 6 }, (_, i) => ({
      id: `a${i}`,
      title: `Report ${i}`,
      kind: 'file',
      storage: 'workspace',
      status: 'available',
      workspacePath: `/primary/report-${i}.txt`,
    })) as DaemonSessionArtifact[];
    const originalArtifacts = structuredClone(artifacts);
    artifacts.forEach(Object.freeze);
    Object.freeze(artifacts);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const filterArtifact = vi.fn(
      (artifact: DaemonSessionArtifact) => Number(artifact.id.slice(1)) >= 2,
    );
    const render = (filter = filterArtifact) =>
      act(() =>
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider value={{ filterArtifact: filter }}>
              <TurnOutputs
                turnId="turn-1"
                sourceSessionId="session-1"
                changes={[]}
                artifacts={artifacts}
                scheduledTasks={[]}
                onReviewChanges={() => {}}
                onOpenArtifact={() => {}}
                onOpenScheduledTask={() => {}}
              />
            </WebShellCustomizationProvider>
          </I18nProvider>,
        ),
      );
    render();
    expect(container.textContent).not.toContain('report-0.txt');
    expect(container.textContent).toContain('report-2.txt');
    expect(container.textContent).not.toContain('report-5.txt');
    expect(filterArtifact).toHaveBeenCalledWith(artifacts[0], {
      turnId: 'turn-1',
      sourceSessionId: 'session-1',
    });
    const more = Array.from(container.querySelectorAll('button')).find(
      (button) => /1.*more|more.*1/i.test(button.textContent ?? ''),
    );
    expect(more).toBeDefined();
    act(() => more?.click());
    expect(container.textContent).toContain('report-5.txt');
    render(vi.fn(() => false));
    expect(container.textContent).toBe('');
    render();
    expect(container.textContent).toContain('report-2.txt');
    expect(artifacts).toEqual(originalArtifacts);
    act(() => root.unmount());
  });

  it('renders artifacts safely when no WorkspaceRuntimeContext provider is mounted', () => {
    workspaceRuntimeMock.enabled = false;
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <I18nProvider language="en">
            <TurnOutputs
              turnId="turn-managed"
              workspaceCwd="/managed"
              changes={[]}
              artifacts={[
                {
                  id: 'managed-art',
                  title: 'managed-report.md',
                  kind: 'document',
                  storage: 'workspace',
                  workspacePath: 'docs/managed-report.md',
                  status: 'available',
                  source: 'tool',
                  retention: 'restorable',
                  clientRetained: false,
                  createdAt: '2026-11-28T00:00:00.000Z',
                  updatedAt: '2026-11-28T00:00:00.000Z',
                },
              ]}
              scheduledTasks={[]}
              onReviewChanges={() => {}}
              onOpenArtifact={() => {}}
              onOpenScheduledTask={() => {}}
            />
          </I18nProvider>,
        ),
      );
      expect(container.textContent).toContain('managed-report.md');
    } finally {
      workspaceRuntimeMock.enabled = true;
      act(() => root.unmount());
    }
  });
});

describe('custom artifact card actions', () => {
  const workspaceTextArtifact: DaemonSessionArtifact = {
    id: 'art-text',
    title: 'notes.txt',
    kind: 'file',
    storage: 'workspace',
    status: 'available',
    workspacePath: '/primary/notes.txt',
  } as DaemonSessionArtifact;

  const workspaceHtmlArtifact: DaemonSessionArtifact = {
    id: 'art-html',
    title: 'report.html',
    kind: 'html',
    storage: 'workspace',
    status: 'available',
    workspacePath: '/primary/report.html',
  } as DaemonSessionArtifact;

  const linkArtifact: DaemonSessionArtifact = {
    id: 'art-link',
    title: 'External Docs',
    kind: 'link',
    storage: 'external_url',
    status: 'available',
    url: 'https://example.com/docs',
  } as DaemonSessionArtifact;

  const missingArtifact: DaemonSessionArtifact = {
    id: 'art-missing',
    title: 'missing.txt',
    kind: 'file',
    storage: 'workspace',
    status: 'missing',
    workspacePath: '/primary/missing.txt',
  } as DaemonSessionArtifact;

  it('opens the visible workspace while a workspace update is suspended', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const onOpenRequest = vi.fn();
    const pending = new Promise<never>(() => {});
    const didSuspend = vi.fn();
    const noop = () => {};
    function SuspendedUpdate(): never {
      didSuspend();
      throw pending;
    }
    const view = (workspaceCwd: string, suspend = false) => (
      <I18nProvider language="en">
        <Suspense fallback="Loading workspace">
          <TurnOutputs
            turnId="turn"
            workspaceCwd={workspaceCwd}
            changes={[]}
            artifacts={[workspaceHtmlArtifact]}
            scheduledTasks={[]}
            onOpenRequest={onOpenRequest}
            onReviewChanges={noop}
            onOpenScheduledTask={noop}
          />
          {suspend && <SuspendedUpdate />}
        </Suspense>
      </I18nProvider>
    );

    try {
      act(() => root.render(view('/visible')));
      await act(async () => {
        startTransition(() => root.render(view('/pending', true)));
      });
      expect(didSuspend).toHaveBeenCalled();
      expect(container.textContent).not.toContain('Loading workspace');
      act(() => container.querySelector('button')!.click());
      expect(onOpenRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          artifactId: workspaceHtmlArtifact.id,
          workspaceCwd: '/visible',
        }),
      );
    } finally {
      act(() => root.unmount());
    }
  });

  it('keeps default actions when renderActions is omitted or returns undefined', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const renderActions = vi.fn(() => undefined);

    const renderWith = (useCustom: boolean) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider
              value={useCustom ? { artifact: { renderActions } } : {}}
            >
              <TurnOutputs
                turnId="turn-1"
                workspaceCwd="/primary"
                changes={[]}
                artifacts={[workspaceTextArtifact]}
                scheduledTasks={[]}
                onReviewChanges={() => {}}
                onOpenArtifact={() => {}}
                onOpenScheduledTask={() => {}}
              />
            </WebShellCustomizationProvider>
          </I18nProvider>,
        );
      });
    };

    try {
      renderWith(false);
      const baselineButtons = Array.from(
        container.querySelectorAll(`.${styles.actions} button`),
      ).map((btn) => btn.textContent?.trim());
      expect(baselineButtons).toEqual(['Download', 'Open']);

      renderWith(true);
      expect(renderActions).toHaveBeenCalledTimes(1);
      const fallbackButtons = Array.from(
        container.querySelectorAll(`.${styles.actions} button`),
      ).map((btn) => btn.textContent?.trim());
      expect(fallbackButtons).toEqual(['Download', 'Open']);
    } finally {
      act(() => root.unmount());
    }
  });

  it('hides the actions container cleanly when renderActions returns null or false', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const renderReturn = (result: null | false) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider
              value={{ artifact: { renderActions: () => result } }}
            >
              <TurnOutputs
                turnId="turn-hide"
                workspaceCwd="/primary"
                changes={[]}
                artifacts={[workspaceTextArtifact]}
                scheduledTasks={[]}
                onReviewChanges={() => {}}
                onOpenArtifact={() => {}}
                onOpenScheduledTask={() => {}}
              />
            </WebShellCustomizationProvider>
          </I18nProvider>,
        );
      });
    };

    try {
      renderReturn(null);
      expect(container.querySelector(`.${styles.actions}`)).toBeNull();
      expect(
        container
          .querySelector(`.${styles.artifactSummary}`)
          ?.className.split(/\s+/),
      ).toContain(styles.artifactSummaryNoActions);

      renderReturn(false);
      expect(container.querySelector(`.${styles.actions}`)).toBeNull();
      expect(
        container
          .querySelector(`.${styles.artifactSummary}`)
          ?.className.split(/\s+/),
      ).toContain(styles.artifactSummaryNoActions);
    } finally {
      act(() => root.unmount());
    }
  });

  it('supports appending custom buttons around defaultActions and composing independent built-in nodes', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let capturedLinkInfo: ArtifactActionsRenderInfo | undefined;

    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider
              value={{
                artifact: {
                  renderActions: (info) => {
                    if (info.artifact.id === 'art-text') {
                      return (
                        <>
                          <button type="button" data-testid="share-btn">
                            Share
                          </button>
                          {info.defaultActions}
                        </>
                      );
                    }
                    if (info.artifact.id === 'art-html') {
                      return (
                        <>
                          {info.defaultDownloadAction}
                          <button type="button" data-testid="middle-btn">
                            Publish
                          </button>
                          <button
                            type="button"
                            data-testid="custom-open-btn"
                            onClick={info.open}
                          >
                            Host Open
                          </button>
                        </>
                      );
                    }
                    if (info.artifact.id === 'art-link') {
                      capturedLinkInfo = info;
                      return (
                        <>
                          <button type="button" data-testid="link-extra-btn">
                            Copy Link
                          </button>
                          {info.defaultOpenAction}
                        </>
                      );
                    }
                    return undefined;
                  },
                },
              }}
            >
              <TurnOutputs
                turnId="turn-compose"
                workspaceCwd="/primary"
                changes={[]}
                artifacts={[
                  workspaceTextArtifact,
                  workspaceHtmlArtifact,
                  linkArtifact,
                ]}
                scheduledTasks={[]}
                onReviewChanges={() => {}}
                onOpenArtifact={() => {}}
                onOpenScheduledTask={() => {}}
              />
            </WebShellCustomizationProvider>
          </I18nProvider>,
        );
      });

      const cards = Array.from(container.querySelectorAll(`.${styles.card}`));
      expect(cards).toHaveLength(3);

      const textActions = Array.from(
        cards[0]!.querySelectorAll(`.${styles.actions} button`),
      ).map((el) => el.textContent?.trim());
      expect(textActions).toEqual(['Share', 'Download', 'Open']);

      const htmlActions = Array.from(
        cards[1]!.querySelectorAll(`.${styles.actions} button`),
      ).map((el) => el.textContent?.trim());
      expect(htmlActions).toEqual(['Download', 'Publish', 'Host Open']);

      expect(capturedLinkInfo?.defaultDownloadAction).toBeNull();
      const linkActions = Array.from(
        cards[2]!.querySelectorAll(
          `.${styles.actions} button, .${styles.actions} a`,
        ),
      ).map((el) => el.textContent?.trim());
      expect(linkActions).toEqual(['Copy Link', 'Open']);
    } finally {
      act(() => root.unmount());
    }
  });

  it('passes accurate metadata and wires open() across workspace, host preview, browser link, and desktop link', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onOpenRequest = vi.fn();
    const captured = new Map<string, ArtifactActionsRenderInfo>();

    const managedArtifact: DaemonSessionArtifact = {
      id: 'art-managed',
      managedId: 'm-1',
      title: 'chart.html',
      kind: 'html',
      storage: 'managed',
      status: 'available',
    } as DaemonSessionArtifact;

    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider
              value={{
                hostOwnsArtifactPreview: true,
                artifact: {
                  renderActions: (info) => {
                    captured.set(info.artifact.id, info);
                    return (
                      <button
                        type="button"
                        data-open-id={info.artifact.id}
                        disabled={!info.canOpen}
                        onClick={info.open}
                      >
                        {info.isPreview ? 'Custom Preview' : 'Custom Open'}
                      </button>
                    );
                  },
                },
              }}
            >
              <TurnOutputs
                turnId="turn-meta"
                sourceSessionId="sess-9"
                workspaceCwd="/primary"
                changes={[
                  {
                    path: '/primary/report.html',
                    status: 'created',
                    toolCallId: 'tc-1',
                    isArtifact: true,
                    diffs: [
                      {
                        oldText: '',
                        newText: '<h1>Preview</h1>',
                        fullContent: true,
                      },
                    ],
                  },
                ]}
                artifacts={[
                  workspaceHtmlArtifact,
                  managedArtifact,
                  missingArtifact,
                ]}
                scheduledTasks={[]}
                onOpenRequest={onOpenRequest}
                onReviewChanges={() => {}}
                onOpenArtifact={() => {}}
                onOpenScheduledTask={() => {}}
              />
            </WebShellCustomizationProvider>
          </I18nProvider>,
        );
      });

      const htmlInfo = captured.get('art-html')!;
      expect(htmlInfo).toMatchObject({
        turnId: 'turn-meta',
        sourceSessionId: 'sess-9',
        workspaceCwd: '/primary',
        canOpen: true,
        openBlockedReason: undefined,
        isPreview: true,
        externalUrl: undefined,
        canDownload: true,
        isDownloading: false,
      });

      const managedInfo = captured.get('art-managed')!;
      expect(managedInfo).toMatchObject({
        canOpen: true,
        isPreview: true,
        canDownload: false,
      });
      expect(managedInfo.download).toBeUndefined();

      const missingInfo = captured.get('art-missing')!;
      expect(missingInfo.canOpen).toBe(false);
      expect(missingInfo.open).toBeUndefined();
      expect(missingInfo.openBlockedReason).toBeTruthy();
      expect(missingInfo.canDownload).toBe(false);

      act(() => {
        container
          .querySelector<HTMLButtonElement>('button[data-open-id="art-html"]')
          ?.click();
      });
      expect(onOpenRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'artifact',
          artifactId: 'art-html',
          previewContent: '<h1>Preview</h1>',
          workspaceCwd: '/primary',
          workspaceId: 'primary-id',
        }),
      );

      // Browser external link via info.open()
      const windowOpenSpy = vi
        .spyOn(window, 'open')
        .mockImplementation(() => null);
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={container}>
              <WebShellCustomizationProvider
                value={{
                  artifact: {
                    renderActions: (info) => {
                      captured.set(info.artifact.id, info);
                      return (
                        <button
                          type="button"
                          data-open-id={info.artifact.id}
                          onClick={info.open}
                        >
                          Go
                        </button>
                      );
                    },
                  },
                }}
              >
                <TurnOutputs
                  turnId="turn-link-open"
                  workspaceCwd="/primary"
                  changes={[]}
                  artifacts={[linkArtifact]}
                  scheduledTasks={[]}
                  onOpenRequest={onOpenRequest}
                  onReviewChanges={() => {}}
                  onOpenArtifact={() => {}}
                  onOpenScheduledTask={() => {}}
                />
              </WebShellCustomizationProvider>
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        );
      });
      expect(captured.get('art-link')?.externalUrl).toBe(
        'https://example.com/docs',
      );
      expect(captured.get('art-link')?.canOpen).toBe(true);
      act(() => {
        container
          .querySelector<HTMLButtonElement>('button[data-open-id="art-link"]')
          ?.click();
      });
      expect(windowOpenSpy).toHaveBeenCalledWith(
        'https://example.com/docs',
        '_blank',
        'noopener,noreferrer',
      );
      windowOpenSpy.mockClear();

      // Desktop shell external link via info.open() + failure toast
      const invoke = vi.fn().mockRejectedValueOnce(new Error('opener failed'));
      (window as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke } };
      const toasts: Array<{ tone: string; message: string }> = [];
      const onToast = (event: Event) => {
        toasts.push(
          (event as CustomEvent<{ tone: string; message: string }>).detail,
        );
      };
      const otherShell = document.createElement('div');
      otherShell.dataset.webShellRoot = '';
      otherShell.tabIndex = 0;
      document.body.appendChild(otherShell);
      const otherToast = vi.fn();
      otherShell.addEventListener(TOAST_REQUEST_EVENT, otherToast);
      container.addEventListener(TOAST_REQUEST_EVENT, onToast);
      try {
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('button[data-open-id="art-link"]')
            ?.click();
          otherShell.focus();
          expect(document.activeElement).toBe(otherShell);
          await Promise.resolve();
        });
        expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
          url: 'https://example.com/docs',
        });
        expect(windowOpenSpy).not.toHaveBeenCalled();
        expect(toasts).toEqual([
          expect.objectContaining({
            tone: 'error',
            message: expect.stringContaining('opener failed'),
          }),
        ]);
        expect(otherToast).not.toHaveBeenCalled();
      } finally {
        container.removeEventListener(TOAST_REQUEST_EVENT, onToast);
        otherShell.remove();
        delete (window as { __TAURI__?: unknown }).__TAURI__;
      }
    } finally {
      act(() => root.unmount());
    }
  });

  it('wires info.download() with isDownloading state, duplicate-click guard, and onError', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onError = vi.fn();

    let resolveRead!: (value: {
      contentBase64: string;
      offset: number;
      returnedBytes: number;
      sizeBytes: number;
    }) => void;
    readFileBytes.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );

    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider
              value={{
                artifact: {
                  renderActions: (info) => (
                    <button
                      type="button"
                      data-testid="custom-dl"
                      onClick={() => void info.download?.()}
                    >
                      {info.isDownloading ? 'Saving...' : 'Save'}
                    </button>
                  ),
                },
              }}
            >
              <TurnOutputs
                turnId="turn-dl"
                workspaceCwd="/primary"
                changes={[]}
                artifacts={[workspaceTextArtifact]}
                scheduledTasks={[]}
                onReviewChanges={() => {}}
                onOpenArtifact={() => {}}
                onOpenScheduledTask={() => {}}
                onError={onError}
              />
            </WebShellCustomizationProvider>
          </I18nProvider>,
        );
      });

      const button = container.querySelector<HTMLButtonElement>(
        '[data-testid="custom-dl"]',
      )!;
      expect(button.textContent).toBe('Save');

      // Rapid duplicate clicks must only trigger one download.
      await act(async () => {
        button.click();
        button.click();
        await Promise.resolve();
      });
      expect(button.textContent).toBe('Saving...');
      expect(stat).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveRead({
          contentBase64: btoa('abc'),
          offset: 0,
          returnedBytes: 3,
          sizeBytes: 3,
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(button.textContent).toBe('Save');
      expect(onError).not.toHaveBeenCalled();

      // Next click tests error propagation via onError.
      stat.mockRejectedValueOnce(new Error('disk offline'));
      await act(async () => {
        button.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(button.textContent).toBe('Save');
      expect(onError).toHaveBeenCalledWith(
        expect.any(Error),
        expect.stringContaining('disk offline'),
      );
    } finally {
      anchorClick.mockRestore();
      act(() => root.unmount());
    }
  });

  it('skips filtered-out artifacts and isolates sibling ArtifactCard renders for performance', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const renderActions = vi.fn((info: ArtifactActionsRenderInfo) => (
      <button
        type="button"
        data-dl-id={info.artifact.id}
        onClick={() => void info.download?.()}
      >
        {info.isDownloading ? 'Downloading' : 'Download'}
      </button>
    ));
    const filterArtifact = (artifact: DaemonSessionArtifact) =>
      artifact.id !== 'art-html';
    const changes = Array.from({ length: 4 }, (_, i) => ({
      path: `/primary/file-${i}.ts`,
      status: 'modified' as const,
      toolCallId: `tc-${i}`,
      isArtifact: false,
      diffs: [],
    }));
    const artifacts: DaemonSessionArtifact[] = [
      workspaceTextArtifact,
      workspaceHtmlArtifact,
      {
        id: 'art-second',
        title: 'second.txt',
        kind: 'file',
        storage: 'workspace',
        status: 'available',
        workspacePath: '/primary/second.txt',
      } as DaemonSessionArtifact,
    ];
    const customization = {
      filterArtifact,
      artifact: { renderActions },
    };
    const noop = () => {};
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider value={customization}>
              <TurnOutputs
                turnId="turn-perf"
                workspaceCwd="/primary"
                changes={changes}
                artifacts={artifacts}
                scheduledTasks={[]}
                onReviewChanges={noop}
                onOpenArtifact={noop}
                onOpenScheduledTask={noop}
              />
            </WebShellCustomizationProvider>
          </I18nProvider>,
        );
      });

      // Filtered-out artifact never reaches renderActions.
      expect(
        renderActions.mock.calls.map(([info]) => info.artifact.id),
      ).toEqual(['art-text', 'art-second']);
      renderActions.mockClear();

      // Toggling showAllChanges in sibling file-changes card must not re-render ArtifactCard.
      const showMoreFilesBtn = Array.from(
        container.querySelectorAll('button'),
      ).find((btn) => /more/i.test(btn.textContent ?? ''));
      expect(showMoreFilesBtn).toBeDefined();
      act(() => showMoreFilesBtn?.click());
      expect(renderActions).not.toHaveBeenCalled();

      // Downloading art-text must only re-render art-text, not sibling art-second.
      let resolveRead!: (value: {
        contentBase64: string;
        offset: number;
        returnedBytes: number;
        sizeBytes: number;
      }) => void;
      readFileBytes.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRead = resolve;
          }),
      );
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('button[data-dl-id="art-text"]')
          ?.click();
        await Promise.resolve();
      });
      expect(
        renderActions.mock.calls.map(([info]) => info.artifact.id),
      ).toEqual(['art-text']);
      renderActions.mockClear();

      await act(async () => {
        resolveRead({
          contentBase64: btoa('abc'),
          offset: 0,
          returnedBytes: 3,
          sizeBytes: 3,
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        renderActions.mock.calls.map(([info]) => info.artifact.id),
      ).toEqual(['art-text']);
    } finally {
      anchorClick.mockRestore();
      act(() => root.unmount());
    }
  });

  it('downloads saved web preview snapshot cards and aborts cleanly on unmount', async () => {
    const rawHtml = '<!doctype html><h1>Saved Snapshot</h1>';
    readSessionArtifactContent.mockResolvedValueOnce(rawHtml);
    const downloads: string[] = [];
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        downloads.push(this.download);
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

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onError = vi.fn();
    try {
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
    } finally {
      anchorClick.mockRestore();
      act(() => root.unmount());
    }

    // Untrusted / unknown workspace hides snapshot Download even when sourceSessionId is set.
    const untrustedContainer = document.createElement('div');
    document.body.appendChild(untrustedContainer);
    const untrustedRoot = createRoot(untrustedContainer);
    try {
      act(() => {
        untrustedRoot.render(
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
      const buttons = Array.from(
        untrustedContainer.querySelectorAll('button'),
      ).filter((button) => button.textContent?.trim() === 'Download');
      expect(buttons).toHaveLength(0);
    } finally {
      act(() => untrustedRoot.unmount());
    }
  });
});
