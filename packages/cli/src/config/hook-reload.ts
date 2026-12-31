/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { SettingScope } from './settings.js';
import type { LoadedSettings } from './settings.js';
import { resolveHookSettingsForConfig } from './hook-settings.js';
import {
  applyProjectHooksApproval,
  getProjectHooksApprovalState,
  getProjectHooksForApproval,
} from './hook-approvals.js';
import { appEvents, AppEvent } from '../utils/events.js';
import {
  isUnattendedSession,
  shouldAutoStartProjectPrograms,
} from '../utils/interactive-mode.js';
import { t } from '../i18n/index.js';

// Resolved at throw time, not at import: the catalog is initialized after this
// module loads, and these messages reach the user inside a translated wrapper.
const noActiveHookSystem = () =>
  t(
    'There is no active hook system to reload. Changes to hook settings take effect after restarting this session.',
  );

const allHooksDrift = () =>
  t(
    'The all-hooks switch is saved, but its value is read when a session is initialized; restart this session to apply it.',
  );

/**
 * Re-reads the settings files and reloads the hook registry, so hooks added,
 * changed or removed since startup run without a restart. The hook fields are
 * resolved exactly as at startup (bare and safe mode load none; project hooks
 * only in a trusted folder). Session hooks registered by skills, the SDK or
 * `/goal` live outside the registry and are unaffected.
 *
 * Shared by the `/hooks` command and both hook dialogs, so a toggle made in a
 * dialog reloads exactly like one made from the command line. Read-only opening
 * works without an active HookSystem; mutation callers apply hot
 * `disableAllHooks` transitions when the Config permits them. A lazy init
 * withholds the project block until the hash-bound approval decision is
 * restored after it succeeds, so a refused or failed init never mutates
 * approval state, never exposes an unapproved or rejected repository hook, and
 * leaves the configured listing intact. Bare, safe, locked and all-disabled
 * sessions never emit approval prompts.
 */
