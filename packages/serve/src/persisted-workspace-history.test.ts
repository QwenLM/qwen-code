/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionAttachmentStore } from '@qwen-code/acp-bridge/sessionAttachments';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { stableSessionArtifactId } from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionTranscriptReader } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import * as historyReplay from './support/acp-integration/session/history-replay-page.js';
import * as trust from './support/config/daemon-trust-policy.js';
import { SessionNotFoundError } from './acp-session-bridge.js';
import { registerSessionRoutes } from './routes/session.js';
import {
  createApp,
  createMockRegistry,
  makeRuntime,
} from './routes/workspace-management-test-fixtures.js';
import { sendBridgeError } from './server/error-response.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';
import {
  SESSION_ATTACHMENTS_ROOT_ENV,
  defaultSessionAttachmentsRoot,
  sessionAttachmentsRoots,
} from './session-attachments-root.js';
import {
  createHistoryResolver,
  hasWorkspacePathConflict,
} from './persisted-workspace-history.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import {
  WorkspaceRegistrationStore,
  workspaceRegistrationId,
} from './workspace-registration-store.js';

let root: string;
let cwd: string;
let chats: string;
let prefix: string;
let store: WorkspaceRegistrationStore;
let app: express.Application;
let busy: boolean;
let trusted: boolean;
const first = randomUUID();
const second = randomUUID();
const third = randomUUID();
const getHistory = (route: string) => request(app).get(prefix + route);

function write(id: string, archived = false, owner = cwd) {
  const dir = archived ? path.join(chats, 'archive') : chats;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + '.jsonl');
  let parentUuid: string | null = null;
  for (const text of ['hello ' + id, 'second prompt']) {
    const uuid = randomUUID();
    fs.appendFileSync(
      file,
      JSON.stringify({
        uuid,
        parentUuid,
        sessionId: id,
        cwd: owner,
        timestamp: '2026-12-01T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text }] },
      }) + '\n',
    );
    parentUuid = uuid;
  }
  return file;
}

function install(runtimeBaseDir = root) {
  const primary = {
    workspaceId: 'primary',
    workspaceCwd: store.primaryWorkspace,
    primary: true,
    trusted: true,
    sessionRuntimeBaseDir: root,
    bridge: {
      getSessionSummary(id: string) {
        throw new SessionNotFoundError(id);
      },
    },
  } as unknown as WorkspaceRuntime;
  const registry = createWorkspaceRegistry([primary]);
  const coordinator = new SessionArchiveCoordinator();
  const id = workspaceRegistrationId(cwd);
  prefix = '/workspaces/' + id;
  app = express();
  app.use(express.json());
  registerSessionRoutes(app, {
    boundWorkspace: primary.workspaceCwd,
    bridge: primary.bridge,
    workspaceRegistry: registry,
    resolveHistory: createHistoryResolver(
      { runtimeBaseDir, skippedRegistrations: new Map([[id, cwd]]) },
      store,
      registry,
      () => busy,
    ),
    archiveCoordinator: coordinator,
    mutate: () => (_req, _res, next) => next(),
    sendBridgeError,
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
  });
  return { registry, coordinator };
}

beforeEach(async () => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'serve-history-')),
  );
  vi.stubEnv('QWEN_RUNTIME_DIR', root);
  cwd = path.join(root, 'repo-one');
  chats = path.join(new Storage(cwd, root).getProjectDir(), 'chats');
  store = new WorkspaceRegistrationStore(path.join(root, 'primary'), root);
  fs.mkdirSync(store.primaryWorkspace);
  fs.mkdirSync(cwd);
  await store.add(cwd, undefined, 256, undefined, root);
  fs.rmdirSync(cwd);
  busy = false;
  trusted = true;
  vi.spyOn(trust, 'readDaemonTrustPolicySnapshot').mockImplementation(
    async () => ({
      revision: 'test',
      folderTrustEnabled: !trusted,
      ideTrust: undefined,
      trustedFolders: {},
    }),
  );
  install();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

