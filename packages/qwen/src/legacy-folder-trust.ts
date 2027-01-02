/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getPathComparisonVariants } from '@qwen-code/settings/config/path-comparison.js';
import {
  getGlobalQwenDirLite,
  getSystemDefaultsPath,
  getSystemSettingsPath,
} from '@qwen-code/settings/config/storage-paths-lite.js';
import {
  buildTrustPrecedenceRules,
  resolveTrustDecision,
} from '@qwen-code/settings/config/trust-precedence.js';
import stripJsonComments from 'strip-json-comments';
import { isRecord } from './legacy-settings-keys.js';
import { stripJsonc } from './legacy-settings-migration.js';

const TRUST_LEVELS = ['TRUST_FOLDER', 'TRUST_PARENT', 'DO_NOT_TRUST'];

/**
 * Whether the daemon trusts this folder, from the files the daemon reads: they
 * are in the 0.x home, which `QWEN_CONFIG_DIR` does not move, and in the 0.x
 * system directory. Folder trust is off unless a settings file turns it on.
 * Like the daemon, this trusts nothing when any of the files is invalid.
 */
/**
 * Resolves the daemon's trust decision for `folder`: `true` when folder trust
 * is off or the folder matches a trust rule, `false` on an explicit untrusted
 * rule or any invalid trust/settings file, and `undefined` when folder trust
 * is on and no rule matches.
 */
export function resolveLegacyFolderTrust(
  folder: string,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): boolean | undefined {
  try {
    const home = getGlobalQwenDirLite(env);
    // All are read before one decides, since an invalid one overrides the rest.
    const [system, user, defaults] = [
      getSystemSettingsPath(env),
      join(home, 'settings.json'),
      getSystemDefaultsPath(env),
    ].map(readFolderTrustSwitch);
    if (!(system ?? user ?? defaults)) return true;
    const file =
      env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] ||
      join(home, 'trustedFolders.json');
    if (!lstatSync(file).isFile()) return false;
    const rules = Object.entries(
      parseObject(stripJsonc(readFileSync(file, 'utf8'))),
    ).map(([path, trustLevel]) => {
      if (!TRUST_LEVELS.includes(trustLevel as string)) {
        throw new Error(`Invalid trust level for ${path}`);
      }
      return { path, trustLevel: trustLevel as string };
    });
    return resolveTrustDecision(
      buildTrustPrecedenceRules(rules),
      getPathComparisonVariants(folder),
    );
  } catch {
    return false;
  }
}

export function isLegacyFolderTrusted(
  folder: string,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): boolean {
  return resolveLegacyFolderTrust(folder, env) === true;
}

function readFolderTrustSwitch(file: string): boolean | undefined {
  // Not existsSync: a dangling link is an error, not a missing file.
  if (!lstatSync(file, { throwIfNoEntry: false })) return undefined;
  // Unlike in trustedFolders.json, the daemon accepts neither a byte order mark
  // nor a trailing comma here.
  const settings = parseObject(stripJsonComments(readFileSync(file, 'utf8')));
  const { security = {}, folderTrust: flat, $version: version } = settings;
  if (!isRecord(security)) throw new Error('Invalid security');
  const { folderTrust = {} } = security;
  if (!isRecord(folderTrust)) throw new Error('Invalid folderTrust');
  // Migration replaces the legacy switch with the entire nested object,
  // even when that object has no enabled key.
  const isFirstFormat = !(typeof version === 'number' && version >= 2);
  let enabled = folderTrust['enabled'];
  const useLegacy = isFirstFormat && security['folderTrust'] === undefined;
  if (useLegacy && flat !== undefined && !isRecord(flat)) {
    enabled = flat;
  } else if (
    useLegacy &&
    flat === undefined &&
    typeof settings['folderTrustFeature'] === 'boolean'
  ) {
    enabled = settings['folderTrustFeature'];
  }
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    throw new Error('Invalid enabled');
  }
  return enabled;
}

function parseObject(json: string): Record<string, unknown> {
  const value: unknown = JSON.parse(json);
  if (!isRecord(value)) throw new Error('Not a JSON object');
  return value;
}
