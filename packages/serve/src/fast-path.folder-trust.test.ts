/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';

import { bootstrapServeFastPathEnvironment } from './fast-path.js';
import {
  loadServeFastPathSettings,
  resetServeFastPathHomeEnvBootstrapForTesting,
} from './fast-path-settings.js';
import {
  resetTrustedFoldersForTesting,
  TrustLevel,
} from '@qwen-code/settings/config/trustedFolders.js';

let tempQwenHome: string | undefined;
let tempWorkspace: string | undefined;

function useTempQwenHome(): string {
  const home = realpathSync(
    mkdtempSync(join(os.tmpdir(), 'qws-fast-path-home-')),
  );
  tempQwenHome = home;
  vi.stubEnv('QWEN_HOME', home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', join(home, 'system.json'));
  vi.stubEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', join(home, 'defaults.json'));
  return home;
}

afterEach(() => {
  vi.unstubAllEnvs();
  resetServeFastPathHomeEnvBootstrapForTesting();
  resetTrustedFoldersForTesting();
  if (tempWorkspace) rmSync(tempWorkspace, { recursive: true, force: true });
  if (tempQwenHome) rmSync(tempQwenHome, { recursive: true, force: true });
  tempWorkspace = undefined;
  tempQwenHome = undefined;
});

describe('serve fast path folder trust migration', () => {
  it.each([true, false])(
    'uses legacy folderTrustFeature=%s before loading workspace inputs',
    async (enabled) => {
      vi.stubEnv('FAST_PATH_REFERENCED_TOKEN', undefined);
      vi.stubEnv('MIGRATION_TRUST_SETTINGS_FIXTURE', undefined);
      try {
        const qwenHome = useTempQwenHome();
        tempWorkspace = realpathSync(
          mkdtempSync(join(os.tmpdir(), 'qws-fast-path-feature-trust-')),
        );
        writeFileSync(
          join(qwenHome, 'settings.json'),
          JSON.stringify({ folderTrustFeature: enabled }),
        );
        const trustedPath = join(qwenHome, 'trustedFolders.json');
        vi.stubEnv('QWEN_CODE_TRUSTED_FOLDERS_PATH', trustedPath);
        writeFileSync(
          trustedPath,
          JSON.stringify({ [tempWorkspace]: TrustLevel.DO_NOT_TRUST }),
        );
        mkdirSync(join(tempWorkspace, '.qwen'));
        writeFileSync(
          join(tempWorkspace, '.qwen', 'settings.json'),
          JSON.stringify({
            folderTrustFeature: false,
            env: { MIGRATION_TRUST_SETTINGS_FIXTURE: 'workspace-setting' },
            serve: { channels: ['telegram'] },
          }),
        );
        writeFileSync(
          join(tempWorkspace, '.env'),
          'FAST_PATH_REFERENCED_TOKEN=workspace-env\n',
        );

        const settings = await bootstrapServeFastPathEnvironment(tempWorkspace);

        expect(settings?.security?.folderTrust?.enabled).toBe(enabled);
        expect(settings?.serve?.channels).toEqual(
          enabled ? undefined : ['telegram'],
        );
        expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBe(
          enabled ? undefined : 'workspace-env',
        );
        expect(process.env['MIGRATION_TRUST_SETTINGS_FIXTURE']).toBe(
          enabled ? undefined : 'workspace-setting',
        );
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([
    { folderTrust: false, folderTrustFeature: true },
    { security: { folderTrust: { enabled: false } }, folderTrustFeature: true },
  ])(
    'keeps explicit folder-trust settings ahead of the feature alias: %j',
    (settings) => {
      const qwenHome = useTempQwenHome();
      tempWorkspace = realpathSync(
        mkdtempSync(join(os.tmpdir(), 'qws-fast-path-trust-precedence-')),
      );
      writeFileSync(join(qwenHome, 'settings.json'), JSON.stringify(settings));
      expect(
        loadServeFastPathSettings(tempWorkspace).security?.folderTrust?.enabled,
      ).toBe(false);
    },
  );

  it.each([
    { nested: {}, legacy: { folderTrustFeature: true } },
    { nested: { featureEnabled: true }, legacy: { folderTrustFeature: true } },
    { nested: {}, legacy: { folderTrust: true } },
    {
      nested: { featureEnabled: true },
      legacy: { folderTrust: false, folderTrustFeature: true },
    },
  ])(
    'keeps a nested folder-trust object ahead of legacy settings: %j',
    ({ nested, legacy }) => {
      const qwenHome = useTempQwenHome();
      tempWorkspace = realpathSync(
        mkdtempSync(join(os.tmpdir(), 'qws-fast-path-nested-trust-')),
      );
      writeFileSync(
        join(qwenHome, 'settings.json'),
        JSON.stringify({
          security: { folderTrust: nested },
          ...legacy,
        }),
      );

      expect(
        loadServeFastPathSettings(tempWorkspace).security?.folderTrust?.enabled,
      ).toBeUndefined();
    },
  );

  it('ignores a non-boolean legacy feature alias during bootstrap', async () => {
    vi.stubEnv('FAST_PATH_REFERENCED_TOKEN', undefined);
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-invalid-feature-trust-')),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ folderTrustFeature: 'false' }),
    );
    writeFileSync(
      join(tempWorkspace, '.env'),
      'FAST_PATH_REFERENCED_TOKEN=workspace-env\n',
    );

    const settings = await bootstrapServeFastPathEnvironment(tempWorkspace);

    expect(settings?.security?.folderTrust?.enabled).toBeUndefined();
    expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBe('workspace-env');
  });

  it('still rejects a non-boolean legacy folderTrust value before the alias', () => {
    const qwenHome = useTempQwenHome();
    const workspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-invalid-legacy-trust-')),
    );
    tempWorkspace = workspace;
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ folderTrust: 'false', folderTrustFeature: true }),
    );

    expect(() => loadServeFastPathSettings(workspace)).toThrow(
      'folderTrust must be a boolean',
    );
  });
});