it('reads only persisted history, preserving pins, cursors and turn anchors', async () => {
  const file = write(first);
  fs.utimesSync(file, 1, 1);
  write(second);
  write(third, true);
  await new SessionOrganizationService(cwd).updateSessionOrganization(first, {
    isPinned: true,
  });
  const git = vi.spyOn(GitWorktreeService.prototype, 'getRepoTopLevel');
  const before = fs.readdirSync(chats, { recursive: true });
  const page = await getHistory('/sessions')
    .query({ view: 'organized', size: 1 })
    .expect(200);
  expect(page.body.sessions).toMatchObject([
    { sessionId: first, isPinned: true, workspaceCwd: cwd },
  ]);
  expect(page.body.nextCursor).toBeTruthy();
  const next = await getHistory('/sessions')
    .query({ view: 'organized', size: 1, cursor: page.body.nextCursor })
    .expect(200);
  expect(next.body.sessions).toMatchObject([{ sessionId: second }]);
  await getHistory('/sessions')
    .query({ view: 'organized', size: 1 })
    .set('If-None-Match', page.headers['etag'])
    .expect(304);
  const archive = await getHistory('/sessions?archiveState=archived').expect(
    200,
  );
  expect(archive.body.sessions).toMatchObject([
    { sessionId: third, isArchived: true },
  ]);
  const search = await getHistory('/sessions/search?q=hello').expect(200);
  expect(search.body.results).toHaveLength(2);
  expect(JSON.stringify(search.body)).not.toContain(third);
  const session = `/session/${first}`;
  const index = await getHistory(session + '/turn-index').expect(200);
  expect(index.body.totalTurns).toBe(2);
  const anchor = await getHistory(session + '/transcript')
    .query({
      atRecordId: index.body.turns[1].turnId,
      snapshot: index.body.snapshot,
    })
    .expect(200);
  expect(JSON.stringify(anchor.body.events)).toContain('second prompt');
  const one = await getHistory(session + '/transcript?limit=1').expect(200);
  expect(one.body.nextCursor).toBeTruthy();
  const readNext = () =>
    getHistory(session + '/transcript').query({ cursor: one.body.nextCursor });
  expect(JSON.stringify((await readNext().expect(200)).body.events)).toContain(
    'second prompt',
  );
  expect(fs.readdirSync(chats, { recursive: true })).toEqual(before);
  fs.renameSync(file, path.join(chats, 'archive', path.basename(file)));
  expect((await readNext()).status).toBeGreaterThanOrEqual(400);
  const stale = await getHistory(session + '/turn-index').query({
    snapshot: index.body.snapshot,
  });
  expect(stale.status).toBeGreaterThanOrEqual(400);
  expect(git).not.toHaveBeenCalled();
  expect(fs.existsSync(cwd)).toBe(false);
});

it('reads worktree history without probing the missing checkout', async () => {
  const tree = path.join(cwd, '.qwen', 'worktrees', 'feature');
  write(first);
  write(second, false, tree);
  write(third, true, tree);
  const git = vi.spyOn(GitWorktreeService.prototype, 'getRepoTopLevel');
  for (const query of ['', '?view=organized', '/search?q=hello']) {
    const { body } = await request(app)
      .get(prefix + '/sessions' + query)
      .expect(200);
    expect(JSON.stringify(body)).toContain(first);
    expect(JSON.stringify(body)).toContain(second);
    expect(JSON.stringify(body)).not.toContain(third);
  }
  const archived = await request(app)
    .get(prefix + '/sessions?archiveState=archived')
    .expect(200);
  expect(archived.body.sessions).toMatchObject([{ sessionId: third }]);
  for (const action of ['transcript', 'turn-index']) {
    await request(app)
      .get(prefix + '/session/' + second + '/' + action)
      .expect(200);
    await request(app)
      .get(prefix + '/session/' + third + '/' + action)
      .expect(409);
  }
  expect(git).not.toHaveBeenCalled();
  expect(fs.existsSync(cwd)).toBe(false);
});

it('excludes conflicts before applying page or search limits', async () => {
  const older = write(first);
  fs.utimesSync(older, 1, 1);
  const newer = write(second);
  fs.utimesSync(newer, 2, 2);
  write(third);
  write(third, true);
  const foreign = randomUUID();
  write(foreign, false, cwd.replace('repo-one', 'repo_one'));
  const list = prefix + '/sessions';
  for (const view of [{}, { view: 'organized' }, { sortBy: 'createdAt' }]) {
    const page = await request(app)
      .get(list)
      .query({ ...view, size: 1 })
      .expect(200);
    expect(page.body.sessions).toHaveLength(1);
    const visible = page.body.sessions[0].sessionId;
    expect([first, second]).toContain(visible);
    expect(page.body.nextCursor).toBeTruthy();
    expect(JSON.stringify(page.body)).not.toContain(third);
    const next = await request(app)
      .get(list)
      .query({ ...view, size: 1, cursor: page.body.nextCursor })
      .expect(200);
    expect(next.body.sessions).toMatchObject([
      { sessionId: visible === first ? second : first },
    ]);
    expect(next.body.nextCursor).toBeUndefined();
  }
  const search = await request(app)
    .get(list + '/search?q=hello&maxResults=1')
    .expect(200);
  expect(search.body.results).toMatchObject([
    { session: { sessionId: second } },
  ]);
  const wrongFile = write(randomUUID());
  fs.writeFileSync(
    wrongFile,
    fs
      .readFileSync(wrongFile, 'utf8')
      .replaceAll(path.basename(wrongFile, '.jsonl'), first)
      .replace('hello', 'misattributed'),
  );
  const mis = await getHistory('/sessions/search?q=misattributed').expect(200);
  expect(mis.body.results).toEqual([]);
  const arch = await getHistory('/sessions?archiveState=archived').expect(200);
  expect(arch.body.sessions).toEqual([]);
  await getHistory(`/session/${third}/transcript`).expect(409);
});

