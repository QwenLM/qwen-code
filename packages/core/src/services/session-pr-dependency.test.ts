/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  mergeSessionPrLists,
  moveSessionPrSidecar,
  readSessionPrs,
  readSessionPrsDetailed,
  removeSessionPr,
  setSessionPrDependency,
  toSessionPrInfo,
  updateSessionPrStates,
  upsertSessionPr,
  upsertSessionPrs,
  writeSessionPrs,
} from './session-pr-service.js';

const delivery = {
  number: 2,
  url: 'https://github.com/o/r/pull/2',
  source: 'create' as const,
  createdAt: '2026-01-01T00:00:00Z',
};
const sibling = {
  ...delivery,
  number: 3,
  url: 'https://github.com/o/r/pull/3',
};
const upstream = { number: 3, url: 'https://github.com/a/b/pull/3' };

async function expectOk(
  result: Awaited<ReturnType<typeof setSessionPrDependency>>,
) {
  expect(result.status).toBe('ok');
  if (result.status !== 'ok') throw new Error(`unexpected ${result.status}`);
  return result.pr;
}

describe('PR dependency sidecar', () => {
  let dir: string;
  let path: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pr-edge-'));
    path = join(dir, 'session.pr.json');
    await writeSessionPrs(path, [delivery, sibling]);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const confirm = (url = sibling.url) =>
    setSessionPrDependency(path, delivery.url, url, { ifEmpty: true });

  it('serializes concurrent confirmations without touching the winning timestamp', async () => {
    const [first, duplicate, other] = await Promise.all([
      confirm(),
      confirm(),
      confirm(upstream.url),
    ]);
    const bound = await expectOk(first);
    expect(duplicate).toEqual({ status: 'ok', unchanged: true, pr: bound });
    expect(other.status).toBe('conflict');
    expect(await readSessionPrs(path)).toEqual([bound, sibling]);
  });

  it('preserves a manual edit during confirmation and still allows manual replace and clear', async () => {
    const manual = await expectOk(
      await setSessionPrDependency(path, delivery.url, upstream.url),
    );
    expect((await confirm()).status).toBe('conflict');
    expect(
      (
        await setSessionPrDependency(path, delivery.url, null, {
          ifEmpty: true,
        })
      ).status,
    ).toBe('malformed');
    expect(await readSessionPrs(path)).toEqual([manual, sibling]);
    await expectOk(
      await setSessionPrDependency(path, delivery.url, sibling.url),
    );
    await expectOk(await setSessionPrDependency(path, delivery.url, null));
    await expectOk(await confirm());
  });

  it('accepts variant delivery URLs and ignores unrelated sibling sanitization', async () => {
    await writeFile(
      path,
      JSON.stringify({
        prs: [
          { ...delivery, url: `${delivery.url}/files` },
          { ...sibling, source: 'manual' },
        ],
      }),
    );
    const bound = await expectOk(await confirm());
    expect(bound.url).toBe(delivery.url);
    expect(bound.dependsOnPrs).toEqual([
      { number: sibling.number, url: sibling.url },
    ]);
    const entries = await readSessionPrs(path);
    expect(entries).not.toBeNull();
    expect(entries?.[1]?.source).toBeUndefined();
  });

  it('refuses sanitized data and never recreates the active sidecar after archive', async () => {
    const raw = JSON.stringify({ prs: [{ ...delivery, dependsOnPrs: [] }] });
    await writeFile(path, raw);
    expect((await confirm()).status).toBe('unreadable');
    expect(await readSessionPrsDetailed(path)).toHaveProperty(
      'droppedSnapshots',
    );
    await writeSessionPrs(path, [delivery]);
    const archive = join(dir, 'archived.pr.json');
    await moveSessionPrSidecar(path, archive);
    expect((await confirm()).status).toBe('not-bound');
    expect((await readSessionPrsDetailed(path)).status).toBe('absent');
    await expectOk(
      await setSessionPrDependency(archive, delivery.url, sibling.url, {
        ifEmpty: true,
      }),
    );
    expect(await readSessionPrs(path)).toBeNull();
    expect((await readSessionPrsDetailed(path)).status).toBe('absent');
  });

  it('refuses a matching dependency whose sanitized timestamp was dropped', async () => {
    await writeFile(
      path,
      JSON.stringify({
        prs: [
          {
            ...delivery,
            dependsOnPrs: [{ number: sibling.number, url: sibling.url }],
            dependsOnPrsUpdatedAt: 123,
          },
        ],
      }),
    );
    expect(await readSessionPrsDetailed(path)).toMatchObject({
      droppedSnapshots: [{ fields: ['dependsOnPrsUpdatedAt'] }],
    });
    expect((await confirm()).status).toBe('unreadable');
  });

  it('edits only the selected binding and clears without rebinding', async () => {
    const bound = await expectOk(
      await setSessionPrDependency(path, delivery.url, upstream.url),
    );
    expect(bound).toMatchObject({
      number: 2,
      url: delivery.url,
      dependsOnPrs: [upstream],
    });
    expect(bound.createdAt).toBe(delivery.createdAt);
    expect(bound.dependsOnPrsUpdatedAt).toBeDefined();
    expect(await readSessionPrs(path)).toEqual([bound, sibling]);
    expect(toSessionPrInfo(bound).dependsOnPrs).toEqual([upstream]);
    expect(toSessionPrInfo(bound).dependsOnPrsUpdatedAt).toBe(
      bound.dependsOnPrsUpdatedAt,
    );

    const cleared = await expectOk(
      await setSessionPrDependency(path, delivery.url, null),
    );
    expect(cleared.dependsOnPrs).toBeUndefined();
    expect(cleared.createdAt).toBe(bound.createdAt);
    expect(Date.parse(cleared.dependsOnPrsUpdatedAt ?? '')).toBeGreaterThan(
      Date.parse(bound.dependsOnPrsUpdatedAt ?? ''),
    );
    expect(await readSessionPrs(path)).toEqual([cleared, sibling]);
  });
  it('omits explicit dependencies from non-delivery projections', () => {
    const bound = {
      ...delivery,
      dependsOnPrs: [upstream],
      dependsOnPrsUpdatedAt: '2026-12-29T00:00:00.000Z',
    };
    expect(toSessionPrInfo(bound).dependsOnPrs).toEqual([upstream]);
    expect(toSessionPrInfo(bound).dependsOnPrsUpdatedAt).toBe(
      bound.dependsOnPrsUpdatedAt,
    );
    for (const patch of [
      { source: 'review' as const },
      { role: 'review' as const },
      { role: 'verify' as const },
    ]) {
      const projected = toSessionPrInfo({ ...bound, ...patch });
      expect(projected.dependsOnPrs).toBeUndefined();
      expect(projected).not.toHaveProperty('dependsOnPrsUpdatedAt');
    }
  });

  it('keeps the edge across refresh of the same binding only', async () => {
    const bound = await expectOk(
      await setSessionPrDependency(path, delivery.url, upstream.url),
    );
    expect((await upsertSessionPr(path, delivery)).at(-1)).toMatchObject({
      dependsOnPrs: [upstream],
      dependsOnPrsUpdatedAt: bound.dependsOnPrsUpdatedAt,
    });
    const rebound = await upsertSessionPr(path, {
      ...delivery,
      url: `${delivery.url}/?view=1`,
    });
    expect(rebound.at(-1)).toMatchObject({
      url: delivery.url,
      dependsOnPrs: [upstream],
    });
    await upsertSessionPr(path, {
      ...delivery,
      url: 'https://github.com/o/new/pull/2',
    });
    expect((await readSessionPrs(path))?.at(-1)?.dependsOnPrs).toBeUndefined();
  });
  it('heals a stored URL variant on set and preserves a case-variant stored spelling', async () => {
    await writeSessionPrs(path, [
      { ...delivery, url: `${delivery.url}/?view=1` },
      sibling,
    ]);
    const healed = await expectOk(
      await setSessionPrDependency(path, delivery.url, upstream.url),
    );
    expect(healed).toMatchObject({
      url: delivery.url,
      dependsOnPrs: [upstream],
    });
    expect(await readSessionPrs(path)).toEqual([healed, sibling]);

    const attestedUrl = 'https://github.com/QwenLM/qwen-code/pull/2';
    await writeSessionPrs(path, [{ ...delivery, url: attestedUrl }, sibling]);
    const preserved = await expectOk(
      await setSessionPrDependency(
        path,
        'https://github.com/qwenlm/qwen-code/pull/2',
        upstream.url,
      ),
    );
    expect(preserved.url).toBe(attestedUrl);
    expect(await readSessionPrs(path)).toEqual([preserved, sibling]);
  });

  it('matches stored /files, .diff and http bindings while refusing unsupported routes', async () => {
    await writeSessionPrs(path, [
      { ...delivery, url: `${delivery.url}/files` },
      sibling,
    ]);
    const files = await expectOk(
      await setSessionPrDependency(path, delivery.url, upstream.url),
    );
    expect(files.url).toBe(delivery.url);
    expect(files.dependsOnPrs).toEqual([upstream]);

    await writeSessionPrs(path, [
      { ...delivery, url: `${delivery.url}.diff` },
      sibling,
    ]);
    const diff = await expectOk(
      await setSessionPrDependency(path, delivery.url, upstream.url),
    );
    expect(diff.url).toBe(delivery.url);
    expect(diff.dependsOnPrs).toEqual([upstream]);

    await writeSessionPrs(path, [
      { ...delivery, url: 'http://github.com/o/r/pull/2' },
      sibling,
    ]);
    const http = await expectOk(
      await setSessionPrDependency(path, delivery.url, upstream.url),
    );
    expect(http.url).toBe(delivery.url);
    expect(http.dependsOnPrs).toEqual([upstream]);

    await writeSessionPrs(path, [
      { ...delivery, url: 'https://github.com/O/R/PULL/2' },
      sibling,
    ]);
    const upper = await expectOk(
      await setSessionPrDependency(path, delivery.url, upstream.url),
    );
    expect(upper.url).toBe(delivery.url);
    expect(upper.dependsOnPrs).toEqual([upstream]);

    expect(
      (
        await setSessionPrDependency(
          path,
          delivery.url,
          'https://gitlab.com/o/r/-/merge_requests/3',
        )
      ).status,
    ).toBe('unsupported');
    expect(
      (
        await setSessionPrDependency(
          path,
          'http://github.com/o/r/pull/2',
          upstream.url,
        )
      ).status,
    ).toBe('unsupported');
  });

  it('rejects unsafe input, same-number substitutions, review and self', async () => {
    for (const url of [
      delivery.url,
      delivery.url.replace('/o/', '/O/'),
      'https://user@github.com/o/r/pull/4',
      'https://GITHUB.COM/o/r/pull/4',
      'https://github.com./o/r/pull/4',
      'https://github..com/o/r/pull/4',
      'https://-github.com/o/r/pull/4',
      'https://github.com-/o/r/pull/4',
      'https://github.com:443/o/r/pull/4',
      upstream.url + '?token=x',
      upstream.url + '/files',
      '3',
    ]) {
      expect(
        (await setSessionPrDependency(path, delivery.url, url)).status,
      ).not.toBe('ok');
    }
    expect(
      (await setSessionPrDependency(path, delivery.url, delivery.url)).status,
    ).toBe('self');
    expect(
      (await setSessionPrDependency(path, upstream.url, delivery.url)).status,
    ).toBe('not-bound');
    expect(await readSessionPrs(path)).toEqual([delivery, sibling]);
    for (const patch of [
      { source: 'review' as const },
      { role: 'review' as const },
      { role: 'verify' as const },
    ]) {
      await writeSessionPrs(path, [{ ...delivery, ...patch }]);
      expect(
        (await setSessionPrDependency(path, delivery.url, upstream.url)).status,
      ).toBe('not-delivery');
    }
  });

  it('rejects an ambiguous delivery without mutating the sidecar', async () => {
    const duplicated = [
      delivery,
      { ...delivery, url: `${delivery.url}/?view=1` },
      sibling,
    ];
    await writeSessionPrs(path, duplicated);
    expect(
      (await setSessionPrDependency(path, delivery.url, upstream.url)).status,
    ).toBe('ambiguous');
    expect(await readSessionPrs(path)).toEqual(duplicated);
  });

  it('serializes independent updates and reports a corrupt sidecar unreadable', async () => {
    const results = await Promise.all([
      setSessionPrDependency(path, delivery.url, upstream.url),
      setSessionPrDependency(path, sibling.url, upstream.url),
    ]);
    expect(results.map((result) => result.status)).toEqual(['ok', 'ok']);
    const prs = await readSessionPrs(path);
    expect(prs?.map((pr) => [pr.url, pr.dependsOnPrs])).toEqual([
      [delivery.url, [upstream]],
      [sibling.url, [upstream]],
    ]);
    await writeFile(path, '{');
    expect(
      (await setSessionPrDependency(path, delivery.url, null)).status,
    ).toBe('unreadable');
    expect(await readSessionPrs(path)).toBeNull();
  });

  it.each(['/files', '.diff'])(
    'keeps the latest set and clear across split moves with a %s binding',
    async (suffix) => {
      const archive = join(dir, 'archived.pr.json');
      const variant = { ...delivery, url: delivery.url + suffix };
      const newer = { ...variant, createdAt: '2026-01-02T00:00:00Z' };
      await writeSessionPrs(path, [variant]);
      await writeSessionPrs(archive, [newer]);
      const bound = await expectOk(
        await setSessionPrDependency(path, delivery.url, upstream.url),
      );
      await moveSessionPrSidecar(path, archive);
      expect(await readSessionPrs(archive)).toEqual([
        { ...bound, createdAt: newer.createdAt },
      ]);

      await writeSessionPrs(path, [
        {
          ...bound,
          createdAt: newer.createdAt,
          dependsOnPrsUpdatedAt: '2026-01-03T00:00:00Z',
        },
      ]);
      await writeSessionPrs(archive, [variant]);
      const cleared = await expectOk(
        await setSessionPrDependency(archive, delivery.url, null),
      );
      await moveSessionPrSidecar(archive, path);
      expect(await readSessionPrs(path)).toEqual([
        {
          ...delivery,
          createdAt: newer.createdAt,
          dependsOnPrsUpdatedAt: cleared.dependsOnPrsUpdatedAt,
        },
      ]);
    },
  );

  it('never carries a split dependency to another repository or unsupported route', () => {
    const bound = { ...delivery, dependsOnPrs: [upstream] };
    for (const url of [
      'https://github.com/o/other/pull/2/files',
      'https://github.com/o/r/issues/2',
    ]) {
      const other = { ...delivery, url, createdAt: '2026-01-02T00:00:00Z' };
      expect(mergeSessionPrLists([bound], [other])).toEqual([other]);
    }
  });

  it('keeps the older delivery dependency across a newer non-delivery split half', () => {
    const older = { ...delivery, dependsOnPrs: [upstream] };
    const reviewRebind = {
      ...delivery,
      createdAt: '2026-01-02T00:00:00Z',
      source: 'review' as const,
    };
    expect(mergeSessionPrLists([older], [reviewRebind])).toEqual([
      { ...reviewRebind, source: 'create', dependsOnPrs: [upstream] },
    ]);
    const variantRebind = { ...reviewRebind, url: `${delivery.url}/?view=1` };
    expect(mergeSessionPrLists([older], [variantRebind])).toEqual([
      {
        ...variantRebind,
        url: delivery.url,
        source: 'create',
        dependsOnPrs: [upstream],
      },
    ]);
    const cleared = {
      ...delivery,
      createdAt: '2026-01-02T00:00:00Z',
      source: 'create' as const,
    };
    expect(mergeSessionPrLists([older], [cleared])).toEqual([cleared]);
  });

  it('preserves a tied split edge and stamps freshness on dependency writes', async () => {
    const older = { ...delivery, dependsOnPrs: [upstream] };
    expect(mergeSessionPrLists([older], [delivery])).toEqual([older]);
    expect(mergeSessionPrLists([delivery], [older])).toEqual([older]);
    const zulu = {
      ...delivery,
      createdAt: '2026-01-01T00:00:00Z',
      dependsOnPrs: [upstream],
    };
    const millis = {
      ...delivery,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    expect(mergeSessionPrLists([zulu], [millis])[0]?.dependsOnPrs).toEqual([
      upstream,
    ]);
    expect(mergeSessionPrLists([millis], [zulu])[0]?.dependsOnPrs).toEqual([
      upstream,
    ]);

    const bound = await expectOk(
      await setSessionPrDependency(path, delivery.url, upstream.url),
    );
    expect(bound.createdAt).toBe(delivery.createdAt);
    expect(mergeSessionPrLists([bound], [delivery])[0]?.dependsOnPrs).toEqual([
      upstream,
    ]);
    expect(mergeSessionPrLists([delivery], [bound])[0]?.dependsOnPrs).toEqual([
      upstream,
    ]);
    const cleared = await expectOk(
      await setSessionPrDependency(path, delivery.url, null),
    );
    expect(cleared.createdAt).toBe(delivery.createdAt);
    expect(
      mergeSessionPrLists([cleared], [bound])[0]?.dependsOnPrs,
    ).toBeUndefined();
    expect(
      mergeSessionPrLists([bound], [cleared])[0]?.dependsOnPrs,
    ).toBeUndefined();
    const sameDependencyTime = '2026-12-29T00:00:00.000Z';
    const edgeHalf = {
      ...delivery,
      dependsOnPrs: [upstream],
      dependsOnPrsUpdatedAt: sameDependencyTime,
    };
    const clearHalf = {
      ...delivery,
      dependsOnPrsUpdatedAt: sameDependencyTime,
    };
    expect(
      mergeSessionPrLists([clearHalf], [edgeHalf])[0]?.dependsOnPrs,
    ).toEqual([upstream]);
    expect(
      mergeSessionPrLists([edgeHalf], [clearHalf])[0]?.dependsOnPrs,
    ).toEqual([upstream]);
    const reviewWithMarker = {
      ...delivery,
      createdAt: '2026-01-02T00:00:00Z',
      source: 'review' as const,
      dependsOnPrsUpdatedAt: '2026-12-30T00:00:00.000Z',
    };
    expect(
      mergeSessionPrLists([older], [reviewWithMarker])[0]?.dependsOnPrs,
    ).toEqual([upstream]);
    const fixedRole = { ...delivery, role: 'fix' as const };
    expect(
      mergeSessionPrLists([fixedRole], [delivery])[0]?.role,
    ).toBeUndefined();
    expect(
      mergeSessionPrLists([delivery], [fixedRole])[0]?.role,
    ).toBeUndefined();
  });

  it('clears a stored edge when a role demotion lands', async () => {
    await writeSessionPrs(path, [
      { ...delivery, dependsOnPrs: [upstream] },
      sibling,
    ]);
    const afterUpsert = await upsertSessionPr(path, {
      number: delivery.number,
      url: delivery.url,
      role: 'verify',
    });
    expect(
      afterUpsert.find((pr) => pr.number === delivery.number),
    ).toMatchObject({ role: 'verify' });
    expect(
      afterUpsert.find((pr) => pr.number === delivery.number)?.dependsOnPrs,
    ).toBeUndefined();

    await writeSessionPrs(path, [
      { ...delivery, dependsOnPrs: [upstream] },
      sibling,
    ]);
    const result = await upsertSessionPrs(path, [
      { number: delivery.number, url: delivery.url, role: 'review' },
    ]);
    expect(
      result.prs.find((pr) => pr.number === delivery.number),
    ).toMatchObject({ role: 'review' });
    expect(
      result.prs.find((pr) => pr.number === delivery.number)?.dependsOnPrs,
    ).toBeUndefined();
  });

  it('matches suffix URL identity across rebind, refresh, and unbind', async () => {
    const variantUrl = `${delivery.url}/files`;
    const marker = '2026-01-02T00:00:00.000Z';
    await writeSessionPrs(path, [
      {
        ...delivery,
        state: 'open',
        role: 'fix',
        dependsOnPrs: [upstream],
        dependsOnPrsUpdatedAt: marker,
      },
    ]);

    const upserted = await upsertSessionPr(path, {
      number: delivery.number,
      url: variantUrl,
    });
    expect(upserted.find((pr) => pr.number === delivery.number)).toMatchObject({
      url: delivery.url,
      role: 'fix',
      state: 'open',
      dependsOnPrs: [upstream],
      dependsOnPrsUpdatedAt: marker,
    });

    const upsertedMany = await upsertSessionPrs(path, [
      { number: delivery.number, url: variantUrl, state: 'merged' },
    ]);
    expect(
      upsertedMany.prs.find((pr) => pr.number === delivery.number),
    ).toMatchObject({
      url: delivery.url,
      role: 'fix',
      state: 'merged',
      dependsOnPrs: [upstream],
      dependsOnPrsUpdatedAt: marker,
    });

    const updated = await updateSessionPrStates(
      path,
      new Map([
        [
          delivery.number,
          {
            url: variantUrl,
            state: 'closed' as const,
            headRefName: 'feat/closed',
          },
        ],
      ]),
    );
    expect(updated).toBe(1);
    expect(await readSessionPrs(path)).toEqual([
      expect.objectContaining({
        url: delivery.url,
        state: 'closed',
        headRefName: 'feat/closed',
        dependsOnPrs: [upstream],
        dependsOnPrsUpdatedAt: marker,
      }),
    ]);

    const removed = await removeSessionPr(path, {
      number: delivery.number,
      url: variantUrl,
    });
    expect(removed.removed).toBe(true);
    expect(await readSessionPrs(path)).toEqual([]);
  });

  it('records malformed and non-delivery edges in droppedSnapshots on read', async () => {
    const cases: ReadonlyArray<[Record<string, unknown>, string[]]> = [
      [
        { ...delivery, dependsOnPrs: [{ ...upstream, number: 4 }] },
        ['dependsOnPrs'],
      ],
      [
        { ...delivery, role: 'review' as const, dependsOnPrs: [upstream] },
        ['dependsOnPrs'],
      ],
      [
        { ...delivery, source: 'review' as const, dependsOnPrs: [upstream] },
        ['dependsOnPrs'],
      ],
      [{ ...delivery, dependsOnPrsUpdatedAt: 123 }, ['dependsOnPrsUpdatedAt']],
      [
        {
          ...delivery,
          dependsOnPrs: [{ ...upstream, number: 4 }],
          dependsOnPrsUpdatedAt: '2026-01-02T00:00:00.000Z',
        },
        ['dependsOnPrs', 'dependsOnPrsUpdatedAt'],
      ],
      [
        {
          ...delivery,
          role: 'review' as const,
          dependsOnPrsUpdatedAt: '2026-01-02T00:00:00.000Z',
        },
        ['dependsOnPrsUpdatedAt'],
      ],
    ];
    for (const [bad, fields] of cases) {
      await writeFile(path, JSON.stringify({ prs: [bad, sibling] }));
      const detailed = await readSessionPrsDetailed(path);
      expect(detailed.status).toBe('ok');
      if (detailed.status !== 'ok') continue;
      expect(detailed.prs).toEqual([
        { ...bad, dependsOnPrs: undefined, dependsOnPrsUpdatedAt: undefined },
        sibling,
      ]);
      expect(detailed.prs[0]).not.toHaveProperty('dependsOnPrs');
      expect(detailed.prs[0]).not.toHaveProperty('dependsOnPrsUpdatedAt');
      expect(detailed.droppedSnapshots?.[0]).toMatchObject({
        number: delivery.number,
        fields,
      });
    }
  });
});
