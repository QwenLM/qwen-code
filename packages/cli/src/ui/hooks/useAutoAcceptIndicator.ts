/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core';
import {
  ApprovalMode,
  APPROVAL_MODES,
} from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { useEffect, useRef, useState } from 'react';
import { useKeypress } from './useKeypress.js';
import type { HistoryItemWithoutId } from '../types.js';
import { MessageType } from '../types.js';
import { type LoadedSettings, SettingScope } from '../../config/settings.js';
import { t } from '../../i18n/index.js';

const AUTO_MODE_FIRST_TIME_MESSAGE_KEY = 'auto_mode.entry_notice';
const AUTO_MODE_FIRST_TIME_MESSAGE_FALLBACK =
  'Auto mode enabled.\n' +
  '   An LLM classifier evaluates each tool call — safe actions auto-approve,\n' +
  '   risky ones are blocked. Exit: Shift+Tab or /approval-mode default.';

const getAutoModeFirstTimeMessage = () => {
  const message = t(AUTO_MODE_FIRST_TIME_MESSAGE_KEY);
  return message === AUTO_MODE_FIRST_TIME_MESSAGE_KEY
    ? AUTO_MODE_FIRST_TIME_MESSAGE_FALLBACK
    : message;
};

export interface UseAutoAcceptIndicatorArgs {
  config: Config;
  /** Settings handle — used to read/write `ui.autoModeAcknowledged`. */
  settings?: LoadedSettings;
  addItem?: (item: HistoryItemWithoutId, timestamp: number) => void;
  onApprovalModeChange?: (mode: ApprovalMode) => void;
  shouldBlockTab?: () => boolean;
  /** When true, the keyboard handler is disabled (e.g. agent tab is active). */
  disabled?: boolean;
}

export function cycleApprovalModeOnce(opts: {
  config: Config;
  settings?: LoadedSettings;
  addItem?: (item: HistoryItemWithoutId, timestamp: number) => void;
  onApprovalModeChange?: (mode: ApprovalMode) => void;
}): ApprovalMode | null {
  const { config, settings, addItem, onApprovalModeChange } = opts;
  const currentMode = config.getApprovalMode();
  const currentIndex = APPROVAL_MODES.indexOf(currentMode);
  const nextIndex =
    currentIndex === -1 ? 0 : (currentIndex + 1) % APPROVAL_MODES.length;
  const nextApprovalMode = APPROVAL_MODES[nextIndex];

  try {
    config.setApprovalMode(nextApprovalMode);

    if (
      nextApprovalMode === ApprovalMode.AUTO &&
      currentMode !== ApprovalMode.AUTO
    ) {
      emitAutoModeEntryNotices({ config, settings, addItem });
    }

    onApprovalModeChange?.(nextApprovalMode);
    return nextApprovalMode;
  } catch (e) {
    addItem?.(
      {
        type: MessageType.INFO,
        text: (e as Error).message,
      },
      Date.now(),
    );
    return null;
  }
}

