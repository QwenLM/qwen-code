/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PermissionManager,
  type PermissionManagerConfig,
} from './permission-manager.js';

describe('PermissionManager — hasReadDenyRules and isFileReadDenied', () => {
  it('caches Read deny rules, invalidates on mutations, and matches canonical symlinks', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-read-deny-'));
    try {
      const realTmp = fs.realpathSync(tmpDir);
      const secret = path.join(realTmp, 'QWEN.md');
      const sibling = path.join(realTmp, 'ok.txt');
      const link = path.join(realTmp, 'alias.md');
      fs.writeFileSync(secret, 'secret');
      fs.writeFileSync(sibling, 'ok');
      fs.symlinkSync(secret, link);

      const pm = new PermissionManager({
        getProjectRoot: () => realTmp,
        getCwd: () => realTmp,
        getPermissionsAllow: () => [],
        getPermissionsAsk: () => [],
        getPermissionsDeny: () => [
          `Read(//${realTmp.replace(/^\//, '')}/QWEN.md)`,
        ],
      } as unknown as PermissionManagerConfig);
      await pm.initialize();

      expect(pm.hasReadDenyRules()).toBe(true);
      expect(pm.isFileReadDenied(secret)).toBe(true);
      expect(pm.isFileReadDenied(link)).toBe(true);
      expect(pm.isFileReadDenied(sibling)).toBe(false);

      pm.updatePersistentRules({ deny: [] });
      expect(pm.hasReadDenyRules()).toBe(false);
      expect(pm.isFileReadDenied(secret)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
