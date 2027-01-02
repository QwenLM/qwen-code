/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceFileSystemFactory } from '../fs/index.js';
import {
  createSingleWorkspaceRegistry,
  createWorkspaceGenerationGuard,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { registerWorkspaceQualifiedFileReadRoutes } from './workspace-file-read.js';
import { registerWorkspaceQualifiedFileWriteRoutes } from './workspace-file-write.js';
const hash = (text: string | Buffer) =>
  `sha256:${createHash('sha256').update(text).digest('hex')}`;
const filename = 'same.bat';
const original = '\uFEFF文\r\nline\n';
const sessionId: string = randomUUID();
const base = '/workspaces/selected/files';
function setup(root: string) {
  const workspaceCwd = path.join(root, 'repo');
  fs.mkdirSync(workspaceCwd);
  const cwd = path.join(workspaceCwd, '.qwen', 'worktrees', 'branch-a');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.email=a@b.test',
        '-c',
        'user.name=test',
        '-c',
        'commit.gpgsign=false',
        '-c',
        `core.hooksPath=${root}/empty`,
        ...args,
      ],
      { cwd: workspaceCwd },
    );
  git('init', '-q');
  git('commit', '--allow-empty', '-qm', 'base');
  git('worktree', 'add', '-q', '--detach', cwd);
  const marker = path.join(cwd, '.qwen-session');
  fs.writeFileSync(marker, sessionId);
  const primary = path.join(workspaceCwd, filename);
  const file = path.join(cwd, filename);
  fs.writeFileSync(primary, 'workspace');
  fs.writeFileSync(file, original);
  const generationGuard = createWorkspaceGenerationGuard();
  const snapshot = {
    workspaceCwd,
    effectiveCwd: cwd,
    worktree: { path: cwd, slug: 'branch-a', branch: 'test' },
  };
  const bridge = {
    getSessionSummary: () => ({ sessionId }),
    getSessionExecutionSnapshot: vi.fn(() => snapshot),
  };
  const runtime = {
    workspaceCwd,
    workspaceId: 'selected',
    primary: true,
    trusted: true,
    sessionRuntimeBaseDir: root,
    generationGuard,
    bridge,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: { QWEN_HOME: root },
    },
    routeFileSystemFactory: createWorkspaceFileSystemFactory({
      boundWorkspaces: [workspaceCwd],
      trusted: true,
      generationGuard,
      emit: vi.fn(),
    }),
  } as unknown as WorkspaceRuntime;
  const sessions = createWorkspaceRuntimeSessionService(runtime);
  const sidecar = sessions.getWorktreeSessionPath(sessionId);
  fs.mkdirSync(path.dirname(sidecar), { recursive: true });
  const record = {
    slug: 'branch-a',
    worktreePath: cwd,
    workspaceCwd,
    originalCwd: workspaceCwd,
    worktreeBranch: 'test',
    originalBranch: 'main',
    originalHeadCommit: git('rev-parse', 'HEAD').toString().trim(),
  };
  fs.writeFileSync(sidecar, JSON.stringify(record));
  const registry = createSingleWorkspaceRegistry(runtime);
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  const deps = { workspaceRegistry: registry, parseClientId: () => undefined };
  registerWorkspaceQualifiedFileReadRoutes(app, deps);
  registerWorkspaceQualifiedFileWriteRoutes(app, {
    ...deps,
    bridge: runtime.bridge,
    safeBody: (req) => req.body,
    mutate: (options) => (_req, _res, next) => {
      expect(options).toEqual({ strict: true });
      next();
    },
  });
  const query = { cwd, sessionId, workspaceGeneration: generationGuard.id };
  const read = (route: string, filePath = filename, scope = query) =>
    request(app)
      .get(`${base}/${route}`)
      .query({ ...scope, path: filePath });
  const save = (
    content: string,
    expectedHash = hash(original),
    filePath = filename,
    scope = query,
  ) =>
    request(app)
      .post(`${base}/file/write`)
      .query(scope)
      .send({ mode: 'replace', path: filePath, content, expectedHash });
  return {
    query,
    read,
    save,
    file,
    primary,
    workspaceCwd,
    marker,
    sidecar,
    record,
    generationGuard,
    registry,
    runtime,
    snapshot,
    app,
  };
}
describe('scoped Files REST', () => {
  let root: string;
  let h: ReturnType<typeof setup>;
  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'files-scope-')),
    );
    h = setup(root);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  it('lists, previews, reads raw bytes and replaces only the owned checkout', async () => {
    const { read, save, file, primary, query, workspaceCwd } = h;
    fs.writeFileSync(
      path.join(workspaceCwd, '.gitignore'),
      'should-show.log\n',
    );
    fs.writeFileSync(path.join(query.cwd, '.gitignore'), 'secret.log\n');
    fs.writeFileSync(path.join(query.cwd, 'secret.log'), '');
    fs.writeFileSync(path.join(query.cwd, 'should-show.log'), '');
    fs.writeFileSync(path.join(query.cwd, 'only-here'), '');
    const listed = (await read('list', '.').expect(200)).body.entries as Array<{
      name: string;
    }>;
    const names = listed.map((entry) => entry.name);
    expect(names).toContain('only-here');
    expect(names).toContain('should-show.log');
    expect(names).not.toContain('secret.log');
    expect(names).not.toContain('.git');
    expect(names).not.toContain('.qwen-session');
    expect((await read('stat').expect(200)).body.sizeBytes).toBe(
      Buffer.byteLength(original),
    );
    expect((await read('file').expect(200)).body.content).toContain('文');
    const bytes = (await read('file/bytes').expect(200)).body;
    expect(bytes).toMatchObject({
      path: filename,
      hash: hash(original),
      contentBase64: Buffer.from(original).toString('base64'),
    });
    const update = '\uFEFF文\nchanged\r\n';
    const saved = (await save(update, bytes.hash).expect(200)).body;
    expect(saved).toMatchObject({
      created: false,
      hash: hash(update),
      path: filename,
    });
    expect(fs.readFileSync(file, 'utf8')).toBe(update);
    await save('', saved.hash).expect(200);
    fs.writeFileSync(file, 'external');
    expect((await save('wrong', hash('')).expect(409)).body.errorKind).toBe(
      'hash_mismatch',
    );
    expect(fs.readFileSync(file, 'utf8')).toBe('external');
    expect(fs.readFileSync(primary, 'utf8')).toBe('workspace');
  });
  it('refuses symlinks back to the workspace including a directory component', async () => {
    const { read, save, primary, workspaceCwd, query } = h;
    fs.symlinkSync(workspaceCwd, path.join(query.cwd, 'back'), 'junction');
    await read('list', 'back').expect(400);
    await read('file/bytes', `back/${filename}`).expect(400);
    await save('wrong', hash('workspace'), `back/${filename}`).expect(400);
    await save('wrong', hash('workspace'), primary).expect(400);
    expect(fs.readFileSync(primary, 'utf8')).toBe('workspace');
  });
  it('refuses unready, mismatched, removed, unknown and ambiguous ownership', async () => {
    const {
      read,
      save,
      query,
      registry,
      runtime,
      workspaceCwd,
      marker,
      record,
      sidecar,
      file,
    } = h;
    for (const scope of [
      { cwd: workspaceCwd },
      { workspaceGeneration: 'old' },
      { sessionId: 'draft' },
      { sessionId: '' },
    ]) {
      await read('list', '.', { ...query, ...scope }).expect(403);
      await save('wrong', hash(original), filename, {
        ...query,
        ...scope,
      }).expect(403);
    }
    fs.writeFileSync(marker, randomUUID());
    await save('wrong').expect(403);
    fs.writeFileSync(marker, sessionId);
    fs.writeFileSync(
      sidecar,
      JSON.stringify({ ...record, worktreeRemoved: {} }),
    );
    await save('wrong').expect(403);
    fs.writeFileSync(sidecar, JSON.stringify(record));
    const archived = createWorkspaceRuntimeSessionService(
      runtime,
    ).getWorktreeSessionPathForArchiveState(sessionId, 'archived');
    fs.mkdirSync(path.dirname(archived), { recursive: true });
    fs.copyFileSync(sidecar, archived);
    await save('wrong').expect(403);
    fs.unlinkSync(archived);
    const owner = vi.spyOn(registry, 'resolveLiveSessionOwner');
    owner.mockReturnValueOnce({ kind: 'not_found' });
    await read('stat').expect(403);
    owner.mockReturnValueOnce({
      kind: 'ambiguous',
      runtimes: [runtime, runtime],
    });
    await save('wrong').expect(403);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  });
  it('does not substitute the default worktree root for an unreadable runtime configuration', async () => {
    const { runtime, read, save } = h;
    Object.assign(runtime.env, { effectiveEnv: undefined });
    await read('list', '.').expect(403);
    await save('wrong').expect(403);
  });
  it('rechecks authority immediately before publication and drops the temporary file', async () => {
    const { query, save, file, runtime } = h;
    const write = fs.promises.open;
    const spy = vi
      .spyOn(fs.promises, 'open')
      .mockImplementation(async (p, flags, mode) => {
        const handle = await write(p, flags, mode);
        if (flags === 'wx') Object.assign(runtime, { trusted: false });
        return handle;
      });
    try {
      await save('wrong').expect(403);
      expect(runtime.trusted).toBe(false);
      expect(fs.readFileSync(file, 'utf8')).toBe(original);
      expect(
        fs.readdirSync(query.cwd).filter((name) => name.includes(filename)),
      ).toEqual([filename]);
    } finally {
      spy.mockRestore();
    }
  });
  it('saves an empty file in an ordinary session, refusing any unexpected worktree sidecar', async () => {
    const { query, read, save, sidecar, snapshot, workspaceCwd, primary } = h;
    Object.assign(snapshot, {
      worktree: undefined,
      effectiveCwd: workspaceCwd,
    });
    const scope = { ...query, cwd: workspaceCwd };
    await read('file/bytes', filename, scope).expect(403);
    fs.unlinkSync(sidecar);
    fs.writeFileSync(primary, '');
    const bytes = (await read('file/bytes', filename, scope).expect(200)).body;
    expect(bytes.hash).toBe(hash(''));
    await save('a'.repeat(262144), bytes.hash, filename, scope).expect(200);
    expect(fs.statSync(primary).size).toBe(262144);
  });
  it('supports the explicit workspace draft but refuses new files, oversized documents and lost trust', async () => {
    const { query, read, save, primary, runtime, workspaceCwd, app } = h;
    const scope = { ...query, sessionId: 'draft', cwd: workspaceCwd };
    await save('draft', hash('workspace'), filename, scope).expect(200);
    await request(app)
      .post(`${base}/file/write`)
      .query(scope)
      .send({ mode: 'create', path: 'new', content: 'x' })
      .expect(400);
    await save('文'.repeat(90000), hash('draft'), filename, scope).expect(400);
    Object.assign(runtime, { trusted: false });
    await read('file', filename, scope).expect(403);
    await save('wrong', hash('draft'), filename, scope).expect(403);
    expect(fs.readFileSync(primary, 'utf8')).toBe('draft');
  });
  it('reports 409 hash_mismatch after external binary/oversized swaps, saves control-char UTF-8, and sanitizes post-read deletion races', async () => {
    const { query, read, save, file } = h;
    const ansi = '\x1b[31mA\x1b[0m';
    fs.writeFileSync(file, ansi);
    await save('plain', hash(ansi)).expect(200);
    const plainHash = hash('plain');
    const binary = Buffer.from([0, 1, 2, 3]);
    fs.writeFileSync(file, binary);
    const binaryConflict = await save('retry', plainHash).expect(409);
    expect(binaryConflict.body.errorKind).toBe('hash_mismatch');
    const binaryDirect = await save('overwrite-bin', hash(binary)).expect(422);
    expect(binaryDirect.body.errorKind).toBe('binary_file');
    expect(fs.readFileSync(file).equals(binary)).toBe(true);
    const large = Buffer.alloc(300 * 1024, 97);
    fs.writeFileSync(file, large);
    const largeConflict = await save('retry', plainHash).expect(409);
    expect(largeConflict.body.errorKind).toBe('hash_mismatch');
    const openSpy = vi.spyOn(fs.promises, 'open');
    try {
      const largeDirect = await save('overwrite-big', hash(large)).expect(409);
      expect(largeDirect.body.errorKind).toBe('hash_mismatch');
      expect(
        openSpy.mock.calls.some(
          ([target, flags]) => target === file && flags === 'r',
        ),
      ).toBe(false);
    } finally {
      openSpy.mockRestore();
    }
    expect(fs.readFileSync(file).length).toBe(large.length);
    fs.writeFileSync(file, 'ok');
    const realOpenGrow = fs.promises.open;
    const growSpy = vi
      .spyOn(fs.promises, 'open')
      .mockImplementation(async (p, flags, mode) => {
        if (p === file && flags === 'r') fs.appendFileSync(file, large);
        return realOpenGrow(p, flags, mode);
      });
    try {
      const grew = await save('retry', hash('ok')).expect(409);
      expect(grew.body.errorKind).toBe('hash_mismatch');
    } finally {
      growSpy.mockRestore();
    }
    fs.unlinkSync(file);
    const missing = await save('retry', hash('ok')).expect(404);
    expect(missing.body.errorKind).toBe('path_not_found');
    fs.writeFileSync(file, 'ok');
    const realOpen = fs.promises.open;
    const spy = vi
      .spyOn(fs.promises, 'open')
      .mockImplementationOnce(async (p, flags, mode) => {
        const handle = await realOpen(p, flags, mode);
        const realClose = handle.close.bind(handle);
        handle.close = async () => {
          await realClose();
          fs.unlinkSync(file);
        };
        return handle;
      });
    try {
      const raced = await read('file', filename, query).expect(403);
      expect(raced.body.errorKind).toBe('permission_denied');
      expect(JSON.stringify(raced.body)).not.toContain(query.cwd);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('scoped Files REST with extra workspace directories', () => {
  let root: string;
  let h: ReturnType<typeof setup>;
  let extra: string;
  let extraFile: string;

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'files-scope-extra-')),
    );
    h = setup(root);
    extra = path.join(root, 'notes');
    fs.mkdirSync(extra);
    extraFile = path.join(extra, 'plan.md');
    fs.writeFileSync(extraFile, 'extra plan\n');
    fs.writeFileSync(
      path.join(h.workspaceCwd, '.qwen', 'settings.json'),
      JSON.stringify({ context: { includeDirectories: [extra] } }),
    );
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('serves extra directories in the primary scope but not a worktree scope', async () => {
    const draftScope = {
      cwd: h.workspaceCwd,
      sessionId: 'draft',
      workspaceGeneration: h.generationGuard.id,
    };
    const stat = await h.read('stat', extraFile, draftScope).expect(200);
    expect(stat.body.path).toBe(extraFile.split(path.sep).join('/'));
    const file = await h.read('file', extraFile, draftScope).expect(200);
    expect(file.body.content).toBe('extra plan\n');

    // Worktree isolation: the same absolute extra path is rejected.
    const worktree = await h.read('file', extraFile).expect(400);
    expect(worktree.body.errorKind).toBe('path_outside_workspace');
    expect(worktree.body.content).toBeUndefined();
  });

  it('keeps symlink_escape for a relative symlinked spelling in the primary scope', async () => {
    fs.symlinkSync(extra, path.join(h.workspaceCwd, 'notes-link'), 'junction');
    const draftScope = {
      cwd: h.workspaceCwd,
      sessionId: 'draft',
      workspaceGeneration: h.generationGuard.id,
    };

    const res = await h
      .read('file', path.join('notes-link', 'plan.md'), draftScope)
      .expect(400);
    expect(res.body.errorKind).toBe('symlink_escape');
    expect(res.body.content).toBeUndefined();
  });
});
