/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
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
    vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', join(root, 'system.json'));
    vi.stubEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', join(root, 'defaults.json'));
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
    ['{ "folderTrustFeature": true }', false],
    ['{ "folderTrust": false, "folderTrustFeature": true }', true],
    ['{ "folderTrustFeature": "true" }', true],
    ['{ "$version": 2, "folderTrustFeature": true }', true],
  ] as const)('reads folderTrustFeature in %s', (settings, result) => {
    writeFolders({ [folder]: 'DO_NOT_TRUST' });
    expect(trusted(settings)).toBe(result);
  });

  it.each([
    [false, { enabled: true }, false],
    [true, { enabled: false }, true],
    [true, {}, true],
    [false, { enabled: 'invalid' }, false],
  ] as const)(
    'prefers security.folderTrust over folderTrust=%s with nested setting %j',
    (flat, nested, result) => {
      writeFolders({ [folder]: 'DO_NOT_TRUST' });
      expect(
        trusted(
          JSON.stringify({
            folderTrust: flat,
            security: { folderTrust: nested },
          }),
        ),
      ).toBe(result);
    },
  );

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

  it.each([
    // system, user, system defaults, whether folder trust is on
    [true, undefined, undefined, true],
    [true, false, undefined, true],
    [false, true, true, false],
    [undefined, false, true, false],
    [undefined, undefined, true, true],
  ])(
    'reads the switch from system %s, user %s, defaults %s',
    (system, user, defaults, on) => {
      const files = {
        'system.json': system,
        'settings.json': user,
        'defaults.json': defaults,
      };
      for (const [file, value] of Object.entries(files)) {
        if (value === undefined) continue;
        writeFileSync(
          join(root, file),
          JSON.stringify({ security: { folderTrust: { enabled: value } } }),
        );
      }
      writeFolders({ [folder]: 'DO_NOT_TRUST' });
      expect(isLegacyFolderTrusted(folder)).toBe(!on);
    },
  );

  it.each(['system.json', 'defaults.json'])(
    'trusts nothing when %s is invalid, whatever the user settings say',
    (file) => {
      writeFileSync(join(root, file), '{');
      expect(trusted('{ "folderTrust": false }')).toBe(false);
    },
  );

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
    ['\uFEFF{ "security": { "folderTrust": { "enabled": false } } }'],
    ['{ "security": { "folderTrust": { "enabled": false, } } }'],
  ])('trusts nothing when the settings are invalid: %s', (settings) => {
    writeFolders({ [folder]: 'TRUST_FOLDER' });
    // Even an explicit decision: the daemon does not read it then.
    expect(trusted(settings)).toBe(false);
  });

  it('accepts comments in the settings', () => {
    expect(trusted('{ /* off */ "folderTrust": false }')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'trusts nothing when the settings are a dangling link',
    () => {
      symlinkSync(join(root, 'gone.json'), join(root, 'settings.json'));
      expect(isLegacyFolderTrusted(folder)).toBe(false);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'does not follow a link to the decisions, like the daemon',
    () => {
      writeFolders({ [folder]: 'TRUST_FOLDER' }, 'elsewhere.json');
      symlinkSync(
        join(root, 'elsewhere.json'),
        join(root, 'trustedFolders.json'),
      );
      expect(trusted(enabled)).toBe(false);
    },
  );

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
