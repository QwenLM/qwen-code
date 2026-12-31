/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import {
  root,
  cwd,
  chats,
  prefix,
  store,
  app,
  access,
  first,
  second,
  third,
  write,
  install,
  setupHistoryTests,
} from './persisted-workspace-history-test-fixtures.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { ChatRecordingService } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { getCronFilePath } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { acquireSessionArchiveWriteLock } from '@qwen-code/qwen-code-core/services/session-archive-write-fence.js';
import {
  getProjectHash,
  sanitizeCwd,
} from '@qwen-code/qwen-code-core/utils/paths.js';
import { writeRuntimeStatus } from '@qwen-code/qwen-code-core/utils/runtimeStatus.js';
import {
  SessionTranscriptChangedError,
  SessionWriterLease,
} from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { DAEMON_DISCOVERY_VERSION } from './daemon-discovery.js';
import { SessionConflictError } from './acp-session-bridge.js';
import {
  canMoveIdleSession,
  hasCompletedReply,
} from './persisted-session-archive.js';
import {
  holdHistoryOwner,
  withHistoryMaintenance,
} from '@qwen-code/qwen-code-core/services/history-ownership.js';

setupHistoryTests();

function move(ids: string[], action = 'archive') {
  return request(app)
    .post(prefix + '/sessions/' + action)
    .send({ sessionIds: ids, resolveConflicts: true })
    .expect(200);
}

it('moves idempotently, invalidates both lists and fences pre-archive cursors', async () => {
  const file = write(first);
  const bytes = fs.readFileSync(file);
  const page = prefix + '/session/' + first + '/transcript';
  const { nextCursor } = (
    await request(app)
      .get(page + '?limit=1')
      .expect(200)
  ).body;
  expect(nextCursor).toBeTruthy();
  const list = async (archiveState: string) =>
    (
      await request(app)
        .get(prefix + '/sessions')
        .query({ archiveState })
        .expect(200)
    ).body.sessions;
  expect(await list('active')).toHaveLength(1);
  expect(await list('archived')).toHaveLength(0);
  expect((await move([first, first])).body).toEqual({
    archived: [first],
    alreadyArchived: [],
    resolvedConflicts: [],
    notFound: [],
    errors: [],
  });
  expect((await move([first])).body.alreadyArchived).toEqual([first]);
  expect(await list('active')).toHaveLength(0);
  expect(await list('archived')).toHaveLength(1);
  await request(app).get(page).query({ cursor: nextCursor }).expect(409);
  expect((await move([first], 'unarchive')).body.unarchived).toEqual([first]);
  expect((await move([first], 'unarchive')).body.alreadyActive).toEqual([
    first,
  ]);
  expect(fs.readFileSync(file)).toEqual(bytes);
  expect(fs.existsSync(cwd)).toBe(false);
});

it('uses the standard title suffix when restoring a session with a duplicate title', async () => {
  const active = write(first);
  write(second, true);
  const service = new SessionService(cwd, { runtimeBaseDir: root });
  await expect(service.renameSession(first, 'review')).resolves.toBe(true);
  await expect(
    service.renameSession(second, 'review', 'manual', 'archived'),
  ).resolves.toBe(true);
  const before = fs.readFileSync(active);

  const { body } = await move([second], 'unarchive');
  expect(body.unarchived).toEqual([second]);
  expect(body.errors).toEqual([]);
  await expect(service.getSessionDisplayName(second)).resolves.toBe(
    'review(1)',
  );
  expect(fs.readFileSync(active)).toEqual(before);
  expect(fs.existsSync(cwd)).toBe(false);
});

it('does not reclassify a completed reply pushed outside the 64 KiB tail by its own title', async () => {
  write(first);
  const archived = write(second, true);
  const service = new SessionService(cwd, { runtimeBaseDir: root });
  await service.renameSession(first, 'review');
  await service.renameSession(second, 'review', 'manual', 'archived');
  const tail = JSON.parse(
    fs.readFileSync(archived, 'utf8').trimEnd().split('\n').at(-1)!,
  );
  const record = (text: string) =>
    JSON.stringify({
      uuid: second,
      parentUuid: tail.uuid,
      sessionId: second,
      cwd,
      timestamp: '2026-12-01T00:00:02.000Z',
      type: 'assistant',
      message: { role: 'model', parts: [{ text }] },
    }) + '\n';
  fs.appendFileSync(
    archived,
    record('x'.repeat(65_435 - Buffer.byteLength(record('')))),
  );
  const original = fs.readFileSync(archived, 'utf8');
  const { body } = await move([second], 'unarchive');
  expect(body.errors).toEqual([]);
  expect(body.unarchived).toEqual([second]);
  const restored = fs.readFileSync(path.join(chats, second + '.jsonl'), 'utf8');
  expect(restored.startsWith(original)).toBe(true);
  expect(JSON.parse(restored.slice(original.length))).toMatchObject({
    subtype: 'custom_title',
    systemPayload: { customTitle: 'review(1)' },
  });
  expect((await move([second])).body.archived).toEqual([second]);
  expect(fs.readFileSync(archived, 'utf8')).toBe(restored);
});

