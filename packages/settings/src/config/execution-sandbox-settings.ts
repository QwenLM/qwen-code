/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import path from 'node:path';
import stripJsonComments from 'strip-json-comments';
import { FatalConfigError } from '@qwen-code/qwen-code-core/utils/errors.js';
import type { Settings } from './settingsSchema.js';
import {
  getGlobalQwenDirLite,
  getSystemDefaultsPath,
  getSystemSettingsPath,
  ignoredSystemPathOverrides,
} from './storage-paths-lite.js';

export interface ExecutionSandboxSettings {
  backend?: 'auto' | 'bwrap' | 'landlock';
  filesystem: 'read-only' | 'workspace-write';
  network: 'open' | 'closed';
}

export class InvalidExecutionSandboxConfigError extends FatalConfigError {}

/**
 * Private, non-secret marker passed only from `qwen serve` to its ACP child. It
 * carries a digest of the policy the daemon pinned at boot, never a policy to
 * apply: settings values stay literals, so the child reads its own and refuses
 * the handshake when it no longer digests to the same value.
 */
export const SERVE_EXECUTION_SANDBOX_BINDING_ENV =
  'QWEN_CODE_PRIVATE_SERVE_EXECUTION_SANDBOX';

export function executionSandboxPolicyBinding(
  policy: ExecutionSandboxSettings,
): string {
  return JSON.stringify([
    policy.backend ?? 'auto',
    policy.filesystem,
    policy.network,
  ]);
}

export function stripUtf8Bom(content: string): string {
  return content.startsWith('\uFEFF') ? content.slice(1) : content;
}

export const BWRAP_MIGRATION_MESSAGE =
  'Whole-CLI bwrap has been removed. Replace tools.sandbox: "bwrap" / QWEN_SANDBOX=bwrap with tools.executionSandbox: {"backend":"auto","filesystem":"workspace-write","network":"closed"} in User or System settings; remove inherited SANDBOX=bwrap and restart outside the old sandbox.';

export function parseExecutionSandboxSettings(
  value: unknown,
): ExecutionSandboxSettings | undefined {
  if (value === undefined) return undefined;
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some(
      (key) => !['backend', 'filesystem', 'network'].includes(key),
    ) ||
    !('filesystem' in value) ||
    !['read-only', 'workspace-write'].includes(String(value.filesystem)) ||
    !('network' in value) ||
    !['open', 'closed'].includes(String(value.network)) ||
    ('backend' in value &&
      value.backend !== 'auto' &&
      value.backend !== 'bwrap' &&
      value.backend !== 'landlock') ||
    typeof value.filesystem !== 'string' ||
    typeof value.network !== 'string'
  ) {
    throw new InvalidExecutionSandboxConfigError(
      'tools.executionSandbox requires literal filesystem (read-only | workspace-write), network (open | closed), and optional backend (auto | bwrap | landlock). Unknown fields and environment interpolation are not supported.',
    );
  }
  return { ...(value as ExecutionSandboxSettings) };
}

type SandboxSettingsInput = {
  tools?: { executionSandbox?: unknown; sandbox?: unknown };
};

type BareModeModelSettings = Pick<
  NonNullable<Settings['model']>,
  'catalogRefresh' | 'maxToolCallsPerTurn'
>;

type OperatorSettingsScope = SandboxSettingsInput & {
  /** Settings format version, used to date the legacy usage-statistics key. */
  $version?: unknown;
  privacy?: { usageStatisticsEnabled?: unknown };
  model?: BareModeModelSettings;
  /** Pre-v2 location, migrated to `privacy.*` by a normal settings load. */
  usageStatisticsEnabled?: unknown;
};

/**
 * First version whose files a normal load no longer migrates from v1, so a
 * top-level `usageStatisticsEnabled` at or above it is a stray key that a
 * normal load only warns about. Mirrors the `$version >= 2` short-circuit in
 * `migration/versions/v1-to-v2.ts`; kept as a literal because `settings.ts`
 * already value-imports this module.
 */
const FIRST_NON_V1_SETTINGS_VERSION = 2;

