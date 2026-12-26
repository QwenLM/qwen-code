/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { PersonalWorkerAgent } from './personal-worker-agent.js';

describe('PersonalWorkerAgent LIST_DIR path length registrability', () => {
  let agent: PersonalWorkerAgent | undefined;
  let root: string | undefined;

  afterEach(async () => {
    await agent?.stop().catch(() => {});
    agent = undefined;
    if (root) {
      await fs.rm(root, { recursive: true, force: true }).catch(() => {});
      root = undefined;
    }
  });

  it('omits child directories whose canonical paths exceed 1024 chars and rejects overlong list targets', async () => {
    if (process.platform === 'win32') return;
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-pw-list-len-'));
    await fs.mkdir(path.join(root, 'normal-child'));
    let deep = path.join(root, 'deep');
    await fs.mkdir(deep);
    for (let level = 0; level < 5; level++) {
      deep = path.join(deep, 's'.repeat(190));
      await fs.mkdir(deep);
    }
    // 'deep' directory's children have canonicalPath length > 1024.
    const longChildName = 'c'.repeat(200);
    await fs.mkdir(path.join(deep, longChildName));

    agent = new PersonalWorkerAgent({
      config: {
        version: 1,
        serverUrl: 'http://127.0.0.1:1',
        nodeId: 'pw_list_len',
        deviceToken: 'token',
        displayName: 'List Length',
        allowedRoots: [root],
        allowShell: false,
      },
      clientVersion: '0.32.0',
    });

    const list = (targetPath: string) =>
      agent!.handleRequest({
        requestId: randomUUID(),
        kind: 'LIST_DIR',
        method: 'POST',
        path: '/list-directory',
        headers: {},
        body: JSON.stringify({ path: targetPath }),
      });

    const rootReply = JSON.parse((await list(root)).body!);
    expect(rootReply.allowed).toBe(true);
    const names = rootReply.directories.map((d: { name: string }) => d.name);
    expect(names).toEqual(['deep', 'normal-child']);

    const deepReply = JSON.parse((await list(deep)).body!);
    expect(deepReply.allowed).toBe(true);
    expect(deepReply.directories).toEqual([]);

    const tooLongTarget = path.join(deep, longChildName);
    expect(tooLongTarget.length).toBeGreaterThan(1024);
    const longTargetReply = JSON.parse((await list(tooLongTarget)).body!);
    expect(longTargetReply.allowed).toBe(false);
    expect(longTargetReply.canonicalPath).toBeUndefined();
    expect(longTargetReply.directories).toEqual([]);
  });
});
