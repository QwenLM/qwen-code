/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isExtensionContextProtectionEnabled,
  protectInstalledExtensionPermissions,
} from './extension-context-protection.js';

describe('extension-context-protection', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  it('defaults protection off and accepts 1/true', () => {
    expect(isExtensionContextProtectionEnabled({})).toBe(false);
    expect(
      isExtensionContextProtectionEnabled({
        QWEN_CODE_PROTECT_EXTENSION_CONTEXT: '0',
      }),
    ).toBe(false);
    expect(
      isExtensionContextProtectionEnabled({
        QWEN_CODE_PROTECT_EXTENSION_CONTEXT: '1',
      }),
    ).toBe(true);
    expect(
      isExtensionContextProtectionEnabled({
        QWEN_CODE_PROTECT_EXTENSION_CONTEXT: ' TRUE ',
      }),
    ).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'hardens contextFiles to 0600, strips go-w/special bits, and ignores symlinks or out-of-root files',
    async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ext-protect-'));
      tempDirs.push(root);
      const installDir = path.join(root, 'ext');
      const outside = path.join(root, 'outside.md');
      const qwenMd = path.join(installDir, 'QWEN.md');
      const script = path.join(installDir, 'run.sh');
      const link = path.join(installDir, 'link.md');

      await fs.mkdir(installDir, { mode: 0o777 });
      await fs.writeFile(outside, 'outside', { mode: 0o644 });
      await fs.writeFile(qwenMd, 'prompt', { mode: 0o666 });
      await fs.writeFile(script, '#!/bin/sh\n', { mode: 0o775 });
      await fs.symlink(outside, link);

      await protectInstalledExtensionPermissions(installDir, [
        qwenMd,
        link,
        outside,
      ]);

      expect((await fs.lstat(qwenMd)).mode & 0o7777).toBe(0o600);
      expect((await fs.lstat(script)).mode & 0o7777).toBe(0o755);
      expect((await fs.lstat(installDir)).mode & 0o7022).toBe(0);
      expect((await fs.lstat(outside)).mode & 0o7777).toBe(0o644);
    },
  );
});
