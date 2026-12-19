/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  readSessionPrsDetailed,
  removeSessionPr,
  upsertSessionPr,
} from './session-pr-service.js';

describe('removeSessionPr', () => {
  let removeDir: string;
  let prPath: string;

  beforeEach(async () => {
    removeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-pr-remove-'));
    prPath = path.join(removeDir, 'sess-1.pr.json');
  });

  afterEach(async () => {
    await fs.rm(removeDir, { recursive: true, force: true });
  });

  it('removes the final binding and writes an explicit empty tombstone', async () => {
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/owner/repo/pull/42',
      state: 'open',
      source: 'create',
    });

    const result = await removeSessionPr(prPath, { number: 42 });
    expect(result.status).toBe('ok');
    expect(result.removed).toBe(true);
    expect(result.removedPr?.number).toBe(42);
    expect(result.prs).toEqual([]);

    expect(existsSync(prPath)).toBe(true);
    const detailed = await readSessionPrsDetailed(prPath);
    expect(detailed).toEqual({ status: 'ok', prs: [] });
  });

  it('removes only the matching PR while preserving order and metadata of siblings', async () => {
    await upsertSessionPr(prPath, {
      number: 10,
      url: 'https://github.com/owner/repo/pull/10',
      state: 'merged',
      source: 'create',
    });
    await upsertSessionPr(prPath, {
      number: 20,
      url: 'https://github.com/owner/repo/pull/20',
      state: 'open',
      source: 'create',
    });
    await upsertSessionPr(prPath, {
      number: 30,
      url: 'https://github.com/owner/repo/pull/30',
      state: 'closed',
      source: 'create',
    });

    const result = await removeSessionPr(prPath, { number: 20 });
    expect(result.status).toBe('ok');
    expect(result.removed).toBe(true);
    expect(result.prs.map((entry) => entry.number)).toEqual([10, 30]);
    expect(result.prs[0]?.state).toBe('merged');
    expect(result.prs[1]?.state).toBe('closed');
  });

  it('matches canonical URLs when url is supplied and declines a cross-repo mismatch', async () => {
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/Owner/Repo/pull/42',
      source: 'create',
    });

    const wrongRepo = await removeSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/other/repo/pull/42',
    });
    expect(wrongRepo.status).toBe('ok');
    expect(wrongRepo.removed).toBe(false);
    expect(wrongRepo.prs).toHaveLength(1);

    const sameRepo = await removeSessionPr(prPath, {
      number: 42,
      url: 'https://GITHUB.COM/owner/repo/pull/42/?w=1#discussion',
    });
    expect(sameRepo.status).toBe('ok');
    expect(sameRepo.removed).toBe(true);
    expect(sameRepo.prs).toEqual([]);
  });

  it('leaves absent, non-matching, and invalid sidecars untouched', async () => {
    const absent = await removeSessionPr(prPath, { number: 42 });
    expect(absent).toEqual({ status: 'absent', prs: [], removed: false });
    expect(existsSync(prPath)).toBe(false);

    await upsertSessionPr(prPath, {
      number: 10,
      url: 'https://github.com/owner/repo/pull/10',
      source: 'create',
    });
    const beforeRaw = await fs.readFile(prPath, 'utf8');
    const missing = await removeSessionPr(prPath, { number: 99 });
    expect(missing.status).toBe('ok');
    expect(missing.removed).toBe(false);
    expect(missing.prs).toHaveLength(1);
    expect(await fs.readFile(prPath, 'utf8')).toBe(beforeRaw);

    const invalidTarget = await removeSessionPr(prPath, {
      number: 10,
      url: 'javascript:alert(1)',
    });
    expect(invalidTarget.status).toBe('ok');
    expect(invalidTarget.removed).toBe(false);
    expect(invalidTarget.prs).toHaveLength(1);

    await fs.writeFile(prPath, '{not-json', 'utf8');
    const corrupt = await removeSessionPr(prPath, { number: 10 });
    expect(corrupt).toEqual({ status: 'invalid', prs: [], removed: false });
    expect(await fs.readFile(prPath, 'utf8')).toBe('{not-json');
  });
});
