/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isLegacyFolderTrusted } from './legacy-folder-trust.js';

describe('isLegacyFolderTrusted', () => {
  let root: string;
  let folder: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'qwen-folder-trust-'));
    folder = join(root, 'work', 'repo');
    mkdirSync(folder, { recursive: true });
    vi.stubEnv('QWEN_CODE_TRUSTED_FOLDERS_PATH', '');
    vi.stubEnv('QWEN_HOME', root);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const enabled = '{ "security": { "folderTrust": { "enabled": true } } }';
  const trusted = (settings: string | undefined): boolean => {
    if (settings !== undefined) {
      writeFileSync(join(root, 'settings.json'), settings);
    }
    return isLegacyFolderTrusted(folder);
  };
  const writeFolders = (rules: unknown, file = 'trustedFolders.json') =>
    writeFileSync(join(root, file), JSON.stringify(rules));

  it.each([
    [undefined],
    ['{}'],
    ['{ "security": { "folderTrust": { "enabled": false } } }'],
    ['{ "folderTrust": false }'],
    ['{ "$version": 2, "folderTrust": true }'],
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

  it('reads the daemon home, not the config directory of the kernel', () => {
    vi.stubEnv('QWEN_CONFIG_DIR', join(root, 'elsewhere'));
    writeFolders({ [folder]: 'DO_NOT_TRUST' });
    expect(trusted(enabled)).toBe(false);
  });

  it.each([
    ['{ "security": '],
    ['[]'],
    ['{ "security": true }'],
    ['{ "security": { "folderTrust": true } }'],
    ['{ "security": { "folderTrust": { "enabled": "true" } } }'],
    ['{ "security": { "folderTrust": { "enabled": null } } }'],
    ['{ "folderTrust": "true" }'],
  ])('trusts nothing when the settings are invalid: %s', (settings) => {
    writeFolders({ [folder]: 'TRUST_FOLDER' });
    // Even an explicit decision: the daemon does not read it then.
    expect(trusted(settings)).toBe(false);
  });

  it('honors the switch of the first settings format', () => {
    expect(trusted('{ "folderTrust": true }')).toBe(false);
    writeFolders({ [folder]: 'TRUST_FOLDER' });
    expect(trusted('{ "folderTrust": true }')).toBe(true);
  });

  it('trusts nothing when a decision is invalid', () => {
    writeFolders([]);
    expect(trusted(enabled)).toBe(false);
    writeFolders({
      [dirname(folder)]: 'TRUST_FOLDER',
      [folder]: 'DO_NOT_TRUSTED',
    });
    expect(trusted(enabled)).toBe(false);
  });
});
