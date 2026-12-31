/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { expect, it } from 'vitest';
import { getHarnessProjectDir } from '@qwen-code/qwen-code-core/services/harness-transcript-io.js';
import {
  app,
  cwd,
  first,
  prefix,
  root,
  setupHistoryTests,
  second,
} from './persisted-workspace-history-test-fixtures.js';

setupHistoryTests();

const prompt = (parentUuid: string | null) => ({
  type: 'user',
  uuid: randomUUID(),
  parentUuid,
  message: { role: 'user', content: 'question' },
});
const reply = (parentUuid: string, tools: string[] = []) => ({
  type: 'assistant',
  uuid: randomUUID(),
  parentUuid,
  message: {
    role: 'assistant',
    stop_reason: tools.length ? 'tool_use' : 'end_turn',
    content: tools.length
      ? tools.map((id) => ({ type: 'tool_use', id }))
      : [{ type: 'text', text: 'done' }],
  },
});
const leaf = (leafUuid: string, rewound = false) => ({
  type: 'active-leaf',
  leafUuid,
  explicit: rewound,
  rewound,
});

async function check(entries: object[], allowed: boolean) {
  const dir = getHarnessProjectDir(root, cwd);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, first + '.jsonl');
  const bytes =
    entries
      .map((entry) => JSON.stringify({ sessionId: first, cwd, ...entry }))
      .join('\n') + '\n';
  fs.writeFileSync(file, bytes);
  const move = (action: string) =>
    request(app)
      .post(prefix + '/sessions/' + action)
      .send({ sessionIds: [first] })
      .expect(200);
  const { body } = await move('archive');
  if (allowed) {
    expect(body).toMatchObject({ archived: [first], errors: [] });
    expect((await move('unarchive')).body).toMatchObject({
      unarchived: [first],
      errors: [],
    });
  } else {
    expect(body).toMatchObject({
      archived: [],
      errors: [{ sessionId: first }],
    });
  }
  expect(fs.readFileSync(file, 'utf8')).toEqual(bytes);
}

it.each([
  'trailing',
  'continued',
  'still pending',
  'missing leaf',
  'backward jump',
])('checks the selected branch after rewind (%s)', async (kind) => {
  const start = prompt(null);
  const retained = reply(start.uuid);
  const abandoned = prompt(retained.uuid);
  const call = reply(abandoned.uuid, ['aborted']);
  const records: object[] = [
    start,
    retained,
    abandoned,
    call,
    leaf(call.uuid),
    leaf(retained.uuid, true),
  ];
  if (kind !== 'trailing') {
    const next = prompt(retained.uuid);
    const end = reply(next.uuid, kind === 'still pending' ? ['active'] : []);
    records.push(next, end, leaf(end.uuid));
    if (kind === 'missing leaf') records.push(leaf(randomUUID()));
    if (kind === 'backward jump') records.push(leaf(retained.uuid));
  }
  await check(records, kind === 'continued');
});

it.each(['system', 'attachment'])(
  'accepts the last reply or the trailing %s as a checkpoint',
  async (type) => {
    const start = prompt(null);
    const end = reply(start.uuid);
    const extra = {
      type,
      uuid: randomUUID(),
      parentUuid: end.uuid,
      ...(type === 'system'
        ? { subtype: 'turn_duration', content: '1s' }
        : { attachment: { type: 'hook_success', content: 'ok' } }),
    };
    await check([start, end, extra, leaf(extra.uuid)], true);
    await check([start, end, extra, leaf(end.uuid)], true);
    await check([start, end, extra, leaf(end.uuid, true)], false);
  },
);

it.each(['complete', 'missing', 'unrelated', 'retried', 'discarded'])(
  'checks parallel tool calls with a %s sibling result',
  async (kind) => {
    const start = prompt(null);
    const call = reply(start.uuid, ['a', 'b']);
    const result = (id: string, source: string) => ({
      ...prompt(source),
      sourceToolAssistantUUID: source,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id }],
      },
    });
    const records: object[] = [start, call];
    if (kind === 'retried' || kind === 'discarded') {
      const old = result('a', call.uuid);
      records.push(old, leaf(old.uuid), leaf(call.uuid, true));
    }
    if (kind !== 'missing' && kind !== 'discarded') {
      const a = result('a', call.uuid);
      if (kind === 'unrelated') a.parentUuid = randomUUID();
      records.push(a, leaf(a.uuid));
    }
    const last = result('b', call.uuid);
    const end = reply(last.uuid);
    await check(
      [...records, last, end, leaf(end.uuid)],
      kind === 'complete' || kind === 'retried',
    );
  },
);

