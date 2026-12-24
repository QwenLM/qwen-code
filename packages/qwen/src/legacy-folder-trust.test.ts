/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserSettingsSource } from '@qwen-code/resource';
import { isLegacyFolderTrusted } from './legacy-folder-trust.js';

describe('isLegacyFolderTrusted', () => {
  let root: string;
  let folder: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'qwen-folder-trust-'));
    folder = join(root, 'work', 'repo');
    mkdirSync(folder, { recursive: true });
    vi.stubEnv('QWEN_CODE_TRUSTED_FOLDERS_PATH', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const enabled = '{ "security": { "folderTrust": { "enabled": true } } }';
  const trusted = (settings: string | undefined): boolean =>
    isLegacyFolderTrusted(
      {
        path: join(root, 'settings.json'),
        read: () => settings,
      } as UserSettingsSource,
      folder,
    );
  const writeFolders = (rules: unknown, file = 'trustedFolders.json') =>
    writeFileSync(join(root, file), JSON.stringify(rules));

  it.each([
    [undefined],
    ['{}'],
    ['{ "security": { "folderTrust": { "enabled": false } } }'],
  ])('trusts every folder unless folder trust is on: %s', (settings) => {
    writeFolders({ [folder]: 'DO_NOT_TRUST' });
    expect(trusted(settings)).toBe(true);
  });

  it('trusts no folder without a decision', () => {
    expect(trusted(enabled)).toBe(false);
    writeFolders({ [join(root, 'other')]: 'TRUST_FOLDER' });
    expect(trusted(enabled)).toBe(false);
  });

  it('follows the most specific decision', () => {
    writeFolders({ [folder]: 'TRUST_FOLDER' });
    expect(trusted(enabled)).toBe(true);
    writeFolders({ [folder]: 'TRUST_PARENT' });
    expect(trusted(enabled)).toBe(true);
    writeFolders({ [dirname(folder)]: 'TRUST_FOLDER' });
    expect(trusted(enabled)).toBe(true);
    writeFolders({
      [dirname(folder)]: 'TRUST_FOLDER',
      [folder]: 'DO_NOT_TRUST',
    });
    expect(trusted(enabled)).toBe(false);
  });

  it('reads the file QWEN_CODE_TRUSTED_FOLDERS_PATH names', () => {
    writeFolders({ [folder]: 'TRUST_FOLDER' }, 'elsewhere.json');
    vi.stubEnv('QWEN_CODE_TRUSTED_FOLDERS_PATH', join(root, 'elsewhere.json'));
    expect(trusted(enabled)).toBe(true);
  });

  it('trusts nothing when a file cannot be parsed', () => {
    writeFolders([]);
    expect(trusted(enabled)).toBe(false);
    writeFolders({ [folder]: 'TRUST_FOLDER' });
    expect(trusted('{ "security": ')).toBe(false);
  });
});
