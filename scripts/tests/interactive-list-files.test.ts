/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fsHooks = vi.hoisted(() => ({
  beforeReaddir: undefined as ((dir: string) => void) | undefined,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
      fsHooks.beforeReaddir?.(String(args[0]));
      return actual.readdirSync(...args);
    }) as typeof actual.readdirSync,
  };
});

import { listFiles } from '../../integration-tests/interactive/list-files.js';

const tempDirs: string[] = [];

afterEach(() => {
  fsHooks.beforeReaddir = undefined;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qwen-list-files-test-'));
  tempDirs.push(dir);
  return dir;
}

describe('listFiles', () => {
  it('lists nested files and returns [] for a missing root directory', () => {
    const root = createTempDir();
    const nestedDir = join(root, 'projects', 'ws', 'chats');
    mkdirSync(nestedDir, { recursive: true });
    const transcript = join(nestedDir, 'session.jsonl');
    writeFileSync(transcript, '{}\n');

    expect(listFiles(root)).toEqual([transcript]);
    expect(listFiles(join(root, 'does-not-exist'))).toEqual([]);
  });

  it('ignores transient *.archive-generation.lock directories removed before descent', () => {
    const root = createTempDir();
    const chatsDir = join(root, 'projects', 'ws', 'chats');
    const transcript = join(chatsDir, 'session.jsonl');
    const lockDir = join(chatsDir, 'session.jsonl.archive-generation.lock');
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(transcript, '{}\n');

    let removedBeforeScandir = false;
    fsHooks.beforeReaddir = (dir) => {
      if (dir === lockDir && !removedBeforeScandir) {
        rmdirSync(lockDir);
        removedBeforeScandir = true;
      }
    };

    expect(listFiles(root)).toEqual([transcript]);
    expect(removedBeforeScandir).toBe(true);
  });

  it('rethrows non-ENOENT errors from readdirSync', () => {
    const root = createTempDir();
    const file = join(root, 'not-a-directory.jsonl');
    writeFileSync(file, '{}\n');

    expect(() => listFiles(file)).toThrow(/ENOTDIR/);
  });
});