it.each([
  'boundary',
  'summary',
  'prefix',
  'pending tool',
  'continued after tool',
  'pending user',
  'missing tail',
])('checks the last real turn when compaction ends at a %s', async (kind) => {
  const start = prompt(null);
  const end = reply(start.uuid);
  if (kind === 'pending tool' || kind === 'continued after tool') {
    Object.assign(end.message, {
      content: [...end.message.content, { type: 'tool_use', id: 'call' }],
    });
  }
  const boundary = {
    type: 'system',
    subtype: 'compact_boundary',
    uuid: randomUUID(),
    parentUuid: null,
    logicalParentUuid: end.uuid,
    content: 'Compacted',
  };
  const summary = { ...prompt(boundary.uuid), isCompactSummary: true };
  const records: object[] = [start, end, leaf(end.uuid), boundary];
  if (kind === 'continued after tool') {
    const next = prompt(summary.uuid);
    const done = reply(next.uuid);
    records.push(summary, next, done, leaf(done.uuid));
  } else if (kind === 'missing tail') {
    const tailUuid = randomUUID();
    Object.assign(boundary, {
      compactMetadata: { preservedSegment: { tailUuid } },
    });
    records.push(summary, leaf(tailUuid));
  } else if (kind === 'boundary') records.push(leaf(boundary.uuid));
  else if (kind === 'prefix' || kind === 'pending user') {
    const extra = {
      ...prompt(summary.uuid),
      isCompactionPrefix: kind === 'prefix',
    };
    records.push(summary, extra, leaf(extra.uuid));
  } else records.push(summary, leaf(summary.uuid));
  await check(
    records,
    ['boundary', 'summary', 'prefix', 'continued after tool'].includes(kind),
  );
});

it.each([
  'exit',
  'pending exit',
  'visit',
  'relative root',
  'relative cwd',
  'outside',
  'foreign owner',
  'foreign cwd',
  'foreign state',
  'foreign metadata',
  'foreign turn',
  'unattributed turn',
  'interleaved relocation',
  'unrelated relocation',
])('validates the worktree state for %s', async (kind) => {
  const start = prompt(null);
  const end = reply(start.uuid);
  const tree = path.join(cwd, '.qwen', 'worktrees', 'test');
  const target = path.join(tree, 'nested');
  const state = {
    originalCwd: kind === 'foreign owner' ? root : cwd,
    worktreePath:
      kind === 'relative root' ? path.relative(process.cwd(), tree) : tree,
    worktreeCwd:
      kind === 'outside'
        ? root
        : kind === 'relative cwd'
          ? path.relative(process.cwd(), target)
          : target,
    sessionId: kind === 'foreign state' ? second : first,
    worktreeName: 'test',
  };
  const records: object[] = [start, end, leaf(end.uuid)];
  if (
    kind === 'exit' ||
    kind === 'pending exit' ||
    kind === 'interleaved relocation' ||
    kind === 'unrelated relocation'
  )
    records.push({
      type: 'relocated',
      relocatedCwd: kind === 'unrelated relocation' ? root : target,
    });
  if (kind === 'interleaved relocation')
    records.push({ type: 'custom-title', customTitle: 'interrupted' });
  records.push({ type: 'worktree-state', worktreeSession: state });
  if (kind === 'foreign turn' || kind === 'unattributed turn')
    records.push({
      ...reply(end.uuid),
      sessionId: kind === 'foreign turn' ? second : undefined,
    });
  if (
    ['exit', 'pending exit', 'foreign cwd', 'foreign metadata'].includes(kind)
  )
    records.push({
      type: 'system',
      uuid: randomUUID(),
      parentUuid: end.uuid,
      cwd: kind === 'foreign cwd' ? root : target,
      sessionId: kind === 'foreign metadata' ? second : first,
      level: 'info',
      content: 'Visit',
    });
  if (kind !== 'visit')
    records.push({
      type: 'worktree-state',
      worktreeSession:
        kind === 'pending exit' ? { ...state, pendingExit: true } : null,
    });
  await check(records, kind === 'exit' || kind === 'pending exit');
});
