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
import {
  app,
  chats,
  cwd,
  first,
  second,
  third,
  prefix,
  root,
  install,
  setupHistoryTests,
  write,
} from './persisted-workspace-history-test-fixtures.js';

setupHistoryTests();

function harness(id: string, archived = false, owner = cwd) {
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
        stop_reason: 'end_turn',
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

it('keeps the original session intact when restoring a duplicate Harness title', async () => {
  const active = harness(first);
  const before = fs.readFileSync(active);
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
  expect((await get('/sessions').expect(200)).body.sessions).toContainEqual(
    expect.objectContaining({
      sessionId: second,
      displayName: 'Session ' + first + '(1)',
    }),
  );
  expect((await move(second)).body.archived).toEqual([second]);
});

it('does not move a shadow copy or a conflicting archived transcript', async () => {
  for (const [id, archived] of [
    [first, false],
    [second, true],
  ] as const) {
    const legacy = write(id);
    const next = harness(id, archived);
    if (!archived) {
      const transcript = await get('/session/' + id + '/transcript').expect(
        200,
      );
      expect(JSON.stringify(transcript.body.events)).toContain('Harness reply');
    } else {
      await get('/session/' + id + '/transcript').expect(409);
    }
    const before = [legacy, next].map((file) => fs.readFileSync(file));
    expect((await move(id)).body.errors).toHaveLength(1);
    expect([legacy, next].map((file) => fs.readFileSync(file))).toEqual(before);
  }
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
  ['worktree', { type: 'worktree-state' }],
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
