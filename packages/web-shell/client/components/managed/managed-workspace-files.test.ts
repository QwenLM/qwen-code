import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceFileConflict } from '../artifacts/workspace-file-edit';
import { JavaManagedAgentClient } from './java-managed-agent-client';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { createManagedWorkspaceFiles } from './managed-workspace-files';
const path = 'src/doc.txt';
const scopeRevision = 'scope-1';
const text = '\uFEFF文件\r\n';
const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const snapshot = { text, hash: hash(text), scopeRevision };
const page = {
  directory: '.',
  scopeRevision,
  maxEditBytes: 262144,
  entries: [{ name: 'src', kind: 'directory', path: 'src' }],
  truncated: true,
  nextCursor: 'opaque',
};
const file = {
  path,
  scopeRevision,
  name: 'doc.txt',
  mimeType: 'text/plain',
  text,
  sha256: hash(text),
  byteLength: Buffer.byteLength(text),
};
const receipt = (uploadId: string, value: string) => ({
  scopeRevision,
  path,
  uploadId,
  sizeBytes: Buffer.byteLength(value),
  sha256: hash(value),
});
const stateReceipt = (
  uploadId: string,
  value: string,
  state: 'pending' | 'completed' | 'failed',
  code?: string,
) => ({ ...receipt(uploadId, value), state, ...(code && { code }) });
const receiptFor =
  (
    value: string,
    state: 'pending' | 'completed' | 'failed' = 'completed',
    code?: string,
  ) =>
  async (id: string) =>
    stateReceipt(id, value, state, code);
const pending = { status: 503, code: 'workspace_upload_pending' };
const scopeChanged = { status: 409, code: 'workspace_file_scope_changed' };
const mismatch = { status: 409, code: 'ssh_runtime_file_hash_mismatch' };
let nextDraftKey = 0;
const makeApi = () => ({
  query: vi.fn().mockResolvedValue(page),
  read: vi.fn().mockResolvedValue(file),
  save: vi
    .fn()
    .mockImplementation(async ({ uploadId, text }) => receipt(uploadId, text)),
  queryUpload: vi.fn(),
});
function create(
  api: NonNullable<ManagedAgentProvider['workspaceFiles']>,
  signal: AbortSignal,
  draftKey: string,
  setEditable = vi.fn(),
  onReady?: (scopeRevision: string) => void,
) {
  return createManagedWorkspaceFiles(
    api,
    'session',
    'client',
    signal,
    setEditable,
    (kind) => `${kind} failed`,
    draftKey,
    onReady,
  );
}
async function startPending(
  api: ReturnType<typeof makeApi>,
  edit: ReturnType<typeof createManagedWorkspaceFiles>['edit'],
  value = 'draft',
) {
  api.save.mockRejectedValueOnce(pending);
  api.queryUpload.mockImplementationOnce(receiptFor(value, 'pending'));
  await expect(edit.save(path, snapshot, value)).rejects.toThrow('save failed');
}
const conflictOnSave = (
  edit: ReturnType<typeof createManagedWorkspaceFiles>['edit'],
  snap = snapshot,
  value = 'draft',
) =>
  expect(edit.save(path, snap, value)).rejects.toBeInstanceOf(
    WorkspaceFileConflict,
  );