it.each([true, false])(
  'refuses writes if the checkout returns during title lookup (collision %s)',
  async (collision) => {
    const active = write(first);
    const archived = write(second, true);
    const service = new SessionService(cwd, { runtimeBaseDir: root });
    await service.renameSession(first, collision ? 'review' : 'other');
    await service.renameSession(second, 'review', 'manual', 'archived');
    const originals = [
      active,
      archived,
      archived.replace('.jsonl', '.title.json'),
    ].map((file) => [file, fs.readFileSync(file)] as const);
    const lookup = vi
      .spyOn(
        SessionService.prototype as unknown as {
          findSessionTitlesByPrefixInState(
            prefix: string,
            state: string,
          ): Promise<string[]>;
        },
        'findSessionTitlesByPrefixInState',
      )
      .mockImplementationOnce(async () => {
        fs.mkdirSync(cwd);
        return collision ? ['review'] : [];
      });
    const { body } = await move([second], 'unarchive');
    expect(lookup).toHaveBeenCalled();
    expect(body.unarchived).toEqual([]);
    expect(body.errors).toMatchObject([{ sessionId: second }]);
    for (const [file, bytes] of originals)
      expect(fs.readFileSync(file)).toEqual(bytes);
    expect(
      fs.existsSync(path.join(chats, second + '.jsonl.archive-generation')),
    ).toBe(false);
  },
);

it('refuses an unfinished legacy prompt without a lease and a worktree without sidecars', async () => {
  const file = write(first);
  fs.appendFileSync(
    file,
    JSON.stringify({
      type: 'user',
      uuid: randomUUID(),
      cwd,
      sessionId: first,
      message: { role: 'user', parts: [{ text: 'pending' }] },
    }) + '\n',
  );
  const tree = write(
    second,
    false,
    path.join(cwd, '.qwen', 'worktrees', 'feature'),
  );
  const { body } = await move([first, second]);
  expect(body.archived).toEqual([]);
  expect(body.errors).toHaveLength(2);
  expect([file, tree].every((f) => fs.existsSync(f))).toBe(true);
});

it.each([true, false])(
  'uses a Goal tool result as a move boundary only with a matching permit (%s)',
  async (matches) => {
    const file = write(first);
    const service = new SessionService(cwd, { runtimeBaseDir: root });
    const last = JSON.parse(
      fs.readFileSync(file, 'utf8').trimEnd().split('\n').at(-1)!,
    );
    const goalContext = { goalId: 'goal', revision: 1, turnId: 'turn' };
    const id = 'goal-completed';
    const callUuid = randomUUID();
    const resultUuid = randomUUID();
    const endUuid = randomUUID();
    const append = (records: object[]) =>
      fs.appendFileSync(
        file,
        records
          .map((record) =>
            JSON.stringify({
              cwd,
              sessionId: first,
              timestamp: '2026-12-01T00:00:02.000Z',
              ...record,
            }),
          )
          .join('\n') + '\n',
      );
    append([
      {
        uuid: callUuid,
        parentUuid: last.uuid,
        type: 'assistant',
        message: {
          role: 'model',
          parts: [{ functionCall: { id, name: 'update_goal' } }],
        },
      },
      {
        uuid: resultUuid,
        parentUuid: callUuid,
        type: 'tool_result',
        goalContext,
        message: {
          role: 'user',
          parts: [
            { functionResponse: { id, name: 'update_goal', response: {} } },
          ],
        },
      },
      {
        uuid: endUuid,
        parentUuid: resultUuid,
        type: 'system',
        subtype: 'goal_turn_end',
        goalContext: { ...goalContext, revision: matches ? 1 : 2 },
        systemPayload: { toolCallId: id },
      },
    ]);
    await expect(hasCompletedReply(file, first, service)).resolves.toBe(
      matches,
    );
    await expect(hasCompletedReply(file, first)).resolves.toBe(false);

    append([
      {
        uuid: randomUUID(),
        parentUuid: endUuid,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'another request' }] },
      },
    ]);
    await expect(hasCompletedReply(file, first, service)).resolves.toBe(false);
  },
);

