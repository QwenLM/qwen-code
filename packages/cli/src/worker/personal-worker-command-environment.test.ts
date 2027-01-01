/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPersonalCommandEnvironment } from './personal-worker-command-environment.js';

const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function fixture() {
  const parent = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-pw-env-')),
  );
  roots.push(parent);
  const workspace = path.join(parent, 'workspace');
  await fs.mkdir(workspace);
  vi.stubEnv('TMPDIR', parent);
  return { parent, workspace };
}

describe('createPersonalCommandEnvironment', () => {
  it('exposes the cleanup path and removes its private home', async () => {
    const { workspace } = await fixture();
    const environment = await createPersonalCommandEnvironment(workspace, [
      workspace,
    ]);
    const home = environment.env['HOME'];
    expect(home).toMatch(/qwen-pw-command-/);
    expect(environment.cleanupPath).toBe(home);
    await environment.dispose();
    await expect(fs.stat(home!)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not remove a path whose identity stops being a directory', async () => {
    const { workspace } = await fixture();
    const environment = await createPersonalCommandEnvironment(workspace, [
      workspace,
    ]);
    const home = environment.env['HOME']!;
    const created = await fs.lstat(home, { bigint: true });
    vi.spyOn(fs, 'lstat').mockResolvedValueOnce({
      isDirectory: () => false,
      dev: created.dev,
      ino: created.ino,
      birthtimeNs: created.birthtimeNs,
    } as never);
    await environment.dispose();
    await expect(fs.stat(home)).resolves.toBeTruthy();
  });
});
