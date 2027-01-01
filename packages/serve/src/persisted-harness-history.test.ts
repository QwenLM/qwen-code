/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { getHarnessProjectDir } from '@qwen-code/qwen-code-core/services/harness-transcript-io.js';
import { holdHistoryOwner } from '@qwen-code/qwen-code-core/services/history-ownership.js';
import { SessionWriterLease } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import {
  app,
  chats,
  cwd,
  first,
  second,
  third,
  prefix,
  root,
  store,
  install,
  setupHistoryTests,
  write,
} from './persisted-workspace-history-test-fixtures.js';

setupHistoryTests();

function harness(
  id: string,
  archived = false,
  owner = cwd,
  stopReason = 'end_turn',
) {
  const dir = getHarnessProjectDir(root, cwd);
  const file = path.join(dir, archived ? 'archive' : '', id + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const user = randomUUID();
  const reply = randomUUID();
  const base = {
    sessionId: id,
    cwd: owner,
    timestamp: '2026-12-01T00:00:00.000Z',
  };
  const lines = [
    {
      type: 'runtime-config',
      sessionId: id,
      model: 'test-model',
      timestamp: Date.now(),
    },
    {
      ...base,
      uuid: user,
      parentUuid: null,
      type: 'user',
      message: { role: 'user', content: 'needle ' + id },
    },
    {
      type: 'active-leaf',
      sessionId: id,
      leafUuid: user,
      explicit: false,
      timestamp: Date.now(),
    },
    {
      ...base,
      uuid: reply,
      parentUuid: user,
      type: 'assistant',
      message: {
        role: 'assistant',
        type: 'message',
        stop_reason: stopReason,
        content: [{ type: 'text', text: 'Harness reply' }],
      },
    },
    {
      type: 'active-leaf',
      sessionId: id,
      leafUuid: reply,
      explicit: false,
      timestamp: Date.now(),
    },
    { type: 'custom-title', sessionId: id, customTitle: 'Session ' + id },
  ];
  fs.writeFileSync(
    file,
    lines.map((line) => JSON.stringify(line)).join('\n') + '\n',
  );
  return file;
}

const get = (route: string) => request(app).get(prefix + route);
const move = (id: string, action = 'archive') =>
  request(app)
    .post(prefix + '/sessions/' + action)
    .send({ sessionIds: [id] })
    .expect(200);

it('reads Harness history with leading metadata and filters before pagination and search', async () => {
  const file = harness(first);
  harness(second, true);
  harness(third, false, path.join(root, 'other'));
  const before = fs.readdirSync(path.dirname(file), { recursive: true });
  expect(
    (await get('/sessions?size=1').expect(200)).body.sessions,
  ).toMatchObject([{ sessionId: first }]);
  expect(
    (await get('/sessions?archiveState=archived').expect(200)).body.sessions,
  ).toMatchObject([{ sessionId: second }]);
  const search = await get('/sessions/search?q=needle').expect(200);
  expect(search.body.results).toHaveLength(1);
  expect(JSON.stringify(search.body.results)).toContain(first);
  expect(
    (await get('/session/' + first + '/turn-index').expect(200)).body
      .totalTurns,
  ).toBe(1);
  expect(
    JSON.stringify(
      (await get('/session/' + first + '/transcript').expect(200)).body.events,
    ),
  ).toContain('Harness reply');
  await get('/session/' + second + '/transcript').expect(409);
  await get('/session/' + third + '/transcript').expect(404);
  await get('/session/' + second + '/context').expect(200);
  await get('/session/' + first + '/goal').expect(200);
  await get('/session/' + first + '/attachments').expect(200);
  expect(
    (await get('/session/' + second + '/artifact-library').expect(200)).body,
  ).toMatchObject({
    sessionId: second,
    artifacts: [],
    session: { archiveState: 'archived' },
  });
  expect(fs.readdirSync(path.dirname(file), { recursive: true })).toEqual(
    before,
  );
  expect(fs.existsSync(cwd)).toBe(false);
});

it('archives and restores the same Harness bytes across restarts and refuses a concurrent writer', async () => {
  const file = harness(first);
  const bytes = fs.readFileSync(file);
  const release = holdHistoryOwner(root, cwd);
  expect(release).toBeDefined();
  try {
    expect((await move(first)).body.errors).toHaveLength(1);
  } finally {
    release?.();
  }
  expect((await move(first)).body).toMatchObject({
    archived: [first],
    errors: [],
  });
  expect((await move(first)).body.alreadyArchived).toEqual([first]);
  const archived = path.join(
    path.dirname(file),
    'archive',
    path.basename(file),
  );
  expect(fs.readFileSync(archived)).toEqual(bytes);
  install();
  await get('/session/' + first + '/transcript').expect(409);
  expect((await move(first, 'unarchive')).body).toMatchObject({
    unarchived: [first],
    errors: [],
  });
  expect(fs.readFileSync(file)).toEqual(bytes);
  await get('/session/' + first + '/transcript').expect(200);
  expect(fs.existsSync(cwd)).toBe(false);
});

function append(file: string, ...entries: Array<Record<string, unknown>>) {
  for (const entry of entries)
    fs.appendFileSync(
      file,
      JSON.stringify({ sessionId: first, ...entry }) + '\n',
    );
}

it('does not rescan the persisted workspace for a Harness-only artifact read', async () => {
  write(first);
  harness(second);
  const reads = vi.spyOn(store, 'read');
  await get('/session/' + first + '/artifact-library').expect(200);
  const baseline = reads.mock.calls.length;
  expect(baseline).toBeGreaterThan(0);
  reads.mockClear();
  await get('/session/' + second + '/artifact-library').expect(200);
  expect(reads).toHaveBeenCalledTimes(baseline);
});

it('allows an empty checkpoint before the first message', async () => {
  const file = harness(first);
  const checkpoint = {
    type: 'active-leaf',
    sessionId: first,
    leafUuid: null,
    explicit: true,
    timestamp: Date.now(),
  };
  fs.writeFileSync(
    file,
    JSON.stringify(checkpoint) + '\n' + fs.readFileSync(file, 'utf8'),
  );
  expect((await move(first)).body.archived).toEqual([first]);
  expect((await move(first, 'unarchive')).body.unarchived).toEqual([first]);
});

it.each(['pending', 'finished'])(
  'ignores sidechain replies when the main turn is %s',
  async (turn) => {
    const file = harness(first);
    const pending = turn === 'pending';
    if (pending)
      append(file, {
        type: 'assistant',
        uuid: randomUUID(),
        cwd,
        message: {
          role: 'assistant',
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'spawn' }],
        },
      });
    const user = randomUUID();
    append(
      file,
      {
        type: 'user',
        isSidechain: true,
        cwd,
        uuid: user,
        message: {
          role: 'user',
          content: pending
            ? [{ type: 'tool_result', tool_use_id: 'spawn' }]
            : 'subtask',
        },
      },
      {
        type: 'assistant',
        isSidechain: true,
        cwd,
        uuid: randomUUID(),
        parentUuid: user,
        message: {
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'done' }],
        },
      },
    );
    if (pending) {
      expect((await move(first)).body.errors).toHaveLength(1);
    } else {
      expect((await move(first)).body.archived).toEqual([first]);
      expect((await move(first, 'unarchive')).body.unarchived).toEqual([first]);
    }
  },
);

