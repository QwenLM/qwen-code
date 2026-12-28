// @vitest-environment jsdom
import { DaemonHttpError, previewSessionBundle } from '@qwen-code/sdk/daemon';
import type {
  DaemonClient,
  DaemonSessionBundleSummary,
  DaemonSessionImportItem,
} from '@qwen-code/sdk/daemon';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { installBridge } from '../../test/download-bridge';
import { PortableSessionDialog } from './PortableSessionDialog';
import {
  isPortableWorkspace,
  updateImports,
  resumeImports,
  type PortableAction,
} from './portable-session';

vi.mock('@qwen-code/sdk/daemon', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/sdk/daemon')>()),
  previewSessionBundle: vi.fn(async () => ({
    title: 'report',
    artifacts: [],
  })),
}));

const createObjectURL = vi.fn(() => 'blob:export');
const download = vi.fn();
Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });

beforeEach(() => {
  createObjectURL.mockClear();
  download.mockClear();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    download(this.download);
  });
});

const workspace = {
  id: 'w',
  workspaceGeneration: 'one',
  cwd: '/w',
  primary: false,
  trusted: true,
};
const baseUrl = 'https://example.org/daemon?token=private';
const features = [
  'workspace_session_import_v1',
  'workspace_session_bundle_export_v1',
];
const fileFeatures = [
  ...features,
  'workspace_session_bundle_export_files_v1',
  'workspace_session_import_files_v1',
];
const partial: DaemonSessionBundleSummary = {
  sourceSessionId: 'source',
  title: 'Report',
  artifactMode: 'partial',
  artifacts: [
    {
      artifactId: 'one',
      title: 'Report',
      relativePath: 'docs/report.md',
      status: 'included',
    },
    { artifactId: 'two', title: 'chart.png', status: 'missing' },
  ],
};
let root: Root;
let container: HTMLDivElement;

function button(name: string) {
  const result = Array.from(
    document.querySelectorAll<HTMLButtonElement>('button'),
  ).find((el) => el.textContent === name);
  if (!result) throw new Error(`Button missing: ${name}`);
  return result;
}

async function mount(
  action: PortableAction,
  api: object,
  workspaces = [workspace],
  enabled = features,
) {
  const onOpenSession = vi.fn();
  const onRefresh = vi.fn();
  const client = {
    workspaceById: vi.fn(() => ({
      importSessions: vi.fn(),
      ...api,
    })),
  } as unknown as DaemonClient;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <PortableSessionDialog
          action={action}
          workspaces={workspaces}
          client={client}
          baseUrl={baseUrl}
          features={enabled}
          onRefresh={onRefresh}
          onClose={vi.fn()}
          onOpenSession={onOpenSession}
        />
      </I18nProvider>,
    ),
  );
  return { client, onOpenSession, onRefresh };
}

