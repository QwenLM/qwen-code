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

  it('omits child directories whose canonical paths exceed 1024 chars and rejects overlong list targets without deep real dirs', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-pw-len-'));
    await fs.mkdir(path.join(root, 'normal-child'));
    await fs.mkdir(path.join(root, 'long-alias'));
    const realRoot = await fs.realpath(root);
    const longTargetReal = path.join(root, 'long-alias');
    const longTargetCanonical = path.join(realRoot, 'long-alias');
    const longFakeCanonical = path.join(realRoot, 'a'.repeat(1050), 'inside');
    expect(longFakeCanonical.length).toBeGreaterThan(1024);

    const realRealpath = fs.realpath.bind(fs);
    const realStat = fs.stat.bind(fs);
    const realAccess = fs.access.bind(fs);
    const isLongFake = (target: unknown) =>
      String(target) === longFakeCanonical;

    vi.spyOn(fs, 'realpath').mockImplementation(async (target, options) => {
      const s = String(target);
      if (s === longTargetReal || s === longTargetCanonical) {
        return longFakeCanonical;
      }
      return realRealpath(target as string, options as never) as never;
    });
    vi.spyOn(fs, 'stat').mockImplementation(async (target, options) => {
      if (isLongFake(target)) {
        return { isDirectory: () => true } as never;
      }
      return realStat(target as string, options as never) as never;
    });
    vi.spyOn(fs, 'access').mockImplementation(async (target, mode) => {
      if (isLongFake(target)) {
        return undefined;
      }
      return realAccess(target as string, mode);
    });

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
    expect(names).toEqual(['normal-child']);

    const longTargetReply = JSON.parse((await list(longTargetReal)).body!);
    expect(longTargetReply.allowed).toBe(false);
    expect(longTargetReply.exists).toBe(false);
    expect(longTargetReply.reason).toBe('path_unsupported');
    expect(longTargetReply.canonicalPath).toBeUndefined();
    expect(longTargetReply.directories).toEqual([]);
  });
});