function setup(onReady?: (scopeRevision: string) => void) {
  const lifetime = new AbortController();
  const draftKey = `managed:test:${++nextDraftKey}`;
  const api = makeApi();
  const setEditable = vi.fn();
  const files = create(api, lifetime.signal, draftKey, setEditable, onReady);
  return { lifetime, draftKey, api, setEditable, ...files };
}
const clientApi = (
  client: JavaManagedAgentClient,
): NonNullable<ManagedAgentProvider['workspaceFiles']> => ({
  query: (request, command) =>
    client.queryWorkspaceFiles(request, command.signal),
  read: (request, command) => client.readWorkspaceFile(request, command.signal),
  save: (request, command) => client.saveWorkspaceFile(request, command.signal),
  queryUpload: (uploadId, command) =>
    client.queryWorkspaceFileUpload(uploadId, command.signal),
});
const jsonResponse = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
describe('Managed workspace file adapter', () => {
  it('lists pages and subdirectories using only the session and the first scope revision', async () => {
    const { api, actions, lifetime } = setup();
    const options = { clientId: 'client', signal: lifetime.signal };
    await expect(actions.listDirectory('.')).resolves.toEqual({
      entries: [{ name: 'src', kind: 'directory', ignored: false }],
      truncated: true,
      nextCursor: 'opaque',
    });
    expect(api.query).toHaveBeenCalledWith(
      { sessionId: 'session', directory: '.', query: '' },
      options,
    );
    api.query.mockResolvedValueOnce({
      ...page,
      entries: [],
      nextCursor: undefined,
    });
    await expect(
      actions.listDirectory('.', { cursor: 'opaque' }),
    ).resolves.toMatchObject({ truncated: true });
    expect(api.query).toHaveBeenLastCalledWith(
      {
        sessionId: 'session',
        directory: '.',
        query: '',
        cursor: 'opaque',
        expectedScopeRevision: scopeRevision,
      },
      options,
    );
    api.query.mockResolvedValueOnce({
      ...page,
      directory: 'src',
      entries: [{ name: 'doc.txt', path, kind: 'file' }],
    });
    await expect(actions.listDirectory('src')).resolves.toMatchObject({
      entries: [{ name: 'doc.txt', kind: 'file', ignored: false }],
    });
    expect(api.query).toHaveBeenLastCalledWith(
      {
        sessionId: 'session',
        directory: 'src',
        query: '',
        expectedScopeRevision: scopeRevision,
      },
      options,
    );
  });
  it('keeps the original scope after a mismatch and rejects host paths and raw errors', async () => {
    const { api, actions } = setup();
    await actions.listDirectory('.');
    api.query
      .mockResolvedValueOnce({ ...page, scopeRevision: 'different' })
      .mockResolvedValueOnce({
        ...page,
        entries: [{ name: '/host/path', kind: 'file' }],
      })
      .mockRejectedValueOnce(new Error('/secret/internal/path'));
    for (let i = 0; i < 3; i++) {
      await expect(actions.listDirectory('.')).rejects.toThrow('load failed');
      expect(api.query.mock.lastCall?.[0].expectedScopeRevision).toBe(
        scopeRevision,
      );
    }
  });
  it('does not bind a cancelled directory response or enable editing from it', async () => {
    const { api, actions, setEditable } = setup();
    const request = new AbortController();
    const pending = actions.listDirectory('.', { signal: request.signal });
    request.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(api.query.mock.calls[0][1].signal.aborted).toBe(true);
    expect(setEditable).not.toHaveBeenCalled();
    await actions.listDirectory('.');
    expect(api.query.mock.calls[1][0]).not.toHaveProperty(
      'expectedScopeRevision',
    );
  });
  it('does not let stale directory results re-enable editing', async () => {
    const { api, actions, setEditable } = setup();
    await actions.listDirectory('.');
    let finish!: () => void;
    api.query
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(page);
          }),
      )
      .mockResolvedValueOnce({ ...page, maxEditBytes: undefined });
    const first = actions.listDirectory('.');
    await actions.listDirectory('.');
    finish();
    await first;
    expect(setEditable.mock.calls).toEqual([[true], [false]]);
  });
  it('uses the exact BOM and CRLF snapshot, supports empty saves and chains the returned version', async () => {
    const { api, actions, edit, lifetime } = setup();
    await actions.listDirectory('.');
    const original = await edit.read(path, new AbortController().signal);
    expect(original).toEqual(snapshot);
    expect(api.read).toHaveBeenCalledWith(
      {
        sessionId: 'session',
        path,
        editor: true,
        expectedScopeRevision: scopeRevision,
      },
      { clientId: 'client', signal: expect.any(AbortSignal) },
    );
    const next = await edit.save(path, original, '');
    expect(next).toEqual({ hash: hash('') });
    expect(api.save).toHaveBeenCalledWith(
      {
        sessionId: 'session',
        path,
        text: '',
        expectedSha256: snapshot.hash,
        expectedScopeRevision: scopeRevision,
        uploadId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      },
      { clientId: 'client', signal: lifetime.signal },
    );
    await edit.save(path, { ...snapshot, ...next, text: '' }, text);
    const [first, second] = api.save.mock.calls;
    expect(second[0].expectedSha256).toBe(hash(''));
    expect(second[0].uploadId).not.toBe(first[0].uploadId);
    expect(api.queryUpload).not.toHaveBeenCalled();
  });
  it('rejects wrong-scope, truncated, binary and oversized snapshots before editing', async () => {
    const { api, actions, edit } = setup();
    await actions.listDirectory('.');
    const big = '文'.repeat(90000);
    for (const [patch, kind] of [
      [{ scopeRevision: 'foreign' }, undefined],
      [{ path: 'other' }, undefined],
      [{ byteLength: file.byteLength + 1 }, undefined],
      [{ sha256: hash('different') }, undefined],
      [{ text: '\0', byteLength: 1, sha256: hash('\0') }, 'invalid'],
      [
        { text: big, byteLength: Buffer.byteLength(big), sha256: hash(big) },
        'tooLarge',
      ],
    ] as const) {
      api.read.mockResolvedValueOnce({ ...file, ...patch });
      const reading = edit.read(path, new AbortController().signal);
      if (kind) {
        await expect(reading).rejects.toMatchObject({
          name: 'WorkspaceFileReadError',
          kind,
        });
      } else {
        await expect(reading).rejects.toThrow('load failed');
      }
    }
    for (const [code, kind] of [
      ['ssh_runtime_file_unsupported_content', 'invalid'],
      ['ssh_runtime_file_too_large', 'tooLarge'],
    ] as const) {
      api.read.mockRejectedValueOnce({ status: 409, code });
      await expect(
        edit.read(path, new AbortController().signal),
      ).rejects.toMatchObject({ name: 'WorkspaceFileReadError', kind });
    }
    api.read.mockRejectedValueOnce({ status: 503, code: 'busy' });
    await expect(edit.read(path, new AbortController().signal)).rejects.toThrow(
      'load failed',
    );
    await conflictOnSave(edit, { ...snapshot, scopeRevision: 'other' }, 'new');
    await expect(edit.save(path, snapshot, big)).rejects.toThrow('save failed');
    expect(api.save).not.toHaveBeenCalled();
  });
  it('turns only the specific 409 into a conflict, with no reload or write replay', async () => {
    const { api, actions, edit } = setup();
    await actions.listDirectory('.');
    api.save.mockRejectedValueOnce(mismatch).mockRejectedValueOnce({
      status: 409,
      code: 'workspace_scope_changed',
      message: '/home/private',
    });
    await conflictOnSave(edit);
    await expect(edit.save(path, snapshot, 'draft')).rejects.toThrow(
      'save failed',
    );
    expect(api.save).toHaveBeenCalledTimes(2);
    expect(api.read).not.toHaveBeenCalled();
    expect(api.queryUpload).not.toHaveBeenCalled();
  });
  it('refreshes the scope on workspace_file_scope_changed saves and reads', async () => {
    const { api, actions, edit } = setup();
    await actions.listDirectory('.');
    api.save.mockRejectedValueOnce(scopeChanged);
    api.query.mockResolvedValueOnce({ ...page, scopeRevision: 'scope-2' });
    await conflictOnSave(edit);
    api.read.mockRejectedValueOnce(scopeChanged).mockResolvedValueOnce({
      ...file,
      scopeRevision: 'scope-3',
      text: 'new',
      sha256: hash('new'),
      byteLength: 3,
    });
    api.query.mockResolvedValueOnce({ ...page, scopeRevision: 'scope-3' });
    await expect(
      edit.read(path, new AbortController().signal),
    ).resolves.toMatchObject({ scopeRevision: 'scope-3' });
    expect(api.read.mock.calls[0][0].expectedScopeRevision).toBe('scope-2');
  });
  it('only queries the original ID until confirmed, even after a network error', async () => {
    const { api, actions, edit, lifetime } = setup();
    await actions.listDirectory('.');
    api.queryUpload.mockRejectedValueOnce(new Error('/home/private'));
    await startPending(api, edit);
    api.queryUpload.mockImplementationOnce(receiptFor('draft'));
    await expect(edit.save(path, snapshot, 'draft')).rejects.toThrow(
      'save failed',
    );
    await expect(edit.save(path, snapshot, 'draft')).resolves.toEqual({
      hash: hash('draft'),
    });
    expect(api.save).toHaveBeenCalledTimes(1);
    expect(api.queryUpload.mock.calls).toEqual(
      Array(3).fill([
        api.save.mock.calls[0][0].uploadId,
        { clientId: 'client', signal: lifetime.signal },
      ]),
    );
  });
  it('reconciles a lost first save through the actual HTTP client and a single upload id', async () => {
    const saves: Array<{ uploadId: string }> = [];
    const uploadQueries: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const pathname = new URL(String(url)).pathname;
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (pathname.endsWith('/files/query')) return jsonResponse(page);
      if (pathname.endsWith('/files/save')) {
        saves.push(body);
        throw new TypeError('network response lost');
      }
      uploadQueries.push(body.uploadId);
      return jsonResponse(
        stateReceipt(
          body.uploadId,
          'draft',
          uploadQueries.length === 1 ? 'pending' : 'completed',
        ),
      );
    });
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    const lifetime = new AbortController();
    const { actions, edit } = create(
      clientApi(client),
      lifetime.signal,
      `http-lost-${++nextDraftKey}`,
    );
    await actions.listDirectory('.');
    await expect(edit.save(path, snapshot, 'draft')).rejects.toThrow(
      'save failed',
    );
    await expect(edit.save(path, snapshot, 'draft')).resolves.toEqual({
      hash: hash('draft'),
    });
    expect(saves).toHaveLength(1);
    expect(uploadQueries).toEqual(Array(2).fill(saves[0].uploadId));
  });
  it('retains a pending upload across a remounted panel instance and confirms it by the original id', async () => {
    const { api, actions, edit, draftKey, lifetime } = setup();
    await actions.listDirectory('.');
    await startPending(api, edit, 'draft A');
    expect(api.queryUpload).toHaveBeenCalledTimes(1);
    const uploadId = api.save.mock.calls[0][0].uploadId;
    lifetime.abort();
    const remounted = create(api, new AbortController().signal, draftKey);
    await remounted.actions.listDirectory('.');
    api.queryUpload.mockImplementationOnce(receiptFor('draft A', 'completed'));
    await expect(
      remounted.edit.save(path, snapshot, 'draft A'),
    ).resolves.toEqual({ hash: hash('draft A') });
    expect(api.save).toHaveBeenCalledTimes(1);
    expect(api.queryUpload.mock.calls).toEqual(
      Array(2).fill([
        uploadId,
        { clientId: 'client', signal: expect.any(AbortSignal) },
      ]),
    );
  });
  it('advances the baseline when a receipt confirms an earlier draft while newer edits stay unsaved', async () => {
    const { api, actions, edit } = setup();
    await actions.listDirectory('.');
    await startPending(api, edit, 'draft A');
    api.queryUpload.mockImplementationOnce(receiptFor('draft A'));
    await expect(edit.save(path, snapshot, 'draft B')).resolves.toEqual({
      superseded: { hash: hash('draft A'), text: 'draft A' },
    });
    expect(api.save).toHaveBeenCalledTimes(1);
    const afterA = { ...snapshot, text: 'draft A', hash: hash('draft A') };
    await expect(edit.save(path, afterA, 'draft B')).resolves.toEqual({
      hash: hash('draft B'),
    });
    expect(api.save).toHaveBeenCalledTimes(2);
    const [first, second] = api.save.mock.calls;
    expect(second[0]).toMatchObject({
      expectedSha256: hash('draft A'),
      text: 'draft B',
    });
    expect(second[0].uploadId).not.toBe(first[0].uploadId);
  });
  it('treats externally changed or removed targets as conflicts on save and receipt query', async () => {
    const { api, actions, edit } = setup();
    await actions.listDirectory('.');
    api.save.mockRejectedValueOnce({
      status: 409,
      code: 'ssh_runtime_file_changed',
    });
    await conflictOnSave(edit);
    api.save.mockRejectedValueOnce(pending);
    api.queryUpload.mockImplementationOnce(
      receiptFor('draft', 'failed', 'ssh_runtime_file_changed'),
    );
    await conflictOnSave(edit);
    api.save.mockRejectedValueOnce(pending);
    api.queryUpload.mockImplementationOnce(
      receiptFor('draft', 'failed', 'workspace_file_scope_changed'),
    );
    api.query.mockResolvedValueOnce({ ...page, scopeRevision: 'scope-2' });
    await conflictOnSave(edit);
    expect(api.save).toHaveBeenCalledTimes(3);
    expect(api.query).toHaveBeenLastCalledWith(
      { sessionId: 'session', directory: '.', query: '' },
      { clientId: 'client', signal: expect.any(AbortSignal) },
    );
  });
  it('rejects a failed or unrelated receipt and never marks a changed draft saved', async () => {
    const { api, actions, edit } = setup();
    await actions.listDirectory('.');
    api.save.mockRejectedValue(pending);
    api.queryUpload
      .mockImplementationOnce(async (id) =>
        stateReceipt(id, 'draft', 'failed', mismatch.code),
      )
      .mockImplementationOnce(async () =>
        stateReceipt('other', 'draft', 'completed'),
      )
      .mockImplementationOnce(receiptFor('draft', 'completed'));
    await conflictOnSave(edit);
    await expect(edit.save(path, snapshot, 'draft')).rejects.toThrow(
      'save failed',
    );
    await expect(edit.save(path, snapshot, 'changed')).resolves.toEqual({
      superseded: { hash: hash('draft'), text: 'draft' },
    });
    expect(api.save).toHaveBeenCalledTimes(2);
  });
  it('does not credit a pending receipt to a newer base snapshot with the same draft', async () => {
    const { api, actions, edit } = setup();
    await actions.listDirectory('.');
    await startPending(api, edit);
    api.queryUpload.mockImplementationOnce(receiptFor('draft'));
    const reloaded = { ...snapshot, text: 'other', hash: hash('other') };
    await expect(edit.save(path, reloaded, 'draft')).rejects.toThrow(
      'save failed',
    );
    expect(api.save).toHaveBeenCalledTimes(1);
  });
  it('rejects late reads and saves and never polls a disposed scope', async () => {
    const { api, actions, edit, lifetime } = setup();
    await actions.listDirectory('.');
    const reader = new AbortController();
    const reading = edit.read(path, reader.signal);
    reader.abort();
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
    expect(api.read.mock.calls[0][1].signal.aborted).toBe(true);
    api.save.mockRejectedValueOnce(pending);
    const saving = edit.save(path, snapshot, 'new');
    lifetime.abort();
    await expect(saving).rejects.toMatchObject({ name: 'AbortError' });
    await expect(edit.save(path, snapshot, 'again')).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(api.save).toHaveBeenCalledTimes(1);
    expect(api.queryUpload).not.toHaveBeenCalled();
  });
  it('clears pending state on terminal queryUpload errors or missing queryUpload, omits editor on legacy preview, and recovers root refresh after scope drift', async () => {
    const { api, actions, preview, edit } = setup();
    api.query.mockResolvedValueOnce({ ...page, maxEditBytes: undefined });
    await actions.listDirectory('.');
    await preview(path, new AbortController().signal);
    expect(api.read).toHaveBeenLastCalledWith(
      { sessionId: 'session', path, expectedScopeRevision: scopeRevision },
      expect.anything(),
    );
    await actions.listDirectory('.');
    api.save.mockRejectedValueOnce(pending);
    api.queryUpload.mockRejectedValueOnce({ status: 404, code: 'not_found' });
    await expect(edit.save(path, snapshot, 'draft')).rejects.toThrow(
      'save failed',
    );
    await expect(edit.save(path, snapshot, 'draft')).resolves.toEqual({
      hash: hash('draft'),
    });
    expect(api.save).toHaveBeenCalledTimes(2);
    api.query
      .mockRejectedValueOnce(scopeChanged)
      .mockResolvedValueOnce({ ...page, scopeRevision: 'scope-2' });
    await expect(actions.listDirectory('.')).resolves.toMatchObject({
      entries: [{ name: 'src', kind: 'directory', ignored: false }],
    });
    await conflictOnSave(edit, snapshot, 'stale');
    await expect(
      edit.save(path, { ...snapshot, scopeRevision: 'scope-2' }, 'fresh'),
    ).rejects.toThrow('save failed');
    api.save.mockImplementationOnce(async ({ uploadId, text }) => ({
      ...receipt(uploadId, text),
      scopeRevision: 'scope-2',
    }));
    await expect(
      edit.save(path, { ...snapshot, scopeRevision: 'scope-2' }, 'fresh'),
    ).resolves.toEqual({ hash: hash('fresh') });
  });
});