async function chooseFiles(...files: File[]) {
  const picker = document.querySelector<HTMLInputElement>('input[type=file]')!;
  Object.defineProperty(picker, 'files', { value: files });
  await act(async () => {
    picker.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function checkbox(label: string) {
  const control = Array.from(document.querySelectorAll('label'))
    .find((el) => el.textContent === label)
    ?.querySelector<HTMLButtonElement>('[role=checkbox]');
  if (!control) throw new Error(`Checkbox missing: ${label}`);
  return control;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('portable sessions', () => {
  it('keeps unrelated interrupted imports in the same workspace', () => {
    updateImports(baseUrl, 'w', { operationId: 'first', regenerate: false });
    updateImports(baseUrl, 'w', { operationId: 'second', regenerate: true });
    updateImports(baseUrl, 'w', { finished: ['first'] });
    expect(resumeImports(baseUrl, [workspace])).toMatchObject({
      pending: [{ operationId: 'second', regenerate: true }],
    });
  });

  it('can recover in the same tab when browser storage rejects writes', async () => {
    const write = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementationOnce(() => {
        throw new DOMException('Storage blocked', 'SecurityError');
      });
    try {
      updateImports(baseUrl, 'w', { operationId: 'blocked', regenerate: true });
    } finally {
      write.mockRestore();
    }
    const getSessionImport = vi.fn().mockResolvedValue({
      operationId: 'blocked',
      status: 'succeeded',
      workspaceId: 'w',
      workspaceCwd: '/w',
      sessionId: 'saved',
    });
    await mount({ kind: 'import', workspace }, { getSessionImport });
    expect(getSessionImport).toHaveBeenCalledExactlyOnceWith(
      'blocked',
      expect.any(AbortSignal),
    );
    await act(async () => button('close').click());
    expect(resumeImports(baseUrl, [workspace])).toBeUndefined();
  });

  it('downloads only on request and lets the user retry an interrupted export', async () => {
    const exportSessionBundle = vi
      .fn()
      .mockRejectedValueOnce(new Error('connection lost'))
      .mockResolvedValue({
        filename: 'export.zip',
        body: new Response(new Uint8Array([1, 2, 3])).body,
        summary: { artifacts: [] },
      });
    await mount(
      { kind: 'export', sessionId: 's', workspace },
      { exportSessionBundle },
    );
    expect(exportSessionBundle).not.toHaveBeenCalled();
    await act(async () => button('Download ZIP').click());
    expect(exportSessionBundle).toHaveBeenCalledWith(
      's',
      expect.objectContaining({
        workspaceGeneration: 'one',
        includeArtifacts: false,
      }),
    );
    expect(document.querySelector('[role=alert]')?.textContent).toContain(
      'connection lost',
    );
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(document.querySelector('[role=checkbox]')).toBeNull();
    await act(async () => button('Download ZIP').click());
    expect(exportSessionBundle).toHaveBeenLastCalledWith(
      's',
      expect.objectContaining({ includeArtifacts: false }),
    );
    expect(createObjectURL).toHaveBeenCalledWith(
      expect.objectContaining({ size: 3 }),
    );
    expect(download).toHaveBeenCalledExactlyOnceWith('export.zip');
    expect(document.body.textContent).toContain('History exported');
  });
  it('confirms a portable ZIP only after Android saves it', async () => {
    const { bridge, frames, reply } = installBridge(false);
    const exportSessionBundle = vi.fn(async () => ({
      filename: 'export.zip',
      body: new Response(new Uint8Array([1, 2, 3])).body,
      summary: { artifacts: [] },
    }));
    await mount(
      { kind: 'export', sessionId: 's', workspace },
      { exportSessionBundle },
    );
    await act(async () => button('Download ZIP').click());
    expect(bridge.postMessage).toHaveBeenCalledWith(
      expect.stringContaining('"name":"export.zip"'),
    );
    expect(Array.from(frames[0].subarray(36))).toEqual([1, 2, 3]);
    expect(document.body.textContent).not.toContain('History exported');
    await act(async () => reply('cancelled'));
    expect(document.body.textContent).not.toContain('History exported');
    expect(document.querySelector('[role=alert]')).toBeNull();

    await act(async () => button('Download ZIP').click());
    expect(frames).toHaveLength(2);
    expect(document.body.textContent).not.toContain('History exported');
    await act(async () => reply('saved'));
    expect(document.body.textContent).toContain('History exported');
    expect(download).not.toHaveBeenCalled();
  });

  it('rejects a replacement workspace before obtaining any workspace client', async () => {
    expect(isPortableWorkspace({ ...workspace, trusted: false })).toBe(false);
    expect(isPortableWorkspace({ ...workspace, kind: 'live' })).toBe(false);
    expect(
      isPortableWorkspace({ ...workspace, ssh: { host: 'ssh', port: 22 } }),
    ).toBe(false);
    const { client } = await mount(
      { kind: 'export', workspace, sessionId: 's' },
      {},
      [{ ...workspace, workspaceGeneration: 'two' }],
    );
    expect(document.querySelector('[role=alert]')?.textContent).toContain(
      'workspace or service changed',
    );
    expect(client.workspaceById).not.toHaveBeenCalled();
  });

  it('exports files only on opt-in and displays omissions with their reason', async () => {
    const exportSessionBundle = vi.fn().mockResolvedValue({
      filename: 'report.zip',
      body: new Response('zip').body,
      summary: partial,
    });
    await mount(
      { kind: 'export', sessionId: 's', workspace },
      { exportSessionBundle },
      [workspace],
      fileFeatures,
    );
    const include = checkbox('Include session files');
    expect(include.getAttribute('aria-checked')).toBe('false');
    await act(async () => include.click());
    expect(exportSessionBundle).not.toHaveBeenCalled();
    await act(async () => button('Download ZIP').click());
    expect(exportSessionBundle).toHaveBeenCalledExactlyOnceWith(
      's',
      expect.objectContaining({ includeArtifacts: true }),
    );
    expect(document.body.textContent).toContain('Files in ZIP · 1 / 2');
    expect(document.body.textContent).toContain('docs/report.md');
    expect(document.body.textContent).toContain('chart.png · File missing');
  });

  it('identifies a partial export with no listed files as history only', async () => {
    const exportSessionBundle = vi.fn().mockResolvedValue({
      filename: 'report.zip',
      body: new Response('zip').body,
      summary: { ...partial, artifacts: [] },
    });
    await mount(
      { kind: 'export', sessionId: 's', workspace },
      { exportSessionBundle },
      [workspace],
      fileFeatures,
    );
    await act(async () => checkbox('Include session files').click());
    await act(async () => button('Download ZIP').click());
    expect(document.body.textContent).toContain(
      'File list incomplete. The ZIP contains only the conversation history.',
    );
  });

  it('distinguishes an incomplete list from snapshots with the same file name', async () => {
    await mount({ kind: 'import', workspace }, {}, [workspace], fileFeatures);
    vi.mocked(previewSessionBundle)
      .mockResolvedValueOnce({ ...partial, artifacts: [] })
      .mockResolvedValueOnce({
        ...partial,
        artifactMode: 'complete',
        artifacts: ['Sales', 'Growth'].map((title) => ({
          artifactId: title,
          title,
          status: 'included',
          relativePath: 'index.html',
        })),
      });
    await chooseFiles(
      new File([], 'incomplete.zip'),
      new File([], 'pages.zip'),
    );
    expect(document.body.textContent).toContain(
      'File list incomplete. The ZIP contains only the conversation history.',
    );
    expect(document.body.textContent).toContain('Sales · index.html');
    expect(document.body.textContent).toContain('Growth · index.html');
  });

  it('applies the file choice to eligible ZIPs and shows the actual destination', async () => {
    const importSessions = vi
      .fn()
      .mockResolvedValueOnce([
        {
          status: 'succeeded',
          sessionId: 'copy',
          workspaceId: 'w',
          workspaceCwd: '/w',
          artifacts: [
            {
              ...partial.artifacts[0],
              status: 'restored',
              relativePath: 'imports/copy/docs/report.md',
            },
            partial.artifacts[1],
          ],
        },
      ])
      .mockResolvedValue([{ status: 'succeeded' }]);
    await mount(
      { kind: 'import', workspace },
      { importSessions },
      [workspace],
      fileFeatures,
    );
    const include = checkbox('Import session files');
    expect(include.disabled).toBe(true);
    vi.mocked(previewSessionBundle).mockResolvedValueOnce(partial);
    await chooseFiles(
      new File(['a'], 'report.zip'),
      new File(['b'], 'empty.zip'),
      new File(['c'], 'old.jsonl'),
    );
    expect(include.getAttribute('aria-checked')).toBe('false');
    expect(document.body.textContent).toContain('No files in ZIP');
    await act(async () => include.click());
    expect(document.body.textContent).toContain(
      'Stop if a file already exists',
    );
    await act(async () => checkbox('Generate new session IDs').click());
    expect(document.body.textContent).toContain('imports/<new session ID>/');
    await act(async () => button('Import sessions').click());
    expect(
      importSessions.mock.calls.map(([, options]) => options.includeArtifacts),
    ).toEqual([true, false, false]);
    expect(document.body.textContent).toContain('Files restored · 1 / 2');
    expect(document.body.textContent).toContain('imports/copy/docs/report.md');
    expect(document.body.textContent).toContain('chart.png · File missing');
  });

  it('can skip files in a populated bundle even on a history-only daemon', async () => {
    const importSessions = vi.fn().mockResolvedValue([
      {
        status: 'succeeded',
        artifacts: [{ artifactId: 'one', title: 'Report', status: 'skipped' }],
      },
    ]);
    await mount({ kind: 'import', workspace }, { importSessions });
    vi.mocked(previewSessionBundle).mockResolvedValueOnce(partial);
    await chooseFiles(new File(['a'], 'report.zip'));
    expect(document.querySelectorAll('[role=checkbox]')).toHaveLength(1);
    expect(document.body.textContent).toContain('History only');
    await act(async () => button('Import sessions').click());
    expect(importSessions).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ includeArtifacts: false }),
    );
    expect(document.body.textContent).toContain('Report · File not imported');
  });

  it.each([true, false])(
    'checks file consent on recovery (receipt exists: %s)',
    async (hasReceipt) => {
      const importSessions = vi
        .fn()
        .mockResolvedValueOnce([{ status: 'pending' }])
        .mockResolvedValue([{ status: 'succeeded' }]);
      await mount(
        { kind: 'import', workspace },
        { importSessions },
        [workspace],
        fileFeatures,
      );
      const file = new File(['a'], 'report.zip');
      vi.mocked(previewSessionBundle).mockResolvedValueOnce(partial);
      await chooseFiles(file);
      await act(async () => checkbox('Import session files').click());
      await act(async () => button('Import sessions').click());
      const saved = resumeImports(baseUrl, [workspace])!;
      expect(saved).toMatchObject({ pending: [{ includeArtifacts: true }] });
      expect(sessionStorage.getItem(sessionStorage.key(0)!)).not.toContain(
        'report',
      );
      act(() => root.unmount());
      container.remove();
      const getSessionImport = hasReceipt
        ? vi.fn().mockResolvedValue({ status: 'failed' })
        : vi
            .fn()
            .mockRejectedValue(
              new DaemonHttpError(
                404,
                { code: 'operation_not_found' },
                'Unknown import operation.',
              ),
            );
      await mount(
        saved,
        { importSessions, getSessionImport },
        [workspace],
        fileFeatures,
      );
      expect(importSessions).toHaveBeenCalledTimes(1);
      vi.mocked(previewSessionBundle).mockResolvedValueOnce(partial);
      await chooseFiles(file);
      if (!hasReceipt) {
        const choice = checkbox('Import session files');
        expect(choice.getAttribute('aria-checked')).toBe('false');
        await act(async () => choice.click());
      }
      await act(async () => button('Retry').click());
      expect(importSessions.mock.calls[1]).toEqual(
        importSessions.mock.calls[0],
      );
    },
  );

  it('does not carry file consent to a replacement for a rejected archive', async () => {
    const importSessions = vi
      .fn()
      .mockResolvedValueOnce([
        { status: 'failed', error: { code: 'invalid_session_bundle' } },
      ])
      .mockResolvedValue([{ status: 'succeeded' }]);
    await mount(
      { kind: 'import', workspace },
      { importSessions },
      [workspace],
      fileFeatures,
    );
    vi.mocked(previewSessionBundle).mockResolvedValueOnce(partial);
    await chooseFiles(new File(['a'], 'rejected.zip'));
    await act(async () => checkbox('Import session files').click());
    await act(async () => button('Import sessions').click());
    const rejected = importSessions.mock.calls[0][0][0].operationId;

    const replacement = new File(['b'], 'replacement.zip');
    vi.mocked(previewSessionBundle).mockResolvedValueOnce(partial);
    await chooseFiles(replacement);
    expect(checkbox('Import session files').getAttribute('aria-checked')).toBe(
      'false',
    );
    expect(document.body.textContent).toContain('History only');
    await act(async () => button('Retry').click());
    expect(importSessions).toHaveBeenLastCalledWith(
      [{ file: replacement, operationId: expect.any(String) }],
      expect.objectContaining({ includeArtifacts: false }),
    );
    expect(importSessions.mock.calls[1][0][0].operationId).not.toBe(rejected);
  });

  it('does not carry file consent to a replacement for a ZIP that failed preview', async () => {
    const importSessions = vi.fn().mockResolvedValue([{ status: 'succeeded' }]);
    await mount(
      { kind: 'import', workspace },
      { importSessions },
      [workspace],
      fileFeatures,
    );
    vi.mocked(previewSessionBundle)
      .mockResolvedValueOnce(partial)
      .mockRejectedValueOnce(new Error('Invalid ZIP'));
    await chooseFiles(
      new File(['a'], 'report.zip'),
      new File(['b'], 'invalid.zip'),
    );
    await act(async () => checkbox('Import session files').click());
    await act(async () => button('Import sessions').click());
    expect(importSessions).toHaveBeenCalledTimes(1);

    const replacement = new File(['c'], 'replacement.zip');
    vi.mocked(previewSessionBundle).mockResolvedValueOnce(partial);
    await chooseFiles(replacement);
    expect(checkbox('Import session files').getAttribute('aria-checked')).toBe(
      'false',
    );
    await act(async () => button('Retry').click());
    expect(importSessions).toHaveBeenLastCalledWith(
      [{ file: replacement, operationId: expect.any(String) }],
      expect.objectContaining({ includeArtifacts: false }),
    );
  });

  it('imports mixed files independently, retaining the operation ID only for the failed retry', async () => {
    const importSessions = vi.fn(async ([item]: DaemonSessionImportItem[]) => [
      {
        operationId: item.operationId,
        workspaceId: 'w',
        workspaceCwd: '/w',
        sessionId: 'new-id',
        status: 'succeeded',
      },
    ]);
    importSessions.mockResolvedValueOnce([
      {
        operationId: 'x',
        workspaceId: 'w',
        workspaceCwd: '/w',
        sessionId: '',
        status: 'failed',
      },
    ]);
    const { onOpenSession } = await mount(
      { kind: 'import', workspace },
      { importSessions },
    );
    const picker =
      document.querySelector<HTMLInputElement>('input[type=file]')!;
    const files = [
      new File(['zip'], 'report.zip'),
      new File(['json'], 'ee27c038-9dab-497c-9fee-79d23033b9a6.jsonl'),
    ];
    Object.defineProperty(picker, 'files', { value: files });
    await act(async () => {
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const option = document.querySelector<HTMLButtonElement>(
      'button[role=checkbox]',
    )!;
    expect(option.getAttribute('aria-checked')).toBe('false');
    await act(async () => option.click());
    await act(async () => button('Import sessions').click());
    expect(importSessions).toHaveBeenNthCalledWith(
      1,
      [expect.objectContaining({ file: files[0] })],
      expect.objectContaining({
        includeArtifacts: false,
        idPolicy: 'regenerate',
        workspaceGeneration: 'one',
      }),
    );
    expect(importSessions).toHaveBeenNthCalledWith(
      2,
      [expect.objectContaining({ file: files[1] })],
      expect.objectContaining({ includeArtifacts: false }),
    );
    await act(async () => button('Retry').click());
    expect(importSessions).toHaveBeenCalledTimes(3);
    expect(importSessions.mock.calls[2]?.[0]).toEqual(
      importSessions.mock.calls[0]?.[0],
    );
    await act(async () => button('Open session').click());
    expect(onOpenSession).toHaveBeenCalledWith('new-id', '/w');
    expect(resumeImports(baseUrl, [workspace])).toBeUndefined();
  });

  it('retries just the selected failure with its original key, file and ID policy', async () => {
    const importSessions = vi.fn(async ([item]: DaemonSessionImportItem[]) => [
      {
        operationId: item.operationId,
        status: 'failed',
        error: { code: 'session_id_conflict', message: 'ID conflict' },
      },
    ]);
    await mount({ kind: 'import', workspace }, { importSessions });
    const picker =
      document.querySelector<HTMLInputElement>('input[type=file]')!;
    const files = [new File(['a'], 'a.zip'), new File(['b'], 'b.zip')];
    Object.defineProperty(picker, 'files', { value: files });
    await act(async () => {
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('button[role=checkbox]')!
        .click(),
    );
    await act(async () => button('Import sessions').click());
    expect(importSessions).toHaveBeenCalledTimes(2);
    const second = document.querySelectorAll('li')[1]!;
    const retry = Array.from(second.querySelectorAll('button')).find(
      (b) => b.textContent === 'Retry',
    );
    expect(retry).toBeDefined();
    await act(async () => retry!.click());
    expect(importSessions).toHaveBeenCalledTimes(3);
    expect(importSessions.mock.calls[2]).toEqual(importSessions.mock.calls[1]);
    expect(importSessions).toHaveBeenNthCalledWith(
      3,
      [expect.objectContaining({ file: files[1] })],
      expect.objectContaining({ idPolicy: 'regenerate' }),
    );
  });

  it('queries an interrupted import after refresh without uploading the file again', async () => {
    updateImports(baseUrl, 'w', { operationId: 'prior', regenerate: false });
    expect(sessionStorage.key(0)).not.toContain('private');
    expect(resumeImports('https://other.test', [workspace])).toBeUndefined();
    const getSessionImport = vi.fn().mockResolvedValue({
      operationId: 'prior',
      status: 'succeeded',
      sessionId: 'saved',
      workspaceId: 'w',
      workspaceCwd: '/w',
    });
    const { onOpenSession } = await mount(
      resumeImports(baseUrl, [workspace])!,
      { getSessionImport },
    );
    expect(getSessionImport).toHaveBeenCalledWith(
      'prior',
      expect.any(AbortSignal),
    );
    await act(async () => button('Open session').click());
    expect(onOpenSession).toHaveBeenCalledWith('saved', '/w');
  });

  it('checks an unconfirmed upload by operation ID before offering a retry', async () => {
    const importSessions = vi.fn(
      async ([{ operationId }]: DaemonSessionImportItem[]) => [
        {
          operationId,
          status: 'pending',
          error: {
            code: 'session_import_unconfirmed',
            message: 'Connection lost',
          },
        },
      ],
    );
    const getSessionImport = vi.fn(async (operationId: string) => ({
      operationId,
      status: 'succeeded',
      sessionId: 'restored',
      workspaceId: 'w',
      workspaceCwd: '/w',
    }));
    const { onRefresh } = await mount(
      { kind: 'import', workspace },
      { importSessions, getSessionImport },
    );
    const picker =
      document.querySelector<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(picker, 'files', {
      value: [new File(['zip'], 'report.zip')],
    });
    await act(async () => {
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => button('Import sessions').click());
    expect(document.body.textContent).not.toContain('Retry');
    expect(document.body.textContent).not.toContain('Open session');
    const { operationId } = importSessions.mock.calls[0][0][0];
    expect(resumeImports(baseUrl, [workspace])).toMatchObject({
      pending: [{ operationId, regenerate: false }],
    });
    await act(async () => button('Check status').click());
    expect(getSessionImport).toHaveBeenCalledExactlyOnceWith(
      operationId,
      expect.any(AbortSignal),
    );
    expect(importSessions).toHaveBeenCalledTimes(1);
    expect(onRefresh).toHaveBeenCalledExactlyOnceWith('/w');
    expect(document.body.textContent).toContain('Open session');
  });

  it('reselects only an interrupted file after the server confirms no receipt exists', async () => {
    updateImports(baseUrl, 'w', { operationId: 'prior', regenerate: false });
    updateImports(baseUrl, 'w', {
      operationId: 'unreceived',
      regenerate: true,
    });
    const getSessionImport = vi
      .fn()
      .mockResolvedValueOnce({
        status: 'succeeded',
        sessionId: 'prior',
        workspaceId: 'w',
        workspaceCwd: '/w',
      })
      .mockRejectedValueOnce(
        new DaemonHttpError(
          404,
          { code: 'operation_not_found' },
          'Unknown import operation.',
        ),
      );
    const importSessions = vi.fn().mockResolvedValue([
      {
        status: 'succeeded',
        sessionId: 'after',
        workspaceId: 'w',
        workspaceCwd: '/w',
      },
    ]);
    await mount(resumeImports(baseUrl, [workspace])!, {
      getSessionImport,
      importSessions,
    });
    const picker =
      document.querySelector<HTMLInputElement>('input[type=file]')!;
    const file = new File(['zip'], 'report.zip');
    Object.defineProperty(picker, 'files', { value: [file] });
    await act(async () => {
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => button('Retry').click());
    expect(importSessions).toHaveBeenCalledExactlyOnceWith(
      [{ file, operationId: 'unreceived' }],
      expect.objectContaining({
        idPolicy: 'regenerate',
        includeArtifacts: false,
      }),
    );
  });
});
