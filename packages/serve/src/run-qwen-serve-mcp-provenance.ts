/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { buildWorkspaceRelaunchProvenance } from '@qwen-code/settings/config/environment.js';

/** Settings shape read for reload provenance (LoadedSettings-compatible). */
interface ReloadProvenanceSettings {
  isTrusted?: boolean;
  workspace?: { settings?: { env?: Record<string, string> } };
}

interface StagedReload {
  workspaceOverlayKeys: readonly string[];
  workspaceSettingsEnv: Record<string, string> | undefined;
  trusted: boolean;
}

// Per-target-env record of the workspace-controlled effective values applied
// last time, so a later reload keeps refusing a value that survives in the
// frozen daemon base env after its workspace declaration was removed, while a
// key whose value changed to an operator/user-supplied one loses the mark.
const workspaceControlledValuesByEnv = new WeakMap<
  NodeJS.ProcessEnv,
  ReadonlyMap<string, string>
>();

// Provenance context staged for the next replace(nextEnv) of a reloaded
// snapshot; keyed by the snapshot's frozen effectiveEnv object so concurrent
// reloads of different workspaces cannot race.
const stagedReloads = new WeakMap<Readonly<NodeJS.ProcessEnv>, StagedReload>();

/**
 * Carries a workspace's MCP env provenance on the env handed to the channel
 * factory. The daemon snapshots the child env before it can record provenance
 * into process.env, and the child never relaunches, so the workspace marks must
 * ride the child env. Only this workspace's keys are carried so a second
 * workspace's child does not inherit the first workspace's marks.
 */
export function applyWorkspaceMcpProvenance(
  effectiveEnv: NodeJS.ProcessEnv,
  workspaceOverlayKeys: readonly string[],
  workspaceSettingsEnv: Record<string, string> | undefined,
  trusted: boolean,
): void {
  const workspaceMarks = new Set<string>(workspaceOverlayKeys);
  if (trusted && workspaceSettingsEnv) {
    for (const [key, value] of Object.entries(workspaceSettingsEnv)) {
      // Only a declared value that actually won is workspace-owned; an
      // operator shell export the no-override rule kept stays expandable.
      if (effectiveEnv[key] === value) {
        workspaceMarks.add(key);
      }
    }
  }
  // A workspace-controlled value can survive in the frozen daemon base env
  // after its declaration was removed; carry its mark while the same value is
  // still effective so it stays literal, and keep carrying it on later reloads.
  for (const [key, previousValue] of workspaceControlledValuesByEnv.get(
    effectiveEnv,
  ) ?? []) {
    if (effectiveEnv[key] === previousValue) {
      workspaceMarks.add(key);
    }
  }
  const controlledNow = new Map<string, string>();
  for (const key of workspaceMarks) {
    const value = effectiveEnv[key];
    if (typeof value === 'string') {
      controlledNow.set(key, value);
    }
  }
  workspaceControlledValuesByEnv.set(effectiveEnv, controlledNow);
  Object.assign(effectiveEnv, buildWorkspaceRelaunchProvenance(workspaceMarks));
}

/**
 * Options object for `reloadEnvironment` calls, keeping `failClosedOnEnvFileReadError`
 * and passing the fresh workspace-scope `settings.env` block.
 */
export function reloadOptionsFor(
  settings: ReloadProvenanceSettings | undefined,
): {
  failClosedOnEnvFileReadError: boolean;
  workspaceSettingsEnv?: Record<string, string>;
} {
  return {
    failClosedOnEnvFileReadError: true,
    workspaceSettingsEnv: settings?.workspace?.settings?.env,
  };
}

/**
 * Stages the provenance context for a runtime-env reload. The snapshot's
 * `effectiveEnv` is about to be copied into the live effective env via
 * `replace`; `applyStagedReloadProvenance` re-applies the payload when that
 * copy happens, since `replace` clears the old payload with the other keys.
 */
export function stageReloadProvenance(
  reloaded: {
    effectiveEnv: Readonly<NodeJS.ProcessEnv>;
    workspaceOverlayKeys: readonly string[];
  },
  settings: ReloadProvenanceSettings | undefined,
): void {
  stagedReloads.set(reloaded.effectiveEnv, {
    workspaceOverlayKeys: reloaded.workspaceOverlayKeys,
    workspaceSettingsEnv: settings?.workspace?.settings?.env,
    trusted: settings?.isTrusted === true,
  });
}

/**
 * Applies the staged provenance after `replace` copied a reloaded snapshot into
 * `effectiveEnv`. No staged context means the initial bind, whose caller
 * applies provenance itself.
 */
export function applyStagedReloadProvenance(
  effectiveEnv: NodeJS.ProcessEnv,
  reloadedEnv: Readonly<NodeJS.ProcessEnv>,
): void {
  const staged = stagedReloads.get(reloadedEnv);
  if (!staged) {
    return;
  }
  stagedReloads.delete(reloadedEnv);
  applyWorkspaceMcpProvenance(
    effectiveEnv,
    staged.workspaceOverlayKeys,
    staged.workspaceSettingsEnv,
    staged.trusted,
  );
}