function legacyUsageStatisticsEnabled(scope: OperatorSettingsScope): unknown {
  const version = scope.$version;
  return typeof version === 'number' && version >= FIRST_NON_V1_SETTINGS_VERSION
    ? undefined
    : scope.usageStatisticsEnabled;
}

export function selectOperatorExecutionSandbox(
  ...scopes: SandboxSettingsInput[]
): ExecutionSandboxSettings | undefined {
  let selected: ExecutionSandboxSettings | undefined;
  for (const scope of scopes) {
    const policy = parseExecutionSandboxSettings(scope.tools?.executionSandbox);
    if (policy !== undefined) selected = policy;
  }
  return selected;
}

/** Operator scopes resolve like a normal load: system over user over defaults. */
export function selectOperatorCatalogRefresh(
  ...scopes: OperatorSettingsScope[]
): boolean | undefined {
  let selected: boolean | undefined;
  for (const scope of scopes) {
    if (typeof scope.model?.catalogRefresh === 'boolean') {
      selected = scope.model.catalogRefresh;
    }
  }
  return selected;
}

/** Bare mode still honors operator confinement without loading project/env data. */
export function readOperatorSandboxSettings(): SandboxSettingsInput {
  return sandboxSettingsFromScopes(readOperatorSettingsScopes());
}

/**
 * The operator settings bare mode keeps: sandbox confinement, the
 * usage-statistics choice so `--bare` cannot turn a privacy opt-out back on,
 * the models.dev refresh choice, and the per-turn tool-call cap.
 * Scopes resolve like a normal load (system over user over system defaults).
 */
export function readBareModeOperatorSettings(): SandboxSettingsInput & {
  privacy?: { usageStatisticsEnabled: boolean };
  model?: BareModeModelSettings;
} {
  const scopes = readOperatorSettingsScopes();
  const usageStatisticsEnabled = scopes.reduce<boolean | undefined>(
    (current, scope) => {
      const value =
        scope.privacy?.usageStatisticsEnabled ??
        legacyUsageStatisticsEnabled(scope);
      if (value === undefined || value === null) return current;
      if (typeof value === 'boolean') return value;
      // A normal load coerces with `?? true` (`config.ts`), which keeps any
      // falsy value as an opt-out; truthy junk is ignored rather than read as
      // an opt-in, so `--bare` decides the same way.
      return value ? current : false;
    },
    undefined,
  );
  const model: BareModeModelSettings = {};
  const catalogRefresh = selectOperatorCatalogRefresh(...scopes);
  if (catalogRefresh !== undefined) model.catalogRefresh = catalogRefresh;
  for (const scope of scopes) {
    const cap = scope.model?.maxToolCallsPerTurn;
    if (cap !== undefined) model.maxToolCallsPerTurn = cap;
  }
  return {
    ...sandboxSettingsFromScopes(scopes),
    ...(usageStatisticsEnabled === undefined
      ? {}
      : { privacy: { usageStatisticsEnabled } }),
    ...(Object.keys(model).length > 0 ? { model } : {}),
  };
}

/**
 * The files `readOperatorSandboxSettings()` reads, in resolution order.
 * Callers that cache a captured operator layer must validate these exact
 * paths: they resolve the user scope through the lite storage helper, which
 * is not the same resolver `getUserSettingsPath()` uses.
 */
export function getOperatorSettingsPaths(): string[] {
  return [
    getSystemDefaultsPath(),
    path.join(getGlobalQwenDirLite(), 'settings.json'),
    getSystemSettingsPath(),
  ];
}

