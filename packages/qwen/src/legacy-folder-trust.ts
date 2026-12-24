/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getPathComparisonVariants } from '@qwen-code/settings/config/path-comparison.js';
import {
  buildTrustPrecedenceRules,
  resolveTrustDecision,
} from '@qwen-code/settings/config/trust-precedence.js';
import { isRecord, stripJsonc } from './legacy-settings-migration.js';
import { expandTilde } from './legacy-transcript/legacy-paths.js';

const TRUST_LEVELS = ['TRUST_FOLDER', 'TRUST_PARENT', 'DO_NOT_TRUST'];

/**
 * Whether the daemon trusts this folder, from the files the daemon reads: they
 * are in the 0.x home, which `QWEN_CONFIG_DIR` does not move. Folder trust is
 * off unless the user settings turn it on. Like the daemon, this trusts nothing
 * when either file is invalid.
 */
export function isLegacyFolderTrusted(folder: string): boolean {
  try {
    const home = resolve(expandTilde(process.env['QWEN_HOME'] || '~/.qwen'));
    if (!isFolderTrustEnabled(readSettings(join(home, 'settings.json')))) {
      return true;
    }
    const file =
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] ||
      join(home, 'trustedFolders.json');
    if (!lstatSync(file).isFile()) return false;
    const rules = Object.entries(parse(readFileSync(file, 'utf8'))).map(
      ([path, trustLevel]) => {
        if (!TRUST_LEVELS.includes(trustLevel as string)) {
          throw new Error(`Invalid trust level for ${path}`);
        }
        return { path, trustLevel: trustLevel as string };
      },
    );
    return (
      resolveTrustDecision(
        buildTrustPrecedenceRules(rules),
        getPathComparisonVariants(folder),
      ) === true
    );
  } catch {
    return false;
  }
}

function readSettings(file: string): Record<string, unknown> {
  try {
    return parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

function parse(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(stripJsonc(text));
  if (!isRecord(value)) throw new Error('Not a JSON object');
  return value;
}

function isFolderTrustEnabled(settings: Record<string, unknown>): boolean {
  const { security = {}, folderTrust: flat, $version: version } = settings;
  if (!isRecord(security)) throw new Error('Invalid security');
  const { folderTrust = {} } = security;
  if (!isRecord(folderTrust)) throw new Error('Invalid folderTrust');
  const { enabled: nested = false } = folderTrust;
  // The first settings format kept the switch at the top level.
  const isFirstFormat =
    flat !== undefined &&
    !isRecord(flat) &&
    !(typeof version === 'number' && version >= 2);
  const enabled = isFirstFormat ? flat : nested;
  if (typeof enabled !== 'boolean') throw new Error('Invalid enabled');
  return enabled;
}
