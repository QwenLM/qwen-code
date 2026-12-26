/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  readCachedPrReviewGuide,
  reviewGuideCacheFileName,
  reviewGuideStoreDir,
  writeCachedPrReviewGuide,
  type PrReviewGuideCacheKey,
} from './workspace-github-pr-review-guide-store.js';

function makeGuide(sha: string, generatedAt: string) {
  return {
    headSha: sha,
    generatedAt,
    summary: `Summary for ${sha.slice(0, 7)}`,
    stops: [],
    mechanicalFiles: [],
    totalFiles: 0,
  };
}

describe('workspace-github-pr-review-guide store', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-pr-guide-store-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const baseKey = (
    workspaceId: string,
    prNumber: number,
  ): PrReviewGuideCacheKey => ({
    workspaceId,
    host: 'github.com',
    repo: 'QwenLM/qwen-code',
    prNumber,
  });

  it('keeps latestHeadSha pointed at the newest generatedAt across out-of-order writes', async () => {
    const runtimeBaseDir = path.join(root, 'store-order-test');
    const key = baseKey('ws-order', 100);
    const shaOld = 'a'.repeat(40);
    const shaNew = 'b'.repeat(40);

    await writeCachedPrReviewGuide(
      runtimeBaseDir,
      key,
      makeGuide(shaNew, '2026-12-22T10:00:00.000Z'),
    );
    await writeCachedPrReviewGuide(
      runtimeBaseDir,
      key,
      makeGuide(shaOld, '2026-12-22T09:00:00.000Z'),
    );

    const latest = await readCachedPrReviewGuide(runtimeBaseDir, key);
    expect(latest.status).toBe('ready');
    expect(latest.guide?.headSha).toBe(shaNew);

    const exactOld = await readCachedPrReviewGuide(runtimeBaseDir, key, shaOld);
    expect(exactOld.status).toBe('ready');
    expect(exactOld.guide?.headSha).toBe(shaOld);

    const stale = await readCachedPrReviewGuide(
      runtimeBaseDir,
      key,
      'c'.repeat(40),
    );
    expect(stale.status).toBe('stale');
    expect(stale.guide?.headSha).toBe(shaNew);
  });

  it('bounds persisted headSha history per PR and ignores corrupted cache files gracefully', async () => {
    const runtimeBaseDir = path.join(root, 'store-test');
    const key = baseKey('ws-store', 99);
    const sha1 = '1'.repeat(40);
    const sha2 = '2'.repeat(40);
    const sha3 = '3'.repeat(40);
    const sha4 = '4'.repeat(40);

    await writeCachedPrReviewGuide(
      runtimeBaseDir,
      key,
      makeGuide(sha1, '2026-12-22T01:00:00.000Z'),
    );
    await writeCachedPrReviewGuide(
      runtimeBaseDir,
      key,
      makeGuide(sha2, '2026-12-22T02:00:00.000Z'),
    );
    await writeCachedPrReviewGuide(
      runtimeBaseDir,
      key,
      makeGuide(sha3, '2026-12-22T03:00:00.000Z'),
    );
    await writeCachedPrReviewGuide(
      runtimeBaseDir,
      key,
      makeGuide(sha4, '2026-12-22T04:00:00.000Z'),
    );

    // Latest 3 heads remain exact hits; oldest sha1 was evicted and now reads stale.
    expect(
      (await readCachedPrReviewGuide(runtimeBaseDir, key, sha4)).status,
    ).toBe('ready');
    expect(
      (await readCachedPrReviewGuide(runtimeBaseDir, key, sha2)).status,
    ).toBe('ready');
    const evicted = await readCachedPrReviewGuide(runtimeBaseDir, key, sha1);
    expect(evicted.status).toBe('stale');
    expect(evicted.guide?.headSha).toBe(sha4);

    // Corrupted JSON file degrades cleanly to empty instead of throwing.
    const cacheFile = path.join(
      reviewGuideStoreDir(runtimeBaseDir),
      reviewGuideCacheFileName(key),
    );
    fs.writeFileSync(cacheFile, '{corrupted json', 'utf8');
    expect(await readCachedPrReviewGuide(runtimeBaseDir, key, sha4)).toEqual({
      status: 'empty',
      stale: false,
      guide: null,
    });
  });

  it('serializes concurrent cache writes for the same PR so no headSha snapshot is lost', async () => {
    const runtimeBaseDir = path.join(root, 'store-concurrent-test');
    const key = baseKey('ws-concurrent', 101);
    for (let round = 0; round < 5; round += 1) {
      const shaLow = (round * 2).toString(16).padStart(2, '0').repeat(20);
      const shaHigh = (round * 2 + 1).toString(16).padStart(2, '0').repeat(20);
      const generatedAt = `2026-12-22T0${round}:00:00.000Z`;
      await Promise.all([
        writeCachedPrReviewGuide(
          runtimeBaseDir,
          key,
          makeGuide(shaLow, generatedAt),
        ),
        writeCachedPrReviewGuide(
          runtimeBaseDir,
          key,
          makeGuide(shaHigh, generatedAt),
        ),
      ]);
      expect(
        (await readCachedPrReviewGuide(runtimeBaseDir, key, shaLow)).status,
      ).toBe('ready');
      expect(
        (await readCachedPrReviewGuide(runtimeBaseDir, key, shaHigh)).status,
      ).toBe('ready');
    }
  });

  it('matches a legacy uppercase cached headSha key when reading a lowercase head', async () => {
    const runtimeBaseDir = path.join(root, 'store-case-parity-test');
    const key = baseKey('ws-case', 102);
    const upperSha = 'A'.repeat(40);
    const lowerSha = upperSha.toLowerCase();

    await writeCachedPrReviewGuide(
      runtimeBaseDir,
      key,
      makeGuide(upperSha, '2026-12-22T05:00:00.000Z'),
    );

    const matched = await readCachedPrReviewGuide(
      runtimeBaseDir,
      key,
      lowerSha,
    );
    expect(matched.status).toBe('ready');
    expect(matched.stale).toBe(false);
    expect(matched.guide?.headSha).toBe(upperSha);

    const different = await readCachedPrReviewGuide(
      runtimeBaseDir,
      key,
      'b'.repeat(40),
    );
    expect(different.status).toBe('stale');
    expect(different.stale).toBe(true);
    expect(different.guide?.headSha).toBe(upperSha);
  });

  it.each([
    ['a', 'A'],
    ['A', 'a'],
  ])(
    'reads the newer legacy guide when the SHA casing changed from %s to %s',
    async (first, second) => {
      const key = baseKey('ws-duplicates', 104);
      const fresh = makeGuide(second.repeat(40), '2026-12-22T07:00:00.000Z');
      const older = makeGuide(first.repeat(40), '2026-12-22T06:00:00.000Z');
      await writeCachedPrReviewGuide(root, key, fresh);
      const file = path.join(
        reviewGuideStoreDir(root),
        reviewGuideCacheFileName(key),
      );
      const record = JSON.parse(fs.readFileSync(file, 'utf8')) as object;
      fs.writeFileSync(
        file,
        JSON.stringify({
          ...record,
          guides: { [older.headSha]: older, [fresh.headSha]: fresh },
        }),
      );

      for (const sha of [older.headSha, fresh.headSha]) {
        expect(await readCachedPrReviewGuide(root, key, sha)).toEqual({
          status: 'ready',
          stale: false,
          guide: fresh,
        });
      }
    },
  );

  it('replaces a legacy uppercase key when writing the same head in lowercase', async () => {
    const runtimeBaseDir = path.join(root, 'store-case-replace-test');
    const key = baseKey('ws-case-replace', 103);
    const upperSha = 'C'.repeat(40);
    const lowerSha = upperSha.toLowerCase();

    await writeCachedPrReviewGuide(
      runtimeBaseDir,
      key,
      makeGuide(upperSha, '2026-12-22T06:00:00.000Z'),
    );
    const replacement = {
      ...makeGuide(lowerSha, '2026-12-22T07:00:00.000Z'),
      summary: 'Fresh lowercase replacement',
    };
    await writeCachedPrReviewGuide(runtimeBaseDir, key, replacement);

    const cacheFile = path.join(
      reviewGuideStoreDir(runtimeBaseDir),
      reviewGuideCacheFileName(key),
    );
    const persisted = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as {
      guides: Record<string, { summary: string }>;
    };
    expect(Object.keys(persisted.guides)).toEqual([lowerSha]);

    const read = await readCachedPrReviewGuide(runtimeBaseDir, key, lowerSha);
    expect(read.status).toBe('ready');
    expect(read.guide?.headSha).toBe(lowerSha);
    expect(read.guide?.summary).toBe('Fresh lowercase replacement');
  });
});
