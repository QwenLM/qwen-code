/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  link,
  mkdir,
  mkdtemp,
  rm,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  SESSION_ATTACHMENTS_ROOT_ENV,
  sessionAttachmentsRoots,
} from './session-attachments-root.js';
import { resolveSshAttachmentRead } from './ssh-session-attachment.js';

describe('SSH session attachment reads', () => {
  let base: string;
  let storage: Storage;
  let file: string;
  const resolve = (target: string) =>
    resolveSshAttachmentRead(storage, ['current'], target);

  beforeEach(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'qwen-ssh-attachment-'));
    vi.stubEnv(SESSION_ATTACHMENTS_ROOT_ENV, '');
    storage = new Storage(path.join(base, 'workspace'), base);
    const { root } = sessionAttachmentsRoots(storage.getProjectRoot(), base);
    file = path.join(root, 'session-current', 'notes.txt');
    await mkdir(path.dirname(file), { recursive: true });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(base, { recursive: true, force: true });
  });

  it('accepts only an exact file in this workspace and session', async () => {
    await writeFile(file, '中文\n');
    expect(await resolve(file)?.()).toBe('中文\n');
    expect(
      resolve(file.replace('session-current', 'session-other')),
    ).toBeUndefined();
    expect(resolve(path.join(base, 'notes.txt'))).toBeUndefined();
    expect(resolve('notes.txt')).toBeUndefined();
    expect(
      resolve(path.dirname(file) + path.sep + '..' + path.sep + 'notes.txt'),
    ).toBeUndefined();
    const other = new Storage(path.join(base, 'other'), base);
    expect(resolveSshAttachmentRead(other, ['current'], file)).toBeUndefined();
  });

  it('keeps configured and legacy paths distinct even for identical names', async () => {
    vi.stubEnv(SESSION_ATTACHMENTS_ROOT_ENV, path.join(base, 'configured'));
    const { root } = sessionAttachmentsRoots(storage.getProjectRoot(), base);
    const primary = path.join(root, 'session-current', 'notes.txt');
    await mkdir(path.dirname(primary), { recursive: true });
    await writeFile(primary, 'primary');
    await writeFile(file, 'legacy');
    expect(await resolve(primary)?.()).toBe('primary');
    expect(await resolve(file)?.()).toBe('legacy');
    await rm(primary);
    await expect(resolve(primary)?.()).rejects.toThrow('unavailable');
  });

  it('rejects a linked file substituted between preparation and execution', async () => {
    const secret = path.join(base, 'secret');
    await writeFile(secret, 'secret');
    const read = resolve(file);
    await link(secret, file);
    await expect(read?.()).rejects.toThrow('Unsafe');
  });

  it('allows text above 8 MiB but rejects oversized and binary attachments', async () => {
    const text = 'x'.repeat(8 * 1024 * 1024 + 1);
    await writeFile(file, text);
    expect(await resolve(file)?.()).toBe(text);
    await truncate(file, 50 * 1024 * 1024 + 1);
    await expect(resolve(file)?.()).rejects.toThrow('Unsafe');
    await writeFile(file, Buffer.from([0xff]));
    await expect(resolve(file)?.()).rejects.toThrow('UTF-8');
    await writeFile(file, 'a\0b');
    await expect(resolve(file)?.()).rejects.toThrow('UTF-8');
  });
});
