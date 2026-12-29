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
  | 'catalogRefresh'
  | 'maxToolCallsPerTurn'
  | 'allowedBaseUrls'
  | 'qwenOAuthBuiltinsDisabled'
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

/**
 * The managed model controls (issue #12805) an operator scope keeps in force
 * even when a trusted project replaces the whole `model` section with a
 * non-object (null/`[]`/scalar). Each key resolves like a normal load: system
 * over user over system defaults. Values are restored RAW so the config
 * layer's shape validation (`assertAllowedBaseUrlsSetting`,
 * `assertQwenOAuthBuiltinsDisabledSetting`) still runs on them — a mistyped
 * operator value must stay a startup error, not be silently dropped here. A
 * key absent from every operator scope is left absent so the merge (and the
 * schema defaults) decide, exactly as when the workspace did not replace the
 * section.
 */
export function selectOperatorModelControls(
  ...scopes: OperatorSettingsScope[]
): {
  allowedBaseUrls?: unknown;
  qwenOAuthBuiltinsDisabled?: unknown;
} {
  const selected: {
    allowedBaseUrls?: unknown;
    qwenOAuthBuiltinsDisabled?: unknown;
  } = {};
  for (const scope of scopes) {
    const model = scope.model;
    if (!model) continue;
    if (model.allowedBaseUrls !== undefined) {
      selected.allowedBaseUrls = model.allowedBaseUrls;
    }
    if (model.qwenOAuthBuiltinsDisabled !== undefined) {
      selected.qwenOAuthBuiltinsDisabled = model.qwenOAuthBuiltinsDisabled;
    }
  }
  return selected;
}

/** Bare mode still honors operator confinement without loading project/env data. */
export function readOperatorSandboxSettings(): SandboxSettingsInput {
  return sandboxSettingsFromScopes(readOperatorSettingsScopes());
}

/** The bare-mode model controls of one operator scope (issue #12805). */
export interface BareModeModelControls {
  allowedBaseUrls?: string[];
  qwenOAuthBuiltinsDisabled?: boolean;
}

/**
 * The operator settings bare mode keeps: sandbox confinement, the
 * usage-statistics choice so `--bare` cannot turn a privacy opt-out back on,
 * the models.dev refresh choice, the per-turn tool-call cap, and the model
 * controls (managed endpoint allowlist, Qwen OAuth builtins disable) so
 * `--bare` cannot escape an operator lockdown (issue #12805). Scopes resolve
 * like a normal load (system over user over system defaults). The model
 * controls are returned PER SCOPE, unmerged: the caller places each scope's
 * controls in that scope's settings slot so the normal merge decides
 * precedence and every scope-aware consumer (the disable warning's
 * attribution, the workspace-only exemption) sees the scope a value came
 * from.
 */
export function readBareModeOperatorSettings(): SandboxSettingsInput & {
  privacy?: { usageStatisticsEnabled: boolean };
  model?: BareModeModelSettings;
  modelByScope: {
    systemDefaults?: BareModeModelControls;
    user?: BareModeModelControls;
    system?: BareModeModelControls;
  };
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
  // Values pass through raw: the config layer applies the same
  // interpretation a normal load would (strict `=== true`, non-array
  // allowedBaseUrls is a startup error), so bare mode cannot diverge.
  const modelControls = (
    scope: OperatorSettingsScope,
  ): BareModeModelControls | undefined => {
    const scopeModel = scope.model;
    if (
      scopeModel?.allowedBaseUrls === undefined &&
      scopeModel?.qwenOAuthBuiltinsDisabled === undefined
    ) {
      return undefined;
    }
    return {
      ...(scopeModel.allowedBaseUrls !== undefined
        ? { allowedBaseUrls: scopeModel.allowedBaseUrls as string[] }
        : {}),
      ...(scopeModel.qwenOAuthBuiltinsDisabled !== undefined
        ? {
            qwenOAuthBuiltinsDisabled:
              scopeModel.qwenOAuthBuiltinsDisabled as boolean,
          }
        : {}),
    };
  };
  const [systemDefaultsScope, userScope, systemScope] = scopes;
  return {
    ...sandboxSettingsFromScopes(scopes),
    ...(usageStatisticsEnabled === undefined
      ? {}
      : { privacy: { usageStatisticsEnabled } }),
    ...(Object.keys(model).length > 0 ? { model } : {}),
    modelByScope: {
      systemDefaults: modelControls(systemDefaultsScope),
      user: modelControls(userScope),
      system: modelControls(systemScope),
    },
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
