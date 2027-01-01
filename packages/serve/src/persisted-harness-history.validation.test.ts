/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { getHarnessSessionFilePath } from '@qwen-code/qwen-code-core/services/harness-transcript-io.js';
import {
  app,
  cwd,
  first,
  prefix,
  root,
  setupHistoryTests,
  write,
} from './persisted-workspace-history-test-fixtures.js';

setupHistoryTests();

const changed = 'The session transcript changed outside its active writer.';

function completed(...extraBlocks: unknown[]) {
  const file = getHarnessSessionFilePath(root, cwd, first);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const prompt = randomUUID();
  const records = [
    {
      type: 'user',
      uuid: prompt,
      parentUuid: null,
      message: { role: 'user', content: 'hello' },
    },
    {
      type: 'assistant',
      uuid: randomUUID(),
      parentUuid: prompt,
      message: {
        role: 'assistant',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'done' }, ...extraBlocks],
      },
    },
  ];
  for (const entry of records) {
    const line = JSON.stringify({ sessionId: first, cwd, ...entry });
    fs.appendFileSync(file, line + '\n');
  }
  return file;
}

const archive = () =>
  request(app)
    .post(prefix + '/sessions/archive')
    .send({ sessionIds: [first] })
    .expect(200);

async function expectBlocked(file: string, error: string) {
  const before = fs.readFileSync(file);
  expect((await archive()).body).toMatchObject({
    archived: [],
    errors: [{ sessionId: first, error }],
  });
  expect(fs.readFileSync(file)).toEqual(before);
}

it('rejects an unterminated record when acquiring the writer lease', async () => {
  const file = completed();
  fs.appendFileSync(file, '{"type":');
  await expectBlocked(file, changed);
});

it.each([
  ['malformed JSON', '{"type":\n', []],
  ['null entry', 'null\n', []],
  ['null block', '', [null]],
  ['numeric block', '', [42]],
  ['array block', '', [[]]],
] as const)('refuses damaged history (%s)', async (_, tail, blocks) => {
  const file = completed(...blocks);
  fs.appendFileSync(file, tail);
  await expectBlocked(file, 'Session may be in use');
});

it.each([
  ['missing before lock', 1],
  ['missing under lock', 2],
  ['unreadable', 1],
] as const)('checks the legacy copy (%s)', async (kind, check) => {
  const file = completed();
  const legacy = write(first);
  const lstat = fs.lstatSync;
  let reads = 0;
  vi.spyOn(fs, 'lstatSync').mockImplementation((target, options) => {
    if (target === legacy && options?.bigint && ++reads === check) {
      if (kind === 'unreadable') throw new Error('access denied');
      fs.unlinkSync(legacy);
    }
    return lstat(target, options);
  });
  await expectBlocked(
    file,
    kind === 'unreadable'
      ? 'Session maintenance could not be verified'
      : changed,
  );
  expect(reads).toBe(check);
  expect(fs.existsSync(legacy)).toBe(kind === 'unreadable');
});

it.each(['win32', 'linux'] as const)(
  'checks path casing on %s',
  async (platform) => {
    vi.spyOn(os, 'platform').mockReturnValue(platform);
    const file = completed();
    const originalCwd = cwd.toUpperCase();
    const tree = path.join(cwd, '.qwen', 'worktrees', 'visit');
    for (const entry of [
      { type: 'relocated', relocatedCwd: tree.toUpperCase() },
      {
        type: 'worktree-state',
        worktreeSession: { sessionId: first, originalCwd, worktreePath: tree },
      },
      { type: 'relocated', cwd: tree.toUpperCase(), relocatedCwd: originalCwd },
      { type: 'worktree-state', cwd: originalCwd, worktreeSession: null },
    ]) {
      fs.appendFileSync(file, JSON.stringify(entry) + '\n');
    }
    if (platform === 'win32') {
      expect((await archive()).body).toMatchObject({
        archived: [first],
        errors: [],
      });
    } else {
      await expectBlocked(file, 'Session may be in use');
    }
  },
);
