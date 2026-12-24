import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceFileConflict } from '../artifacts/workspace-file-edit';
import { JavaManagedAgentClient } from './java-managed-agent-client';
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
const pending = { status: 503, code: 'workspace_upload_pending' };
const mismatch = { status: 409, code: 'ssh_runtime_file_hash_mismatch' };

let nextDraftKey = 0;

function setup() {
  const lifetime = new AbortController();
  const draftKey = `managed:test:${++nextDraftKey}`;
  const api = {
    query: vi.fn().mockResolvedValue(page),
    read: vi.fn().mockResolvedValue(file),
    save: vi
      .fn()
      .mockImplementation(async ({ uploadId, text }) =>
        receipt(uploadId, text),
      ),
    queryUpload: vi.fn(),
  };
  const setEditable = vi.fn();
  const { edit, actions, preview } = createManagedWorkspaceFiles(
    api,
    'session',
    'client',
    lifetime.signal,
    setEditable,
    (kind) => `${kind} failed`,
    draftKey,
  );
  return { lifetime, draftKey, api, actions, preview, edit, setEditable };
}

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

  it('keeps the original scope after a mismatch and rejects host paths and raw server errors', async () => {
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
    await expect(
      edit.save(path, { ...snapshot, scopeRevision: 'other' }, 'new'),
    ).rejects.toThrow('save failed');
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
    await expect(edit.save(path, snapshot, 'draft')).rejects.toBeInstanceOf(
      WorkspaceFileConflict,
    );
    await expect(edit.save(path, snapshot, 'draft')).rejects.toThrow(
      'save failed',
    );
    expect(api.save).toHaveBeenCalledTimes(2);
    expect(api.read).not.toHaveBeenCalled();
    expect(api.queryUpload).not.toHaveBeenCalled();
  });

  it('only queries the original ID until confirmed, even on an explicit retry after a network error', async () => {
    const { api, actions, edit, lifetime } = setup();
    await actions.listDirectory('.');
    api.save.mockRejectedValueOnce(pending);
    api.queryUpload
      .mockRejectedValueOnce(new Error('/home/private'))
      .mockImplementationOnce(async (id) => ({
        ...receipt(id, 'draft'),
        state: 'pending',
      }))
      .mockImplementationOnce(async (id) => ({
        ...receipt(id, 'draft'),
        state: 'completed',
      }));
    await expect(edit.save(path, snapshot, 'draft')).rejects.toThrow(
      'save failed',
    );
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
    const response = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const pathname = new URL(String(url)).pathname;
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (pathname.endsWith('/workspaces/files/query')) return response(page);
      if (pathname.endsWith('/workspaces/files/save')) {
        saves.push(body);
        throw new TypeError('network response lost');
      }
      if (pathname.endsWith('/workspaces/files/uploads/query')) {
        uploadQueries.push(body.uploadId);
        return response({
          ...receipt(body.uploadId, 'draft'),
          state: 'completed',
        });
      }
      throw new Error(pathname);
    });
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    const lifetime = new AbortController();
    const { actions, edit } = createManagedWorkspaceFiles(
      {
        query: (request, command) =>
          client.queryWorkspaceFiles(request, command.signal),
        read: (request, command) =>
          client.readWorkspaceFile(request, command.signal),
        save: (request, command) =>
          client.saveWorkspaceFile(request, command.signal),
        queryUpload: (uploadId, command) =>
          client.queryWorkspaceFileUpload(uploadId, command.signal),
      },
      'session',
      'client',
      lifetime.signal,
      vi.fn(),
      (kind) => `${kind} failed`,
    );
    await actions.listDirectory('.');
    await expect(edit.save(path, snapshot, 'draft')).resolves.toEqual({
      hash: hash('draft'),
    });
    expect(saves).toHaveLength(1);
    expect(uploadQueries).toEqual([saves[0].uploadId]);
  });

  it('classifies terminal read-only errors returned through the actual HTTP client', async () => {
    const response = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname.endsWith('/workspaces/files/query')) return response(page);
      if (pathname.endsWith('/workspaces/files/read')) {
        return response(
          { error: { code: 'ssh_runtime_file_unsupported_content' } },
          409,
        );
      }
      throw new Error(pathname);
    });
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    const lifetime = new AbortController();
    const { actions, edit } = createManagedWorkspaceFiles(
      {
        query: (request, command) =>
          client.queryWorkspaceFiles(request, command.signal),
        read: (request, command) =>
          client.readWorkspaceFile(request, command.signal),
        save: (request, command) =>
          client.saveWorkspaceFile(request, command.signal),
      },
      'session',
      'client',
      lifetime.signal,
      vi.fn(),
      (kind) => `${kind} failed`,
    );
    await actions.listDirectory('.');
    await expect(
      edit.read(path, new AbortController().signal),
    ).rejects.toMatchObject({
      name: 'WorkspaceFileReadError',
      kind: 'invalid',
    });
  });

  it('retains a pending upload across a remounted panel instance and confirms it by the original id', async () => {
    const { api, actions, edit, draftKey, lifetime } = setup();
    await actions.listDirectory('.');
    api.save.mockRejectedValueOnce(pending);
    api.queryUpload.mockImplementationOnce(async (id) => ({
      ...receipt(id, 'draft A'),
      state: 'pending',
    }));
    await expect(edit.save(path, snapshot, 'draft A')).rejects.toThrow(
      'save failed',
    );
    expect(api.queryUpload).toHaveBeenCalledTimes(1);
    const uploadId = api.save.mock.calls[0][0].uploadId;
    lifetime.abort();
    const remounted = createManagedWorkspaceFiles(
      api,
      'session',
      'client',
      new AbortController().signal,
      vi.fn(),
      (kind) => `${kind} failed`,
      draftKey,
    );
    await remounted.actions.listDirectory('.');
    api.queryUpload.mockImplementationOnce(async (id) => ({
      ...receipt(id, 'draft A'),
      state: 'completed',
    }));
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
    expect(remounted.edit.draftKey).toBe(draftKey);
  });

  it('advances the baseline when a receipt confirms an earlier draft while newer edits stay unsaved', async () => {
    const { api, actions, edit } = setup();
    await actions.listDirectory('.');
    api.save.mockRejectedValueOnce(pending);
    api.queryUpload
      .mockImplementationOnce(async (id) => ({
        ...receipt(id, 'draft A'),
        state: 'pending',
      }))
      .mockImplementationOnce(async (id) => ({
        ...receipt(id, 'draft A'),
        state: 'completed',
      }));
    await expect(edit.save(path, snapshot, 'draft A')).rejects.toThrow(
      'save failed',
    );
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

  it('reconciles a first save whose response was lost without replaying a new upload id', async () => {
    const { api, actions, edit, lifetime } = setup();
    await actions.listDirectory('.');
    api.save.mockRejectedValueOnce(new TypeError('response lost'));
    api.queryUpload
      .mockImplementationOnce(async (id) => ({
        ...receipt(id, 'draft'),
        state: 'pending',
      }))
      .mockImplementationOnce(async (id) => ({
        ...receipt(id, 'draft'),
        state: 'completed',
      }));
    await expect(edit.save(path, snapshot, 'draft')).rejects.toThrow(
      'save failed',
    );
    await expect(edit.save(path, snapshot, 'draft')).resolves.toEqual({
      hash: hash('draft'),
    });
    expect(api.save).toHaveBeenCalledTimes(1);
    expect(api.queryUpload.mock.calls).toEqual(
      Array(2).fill([
        api.save.mock.calls[0][0].uploadId,
        { clientId: 'client', signal: lifetime.signal },
      ]),
    );
  });

  it('treats externally changed or removed targets as conflicts on save and receipt query', async () => {
    const { api, actions, edit } = setup();
    await actions.listDirectory('.');
    api.save.mockRejectedValueOnce({
      status: 409,
      code: 'ssh_runtime_file_changed',
    });
    await expect(edit.save(path, snapshot, 'draft')).rejects.toBeInstanceOf(
      WorkspaceFileConflict,
    );
    api.save.mockRejectedValueOnce(pending);
    api.queryUpload.mockImplementationOnce(async (id) => ({
      ...receipt(id, 'draft'),
      state: 'failed',
      code: 'ssh_runtime_file_changed',
    }));
    await expect(edit.save(path, snapshot, 'draft')).rejects.toBeInstanceOf(
      WorkspaceFileConflict,
    );
    expect(api.save).toHaveBeenCalledTimes(2);
  });

  it('rejects a failed or unrelated receipt and never marks a changed draft saved', async () => {
    const { api, actions, edit } = setup();
    await actions.listDirectory('.');
    api.save.mockRejectedValue(pending);
    api.queryUpload
      .mockImplementationOnce(async (id) => ({
        ...receipt(id, 'draft'),
        state: 'failed',
        code: mismatch.code,
      }))
      .mockImplementationOnce(async () => ({
        ...receipt('other', 'draft'),
        state: 'completed',
      }))
      .mockImplementationOnce(async (id) => ({
        ...receipt(id, 'draft'),
        state: 'completed',
      }));
    await expect(edit.save(path, snapshot, 'draft')).rejects.toBeInstanceOf(
      WorkspaceFileConflict,
    );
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
    api.save.mockRejectedValueOnce(pending);
    api.queryUpload
      .mockImplementationOnce(async (id) => ({
        ...receipt(id, 'draft'),
        state: 'pending',
      }))
      .mockImplementationOnce(async (id) => ({
        ...receipt(id, 'draft'),
        state: 'completed',
      }));
    await expect(edit.save(path, snapshot, 'draft')).rejects.toThrow(
      'save failed',
    );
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
      .mockRejectedValueOnce({
        status: 409,
        code: 'workspace_file_scope_changed',
      })
      .mockResolvedValueOnce({ ...page, scopeRevision: 'scope-2' });
    await expect(actions.listDirectory('.')).resolves.toMatchObject({
      entries: [{ name: 'src', kind: 'directory', ignored: false }],
    });
    await expect(edit.save(path, snapshot, 'stale')).rejects.toThrow(
      'save failed',
    );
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
