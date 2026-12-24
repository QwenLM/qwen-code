// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type { DaemonCapabilities, DaemonClient } from '@qwen-code/sdk/daemon';
import type { ArtifactWorkspaceTarget } from './artifact-workspace-target';
import {
  createDaemonFileActions,
  filePreviewId,
  reconcileDaemonFilesTabs,
  resolveDaemonFileScope,
  resolveDaemonWorktreePath,
  useDaemonWorkspaceFiles,
  type DaemonFileScope,
} from './daemon-workspace-files';
import {
  WorkspaceFileConflict,
  WorkspaceFileReadError,
} from './workspace-file-edit';

const owner = {
  cwd: '/second',
  id: 'ws-2',
  trusted: true,
  primary: false,
  workspaceGeneration: 'gen-2',
  scopedFiles: true,
};
const caps: DaemonCapabilities = {
  v: 1,
  mode: 'http-bridge',
  modelServices: [],
  workspaceCwd: '/first',
  features: [
    'workspace_qualified_rest_core',
    'workspace_file_read',
    'workspace_file_bytes',
    'workspace_file_write',
  ],
  workspaces: [
    { cwd: '/first', id: 'ws-1', trusted: true, primary: true },
    owner,
  ],
};
const digest = (raw: string | Buffer) =>
  `sha256:${createHash('sha256').update(raw).digest('hex')}`;
const cwd = '/second/.qwen/worktrees/test & #';
const scope = resolveDaemonFileScope(caps, owner.cwd, 's', cwd, true)!;
const path = 'sub/文 & #.txt';
const snapshotText = '\uFEFF文\r\ntext\n';
const hash = digest(snapshotText);
const snapshot = { text: snapshotText, hash };
const bytes = (raw: Buffer) => ({
  kind: 'file_bytes',
  path,
  offset: 0,
  sizeBytes: raw.length,
  returnedBytes: raw.length,
  truncated: false,
  contentBase64: raw.toString('base64'),
  hash: digest(raw),
});
const signal = new AbortController().signal;

function setup() {
  const request = vi.fn();
  const { reads, edit } = createDaemonFileActions(
    { workspaceJsonRequest: request },
    owner.id,
    scope.query!,
    () => undefined,
  );
  return { request, reads, edit };
}

