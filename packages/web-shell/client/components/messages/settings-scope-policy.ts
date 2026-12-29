/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';

// Fallback sets for daemons older than descriptor `scopePolicy` metadata.
const LEGACY_USER_ONLY_SETTING_KEYS = new Set([
  'general.displayLanguage',
  'ui.brand.name',
  'ui.brand.logoPath',
  'ui.allowedApprovalModes',
  'advisorModel',
  'advisorMaxUses',
  'tools.workflowsEnabled',
  'tools.lspEnabled',
  'goals.modelProposed',
  'serve.maxSessions',
  'serve.sessionPrWatch.actions',
]);

// Mirrors WORKSPACE_TIGHTEN_ONLY_SETTINGS. The two agents keys are showInDialog:
// false today, so the daemon never serves them and these entries cannot match;
// they stay so the fallback keeps mirroring the authoritative list if that changes.
const LEGACY_TIGHTEN_ONLY_SETTING_KEYS = new Set([
  'tools.workflowNameOnly',
  'agents.crossSessionMessaging',
  'agents.crossSessionInbound',
]);

export function isUserOnlySetting(setting: DaemonSettingDescriptor): boolean {
  return (
    setting.scopePolicy === 'user-only' ||
    (setting.scopePolicy === undefined &&
      LEGACY_USER_ONLY_SETTING_KEYS.has(setting.key))
  );
}

export function isTightenOnlySetting(
  setting: DaemonSettingDescriptor,
): boolean {
  return (
    setting.scopePolicy === 'tighten-only' ||
    (setting.scopePolicy === undefined &&
      LEGACY_TIGHTEN_ONLY_SETTING_KEYS.has(setting.key))
  );
}