function enforceCaseSensitiveChatLstat() {
  const realLstat = fs.lstatSync;
  vi.spyOn(fs, 'lstatSync').mockImplementation(((
    target: fs.PathLike,
    options?: fs.StatSyncOptions,
  ) => {
    const file = String(target);
    const dir = path.dirname(file);
    if (
      file.endsWith('.jsonl') &&
      file.startsWith(chats + path.sep) &&
      fs.existsSync(dir) &&
      !fs.readdirSync(dir).includes(path.basename(file))
    ) {
      if (options?.throwIfNoEntry === false) return undefined;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
    return realLstat(target, options as never);
  }) as typeof fs.lstatSync);
}

it('excludes case-differing active and archived duplicates across catalog and direct reads', async () => {
  enforceCaseSensitiveChatLstat();
  fs.utimesSync(write(first), 1, 1);
  fs.utimesSync(write(second), 2, 2);
  write(second.toUpperCase(), true);
  const active = await getHistory('/sessions?size=1').expect(200);
  expect(active.body.sessions).toMatchObject([{ sessionId: first }]);
  expect(active.body.nextCursor).toBeUndefined();
  const archived = await getHistory('/sessions?archiveState=archived').expect(
    200,
  );
  expect(archived.body.sessions).toEqual([]);
  const search = await getHistory(
    '/sessions/search?q=hello&maxResults=1',
  ).expect(200);
  expect(search.body.results).toMatchObject([
    { session: { sessionId: first } },
  ]);
  for (const id of [second, second.toUpperCase()]) {
    for (const resource of ['transcript', 'turn-index', 'context', 'goal']) {
      const res = await getHistory(`/session/${id}/${resource}`).expect(409);
      expect(res.body.code).toBe('session_conflict');
    }
  }
});

it('keeps directory scans constant as the catalog grows and refreshes before returning', async () => {
  enforceCaseSensitiveChatLstat();
  const project = path.dirname(chats);
  const readdir = vi.spyOn(fs.promises, 'readdir');
  const count = async (route: string) => {
    readdir.mockClear();
    const res = await getHistory(route).expect(200);
    const scans = readdir.mock.calls.filter(([dir]) =>
      String(dir).startsWith(project),
    ).length;
    return { body: res.body, scans };
  };
  fs.utimesSync(write(first), 1, 1);
  fs.utimesSync(write(second), 100, 100);
  write(second.toUpperCase(), true);
  const small = await count('/sessions?size=1');
  const smallOrg = await count('/sessions?view=organized&size=1');
  expect(small.body.sessions).toMatchObject([{ sessionId: first }]);
  expect(smallOrg.body.sessions).toMatchObject([{ sessionId: first }]);
  for (let i = 0; i < 10; i++)
    fs.utimesSync(write(randomUUID()), 10 + i, 10 + i);
  const large = await count('/sessions?size=1');
  const largeOrg = await count('/sessions?view=organized&size=1');
  expect(large.scans).toBeLessThanOrEqual(small.scans);
  expect(largeOrg.scans).toBeLessThanOrEqual(smallOrg.scans);
  expect(large.body.sessions).toHaveLength(1);
  expect(large.body.sessions[0].sessionId).not.toBe(second);
  expect(largeOrg.body.sessions[0].sessionId).not.toBe(second);
  write(third.toUpperCase(), true);
  const origList = SessionService.prototype.listSessions;
  const spy = vi
    .spyOn(SessionService.prototype, 'listSessions')
    .mockImplementationOnce(async function (this: SessionService, ...args) {
      const result = await origList.apply(this, args);
      write(third);
      return result;
    });
  const refreshed = await getHistory('/sessions?archiveState=archived').expect(
    200,
  );
  expect(spy).toHaveBeenCalledOnce();
  expect(refreshed.body.sessions).toEqual([]);
});

it('reads a hyphenated uppercase v4 UUID across catalog, transcript continuation and turn-index', async () => {
  enforceCaseSensitiveChatLstat();
  const upper = randomUUID().toUpperCase();
  const file = write(upper);
  const list = await getHistory('/sessions').expect(200);
  expect(list.body.sessions).toMatchObject([{ sessionId: upper }]);
  const base = '/session/' + upper;
  const index = await getHistory(base + '/turn-index').expect(200);
  expect(index.body.totalTurns).toBe(2);
  const page = await getHistory(base + '/transcript?limit=1').expect(200);
  expect(JSON.stringify(page.body.events)).toContain('hello ' + upper);
  expect(page.body.nextCursor).toBeTruthy();
  const next = await getHistory(base + '/transcript')
    .query({ cursor: page.body.nextCursor })
    .expect(200);
  expect(JSON.stringify(next.body.events)).toContain('second prompt');
  const anchor = await getHistory(base + '/transcript')
    .query({
      atRecordId: index.body.turns[1].turnId,
      snapshot: index.body.snapshot,
    })
    .expect(200);
  expect(JSON.stringify(anchor.body.events)).toContain('second prompt');
  fs.mkdirSync(path.join(chats, 'archive'), { recursive: true });
  fs.renameSync(file, path.join(chats, 'archive', path.basename(file)));
  const moved = await getHistory(base + '/transcript').expect(409);
  expect(moved.body.code).toBe('session_archived');
});

it('accepts the saved ID and exact canonical cwd on both catalog routes', async () => {
  write(first);
  for (const selector of [
    workspaceRegistrationId(cwd),
    encodeURIComponent(cwd),
  ]) {
    for (const base of ['/workspace/', '/workspaces/']) {
      const list = base + selector + '/sessions';
      await request(app).get(list).expect(200);
      const { body } = await request(app)
        .get(list + '/search?q=hello')
        .expect(200);
      expect(body.results).toMatchObject([{ session: { sessionId: first } }]);
    }
  }
  const target = '/workspaces/' + encodeURIComponent(cwd);
  await request(app).get(`${target}/session/${first}/transcript`).expect(200);
  await request(app).get(`${target}/session/${first}/turn-index`).expect(200);
  trusted = false;
  await request(app)
    .get(target + '/sessions')
    .expect(403);
});

it('backfills legacy registration evidence only on a verified live persist', async () => {
  const id = workspaceRegistrationId(cwd);
  await store.removeById(id);
  await store.add(cwd, 'Original');
  const register = (runtimeRoot: string) => {
    const { app: manage } = createApp({
      workspaceRegistry: createMockRegistry([
        makeRuntime(cwd, {
          workspaceId: id,
          sessionRuntimeBaseDir: runtimeRoot,
        }),
      ]),
      workspaceRegistrationStore: store,
      historyRoot: root,
    });
    return request(manage)
      .post('/workspaces')
      .send({ cwd, persist: true, displayName: 'Changed' });
  };
  await register(root).expect(400);
  fs.mkdirSync(cwd);
  trusted = false;
  await register(root).expect(200);
  trusted = true;
  await register(store.primaryWorkspace).expect(200);
  expect((await store.read()).historyBindings).toBeUndefined();
  await register(root).expect(200);
  const snapshot = await store.read();
  expect(snapshot.historyBindings?.[id]).toBeTruthy();
  expect(snapshot.displayNames?.[id]).toBe('Original');
  await store.add(cwd, undefined, 256, undefined, store.primaryWorkspace);
  expect((await store.read()).historyBindings).toEqual(
    snapshot.historyBindings,
  );
  fs.rmdirSync(cwd);
  write(first);
  install();
  await getHistory('/sessions').expect(200);
});

it('keeps workflow metadata only for trusted history and always strips skill bodies', async () => {
  write(first);
  const commands = [{ name: 'workflows', description: 'Manage workflows' }];
  vi.spyOn(historyReplay, 'replayTranscriptRecordPage').mockResolvedValue({
    updates: [
      {
        sessionUpdate: 'available_commands_update',
        availableCommands: commands,
        _meta: { availableSkillDetails: [{ name: 'review', body: 'private' }] },
      },
    ],
    hasMore: false,
    startTime: '2026-12-01T00:00:00.000Z',
    lastUpdated: '2026-12-01T00:00:01.000Z',
  });
  const route = `/session/${first}/transcript`;
  const page = await getHistory(route).expect(200);
  expect(page.body.events[0].data.availableCommands).toEqual(commands);
  expect(page.text).not.toContain('availableSkillDetails');
  expect(page.text).not.toContain('private');
  trusted = false;
  await getHistory(route)
    .set('If-None-Match', page.headers['etag'])
    .expect(403);
});

it('rejects live-only history requests without exposing workspace paths', async () => {
  const result = await getHistory('/sessions?liveOnly=1').expect(400);
  expect(result.body.code).toBe('workspace_mismatch');
  expect(result.body).not.toHaveProperty('boundWorkspace');
  expect(result.body).not.toHaveProperty('requestedWorkspace');
  expect(result.body.error).not.toContain(store.primaryWorkspace);
});

it('denies live, execution, alias and non-history routes', async () => {
  write(first);
  for (const route of [
    prefix + '/sessions/live-state',
    prefix + '/session-info',
    '/workspaces/' + encodeURIComponent(cwd + '/.') + '/sessions',
    '/workspace/' + encodeURIComponent(cwd + '-unknown') + '/sessions',
    '/workspaces/' + encodeURIComponent(cwd) + '/sessions/live-state',
    '/workspaces/0123456789abcdef/sessions',
  ]) {
    const result = await request(app).get(route).expect(400);
    expect(result.body.code).toBe('workspace_mismatch');
  }
  await request(app)
    .post(prefix + '/sessions/delete')
    .send({ sessionIds: [first] })
    .expect(400);
  expect(fs.existsSync(cwd)).toBe(false);
});

it('rejects revoked trust, pending registration, reappearance and forgotten registration', async () => {
  write(first);
  const list = () => request(app).get(prefix + '/sessions');
  trusted = false;
  await list().expect(403);
  trusted = true;
  busy = true;
  await list().expect(400);
  busy = false;
  fs.mkdirSync(cwd);
  await list().expect(400);
  fs.rmdirSync(cwd);
  fs.symlinkSync(store.primaryWorkspace, cwd, 'junction');
  await list().expect(400);
  fs.unlinkSync(cwd);
  await store.removeById(workspaceRegistrationId(cwd));
  await list().expect(400);
  await store.add(cwd);
  await list().expect(400);
});

it('refuses a different runtime root, recreated root inode, nested workspaces and redirected storage', async () => {
  const file = write(first);
  const other = cwd.replace('repo-one', 'repo_one');
  const list = () => request(app).get(prefix + '/sessions');
  install(store.primaryWorkspace);
  await list().expect(400);
  const { registry } = install();
  const nested = path.join(cwd, 'nested');
  registry.add(
    makeRuntime(nested, {
      workspaceId: workspaceRegistrationId(nested),
      sessionRuntimeBaseDir: root,
      bridge: registry.primary.bridge,
    }),
  );
  await list().expect(400);
  install();
  await store.add(other);
  await list().expect(400);
  await store.removeById(workspaceRegistrationId(other));
  fs.symlinkSync(file, path.join(chats, second + '.jsonl'));
  await list().expect(400);
  fs.unlinkSync(path.join(chats, second + '.jsonl'));

  const runtimeDir = path.join(root, 'recreated-runtime');
  fs.mkdirSync(runtimeDir);
  await store.removeById(workspaceRegistrationId(cwd));
  fs.mkdirSync(cwd);
  await store.add(cwd, undefined, 256, undefined, runtimeDir);
  fs.rmdirSync(cwd);
  install(runtimeDir);
  await list().expect(200);
  fs.renameSync(runtimeDir, runtimeDir + '-old');
  fs.mkdirSync(runtimeDir);
  await list().expect(400);
});

it.skipIf(process.platform === 'win32')(
  'rejects a missing checkout whose ancestor directory was replaced by a symlink',
  async () => {
    const parent = path.join(root, 'parent');
    const sibling = path.join(root, 'sibling');
    const leaf = path.join(parent, 'leaf');
    fs.mkdirSync(leaf, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    await store.add(leaf, undefined, 256, undefined, root);
    fs.rmSync(parent, { recursive: true, force: true });
    fs.symlinkSync(sibling, parent);
    const saved = cwd;
    cwd = leaf;
    try {
      install();
      const result = await getHistory('/sessions').expect(400);
      expect(result.body.code).toBe('workspace_mismatch');
    } finally {
      cwd = saved;
    }
  },
);

it('maps post-read history revalidation failures to 403 and 400 on catalog and transcript routes', async () => {
  write(first);
  write(second, true);
  const svc = SessionService.prototype;
  const rdr = SessionTranscriptReader.prototype;
  const check = async (
    target: object,
    key: string,
    route: string,
    mutate = () => (trusted = false),
    status = 403,
    code = 'untrusted_workspace',
  ) => {
    trusted = true;
    busy = false;
    const orig = (target as Record<string, (...a: unknown[]) => unknown>)[key]!;
    vi.spyOn(target as never, key as never).mockImplementationOnce(
      async function (this: unknown, ...args: unknown[]) {
        const result = await orig.apply(this, args);
        mutate();
        return result;
      } as never,
    );
    const res = await request(app).get(prefix + route);
    expect(res.status).toBe(status);
    expect(res.body.code).toBe(code);
  };
  await check(svc, 'listSessions', '/sessions');
  const markBusy = () => (busy = true);
  await check(
    svc,
    'listSessions',
    '/sessions?archiveState=archived',
    markBusy,
    400,
    'workspace_mismatch',
  );
  await check(svc, 'searchSessionContent', '/sessions/search?q=hello');
  await check(
    historyReplay,
    'replayTranscriptRecordPage',
    `/session/${first}/transcript`,
  );
  await check(rdr, 'readTurnIndexPage', `/session/${first}/turn-index`);
});

it('rejects a foreign head even when its storage folder collides', async () => {
  const other = cwd.replace('repo-one', 'repo_one');
  write(first, false, other);
  await getHistory(`/session/${first}/transcript`).expect(404);
  const search = await getHistory('/sessions/search?q=hello').expect(200);
  expect(search.body.results).toEqual([]);
});

it('matches Windows workspace paths regardless of case without blocking siblings', () => {
  vi.spyOn(os, 'platform').mockReturnValue('win32');
  expect(hasWorkspacePathConflict('C:\\Repo', 'c:\\repo')).toBe(true);
  expect(hasWorkspacePathConflict('C:\\Repo', 'c:\\repo2')).toBe(false);
});

it.each(['active', 'archived'])(
  'reads %s session details without modifying storage',
  async (state) => {
    const archived = state === 'archived';
    const id = archived ? first.toUpperCase() : first;
    const owner = archived ? path.join(cwd, '.qwen', 'worktrees', 'one') : cwd;
    const file = write(id, archived, owner);
    const timestamp = '2026-12-01T00:00:02.000Z';
    const url = 'https://example.com/note';
    const artifactId = stableSessionArtifactId(id, 'url:' + url);
    const last = JSON.parse(
      fs.readFileSync(file, 'utf8').trim().split('\n').at(-1)!,
    ) as { uuid: string };
    let parentUuid = last.uuid;
    const append = (subtype: string, systemPayload: object) => {
      const uuid = randomUUID();
      fs.appendFileSync(
        file,
        JSON.stringify({
          uuid,
          parentUuid,
          sessionId: id,
          cwd: owner,
          timestamp,
          type: 'system',
          subtype,
          systemPayload,
        }) + '\n',
      );
      parentUuid = uuid;
    };
    append('session_model', { modelId: 'saved-model', authType: 'openai' });
    append('session_approval_mode', { mode: 'yolo' });
    const snapshot = {
      v: 2,
      goal: {
        goalId: 'goal-1',
        revision: 2,
        objective: 'Review saved note',
        status: 'paused',
        evidenceCursor: { recordId: parentUuid },
        turnCount: 3,
        activeTimeMs: 12_000,
        tokensUsed: 1_500,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_060_000,
      },
      activity: 'idle',
    };
    append('goal_state', { v: 2, cause: 'pause', snapshot });
    append('session_artifact_snapshot', {
      v: 2,
      sessionId: id,
      sequence: 1,
      recordedAt: timestamp,
      artifacts: [
        {
          id: artifactId,
          title: 'Saved note',
          kind: 'link',
          storage: 'external_url',
          url,
          source: 'client',
          status: 'available',
          retention: 'restorable',
          clientRetained: false,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ],
      tombstonedIds: [],
      stickyEphemeralIds: [],
    });
    const files = fs.readdirSync(chats, { recursive: true });
    const bytes = fs.readFileSync(file);
    const target = archived ? '/workspaces/' + encodeURIComponent(cwd) : prefix;
    const session = target + '/session/' + first;
    const get = (resource: string) =>
      request(app)
        .get(session + '/' + resource)
        .expect(200)
        .expect('Cache-Control', 'no-store');
    expect((await get('context')).body).toEqual({
      v: 1,
      source: 'persisted',
      sessionId: first,
      workspaceCwd: cwd,
      persisted: { modelId: 'saved-model', approvalMode: 'yolo' },
    });
    expect((await get('goal')).body).toEqual({ source: 'persisted', snapshot });
    expect((await get('artifact-library')).body).toMatchObject({
      v: 1,
      artifacts: [{ id: artifactId, title: 'Saved note', url }],
      session: { archiveState: state },
    });
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(fs.readdirSync(chats, { recursive: true })).toEqual(files);
    expect(fs.existsSync(cwd)).toBe(false);
  },
);

it.each(['context', 'goal', 'artifact-library'])(
  'guards %s against archive transitions, live owners and conflicting copies',
  async (resource) => {
    write(first);
    const { registry, coordinator } = install();
    const get = () =>
      request(app).get(prefix + '/session/' + first + '/' + resource);
    await coordinator.runExclusiveMany([first.toUpperCase()], async () => {
      expect((await get().expect(409)).body.code).toBe('session_archiving');
    });
    const owner = vi
      .spyOn(registry, 'resolveLiveSessionOwner')
      .mockReturnValue({
        kind: 'found',
        runtime: registry.primary,
      });
    const conflict = await get().expect(409);
    expect(conflict.body.code).toBe('session_workspace_conflict');
    expect(conflict.text).not.toContain(cwd);
    expect(conflict.text).not.toContain(registry.primary.workspaceCwd);
    expect(conflict.body).not.toHaveProperty('workspaceCwd');
    expect(conflict.body).not.toHaveProperty('liveWorkspaceCwd');
    owner.mockRestore();
    write(first, true);
    expect((await get().expect(409)).body.code).toBe('session_conflict');
    trusted = false;
    await get().expect(403);
  },
);

it('discards archived details when the active archive generation changes', async () => {
  write(first, true);
  const file = path.join(chats, first + '.jsonl');
  const read = vi
    .spyOn(SessionService.prototype, 'readPersistedSessionContext')
    .mockImplementationOnce(async () => {
      fs.writeFileSync(file + '.archive-generation', randomUUID());
      return { modelId: 'stale-model' };
    });
  const result = await getHistory(`/session/${first}/context`).expect(409);
  expect(read).toHaveBeenCalledOnce();
  expect(result.text).not.toContain('stale-model');
});

it('returns aliases to the online resolver when a skipped workspace is restored', async () => {
  write(first);
  const { registry } = install();
  const alias = '/workspaces/' + encodeURIComponent(cwd + '/.');
  const get = () => request(app).get(alias + '/session/' + first + '/context');
  await get().expect(400);
  fs.mkdirSync(cwd);
  registry.add(
    makeRuntime(cwd, {
      workspaceId: workspaceRegistrationId(cwd),
      sessionRuntimeBaseDir: root,
      bridge: registry.primary.bridge,
    }),
  );
  await get().expect(200);
});

it('accepts the original case of a legacy compact ID from the catalog', async () => {
  const id = 'ABCDEF0123456789ABCDEF0123456789';
  write(id);
  const list = await getHistory('/sessions').expect(200);
  expect(list.body.sessions[0].sessionId).toBe(id);
  await getHistory(`/session/${id}/context`).expect(200);
});

it('rechecks trust after reading persisted context', async () => {
  write(first);
  vi.spyOn(
    SessionService.prototype,
    'readPersistedSessionContext',
  ).mockImplementationOnce(async () => {
    trusted = false;
    return { modelId: 'stale-model' };
  });
  const result = await getHistory(`/session/${first}/context`).expect(403);
  expect(result.text).not.toContain('stale-model');
});

it('does not authorize artifact removal or workspace-wide collection access', async () => {
  write(first);
  await request(app)
    .delete(`${prefix}/session/${first}/artifact-library/note`)
    .expect(400);
  const collection = prefix + '/artifact-library';
  await request(app).get(collection).expect(400);
  await request(app)
    .post(collection + '/query')
    .send({ sessionIds: [first] })
    .expect(400);
  await request(app)
    .post(collection + '/delete')
    .send({ artifacts: [{ sessionId: first, artifactId: 'note' }] })
    .expect(400);
});

it.each(['active', 'archived'])(
  'reads %s attachments by workspace ID and cwd across a storage root change',
  async (state) => {
    vi.stubEnv(SESSION_ATTACHMENTS_ROOT_ENV, undefined);
    const archived = state === 'archived';
    const storedId = archived ? first.toUpperCase() : first;
    write(storedId, archived);
    const original = defaultSessionAttachmentsRoot(cwd, root);
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const image = await new SessionAttachmentStore(
      original,
      storedId,
    ).putAttachment(bytes, 'image/png', 'diagram.png');
    const byId = prefix + '/session/' + first + '/attachments';
    const initial = await request(app)
      .get(byId)
      .expect(200)
      .expect('Cache-Control', 'no-store');
    expect(initial.body).toEqual({ source: 'persisted', attachments: [image] });

    const externalUploads = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'serve-history-uploads-')),
    );
    try {
      vi.stubEnv(SESSION_ATTACHMENTS_ROOT_ENV, externalUploads);
      const configured = sessionAttachmentsRoots(cwd, root).root;
      const note = await new SessionAttachmentStore(
        configured,
        first,
      ).putAttachment(Buffer.from('new note'), 'text/plain', 'note.txt');
      const byPath = `/workspaces/${encodeURIComponent(cwd)}/session/${first}/attachments`;
      const list = await request(app).get(byPath).expect(200);
      expect(list.body.attachments).toHaveLength(2);
      expect(list.body.attachments).toEqual(
        expect.arrayContaining([image, note]),
      );
      await request(app)
        .get(byPath + '/note.txt')
        .expect(200, 'new note');
      const legacy = await request(app)
        .get(byId + '/diagram.png')
        .expect(200)
        .expect('Content-Type', 'image/png')
        .expect('Content-Length', String(bytes.length))
        .expect('Content-Disposition', 'attachment')
        .expect('X-Content-Type-Options', 'nosniff')
        .expect('Cache-Control', 'no-store');
      expect(legacy.body).toEqual(bytes);
      expect(fs.existsSync(cwd)).toBe(false);
    } finally {
      fs.rmSync(externalUploads, { recursive: true, force: true });
    }
  },
);

