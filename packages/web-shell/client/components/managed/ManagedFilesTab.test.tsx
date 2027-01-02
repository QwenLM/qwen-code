// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { WorkspaceFileEdit } from '../artifacts/workspace-file-edit';
import { ManagedFilesTab } from './ManagedFilesTab';
import type { createManagedWorkspaceFiles } from './managed-workspace-files';
type Props = {
  workspaceCwd: string;
  actions: ReturnType<typeof createManagedWorkspaceFiles>['actions'];
  edit?: WorkspaceFileEdit;
  renderPreview: (path: string, source: boolean, version: number) => ReactNode;
};
let props: Props;
let preview: [string, boolean, number] | undefined;
vi.mock('../artifacts/WorkspaceFileBrowser', () => ({
  WorkspaceFileBrowser: (input: Props) => {
    props = input;
    return preview ? input.renderPreview(...preview) : null;
  },
}));
const page = {
  directory: '.',
  scopeRevision: 'scope',
  entries: [],
  truncated: false,
  maxEditBytes: 262144,
};
function snapshot(text: string, scopeRevision = 'scope') {
  return {
    path: 'doc.html',
    text,
    scopeRevision,
    byteLength: Buffer.byteLength(text),
    sha256: createHash('sha256').update(text).digest('hex'),
  };
}
describe('ManagedFilesTab browser contract', () => {
  let root: Root;
  let container: HTMLDivElement;
  function makeApi() {
    return {
      query: vi.fn().mockResolvedValue(page),
      read: vi.fn(),
      save: vi.fn(),
    };
  }
  let api: ReturnType<typeof makeApi>;
  let readOnly: Pick<typeof api, 'query' | 'read'>;
  beforeEach(() => {
    api = makeApi();
    readOnly = { query: api.query, read: api.read };
    preview = undefined;
    container = document.createElement('div');
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
  });
  async function render(canSave = true, previewOnly = false) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedFilesTab
            api={canSave ? api : readOnly}
            readOnly={previewOnly}
            clientId="c"
            sessionId="s"
          />
        </I18nProvider>,
      );
    });
  }
  async function list() {
    await act(async () => {
      await props.actions.listDirectory('.');
    });
  }
  it('passes only display, listing, preview and advertised edit props, never a daemon or host path', async () => {
    await render();
    expect(Object.keys(props).sort()).toEqual([
      'actions',
      'renderPreview',
      'workspaceCwd',
    ]);
    expect(props.workspaceCwd).toBe('Workspace');
    expect(Object.keys(props.actions)).toEqual(['listDirectory']);
    expect(props.edit).toBeUndefined();
    const actions = props.actions;
    await list();
    expect(props.actions).toBe(actions);
    expect(props.edit).toEqual({
      draftKey: 'managed:s:c',
      read: expect.any(Function),
      save: expect.any(Function),
    });
    for (const maxEditBytes of [undefined, 262143, 262145]) {
      api.query.mockResolvedValueOnce({ ...page, maxEditBytes });
      await list();
      expect(props.edit).toBeUndefined();
    }
    await render(false);
    await list();
    expect(props).not.toHaveProperty('edit');
    api.read.mockResolvedValueOnce(snapshot('read-only'));
    preview = ['doc.html', false, 0];
    await render(false);
    expect(container.querySelector('pre')?.textContent).toBe('read-only');
  });
  it('never requests editor mode or exposes writes on an external preview even with write limits', async () => {
    api.query.mockResolvedValueOnce({ ...page, maxUploadBytes: 8388608 });
    api.read.mockResolvedValueOnce(snapshot('worker marker'));
    await render(true, true);
    await list();
    preview = ['doc.html', false, 0];
    await render(true, true);
    expect(container.querySelector('pre')?.textContent).toBe('worker marker');
    expect(props.workspaceCwd).toBe('read-only');
    expect(api.read).toHaveBeenCalledWith(
      { sessionId: 's', path: 'doc.html', expectedScopeRevision: 'scope' },
      expect.anything(),
    );
    expect(Object.keys(props.actions)).toEqual(['listDirectory']);
    expect(props).not.toHaveProperty('edit');
    expect(api.save).not.toHaveBeenCalled();
  });
  it('reloads preview when the directory scope revision changes', async () => {
    api.read
      .mockResolvedValueOnce(snapshot('old'))
      .mockResolvedValueOnce(snapshot('new', 'scope-2'));
    await render();
    await list();
    preview = ['doc.html', false, 0];
    await render();
    expect(container.querySelector('pre')?.textContent).toBe('old');
    api.query
      .mockRejectedValueOnce({
        status: 409,
        code: 'workspace_file_scope_changed',
      })
      .mockResolvedValueOnce({ ...page, scopeRevision: 'scope-2' });
    await list();
    expect(container.querySelector('pre')?.textContent).toBe('new');
  });
  it('renders complete escaped plain text, refreshes even for an empty file and redacts errors', async () => {
    const text = '\uFEFF<script>alert(1)</script>\r\n' + '文'.repeat(30000);
    api.read
      .mockResolvedValueOnce(snapshot(text))
      .mockResolvedValueOnce(snapshot(''))
      .mockRejectedValueOnce(new Error('/host/private'));
    await render();
    await list();
    preview = ['doc.html', false, 0];
    await render();
    expect(container.querySelector('pre')?.textContent).toBe(text);
    expect(container.querySelector('script')).toBeNull();
    preview = ['doc.html', false, 1];
    await render();
    expect(container.textContent).toBe('0 B');
    preview = ['doc.html', true, 1];
    await render();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Failed to preview file',
    );
    expect(container.textContent).not.toContain('/host/private');
    expect(api.read).toHaveBeenCalledTimes(3);
  });
  it('drops a late provider response without promoting the replacement to editable', async () => {
    let finish!: () => void;
    api.query.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(page);
        }),
    );
    await render();
    const pending = props.actions.listDirectory('.');
    const oldSignal = api.query.mock.calls[0][1].signal;
    api = makeApi();
    await render();
    expect(oldSignal.aborted).toBe(true);
    finish();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(props.edit).toBeUndefined();
    await list();
    expect(props.edit).toBeDefined();
  });
});