export async function reloadHooksFromSettings(
  config: Config,
  settings: LoadedSettings,
  requireActiveHookSystem = false,
): Promise<Error | undefined> {
  const bareOrSafe = Boolean(config.getBareMode?.() || config.isSafeMode?.());
  const hasHotToggle = typeof config.setDisableAllHooks === 'function';
  let hookSystem = config.getHookSystem();
  const hadHookSystem = hookSystem !== undefined;

  if (!hadHookSystem) {
    if (bareOrSafe || !requireActiveHookSystem) {
      return requireActiveHookSystem
        ? new Error(noActiveHookSystem())
        : undefined;
    }
    if (!hasHotToggle) {
      return new Error(noActiveHookSystem());
    }
  }

  const wasApprovalGated = config.isProjectHooksApprovalGated();
  const hadDisableAllHooks = config.getDisableAllHooks?.() === true;

  // Keep the startup settings paths after --worktree changes cwd, and never
  // run startup corruption recovery while refreshing an active session.
  if (
    !settings.reloadScopesFromDiskAtomically([
      SettingScope.User,
      SettingScope.Workspace,
    ])
  ) {
    throw new Error(
      t('Settings could not be read; the previous hooks are still active.'),
    );
  }
  // The system files are reloaded on their own: a user usually cannot repair
  // an administrator's file, so a broken one must not block the user's own
  // edits. On failure their previous snapshot stays in effect.
  const systemScopes = [SettingScope.System, SettingScope.SystemDefaults];
  const systemReloaded = settings.reloadScopesFromDiskAtomically(systemScopes);
  // Read the all-hooks switch only after every scope — including the
  // administrator's system overrides — has been re-read, so an operator's
  // disableAllHooks change is applied and visible to the drift check instead
  // of being masked by the pre-reload merged value.
  const nextAllDisabled = settings.merged.disableAllHooks === true;

  // Without an active HookSystem, keeping or re-saving disableAllHooks: true
  // cannot reload hook definitions and must not touch project approval state.
  if (!hadHookSystem && nextAllDisabled) {
    if (!hadDisableAllHooks && hasHotToggle) {
      await config.setDisableAllHooks(true);
      if (config.getDisableAllHooks?.() === true) {
        return undefined;
      }
      return new Error(allHooksDrift());
    }
    return new Error(noActiveHookSystem());
  }

  const resolvedHooks = resolveHookSettingsForConfig(
    settings.merged.hooks,
    {
      systemHooks: settings.getSystemHooks(),
      userHooks: settings.getUserHooks(),
      projectHooks: settings.getProjectHooks(),
    },
    bareOrSafe,
    // Keep the confirmation hook while an MCP allow-list hides the server.
    config.getTopTierMcpServers()?.['external-context'],
  );

  let approvalState: ReturnType<typeof applyProjectHooksApproval>;
  const approval = !bareOrSafe
    ? getProjectHooksForApproval(settings)
    : undefined;
  const approvalStoreState = !bareOrSafe
    ? getProjectHooksApprovalState(
        approval,
        shouldAutoStartProjectPrograms(isUnattendedSession(config)),
        config.getTargetDir?.(),
      )
    : undefined;
  // A lazy `setDisableAllHooks(false)` builds the HookSystem from the current
  // blocks and gate. Withhold the project block and defer the hash-bound
  // decision until init succeeds, so a refused (locked/sandbox) or failed init
  // never mutates approval state and never registers an unapproved or rejected
  // repository hook. An existing HookSystem reloads in place, so it restores
  // the decision before the toggle exactly as before.
  const deferApproval = !hadHookSystem && !bareOrSafe;
  // Snapshot the project block the gate currently covers, so a failed lazy
  // init restores it instead of smuggling a newly changed disk block in under
  // a stale (startup) approval decision. Never read getTrustWithheldProjectHooks
  // here: it can return the display-only untrusted workspace block, which must
  // never be promoted into the execution field. That block stays available to
  // the listing through projectHooksDisplayOnly, which setHooksFromSettings
  // does not touch, so leaving projectHooks undefined keeps the listing intact.
  const previousProjectHooks = deferApproval
    ? (config.getProjectHooks() ?? config.getWithheldProjectHooks?.())
    : undefined;
  // Whether startup actually served an executable project block, and the
  // subject it was approved under. Only a startup block that the provisional
  // withhold stripped of its own approval authority may be restored below —
  // never a newly read disk decision applied to an old, unreviewed block.
  const hadExecutableProjectHooks =
    deferApproval && config.getProjectHooks() !== undefined;
  const previousApprovalSubject = deferApproval
    ? config.getProjectHooksApprovalSubject?.()
    : undefined;
  config.setHooksFromSettings(
    deferApproval
      ? { ...resolvedHooks, projectHooks: undefined }
      : resolvedHooks,
  );
  if (!bareOrSafe && !deferApproval) {
    config.setProjectHooksApproval?.(approval, approvalStoreState);
    if (wasApprovalGated) {
      approvalState = applyProjectHooksApproval(config, approval);
    }
  }

  try {
    if (!bareOrSafe && hasHotToggle) {
      await config.setDisableAllHooks(nextAllDisabled);
      hookSystem = config.getHookSystem();
    }
  } finally {
    if (deferApproval && !config.getHookSystem()) {
      // Lazy init did not happen: restore the resolved system/user blocks so
      // the listing keeps every configured hook, and the project block the
      // gate already covers. No unreviewed block slips under a stale gate.
      config.setHooksFromSettings({
        ...resolvedHooks,
        projectHooks: previousProjectHooks,
      });
      // Withholding the project block above can trip the command-line YOLO
      // fail-closed guard in setHooksFromSettings and clear the startup
      // block's own approved decision. Restore that exact decision (its
      // startup subject, not a newly read disk block) only when startup served
      // an executable block that the restore just lost authority over. A
      // startup block that was pending/rejected, or an ungated session, is
      // never approved or mutated here.
      if (hadExecutableProjectHooks && !config.getProjectHooks()) {
        config.setProjectHooksApproval?.(previousApprovalSubject, 'approved');
      }
    }
  }

  if (hookSystem) {
    if (deferApproval) {
      // Init succeeded with the project block withheld; restore the block and
      // then the hash-bound decision (this order keeps the command-line YOLO
      // fail-closed guard in setHooksFromSettings from clearing a restored
      // approval), then re-evaluate the gate before reloading.
      config.setHooksFromSettings(resolvedHooks);
      config.setProjectHooksApproval?.(approval, approvalStoreState);
      if (config.isProjectHooksApprovalGated()) {
        approvalState = applyProjectHooksApproval(config, approval);
      }
    }
    await hookSystem.reload();
    if (!bareOrSafe && !nextAllDisabled && approvalState === 'pending') {
      appEvents.emit(AppEvent.ProjectHooksPendingApprovalChanged);
    }
  } else if (requireActiveHookSystem) {
    const drift = (config.getDisableAllHooks?.() === true) !== nextAllDisabled;
    return new Error(drift ? allHooksDrift() : noActiveHookSystem());
  }

  const errors: string[] = [];
  if (!systemReloaded) {
    const paths = systemScopes
      .map((scope) => settings.forScope(scope).path)
      .join(', ');
    errors.push(
      t(
        'System settings could not be read ({{paths}}); hooks from them are unchanged, and other hook edits were applied.',
        { paths },
      ),
    );
  }
  if (
    !bareOrSafe &&
    (config.getDisableAllHooks?.() === true) !== nextAllDisabled
  ) {
    errors.push(allHooksDrift());
  }
  return errors.length > 0 ? new Error(errors.join(' ')) : undefined;
}