it('does not create missing attachment roots for lists or downloads', async () => {
  write(first, true);
  const configured = path.join(root, 'uploads');
  vi.stubEnv(SESSION_ATTACHMENTS_ROOT_ENV, configured);
  const fallback = defaultSessionAttachmentsRoot(cwd, root);
  const route = `/session/${first}/attachments`;
  const list = await getHistory(route).expect(200);
  expect(list.body).toEqual({ source: 'persisted', attachments: [] });
  await getHistory(route + '/missing.txt').expect(404);
  expect(fs.existsSync(configured)).toBe(false);
  expect(fs.existsSync(fallback)).toBe(false);
});

it('rejects a redirected attachment root without revealing paths or fallback data', async () => {
  write(first);
  const configured = path.join(root, 'uploads');
  vi.stubEnv(SESSION_ATTACHMENTS_ROOT_ENV, configured);
  const fallback = defaultSessionAttachmentsRoot(cwd, root);
  await new SessionAttachmentStore(fallback, first).putAttachment(
    Buffer.from('private note'),
    'text/plain',
    'note.txt',
  );
  fs.symlinkSync(store.primaryWorkspace, configured, 'junction');
  const route = `/session/${first}/attachments`;
  for (const suffix of ['', '/note.txt']) {
    const result = await getHistory(route + suffix).expect(409);
    expect(result.body.code).toBe('session_storage_conflict');
    expect(result.text).not.toContain(root);
    expect(result.text).not.toContain('private note');
  }
});

it('checks transcript ownership and rechecks live owners before sending attachment bytes', async () => {
  vi.stubEnv(SESSION_ATTACHMENTS_ROOT_ENV, undefined);
  const foreign = write(first, false, cwd.replace('repo-one', 'repo_one'));
  const attachments = defaultSessionAttachmentsRoot(cwd, root);
  await new SessionAttachmentStore(attachments, first).putAttachment(
    Buffer.from('private note'),
    'text/plain',
    'note.txt',
  );
  const route = `/session/${first}/attachments`;
  await getHistory(route).expect(404);
  await getHistory(route + '/note.txt').expect(404);

  fs.unlinkSync(foreign);
  write(first);
  const { registry } = install();
  vi.spyOn(registry, 'resolveLiveSessionOwner')
    .mockReturnValueOnce({ kind: 'not_found' })
    .mockReturnValue({ kind: 'found', runtime: registry.primary });
  const result = await getHistory(route + '/note.txt').expect(409);
  expect(result.body.code).toBe('session_workspace_conflict');
  expect(result.text).not.toContain('private note');
  expect(result.text).not.toContain(root);
});
