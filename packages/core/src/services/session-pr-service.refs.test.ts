/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  readSessionPrs,
  readSessionPrsDetailed,
  toSessionPrInfo,
  updateSessionPrStates,
  upsertSessionPr,
  type SessionPr,
  type SessionPrState,
} from './session-pr-service.js';

const pull = (repo: string, number: number) =>
  `https://github.com/${repo}/pull/${number}`;

const entry = (number: number): SessionPr => ({
  number,
  url: pull('owner/repo', number),
  createdAt: '2026-08-20T00:00:00.000Z',
});

const stamp = (
  number: number,
  state: SessionPrState,
): [number, { url: string; state: SessionPrState }] => [
  number,
  { url: entry(number).url, state },
];

let tmpDir: string;
let filePath: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-pr-refs-test-'));
  filePath = path.join(tmpDir, 'test.pr.json');
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

async function seed(...prs: Array<SessionPr | Record<string, unknown>>) {
  await fs.writeFile(filePath, JSON.stringify({ prs }));
}

const read = () => readSessionPrs(filePath);

const update = (
  ...entries: Array<
    [
      number,
      {
        url: string;
        state?: SessionPrState;
        headRefName?: string;
        baseRefName?: string;
      },
    ]
  >
) => updateSessionPrStates(filePath, new Map(entries));

async function expectUntouched(run: () => Promise<void>) {
  const before = await fs.readFile(filePath, 'utf8');
  await run();
  expect(await fs.readFile(filePath, 'utf8')).toBe(before);
}

describe('session-pr-service branch refs', () => {
  const refs = { headRefName: 'feat/a', baseRefName: 'main' };

  it('projects refs onto the wire and omits absent ones', () => {
    expect(toSessionPrInfo({ ...entry(7), ...refs })).toEqual({
      number: 7,
      url: entry(7).url,
      ...refs,
    });
    expect(toSessionPrInfo(entry(7))).toEqual({
      number: 7,
      url: entry(7).url,
    });
  });

  it('round-trips refs through the sidecar', async () => {
    await seed({ ...entry(100), ...refs });
    expect((await read())?.[0]).toMatchObject(refs);
  });

  it('reads a legacy sidecar without refs', async () => {
    await seed(entry(100));
    const result = await readSessionPrsDetailed(filePath);
    expect(result.status).toBe('ok');
    expect((await read())?.[0]?.headRefName).toBeUndefined();
  });

  it('drops a malformed ref per entry instead of voiding the list', async () => {
    await seed(
      { ...entry(100), headRefName: 'feat/a\n', baseRefName: 'main' },
      { ...entry(101), ...refs },
    );
    const result = await readSessionPrsDetailed(filePath);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.droppedSnapshots).toEqual([
      { number: 100, url: entry(100).url, fields: ['headRefName'] },
    ]);
    expect(result.prs[0]?.headRefName).toBeUndefined();
    expect(result.prs[0]?.baseRefName).toBe('main');
    expect(result.prs[1]).toMatchObject(refs);
  });

  it('drops both refs when both are malformed', async () => {
    await seed({
      ...entry(100),
      headRefName: '',
      baseRefName: 'x'.repeat(256),
    });
    const result = await readSessionPrsDetailed(filePath);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.droppedSnapshots?.[0]?.fields).toEqual([
      'headRefName',
      'baseRefName',
    ]);
    expect(result.prs[0]?.headRefName).toBeUndefined();
    expect(result.prs[0]?.baseRefName).toBeUndefined();
  });

  it('declines a write carrying a malformed ref', async () => {
    await seed(entry(100));
    await expectUntouched(async () => {
      expect(
        await update([
          100,
          { url: entry(100).url, headRefName: 'feat/a\u0000b' },
        ]),
      ).toBe(0);
    });
  });

  it('persists refs from a refresh and reports the change', async () => {
    await seed({ ...entry(100), state: 'open' });
    expect(
      await update([100, { url: entry(100).url, state: 'open', ...refs }]),
    ).toBe(1);
    expect((await read())?.[0]).toMatchObject({ state: 'open', ...refs });
  });

  it('treats an identical ref snapshot as unchanged', async () => {
    await seed({ ...entry(100), state: 'open', ...refs });
    await expectUntouched(async () => {
      expect(
        await update([100, { url: entry(100).url, state: 'open', ...refs }]),
      ).toBe(0);
    });
  });

  it('keeps stored refs when the refresh omits them', async () => {
    await seed({ ...entry(100), state: 'open', ...refs });
    await expectUntouched(async () => {
      expect(await update(stamp(100, 'open'))).toBe(0);
    });
    expect((await read())?.[0]).toMatchObject(refs);
  });

  it('overwrites a retargeted base branch', async () => {
    await seed({ ...entry(100), state: 'open', ...refs });
    expect(
      await update([
        100,
        { url: entry(100).url, state: 'open', baseRefName: 'feat/b' },
      ]),
    ).toBe(1);
    expect((await read())?.[0]?.baseRefName).toBe('feat/b');
    expect((await read())?.[0]?.headRefName).toBe('feat/a');
  });

  it('does not carry refs onto a same-numbered PR of another repository', async () => {
    await seed({ ...entry(100), ...refs });
    await expectUntouched(async () => {
      expect(
        await update([
          100,
          { url: pull('other/repo', 100), headRefName: 'feat/z' },
        ]),
      ).toBe(0);
    });
  });

  it('keeps refs across a re-bind of the same PR', async () => {
    await seed({ ...entry(100), ...refs });
    const prs = await upsertSessionPr(filePath, {
      number: 100,
      url: entry(100).url,
      source: 'review',
    });
    expect(prs[0]).toMatchObject(refs);
  });

  it('does not lend refs to a different PR bound at the same number', async () => {
    await seed({ ...entry(100), ...refs });
    const prs = await upsertSessionPr(filePath, {
      number: 100,
      url: pull('other/repo', 100),
    });
    expect(prs[0]?.headRefName).toBeUndefined();
    expect(prs[0]?.baseRefName).toBeUndefined();
  });
});
