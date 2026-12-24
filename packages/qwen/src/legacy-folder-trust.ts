/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getPathComparisonVariants } from '@qwen-code/settings/config/path-comparison.js';
import {
  buildTrustPrecedenceRules,
  resolveTrustDecision,
} from '@qwen-code/settings/config/trust-precedence.js';
import type { UserSettingsSource } from '@qwen-code/resource';
import { isRecord, stripJsonc } from './legacy-settings-migration.js';

/**
 * Whether 0.x, and so the daemon, trusts this folder. Folder trust is off
 * unless the user settings turn it on; the kernel's merged settings cannot
 * tell, since its default is on. A file that cannot be read trusts nothing.
 */
export function isLegacyFolderTrusted(
  user: UserSettingsSource,
  folder: string,
): boolean {
  try {
    if (!isFolderTrustEnabled(parse(user.read()))) return true;
    const file =
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] ||
      join(dirname(user.path), 'trustedFolders.json');
    if (!existsSync(file)) return false;
    const rules = Object.entries(parse(readFileSync(file, 'utf8'))).map(
      ([path, trustLevel]) => ({ path, trustLevel: String(trustLevel) }),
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

function parse(text: string | undefined): Record<string, unknown> {
  if (!text?.trim()) return {};
  const value: unknown = JSON.parse(stripJsonc(text));
  if (!isRecord(value)) throw new Error('Not a JSON object');
  return value;
}

function isFolderTrustEnabled(settings: Record<string, unknown>): boolean {
  const { security } = settings;
  const folderTrust = isRecord(security) ? security['folderTrust'] : undefined;
  return isRecord(folderTrust) && folderTrust['enabled'] === true;
}