describe('daemon workspace Files', () => {
  it('rebinds stale worktree Files tabs without touching other workspaces', () => {
    const active = {
      id: 'files:primary',
      kind: 'files',
      workspaceCwd: '/repo',
      workspaceId: 'primary',
    };
    const stale = {
      ...active,
      id: `files:${JSON.stringify(['primary', 's', cwd])}`,
    };
    const other = {
      id: 'files:other',
      kind: 'files',
      workspaceCwd: '/other',
      workspaceId: 'other',
    };
    const preview = {
      id: filePreviewId(stale.id, 'README.md'),
      kind: 'file',
      workspaceCwd: '/repo',
      workspaceId: 'primary',
    };
    const nextPreviewId = filePreviewId(active.id, 'README.md');
    expect(reconcileDaemonFilesTabs([stale, other], active)).toEqual({
      tabs: [active, other],
      staleIds: [stale.id],
      moved: { [stale.id]: active.id },
    });
    expect(reconcileDaemonFilesTabs([active, stale, other], active)).toEqual({
      tabs: [active, other],
      staleIds: [stale.id],
      moved: { [stale.id]: active.id },
    });
    expect(reconcileDaemonFilesTabs([preview], active)).toEqual({
      tabs: [{ ...preview, id: nextPreviewId }],
      staleIds: [preview.id],
      moved: { [preview.id]: nextPreviewId },
    });
    const custom = { ...active, id: 'files:stored' };
    expect(reconcileDaemonFilesTabs([custom], active)).toEqual({
      tabs: [custom],
      staleIds: [],
      moved: {},
    });
  });

  it('keeps legacy daemons readable without edit and stabilizes worktree paths', async () => {
    const legacyCaps = {
      ...caps,
      workspaceCwd: owner.cwd,
      workspaces: undefined,
    } as DaemonCapabilities;
    const legacy = resolveDaemonFileScope(
      legacyCaps,
      owner.cwd,
      'draft',
      undefined,
      true,
    );
    expect(legacy).toEqual({
      id: `files:${owner.cwd}`,
      workspaceCwd: owner.cwd,
      cwd: owner.cwd,
      writable: false,
    });
    expect(
      resolveDaemonFileScope(legacyCaps, owner.cwd, 's', cwd, true),
    ).toBeNull();
    expect(resolveDaemonWorktreePath(undefined, { path: cwd })).toEqual({
      path: cwd,
      consistent: true,
      removed: false,
    });
    expect(
      resolveDaemonWorktreePath({ path: cwd }, { path: '/other' }),
    ).toEqual({ consistent: false, removed: true });
    expect(
      resolveDaemonWorktreePath(undefined, {
        path: cwd,
        worktreeRemoved: true,
      }).removed,
    ).toBe(true);
    const root = createRoot(document.createElement('div'));
    const target = {
      workspaceCwd: owner.cwd,
      primary: true,
      actions: { listDirectory: vi.fn() },
    } as unknown as ArtifactWorkspaceTarget;
    let current: ArtifactWorkspaceTarget | undefined;
    function Probe() {
      current = useDaemonWorkspaceFiles(target, legacy, {
        workspaceJsonRequest: vi.fn(),
      } as unknown as DaemonClient);
      return null;
    }
    try {
      await act(async () => root.render(<Probe />));
      expect(current?.actions).toBe(target.actions);
      expect(current?.edit).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('fails closed for stale, untrusted, ambiguous and legacy worktree owners', () => {
    const resolve = (entry: typeof owner) =>
      resolveDaemonFileScope(
        { ...caps, workspaces: [entry] },
        owner.cwd,
        's',
        cwd,
        true,
      );
    expect(resolve({ ...owner, trusted: false })).toBeNull();
    expect(resolve({ ...owner, workspaceGeneration: '' })).toBeNull();
    expect(resolve({ ...owner, scopedFiles: false })).toBeNull();
    const without = (feature: string) =>
      resolveDaemonFileScope(
        { ...caps, features: caps.features.filter((item) => item !== feature) },
        owner.cwd,
        's',
        cwd,
        true,
      );
    expect(without('workspace_file_bytes')).toBeNull();
    expect(without('workspace_file_write')?.writable).toBe(false);
    expect(
      resolveDaemonFileScope(
        { ...caps, workspaces: [owner, owner] },
        owner.cwd,
        's',
        cwd,
        true,
      ),
    ).toBeNull();
    expect(
      resolveDaemonFileScope(caps, owner.cwd, 's', undefined, false),
    ).toBeNull();
    expect(
      resolveDaemonFileScope(caps, owner.cwd, undefined, cwd, true),
    ).toBeNull();
    expect(
      resolveDaemonFileScope(caps, '/first', 's', undefined, true),
    ).toMatchObject({ query: undefined, writable: false });
    expect(
      resolveDaemonFileScope(caps, owner.cwd, 's', undefined, true)?.id,
    ).not.toBe(scope.id);
    expect(
      resolveDaemonFileScope(caps, owner.cwd, 'another', cwd, true)?.id,
    ).not.toBe(scope.id);
  });

  it('binds every REST call to the same workspace, checkout, session and generation without normalizing bytes', async () => {
    const { request, reads, edit } = setup();
    await reads.listDirectory('.');
    await reads.stat(path);
    await reads.readWorkspaceFile(path);
    await reads.readFileBytes(path, { offset: 10, maxBytes: 7 });
    request.mockResolvedValueOnce(bytes(Buffer.from(snapshot.text)));
    const initial = await edit.read(path, signal);
    expect(initial).toEqual(snapshot);
    const text = '\uFEFFnew\r\n文\n';
    const nextHash = digest(text);
    request.mockResolvedValueOnce({
      kind: 'file_write',
      path,
      mode: 'replace',
      created: false,
      hash: nextHash,
      sizeBytes: Buffer.byteLength(text),
    });
    await expect(edit.save(path, initial, text)).resolves.toEqual({
      hash: nextHash,
    });
    const routes = [
      'list',
      'stat',
      'file',
      'file/bytes',
      'file/bytes',
      'file/write',
    ];
    expect(request).toHaveBeenCalledTimes(routes.length);
    for (const [
      index,
      [id, route, , options],
    ] of request.mock.calls.entries()) {
      const url = new URL(route, 'http://daemon');
      expect(url.pathname).toBe(`/files/${routes[index]}`);
      expect(id).toBe(owner.id);
      expect(options.mode).toBe('rest');
      expect(Object.fromEntries(url.searchParams)).toMatchObject({
        sessionId: 's',
        cwd,
        workspaceGeneration: owner.workspaceGeneration,
      });
      if (index === 4) {
        expect(options.signal).toBe(signal);
        expect(url.searchParams.get('path')).toBe(path);
        expect(url.searchParams.get('maxBytes')).toBe('262144');
      }
      if (index === 5)
        expect(options).toMatchObject({
          method: 'POST',
          body: { mode: 'replace', content: text, path, expectedHash: hash },
        });
    }
  });

  it('accepts empty and exactly 256 KiB, refuses partial, invalid, binary, mismatched-hash or oversized snapshots', async () => {
    const { request, edit } = setup();
    for (const size of [0, 262144]) {
      const raw = Buffer.alloc(size, 97);
      request.mockResolvedValueOnce(bytes(raw));
      await expect(edit.read(path, signal)).resolves.toEqual({
        hash: digest(raw),
        text: 'a'.repeat(size),
      });
    }
    const valid = bytes(Buffer.from('ok'));
    for (const data of [
      { truncated: true },
      { offset: 1 },
      { hash: undefined },
      { hash: 'wrong' },
      { hash: digest('tampered') },
      { path: 'other' },
      { returnedBytes: 1 },
      { sizeBytes: 3, returnedBytes: 3 },
    ]) {
      request.mockResolvedValueOnce({ ...valid, ...data });
      await expect(edit.read(path, signal)).rejects.toThrow();
    }
    for (const [raw, kind] of [
      [Buffer.from([0xc0, 0xaf]), 'invalid'],
      [Buffer.from([0]), 'invalid'],
      [Buffer.alloc(262145, 97), 'tooLarge'],
      [Buffer.from('ok'), 'tooLarge'],
    ] as const) {
      request.mockResolvedValueOnce(
        kind === 'tooLarge' && raw.length === 2
          ? { ...bytes(raw), truncated: true }
          : bytes(raw),
      );
      await expect(edit.read(path, signal)).rejects.toMatchObject({
        name: WorkspaceFileReadError.name,
        kind,
      });
    }
    for (const [errorKind, kind] of [
      ['binary_file', 'invalid'],
      ['file_too_large', 'tooLarge'],
    ] as const) {
      request.mockRejectedValueOnce({ status: 422, body: { errorKind } });
      await expect(edit.read(path, signal)).rejects.toMatchObject({
        name: WorkspaceFileReadError.name,
        kind,
      });
    }
    request.mockClear();
    for (const text of ['\0', '\ud800', '文'.repeat(90000)])
      await expect(edit.save(path, snapshot, text)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it('drops an aborted response and rejects an unrelated or mismatched-hash write receipt', async () => {
    const { request, edit } = setup();
    const controller = new AbortController();
    request.mockResolvedValueOnce(bytes(Buffer.from('ok')));
    const reading = edit.read(path, controller.signal);
    controller.abort();
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
    request.mockResolvedValueOnce({
      kind: 'file_write',
      mode: 'replace',
      path: 'other',
      hash: digest(''),
      created: false,
      sizeBytes: 0,
    });
    await expect(edit.save(path, snapshot, '')).rejects.toThrow(
      'not confirmed',
    );
    request.mockResolvedValueOnce({
      kind: 'file_write',
      mode: 'replace',
      path,
      hash: digest('ab'),
      created: false,
      sizeBytes: 2,
    });
    await expect(edit.save(path, snapshot, 'cd')).rejects.toThrow(
      'not confirmed',
    );
  });

  it('reports a CAS conflict or deletion but does not retry other failures', async () => {
    const { request, edit } = setup();
    for (const [status, errorKind] of [
      [409, 'hash_mismatch'],
      [404, 'path_not_found'],
    ]) {
      request.mockRejectedValueOnce({ status, body: { errorKind } });
      await expect(edit.save(path, snapshot, '')).rejects.toBeInstanceOf(
        WorkspaceFileConflict,
      );
    }
    const failure = { status: 403 };
    request.mockRejectedValueOnce(failure);
    await expect(edit.save(path, snapshot, '')).rejects.toBe(failure);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('drops unscoped worktree actions and invalidates stale callbacks and in-flight results on revocation', async () => {
    const root = createRoot(document.createElement('div'));
    const target = {
      workspaceCwd: owner.cwd,
      workspaceId: owner.id,
      actions: {
        uploadWorkspaceFile: vi.fn(),
        localFileAction: vi.fn(),
        deleteWorkspaceFile: vi.fn(),
      },
    } as unknown as ArtifactWorkspaceTarget;
    const request = vi.fn();
    const client = { workspaceJsonRequest: request } as unknown as DaemonClient;
    let current: ArtifactWorkspaceTarget | undefined;
    function Probe({ value }: { value: DaemonFileScope }) {
      current = useDaemonWorkspaceFiles(target, value, client);
      return null;
    }
    try {
      await act(async () => root.render(<Probe value={scope} />));
      const previous = current!;
      expect(previous.actions.uploadWorkspaceFile).toBeUndefined();
      expect(previous.actions.localFileAction).toBeUndefined();
      expect(previous.actions.deleteWorkspaceFile).toBeUndefined();
      const pending = Promise.withResolvers<unknown>();
      request.mockReturnValue(pending.promise);
      const reading = previous.edit!.read(path, signal);
      const saving = previous.edit!.save(path, snapshot, '');
      await act(async () => root.render(<Probe value={null} />));
      expect(current).toBeUndefined();
      pending.resolve(bytes(Buffer.from('ok')));
      await Promise.all(
        [reading, saving, previous.edit!.save(path, snapshot, '')].map((p) =>
          expect(p).rejects.toThrow('no longer available'),
        ),
      );
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