it.each(['maintenance', 'owner', 'lease'])(
  'recovers after a %s process exits without releasing its claim',
  async (role) => {
    const file = write(first);
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import {holdHistoryOwner,withHistoryMaintenance} from '@qwen-code/qwen-code-core/services/history-ownership.js';
    import {SessionWriterLease} from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
    const [root,cwd,role,id,file]=process.argv.slice(1);
    if(role==='owner')process.exit(holdHistoryOwner(root,cwd) ? 42 : 1);
    await withHistoryMaintenance(root,cwd,async()=>{
      if(role==='lease') await SessionWriterLease.acquire({runtimeBaseDir:root,sessionId:id,transcriptPath:file});
      process.exit(42);
    });`,
        root,
        cwd,
        role,
        first,
        file,
      ],
      { encoding: 'utf8', timeout: 10000 },
    );
    expect(child.status).toBe(42);
    fs.mkdirSync(cwd);
    const stop = holdHistoryOwner(root, cwd);
    expect(stop).toBeDefined();
    stop?.();
    fs.rmdirSync(cwd);
    expect((await move([first])).body.archived).toEqual([first]);
    const key = '.history-' + getProjectHash(sanitizeCwd(cwd)) + '.';
    expect(fs.readdirSync(root).filter((name) => name.startsWith(key))).toEqual(
      [],
    );
  },
);

it('does not let an unverifiable claim block foreground access or authorize maintenance', async () => {
  const file = write(first);
  const prefixName = '.history-' + getProjectHash(sanitizeCwd(cwd));
  const stale = path.join(root, prefixName + '.maintenance');
  fs.mkdirSync(stale);
  fs.utimesSync(stale, 1, 1);
  const release = holdHistoryOwner(root, cwd);
  expect(release).toBeDefined();
  release?.();
  expect((await move([first])).body.errors).toHaveLength(1);
  expect(fs.existsSync(file)).toBe(true);
  expect(fs.existsSync(stale)).toBe(true);
});

it('lets foreground owners start and makes competing maintenance back out', async () => {
  const file = write(first);
  expect(holdHistoryOwner(path.join(cwd, 'runtime'), cwd)).toBeUndefined();
  expect(fs.existsSync(cwd)).toBe(false);
  const release = holdHistoryOwner(root, cwd);
  try {
    expect((await move([first])).body.errors).toHaveLength(1);
    await request(app)
      .get(prefix + '/session/' + first + '/transcript')
      .expect(200);
  } finally {
    release?.();
  }
  await withHistoryMaintenance(root, cwd, async (assertExclusive) => {
    expect((await move([first])).body.errors).toHaveLength(1);
    const stop = holdHistoryOwner(root, cwd);
    try {
      expect(assertExclusive).toThrow();
    } finally {
      stop?.();
    }
  });
  expect(fs.existsSync(file)).toBe(true);
  expect((await move([first])).body.archived).toEqual([first]);
});

it('honors the short writer lock and fences a stale recorder after unarchive', async () => {
  const service = new SessionService(cwd, { runtimeBaseDir: root });
  const recorder = new ChatRecordingService(
    {
      getSessionId: () => first,
      getProjectRoot: () => cwd,
      getCliVersion: () => 'test',
      storage: new Storage(cwd, root),
      getSessionService: () => service,
      getResumedSessionData: () => undefined,
      getModel: () => 'test',
      getAuthType: () => 'openai',
      getApprovalMode: () => 'default',
    } as unknown as Config,
    undefined,
    false,
  );
  recorder.recordUserMessage([{ text: 'initial message' }]);
  recorder.recordAssistantTurn({ model: 'test', message: [{ text: 'done' }] });
  await recorder.flush();
  const file = service.getSessionTranscriptPath(first);
  const before = fs.readFileSync(file);
  const lock = await acquireSessionArchiveWriteLock(file);
  try {
    expect((await move([first])).body.errors).toHaveLength(1);
    expect(fs.readFileSync(file)).toEqual(before);
  } finally {
    await lock.release();
  }
  expect((await move([first])).body.archived).toEqual([first]);
  expect((await move([first], 'unarchive')).body.unarchived).toEqual([first]);
  recorder.recordUserMessage([{ text: 'stale message' }]);
  await expect(recorder.flush()).rejects.toBeInstanceOf(
    SessionTranscriptChangedError,
  );
  expect(fs.readFileSync(file)).toEqual(before);
});

it('isolates competing writes, conflicting copies and missing sessions from eligible ones', async () => {
  const file = write(first);
  const active = write(second);
  const archived = write(second, true);
  write(third);
  const lease = await SessionWriterLease.acquire({
    runtimeBaseDir: root,
    sessionId: first,
    transcriptPath: file,
  });
  const missing = randomUUID();
  try {
    const { body } = await move([first, second, third, missing]);
    expect(body.archived).toEqual([third]);
    expect(body.resolvedConflicts).toEqual([]);
    expect(body.errors).toMatchObject([
      { sessionId: first },
      { sessionId: second },
    ]);
    expect(body.notFound).toEqual([missing]);
    expect([active, archived, file].every((file) => fs.existsSync(file))).toBe(
      true,
    );
    await lease.assertOwnedAndUnchanged();
  } finally {
    await lease.release();
  }
});

it.each([
  'checkout',
  'replacement',
  'redirect',
  'trust',
  'transition',
  'ownership',
])('rechecks %s under the lease', async (change) => {
  const file = write(first);
  const acquire = SessionWriterLease.acquire.bind(SessionWriterLease);
  const spy = vi
    .spyOn(SessionWriterLease, 'acquire')
    .mockImplementationOnce(async (options) => {
      const lease = await acquire(options);
      switch (change) {
        case 'checkout':
          fs.mkdirSync(cwd);
          break;
        case 'replacement':
          fs.renameSync(file, file + '.old');
          write(first);
          break;
        case 'redirect':
          fs.symlinkSync(root, cwd, 'junction');
          break;
        case 'trust':
          access.trusted = false;
          break;
        case 'transition':
          access.busy = true;
          break;
        case 'ownership':
          fs.writeFileSync(
            file,
            fs.readFileSync(file, 'utf8').replaceAll('repo-one', 'repo_one'),
          );
          break;
        default:
          throw new Error('Unexpected test case');
      }
      return lease;
    });
  const { body } = await move([first]);
  expect(spy).toHaveBeenCalledOnce();
  expect(body.errors).toHaveLength(1);
  expect(body.archived).toEqual([]);
  expect(fs.existsSync(file)).toBe(true);
});

it('requires positive evidence of TUI exit and leaves its local status intact', async () => {
  write(first);
  const status = path.join(chats, first + '.runtime.json');
  await writeRuntimeStatus(status, { sessionId: first, workDir: cwd });
  const original = fs.readFileSync(status, 'utf8');
  expect((await move([first])).body.errors).toHaveLength(1);
  const kill = process.kill;
  let code = 'EPERM';
  const signal = vi.spyOn(process, 'kill').mockImplementation((pid, sig) => {
    if (pid !== process.pid || sig !== 0) return kill(pid, sig);
    throw Object.assign(new Error('probe'), { code });
  });
  expect((await move([first])).body.errors).toHaveLength(1);
  expect(signal).toHaveBeenCalledWith(process.pid, 0);
  code = 'ESRCH';
  for (const change of [
    { hostname: 'foreign-' + os.hostname() },
    { pid_ns: -1 },
    { session_id: second },
    { work_dir: store.primaryWorkspace },
    { work_dir: `${cwd}${path.sep}..${path.sep}${path.basename(cwd)}` },
  ]) {
    fs.writeFileSync(
      status,
      JSON.stringify({ ...JSON.parse(original), ...change }),
    );
    expect((await move([first])).body.errors).toHaveLength(1);
  }
  fs.writeFileSync(status, original);
  const open = fs.openSync;
  const loop = vi.spyOn(fs, 'openSync').mockImplementation((p, ...args) => {
    if (String(p) === status)
      throw Object.assign(new Error('ELOOP'), { code: 'ELOOP' });
    return open(p, ...(args as [fs.OpenMode, fs.Mode?]));
  });
  try {
    expect((await move([first])).body.errors).toEqual([
      { sessionId: first, error: 'Session may be in use' },
    ]);
    expect(loop).toHaveBeenCalledWith(status, expect.any(Number));
  } finally {
    loop.mockRestore();
  }
  expect((await move([first])).body.archived).toEqual([first]);
  expect((await move([first], 'unarchive')).body.unarchived).toEqual([first]);
  expect(fs.readFileSync(status, 'utf8')).toBe(original);
});

it('ignores empty schedules and unrelated tasks without changing their files', async () => {
  const file = write(first);
  const cron = getCronFilePath(cwd);
  fs.mkdirSync(path.dirname(cron), { recursive: true });
  const task = {
    id: 'daily',
    cron: '0 8 * * *',
    prompt: 'review',
    recurring: true,
    createdAt: 1,
    lastFiredAt: null,
    sessionId: second,
  };
  for (const raw of ['', '[]', JSON.stringify([task])]) {
    fs.writeFileSync(cron, raw);
    expect((await move([first])).body.archived).toEqual([first]);
    expect((await move([first], 'unarchive')).body.unarchived).toEqual([first]);
    expect(fs.readFileSync(cron, 'utf8')).toBe(raw);
  }
  for (const record of [
    { ...task, sessionId: first.toUpperCase() },
    { ...task, sessionId: undefined },
    { ...task, sessionId: 'unknown' },
    { ...task, runs: [{ at: 5, sessionId: first }] },
    { sessionId: second },
  ]) {
    fs.writeFileSync(cron, JSON.stringify([record]));
    expect((await move([first])).body.errors).toHaveLength(1);
  }
  const unbound = { ...task, sessionId: undefined, enabled: false };
  fs.writeFileSync(cron, JSON.stringify([unbound]));
  expect(canMoveIdleSession(cwd, file, first)).toBe(true);
  fs.writeFileSync(
    cron,
    JSON.stringify([{ ...unbound, runs: [{ at: 5, sessionId: first }] }]),
  );
  expect(canMoveIdleSession(cwd, file, first)).toBe(false);
  const tmp = new Storage(cwd).getProjectTempDir();
  fs.mkdirSync(tmp, { recursive: true });
  const legacy = path.join(tmp, 'scheduled_tasks.json');
  fs.renameSync(cron, legacy);
  expect(canMoveIdleSession(cwd, file, first)).toBe(false);
  expect((await move([first])).body.errors).toHaveLength(1);
  expect(fs.existsSync(cron)).toBe(false);
  fs.writeFileSync(cron, '[]');
  expect(canMoveIdleSession(cwd, file, first)).toBe(true);
  fs.writeFileSync(legacy + '.lock', '123');
  expect(canMoveIdleSession(cwd, file, first)).toBe(false);
  fs.unlinkSync(legacy + '.lock');
  fs.unlinkSync(legacy);
  fs.unlinkSync(cron);
  expect((await move([first])).body.archived).toEqual([first]);
  fs.writeFileSync(
    cron,
    JSON.stringify([
      { ...task, sessionId: first, enabled: false, disabledByArchive: true },
    ]),
  );
  expect((await move([first], 'unarchive')).body.errors).toHaveLength(1);
});

it('moves sidecars with uppercase UUIDs to canonical names and rejects collisions', async () => {
  const file = write(first);
  const title = path.join(chats, first.toUpperCase() + '.title.json');
  const branch = path.join(chats, first.toUpperCase() + '.branch.json');
  const archive = path.join(chats, 'archive');
  const target = path.join(archive, first + '.title.json');
  fs.writeFileSync(
    title,
    '{"version":1,"displayName":"test","source":"manual","updatedAt":"2026-12-01T00:00:00.000Z"}',
  );
  fs.writeFileSync(branch, '{}');
  fs.mkdirSync(archive);
  fs.writeFileSync(target, 'conflict');
  expect((await move([first])).body.errors).toHaveLength(1);
  expect(fs.readFileSync(target, 'utf8')).toBe('conflict');
  expect(fs.existsSync(file)).toBe(true);
  fs.unlinkSync(target);
  const canonical = path.join(chats, first + '.title.json');
  if (!fs.existsSync(canonical)) {
    fs.writeFileSync(canonical, 'duplicate');
    expect((await move([first])).body.errors).toHaveLength(1);
    expect(fs.readFileSync(canonical, 'utf8')).toBe('duplicate');
    fs.unlinkSync(canonical);
  }
  const bytes = fs.readFileSync(title);
  expect((await move([first.toUpperCase()])).body.archived).toEqual([first]);
  expect(fs.existsSync(title)).toBe(false);
  expect(fs.existsSync(branch)).toBe(false);
  expect(fs.readFileSync(target)).toEqual(bytes);
  expect(
    fs.readFileSync(path.join(archive, first + '.branch.json'), 'utf8'),
  ).toBe('{}');
  fs.renameSync(
    target,
    path.join(archive, first.toUpperCase() + '.title.json'),
  );
  expect((await move([first], 'unarchive')).body.unarchived).toEqual([first]);
  expect(fs.readFileSync(canonical)).toEqual(bytes);
});

it('reports uppercase duplicate conflicts and rejects non-canonical transcript names consistently', async () => {
  const realOpen = fs.promises.open;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (target, ...args) => {
    const file = String(target);
    const dir = path.dirname(file);
    if (
      file.endsWith('.jsonl') &&
      file.startsWith(chats + path.sep) &&
      fs.existsSync(dir) &&
      !fs.readdirSync(dir).includes(path.basename(file))
    ) {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
    return realOpen(target, ...(args as [fs.OpenMode?, fs.Mode?]));
  });

  const upperActive = write(first.toUpperCase());
  const upperArchived = write(second.toUpperCase(), true);
  expect((await move([first.toUpperCase()])).body).toMatchObject({
    archived: [],
    notFound: [],
    errors: [
      { sessionId: first, error: 'Session requires online maintenance' },
    ],
  });
  expect((await move([second.toUpperCase()], 'unarchive')).body).toMatchObject({
    unarchived: [],
    notFound: [],
    errors: [
      { sessionId: second, error: 'Session requires online maintenance' },
    ],
  });

  const upperDuplicate = write(first.toUpperCase(), true);
  expect((await move([first.toUpperCase()])).body).toMatchObject({
    archived: [],
    notFound: [],
    errors: [
      { sessionId: first, error: new SessionConflictError(first).message },
    ],
  });

  const mixedActive = write(third);
  const mixedArchived = write(third.toUpperCase(), true);
  expect((await move([third])).body).toMatchObject({
    archived: [],
    notFound: [],
    errors: [
      { sessionId: third, error: new SessionConflictError(third).message },
    ],
  });
  expect(
    [
      upperActive,
      upperArchived,
      upperDuplicate,
      mixedActive,
      mixedArchived,
    ].every((file) => fs.existsSync(file)),
  ).toBe(true);
});

it('refuses scheduled, runtime and worktree side effects before unarchiving', async () => {
  const file = write(first, true);
  const cron = getCronFilePath(cwd);
  fs.mkdirSync(path.dirname(cron), { recursive: true });
  for (const sidecar of [
    cron,
    path.join(chats, first + '.runtime.json'),
    path.join(chats, 'archive', first + '.worktree.json'),
    path.join(chats, 'archive', first + '.1.2.worktree-snapshot.tar.gz'),
  ]) {
    fs.writeFileSync(sidecar, 'disabled');
    expect((await move([first], 'unarchive')).body.errors).toHaveLength(1);
    expect(fs.readFileSync(sidecar, 'utf8')).toBe('disabled');
    expect(fs.existsSync(file)).toBe(true);
    fs.unlinkSync(sidecar);
  }
});

it('reports a sidecar failure after the move and refreshes both cached lists', async () => {
  const file = write(first);
  const title = path.join(chats, first + '.title.json');
  fs.writeFileSync(title, '{}');
  const ids = async (archiveState: string) => {
    const { body } = await request(app)
      .get(prefix + '/sessions')
      .query({ archiveState })
      .expect(200);
    return body.sessions.map((row: { sessionId: string }) => row.sessionId);
  };
  expect(await ids('active')).toEqual([first]);
  expect(await ids('archived')).toEqual([]);
  // Force a real rename failure between the transcript and title moves.
  const check = SessionWriterLease.prototype.assertCleanupOwned;
  const blocked = path.join(chats, 'archive', path.basename(title));
  vi.spyOn(
    SessionWriterLease.prototype,
    'assertCleanupOwned',
  ).mockImplementation(function (this: SessionWriterLease) {
    check.call(this);
    if (!fs.existsSync(file) && !fs.existsSync(blocked)) fs.mkdirSync(blocked);
  });
  const { body } = await move([first]);
  expect(body.archived).toEqual([first]);
  expect(body.errors).toMatchObject([{ sessionId: first }]);
  expect(JSON.stringify(body)).not.toContain(root);
  expect(fs.statSync(blocked).isDirectory()).toBe(true);
  expect(fs.existsSync(file)).toBe(false);
  expect(fs.existsSync(title)).toBe(true);
  expect(await ids('active')).toEqual([]);
  expect(await ids('archived')).toEqual([first]);
});

it('reports a completed rename and a later lease release failure together', async () => {
  write(first);
  const release = SessionWriterLease.prototype.release;
  vi.spyOn(SessionWriterLease.prototype, 'release').mockImplementationOnce(
    async function (this: SessionWriterLease) {
      await release.call(this);
      throw new Error('private path');
    },
  );
  const { body } = await move([first]);
  expect(body.archived).toEqual([first]);
  expect(body.errors).toMatchObject([{ sessionId: first }]);
  expect(JSON.stringify(body)).not.toContain('private path');
  await request(app)
    .get(prefix + '/session/' + first + '/transcript')
    .expect(409);
});

it('blocks maintenance for symlinked owners, symlinked runtime roots and colliding storage directories', async () => {
  const file = write(first);
  const alias = path.join(root, 'repo-alias');
  const rootLink = path.join(root, 'runtime-link');
  fs.mkdirSync(cwd);
  fs.symlinkSync(cwd, alias, 'junction');
  fs.symlinkSync(root, rootLink, 'junction');
  const symlinkOwner = holdHistoryOwner(rootLink, alias);
  expect(symlinkOwner).toBeDefined();
  fs.unlinkSync(alias);
  fs.rmdirSync(cwd);
  try {
    expect((await move([first])).body.errors).toHaveLength(1);
    expect(fs.existsSync(file)).toBe(true);
  } finally {
    symlinkOwner?.();
    fs.unlinkSync(rootLink);
  }

  const colliding = cwd.replace('repo-one', 'repo_one');
  const collidingOwner = holdHistoryOwner(root, colliding);
  expect(collidingOwner).toBeDefined();
  try {
    expect((await move([first])).body.errors).toHaveLength(1);
    expect(fs.existsSync(file)).toBe(true);
  } finally {
    collidingOwner?.();
  }
  expect((await move([first])).body.archived).toEqual([first]);
});

it('blocks archive and unarchive for conflicting daemon workspaces only', async () => {
  const active = write(first);
  const archived = write(second, true);
  const discoveryDir = path.join(root, 'daemon');
  const discoveryFile = path.join(discoveryDir, 'daemon-41234.json');
  fs.mkdirSync(discoveryDir, { recursive: true });
  const publish = (primaryWorkspace: string, workspaces: string[]) => {
    fs.writeFileSync(
      discoveryFile,
      JSON.stringify({
        v: DAEMON_DISCOVERY_VERSION,
        pid: process.pid,
        port: 41234,
        hostname: os.hostname(),
        url: 'http://127.0.0.1:41234',
        startedAt: '2026-12-22T00:00:00.000Z',
        auth: 'bearer',
        primaryWorkspace,
        workspaces,
      }),
    );
  };
  for (const other of [
    cwd,
    cwd.replace('repo-one', 'repo_one'),
    path.join(root, 'repo', 'one'),
    path.dirname(cwd),
    path.join(cwd, 'nested'),
  ]) {
    publish(store.primaryWorkspace, [store.primaryWorkspace, other]);
    expect((await move([first])).body).toMatchObject({
      archived: [],
      errors: [{ sessionId: first, error: 'Workspace may be in use' }],
    });
    publish(other, [store.primaryWorkspace]);
    expect((await move([second], 'unarchive')).body).toMatchObject({
      unarchived: [],
      errors: [{ sessionId: second, error: 'Workspace may be in use' }],
    });
    expect(fs.existsSync(active)).toBe(true);
    expect(fs.existsSync(archived)).toBe(true);
  }

  publish(store.primaryWorkspace, [store.primaryWorkspace, cwd + '2']);
  expect((await move([first])).body.archived).toEqual([first]);
  expect((await move([second], 'unarchive')).body.unarchived).toEqual([second]);
});

it('checks both daemon discovery directory and runtime root daemon directory when they differ', async () => {
  const file = write(first);
  const externalHome = path.join(root, 'external-home');
  const externalDiscoveryDir = path.join(externalHome, 'daemon');
  const runtimeDiscoveryDir = path.join(root, 'daemon');
  fs.mkdirSync(externalDiscoveryDir, { recursive: true });
  fs.mkdirSync(runtimeDiscoveryDir, { recursive: true });
  install(root, externalDiscoveryDir);

  const colliding = cwd.replace('repo-one', 'repo_one');
  const record = JSON.stringify({
    v: DAEMON_DISCOVERY_VERSION,
    pid: process.pid,
    port: 41235,
    hostname: os.hostname(),
    url: 'http://127.0.0.1:41235',
    startedAt: '2026-12-22T00:00:00.000Z',
    auth: 'bearer',
    primaryWorkspace: store.primaryWorkspace,
    workspaces: [store.primaryWorkspace, colliding],
  });

  // Entry in the daemon's own discovery dir (e.g. QWEN_HOME/daemon) blocks maintenance.
  const externalFile = path.join(externalDiscoveryDir, 'daemon-41235.json');
  fs.writeFileSync(externalFile, record);
  expect((await move([first])).body.errors).toHaveLength(1);
  expect(fs.existsSync(file)).toBe(true);
  fs.unlinkSync(externalFile);

  // Entry in <runtimeBaseDir>/daemon also blocks maintenance.
  const runtimeFile = path.join(runtimeDiscoveryDir, 'daemon-41236.json');
  fs.writeFileSync(runtimeFile, record);
  expect((await move([first])).body.errors).toHaveLength(1);
  expect(fs.existsSync(file)).toBe(true);
  fs.unlinkSync(runtimeFile);

  // Symlinked external discovery dir is rejected as unsafe.
  fs.rmdirSync(externalDiscoveryDir);
  fs.symlinkSync(runtimeDiscoveryDir, externalDiscoveryDir, 'junction');
  expect((await move([first])).body.errors).toHaveLength(1);
  expect(fs.existsSync(file)).toBe(true);
  fs.unlinkSync(externalDiscoveryDir);

  expect((await move([first])).body.archived).toEqual([first]);
});

it('anchors resumed recorder history claims to storage.getProjectRoot rather than targetDir', async () => {
  const file = write(first);
  const service = new SessionService(cwd, { runtimeBaseDir: root });
  const recorder = new ChatRecordingService(
    {
      getSessionId: () => first,
      getProjectRoot: () => path.join(cwd, '.qwen', 'worktrees', 'wt'),
      getCliVersion: () => 'test',
      storage: new Storage(cwd, root),
      getSessionService: () => service,
      getResumedSessionData: () => ({
        conversation: { messages: [] },
        lastCompletedUuid: null,
      }),
      getModel: () => 'test',
      getAuthType: () => 'openai',
      getApprovalMode: () => 'default',
    } as unknown as Config,
    undefined,
    false,
  );
  try {
    expect((await move([first])).body.errors).toHaveLength(1);
    expect(fs.existsSync(file)).toBe(true);
  } finally {
    await recorder.close();
  }
  expect((await move([first])).body.archived).toEqual([first]);
});

it('preserves a busy guard returned by Core before the archive move', async () => {
  const file = write(first);
  const archive = SessionService.prototype.archiveSessions;
  vi.spyOn(SessionService.prototype, 'archiveSessions').mockImplementationOnce(
    async function (this: SessionService, ids, options) {
      const release = holdHistoryOwner(root, cwd);
      try {
        return await archive.call(this, ids, options);
      } finally {
        release?.();
      }
    },
  );
  const { body } = await move([first]);
  expect(body.errors).toEqual([
    { sessionId: first, error: 'Workspace history is busy' },
  ]);
  expect(fs.existsSync(file)).toBe(true);
});

it('preserves a thrown conflict but redacts unexpected unarchive failures', async () => {
  const file = write(first, true);
  const conflict = new SessionConflictError(first);
  vi.spyOn(SessionService.prototype, 'unarchiveSessions')
    .mockRejectedValueOnce(conflict)
    .mockRejectedValueOnce(new Error('private path'));
  const result = await move([first], 'unarchive');
  expect(result.body.errors).toEqual([
    { sessionId: first, error: conflict.message },
  ]);
  const retry = await move([first], 'unarchive');
  expect(retry.body.errors).toEqual([
    { sessionId: first, error: 'Session maintenance could not be verified' },
  ]);
  expect(fs.existsSync(file)).toBe(true);
});

it.each(['archive', 'unarchive'])(
  'returns daemon_draining when sealed during %s',
  async (action) => {
    const file = write(first, action === 'unarchive');
    const { management } = install();
    const acquire = SessionWriterLease.acquire.bind(SessionWriterLease);
    vi.spyOn(SessionWriterLease, 'acquire').mockImplementationOnce(
      async (options) => {
        const lease = await acquire(options);
        await management.sealAndWait();
        return lease;
      },
    );
    const post = () =>
      request(app)
        .post(prefix + '/sessions/' + action)
        .send({ sessionIds: [first] });
    expect((await post().expect(503)).body.code).toBe('daemon_draining');
    expect((await post().expect(503)).body.code).toBe('daemon_draining');
    expect(fs.existsSync(file)).toBe(true);
  },
);

it('returns daemon_draining when the archive coordinator has sealed', async () => {
  write(first);
  const { coordinator } = install();
  await coordinator.sealMaintenanceAndWait();
  const { body } = await request(app)
    .post(prefix + '/sessions/archive')
    .send({ sessionIds: [first] })
    .expect(503);
  expect(body.code).toBe('daemon_draining');
});
