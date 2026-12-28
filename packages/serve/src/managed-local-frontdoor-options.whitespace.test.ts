/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { validateManagedLocalFrontDoorConfig } from './managed-local-frontdoor-options.js';

it.skipIf(process.platform === 'win32')(
  'rejects a trailing space rather than registering the other existing directory',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'managed-workspace-'));
    try {
      const repo = join(root, 'my repo');
      const sibling = `${repo} `;
      mkdirSync(repo);
      mkdirSync(sibling);
      const validate = (workspace: string | string[], managedOnly = true) =>
        validateManagedLocalFrontDoorConfig({
          port: 0,
          managedOnly,
          workspace,
        });
      expect(validate(repo).workspace).toBe(repo);
      expect(() => validate(sibling)).toThrow(
        /leading or trailing whitespace/u,
      );
      expect(() => validate([repo, sibling])).toThrow(
        /leading or trailing whitespace/u,
      );
      expect(() => validate(` ${repo}`)).toThrow(
        /leading or trailing whitespace/u,
      );
      expect(validate(sibling, false).workspace).toBe(repo);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
