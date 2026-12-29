/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

describe('standalone managed GitHub identity worker', () => {
  let tmp: string;
  let repo: string;
  let entry: string;
  let request: Record<string, unknown>;
  const github = { protocolVersion: 1, operation: 'listIdentity' };
  const denied = { protocolVersion: 1, ok: false };
  const origin = 'https://github.com/example/project.git';

  function git(...args: string[]) {
    execFileSync('git', args, {
      cwd: repo,
      env: { PATH: process.env['PATH'], HOME: tmp, GIT_CONFIG_NOSYSTEM: '1' },
    });
  }

  beforeAll(async () => {
    tmp = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-identity-')),
    );
    entry = path.join(tmp, 'worker.mjs');
    await build({
      entryPoints: [
        fileURLToPath(
          new URL('./managed-workspace-github-identity.ts', import.meta.url),
        ),
      ],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile: entry,
    });
    const root = path.join(tmp, 'workspace');
    repo = path.join(root, 'repo');
    await fs.mkdir(path.join(repo, 'src'), { recursive: true });
    git('init', '-q');
    git('remote', 'add', 'origin', origin);
    const stat = await fs.stat(root, { bigint: true });
    request = {
      protocolVersion: 1,
      operation: 'probe',
      nodeId: 'node-a',
      stateDirectory: path.join(tmp, 'private'),
      root,
      allowedRoots: [root],
      cwdRelative: 'repo/src',
      localRootIdentity: { device: String(stat.dev), inode: String(stat.ino) },
      github,
    };
  });

  afterAll(async () => {
    if (tmp) await fs.rm(tmp, { recursive: true, force: true });
  });

  function run(input: string | Buffer, preload?: string) {
    const args = preload ? ['--import', preload, entry] : [entry];
    const result = spawnSync(process.execPath, args, {
      input,
      cwd: tmp,
      env: { PATH: process.env['PATH'], HOME: tmp, GIT_DIR: tmp },
      encoding: 'utf8',
      timeout: 5000,
    });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout) as unknown;
  }

  function success() {
    const response = run(JSON.stringify(request));
    expect(response).toStrictEqual({
      protocolVersion: 1,
      ok: true,
      result: {
        github: {
          protocolVersion: 1,
          kind: 'ok',
          key: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      },
    });
    return response;
  }

  it('tracks the effective remote and directory without leaking either', async () => {
    const initial = success();
    git('remote', 'set-url', 'origin', 'git@github.com:example/project.git');
    expect(success()).toEqual(initial);
    const other = 'https://github.com/example/other.git';
    git('remote', 'set-url', 'origin', other);
    const explicit = success();
    expect(explicit).not.toEqual(initial);
    git('remote', 'set-url', 'origin', origin);

    const rewrite = `url.${other}.insteadOf`;
    git('config', '--global', rewrite, origin);
    try {
      expect(success()).toEqual(explicit);
    } finally {
      git('config', '--global', '--unset', rewrite);
    }
    expect(success()).toEqual(initial);
    await fs.rename(path.join(repo, 'src'), path.join(repo, 'previous'));
    await fs.mkdir(path.join(repo, 'src'));
    expect(success()).not.toEqual(initial);
  });

  it('rejects a different host and ambiguous remotes', () => {
    git('remote', 'set-url', 'origin', 'https://other.invalid/example/repo');
    expect(run(JSON.stringify(request))).toEqual(denied);
    git('remote', 'set-url', 'origin', origin);
    git('remote', 'rename', 'origin', 'one');
    git('remote', 'add', 'two', 'https://github.com/example/other');
    try {
      expect(run(JSON.stringify(request))).toEqual(denied);
      git('config', 'remote.one.gh-resolved', 'base');
      success();
    } finally {
      git('config', '--unset', 'remote.one.gh-resolved');
      git('remote', 'remove', 'two');
      git('remote', 'rename', 'one', 'origin');
    }
  });

  it('uses the workspace token rules for ports and hostless defaults', () => {
    const initial = success();
    const http = 'http://github.com/example/project.git';
    const customPort = 'https://github.com:8443/example/project.git';
    git('config', 'remote.origin.gh-resolved', 'example/project');
    try {
      git('remote', 'set-url', 'origin', http);
      expect(success()).toEqual(initial);
      git('remote', 'set-url', 'origin', customPort);
      expect(run(JSON.stringify(request))).toEqual(denied);
      git('remote', 'set-url', 'origin', '/local/mirror.git');
      expect(run(JSON.stringify(request))).toEqual(denied);
    } finally {
      git('remote', 'set-url', 'origin', origin);
      git('config', '--unset', 'remote.origin.gh-resolved');
    }
  });

  it('rejects a remote changed between the two Git observations', async () => {
    const preload = path.join(tmp, 'change.mjs');
    await fs.writeFile(
      preload,
      `import cp from 'node:child_process';
       import { syncBuiltinESMExports } from 'node:module';
       import { promisify } from 'node:util';
       const execute = promisify(cp.execFile);
       let reads = 0;
       cp.execFile = () => { throw new Error(); };
       cp.execFile[promisify.custom] = (file, args, options) => {
         if (args[0] === 'remote' && ++reads === 2) {
           cp.execFileSync('git', ['remote','set-url','origin','https://github.com/example/changed'], options);
         }
         return execute(file, args, options);
       };
       syncBuiltinESMExports();`,
    );
    try {
      const response = run(JSON.stringify(request), preload);
      expect(
        execFileSync('git', ['remote', 'get-url', 'origin'], {
          cwd: repo,
          env: { HOME: tmp, PATH: process.env['PATH'] },
          encoding: 'utf8',
        }).trim(),
      ).toBe('https://github.com/example/changed');
      expect(response).toEqual({
        protocolVersion: 1,
        ok: false,
        code: 'unstable',
      });
    } finally {
      git('remote', 'set-url', 'origin', origin);
    }
  });

  it('rejects malformed, oversized and invalid UTF-8 input', () => {
    const valid = JSON.stringify(request);
    expect(run('{')).toEqual(denied);
    expect(run(valid.padEnd(65537))).toEqual(denied);
    expect(
      run(Buffer.concat([Buffer.from(valid), Buffer.from([255])])),
    ).toEqual(denied);
  });

  it('rejects extra fields, bad scope, and untrusted anchors', () => {
    for (const patch of [
      { auth: {} },
      { github: { ...github, auth: { token: 'never-echo' } } },
      { github: { ...github, operation: 'list' } },
      { protocolVersion: 2 },
      { operation: 'ensure' },
      { nodeId: '' },
      { allowedRoots: [] },
      { allowedRoots: [tmp, 'relative'] },
      { stateDirectory: repo },
      { cwdRelative: 'repo/../repo' },
      { localRootIdentity: { device: '0', inode: '0' } },
    ]) {
      expect(run(JSON.stringify({ ...request, ...patch }))).toEqual(denied);
    }
  });
});
