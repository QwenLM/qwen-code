/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PersonalWorkerAgent } from './personal-worker-agent.js';
import { workspaceIdentity } from './personal-worker-git-legacy.js';

const query = {
  operation: 'query',
  directory: '.',
  query: '',
  scopeRevision: 'a'.repeat(64),
};
const read = { operation: 'read', path: 'where.txt' };

describe('Personal Worker session file preview', () => {
  let root: string;
  let markerId: string;
  let agent: PersonalWorkerAgent;
  const makeAgent = (serverUrl = 'http://127.0.0.1:1') =>
    new PersonalWorkerAgent({
      config: {
        version: 1,
        serverUrl,
        nodeId: 'node',
        deviceToken: 'test',
        displayName: 'files',
        allowedRoots: [root],
        allowShell: false,
      },
      clientVersion: '0.35.1',
    });
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'pw-files-')));
    await mkdir(join(root, 'sub'));
    markerId = (await workspaceIdentity(root)).markerId;
    agent = makeAgent();
  });
  afterEach(async () => {
    await agent.stop();
    await rm(root, { recursive: true, force: true });
  });
  const send = (
    files: Record<string, unknown>,
    cwdRelative = 'sub',
    canonicalRoot = root,
  ) =>
    agent.handleRequest({
      requestId: randomUUID(),
      kind: 'WORKSPACE_FILES',
      path: '/workspace-files',
      method: 'POST',
      headers: {},
      body: JSON.stringify({
        protocolVersion: 1,
        canonicalRoot,
        markerId,
        cwdRelative,
        files: { protocolVersion: 1, ...files },
      }),
    });

  it('lists pages within the bound cwd and returns only small text without write limits or Shell', async () => {
    expect(agent.capabilities()).toContain('workspace/files/1');
    expect(agent.capabilities()).not.toContain('fg-shell/1');
    const marker = randomUUID();
    await writeFile(join(root, read.path), 'not this');
    await writeFile(join(root, 'sub', read.path), marker);
    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        writeFile(join(root, 'sub', `a${i}`), 'x'),
      ),
    );
    const page = JSON.parse((await send(query)).body!).files;
    expect(page.entries).toHaveLength(50);
    expect(page.maxUploadBytes).toBeUndefined();
    expect(page.maxEditBytes).toBeUndefined();
    const next = JSON.parse(
      (await send({ ...query, cursor: page.nextCursor })).body!,
    ).files;
    expect(next.entries).toEqual([
      { path: read.path, name: read.path, kind: 'file' },
    ]);
    expect(
      (
        await send({
          ...query,
          cursor: page.nextCursor,
          scopeRevision: 'b'.repeat(64),
        })
      ).status,
    ).toBe(409);
    expect(JSON.parse((await send(read)).body!).files.text).toBe(marker);
  });

  it('refuses unsafe paths, non-preview operations and a plaintext remote gateway', async () => {
    for (const path of [
      '../where.txt',
      '/a',
      'C:/a',
      'a\\b',
      '.git/config',
      '.qwen-managed-worktrees/a',
      'a/./b',
    ]) {
      expect((await send({ ...read, path })).status).toBe(400);
    }
    for (const operation of ['instructions', 'save', 'upload', 'read-editor'])
      expect((await send({ ...read, operation })).status).toBe(400);
    expect((await send({ ...query, query: 'x' })).status).toBe(400);
    expect((await send(query, '..')).status).toBe(400);
    expect((await send(query, '.', tmpdir())).status).toBe(409);
    agent = makeAgent('http://worker.invalid');
    expect(agent.capabilities()).not.toContain('workspace/files/1');
    expect((await send(query)).status).toBe(404);
  });

  it('rejects a replacement directory at the same registered path', async () => {
    const old = `${root}-original`;
    await rename(root, old);
    try {
      await mkdir(join(root, 'sub'), { recursive: true });
      await writeFile(join(root, 'sub', read.path), 'replacement');
      expect((await send(read)).status).toBe(409);
      markerId = (await workspaceIdentity(root)).markerId;
      expect((await send(read)).status).toBe(200);
    } finally {
      await rm(old, { recursive: true, force: true });
    }
  });

  it('rejects binary and oversized files and bounds concurrent reads', async () => {
    const path = join(root, 'sub', read.path);
    for (const text of ['\0binary', 'x'.repeat(24577)]) {
      await writeFile(path, text);
      expect((await send(read)).status).toBe(409);
    }
    const replies = await Promise.all(
      Array.from({ length: 5 }, () => send(query)),
    );
    expect(replies.map((r) => r.status)).toEqual([200, 200, 200, 200, 503]);
    expect((await send(query)).status).toBe(200);
  });

  it.skipIf(process.platform === 'win32')(
    'refuses symlinks at the file, cwd and root',
    async () => {
      await writeFile(join(root, read.path), 'secret');
      await symlink('../where.txt', join(root, 'sub', read.path));
      await symlink('sub', join(root, 'alias'));
      expect((await send(read)).status).toBe(409);
      expect((await send(query, 'alias')).status).toBe(409);
      expect((await send(query, '.', join(root, 'alias'))).status).toBe(409);
      expect(JSON.parse((await send(query)).body!).files.entries).toEqual([]);
    },
  );
});
