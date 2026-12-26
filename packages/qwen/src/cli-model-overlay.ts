/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isRecord, providerHasModel } from './legacy-settings-keys.js';
import { extractConfiguredModelName } from './legacy-providers.js';
import { stripJsonc } from './legacy-settings-migration.js';

/**
 * Whether this process runs headless, decided like the kernel's
 * `isHeadlessMode`: argv asks for it, CI is set outside integration tests, or
 * stdin / stdout is not a terminal.
 */
export function isHeadlessRun(
  explicit: boolean,
  env: Readonly<Record<string, string | undefined>> = process.env,
  stdio: { stdinIsTTY?: boolean; stdoutIsTTY?: boolean } = {
    stdinIsTTY: process.stdin?.isTTY,
    stdoutIsTTY: process.stdout?.isTTY,
  },
): boolean {
  if (explicit) return true;
  if (
    env['QWEN_CLI_INTEGRATION_TEST'] !== 'true' &&
    (env['CI'] === 'true' || env['GITHUB_ACTIONS'] === 'true')
  ) {
    return true;
  }
  return !stdio.stdinIsTTY || !stdio.stdoutIsTTY;
}

// model.name's provider prefix, the only provider, or the one provider that
// declares model.name; otherwise there is no current provider to extend.
function resolveCurrentProvider(
  settings: Record<string | symbol, unknown>,
  providers: Record<string | symbol, unknown>,
): string | undefined {
  const ids = Object.keys(providers).filter((id) => isRecord(providers[id]));
  const modelName = extractConfiguredModelName(settings);
  if (modelName) {
    const slash = modelName.indexOf('/');
    if (slash > 0) {
      const prefix = modelName.slice(0, slash);
      return ids.includes(prefix) ? prefix : undefined;
    }
  }
  if (ids.length === 1) return ids[0];
  if (!modelName) return undefined;
  const declaring = ids.filter((id) =>
    providerHasModel(
      providers[id] as Record<string | symbol, unknown>,
      modelName,
    ),
  );
  return declaring.length === 1 ? declaring[0] : undefined;
}

/**
 * 0.28 sent a `-m` id the provider never declared as is. Declares it on the
 * current provider in memory so the kernel resolves it by name instead of
 * falling back. Ids with a provider prefix are left to the kernel. Returns the
 * text unchanged when there is nothing to add.
 */
export function addCliModelToSettingsText(
  text: string | undefined,
  cliModel: string,
): string | undefined {
  const model = cliModel.trim();
  if (text === undefined || !model || model.includes('/')) return text;
  let settings: unknown;
  try {
    settings = JSON.parse(stripJsonc(text));
  } catch {
    return text;
  }
  if (!isRecord(settings) || !isRecord(settings['providers'])) return text;
  const providers = settings['providers'];
  const id = resolveCurrentProvider(settings, providers);
  if (id === undefined) return text;
  const provider = providers[id] as Record<string | symbol, unknown>;
  if (providerHasModel(provider, model)) return text;
  const models = Array.isArray(provider['models']) ? provider['models'] : [];
  provider['models'] = [...models, { model }];
  return JSON.stringify(settings);
}