function readOperatorSettingsScopes(): OperatorSettingsScope[] {
  const [systemDefaultsPath, userSettingsPath, systemSettingsPath] =
    getOperatorSettingsPaths();
  // A configured-but-rejected system layer is not an absent one: the ENOENT
  // branch below reads "the platform default does not exist" as "no operator
  // policy" and would run the tools without confinement, while the operator
  // policy the variable names was dropped by the trust gate. Fail loud for a
  // rejected layer that has no file left to read; a genuinely unconfigured
  // variable points at nothing and stays silent, and a present platform file
  // is read as that layer either way. Each variable is judged on the layer
  // it moves: a rejected defaults override must not be excused by a present
  // settings file, and a typo'd settings variable must not fail an install
  // where nothing was lost.
  const rejected = ignoredSystemPathOverrides().filter(
    (entry) => entry.reason === 'not-administrator-controlled',
  );
  for (const entry of rejected) {
    const layerPath =
      entry.name === 'QWEN_CODE_SYSTEM_SETTINGS_PATH'
        ? systemSettingsPath
        : systemDefaultsPath;
    if (fs.existsSync(entry.configured) && !fs.existsSync(layerPath)) {
      throw new InvalidExecutionSandboxConfigError(
        `${entry.name} is set to ${JSON.stringify(
          entry.configured,
        )}, which is not administrator-controlled, so it was ignored; the ${
          entry.name === 'QWEN_CODE_SYSTEM_SETTINGS_PATH'
            ? 'system settings'
            : 'system defaults'
        } layer is absent, so no operator sandbox policy is in effect. Point the variable at an administrator-controlled file or unset it, and restart.`,
      );
    }
  }
  return [systemDefaultsPath, userSettingsPath, systemSettingsPath].map(
    (file) => {
      let source: string;
      try {
        source = fs.readFileSync(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
        throw new InvalidExecutionSandboxConfigError(
          `Cannot read operator sandbox policy from ${file}: ${String(error)}. Restore read access to this settings file and restart; it has not been reset.`,
        );
      }
      try {
        const parsed: unknown = JSON.parse(
          stripJsonComments(stripUtf8Bom(source)),
        );
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Expected a settings object.');
        }
        return parsed as OperatorSettingsScope;
      } catch (error) {
        let backupPath: string | undefined;
        if (file === userSettingsPath) {
          try {
            backupPath = `${file}.corrupted`;
            fs.copyFileSync(file, backupPath);
          } catch {
            backupPath = undefined;
          }
        }
        throw new InvalidExecutionSandboxConfigError(
          `Cannot read operator sandbox policy from ${file}: ${String(error)}${backupPath ? `. A copy was saved to ${backupPath}` : ''}. Repair the JSON object in ${file} and restart; the original file has not been reset.`,
        );
      }
    },
  );
}

function sandboxSettingsFromScopes(
  scopes: SandboxSettingsInput[],
): SandboxSettingsInput {
  const executionSandbox = selectOperatorExecutionSandbox(...scopes);
  const sandbox = scopes.reduce<unknown>(
    (current, scope) => scope.tools?.sandbox ?? current,
    undefined,
  );
  return { tools: { executionSandbox, sandbox } };
}

export function validateExecutionSandboxSelection(
  settings: SandboxSettingsInput,
  args: { sandbox?: boolean | string } = {},
): ExecutionSandboxSettings | undefined {
  const policy = parseExecutionSandboxSettings(
    settings.tools?.executionSandbox,
  );
  const envSelection = process.env['QWEN_SANDBOX']?.trim().toLowerCase();
  const legacy = envSelection || (args.sandbox ?? settings.tools?.sandbox);
  if (
    legacy === 'bwrap' ||
    process.env['SANDBOX']?.trim().toLowerCase() === 'bwrap'
  ) {
    throw new InvalidExecutionSandboxConfigError(BWRAP_MIGRATION_MESSAGE);
  }
  if (
    policy &&
    ((legacy && ![false, '0', 'false'].includes(legacy as string | boolean)) ||
      process.env['SANDBOX']?.trim() ||
      process.env['QWEN_SANDBOX_NET']?.trim() ||
      process.env['QWEN_SANDBOX_PROXY_COMMAND']?.trim())
  ) {
    throw new InvalidExecutionSandboxConfigError(
      'tools.executionSandbox cannot be combined with a whole-CLI sandbox, SANDBOX marker, QWEN_SANDBOX_NET or QWEN_SANDBOX_PROXY_COMMAND. Remove the legacy configuration and restart.',
    );
  }
  return policy;
}

export function assertExecutionSandboxSupported(
  settings: SandboxSettingsInput,
  surface: string,
): void {
  if (validateExecutionSandboxSelection(settings)) {
    throw new InvalidExecutionSandboxConfigError(
      `tools.executionSandbox does not yet support ${surface}. Use the ordinary CLI or terminal UI.`,
    );
  }
}
