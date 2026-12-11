/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { SettingScope } from '../../../config/settings.js';
import type { LoadedSettings } from '../../../config/settings.js';
import {
  scopesStillDisabling,
  toggleHookDisabled,
} from '../../../config/hook-management.js';
import { reloadHooksFromSettings } from '../../../config/hook-reload.js';
import { t } from '../../../i18n/index.js';

export interface DialogHookToggleTarget {
  key: string;
  name?: string;
  /** Session hooks live in memory only, so there is nothing to persist. */
  session?: boolean;
}

/**
 * Flips one hook's persisted switch, reloads the hook system, and returns the
 * line the dialog should show. Shared by the ink and OpenTUI dialogs so both
 * write the same scope and report the same outcome.
 */
export async function toggleHookFromDialog(
  config: Config | undefined,
  settings: LoadedSettings,
  target: DialogHookToggleTarget,
): Promise<string> {
  if (target.session) {
    return t(
      'Session hooks cannot be toggled: they are registered for this session only.',
    );
  }
  try {
    const disabled = toggleHookDisabled(settings, {
      key: target.key,
      ...(target.name !== undefined ? { name: target.name } : {}),
    });
    if (config) {
      const reloadError = await reloadHooksFromSettings(config, settings);
      if (reloadError) throw reloadError;
    }
    if (!disabled) return t('Hook enabled in user settings.');
    const remaining = scopesStillDisabling(settings, target);
    if (remaining.some((scope) => scope !== SettingScope.User)) {
      return t('Still disabled by hooks.disabled in: {{scopes}}.', {
        scopes: remaining
          .map((scope) =>
            scope === SettingScope.Workspace
              ? 'workspace'
              : scope === SettingScope.User
                ? 'user'
                : 'system',
          )
          .join(', '),
      });
    }
    return t('Hook disabled in user settings.');
  } catch (error) {
    return t('Failed to toggle hook: {{error}}', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
