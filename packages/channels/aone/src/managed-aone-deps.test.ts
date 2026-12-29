/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AoneCommandError, setA1ExecForTest } from './a1-client.js';
import { createManagedAoneDeps } from './managed-aone-deps.js';

afterEach(() => {
  setA1ExecForTest();
});

describe('createManagedAoneDeps', () => {
  it('fetches MR views through a1 repo mr view and caches positives and negatives per tick', async () => {
    const calls: string[][] = [];
    let failView = false;
    const deps = createManagedAoneDeps({
      runA1Json: async <T>(args: readonly string[]): Promise<T> => {
        calls.push([...args]);
        if (failView) throw new AoneCommandError('forbidden');
        if (args[3] === '8') return {} as T;
        return {
          mergeRequest: {
            title: 'Stub MR title',
            detailUrl: 'https://code.alibaba-inc.com/test/repo/codereview/7',
          },
        } as T;
      },
    });

    await expect(deps.fetchAoneView('Test/Repo', 7)).resolves.toEqual({
      title: 'Stub MR title',
      url: 'https://code.alibaba-inc.com/test/repo/codereview/7',
    });
    // Case-insensitive repo key hits the same cache entry; no second call.
    await expect(deps.fetchAoneView('test/repo', 7)).resolves.toEqual({
      title: 'Stub MR title',
      url: 'https://code.alibaba-inc.com/test/repo/codereview/7',
    });
    expect(calls).toEqual([['repo', 'mr', 'view', '7', '--repo', 'Test/Repo']]);

    // Missing mergeRequest fields degrade to empty strings; detailUrl is never
    // assembled from repo/mrId.
    await expect(deps.fetchAoneView('test/repo', 8)).resolves.toEqual({
      title: '',
      url: '',
    });

    failView = true;
    await expect(deps.fetchAoneView('test/repo', 9)).rejects.toThrow(
      'forbidden',
    );
    const callsAfterFailure = calls.length;
    // Negative cache: a second attempt in the same tick returns empty without
    // another a1 call.
    await expect(deps.fetchAoneView('test/repo', 9)).resolves.toEqual({
      title: '',
      url: '',
    });
    expect(calls).toHaveLength(callsAfterFailure);

    // The next tick clears both positive and negative entries.
    deps.resetAoneViewCache();
    failView = false;
    await expect(deps.fetchAoneView('test/repo', 7)).resolves.toEqual({
      title: 'Stub MR title',
      url: 'https://code.alibaba-inc.com/test/repo/codereview/7',
    });
    expect(calls).toHaveLength(callsAfterFailure + 1);
    failView = true;
    await expect(deps.fetchAoneView('test/repo', 9)).rejects.toThrow(
      'forbidden',
    );
    expect(calls).toHaveLength(callsAfterFailure + 2);
  });

  it('posts comments write-once through a1 repo mr comment create without retry', async () => {
    const calls: string[][] = [];
    let fail = false;
    const deps = createManagedAoneDeps({
      runA1Json: async <T>(args: readonly string[]): Promise<T> => {
        calls.push([...args]);
        if (fail) throw new AoneCommandError('permission denied');
        return { id: 999 } as T;
      },
    });

    await expect(
      deps.postComment('test/repo', 30825167, 'agent reply', 'msg-1'),
    ).resolves.toEqual({ id: 999 });
    expect(calls).toEqual([
      [
        'repo',
        'mr',
        'comment',
        'create',
        '--repo',
        'test/repo',
        '--mr',
        '30825167',
        '-m',
        'agent reply',
      ],
    ]);

    fail = true;
    await expect(
      deps.postComment('test/repo', 30825167, 'second', 'msg-2'),
    ).rejects.toThrow('permission denied');
    // Exactly one call per postComment invocation: no retry around a write.
    expect(calls).toHaveLength(2);
  });

  it('uses injected whoami/lock and defaults the remaining deps', async () => {
    const whoami = async () => 'Stub-Bot';
    const release = async () => undefined;
    const lock = async () => release;
    const deps = createManagedAoneDeps({ whoami, lock });
    await expect(deps.whoami()).resolves.toBe('Stub-Bot');
    await expect(deps.lock('/tmp/x', () => {})).resolves.toBe(release);
    expect(typeof deps.runA1Json).toBe('function');
    expect(typeof deps.postComment).toBe('function');
    expect(typeof deps.fetchAoneView).toBe('function');
  });
});

describe('createManagedAoneDeps against a real executable fake a1 child process', () => {
  const dirs: string[] = [];
  const prevPath = process.env['PATH'];

  afterEach(() => {
    process.env['PATH'] = prevPath;
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('spawns a1 for whoami, view, and comment create through the default transport', async () => {
    const binDir = mkdtempSync(join(tmpdir(), 'fake-a1-bin-'));
    const logFile = join(binDir, 'calls.log');
    dirs.push(binDir);
    const script = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
if (args[0] === 'auth' && args[1] === 'whoami') {
  process.stdout.write(JSON.stringify({ account: 'Stub-Bot' }));
} else if (args[0] === 'repo' && args[1] === 'mr' && args[2] === 'view') {
  process.stdout.write(JSON.stringify({
    mergeRequest: { title: 'Fake MR', detailUrl: 'https://example.invalid/mr/7' },
  }));
} else if (args[0] === 'repo' && args[1] === 'mr' && args[2] === 'comment') {
  process.stdout.write(JSON.stringify({ id: 321 }));
} else {
  process.stdout.write(JSON.stringify({ schemaVersion: 'a1.error/v1', message: 'unexpected' }));
}
`;
    const scriptPath = join(binDir, 'a1');
    writeFileSync(scriptPath, script);
    chmodSync(scriptPath, 0o755);
    process.env['PATH'] = `${binDir}:${prevPath ?? ''}`;

    const deps = createManagedAoneDeps();
    await expect(deps.whoami()).resolves.toBe('Stub-Bot');
    await expect(deps.fetchAoneView('test/repo', 7)).resolves.toEqual({
      title: 'Fake MR',
      url: 'https://example.invalid/mr/7',
    });
    await expect(
      deps.postComment('test/repo', 7, 'hello', 'msg-1'),
    ).resolves.toEqual({ id: 321 });

    const logged = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[]);
    expect(logged[0]).toContain('whoami');
    expect(logged[1]).toEqual(
      expect.arrayContaining([
        'repo',
        'mr',
        'view',
        '7',
        '--repo',
        'test/repo',
      ]),
    );
    expect(logged[2]).toEqual(
      expect.arrayContaining([
        'repo',
        'mr',
        'comment',
        'create',
        '--repo',
        'test/repo',
        '--mr',
        '7',
        '-m',
        'hello',
      ]),
    );
  });
});
