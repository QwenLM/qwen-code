/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, mkdir, rm, writeFile, symlink } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { resolveVideoAttachment } from './session-attachments-root.js';
import {
  sessionAttachmentsRoots,
  SESSION_ATTACHMENTS_ROOT_ENV,
} from '@qwen-code/serve/session-attachments-root.js';

it('only resolves media in the originating workspace session attachment directory', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'qwen-video-attachments-'));
  try {
    vi.stubEnv(SESSION_ATTACHMENTS_ROOT_ENV, '');
    const config = {
      storage: new Storage(root, root),
      getSessionId: () => 'original',
      getTargetDir: () => root,
    } as unknown as Config;
    const dir = path.join(
      sessionAttachmentsRoots(root, root).root,
      'session-original',
    );
    const file = path.join(dir, 'start.png');
    await mkdir(dir, { recursive: true });
    await writeFile(file, 'dummy');
    await symlink(file, path.join(dir, 'other.png'));
    expect(
      await resolveVideoAttachment(config, 'original', 'attachment:start.png'),
    ).toBe(file);
    expect(await resolveVideoAttachment(config, 'original', file)).toBe(file);
    expect(
      await resolveVideoAttachment(config, 'original', 'attachment:other.png'),
    ).toBeUndefined();
    expect(
      await resolveVideoAttachment(config, 'different', file),
    ).toBeUndefined();
    expect(
      await resolveVideoAttachment(
        config,
        'original',
        'attachment:../start.png',
      ),
    ).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