it.each(['finished', 'pending', 'missing', 'rewound', 'tool', 'prefix'])(
  'checks a %s retained leaf across compaction',
  async (kind) => {
    const file = harness(first);
    const reply = fs
      .readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; uuid: string })
      .find((entry) => entry.type === 'assistant')!.uuid;
    const tail =
      kind === 'finished' || kind === 'rewound' ? reply : randomUUID();
    if (kind === 'pending')
      append(file, {
        type: 'user',
        uuid: tail,
        parentUuid: reply,
        cwd,
        message: { role: 'user', content: 'waiting' },
      });
    const tool = kind === 'tool' || kind === 'prefix';
    if (tool)
      append(file, {
        type: 'assistant',
        uuid: tail,
        parentUuid: reply,
        message: {
          role: 'assistant',
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'call' }],
        },
      });
    const boundary = randomUUID();
    const summary = randomUUID();
    append(
      file,
      {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: boundary,
        parentUuid: null,
        logicalParentUuid: tail,
        content: 'Compacted',
        compactMetadata: { preservedSegment: { tailUuid: tail } },
      },
      {
        type: 'user',
        uuid: summary,
        parentUuid: boundary,
        isCompactSummary: true,
        message: { role: 'user', content: 'Summary' },
      },
      { type: 'active-leaf', leafUuid: summary, explicit: false },
    );
    if (kind === 'prefix') {
      const uuid = randomUUID();
      append(
        file,
        {
          type: 'user',
          uuid,
          parentUuid: summary,
          isCompactionPrefix: true,
          message: { role: 'user', content: 'Prefix' },
        },
        { type: 'active-leaf', leafUuid: uuid, explicit: false },
      );
    }
    append(file, {
      type: 'active-leaf',
      leafUuid: tail,
      explicit: false,
      rewound: kind === 'rewound',
    });
    if (tool) {
      expect((await move(first)).body.errors).toHaveLength(1);
      const result = randomUUID();
      append(
        file,
        {
          type: 'user',
          uuid: result,
          parentUuid: tail,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'call' }],
          },
        },
        {
          type: 'assistant',
          uuid: randomUUID(),
          parentUuid: result,
          message: {
            role: 'assistant',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'Done' }],
          },
        },
      );
    }
    const before = fs.readFileSync(file);
    if (kind === 'finished' || tool) {
      expect((await move(first)).body.archived).toEqual([first]);
      expect((await move(first, 'unarchive')).body.unarchived).toEqual([first]);
    } else {
      expect((await move(first)).body.errors).toHaveLength(1);
    }
    expect(fs.readFileSync(file)).toEqual(before);
  },
);

