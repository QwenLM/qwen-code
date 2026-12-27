/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearAutofixPrWatchesCacheForTesting,
  listAutofixPrWatches,
} from './autofix-pr-watches.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

describe('autofix-pr watches not-a-repository reason', () => {
  beforeEach(() => {
    clearAutofixPrWatchesCacheForTesting();
  });

  afterEach(() => {
    clearAutofixPrWatchesCacheForTesting();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports reason not-a-repository only for confirmed non-Git workspaces', async () => {
    const plain = makeTempDir('autofix-reason-plain-');
    const broken = makeTempDir('autofix-reason-broken-');
    mkdirSync(join(broken, '.git'));

    expect(await listAutofixPrWatches(plain)).toEqual({
      v: 1,
      available: false,
      watches: [],
      reason: 'not-a-repository',
    });
    expect(await listAutofixPrWatches(broken)).toEqual({
      v: 1,
      available: false,
      watches: [],
    });
  });
});