export function useAutoAcceptIndicator({
  config,
  settings,
  addItem,
  onApprovalModeChange,
  shouldBlockTab,
  disabled,
}: UseAutoAcceptIndicatorArgs): ApprovalMode {
  const currentConfigValue = config.getApprovalMode();
  const [showAutoAcceptIndicator, setShowAutoAcceptIndicator] =
    useState(currentConfigValue);
  const lastNotifiedMode = useRef<ApprovalMode | undefined>(undefined);

  useEffect(() => {
    setShowAutoAcceptIndicator(currentConfigValue);
  }, [currentConfigValue]);

  useEffect(() => {
    if (lastNotifiedMode.current === currentConfigValue) return;
    lastNotifiedMode.current = currentConfigValue;
    if (currentConfigValue !== ApprovalMode.AUTO) {
      emitStrippedRulesNotice(config, addItem);
    }
  }, [currentConfigValue, config, addItem]);

  // Mount-time AUTO entry notice: when the session starts already in AUTO
  // (`--approval-mode auto` flag or `tools.approvalMode: "auto"` in
  // settings.json), the keypress / slash-command handlers below never fire,
  // so the first-time information message + stripped-rules notice are
  // missing on startup. Run them once on mount. The `acknowledged` flag in
  // emitAutoModeEntryNotices keeps repeated sessions silent.
  //
  // Read the initial mode from the already-captured `currentConfigValue`
  // closure rather than calling `config.getApprovalMode()` again so we
  // don't inflate the spy-count tests further down the file.
  useEffect(() => {
    if (currentConfigValue === ApprovalMode.AUTO) {
      emitAutoModeEntryNotices({ config, settings, addItem });
    }
    // Intentionally mount-only — subsequent mode changes are handled by
    // the Shift+Tab handler below and by the `/approval-mode` slash
    // command, which both call emitAutoModeEntryNotices on AUTO entry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useKeypress(
    (key) => {
      // Handle Shift+Tab to cycle through all modes
      // On Windows, Shift+Tab is indistinguishable from Tab (\t) in some terminals,
      // so we allow Tab to switch modes as well to support the shortcut.
      const isShiftTab = key.shift && key.name === 'tab' && !key.ctrl;
      const isWindowsTab =
        process.platform === 'win32' &&
        key.name === 'tab' &&
        !key.ctrl &&
        !key.meta;

      if (isShiftTab || isWindowsTab) {
        // On Windows, check if we should block Tab key when autocomplete is active
        if (isWindowsTab && shouldBlockTab?.()) {
          // Don't cycle approval mode when autocomplete is showing
          return;
        }

        const nextApprovalMode = cycleApprovalModeOnce({
          config,
          settings,
          addItem,
          onApprovalModeChange,
        });
        if (nextApprovalMode !== null) {
          setShowAutoAcceptIndicator(nextApprovalMode);
        }
      }
    },
    { isActive: !disabled },
  );

  return showAutoAcceptIndicator;
}

/**
 * Emit the first-time AUTO mode information message and (if any rules were
 * stripped) a notice listing them. Idempotent across calls thanks to the
 * `ui.autoModeAcknowledged` flag persisted to user settings.
 *
 * Exported so the `/approval-mode` slash command can fire the same notices
 * when the user switches into AUTO via the command (rather than Shift+Tab).
 */
export function emitAutoModeEntryNotices(opts: {
  config: Config;
  settings?: LoadedSettings;
  addItem?: (item: HistoryItemWithoutId, timestamp: number) => void;
}): void {
  const { config, settings, addItem } = opts;
  if (!addItem) return;
  const now = Date.now();

  // First-time information message.
  const acknowledged = settings?.merged.ui?.autoModeAcknowledged === true;
  if (!acknowledged) {
    addItem(
      { type: MessageType.INFO, text: getAutoModeFirstTimeMessage() },
      now,
    );
    if (settings) {
      try {
        settings.setValue(SettingScope.User, 'ui.autoModeAcknowledged', true);
      } catch {
        // Persistence failure shouldn't break the UX; the user will just see
        // the notice again next session.
      }
    }
  }

  emitStrippedRulesNotice(config, addItem);
}

function emitStrippedRulesNotice(
  config: Config,
  addItem: UseAutoAcceptIndicatorArgs['addItem'],
): void {
  if (!addItem) return;
  const pm = config.getPermissionManager?.();
  const stripped = pm?.getStrippedDangerousRules?.();
  if (
    stripped &&
    (stripped.persistent.length > 0 || stripped.session.length > 0)
  ) {
    // Intentionally untranslated operational notice: rule text is copied from
    // user/session allow-rule configuration and may contain command syntax.
    const lines = [
      'ℹ Auto mode temporarily disabled these allow rules',
      '   (they would bypass the classifier):',
      ...stripped.persistent.map((r) => `   - ${r.raw} (from user settings)`),
      ...stripped.session.map((r) => `   - ${r.raw} (session)`),
      '   These remain disabled while any Auto session or agent is active.',
      '   They will be restored after the last Auto owner exits.',
    ];
    addItem({ type: MessageType.INFO, text: lines.join('\n') }, Date.now() + 1);
  }
}