it.each(['fork', 'worktree visit', 'max_tokens', 'refusal'])(
  'archives a finished %s session',
  async (kind) => {
    const file = harness(
      first,
      false,
      cwd,
      kind === 'max_tokens' || kind === 'refusal' ? kind : 'end_turn',
    );
    if (kind === 'fork')
      append(
        file,
        { type: 'relocated', relocatedCwd: cwd },
        { type: 'worktree-state', worktreeSession: null },
      );
    if (kind === 'worktree visit') {
      const tree = path.join(cwd, '.qwen', 'worktrees', 'visit');
      append(
        file,
        {
          type: 'worktree-state',
          worktreeSession: {
            originalCwd: cwd,
            worktreePath: tree,
            sessionId: first,
            worktreeName: 'visit',
          },
        },
        {
          type: 'system',
          uuid: randomUUID(),
          cwd: tree,
          level: 'info',
          content: 'Visited',
        },
      );
      expect((await move(first)).body.errors).toHaveLength(1);
      append(file, { type: 'worktree-state', worktreeSession: null });
    }
    expect((await move(first)).body.archived).toEqual([first]);
    expect((await move(first, 'unarchive')).body.unarchived).toEqual([first]);
  },
);

it('shows a matching worktree pair once and leaves it read-only', async () => {
  const tree = path.join(cwd, '.qwen', 'worktrees', 'one');
  write(first, false, tree);
  harness(first, false, tree);
  await get('/session/' + first + '/transcript').expect(200);
  expect((await get('/sessions').expect(200)).body.sessions).toMatchObject([
    { sessionId: first },
  ]);
  expect(
    (await get('/sessions/search?q=needle').expect(200)).body.results,
  ).toHaveLength(1);
  expect((await move(first)).body.errors).toHaveLength(1);
});

it('rejects paired histories from different worktrees or a mix of checkout and worktree', async () => {
  const tree = path.join(cwd, '.qwen', 'worktrees', 'one');
  write(first, false, tree);
  harness(first, false, path.join(cwd, '.qwen', 'worktrees', 'two'));
  write(second);
  harness(second, false, tree);
  write(third, false, tree);
  harness(third);
  for (const id of [first, second, third]) {
    await get('/session/' + id + '/transcript').expect(404);
    expect((await move(id)).body.errors).toHaveLength(1);
  }
  expect((await get('/sessions').expect(200)).body.sessions).toEqual([]);
});

