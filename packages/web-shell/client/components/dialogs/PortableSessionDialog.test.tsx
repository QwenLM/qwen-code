// @vitest-environment jsdom
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { downloadBlobFile } from '../artifacts/artifactUtils';
import type {
  DaemonClient,
  DaemonSessionImportItem,
} from '@qwen-code/sdk/daemon';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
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

vi.mock('../artifacts/artifactUtils', () => ({ downloadBlobFile: vi.fn() }));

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
          features={features}
          onRefresh={onRefresh}
          onClose={vi.fn()}
          onOpenSession={onOpenSession}
        />
      </I18nProvider>,
    ),
  );
  return { client, onOpenSession, onRefresh };
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  sessionStorage.clear();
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
    expect(downloadBlobFile).not.toHaveBeenCalled();
    expect(document.querySelector('[role=checkbox]')).toBeNull();
    await act(async () => button('Download ZIP').click());
    expect(exportSessionBundle).toHaveBeenLastCalledWith(
      's',
      expect.objectContaining({ includeArtifacts: false }),
    );
    expect(downloadBlobFile).toHaveBeenCalledWith(
      expect.objectContaining({ size: 3 }),
      'export.zip',
    );
    expect(document.body.textContent).toContain('History exported');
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
