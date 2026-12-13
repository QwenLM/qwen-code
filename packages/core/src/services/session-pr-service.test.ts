/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import {
  SESSION_PR_LIST_LIMIT,
  SESSION_PR_URL_MAX_LENGTH,
  commandRunsGhPrCreate,
  ghPrCreateInlineEnv,
  mergeSessionPrLists,
  moveSessionPrSidecar,
  readSessionPrs,
  readSessionPrsDetailed,
  replaceSessionPrs,
  toSessionPrInfo,
  updateSessionPrStates,
  upsertSessionPr,
  upsertSessionPrs,
  writeSessionPrs,
  type SessionPr,
  type SessionPrRole,
  type SessionPrState,
} from './session-pr-service.js';

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn<typeof import('node:fs/promises').readFile>(),
}));

const loggerMocks = vi.hoisted(() => ({
  warn: vi.fn(),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  fsMocks.readFile.mockImplementation(actual.readFile);
  return { ...actual, readFile: fsMocks.readFile };
});

vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: (tag?: string) => {
      const logger = actual.createDebugLogger(tag);
      return {
        ...logger,
        warn: (...args: unknown[]) => {
          loggerMocks.warn(...args);
          logger.warn(...args);
        },
      };
    },
  };
});

const entry = (number: number): SessionPr => ({
  number,
  url: `https://github.com/owner/repo/pull/${number}`,
  createdAt: '2026-08-20T00:00:00.000Z',
});

let tmpDir: string;
let filePath: string;