it('keeps the original session intact when restoring a duplicate Harness title', async () => {
  const active = harness(first);
  const before = fs.readFileSync(active);
  const legacy = write(second, true);
  const legacyBytes = fs.readFileSync(legacy);
  const archived = harness(second, true);
  fs.appendFileSync(
    archived,
    JSON.stringify({
      type: 'custom-title',
      sessionId: second,
      customTitle: 'Session ' + first,
    }) + '\n',
  );
  expect((await move(second, 'unarchive')).body).toMatchObject({
    unarchived: [second],
    errors: [],
  });
  expect(fs.readFileSync(active)).toEqual(before);
  expect(fs.readFileSync(path.join(chats, second + '.jsonl'))).toEqual(
    legacyBytes,
  );
  expect((await get('/sessions').expect(200)).body.sessions).toContainEqual(
    expect.objectContaining({
      sessionId: second,
      displayName: 'Session ' + first + '(1)',
    }),
  );
  expect((await move(second)).body.archived).toEqual([second]);
});

function archivedPath(file: string) {
  return path.join(path.dirname(file), 'archive', path.basename(file));
}

it('moves two different histories and their sidecar together and fences both generations', async () => {
  const legacy = write(first);
  const native = harness(first);
  const bookmark = path.join(chats, first + '.bookmarks.json');
  fs.writeFileSync(bookmark, '{}');
  const files = [legacy, native, bookmark];
  const bytes = files.map((file) => fs.readFileSync(file));
  const generations = () =>
    [legacy, native].map((file) =>
      fs.readFileSync(file + '.archive-generation', 'utf8'),
    );
  const lease = await SessionWriterLease.acquire({
    runtimeBaseDir: root,
    sessionId: first,
    transcriptPath: legacy,
  });
  try {
    expect((await move(first)).body).toMatchObject({
      archived: [],
      errors: [{ sessionId: first }],
    });
    await lease.assertOwnedAndUnchanged();
  } finally {
    await lease.release();
  }
  expect((await move(first)).body).toMatchObject({
    archived: [first],
    errors: [],
  });
  const archivedGenerations = generations();
  expect((await move(first)).body.alreadyArchived).toEqual([first]);
  expect(generations()).toEqual(archivedGenerations);
  for (const [i, file] of files.entries()) {
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(archivedPath(file))).toEqual(bytes[i]);
  }
  install();
  await get('/session/' + first + '/transcript').expect(409);
  expect((await move(first, 'unarchive')).body).toMatchObject({
    unarchived: [first],
    errors: [],
  });
  expect((await move(first, 'unarchive')).body.alreadyActive).toEqual([first]);
  generations().forEach((value, i) =>
    expect(value).not.toBe(archivedGenerations[i]),
  );
  for (const [i, file] of files.entries()) {
    expect(fs.existsSync(archivedPath(file))).toBe(false);
    expect(fs.readFileSync(file)).toEqual(bytes[i]);
  }
  const transcript = await get('/session/' + first + '/transcript').expect(200);
  expect(JSON.stringify(transcript.body.events)).toContain('Harness reply');
  expect(fs.existsSync(cwd)).toBe(false);
});

it.each(['user', 'tool_result', 'assistant'])(
  'requires a migrated %s tail on the completed main branch',
  async (type) => {
    const legacy = write(first);
    const file = harness(first);
    const uuid = randomUUID();
    const assistant = type === 'assistant';
    const tool = type !== 'user';
    append(legacy, {
      type,
      uuid,
      cwd,
      message: {
        role: assistant ? 'model' : 'user',
        parts: assistant
          ? [{ functionCall: { id: 'call', name: 'Read' } }]
          : tool
            ? [{ functionResponse: { id: 'call', name: 'Read' } }]
            : [{ text: 'continue' }],
      },
    });
    const call = assistant ? uuid : randomUUID();
    if (tool)
      append(file, {
        type: 'assistant',
        uuid: call,
        cwd,
        message: {
          role: 'assistant',
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'call' }],
        },
      });
    const prompt = {
      type: 'user',
      uuid: assistant ? randomUUID() : uuid,
      cwd,
      parentUuid: tool ? call : null,
      message: {
        role: 'user',
        content: tool
          ? [{ type: 'tool_result', tool_use_id: 'call' }]
          : 'continue',
      },
    };
    const reply = {
      type: 'assistant',
      uuid: randomUUID(),
      cwd,
      parentUuid: prompt.uuid,
      message: {
        role: 'assistant',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'done' }],
      },
    };
    append(file, prompt, { ...reply, parentUuid: null });
    expect((await move(first)).body.errors).toHaveLength(1);
    append(file, { ...reply, uuid: randomUUID() });
    const before = [legacy, file].map((p) => fs.readFileSync(p));
    expect((await move(first)).body.archived).toEqual([first]);
    expect((await move(first, 'unarchive')).body.unarchived).toEqual([first]);
    expect([legacy, file].map((p) => fs.readFileSync(p))).toEqual(before);
  },
);

