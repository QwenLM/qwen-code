/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PersonalWorkerAgent } from './personal-worker-agent.js';

describe('PersonalWorkerAgent LIST_DIR path length registrability', () => {
  let agent: PersonalWorkerAgent | undefined;
  let root: string | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    await agent?.stop().catch(() => {});
    agent = undefined;
    if (root) {
      await fs.rm(root, { recursive: true, force: true }).catch(() => {});
      root = undefined;
    }
  });

  it('omits child directories whose canonical paths exceed 1024 chars and rejects overlong list targets', async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-pw-list-len-')),
    );
    const short = path.join(root, 'short');
    const long = path.join(root, 'long');
    await fs.mkdir(short);
    await fs.mkdir(long);

    // macOS PATH_MAX prevents creating either canonical path on disk.
    const atLimit = short.padEnd(1023, `${path.sep}dir`) + 'x';
    const overLimit = atLimit + 'x';
    const directory = await fs.stat(root);
    vi.spyOn(fs, 'realpath').mockImplementation(async (file) => {
      if (file === short) return atLimit;
      if (file === long) return overLimit;
      return String(file);
    });
    vi.spyOn(fs, 'stat').mockResolvedValue(directory);
    vi.spyOn(fs, 'access').mockResolvedValue(undefined);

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
    expect(rootReply.directories).toEqual([
      { name: 'short', canonicalPath: atLimit },
    ]);

    const longTargetReply = JSON.parse((await list(long)).body!);
    expect(longTargetReply.allowed).toBe(false);
    expect(longTargetReply.exists).toBe(false);
    expect(longTargetReply.reason).toBe('path_unsupported');
    expect(longTargetReply.canonicalPath).toBeUndefined();
    expect(longTargetReply.directories).toEqual([]);
  });
});
