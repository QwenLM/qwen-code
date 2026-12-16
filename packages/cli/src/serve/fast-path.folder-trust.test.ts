/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
} from '../config/trustedFolders.js';

let tempWorkspace: string | undefined;
let tempQwenHome: string | undefined;
const environmentKeys = [
  'QWEN_SERVER_TOKEN',
  'FAST_PATH_REFERENCED_TOKEN',
  'QWEN_HOME',
  'HOME',
  'USERPROFILE',
  'QWEN_CODE_SYSTEM_SETTINGS_PATH',
  'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
  'QWEN_CODE_TRUSTED_FOLDERS_PATH',
] as const;
const originalEnvironment = new Map(
  environmentKeys.map((key) => [key, process.env[key]]),
);

function useTempQwenHome(): string {
  tempQwenHome = realpathSync(
    mkdtempSync(join(os.tmpdir(), 'qws-fast-path-home-')),
  );
  process.env['QWEN_HOME'] = tempQwenHome;
  process.env['HOME'] = tempQwenHome;
  process.env['USERPROFILE'] = tempQwenHome;
  process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = join(
    tempQwenHome,
    'system-settings.json',
  );
  process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = join(
    tempQwenHome,
    'system-defaults.json',
  );
  return tempQwenHome;
}

afterEach(() => {
  for (const key of environmentKeys) {
    const value = originalEnvironment.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetServeFastPathHomeEnvBootstrapForTesting();
  resetTrustedFoldersForTesting();
  if (tempWorkspace) rmSync(tempWorkspace, { recursive: true, force: true });
  if (tempQwenHome) rmSync(tempQwenHome, { recursive: true, force: true });
  tempWorkspace = undefined;
  tempQwenHome = undefined;
});

describe('serve fast path folder trust', () => {
  it('passes a malformed dead folder-trust key through without discarding the summary', () => {
    const qwenHome = useTempQwenHome();
    const workspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-dead-trust-malformed-')),
    );
    tempWorkspace = workspace;
    // A raw (unmigrated) file keeps the string form the migration would have
    // tolerated. Throwing here would land in the serve boot's
    // "falling back to defaults" branch and drop policy.* with it.
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({
        security: { folderTrust: { featureEnabled: 'true' } },
        policy: { permissionStrategy: 'local-only' },
        serve: { maxSessions: 3 },
      }),
    );
    const settings = loadServeFastPathSettings(workspace);
    expect(settings.security).toBeUndefined();
    expect(settings.policy?.permissionStrategy).toBe('local-only');
    expect(settings.serve?.maxSessions).toBe(3);
  });

  it.each([true, false])(
    'honors the dead folder-trust key on a file the migration already stamped (value %s)',
    async (choice) => {
      delete process.env['QWEN_SERVER_TOKEN'];
      delete process.env['FAST_PATH_REFERENCED_TOKEN'];
      const qwenHome = useTempQwenHome();
      tempWorkspace = realpathSync(
        mkdtempSync(join(os.tmpdir(), 'qws-fast-path-dead-trust-')),
      );
      writeFileSync(
        join(qwenHome, 'settings.json'),
        JSON.stringify({
          $version: 4,
          security: { folderTrust: { featureEnabled: choice } },
        }),
      );
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = join(
        qwenHome,
        'trustedFolders.json',
      );
      writeFileSync(
        process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'],
        JSON.stringify({ [tempWorkspace]: TrustLevel.DO_NOT_TRUST }),
      );
      writeFileSync(
        join(tempWorkspace, '.env'),
        [
          'QWEN_SERVER_TOKEN=from-untrusted-workspace-env',
          'FAST_PATH_REFERENCED_TOKEN=from-untrusted-workspace-env',
        ].join('\n'),
      );

      await bootstrapServeFastPathEnvironment(tempWorkspace);

      if (choice) {
        expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
        expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBeUndefined();
      } else {
        // A boolean false must survive as a real opinion, not "no opinion":
        // with the gate off the workspace is admitted and its .env loads.
        // QWEN_SERVER_TOKEN is hardcoded-excluded from project .env files,
        // so the loadable key is the one to assert on.
        expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBe(
          'from-untrusted-workspace-env',
        );
        delete process.env['FAST_PATH_REFERENCED_TOKEN'];
      }
    },
  );

  it('keeps the canonical folder-trust value ahead of the dead key', async () => {
    delete process.env['QWEN_SERVER_TOKEN'];
    delete process.env['FAST_PATH_REFERENCED_TOKEN'];
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-dead-trust-both-')),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({
        $version: 4,
        security: { folderTrust: { enabled: true, featureEnabled: false } },
      }),
    );
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = join(
      qwenHome,
      'trustedFolders.json',
    );
    writeFileSync(
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'],
      JSON.stringify({ [tempWorkspace]: TrustLevel.DO_NOT_TRUST }),
    );
    writeFileSync(
      join(tempWorkspace, '.env'),
      [
        'QWEN_SERVER_TOKEN=from-untrusted-workspace-env',
        'FAST_PATH_REFERENCED_TOKEN=from-untrusted-workspace-env',
      ].join('\n'),
    );

    await bootstrapServeFastPathEnvironment(tempWorkspace);

    // The canonical key outranks the dead one, mirroring the precedence the
    // load-time repair enforces: the gate stays on and the untrusted
    // workspace's .env stays out.
    expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBeUndefined();
  });

  it('keeps other settings when a pre-V2 folderTrustFeature is malformed', () => {
    const qwenHome = useTempQwenHome();
    const ws = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-flat-trust-bad-')),
    );
    tempWorkspace = ws;
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({
        folderTrustFeature: 'true',
        policy: { permissionStrategy: 'local-only' },
        serve: { maxSessions: 3 },
      }),
    );

    // Throwing would discard the whole boot summary, including policy.*.
    // The daemon trust validator still reports the malformed legacy value.
    const settings = loadServeFastPathSettings(ws);
    expect(settings.security).toBeUndefined();
    expect(settings.policy?.permissionStrategy).toBe('local-only');
    expect(settings.serve?.maxSessions).toBe(3);
  });

  it('honors a pre-V2 top-level folderTrustFeature before any CLI load', async () => {
    delete process.env['QWEN_SERVER_TOKEN'];
    delete process.env['FAST_PATH_REFERENCED_TOKEN'];
    const qwenHome = useTempQwenHome();
    tempWorkspace = realpathSync(
      mkdtempSync(join(os.tmpdir(), 'qws-fast-path-flat-trust-')),
    );
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ folderTrustFeature: true }),
    );
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = join(
      qwenHome,
      'trustedFolders.json',
    );
    writeFileSync(
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'],
      JSON.stringify({ [tempWorkspace]: TrustLevel.DO_NOT_TRUST }),
    );
    writeFileSync(
      join(tempWorkspace, '.env'),
      [
        'QWEN_SERVER_TOKEN=from-untrusted-workspace-env',
        'FAST_PATH_REFERENCED_TOKEN=from-untrusted-workspace-env',
      ].join('\n'),
    );

    await bootstrapServeFastPathEnvironment(tempWorkspace);

    expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(process.env['FAST_PATH_REFERENCED_TOKEN']).toBeUndefined();
  });
});