beforeEach(async () => {
  fsMocks.readFile.mockClear();
  loggerMocks.warn.mockClear();
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-pr-test-'));
  filePath = path.join(tmpDir, 'test.pr.json');
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('toSessionPrInfo', () => {
  const base: SessionPr = {
    number: 7,
    url: 'https://github.com/o/r/pull/7',
    createdAt: '2026-08-20T00:00:00.000Z',
  };

  it('forwards the binding provenance so consumers can exclude review bindings', () => {
    const review: SessionPr = { ...base, source: 'review' };
    expect(toSessionPrInfo(review)).toEqual({
      number: 7,
      url: 'https://github.com/o/r/pull/7',
      source: 'review',
    });
    const created: SessionPr = { ...base, source: 'create' };
    expect(toSessionPrInfo(created).source).toBe('create');
  });

  it('projects only wire fields, dropping createdAt and absent optionals', () => {
    expect(toSessionPrInfo(base)).toEqual({
      number: 7,
      url: 'https://github.com/o/r/pull/7',
    });
  });

  it('never publishes the dropped-issues bookkeeping marker', () => {
    // Every published surface funnels through this projection, so a spread
    // here (or a passthrough of the marker) would leak sidecar internals.
    expect(toSessionPrInfo({ ...base, issuesDropped: true })).toEqual({
      number: 7,
      url: 'https://github.com/o/r/pull/7',
    });
  });
});

type StateUpdate =
  Parameters<typeof updateSessionPrStates>[1] extends ReadonlyMap<
    number,
    infer U
  >
    ? U
    : never;

/**
 * A bind candidate for PR `number`; the url defaults to `entry(number).url`.
 * The extra shape is what BOTH upserts accept: the single-bind null role
 * clear is exercised through upsertSessionPr directly, not this helper.
 */
const cand = (
  number: number,
  extra: Partial<Parameters<typeof upsertSessionPr>[1]> & {
    role?: SessionPrRole;
  } = {},
) => ({ number, url: entry(number).url, ...extra });
const bind = (...args: Parameters<typeof cand>) =>
  upsertSessionPr(filePath, cand(...args));
/** `https://github.com/<repo>/pull/<number>`. */
const pull = (repo: string, number: number) =>
  `https://github.com/${repo}/pull/${number}`;
const seed = (...prs: SessionPr[]) => writeSessionPrs(filePath, prs);
const read = () => readSessionPrs(filePath);
const readRaw = () => fs.readFile(filePath, 'utf-8');
const numbers = (prs: readonly SessionPr[] | null | undefined) =>
  prs?.map((p) => p.number);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** An `updateSessionPrStates` map entry `[number, { url, state }]`. */
const stamp = (
  number: number,
  state: SessionPrState,
  url = entry(number).url,
): [number, StateUpdate] => [number, { url, state }];
const update = (...states: Array<[number, StateUpdate]>) =>
  updateSessionPrStates(filePath, new Map(states));
/** A full list of `entry(1)` .. `entry(SESSION_PR_LIST_LIMIT)`. */
const fullList = () =>
  Array.from({ length: SESSION_PR_LIST_LIMIT }, (_, i) => entry(i + 1));
/** `head`, then enough `review` entries numbered from `from` to fill the cap. */
const headThenReviews = (head: SessionPr, from: number): SessionPr[] => [
  head,
  ...Array.from({ length: SESSION_PR_LIST_LIMIT - 1 }, (_, i) => ({
    ...entry(i + from),
    source: 'review' as const,
  })),
];
/** Asserts the sidecar's bytes are unchanged by `action`. */
async function expectUntouched(action: () => Promise<void>) {
  const before = await readRaw();
  await action();
  expect(await readRaw()).toBe(before);
}

describe('writeSessionPrs / readSessionPrs', () => {
  it('round-trips a PR list', async () => {
    const prs = [entry(9517), entry(9519)];
    await writeSessionPrs(filePath, prs);
    expect(await read()).toEqual(prs);
  });

  it('creates missing parent directories on write', async () => {
    const nested = path.join(tmpDir, 'a', 'b', 'test.pr.json');
    await writeSessionPrs(nested, [entry(1)]);
    expect(await readSessionPrs(nested)).toEqual([entry(1)]);
  });
});

describe('readSessionPrs', () => {
  it('returns null when the file does not exist', async () => {
    expect(await read()).toBeNull();
  });

  it('reads a well-formed empty list as an authoritative clear (R9-B2)', async () => {
    // replaceSessionPrs's explicit empty plan writes {prs: []}; that clear
    // must read back as "no bindings" (ok/[]), NOT as corruption — an
    // invalid verdict would degrade authoritative snapshots to permanent
    // partial and shadow the observed unbind.
    await writeSessionPrs(filePath, []);
    expect(await read()).toEqual([]);
    expect(await readSessionPrsDetailed(filePath)).toEqual({
      status: 'ok',
      prs: [],
    });
  });

  it('returns null for invalid JSON', async () => {
    await fs.writeFile(filePath, '{not json', 'utf-8');
    expect(await read()).toBeNull();
  });

  it.each([
    ['bare object (legacy single shape)', entry(1)],
    ['entry missing url', { prs: [{ number: 1, createdAt: 'x' }] }],
    ['entry non-integer number', { prs: [{ ...entry(1), number: 1.5 }] }],
    ['entry non-positive number', { prs: [entry(0)] }],
    [
      'entry non-http url',
      { prs: [{ ...entry(1), url: 'javascript:alert(1)' }] },
    ],
    [
      'entry url with a control character',
      { prs: [{ ...entry(1), url: 'https://github.com/o/r/pull/1\nforged' }] },
    ],
    [
      'entry url over 2048 characters',
      { prs: [{ ...entry(1), url: `https://github.com/${'a'.repeat(2048)}` }] },
    ],
    ['entry missing createdAt', { prs: [{ number: 1, url: entry(1).url }] }],
  ])('returns null for a malformed sidecar: %s', async (_label, value) => {
    await fs.writeFile(filePath, JSON.stringify(value), 'utf-8');
    expect(await read()).toBeNull();
  });

  it('drops malformed activity on read while preserving the PR binding and allowing refresh self-heal', async () => {
    await fs.writeFile(
      filePath,
      JSON.stringify({
        prs: [
          {
            ...entry(1),
            state: 'open',
            activity: { observedAt: 'not-a-time', checks: 'failing' },
          },
        ],
      }),
      'utf-8',
    );
    const detailed = await readSessionPrsDetailed(filePath);
    expect(detailed).toEqual({
      status: 'ok',
      prs: [{ ...entry(1), state: 'open' }],
      droppedSnapshots: [
        { number: 1, url: entry(1).url, fields: ['activity'] },
      ],
    });
    expect(detailed.status === 'ok' && 'activity' in detailed.prs[0]!).toBe(
      false,
    );
    expect(loggerMocks.warn).toHaveBeenCalledTimes(1);
    expect(loggerMocks.warn.mock.calls[0]?.[0]).toContain('#1 (activity)');

    const healthyActivity = {
      observedAt: '2026-12-04T10:00:00Z',
      checks: 'passing' as const,
    };
    expect(
      await update([
        1,
        { url: entry(1).url, state: 'open', activity: healthyActivity },
      ]),
    ).toBe(1);
    loggerMocks.warn.mockClear();
    expect(await readSessionPrsDetailed(filePath)).toEqual({
      status: 'ok',
      prs: [{ ...entry(1), state: 'open', activity: healthyActivity }],
    });
    expect(loggerMocks.warn).not.toHaveBeenCalled();
  });

  it('drops off-vocabulary source on read so subsequent upserts append and heal instead of replacing', async () => {
    for (const source of ['manual', 'unknown', 123, null]) {
      await fs.writeFile(
        filePath,
        JSON.stringify({
          prs: [
            {
              ...entry(19452),
              state: 'merged',
              source,
              role: 'fix',
              issues: [],
            },
          ],
        }),
        'utf-8',
      );
      loggerMocks.warn.mockClear();
      const detailed = await readSessionPrsDetailed(filePath);
      expect(detailed).toEqual({
        status: 'ok',
        prs: [
          {
            ...entry(19452),
            state: 'merged',
            role: 'fix',
            issues: [],
          },
        ],
        droppedSnapshots: [
          { number: 19452, url: entry(19452).url, fields: ['source'] },
        ],
      });
      expect(detailed.status === 'ok' && 'source' in detailed.prs[0]!).toBe(
        false,
      );
      expect(
        detailed.status === 'ok' && 'issuesDropped' in detailed.prs[0]!,
      ).toBe(false);
      expect(loggerMocks.warn).toHaveBeenCalledTimes(1);
      expect(loggerMocks.warn.mock.calls[0]?.[0]).toContain('#19452 (source)');
    }

    // Re-binding an already-present PR via upsertSessionPrs (CLI `/pr`) keeps
    // sibling bindings, upgrades source in place, and heals every dropped
    // source on disk instead of wiping the list down to the single candidate.
    await fs.writeFile(
      filePath,
      JSON.stringify({
        prs: [
          { ...entry(19452), state: 'merged', source: 'manual' },
          { ...entry(19461), state: 'open', source: 'manual' },
        ],
      }),
      'utf-8',
    );
    const rebind = await upsertSessionPrs(filePath, [
      {
        number: 19461,
        url: entry(19461).url,
        state: 'open',
        source: 'create',
      },
    ]);
    expect(rebind.added).toEqual([]);
    expect(rebind.alreadyBound).toEqual([19461]);
    expect(rebind.prs.map((pr) => pr.number)).toEqual([19452, 19461]);
    expect(rebind.prs[1]?.source).toBe('create');
    expect('source' in rebind.prs[0]!).toBe(false);
    loggerMocks.warn.mockClear();
    expect(await readSessionPrsDetailed(filePath)).toEqual({
      status: 'ok',
      prs: [
        { ...entry(19452), state: 'merged' },
        { ...entry(19461), state: 'open', source: 'create' },
      ],
    });
    expect(loggerMocks.warn).not.toHaveBeenCalled();

    // Appending a new PR via upsertSessionPr (Web Shell `/pr` / metadata PATCH)
    // likewise preserves existing bindings and clears the bad source on disk.
    await fs.writeFile(
      filePath,
      JSON.stringify({
        prs: [{ ...entry(19452), state: 'merged', source: 'manual' }],
      }),
      'utf-8',
    );
    const appended = await upsertSessionPr(filePath, {
      number: 19461,
      url: entry(19461).url,
      state: 'open',
      source: 'create',
    });
    expect(appended.map((pr) => pr.number)).toEqual([19452, 19461]);
    const persisted = JSON.parse(await readRaw()) as { prs: SessionPr[] };
    expect(persisted.prs.map((pr) => pr.number)).toEqual([19452, 19461]);
    expect('source' in persisted.prs[0]!).toBe(false);
    expect(persisted.prs[1]?.source).toBe('create');
  });

  it('drops off-vocabulary state on read while preserving sibling fields and allowing refresh self-heal', async () => {
    for (const state of ['draft', 'OPEN', 123, null]) {
      await fs.writeFile(
        filePath,
        JSON.stringify({
          prs: [
            {
              ...entry(10),
              state,
              source: 'create',
              role: 'review',
            },
          ],
        }),
        'utf-8',
      );
      loggerMocks.warn.mockClear();
      const detailed = await readSessionPrsDetailed(filePath);
      expect(detailed).toEqual({
        status: 'ok',
        prs: [{ ...entry(10), source: 'create', role: 'review' }],
        droppedSnapshots: [
          { number: 10, url: entry(10).url, fields: ['state'] },
        ],
      });
      expect(detailed.status === 'ok' && 'state' in detailed.prs[0]!).toBe(
        false,
      );
      expect(
        detailed.status === 'ok' && 'issuesDropped' in detailed.prs[0]!,
      ).toBe(false);
      expect(loggerMocks.warn).toHaveBeenCalledTimes(1);
      expect(loggerMocks.warn.mock.calls[0]?.[0]).toContain('#10 (state)');
    }

    // Refresh sweep rewrites the authoritative state and heals the file.
    await fs.writeFile(
      filePath,
      JSON.stringify({
        prs: [{ ...entry(10), state: 'draft', source: 'manual' }],
      }),
      'utf-8',
    );
    expect(await update([10, { url: entry(10).url, state: 'open' }])).toBe(1);
    loggerMocks.warn.mockClear();
    expect(await readSessionPrsDetailed(filePath)).toEqual({
      status: 'ok',
      prs: [{ ...entry(10), state: 'open' }],
    });
    expect(loggerMocks.warn).not.toHaveBeenCalled();
  });

  it('drops combined malformed metadata and snapshot fields while preserving valid identity and role', async () => {
    await fs.writeFile(
      filePath,
      JSON.stringify({
        prs: [
          {
            ...entry(11),
            state: 'draft',
            source: 'manual',
            role: 'verify',
            activity: { observedAt: 'not-a-time' },
            issues: [19110],
          },
        ],
      }),
      'utf-8',
    );
    const detailed = await readSessionPrsDetailed(filePath);
    expect(detailed).toEqual({
      status: 'ok',
      prs: [{ ...entry(11), role: 'verify', issuesDropped: true }],
      droppedSnapshots: [
        {
          number: 11,
          url: entry(11).url,
          fields: ['state', 'source', 'activity', 'issues'],
        },
      ],
    });
    expect(loggerMocks.warn).toHaveBeenCalledTimes(1);
    expect(loggerMocks.warn.mock.calls[0]?.[0]).toContain(
      '#11 (state, source, activity, issues)',
    );
  });

  it('still rejects off-vocabulary state or source at the write boundary', async () => {
    await seed({ ...entry(1), state: 'open', source: 'create' });
    const before = await readRaw();
    expect(
      await upsertSessionPr(filePath, {
        number: 2,
        url: entry(2).url,
        source: 'manual' as never,
      }),
    ).toEqual([{ ...entry(1), state: 'open', source: 'create' }]);
    expect(
      await upsertSessionPr(filePath, {
        number: 2,
        url: entry(2).url,
        state: 'draft' as never,
      }),
    ).toEqual([{ ...entry(1), state: 'open', source: 'create' }]);
    const batch = await upsertSessionPrs(filePath, [
      { number: 2, url: entry(2).url, source: 'manual' as never },
      { number: 3, url: entry(3).url, state: 'draft' as never },
    ]);
    expect(batch.added).toEqual([]);
    expect(batch.unresolved).toEqual([2, 3]);
    expect(await readRaw()).toBe(before);

    // Same-URL in-place upgrades in upsertSessionPrs must enforce the same
    // write boundary (even when a weak persisted source like 'review' has a
    // lower authority rank than the default rank returned for unknown strings).
    await seed({ ...entry(4), state: 'open', source: 'review' });
    const beforeUpgrade = await readRaw();
    for (const bad of [
      { number: 4, url: entry(4).url, source: 'manual' as never },
      { number: 4, url: entry(4).url, state: 'draft' as never },
      { number: 4, url: entry(4).url, role: 'triage' as never },
    ]) {
      const upgraded = await upsertSessionPrs(filePath, [bad]);
      expect(upgraded.added).toEqual([]);
      expect(upgraded.alreadyBound).toEqual([4]);
      expect(await readRaw()).toBe(beforeUpgrade);
    }
    expect(await readSessionPrsDetailed(filePath)).toEqual({
      status: 'ok',
      prs: [{ ...entry(4), state: 'open', source: 'review' }],
    });
  });

  it('still fails closed when another entry violates identity or role alongside a malformed field', async () => {
    await fs.writeFile(
      filePath,
      JSON.stringify({
        prs: [
          { ...entry(1), issues: [19110] },
          { ...entry(2), url: 'javascript:alert(1)' },
        ],
      }),
      'utf-8',
    );
    expect(await readSessionPrsDetailed(filePath)).toEqual({
      status: 'invalid',
    });
    expect(loggerMocks.warn).not.toHaveBeenCalled();

    // Off-vocabulary source/state on one entry must not bypass identity/role
    // fail-closed on a sibling entry either.
    await fs.writeFile(
      filePath,
      JSON.stringify({
        prs: [
          { ...entry(1), source: 'manual', state: 'draft' },
          { ...entry(2), role: 'triage' },
        ],
      }),
      'utf-8',
    );
    expect(await readSessionPrsDetailed(filePath)).toEqual({
      status: 'invalid',
    });
    expect(loggerMocks.warn).not.toHaveBeenCalled();
  });

  it('fails closed when the post-sanitization re-check rejects a surviving strict-only field', async () => {
    for (const malformed of [
      { ...entry(1), state: 'draft', issuesDropped: false },
      { ...entry(1), source: 'manual', issuesDropped: false },
    ]) {
      await fs.writeFile(
        filePath,
        JSON.stringify({ prs: [malformed] }),
        'utf-8',
      );
      loggerMocks.warn.mockClear();
      expect(await readSessionPrsDetailed(filePath)).toEqual({
        status: 'invalid',
      });
      expect(loggerMocks.warn).not.toHaveBeenCalled();
    }
  });

  it('overwrites a core-invalid multi-entry sidecar with the new binding on explicit upsert recovery', async () => {
    // Core corruption (e.g. an unknown role alongside a valid entry) voids
    // the entire sidecar on read; explicit upsert recovers the file to the
    // newly bound entry rather than leaving the session permanently deadlocked.
    await fs.writeFile(
      filePath,
      JSON.stringify({
        prs: [
          { ...entry(100), state: 'open' },
          { ...entry(101), state: 'open', role: 'triage' },
        ],
      }),
      'utf-8',
    );
    expect(await readSessionPrsDetailed(filePath)).toEqual({
      status: 'invalid',
    });

    await upsertSessionPrs(filePath, [
      { number: 200, url: entry(200).url, state: 'open' },
    ]);
    const after = JSON.parse(await readRaw()) as { prs: SessionPr[] };
    expect(after.prs.map((pr) => pr.number)).toEqual([200]);
    expect(after.prs[0]?.url).toBe(entry(200).url);
  });

  it('propagates the caller abort reason', async () => {
    const controller = new AbortController();
    const reason = new Error('pr sidecar read cancelled');
    controller.abort(reason);

    await expect(
      readSessionPrs(filePath, { signal: controller.signal }),
    ).rejects.toBe(reason);
  });
});

describe('upsertSessionPr', () => {
  /** Binds 42 while a foreign holder has the lock; `release` lets it land. */
  async function expectBindWaitsFor(
    release: () => Promise<void>,
    expected: number[],
    whileHeld = () => {},
  ) {
    let resolved = false;
    const pending = bind(42).then((prs) => {
      resolved = true;
      return prs;
    });
    await sleep(60);
    expect(resolved).toBe(false);
    whileHeld();
    await release();
    expect(numbers(await pending)).toEqual(expected);
  }

  it('appends bindings in binding order', async () => {
    await bind(100);
    expect(numbers(await bind(101))).toEqual([100, 101]);
  });

  it('re-binding the same PR refreshes it and moves it to latest', async () => {
    await seed(entry(100), entry(101));
    const prs = await bind(100, {
      url: 'https://github.com/owner/repo/pull/100?updated=1',
    });
    // Same PR, query-string variant: state carries over, but a re-bind is a
    // fresh binding (latest slot, new createdAt): the backfill cap planner
    // needs that to tell a concurrent re-bind from an untouched snapshot entry.
    expect(numbers(prs)).toEqual([101, 100]);
    expect(prs[1]?.url).toContain('updated=1');
    expect(prs[1]?.createdAt).not.toBe(entry(100).createdAt);
  });

  it('re-binding the same number to another repo moves it to latest', async () => {
    await bind(100);
    await bind(101);
    const prs = await bind(100, { url: pull('other/repo', 100) });
    expect(numbers(prs)).toEqual([101, 100]);
  });

  it('caps the list at SESSION_PR_LIST_LIMIT, dropping the oldest', async () => {
    for (let i = 1; i <= SESSION_PR_LIST_LIMIT + 2; i++) await bind(i);
    const prs = await read();
    expect(prs).toHaveLength(SESSION_PR_LIST_LIMIT);
    expect(prs?.[0]?.number).toBe(3);
    expect(prs?.[SESSION_PR_LIST_LIMIT - 1]?.number).toBe(
      SESSION_PR_LIST_LIMIT + 2,
    );
  });

  it('stamps the candidate source on a different-URL re-bind', async () => {
    // The same number in another repository is another PR: no known entry
    // matches, so an explicit `review` must persist as such instead of
    // losing to the absent entry's higher pre-provenance rank.
    await seed({ ...entry(5), url: pull('repo-a/r', 5), source: 'create' });
    const prs = await bind(5, { url: pull('repo-b/r', 5), source: 'review' });
    expect(prs).toHaveLength(1);
    expect(prs[0]).toMatchObject({
      url: pull('repo-b/r', 5),
      source: 'review',
    });
  });

  it('caps by provenance authority like the batch writer', async () => {
    // Every writer caps the same way: a GitDialog create on a full list must
    // evict the oldest REVIEWED entry, never the created binding at the head.
    const seeded = headThenReviews({ ...entry(1), source: 'create' }, 2);
    await seed(...seeded);
    const prs = await bind(11, { source: 'create' });
    expect(numbers(prs)).toEqual([1, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(prs[0]).toEqual(seeded[0]);
    expect(await read()).toEqual(prs);
  });

  it('waits for a foreign file-lock holder before mutating', async () => {
    // The lock must reach ACROSS processes: a writer holding the sidecar's
    // proper-lockfile lock (daemon sweep vs. binding session child, either way)
    // delays the mutation until release instead of interleaving with it.
    await bind(41);
    const release = await lockfile.lock(filePath, { retries: 0 });
    await expectBindWaitsFor(release, [41, 42]);
  });

  it('persists a binding when a foreign holder unlinks the sidecar before releasing', async () => {
    // Regression: a holder whose mutation wrote nothing unlinked the empty file
    // the lock had materialized; an acquisition that resolved the realpath
    // before retrying failed ENOENT and lost the queued binding. The lock is
    // path-based now: the file need not exist when the lock lands.
    await bind(41);
    const release = await lockfile.lock(filePath, { retries: 0 });
    const pending = bind(42);
    await sleep(30);
    await fs.unlink(filePath);
    await release();
    const prs = await pending;
    expect(numbers(prs)).toEqual([42]);
    expect(await read()).toEqual(prs);
  });

  it('locks an absent sidecar without materializing it', async () => {
    // The holder locks the canonical path (where a realpath-resolving holder's
    // lock lands too). While the mutation waits no empty file may appear: a
    // session that never binds must not accumulate stray sidecars, and a
    // concurrent reader must see "no bindings", not an empty file.
    const canonical = path.join(
      await fs.realpath(tmpDir),
      path.basename(filePath),
    );
    const release = await lockfile.lock(canonical, {
      realpath: false,
      retries: 0,
    });
    await expectBindWaitsFor(release, [42], () =>
      expect(existsSync(filePath)).toBe(false),
    );
  });

  it('serializes concurrent upserts so no binding is dropped', async () => {
    // Without the per-path queue, interleaved read-modify-write cycles let a
    // later writer overwrite an earlier binding (read [] → read [] → write [A]
    // → write [B]).
    await Promise.all([bind(100), bind(101), bind(102)]);
    expect(numbers(await read())).toEqual([100, 101, 102]);
  });

  it('rejects an over-long URL at the write boundary', async () => {
    // The read side rejects the WHOLE list on one invalid entry, so a poisoned
    // write would erase every earlier binding from the badge and the refresh
    // sweep; the write boundary must decline it.
    await bind(41);
    const poisoned = await bind(42, {
      url: `https://github.com/owner/repo/pull/${'9'.repeat(
        SESSION_PR_URL_MAX_LENGTH,
      )}`,
    });
    expect(numbers(poisoned)).toEqual([41]);
    await bind(43);
    expect(numbers(await read())).toEqual([41, 43]);
  });

  it('rejects a control-character URL at the write boundary', async () => {
    await bind(51);
    const poisoned = await bind(52, {
      url: 'https://github.com/owner/repo/pull/52\u001b[forged',
    });
    expect(numbers(poisoned)).toEqual([51]);
    expect(await read()).not.toBeNull();
  });

  it('lets an explicitly supplied source win over the persisted one', async () => {
    // Backfill binds transcript-mentioned PRs as reviews (authority 0); a
    // later explicit bind of the same number must upgrade the provenance —
    // the persisted source survives only a re-bind that does not name one.
    await seed({ ...entry(10), source: 'review' });
    const prs = await bind(10, { state: 'open', source: 'create' });
    expect(prs[0]?.source).toBe('create');
    expect((await read())?.[0]?.source).toBe('create');
  });

  it('never downgrades the persisted provenance on a weaker explicit source', async () => {
    // The worktree convention binding names the PR the session exists for;
    // a client-driven metadata re-bind stamping 'create' must not drop it
    // into the rank the tail cap evicts first.
    await seed({ ...entry(42), source: 'worktree' });
    const prs = await bind(42, { state: 'open', source: 'create' });
    expect(prs[0]?.source).toBe('worktree');
    expect((await read())?.[0]?.source).toBe('worktree');
  });

  it('re-bind of the same PR moves it to latest with a fresh createdAt', async () => {
    // A re-bind is a fresh binding (latest slot, new createdAt): the backfill
    // cap planner needs that to tell a concurrent re-bind from an untouched
    // snapshot entry. State-only refreshes (updateSessionPrStates) keep order.
    await seed({ ...entry(100), state: 'open' }, entry(101));
    const prs = await bind(100, { state: 'merged' });
    expect(numbers(prs)).toEqual([101, 100]);
    expect(prs[1]?.state).toBe('merged');
    expect(prs[1]?.createdAt).not.toBe(entry(100).createdAt);
    expect(await read()).toEqual(prs);
  });
});

describe('upsertSessionPr failure handling', () => {
  it('surfaces the failure to the caller without leaking an unhandled rejection', async () => {
    // The queue cleanup chain derives from the upsert promise; a derived
    // finally/catch would reject unhandled on every sidecar I/O failure even
    // though callers await the returned promise.
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    try {
      // filePath does not exist and its would-be parent path component is a
      // regular file once created below, so both the read (ENOTDIR) and any
      // mkdir/write fail.
      await fs.writeFile(filePath, 'blocker', 'utf-8');
      const blockedPath = path.join(filePath, 'nested.pr.json');
      await expect(upsertSessionPr(blockedPath, cand(1))).rejects.toThrow();
      // Give the rejection a turn to be reported as unhandled if the
      // cleanup chain does not absorb it.
      await sleep(20);
      expect(unhandled).toHaveLength(0);
      // A failed predecessor must not wedge the queue: a retry of the same
      // (still blocked) path gets its own rejection instead of hanging behind
      // the dead predecessor, and other paths keep working.
      await expect(upsertSessionPr(blockedPath, cand(2))).rejects.toThrow();
      const recovered = path.join(tmpDir, 'recovered.pr.json');
      await expect(upsertSessionPr(recovered, cand(3))).resolves.toHaveLength(
        1,
      );
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });
});

describe('upsertSessionPr state', () => {
  it('persists an explicit state', async () => {
    const prs = await bind(100, { state: 'open' });
    expect(prs[0]?.state).toBe('open');
    expect(await read()).toEqual(prs);
  });

  it('preserves the known state on a stateless re-bind', async () => {
    await bind(100, { state: 'merged' });
    const prs = await bind(100);
    expect(prs).toHaveLength(1);
    expect(prs[0]?.state).toBe('merged');
  });

  it('does not inherit state across a URL change', async () => {
    // The same number in another repository is another PR: inheriting the
    // previous entry's terminal 'merged' would poison the new binding
    // permanently — the sweep never re-queries merged entries.
    await seed({ ...entry(5), state: 'merged' });
    const prs = await bind(5, { url: pull('other/repo', 5) });
    expect(prs).toHaveLength(1);
    expect(prs[0]?.url).toBe(pull('other/repo', 5));
    expect(prs[0]?.state).toBeUndefined();
    expect((await read())?.[0]?.state).toBeUndefined();
  });
});

describe('binding roles', () => {
  it('sets, preserves, and clears the role through upsertSessionPr', async () => {
    await bind(100, { role: 'fix' });
    expect((await read())?.[0]?.role).toBe('fix');
    // An omitted role preserves the known one (a rename or state refresh
    // must not silently untype the binding).
    await bind(100, { state: 'open' });
    expect((await read())?.[0]?.role).toBe('fix');
    // null is the explicit clear.
    await upsertSessionPr(filePath, {
      number: 100,
      url: entry(100).url,
      role: null,
    });
    expect((await read())?.[0]?.role).toBeUndefined();
  });

  it('does not inherit the role across a URL change', async () => {
    await seed({ ...entry(5), role: 'review' });
    const prs = await bind(5, { url: pull('other/repo', 5) });
    expect(prs[0]?.role).toBeUndefined();
  });

  it('declines an entry whose role is outside the closed vocabulary', async () => {
    await seed(entry(5));
    const before = await read();
    const prs = await upsertSessionPr(filePath, {
      number: 5,
      url: entry(5).url,
      role: 'triage' as never,
    });
    expect(prs).toEqual(before);
  });

  it('reads a sidecar with an unknown role as invalid, not unbound', async () => {
    await fs.writeFile(
      filePath,
      JSON.stringify({
        prs: [{ ...entry(5), role: 'triage' }],
      }),
    );
    expect(await readSessionPrsDetailed(filePath)).toEqual({
      status: 'invalid',
    });
  });

  it('upsertSessionPrs stamps a role only where none exists', async () => {
    // A fresh command-position binding carries its role.
    await upsertSessionPrs(filePath, [
      { number: 100, url: entry(100).url, role: 'review' },
    ]);
    expect((await read())?.[0]?.role).toBe('review');
    // A later re-offer (another /review, or a verify of the same PR) never
    // overwrites the persisted role — an explicit metadata-route role
    // outranks every backfill.
    await upsertSessionPrs(filePath, [
      { number: 100, url: entry(100).url, role: 'verify' },
    ]);
    expect((await read())?.[0]?.role).toBe('review');
    // An untyped entry is stamped by the first offer that carries a role.
    await upsertSessionPrs(filePath, [{ number: 101, url: entry(101).url }]);
    await upsertSessionPrs(filePath, [
      { number: 101, url: entry(101).url, role: 'verify' },
    ]);
    expect((await read())?.find((pr) => pr.number === 101)?.role).toBe(
      'verify',
    );
  });

  it('mergeSessionPrLists lets the newer half win, preserving an explicit clear', () => {
    // A missing role on the newer half can be an explicit `role: null`
    // clear, not a pre-role binding: resurrecting the older role would
    // re-enable instructions the operator removed (split-sidecar restore).
    const older: SessionPr = {
      ...entry(5),
      createdAt: '2026-08-01T00:00:00.000Z',
      role: 'fix',
    };
    const newer: SessionPr = {
      ...entry(5),
      createdAt: '2026-08-02T00:00:00.000Z',
    };
    expect(mergeSessionPrLists([older], [newer])[0]?.role).toBeUndefined();
    expect(mergeSessionPrLists([newer], [older])[0]?.role).toBeUndefined();
    // A newer role still wins over an older one.
    const newerTyped: SessionPr = { ...newer, role: 'review' };
    expect(mergeSessionPrLists([older], [newerTyped])[0]?.role).toBe('review');
  });

  it('restoring a split sidecar does not resurrect a cleared role', async () => {
    // Archive stopped after moving the transcript: the active half keeps
    // the role; the operator then clears the archived binding through the
    // metadata route (newer, role-less). Restoring merges the halves and
    // the explicit clear must survive.
    const activePath = path.join(tmpDir, 'active.pr.json');
    const archivePath = path.join(tmpDir, 'archive.pr.json');
    const seeded: SessionPr = {
      ...entry(5),
      createdAt: '2026-08-01T00:00:00.000Z',
      role: 'fix',
    };
    await writeSessionPrs(activePath, [seeded]);
    await writeSessionPrs(archivePath, [seeded]);
    await upsertSessionPr(archivePath, {
      number: 5,
      url: entry(5).url,
      role: null,
    });
    expect((await readSessionPrs(archivePath))?.[0]?.role).toBeUndefined();
    await moveSessionPrSidecar(archivePath, activePath);
    expect((await readSessionPrs(activePath))?.[0]?.role).toBeUndefined();
  });
});

describe('upsertSessionPrs', () => {
  const offer = (...candidates: Parameters<typeof upsertSessionPrs>[1]) =>
    upsertSessionPrs(filePath, candidates);
  const offers = (...ns: number[]) => offer(...ns.map((n) => cand(n)));
  /** PR 5 bound in repo-a on 2026-08-01 with `source`. */
  const repoA5 = (source: SessionPr['source']): SessionPr => ({
    number: 5,
    url: pull('repo-a/r', 5),
    createdAt: '2026-08-01T00:00:00.000Z',
    source,
  });

  it('leaves same-URL already-bound numbers untouched (position and createdAt)', async () => {
    await seed(entry(100), entry(101));
    const result = await offers(100, 102);
    expect(result.added).toEqual([102]);
    expect(result.alreadyBound).toEqual([100]);
    const persisted = await read();
    expect(numbers(persisted)).toEqual([100, 101, 102]);
    expect(persisted?.[0]).toEqual(entry(100));
  });

  it('repairs a stateless same-URL binding with an explicit state, keeping position and createdAt', async () => {
    // A manual re-bind resolves state through gh after a stateless degrade:
    // the snapshot must land in place, not be dropped as "already bound".
    await seed({ ...entry(100), state: undefined }, entry(101));
    const result = await offer(cand(100, { state: 'merged' }));
    expect(result.added).toEqual([]);
    expect(result.alreadyBound).toEqual([100]);
    const persisted = await read();
    expect(numbers(persisted)).toEqual([100, 101]);
    expect(persisted?.[0]?.state).toBe('merged');
    expect(persisted?.[0]?.createdAt).toBe(entry(100).createdAt);
  });

  it('repairs a stale same-URL state in place, keeping position and createdAt', async () => {
    // The other half of the in-place repair: a persisted state that has gone
    // stale (open → merged) is refreshed, not left as-is.
    await seed({ ...entry(100), state: 'open' }, entry(101));
    const result = await offer(cand(100, { state: 'merged' }));
    expect(result.added).toEqual([]);
    expect(result.alreadyBound).toEqual([100]);
    const persisted = await read();
    expect(numbers(persisted)).toEqual([100, 101]);
    expect(persisted?.[0]?.state).toBe('merged');
    expect(persisted?.[0]?.createdAt).toBe(entry(100).createdAt);
  });

  it('preserves a terminal state when a same-URL re-bind offers no state', async () => {
    // The candidate.state !== undefined half of the repair guard: /pr's
    // degrade arm produces a stateless candidate, and re-binding an already
    // merged PR while gh is down must NOT erase the known state. Dropping
    // that clause makes upgraded.state = undefined and reds this test.
    await seed({ ...entry(100), state: 'merged' }, entry(101));
    const result = await offer(cand(100));
    expect(result.added).toEqual([]);
    expect(result.alreadyBound).toEqual([100]);
    const persisted = await read();
    expect(numbers(persisted)).toEqual([100, 101]);
    expect(persisted?.[0]?.state).toBe('merged');
    expect(persisted?.[0]?.createdAt).toBe(entry(100).createdAt);
  });

  it('re-binds a number whose persisted entry points at another repository', async () => {
    // Same number, other repo = another PR: a gh-verified create colliding
    // with another repo's binding must replace it (fresh createdAt, source
    // upgrade, no state carry-over), not be dropped on the bare number.
    const foreign = repoA5('review');
    await seed(foreign);
    const result = await offer(
      cand(5, { url: pull('repo-b/r', 5), state: 'open', source: 'create' }),
    );
    expect(result.added).toEqual([5]);
    expect(result.alreadyBound).toEqual([]);
    expect(result.prs).toHaveLength(1);
    expect(result.prs[0]).toMatchObject({
      number: 5,
      url: pull('repo-b/r', 5),
      state: 'open',
      source: 'create',
    });
    expect(result.prs[0]?.createdAt).not.toBe(foreign.createdAt);
    expect(await read()).toEqual(result.prs);
  });

  it('never carries provenance across a URL change', async () => {
    // The replaced entry's source belongs to the PR it named (create over a
    // foreign worktree binding is `create`, review over a foreign create is
    // `review`): the singular upsert's boundary too (match = number AND url).
    await seed(repoA5('worktree'));
    for (const [repo, source] of [
      ['repo-b', 'create'],
      ['repo-c', 'review'],
    ] as const) {
      const url = pull(`${repo}/r`, 5);
      const result = await offer({ number: 5, url, source });
      expect(result.prs[0]).toMatchObject({ url, source });
    }
    const unstamped = await offer(cand(5, { url: pull('repo-d/r', 5) }));
    expect(unstamped.prs[0]?.source).toBeUndefined();
  });

  it('upgrades the source in place when a same-URL re-offer is stronger', async () => {
    // Backfill binds a reviewed number, then finds the session exists for it
    // (worktree convention): the re-offer upgrades the provenance WITHOUT
    // moving the entry or refreshing createdAt, so the badge's binding-time
    // order is never falsified.
    const reviewed: SessionPr = { ...entry(42), source: 'review' };
    await seed(entry(41), reviewed);
    const result = await offer(cand(42, { source: 'worktree' }));
    expect(result.added).toEqual([]);
    expect(result.alreadyBound).toEqual([42]);
    expect(numbers(result.prs)).toEqual([41, 42]);
    expect(result.prs[1]).toEqual({ ...reviewed, source: 'worktree' });
    expect(await read()).toEqual(result.prs);
  });

  it('caps the merged list once, keeping the newest entries', async () => {
    await seed(...fullList());
    const result = await offers(101, 102);
    expect(result.prs).toHaveLength(SESSION_PR_LIST_LIMIT);
    // The single capped write drops the oldest seeded entries; the new
    // bindings survive at the tail.
    expect(numbers(result.prs)).toEqual([
      ...Array.from({ length: SESSION_PR_LIST_LIMIT - 2 }, (_, i) => i + 3),
      101,
      102,
    ]);
    expect(result.added).toEqual([101, 102]);
    // Seeded survivors keep their original createdAt.
    expect(result.prs[0]?.createdAt).toBe(entry(3).createdAt);
    expect(await read()).toEqual(result.prs);
  });

  it('keeps a binding a concurrent writer lands while the batch runs', async () => {
    // The batch reads INSIDE the locked mutation: a concurrently landed
    // binding is part of the read and survives the capped write.
    await seed(...fullList());
    await Promise.all([offers(101, 102), bind(999)]);
    const persisted = await read();
    expect(persisted).toHaveLength(SESSION_PR_LIST_LIMIT);
    expect(numbers(persisted)).toContain(999);
    expect(numbers(persisted)).toContain(101);
    expect(numbers(persisted)).toContain(102);
  });

  it('returns no write when every input number is already bound', async () => {
    await seed(entry(100));
    await expectUntouched(async () => {
      const result = await offers(100);
      expect(result.added).toEqual([]);
      expect(result.alreadyBound).toEqual([100]);
    });
  });

  it('evicts the oldest positions first among equally-ranked entries', async () => {
    // Pre-provenance entries all rank equal, so the cap drops the oldest
    // positions: being offered protects nothing, and an already-bound number
    // keeps its entry untouched only while it survives the rank.
    await seed(...fullList());
    const result = await offers(1, 11, 12);
    expect(result.added).toEqual([11, 12]);
    expect(result.alreadyBound).toEqual([1]);
    expect(numbers(result.prs)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(result.prs[0]).toEqual(entry(3));
    expect(await read()).toEqual(result.prs);
  });

  it('never evicts a created binding under an accumulation of reviewed numbers', async () => {
    // The created PR sits at the head while backfill keeps re-offering
    // reviewed numbers; once the list overflows, eviction by offered-or-not
    // would drop the never-re-offered created binding. Rank must protect it.
    await seed(...headThenReviews({ ...entry(100), source: 'create' }, 1));
    const result = await offer(
      ...Array.from({ length: SESSION_PR_LIST_LIMIT }, (_, i) =>
        cand(i + 1, { source: 'review' }),
      ),
    );
    expect(result.added).toEqual([10]);
    expect(result.alreadyBound).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(numbers(result.prs)).toEqual([100, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(result.prs[0]?.source).toBe('create');
    expect(await read()).toEqual(result.prs);
  });

  it('keeps the convention binding when a create lands on a full list', async () => {
    // The shell hook offers a single created candidate; inserting it at the
    // cap must evict the weakest entry, not the head — the head is the
    // worktree convention binding the session exists for.
    const seeded = headThenReviews({ ...entry(7), source: 'worktree' }, 21);
    await seed(...seeded);
    const result = await offer(cand(42, { state: 'open', source: 'create' }));
    expect(result.added).toEqual([42]);
    expect(numbers(result.prs)).toEqual([
      7, 22, 23, 24, 25, 26, 27, 28, 29, 42,
    ]);
    expect(result.prs[0]).toEqual(seeded[0]);
  });

  it('drops a weak candidate instead of displacing strong bindings at the cap', async () => {
    await seed(
      ...fullList().map((pr) => ({ ...pr, source: 'create' as const })),
    );
    const result = await offer(cand(99, { source: 'review' }));
    expect(result.added).toEqual([]);
    expect(numbers(result.prs)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('persists candidate source and preserves the source of already-bound numbers', async () => {
    const result = await offer(
      { number: 7, url: entry(7).url, source: 'worktree' },
      { number: 8, url: entry(8).url, source: 'review' },
    );
    expect(result.prs.map((p) => p.source)).toEqual(['worktree', 'review']);
    const reoffered = await offers(7);
    expect(reoffered.alreadyBound).toEqual([7]);
    expect(reoffered.prs[0]?.source).toBe('worktree');
  });

  it('leaves no stray sidecar when a batch writes nothing', async () => {
    // The lock is path-based and never materializes its target; a mutation
    // that ends without a write leaves nothing behind, or a session that
    // never bound a PR would accumulate an empty sidecar.
    const result = await offer({ number: 7 });
    expect(result.unresolved).toEqual([7]);
    expect(result.added).toEqual([]);
    expect(existsSync(filePath)).toBe(false);
  });

  it('reports url-less candidates as unresolved, counting already-bound ones separately', async () => {
    await seed(entry(100));
    const result = await offer(
      { number: 7 },
      { number: 100 },
      { number: 8, url: entry(8).url },
    );
    expect(result.added).toEqual([8]);
    expect(result.alreadyBound).toEqual([100]);
    expect(result.unresolved).toEqual([7]);
    expect(numbers(result.prs)).toEqual([100, 8]);
    expect(await read()).toEqual(result.prs);
  });

  it('does not carry state onto a same-numbered PR of another repository', async () => {
    await bind(100, { url: pull('repo-a/owner', 100), state: 'merged' });
    const prs = await bind(100, { url: pull('repo-b/owner', 100) });
    expect(prs).toHaveLength(1);
    expect(prs[0]?.url).toBe(pull('repo-b/owner', 100));
    expect(prs[0]?.state).toBeUndefined();
  });

  it('carries state when the re-bind spells the same PR differently', async () => {
    await bind(100, {
      url: 'https://github.com/Owner/Repo/pull/100/',
      state: 'merged',
    });
    const prs = await bind(100, {
      url: 'https://github.com/owner/repo/pull/100?v=2',
    });
    expect(prs[0]?.state).toBe('merged');
  });
});

describe('updateSessionPrStates', () => {
  it('rewrites states in place without touching order or createdAt', async () => {
    await seed(
      { ...entry(100), state: 'open' },
      { ...entry(101), state: 'open' },
    );
    const changed = await update(stamp(100, 'merged'), stamp(101, 'open'));
    // Only the entry whose state actually differs counts as rewritten.
    expect(changed).toBe(1);
    const persisted = await read();
    expect(numbers(persisted)).toEqual([100, 101]);
    expect(persisted?.[0]?.state).toBe('merged');
    expect(persisted?.[0]?.createdAt).toBe(entry(100).createdAt);
    expect(persisted?.[1]?.state).toBe('open');
  });

  it('returns 0 without writing when nothing changes', async () => {
    await seed({ ...entry(100), state: 'merged' });
    await expectUntouched(async () => {
      expect(await update(stamp(100, 'merged'))).toBe(0);
    });
  });

  it('round-trips activity and treats an identical snapshot as unchanged', async () => {
    const activity = {
      observedAt: '2026-12-01T10:00:00Z',
      headSha: 'a'.repeat(40),
      mergeable: 'conflicting' as const,
      checks: 'failing' as const,
      failingChecks: ['CI / unit'],
      pendingChecks: ['CI / e2e'],
      pendingChecksTotal: 3,
      latestComment: {
        id: 'IC_abc',
        createdAt: '2026-12-01T09:55:00Z',
        author: 'octocat',
      },
    };
    await seed({ ...entry(100), state: 'open' });
    expect(
      await update([100, { url: entry(100).url, state: 'open', activity }]),
    ).toBe(1);
    expect((await read())?.[0]?.activity).toEqual(activity);
    await expectUntouched(async () => {
      expect(
        await update([
          100,
          { url: entry(100).url, state: 'open', activity: { ...activity } },
        ]),
      ).toBe(0);
    });
  });

  it('writes pending-only activity changes and rejects malformed pending fields', async () => {
    const base = {
      observedAt: '2026-12-01T10:00:00Z',
      checks: 'failing' as const,
      failingChecks: ['CI / unit'],
      pendingChecks: ['CI / e2e'],
      pendingChecksTotal: 3,
    };
    await seed({ ...entry(100), state: 'open', activity: base });

    const renamed = { ...base, pendingChecks: ['CI / browser'] };
    expect(
      await update([
        100,
        { url: entry(100).url, state: 'open', activity: renamed },
      ]),
    ).toBe(1);

    const recounted = { ...renamed, pendingChecksTotal: 4 };
    expect(
      await update([
        100,
        { url: entry(100).url, state: 'open', activity: recounted },
      ]),
    ).toBe(1);
    expect((await read())?.[0]?.activity).toEqual(recounted);
    await expectUntouched(async () => {
      expect(
        await update([
          100,
          { url: entry(100).url, state: 'open', activity: { ...recounted } },
        ]),
      ).toBe(0);
    });

    for (const invalid of [
      { ...recounted, pendingChecks: ['a', 'b', 'c', 'd', 'e', 'f'] },
      { ...recounted, pendingChecksTotal: 0 },
      { ...recounted, pendingChecksTotal: 10_001 },
    ]) {
      expect(
        await update([
          100,
          { url: entry(100).url, state: 'open', activity: invalid },
        ]),
      ).toBe(0);
      expect((await read())?.[0]?.activity).toEqual(recounted);
    }
  });

  it('preserves activity when a lifecycle-only refresh omits it', async () => {
    const activity = {
      observedAt: '2026-12-01T10:00:00Z',
      checks: 'passing' as const,
    };
    await seed({ ...entry(100), state: 'open', activity });
    expect(await update(stamp(100, 'merged'))).toBe(1);
    expect((await read())?.[0]?.activity).toEqual(activity);
  });

  it('clears historical activity only when a terminal view explicitly supplies null', async () => {
    await seed({
      ...entry(100),
      state: 'closed',
      activity: {
        observedAt: '2026-12-01T10:00:00Z',
        checks: 'failing' as const,
        failingChecks: ['CI / unit'],
      },
    });
    expect(
      await update([
        100,
        { url: entry(100).url, state: 'closed', activity: null },
      ]),
    ).toBe(1);
    expect((await read())?.[0]).toEqual({ ...entry(100), state: 'closed' });
    await expectUntouched(async () => {
      expect(
        await update([
          100,
          { url: entry(100).url, state: 'closed', activity: null },
        ]),
      ).toBe(0);
    });
  });

  it('rejects malformed activity updates in updateSessionPrStates without corrupting the sidecar', async () => {
    await seed({ ...entry(100), state: 'open' });
    const overlongParseableTs = `2026-12-01T10:00:00.${'0'.repeat(58)}Z`;
    expect(overlongParseableTs.length).toBeGreaterThan(64);
    expect(Number.isFinite(Date.parse(overlongParseableTs))).toBe(true);
    const badActivity = {
      observedAt: overlongParseableTs,
      checks: 'failing' as const,
    };
    expect(
      await update([
        100,
        { url: entry(100).url, state: 'open', activity: badActivity },
      ]),
    ).toBe(0);
    const overlongIdActivity = {
      observedAt: '2026-12-01T10:00:00Z',
      checks: 'passing' as const,
      latestComment: {
        id: 'x'.repeat(257),
        createdAt: '2026-12-01T10:00:00Z',
      },
    };
    expect(
      await update([
        100,
        { url: entry(100).url, state: 'open', activity: overlongIdActivity },
      ]),
    ).toBe(0);
    expect(await read()).toEqual([{ ...entry(100), state: 'open' }]);
  });

  it('round-trips and validates isDraft, mergeStateStatus, and unresolvedReviewThreads', async () => {
    const base = {
      observedAt: '2026-12-01T10:00:00Z',
      commentsObservedAt: '2026-12-01T10:00:00Z',
      headSha: 'a'.repeat(40),
      isDraft: true,
      mergeable: 'mergeable' as const,
      mergeStateStatus: 'clean' as const,
      checks: 'passing' as const,
      unresolvedReviewThreads: 3,
      unresolvedReviewThreadsTruncated: true as const,
    };
    await seed({ ...entry(100), state: 'open' });
    expect(
      await update([
        100,
        { url: entry(100).url, state: 'open', activity: base },
      ]),
    ).toBe(1);
    expect((await read())?.[0]?.activity).toEqual(base);

    // Repeating the same extended activity is a no-op.
    await expectUntouched(async () => {
      expect(
        await update([
          100,
          { url: entry(100).url, state: 'open', activity: { ...base } },
        ]),
      ).toBe(0);
    });

    // Single-field updates pin every new equality clause in sameActivity independently (R2-2).
    const step1Draft = { ...base, isDraft: false };
    expect(
      await update([
        100,
        { url: entry(100).url, state: 'open', activity: step1Draft },
      ]),
    ).toBe(1);
    expect((await read())?.[0]?.activity).toEqual(step1Draft);
    await expectUntouched(async () => {
      expect(
        await update([
          100,
          { url: entry(100).url, state: 'open', activity: { ...step1Draft } },
        ]),
      ).toBe(0);
    });

    const step2MergeState = {
      ...step1Draft,
      mergeStateStatus: 'blocked' as const,
    };
    expect(
      await update([
        100,
        { url: entry(100).url, state: 'open', activity: step2MergeState },
      ]),
    ).toBe(1);
    expect((await read())?.[0]?.activity).toEqual(step2MergeState);
    await expectUntouched(async () => {
      expect(
        await update([
          100,
          {
            url: entry(100).url,
            state: 'open',
            activity: { ...step2MergeState },
          },
        ]),
      ).toBe(0);
    });

    const step3ThreadCount = {
      ...step2MergeState,
      unresolvedReviewThreads: 2,
    };
    expect(
      await update([
        100,
        { url: entry(100).url, state: 'open', activity: step3ThreadCount },
      ]),
    ).toBe(1);
    expect((await read())?.[0]?.activity).toEqual(step3ThreadCount);
    await expectUntouched(async () => {
      expect(
        await update([
          100,
          {
            url: entry(100).url,
            state: 'open',
            activity: { ...step3ThreadCount },
          },
        ]),
      ).toBe(0);
    });

    const { unresolvedReviewThreadsTruncated: _drop, ...step4Untruncated } =
      step3ThreadCount;
    expect(
      await update([
        100,
        { url: entry(100).url, state: 'open', activity: step4Untruncated },
      ]),
    ).toBe(1);
    expect((await read())?.[0]?.activity).toEqual(step4Untruncated);
    await expectUntouched(async () => {
      expect(
        await update([
          100,
          {
            url: entry(100).url,
            state: 'open',
            activity: { ...step4Untruncated },
          },
        ]),
      ).toBe(0);
    });

    // Every valid mergeStateStatus enum value is accepted and persisted across updates.
    const allMergeStates = [
      'behind',
      'clean',
      'dirty',
      'draft',
      'has_hooks',
      'unknown',
      'unstable',
      'blocked',
    ] as const;
    let currentActivity: Omit<typeof step4Untruncated, 'mergeStateStatus'> & {
      mergeStateStatus: (typeof allMergeStates)[number];
    } = step4Untruncated;
    for (const status of allMergeStates) {
      currentActivity = { ...currentActivity, mergeStateStatus: status };
      expect(
        await update([
          100,
          { url: entry(100).url, state: 'open', activity: currentActivity },
        ]),
      ).toBe(1);
      expect((await read())?.[0]?.activity?.mergeStateStatus).toBe(status);
    }

    // Malformed values for new fields are rejected without overwriting valid data.
    const invalidVariants = [
      { ...base, isDraft: 'true' as unknown as boolean },
      { ...base, mergeStateStatus: 'ready' as unknown as 'clean' },
      { ...base, unresolvedReviewThreads: 0 },
      { ...base, unresolvedReviewThreads: -1 },
      { ...base, unresolvedReviewThreads: 1.5 },
      { ...base, unresolvedReviewThreads: 10_001 },
      {
        observedAt: base.observedAt,
        unresolvedReviewThreadsTruncated: true as const,
      },
      {
        ...base,
        unresolvedReviewThreadsTruncated: false as unknown as true,
      },
    ];
    for (const bad of invalidVariants) {
      expect(
        await update([
          100,
          { url: entry(100).url, state: 'open', activity: bad },
        ]),
      ).toBe(0);
    }
    expect((await read())?.[0]?.activity).toEqual(currentActivity);

    // On-disk poisoning of one entry's new activity fields strips only that entry's
    // activity while preserving the binding itself and sibling entries.
    await fs.writeFile(
      filePath,
      JSON.stringify({
        prs: [
          {
            ...entry(100),
            state: 'open',
            activity: { ...base, unresolvedReviewThreads: 0 },
          },
          {
            ...entry(101),
            state: 'open',
            activity: {
              observedAt: base.observedAt,
              mergeStateStatus: 'clean',
              unresolvedReviewThreads: 1,
            },
          },
        ],
      }),
    );
    const recovered = await read();
    expect(recovered).toHaveLength(2);
    expect(recovered?.[0]?.number).toBe(100);
    expect(recovered?.[0]?.activity).toBeUndefined();
    expect(recovered?.[1]?.number).toBe(101);
    expect(recovered?.[1]?.activity).toEqual({
      observedAt: base.observedAt,
      mergeStateStatus: 'clean',
      unresolvedReviewThreads: 1,
    });
  });

  it('preserves activity on same-URL re-bind and drops it across a URL change', async () => {
    const activity = {
      observedAt: '2026-12-01T10:00:00Z',
      checks: 'failing' as const,
    };
    await seed({ ...entry(100), state: 'open', activity });
    await bind(100, { url: entry(100).url });
    expect((await read())?.[0]?.activity).toEqual(activity);
    await bind(100, {
      url: 'https://github.com/other/repo/pull/100',
    });
    expect((await read())?.[0]?.activity).toBeUndefined();
  });

  it('preserves existing activity when updateSessionPrStates updates state without an activity payload', async () => {
    const activity = {
      observedAt: '2026-12-01T10:00:00Z',
      headSha: 'a'.repeat(40),
      checks: 'failing' as const,
      failingChecks: ['CI / unit'],
      reviewDecision: 'changes_requested' as const,
    };
    await seed({ ...entry(100), state: 'open', activity });
    // Repeating the same state without an activity payload must be a no-op (0 writes),
    // proving the `fetched.activity ?? entry.activity` fallback avoids churn.
    expect(await update(stamp(100, 'open'))).toBe(0);
    expect(await update(stamp(100, 'merged'))).toBe(1);
    expect(await read()).toEqual([
      { ...entry(100), state: 'merged', activity },
    ]);
  });

  it('returns 0 when the sidecar is absent', async () => {
    expect(await update(stamp(100, 'merged'))).toBe(0);
  });

  it('skips an entry re-bound to another URL between the sweep read and the stamp', async () => {
    // The sweep reads sidecars before its gh round-trip and writes after it;
    // a same-number re-bind to another repo in that window must not get the
    // stale repo's state. A wrong 'merged' is terminal: merged entries are
    // never re-queried, so the badge would stay wrong.
    await seed({ ...entry(5), state: 'open' });
    await bind(5, {
      url: pull('other/repo', 5),
      state: 'open',
      source: 'create',
    });
    expect(await update(stamp(5, 'merged'))).toBe(0);
    const persisted = await read();
    expect(persisted?.[0]?.url).toBe(pull('other/repo', 5));
    expect(persisted?.[0]?.state).toBe('open');
  });

  it('serializes against a concurrent upsert on the same sidecar', async () => {
    await seed({ ...entry(100), state: 'open' });
    const [changed, prs] = await Promise.all([
      update(stamp(100, 'merged')),
      bind(101),
    ]);
    expect(changed).toBe(1);
    expect(numbers(prs)).toEqual([100, 101]);
    // Whichever ran second read the first's write — nothing was clobbered.
    const persisted = await read();
    expect(persisted?.find((p) => p.number === 100)?.state).toBe('merged');
    expect(persisted?.find((p) => p.number === 101)).toBeDefined();
  });

  it('applies a fetched state only when its url matches the entry', async () => {
    // The map is keyed by number but the metadata route accepts any http(s)
    // url: a binding to another repo must never pick up this repo's
    // same-numbered state (a wrong terminal state is permanent: merged
    // entries leave the sweep).
    await seed({ ...entry(100), state: 'open' });
    const updated = await update(
      stamp(100, 'merged', pull('other-org/other-repo', 100)),
    );
    expect(updated).toBe(0);
    expect((await read())?.[0]?.state).toBe('open');
  });

  it('refreshes a binding whose url is canonical-equivalent to the fetched one', async () => {
    // Binding urls keep the user's remote casing (backfill's remote fallback)
    // or dialog spelling variants while gh returns the canonical spelling;
    // repo paths are case-insensitive, so a byte comparison would skip the
    // entry on every sweep and it would never reach merged.
    await seed({
      ...entry(100),
      url: 'https://github.com/OWNER/REPO/pull/100/?v=2',
      state: 'open',
    });
    expect(await update(stamp(100, 'merged'))).toBe(1);
    expect((await read())?.[0]?.state).toBe('merged');
  });

  it('does not resurrect a sidecar deleted between the queued read and the write commit', async () => {
    // Deletion and archive moves unlink the sidecar outside the queue. Force
    // the race: the deletion lands as the queued read resolves, so only the
    // commit-step guard can still stop the stale write.
    await seed({ ...entry(100), state: 'open' });
    const raw = await readRaw();
    fsMocks.readFile.mockImplementationOnce(async () => {
      await fs.unlink(filePath);
      return raw;
    });
    await expect(
      updateSessionPrStates(filePath, new Map([stamp(100, 'merged')]), {
        assertCanCommit: () => {
          if (!existsSync(filePath)) {
            throw new Error('sidecar vanished during refresh');
          }
        },
      }),
    ).rejects.toThrow('sidecar vanished during refresh');
    expect(existsSync(filePath)).toBe(false);
    // The rejected write must not wedge the queue for later mutations.
    expect(numbers(await bind(101))).toEqual([101]);
  });
});

describe('replaceSessionPrs', () => {
  it('runs the planner against the freshest list inside the queue', async () => {
    // The planner must see the result of mutations queued ahead of it —
    // planning from a stale outer read would clobber a binding that lands
    // between the caller's read and write.
    await seed(entry(100));
    const seen: number[][] = [];
    const upsert = bind(101);
    const replace = replaceSessionPrs(filePath, (existing) => {
      seen.push(existing.map((p) => p.number));
      return [...existing, entry(102)];
    });
    await Promise.all([upsert, replace]);
    expect(seen).toEqual([[100, 101]]);
    expect(numbers(await read())).toEqual([100, 101, 102]);
  });

  it('leaves the file untouched when the planner returns null', async () => {
    await seed(entry(100));
    await expectUntouched(async () => {
      expect(await replaceSessionPrs(filePath, () => null)).toBeNull();
    });
  });

  it('persists the planner result and returns it', async () => {
    await seed(entry(100));
    const persisted = await replaceSessionPrs(filePath, (existing) =>
      existing.filter((p) => p.number !== 100),
    );
    expect(persisted).toEqual([]);
    // The explicit empty plan clears the bindings: the well-formed empty
    // list reads back as an authoritative "no bindings", not as corruption.
    expect(await read()).toEqual([]);
  });

  it('declines entries the reader would reject instead of poisoning the list', async () => {
    // The reader fails the WHOLE list closed on one invalid entry, so a
    // planner that lets a transcript-sourced url through unchecked would
    // erase every other binding on the next read.
    await seed(entry(100));
    const persisted = await replaceSessionPrs(filePath, (existing) => [
      ...existing,
      {
        ...entry(101),
        url: `https://github.com/o/r/pull/${'1'.repeat(SESSION_PR_URL_MAX_LENGTH)}`,
      },
      { ...entry(102), url: 'https://github.com/o/r/pull/102\u0007' },
      entry(103),
    ]);
    expect(numbers(persisted)).toEqual([100, 103]);
    expect(await read()).toEqual(persisted);
    // A plan made only of declined entries leaves the file untouched.
    await expectUntouched(async () => {
      expect(
        await replaceSessionPrs(filePath, () => [
          { ...entry(104), url: 'ftp://x' },
        ]),
      ).toBeNull();
    });
  });
});

describe('mergeSessionPrLists', () => {
  it('keeps the stronger source across a same-PR split-pair merge', () => {
    // The shell binder stamped `create` on one half of a split pair; a later
    // `/review` backfill re-bound the other half as `review` with a fresh
    // createdAt. The freshest entry survives (the badge renders recency) but
    // provenance must not downgrade, or the authority cap would evict the
    // session's own created binding first.
    const created: SessionPr = {
      number: 5,
      url: pull('o/r', 5),
      createdAt: '2026-08-01T00:00:00.000Z',
      source: 'create',
    };
    const reviewed: SessionPr = {
      number: 5,
      url: pull('o/r', 5),
      createdAt: '2026-08-02T00:00:00.000Z',
      source: 'review',
    };
    for (const [base, incoming] of [
      [[created], [reviewed]],
      [[reviewed], [created]],
    ] as const) {
      const merged = mergeSessionPrLists([...base], [...incoming]);
      expect(merged).toEqual([{ ...reviewed, source: 'create' }]);
    }
    // A same-numbered PR of another repository is another PR: nothing
    // carries across the URL change.
    const foreign: SessionPr = { ...reviewed, url: pull('other/r', 5) };
    expect(mergeSessionPrLists([created], [foreign])).toEqual([foreign]);
  });

  it('keeps a split-pair created binding through the authority cap', () => {
    const created: SessionPr = {
      number: 100,
      url: pull('o/r', 100),
      createdAt: '2026-08-01T00:00:00.000Z',
      source: 'create',
    };
    const reviews: SessionPr[] = Array.from(
      { length: SESSION_PR_LIST_LIMIT },
      (_, i) => ({
        number: i + 1,
        url: `https://github.com/o/r/pull/${i + 1}`,
        createdAt: `2026-08-03T00:00:0${i}.000Z`.slice(0, 24),
        source: 'review' as const,
      }),
    );
    const rebound: SessionPr = {
      ...created,
      createdAt: '2026-08-02T00:00:00.000Z',
      source: 'review',
    };
    const merged = mergeSessionPrLists([created, ...reviews], [rebound]);
    expect(merged).toHaveLength(SESSION_PR_LIST_LIMIT);
    expect(merged.find((p) => p.number === 100)).toMatchObject({
      source: 'create',
      createdAt: rebound.createdAt,
    });
  });

  /** An entry for `number` bound at `2026-08-20T<time>.000Z`. */
  const at = (number: number, time: string, url?: string): SessionPr => ({
    number,
    url: url ?? `https://github.com/owner/repo/pull/${number}`,
    createdAt: `2026-08-20T${time}.000Z`,
  });

  it('unions disjoint lists in binding-time order', () => {
    const merged = mergeSessionPrLists(
      [at(100, '00:00:00')],
      [at(101, '01:00:00')],
    );
    expect(numbers(merged)).toEqual([100, 101]);
  });

  it('dedupes by number, keeping the freshest entry', () => {
    const merged = mergeSessionPrLists(
      [at(100, '00:00:00', 'https://old.example/100')],
      [at(100, '01:00:00', 'https://new.example/100')],
    );
    expect(merged).toEqual([at(100, '01:00:00', 'https://new.example/100')]);
  });

  it('orders by binding time regardless of which side an entry came from', () => {
    const merged = mergeSessionPrLists(
      [at(102, '02:00:00')],
      [at(101, '01:00:00')],
    );
    expect(numbers(merged)).toEqual([101, 102]);
  });

  it('caps the merged list, dropping the oldest', () => {
    const base = Array.from({ length: SESSION_PR_LIST_LIMIT }, (_, i) =>
      at(i + 1, `00:00:${String(i).padStart(2, '0')}`),
    );
    const merged = mergeSessionPrLists(base, [
      at(SESSION_PR_LIST_LIMIT + 1, '01:00:00'),
    ]);
    expect(merged).toHaveLength(SESSION_PR_LIST_LIMIT);
    expect(merged[0]?.number).toBe(2);
    expect(merged[merged.length - 1]?.number).toBe(SESSION_PR_LIST_LIMIT + 1);
  });
});

describe('commandRunsGhPrCreate', () => {
  const runs = commandRunsGhPrCreate;

  it('matches a bare gh pr create segment', () => {
    expect(runs('gh pr create --title x --body y')).toBe(true);
    expect(runs('cd /w && gh pr create --fill')).toBe(true);
  });

  it('matches wrapped commands, env prefixes, and pipes', () => {
    expect(runs('cd /w && gh.exe pr create --fill')).toBe(true);
    expect(runs('GH_TOKEN=x gh pr create --fill | tee log')).toBe(true);
  });

  it('matches a gh pr create on a later line of a multi-line command', () => {
    expect(runs('git push -u origin HEAD\ngh pr create --fill')).toBe(true);
    expect(runs('git push -u origin HEAD\r\ngh pr create --fill')).toBe(true);
  });

  it('matches wrapper prefixes, path-qualified binaries, and the new alias', () => {
    expect(runs('sudo gh pr create --fill')).toBe(true);
    expect(runs('sudo -u runner gh pr create --fill')).toBe(true);
    expect(runs('env GITHUB_TOKEN=x gh pr create --fill')).toBe(true);
    expect(runs('nohup gh pr create --fill')).toBe(true);
    expect(runs('/usr/bin/gh pr create --fill')).toBe(true);
    expect(runs('~/bin/gh.cmd pr create --fill')).toBe(true);
    expect(runs('gh pr new --fill')).toBe(true);
  });

  it('returns false when the command is not gh pr create', () => {
    expect(runs('gh pr view 1')).toBe(false);
    expect(runs('git commit -m gh')).toBe(false);
    // The phrase as a search argument is not an execution.
    expect(runs(`grep -rn 'gh pr create' .`)).toBe(false);
  });

  it('matches any path-qualified gh spelling', () => {
    expect(runs('./gh pr create --fill')).toBe(true);
    expect(runs('bin/gh pr create --fill')).toBe(true);
    expect(runs('$HOME/bin/gh pr create --fill')).toBe(true);
    expect(runs('C:\\tools\\gh.exe pr create --fill')).toBe(true);
    expect(runs('\\\\srv\\share\\gh.exe pr create --fill')).toBe(true);
    // A path that does not END in gh is not the binary.
    expect(runs('bin/ghx pr create --fill')).toBe(false);
    expect(runs('/usr/bin/git pr create')).toBe(false);
  });

  it('matches nested wrapper chains', () => {
    expect(runs('sudo env GH_TOKEN=x gh pr create')).toBe(true);
    expect(runs('sudo -u runner env -i GH_TOKEN=x nohup gh pr create')).toBe(
      true,
    );
    expect(runs('command env gh pr create --fill')).toBe(true);
  });

  it('fails closed on shapes outside the grammar', () => {
    // Documented limitation: the gate's grammar is a closed set. These
    // creates still run; only the binding is skipped.
    expect(runs('timeout 60 gh pr create --fill')).toBe(false);
    expect(runs('bash -c "gh pr create --fill"')).toBe(false);
    expect(runs('GH_TOKEN="a b" gh pr create --fill')).toBe(false);
    expect(runs('(gh pr create --fill)')).toBe(false);
    expect(runs('gh pr \\\ncreate --fill')).toBe(false);
  });
});

describe('ghPrCreateInlineEnv', () => {
  /** Asserts the env `ghPrCreateInlineEnv` extracts (`toEqual`, or `toBeUndefined`). */
  const expectEnv = (
    command: string,
    expected?: Record<string, string | undefined>,
  ) => {
    if (expected === undefined) {
      expect(ghPrCreateInlineEnv(command)).toBeUndefined();
    } else {
      expect(ghPrCreateInlineEnv(command)).toEqual(expected);
    }
  };
  const withEnv = (name: string, value: string, run: () => void) => {
    process.env[name] = value;
    try {
      run();
    } finally {
      delete process.env[name];
    }
  };

  it('extracts leading GH_* and GITHUB_* assignments', () => {
    expectEnv('GH_TOKEN=x gh pr create --fill', { GH_TOKEN: 'x' });
    expectEnv('env GITHUB_TOKEN=y gh pr create --fill', { GITHUB_TOKEN: 'y' });
  });

  it('skips wrapper flags and their values', () => {
    expectEnv('sudo -u runner GH_TOKEN=x gh pr create --fill', {
      GH_TOKEN: 'x',
    });
  });

  it('reads the segment that runs the create', () => {
    expectEnv('git push\nGH_TOKEN=x gh pr create --fill', { GH_TOKEN: 'x' });
  });

  it('returns undefined when the create carries no gh credentials', () => {
    expectEnv('gh pr create --fill');
    expectEnv('FOO=bar gh pr create --fill');
    expectEnv('git push');
  });

  it('skips non-GH assignments instead of stopping at them', () => {
    expectEnv('FOO=bar GH_TOKEN=x gh pr create --fill', { GH_TOKEN: 'x' });
  });

  it('lets a later gate-matching segment supply the credentials', () => {
    // A non-creating gate-matching segment before the real create must not
    // shadow the later segment's token.
    expectEnv('gh pr create --web; GH_TOKEN=t2 gh pr create --fill', {
      GH_TOKEN: 't2',
    });
  });

  it('collects exported GH_* assignments from earlier segments', () => {
    expectEnv('export GH_TOKEN=ghp_x; gh pr create --fill', {
      GH_TOKEN: 'ghp_x',
    });
    expectEnv('export GH_TOKEN=ghp_x && gh pr create --fill', {
      GH_TOKEN: 'ghp_x',
    });
    expectEnv('export GH_TOKEN=ghp_x\ngit push');
    expectEnv('export FOO=bar GH_TOKEN=x; gh pr create --fill', {
      GH_TOKEN: 'x',
    });
  });

  it('ignores an export that follows the create', () => {
    // `gh pr create --fill; export GH_TOKEN=late` ran the create WITHOUT the
    // token; attributing the later export would authenticate the legs
    // differently from the create.
    expectEnv('gh pr create --fill; export GH_TOKEN=late');
    expectEnv(
      'export GH_TOKEN=early; gh pr create --fill; export GH_TOKEN=late',
      { GH_TOKEN: 'early' },
    );
  });

  it('models the removal side: unset, env -u, env -i', () => {
    // A removal is recorded as `undefined`: the legs must shed the ambient
    // credential the create explicitly shed.
    expectEnv('export GH_TOKEN=x; unset GH_TOKEN; gh pr create', {
      GH_TOKEN: undefined,
    });
    expectEnv('unset GH_TOKEN; gh pr create --fill', { GH_TOKEN: undefined });
    expectEnv('env -u GH_TOKEN gh pr create --fill', { GH_TOKEN: undefined });
    // `env -u` of a non-GH name is not a credential change.
    expectEnv('env -u PAGER gh pr create --fill');
    // `env -i` starts from an empty environment: every ambient GH
    // credential is dropped, and the inline one after it survives.
    withEnv('GH_QWEN_TEST_AMBIENT', 'ambient', () => {
      expect(
        ghPrCreateInlineEnv('env -i GH_TOKEN=x gh pr create --fill'),
      ).toMatchObject({ GH_QWEN_TEST_AMBIENT: undefined, GH_TOKEN: 'x' });
    });
  });

  it('collects through nested wrappers', () => {
    expectEnv('sudo env GH_TOKEN=x nohup gh pr create --fill', {
      GH_TOKEN: 'x',
    });
  });

  it('leaves parameter-expansion operators and substitutions literal', () => {
    // `${VAR:-default}` cannot be evaluated here and a wrong guess must not
    // authenticate the legs: the value stays literal (gh fails the legs and
    // the binding is declined, like `$(…)`).
    withEnv('QWEN_TEST_GH_SECRET', 's3cret', () => {
      expectEnv('GH_TOKEN=${QWEN_TEST_GH_SECRET:-fallback} gh pr create', {
        GH_TOKEN: '${QWEN_TEST_GH_SECRET:-fallback}',
      });
      expectEnv('GH_TOKEN=$(gh auth token) gh pr create');
    });
  });

  it('expands quoted and $VAR values the way the child shell would', () => {
    withEnv('QWEN_TEST_GH_SECRET', 's3cret', () => {
      expectEnv('GH_TOKEN="$QWEN_TEST_GH_SECRET" gh pr create', {
        GH_TOKEN: 's3cret',
      });
      expectEnv('GH_TOKEN=${QWEN_TEST_GH_SECRET} gh pr create', {
        GH_TOKEN: 's3cret',
      });
      // Single quotes suppress expansion in the shell too.
      expectEnv("GH_TOKEN='${QWEN_TEST_GH_SECRET}' gh pr create", {
        GH_TOKEN: '${QWEN_TEST_GH_SECRET}',
      });
    });
  });

  it('ignores assignments after the binary (gh arguments)', () => {
    expectEnv('gh pr create --title GH_TOKEN=x');
  });
});

describe('moveSessionPrSidecar', () => {
  let sourcePath: string;
  let destinationPath: string;

  beforeEach(() => {
    sourcePath = path.join(tmpDir, 'active', 's.pr.json');
    destinationPath = path.join(tmpDir, 'archived', 's.pr.json');
  });

  const expectSourceGone = () => expect(fs.stat(sourcePath)).rejects.toThrow();
  /** Moves while a lock is held: nothing may move until `release`. */
  async function expectMoveWaitsFor(release: () => Promise<void>) {
    const movePromise = moveSessionPrSidecar(sourcePath, destinationPath);
    await sleep(150);
    expect(await readSessionPrs(sourcePath)).toEqual([entry(1)]);
    expect(await readSessionPrs(destinationPath)).toBeNull();
    await release();
    await movePromise;
    expect(await readSessionPrs(destinationPath)).toEqual([entry(1)]);
    await expectSourceGone();
  }

  it('renames the sidecar when the destination is free', async () => {
    await writeSessionPrs(sourcePath, [entry(1)]);
    await moveSessionPrSidecar(sourcePath, destinationPath);
    expect(await readSessionPrs(destinationPath)).toEqual([entry(1)]);
    await expectSourceGone();
  });

  it('merges a split pair instead of clobbering either half', async () => {
    await writeSessionPrs(sourcePath, [entry(1)]);
    await writeSessionPrs(destinationPath, [entry(2)]);
    await moveSessionPrSidecar(sourcePath, destinationPath);
    expect(numbers(await readSessionPrs(destinationPath))).toEqual([2, 1]);
    await expectSourceGone();
  });

  it('preserves and heals a split pair when one half carries off-vocabulary source or state', async () => {
    await fs.mkdir(path.dirname(sourcePath), { recursive: true });
    await fs.mkdir(path.dirname(destinationPath), { recursive: true });
    await fs.writeFile(
      sourcePath,
      JSON.stringify({
        prs: [{ ...entry(1), state: 'draft', source: 'manual' }],
      }),
      'utf-8',
    );
    await writeSessionPrs(destinationPath, [{ ...entry(2), state: 'merged' }]);
    await moveSessionPrSidecar(sourcePath, destinationPath);
    loggerMocks.warn.mockClear();
    expect(await readSessionPrsDetailed(destinationPath)).toEqual({
      status: 'ok',
      prs: [{ ...entry(2), state: 'merged' }, entry(1)],
    });
    expect(loggerMocks.warn).not.toHaveBeenCalled();
    await expectSourceGone();
  });

  it('does nothing when the source is absent', async () => {
    await moveSessionPrSidecar(sourcePath, destinationPath);
    expect(await readSessionPrs(destinationPath)).toBeNull();
    // Neither endpoint may appear: a no-op move (every archive/restore of a
    // session that never bound a PR) must not materialize an empty sidecar.
    expect(existsSync(destinationPath)).toBe(false);
    expect(existsSync(sourcePath)).toBe(false);
  });

  it('waits for a lock held on the destination before moving', async () => {
    // The move must serialize against pending mutations on BOTH endpoints:
    // a binder write landing on the destination mid-transition must not be
    // clobbered by the merge write.
    await writeSessionPrs(sourcePath, [entry(1)]);
    await fs.mkdir(path.dirname(destinationPath), { recursive: true });
    await fs.writeFile(destinationPath, '', 'utf-8');
    await expectMoveWaitsFor(await lockfile.lock(destinationPath));
  });

  it('waits for a held sidecar lock before moving', async () => {
    // The move runs under the cross-process lock: while another holder
    // keeps the source locked, no binding may be relocated — an unlocked
    // move would merge and unlink the source immediately.
    await writeSessionPrs(sourcePath, [entry(1)]);
    await expectMoveWaitsFor(await lockfile.lock(sourcePath));
  });
});

describe('issue snapshot', () => {
  const issue = (number: number) => ({
    number,
    url: `https://github.com/owner/repo/issues/${number}`,
    state: 'open' as const,
  });

  it('round-trips issues on an entry', async () => {
    const prs = [{ ...entry(100), issues: [issue(7)] }];
    await writeSessionPrs(filePath, prs);
    expect(await read()).toEqual(prs);
  });

  it('drops a malformed or oversized issue list on read while preserving the PR binding', async () => {
    // Malformed issue snapshots (unsafe URLs, bare numbers from manual edits,
    // invalid states, oversized arrays) must never reach callers, yet must not
    // void an otherwise valid PR binding — dropping `issues` to undefined lets
    // the next refresh sweep or write self-heal the sidecar.
    for (const issues of [
      [19110],
      [{ number: 7, url: 'javascript:x' }],
      [issue(7), { number: 8, url: 'javascript:x' }],
      [{ ...issue(7), state: 'merged' }],
      Array.from({ length: 11 }, (_, index) => issue(index + 1)),
      'not-an-array',
      null,
    ]) {
      await fs.writeFile(
        filePath,
        JSON.stringify({ prs: [{ ...entry(100), state: 'open', issues }] }),
      );
      loggerMocks.warn.mockClear();
      const detailed = await readSessionPrsDetailed(filePath);
      expect(detailed).toEqual({
        status: 'ok',
        // The durable marker keeps "dropped" distinguishable from "never
        // fetched" after a sibling entry's whole-list write sanitizes the file.
        prs: [{ ...entry(100), state: 'open', issuesDropped: true }],
        droppedSnapshots: [
          { number: 100, url: entry(100).url, fields: ['issues'] },
        ],
      });
      expect(detailed.status === 'ok' && 'issues' in detailed.prs[0]!).toBe(
        false,
      );
      expect(loggerMocks.warn).toHaveBeenCalledTimes(1);
      expect(loggerMocks.warn.mock.calls[0]?.[0]).toContain('#100 (issues)');
    }

    // Independent-drop invariant: a malformed sibling snapshot must not drop
    // a valid activity or valid issues snapshot on the same entry.
    const validActivity = {
      observedAt: '2026-12-04T10:00:00Z',
      checks: 'passing' as const,
    };
    await fs.writeFile(
      filePath,
      JSON.stringify({
        prs: [
          {
            ...entry(100),
            state: 'open',
            issues: [issue(7)],
            activity: { observedAt: 'not-a-time' },
          },
        ],
      }),
    );
    loggerMocks.warn.mockClear();
    const keptIssues = await readSessionPrsDetailed(filePath);
    expect(keptIssues).toEqual({
      status: 'ok',
      prs: [{ ...entry(100), state: 'open', issues: [issue(7)] }],
      droppedSnapshots: [
        { number: 100, url: entry(100).url, fields: ['activity'] },
      ],
    });
    expect(keptIssues.status === 'ok' && 'activity' in keptIssues.prs[0]!).toBe(
      false,
    );
    expect(loggerMocks.warn).toHaveBeenCalledTimes(1);
    expect(loggerMocks.warn.mock.calls[0]?.[0]).toContain('#100 (activity)');
    expect(loggerMocks.warn.mock.calls[0]?.[0]).not.toContain('issues');

    await fs.writeFile(
      filePath,
      JSON.stringify({
        prs: [
          {
            ...entry(100),
            state: 'open',
            issues: [19110],
            activity: validActivity,
          },
        ],
      }),
    );
    loggerMocks.warn.mockClear();
    const keptActivity = await readSessionPrsDetailed(filePath);
    expect(keptActivity).toEqual({
      status: 'ok',
      prs: [
        {
          ...entry(100),
          state: 'open',
          activity: validActivity,
          issuesDropped: true,
        },
      ],
      droppedSnapshots: [
        { number: 100, url: entry(100).url, fields: ['issues'] },
      ],
    });
    expect(
      keptActivity.status === 'ok' && 'issues' in keptActivity.prs[0]!,
    ).toBe(false);
    expect(loggerMocks.warn).toHaveBeenCalledTimes(1);
    expect(loggerMocks.warn.mock.calls[0]?.[0]).toContain('#100 (issues)');
    expect(loggerMocks.warn.mock.calls[0]?.[0]).not.toContain('activity');

    // Combined & multi-entry drop emits a single aggregated warning pinning
    // both per-entry `, ` joining and cross-entry `; ` joining.
    await fs.writeFile(
      filePath,
      JSON.stringify({
        prs: [
          {
            ...entry(100),
            state: 'open',
            issues: [19110],
            activity: { observedAt: 'not-a-time' },
          },
          {
            ...entry(101),
            state: 'open',
            issues: [19111],
          },
        ],
      }),
    );
    loggerMocks.warn.mockClear();
    const combined = await readSessionPrsDetailed(filePath);
    expect(combined).toEqual({
      status: 'ok',
      prs: [
        { ...entry(100), state: 'open', issuesDropped: true },
        { ...entry(101), state: 'open', issuesDropped: true },
      ],
      droppedSnapshots: [
        { number: 100, url: entry(100).url, fields: ['activity', 'issues'] },
        { number: 101, url: entry(101).url, fields: ['issues'] },
      ],
    });
    expect(loggerMocks.warn).toHaveBeenCalledTimes(1);
    expect(loggerMocks.warn.mock.calls[0]?.[0]).toContain(
      '#100 (activity, issues); #101 (issues)',
    );

    // Subsequent refresh sweep heals the on-disk sidecar (even with []).
    await fs.writeFile(
      filePath,
      JSON.stringify({
        prs: [{ ...entry(100), state: 'open', issues: [19110] }],
      }),
    );
    expect(await update([100, { url: entry(100).url, issues: [] }])).toBe(1);
    expect(JSON.parse(await readRaw())).toEqual({
      prs: [{ ...entry(100), state: 'open', issues: [] }],
    });

    // Subsequent upsert on a malformed-issues file preserves the binding and
    // rewrites a clean sidecar without the malformed issues field.
    await fs.writeFile(
      filePath,
      JSON.stringify({
        prs: [{ ...entry(100), state: 'open', issues: [19110] }],
      }),
    );
    await bind(101, { state: 'open' });
    const afterUpsert = JSON.parse(await readRaw()) as { prs: SessionPr[] };
    expect(afterUpsert.prs.map((pr) => pr.number)).toEqual([100, 101]);
    expect(afterUpsert.prs[0]?.issues).toBeUndefined();
  });

  it('keeps the dropped-issues marker across a same-PR re-bind', async () => {
    // A re-bind carries no fetched snapshot, so it must not erase the evidence
    // that `issues` is unknown rather than never fetched. The metadata PATCH
    // routes reach this path for a role edit or a state repair.
    await fs.writeFile(
      filePath,
      JSON.stringify({
        prs: [{ ...entry(100), state: 'open', issuesDropped: true }],
      }),
    );

    await upsertSessionPr(filePath, {
      number: 100,
      url: entry(100).url,
      state: 'merged',
    });

    const after = JSON.parse(await readRaw()) as { prs: SessionPr[] };
    expect(after.prs[0]?.state).toBe('merged');
    expect(after.prs[0]?.issues).toBeUndefined();
    expect(after.prs[0]?.issuesDropped).toBe(true);
  });

  it('still rejects malformed issue updates at the write boundary', async () => {
    await seed({ ...entry(100), state: 'open' });
    expect(
      await update([
        100,
        {
          url: entry(100).url,
          issues: [{ number: 7, url: 'javascript:x' }],
        },
      ]),
    ).toBe(0);
    expect(await read()).toEqual([{ ...entry(100), state: 'open' }]);
  });

  it('keeps the snapshot on a re-bind of the same PR only', async () => {
    await seed({ ...entry(100), state: 'open', issues: [issue(7)] });
    expect((await bind(100))[0]?.issues).toEqual([issue(7)]);
    const other = await bind(100, { url: pull('other/repo', 100) });
    expect(other[0]?.issues).toBeUndefined();
  });

  it('updateSessionPrStates writes issues with or without a state', async () => {
    await seed(
      { ...entry(100), state: 'open' },
      { ...entry(101), state: 'merged' },
    );
    const updated = await update(
      [100, { state: 'merged', url: entry(100).url, issues: [issue(7)] }],
      [101, { url: entry(101).url, issues: [] }],
    );
    expect(updated).toBe(2);
    const persisted = await read();
    expect(persisted?.[0]).toMatchObject({
      state: 'merged',
      issues: [issue(7)],
      createdAt: entry(100).createdAt,
    });
    // An empty snapshot is still a snapshot ("fetched, none").
    expect(persisted?.[1]).toMatchObject({ state: 'merged', issues: [] });
  });

  it('updateSessionPrStates leaves issues alone when unchanged or omitted', async () => {
    await seed({ ...entry(100), state: 'open', issues: [issue(7)] });
    await expectUntouched(async () => {
      expect(
        await update([100, { url: entry(100).url, issues: [issue(7)] }]),
      ).toBe(0);
    });
    expect(await update(stamp(100, 'closed'))).toBe(1);
    expect((await read())?.[0]).toMatchObject({
      state: 'closed',
      issues: [issue(7)],
    });
  });

  it('updateSessionPrStates rewrites a changed issue state', async () => {
    await seed({ ...entry(100), state: 'merged', issues: [issue(7)] });
    expect(
      await update([
        100,
        {
          url: entry(100).url,
          issues: [{ ...issue(7), state: 'completed' as const }],
        },
      ]),
    ).toBe(1);
    expect((await read())?.[0]?.issues?.[0]?.state).toBe('completed');
  });
});

describe('branch refs', () => {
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