it.each([
  'matched',
  'wrong uuid',
  'wrong call',
  'extra call',
  'unstamped',
  'no later prompt',
  'sidechain',
])('checks a skipped legacy assistant tool call (%s)', async (kind) => {
  const legacy = write(first);
  const file = harness(first);
  const uuid = randomUUID();
  append(legacy, {
    type: 'assistant',
    uuid,
    cwd,
    isSidechain: kind === 'sidechain',
    message: { role: 'model', parts: [{ functionCall: { name: 'Read' } }] },
  });
  const copy = kind === 'wrong uuid' ? randomUUID() : uuid;
  const call = {
    type: 'tool_use',
    id: kind === 'wrong call' ? 'other' : 'legacy_call_' + uuid + '_0',
  };
  append(file, {
    type: 'assistant',
    uuid: copy,
    cwd,
    message: {
      id: kind === 'unstamped' ? 'other' : 'msg_legacy_' + copy,
      role: 'assistant',
      stop_reason: 'tool_use',
      content:
        kind === 'extra call'
          ? [call, { type: 'tool_use', id: 'extra' }]
          : [call],
    },
  });
  const next = randomUUID();
  if (kind !== 'no later prompt')
    append(file, {
      type: 'user',
      uuid: next,
      cwd,
      message: { role: 'user', content: 'continue' },
    });
  append(file, {
    type: 'assistant',
    uuid: randomUUID(),
    cwd,
    parentUuid: kind === 'no later prompt' ? null : next,
    message: {
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'done' }],
    },
  });
  const { body } = await move(first);
  if (kind === 'matched') expect(body.archived).toEqual([first]);
  else
    expect(body).toMatchObject({
      archived: [],
      errors: [{ sessionId: first, error: 'Session may be in use' }],
    });
});

it.each(['split', 'foreign', 'managed', 'pending legacy', 'pending Harness'])(
  'refuses a %s pair without moving either file',
  async (reason) => {
    const legacy = write(
      first,
      false,
      reason === 'foreign' ? path.join(root, 'other') : cwd,
    );
    const native = harness(first, reason === 'split');
    if (reason === 'split')
      await get('/session/' + first + '/transcript').expect(409);
    if (reason === 'managed')
      fs.appendFileSync(
        legacy,
        JSON.stringify({
          sessionId: first,
          type: 'system',
          subtype: 'managed_session_header_v1',
        }) + '\n',
      );
    if (reason.startsWith('pending')) {
      const isLegacy = reason === 'pending legacy';
      fs.appendFileSync(
        isLegacy ? legacy : native,
        JSON.stringify({
          sessionId: first,
          cwd,
          uuid: randomUUID(),
          type: 'user',
          message: {
            role: 'user',
            ...(isLegacy
              ? { parts: [{ text: 'waiting' }] }
              : { content: 'waiting' }),
          },
        }) + '\n',
      );
    }
    const before = [legacy, native].map((file) => fs.readFileSync(file));
    for (const action of ['archive', 'unarchive']) {
      const { body } = await move(first, action);
      expect(body.errors).toMatchObject([{ sessionId: first }]);
      expect([legacy, native].map((file) => fs.readFileSync(file))).toEqual(
        before,
      );
    }
  },
);

