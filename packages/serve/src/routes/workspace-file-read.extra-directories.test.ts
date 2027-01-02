/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import { createWorkspaceFileSystemFactory } from '../fs/index.js';
import {
  registerWorkspaceFileReadRoutes,
  registerWorkspaceQualifiedFileReadRoutes,
} from './workspace-file-read.js';
import { registerWorkspaceQualifiedFileWriteRoutes } from './workspace-file-write.js';

describe('qualified file-read routes with extra workspace directories', () => {
  let scratch: string;
  let workspace: string;
  let extra: string;

  // Response paths always use POSIX separators, even on Windows.
  const posix = (p: string) => p.split(path.sep).join('/');

  beforeEach(async () => {
    scratch = await fsp.realpath(
      await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-extra-dirs-')),
    );
    workspace = path.join(scratch, 'ws');
    extra = path.join(scratch, 'notes');
    await fsp.mkdir(workspace);
    await fsp.mkdir(extra);
    await fsp.writeFile(path.join(extra, 'plan.md'), 'extra plan\n');
    await fsp.mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ context: { includeDirectories: [extra] } }),
    );
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  function makeQualifiedApp(
    trusted = true,
    effectiveEnv: NodeJS.ProcessEnv = process.env,
    events: BridgeEvent[] = [],
    ssh: { runtime?: boolean; locals?: boolean } = {},
  ) {
    const baseFactory = createWorkspaceFileSystemFactory({
      boundWorkspaces: [workspace],
      trusted,
      emit: (event) => events.push(event),
    });
    // An SSH marker on an otherwise widening-capable factory: the
    // eligibility terms, not a missing widening method, must be what
    // keeps extra directories out.
    const sshFactory = {
      ...baseFactory,
      sshWorkspace: { host: 'host', directory: workspace },
    } as typeof baseFactory;
    const factory = ssh.runtime ? sshFactory : baseFactory;
    const runtime = {
      workspaceId: 'ws-1',
      workspaceCwd: workspace,
      trusted,
      env: {
        mode: 'runtime-overlay',
        overlayKeys: [],
        effectiveEnv,
      },
      routeFileSystemFactory: factory,
    };
    const entry = {
      workspaceId: 'ws-1',
      workspaceCwd: workspace,
      state: 'active',
      current: { runtime },
      primary: true,
      removable: false,
      internal: false,
    };
    const registry = {
      getEntryByWorkspaceId: (id: string) =>
        id === 'ws-1' ? entry : undefined,
      getEntryByWorkspaceCwd: (cwd: string) =>
        cwd === workspace ? entry : undefined,
      listEntries: () => [entry],
      getEntryByWorkspaceIdOrCwd: () => entry,
      primaryEntry: entry,
    };
    const app = express();
    app.use(express.json());
    // Mirror createServeApp's locals so the legacy primary routes see
    // the same factory, bound workspace, and registry.
    app.locals['fsFactory'] = ssh.locals ? sshFactory : baseFactory;
    app.locals['boundWorkspace'] = workspace;
    app.locals['workspaceRegistry'] = registry;
    registerWorkspaceFileReadRoutes(app, {
      parseClientId: () => undefined,
    });
    registerWorkspaceQualifiedFileReadRoutes(app, {
      workspaceRegistry: registry as never,
      parseClientId: () => undefined,
    });
    registerWorkspaceQualifiedFileWriteRoutes(app, {
      workspaceRegistry: registry as never,
      bridge: {} as never,
      mutate: () => (_req, _res, next) => next(),
      parseClientId: () => undefined,
      safeBody: (req) => req.body as Record<string, unknown>,
    });
    return app;
  }

  it('reads a file in a configured extra directory by absolute path', async () => {
    const app = makeQualifiedApp();
    const target = path.join(extra, 'plan.md');

    const stat = await request(app)
      .get('/workspaces/ws-1/stat')
      .query({ path: target });
    expect(stat.status).toBe(200);
    expect(stat.body).toMatchObject({ kind: 'stat', path: posix(target) });

    const file = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: stat.body.path });
    expect(file.status).toBe(200);
    expect(file.body).toMatchObject({
      path: posix(target),
      content: 'extra plan\n',
    });

    const bytes = await request(app)
      .get('/workspaces/ws-1/file/bytes')
      .query({ path: target });
    expect(bytes.status).toBe(200);
    expect(bytes.body.path).toBe(posix(target));

    const list = await request(app)
      .get('/workspaces/ws-1/list')
      .query({ path: extra });
    expect(list.status).toBe(200);
    expect(list.body.path).toBe(posix(extra));
    expect(list.body.entries).toContainEqual(
      expect.objectContaining({ name: 'plan.md' }),
    );
  });

  it('serves extra directories on the legacy primary routes', async () => {
    const app = makeQualifiedApp();
    const target = path.join(extra, 'plan.md');

    const stat = await request(app).get('/stat').query({ path: target });
    expect(stat.status).toBe(200);
    expect(stat.body).toMatchObject({ kind: 'stat', path: posix(target) });

    const file = await request(app).get('/file').query({ path: target });
    expect(file.status).toBe(200);
    expect(file.body).toMatchObject({
      path: posix(target),
      content: 'extra plan\n',
    });
  });

  it('globs an extra directory named through cwd', async () => {
    await fsp.writeFile(path.join(extra, 'other.md'), 'other\n');
    const app = makeQualifiedApp();

    const res = await request(app)
      .get('/workspaces/ws-1/glob')
      .query({ pattern: '*.md', cwd: extra });
    expect(res.status).toBe(200);
    expect(res.body.matches).toEqual(
      expect.arrayContaining([
        posix(path.join(extra, 'plan.md')),
        posix(path.join(extra, 'other.md')),
      ]),
    );

    const absolutePattern = await request(app)
      .get('/workspaces/ws-1/glob')
      .query({ pattern: posix(path.join(extra, '*.md')) });
    expect(absolutePattern.status).toBe(400);
    expect(absolutePattern.body.errorKind).toBe('parse_error');
  });

  it('reads through a symlinked spelling into an extra directory', async () => {
    await fsp.symlink(extra, path.join(workspace, 'notes-link'), 'dir');
    const events: BridgeEvent[] = [];
    const app = makeQualifiedApp(true, process.env, events);
    const target = path.join(extra, 'plan.md');

    const absolute = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: path.join(workspace, 'notes-link', 'plan.md') });
    expect(absolute.status).toBe(200);
    expect(absolute.body).toMatchObject({
      path: posix(target),
      content: 'extra plan\n',
    });

    const relative = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: path.join('notes-link', 'plan.md') });
    expect(relative.status).toBe(200);
    expect(relative.body.content).toBe('extra plan\n');

    // The discarded base attempt must not audit a denial for a read
    // that the widened retry then serves.
    expect(events.filter((event) => event.type === 'fs.denied')).toEqual([]);
  });

  it('keeps checkout metadata under extra roots off-limits', async () => {
    await fsp.mkdir(path.join(extra, '.git'), { recursive: true });
    await fsp.writeFile(path.join(extra, '.git', 'config'), 'secret\n');
    await fsp.writeFile(path.join(extra, '.qwen-session'), 'secret\n');
    await fsp.mkdir(path.join(workspace, '.git'), { recursive: true });
    await fsp.writeFile(path.join(workspace, '.git', 'config'), 'primary\n');
    const app = makeQualifiedApp();

    const file = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: path.join(extra, '.git', 'config') });
    expect(file.status).toBe(400);
    expect(file.body.errorKind).toBe('path_outside_workspace');
    expect(file.body.content).toBeUndefined();

    const list = await request(app)
      .get('/workspaces/ws-1/list')
      .query({ path: extra, includeIgnored: '1' });
    expect(list.status).toBe(200);
    const names = (list.body.entries as Array<{ name: string }>).map(
      (entry) => entry.name,
    );
    expect(names).toContain('plan.md');
    expect(names).not.toContain('.git');
    expect(names).not.toContain('.qwen-session');

    // Unscoped primary-root behavior is unchanged.
    const primary = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: path.join('.git', 'config') });
    expect(primary.status).toBe(200);
    expect(primary.body.content).toBe('primary\n');
  });

  it('serves a user-scope includeDirectories entry', async () => {
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ context: { includeDirectories: [] } }),
    );
    const qwenHome = path.join(scratch, 'qwen-home');
    await fsp.mkdir(qwenHome);
    await fsp.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({ context: { includeDirectories: [extra] } }),
    );
    vi.stubEnv('QWEN_HOME', qwenHome);
    const app = makeQualifiedApp(true, { ...process.env, QWEN_HOME: qwenHome });

    const res = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: path.join(extra, 'plan.md') });
    expect(res.status).toBe(200);
    expect(res.body.content).toBe('extra plan\n');
  });

  it('still rejects paths outside the primary and extra directories', async () => {
    const outside = path.join(scratch, 'outside.txt');
    await fsp.writeFile(outside, 'secret\n');
    const app = makeQualifiedApp();

    const res = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: outside });
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('path_outside_workspace');
    expect(res.body.content).toBeUndefined();
  });

  it('rejects a symlink in an extra directory that escapes it', async () => {
    const outside = path.join(scratch, 'outside.txt');
    await fsp.writeFile(outside, 'secret\n');
    await fsp.symlink(outside, path.join(extra, 'leak.txt'));
    const app = makeQualifiedApp();

    const res = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: path.join(extra, 'leak.txt') });
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('symlink_escape');
    expect(res.body.content).toBeUndefined();
  });

  it('scoped factory admits absolute extra paths but not absolute primary or metadata paths', async () => {
    await fsp.mkdir(path.join(extra, '.git'), { recursive: true });
    await fsp.writeFile(path.join(extra, '.git', 'config'), 'x\n');
    await fsp.writeFile(path.join(workspace, 'a.txt'), 'a\n');
    const factory = createWorkspaceFileSystemFactory({
      boundWorkspaces: [workspace],
      trusted: true,
      emit: () => {},
    });
    const scoped = factory.forFileScope!(workspace, [extra]).forRequest({
      route: 'GET /workspaces/:workspace/files/stat',
    });

    await expect(
      scoped.resolve(path.join(extra, 'plan.md'), 'stat'),
    ).resolves.toBe(path.join(extra, 'plan.md'));
    await expect(
      scoped.resolve(path.join(workspace, 'a.txt'), 'stat'),
    ).rejects.toMatchObject({ kind: 'path_outside_workspace' });
    await expect(
      scoped.resolve(path.join(extra, '.git', 'config'), 'stat'),
    ).rejects.toMatchObject({ kind: 'path_outside_workspace' });
    await expect(scoped.resolve('a.txt', 'stat')).resolves.toBe(
      path.join(workspace, 'a.txt'),
    );
  });

  it('does not extend the boundary for an untrusted workspace', async () => {
    // A user-scope entry stays visible in merged settings even when the
    // workspace is untrusted, so this pins the trust gate itself rather
    // than the workspace layer being skipped.
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ context: { includeDirectories: [] } }),
    );
    const qwenHome = path.join(scratch, 'qwen-home');
    await fsp.mkdir(qwenHome);
    await fsp.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({ context: { includeDirectories: [extra] } }),
    );
    vi.stubEnv('QWEN_HOME', qwenHome);
    const app = makeQualifiedApp(false, {
      ...process.env,
      QWEN_HOME: qwenHome,
    });

    const res = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: path.join(extra, 'plan.md') });
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('path_outside_workspace');
    expect(res.body.content).toBeUndefined();

    const legacy = await request(app)
      .get('/file')
      .query({ path: path.join(extra, 'plan.md') });
    expect(legacy.status).toBe(400);
    expect(legacy.body.errorKind).toBe('path_outside_workspace');
  });

  it('serves an extra directory that contains the primary root', async () => {
    const shared = path.join(scratch, 'shared');
    await fsp.mkdir(shared);
    await fsp.writeFile(path.join(shared, 'plan.md'), 'shared plan\n');
    await fsp.writeFile(path.join(workspace, 'a.txt'), 'a\n');
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ context: { includeDirectories: [scratch] } }),
    );
    const app = makeQualifiedApp();

    const stat = await request(app)
      .get('/workspaces/ws-1/stat')
      .query({ path: path.join(shared, 'plan.md') });
    expect(stat.status).toBe(200);
    expect(stat.body.path).toBe(posix(path.join(shared, 'plan.md')));

    const file = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: path.join(shared, 'plan.md') });
    expect(file.status).toBe(200);
    expect(file.body.content).toBe('shared plan\n');

    // Primary paths keep their relative response form.
    const primary = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: 'a.txt' });
    expect(primary.status).toBe(200);
    expect(primary.body.path).toBe('a.txt');

    const glob = await request(app)
      .get('/workspaces/ws-1/glob')
      .query({ pattern: 'shared/*.md', cwd: scratch });
    expect(glob.status).toBe(200);
    expect(glob.body.matches).toContain(posix(path.join(shared, 'plan.md')));

    // A match inside the primary root stays workspace-relative even
    // when cwd is the admitted ancestor extra root.
    const primaryGlob = await request(app)
      .get('/workspaces/ws-1/glob')
      .query({ pattern: 'ws/*.txt', cwd: scratch });
    expect(primaryGlob.status).toBe(200);
    expect(primaryGlob.body.matches).toEqual(['a.txt']);

    // Writes stay primary-only even under an ancestor extra root.
    const write = await request(app)
      .post('/workspaces/ws-1/file/write')
      .send({
        path: path.join(shared, 'new.md'),
        content: 'nope\n',
        mode: 'create',
      });
    expect(write.status).toBe(400);
    expect(write.body.errorKind).toBe('path_outside_workspace');
  });

  it('keeps write routes primary-only', async () => {
    const app = makeQualifiedApp();
    const target = path.join(extra, 'new.md');

    const res = await request(app)
      .post('/workspaces/ws-1/file/write')
      .send({ path: target, content: 'nope\n', mode: 'create' });
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('path_outside_workspace');
    await expect(fsp.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('globs through a symlinked spelling into an extra directory', async () => {
    await fsp.symlink(extra, path.join(workspace, 'notes-link'), 'dir');
    await fsp.mkdir(path.join(workspace, 'api'));
    await fsp.writeFile(path.join(workspace, 'api', 'x.md'), 'api\n');
    const events: BridgeEvent[] = [];
    const app = makeQualifiedApp(true, process.env, events);

    const file = await request(app)
      .get('/workspaces/ws-1/glob')
      .query({ pattern: 'notes-link/plan.md' });
    expect(file.status).toBe(200);
    expect(file.body.matches).toEqual([posix(path.join(extra, 'plan.md'))]);

    const dir = await request(app)
      .get('/workspaces/ws-1/glob')
      .query({ pattern: 'notes-link' });
    expect(dir.status).toBe(200);
    expect(dir.body.matches).toEqual([posix(extra)]);

    const nested = await request(app)
      .get('/workspaces/ws-1/glob')
      .query({ pattern: 'notes-link/*.md' });
    expect(nested.status).toBe(200);
    expect(nested.body.matches).toEqual([posix(path.join(extra, 'plan.md'))]);

    // Glob syntax before the symlink does not decide admission: the
    // brace-expanded hit through the link is served like the plain
    // spelling, alongside the primary-root hit.
    const brace = await request(app)
      .get('/workspaces/ws-1/glob')
      .query({ pattern: '{notes-link,api}/*.md' });
    expect(brace.status).toBe(200);
    expect(brace.body.matches).toEqual(
      expect.arrayContaining([posix(path.join(extra, 'plan.md')), 'api/x.md']),
    );
    expect(brace.body.matches).toHaveLength(2);

    // An explicit cwd naming the primary root serves the same
    // symlinked spelling as omitting cwd.
    for (const cwd of ['.', workspace]) {
      const explicit = await request(app)
        .get('/workspaces/ws-1/glob')
        .query({ pattern: 'notes-link/*.md', cwd });
      expect(explicit.status).toBe(200);
      expect(explicit.body.matches).toEqual([
        posix(path.join(extra, 'plan.md')),
      ]);
    }

    // Widening admission does not widen the walk: a cwd-less pattern
    // still searches only the primary root, so the extra directory's
    // own files are not matches unless spelled through the link.
    const primaryOnly = await request(app)
      .get('/workspaces/ws-1/glob')
      .query({ pattern: '*.md' });
    expect(primaryOnly.status).toBe(200);
    expect(primaryOnly.body.matches).toEqual([]);

    // Served reads record no denial.
    expect(events.filter((event) => event.type === 'fs.denied')).toEqual([]);

    // Escape-shaped patterns keep the canonical parse error.
    const escape = await request(app)
      .get('/workspaces/ws-1/glob')
      .query({ pattern: '../**' });
    expect(escape.status).toBe(400);
    expect(escape.body.errorKind).toBe('parse_error');
  });

  it('records exactly one fs.denied for a denied read on a widened workspace', async () => {
    const outside = path.join(scratch, 'outside.txt');
    await fsp.writeFile(outside, 'secret\n');
    await fsp.symlink(outside, path.join(workspace, 'leak.txt'));
    const events: BridgeEvent[] = [];
    const app = makeQualifiedApp(true, process.env, events);
    const denied = () => events.filter((event) => event.type === 'fs.denied');

    // Non-symlink failure on the base attempt.
    const missing = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: 'missing.txt' });
    expect(missing.status).toBe(404);
    expect(missing.body.errorKind).toBe('path_not_found');
    expect(denied()).toHaveLength(1);
    expect(denied()[0]?.data).toMatchObject({
      errorKind: missing.body.errorKind,
    });

    // Symlink escape the widened retry still cannot serve: the final
    // audited attempt is the widened one, and it records one denial.
    events.length = 0;
    const leak = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: 'leak.txt' });
    expect(leak.status).toBe(400);
    expect(leak.body.errorKind).toBe('symlink_escape');
    expect(denied()).toHaveLength(1);
    expect(denied()[0]?.data).toMatchObject({ errorKind: 'symlink_escape' });

    // Symlink escape with no admissible extra directory to widen to:
    // the base attempt is re-run audited, still exactly one denial.
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ context: { includeDirectories: [] } }),
    );
    events.length = 0;
    const unwidened = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: 'leak.txt' });
    expect(unwidened.status).toBe(400);
    expect(unwidened.body.errorKind).toBe('symlink_escape');
    expect(denied()).toHaveLength(1);
    expect(denied()[0]?.data).toMatchObject({ errorKind: 'symlink_escape' });
  });

  it('does not extend the boundary for an SSH workspace', async () => {
    const target = path.join(extra, 'plan.md');

    // SSH marker on the runtime factory blocks the qualified route,
    // and the legacy route through its runtime term.
    const runtimeSsh = makeQualifiedApp(true, process.env, [], {
      runtime: true,
    });
    const qualified = await request(runtimeSsh)
      .get('/workspaces/ws-1/file')
      .query({ path: target });
    expect(qualified.status).toBe(400);
    expect(qualified.body.errorKind).toBe('path_outside_workspace');
    expect(qualified.body.content).toBeUndefined();

    const legacyViaRuntime = await request(runtimeSsh)
      .get('/file')
      .query({ path: target });
    expect(legacyViaRuntime.status).toBe(400);
    expect(legacyViaRuntime.body.errorKind).toBe('path_outside_workspace');

    // SSH marker only on the legacy locals factory blocks the legacy
    // route through its factory term.
    const localsSsh = makeQualifiedApp(true, process.env, [], {
      locals: true,
    });
    const legacyViaFactory = await request(localsSsh)
      .get('/file')
      .query({ path: target });
    expect(legacyViaFactory.status).toBe(400);
    expect(legacyViaFactory.body.errorKind).toBe('path_outside_workspace');
    expect(legacyViaFactory.body.content).toBeUndefined();
  });
});
