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
  readSessionPrs,
  setSessionPrDependency,
  toSessionPrInfo,
  upsertSessionPr,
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

  it('edits only the selected binding and clears without rebinding', async () => {
    await setSessionPrDependency(path, delivery.url, upstream.url);
    const bound = { ...delivery, dependsOnPrs: [upstream] };
    expect(await readSessionPrs(path)).toEqual([bound, sibling]);
    expect(toSessionPrInfo(bound).dependsOnPrs).toEqual([upstream]);
    await setSessionPrDependency(path, delivery.url, null);
    expect(await readSessionPrs(path)).toEqual([delivery, sibling]);
  });
  it('omits explicit dependencies from non-delivery projections', () => {
    const bound = { ...delivery, dependsOnPrs: [upstream] };
    expect(toSessionPrInfo(bound).dependsOnPrs).toEqual([upstream]);
    for (const patch of [
      { source: 'review' as const },
      { role: 'review' as const },
      { role: 'verify' as const },
    ]) {
      expect(
        toSessionPrInfo({ ...bound, ...patch }).dependsOnPrs,
      ).toBeUndefined();
    }
  });

  it('keeps the edge across refresh of the same binding only', async () => {
    await setSessionPrDependency(path, delivery.url, upstream.url);
    expect(
      (await upsertSessionPr(path, delivery)).at(-1)?.dependsOnPrs,
    ).toEqual([upstream]);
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
  it('matches a stored URL variant by canonical identity and writes the canonical input', async () => {
    await writeSessionPrs(path, [
      { ...delivery, url: `${delivery.url}/?view=1` },
      sibling,
    ]);
    expect(
      await setSessionPrDependency(path, delivery.url, upstream.url),
    ).toMatchObject({ url: delivery.url, dependsOnPrs: [upstream] });
    expect(await readSessionPrs(path)).toEqual([
      { ...delivery, dependsOnPrs: [upstream] },
      sibling,
    ]);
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
        await setSessionPrDependency(path, delivery.url, url),
      ).toBeUndefined();
    }
    expect(
      await setSessionPrDependency(path, upstream.url, delivery.url),
    ).toBeUndefined();
    expect(await readSessionPrs(path)).toEqual([delivery, sibling]);
    for (const patch of [
      { source: 'review' as const },
      { role: 'review' as const },
      { role: 'verify' as const },
    ]) {
      await writeSessionPrs(path, [{ ...delivery, ...patch }]);
      expect(
        await setSessionPrDependency(path, delivery.url, upstream.url),
      ).toBeUndefined();
    }
  });
  it('serializes independent updates and refuses a corrupt sidecar', async () => {
    await Promise.all([
      setSessionPrDependency(path, delivery.url, upstream.url),
      setSessionPrDependency(path, sibling.url, upstream.url),
    ]);
    expect(await readSessionPrs(path)).toEqual([
      { ...delivery, dependsOnPrs: [upstream] },
      { ...sibling, dependsOnPrs: [upstream] },
    ]);
    await writeFile(path, '{');
    await expect(
      setSessionPrDependency(path, delivery.url, null),
    ).rejects.toThrow('Session PR sidecar is invalid');
    expect(await readSessionPrs(path)).toBeNull();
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

  it('drops malformed edge metadata, not bindings', async () => {
    await writeFile(
      path,
      JSON.stringify({
        prs: [
          { ...delivery, dependsOnPrs: [{ ...upstream, number: 4 }] },
          sibling,
        ],
      }),
    );
    expect(await readSessionPrs(path)).toEqual([delivery, sibling]);
  });
});