it.each(['append', 'rewrite', 'remove', 'replace', 'Harness append'])(
  'blocks a concurrent %s between completion and the Core snapshot',
  async (change) => {
    const legacy = write(first);
    const native = harness(first);
    let expected = fs.readFileSync(native);
    const archive = SessionService.prototype.archiveSessions;
    const spy = vi
      .spyOn(SessionService.prototype, 'archiveSessions')
      .mockImplementationOnce(async function (
        this: SessionService,
        ids,
        guards,
      ) {
        if (change === 'Harness append') {
          append(native, {
            type: 'user',
            uuid: randomUUID(),
            cwd,
            message: { role: 'user', content: 'concurrent turn' },
          });
          expected = fs.readFileSync(native);
        }
        if (change === 'append') fs.appendFileSync(legacy, '\n');
        if (change === 'rewrite') {
          const content = fs
            .readFileSync(legacy, 'utf8')
            .replace('done', 'busy');
          fs.writeFileSync(legacy, content);
          fs.utimesSync(legacy, 1, 1);
        }
        if (change === 'remove' || change === 'replace')
          fs.renameSync(legacy, legacy + '.old');
        if (change === 'replace') write(first);
        return archive.call(this, ids, guards);
      });
    expect((await move(first)).body).toMatchObject({
      archived: [],
      errors: [{ sessionId: first }],
    });
    expect(spy).toHaveBeenCalledOnce();
    expect(fs.readFileSync(native)).toEqual(expected);
    expect(fs.existsSync(archivedPath(native))).toBe(false);
    expect(fs.existsSync(archivedPath(legacy))).toBe(false);
  },
);

it.each(['legacy', 'Harness'])(
  'refuses to restore either file if the %s generation changes',
  async (format) => {
    const legacy = write(first);
    const native = harness(first);
    expect((await move(first)).body.archived).toEqual([first]);
    const restore = SessionService.prototype.unarchiveSessions;
    const spy = vi
      .spyOn(SessionService.prototype, 'unarchiveSessions')
      .mockImplementationOnce(async function (
        this: SessionService,
        ids,
        guards,
      ) {
        const active = format === 'legacy' ? legacy : native;
        fs.writeFileSync(active + '.archive-generation', randomUUID());
        return restore.call(this, ids, guards);
      });
    expect((await move(first, 'unarchive')).body).toMatchObject({
      unarchived: [],
      errors: [{ sessionId: first }],
    });
    expect(spy).toHaveBeenCalledOnce();
    for (const file of [legacy, native]) {
      expect(fs.existsSync(file)).toBe(false);
      expect(fs.existsSync(archivedPath(file))).toBe(true);
    }
  },
);

it('rolls back the first rename when the second fails and allows retry', async () => {
  const legacy = write(first);
  const native = harness(first);
  const before = [legacy, native].map((file) => fs.readFileSync(file));
  const rename = fs.renameSync;
  const moves = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (from === native) throw new Error('failed second rename');
    rename(from, to);
  });
  expect((await move(first)).body).toMatchObject({
    archived: [],
    errors: [{ sessionId: first }],
  });
  expect(moves).toHaveBeenCalledWith(archivedPath(legacy), legacy);
  expect([legacy, native].map((file) => fs.readFileSync(file))).toEqual(before);
  moves.mockRestore();
  expect((await move(first)).body.archived).toEqual([first]);
});

it('does not report success when only the preferred file reaches the destination', async () => {
  const legacy = write(first);
  harness(first);
  const archive = SessionService.prototype.archiveSessions;
  const spy = vi
    .spyOn(SessionService.prototype, 'archiveSessions')
    .mockImplementationOnce(async function (this: SessionService, ids, guards) {
      const result = await archive.call(this, ids, guards);
      fs.renameSync(archivedPath(legacy), legacy + '.lost');
      return result;
    });
  expect((await move(first)).body).toMatchObject({
    archived: [],
    errors: [{ sessionId: first }],
  });
  expect(spy).toHaveBeenCalledOnce();
  expect(fs.existsSync(legacy + '.lost')).toBe(true);
});

it('paginates a mixed catalog without duplicates and checks both copies', async () => {
  write(first);
  harness(first);
  write(second);
  harness(third);
  write(third, false, path.join(root, 'foreign'));
  const page = await get('/sessions?size=1').expect(200);
  expect(page.body.nextCursor).toBeTruthy();
  const next = await get('/sessions?size=1')
    .query({ cursor: page.body.nextCursor })
    .expect(200);
  expect(
    [page.body.sessions[0].sessionId, next.body.sessions[0].sessionId].sort(),
  ).toEqual([first, second].sort());
  expect(next.body.nextCursor).toBeFalsy();
  await get('/session/' + third + '/transcript').expect(404);
});

