/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertNoExtensionTurnReaders,
  createExtensionTurnReader,
  supportsLocalExtensionTurnStore,
} from './turn-readers.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('turn-readers local mount detection', () => {
  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'supports existing and not-yet-created directories on local filesystems',
    async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-tr-test-'));
      tempDirs.push(root);
      const nested = path.join(root, 'not-yet-created', 'extension-store');

      expect(supportsLocalExtensionTurnStore(root)).toBe(true);
      expect(supportsLocalExtensionTurnStore(nested)).toBe(true);

      const release = await createExtensionTurnReader(root);
      await expect(assertNoExtensionTurnReaders(root)).rejects.toMatchObject({
        code: 'extension_store_in_use',
      });
      await release();
      await expect(assertNoExtensionTurnReaders(root)).resolves.toBeUndefined();
    },
  );

  it.runIf(process.platform === 'darwin')(
    'rejects non-POSIX pseudo-filesystems on macOS',
    () => {
      expect(supportsLocalExtensionTurnStore('/dev')).toBe(false);
    },
  );
});