it.each(['generation', 'hard link', 'append'])(
  'discards archived artifacts after a legacy-only %s change',
  async (change) => {
    const legacy = write(first, true);
    harness(first, true);
    const route = '/session/' + first + '/artifact-library';
    await get(route).expect(200);
    const read = SessionService.prototype.readSessionArtifactSnapshot;
    const spy = vi
      .spyOn(SessionService.prototype, 'readSessionArtifactSnapshot')
      .mockImplementationOnce(async function (this: SessionService, id) {
        const snapshot = await read.call(this, id);
        if (change === 'generation') {
          fs.writeFileSync(
            path.join(chats, id + '.jsonl.archive-generation'),
            randomUUID(),
          );
        } else if (change === 'hard link') {
          fs.linkSync(legacy, path.join(root, 'linked'));
        } else {
          fs.appendFileSync(legacy, '\n');
        }
        return snapshot;
      });
    const response = await get(route).expect(409);
    expect(spy).toHaveBeenCalledOnce();
    expect(response.body.code).toBe('session_transcript_changed');
  },
);

it.each(['generation', 'shadow'])(
  'discards details when the %s changes during a read',
  async (change) => {
    const file = harness(first, true);
    const legacy = change === 'shadow' ? write(first, true) : undefined;
    vi.spyOn(
      SessionService.prototype,
      'readPersistedSessionContext',
    ).mockImplementationOnce(async () => {
      if (legacy) {
        fs.renameSync(legacy, legacy + '.old');
        write(first, true);
      } else {
        const active = path.join(
          path.dirname(path.dirname(file)),
          path.basename(file),
        );
        fs.writeFileSync(active + '.archive-generation', randomUUID());
      }
      return { modelId: 'stale-model' };
    });
    const result = await get('/session/' + first + '/context').expect(409);
    expect(result.text).not.toContain('stale-model');
  },
);

it('rejects linked transcripts and a mismatched session identity', async () => {
  const file = harness(first);
  const other = path.join(path.dirname(file), second + '.jsonl');
  fs.copyFileSync(file, other);
  await get('/session/' + second + '/transcript').expect(404);
  fs.linkSync(file, path.join(root, 'linked'));
  await get('/session/' + first + '/transcript').expect(409);
  expect((await move(first)).body.errors).toHaveLength(1);
  expect(fs.existsSync(file)).toBe(true);
});

it('preserves legacy sidecars when moving a standalone Harness transcript', async () => {
  harness(first);
  fs.mkdirSync(chats, { recursive: true });
  const name = first + '.bookmarks.json';
  fs.writeFileSync(path.join(chats, name), '{}');
  expect((await move(first)).body).toMatchObject({
    archived: [first],
    errors: [],
  });
  expect(fs.readFileSync(path.join(chats, 'archive', name), 'utf8')).toBe('{}');
  expect((await move(first, 'unarchive')).body).toMatchObject({
    unarchived: [first],
    errors: [],
  });
  expect(fs.readFileSync(path.join(chats, name), 'utf8')).toBe('{}');
});

it.each([
  [
    'pending input',
    { type: 'user', message: { role: 'user', content: 'waiting' } },
  ],
  [
    'partial reply',
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        stop_reason: null,
        content: [{ type: 'text', text: 'partial' }],
      },
    },
  ],
  [
    'pending tool',
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        stop_reason: 'end_turn',
        content: [
          { type: 'text', text: 'calling' },
          { type: 'tool_use', id: 'tool' },
        ],
      },
    },
  ],
  ['rewind', { type: 'active-leaf', leafUuid: null, rewound: true }],
  [
    'late empty checkpoint',
    { type: 'active-leaf', leafUuid: null, explicit: true },
  ],
  ['worktree', { type: 'worktree-state' }],
  ['foreign relocation', { type: 'relocated', relocatedCwd: '/elsewhere' }],
  [
    'unsettled tool',
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        stop_reason: 'tool_use',
        content: [{ type: 'text', text: 'calling' }],
      },
    },
  ],
  ['unknown record', { type: 'unknown' }],
] as const)('keeps a transcript with %s read-only', async (_, entry) => {
  const file = harness(first);
  fs.appendFileSync(
    file,
    JSON.stringify({ sessionId: first, cwd, uuid: randomUUID(), ...entry }) +
      '\n',
  );
  const before = fs.readFileSync(file);
  expect((await move(first)).body).toMatchObject({
    archived: [],
    errors: [{ sessionId: first }],
  });
  expect(fs.readFileSync(file)).toEqual(before);
});
