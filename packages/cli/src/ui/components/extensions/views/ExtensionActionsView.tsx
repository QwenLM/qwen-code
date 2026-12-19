/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback, useRef } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../../semantic-colors.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { RadioButtonSelect } from '../../shared/RadioButtonSelect.js';
import { t } from '../../../../i18n/index.js';
import type {
  Config,
  Extension,
  ExtensionScope,
} from '@qwen-code/qwen-code-core';
import { SettingScope } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import { checkForExtensionUpdate } from '@qwen-code/qwen-code-core/extension/github.js';
import { getErrorMessage } from '../../../../utils/errors.js';
import { getExtensionUpdateErrorMessage } from '../../../../commands/extensions/update-error.js';
import { ExtensionUpdateState } from '../../../state/extensions.js';
import {
  PluginDetailView,
  type PluginDetailAction,
} from './PluginDetailView.js';
import { UninstallConfirmStep } from '../steps/UninstallConfirmStep.js';
import type { StatusMessage } from '../ExtensionsManagerDialog.js';

type SubView = 'detail' | 'scope-select' | 'uninstall-confirm';

interface ExtensionActionsViewProps {
  config: Config;
  /** The extension to manage. A fresh mount is expected per detail open. */
  extension: Extension;
  isActive: boolean;
  /** Current update state for this extension, if known. */
  updateState?: string;
  /** Whether to offer the favorite toggle (hidden in the Sources tab). */
  showFavorite?: boolean;
  onStatus: (status: StatusMessage | null) => void;
  /** Ask the parent list to reload (state changed). */
  onReload: () => void;
  /** Leave the detail and return to the list. */
  onExit: () => void;
  /** Keep the list and reopened details in sync after a check or update. */
  onUpdateStateChange?: (name: string, state: ExtensionUpdateState) => void;
}

const SCOPE_LABEL: Record<ExtensionScope, string> = {
  user: 'User',
  project: 'Project',
};

function scopeItems(): Array<{
  key: string;
  label: string;
  value: ExtensionScope;
}> {
  return [
    { key: 'user', label: t('Global (User Scope)'), value: 'user' },
    {
      key: 'project',
      label: t('Project (Workspace)'),
      value: 'project',
    },
  ];
}

export const ExtensionActionsView = ({
  config,
  extension,
  isActive,
  updateState,
  showFavorite = true,
  onStatus,
  onReload,
  onExit,
  onUpdateStateChange,
}: ExtensionActionsViewProps) => {
  const manager = config.getExtensionManager();
  const [sub, setSub] = useState<SubView>('detail');
  // Authoritative local state. Initialised once on mount and updated
  // optimistically after each action — we do NOT read enablement back through
  // the manager's cache, which is briefly empty during refreshCache().
  const [enabled, setEnabled] = useState(extension.isActive);
  const [isFavorite, setIsFavorite] = useState(
    () => manager?.isFavorite(extension.name) ?? false,
  );
  const [scope, setScope] = useState<ExtensionScope>(
    () => manager?.getExtensionScope(extension.name) ?? 'user',
  );
  // Changing scope re-writes enablement settings and can take a moment;
  // surfaced as a loading line so the selection doesn't look ignored.
  const [scopeBusy, setScopeBusy] = useState(false);
  // Uninstall removes files (and can take a moment); surfaced as a loading
  // line so the confirm prompt doesn't appear frozen after pressing Enter.
  const [uninstallBusy, setUninstallBusy] = useState(false);
  // An update re-fetches the source, converts, stages, swaps the artifact and
  // reloads tools; surfaced as a loading line so the action doesn't look
  // ignored — the action list is also replaced while it runs, so a second
  // Enter cannot start a concurrent update, and Escape cancels the run instead
  // of leaving (see the keypress guard below); leaving would unmount this view
  // mid-update and let the user start a second one from a fresh mount.
  const [updateBusy, setUpdateBusy] = useState(false);
  // Cancellation handle for the update in flight, so the wait below has a
  // release valve: `updateExtension` takes an optional AbortSignal that reaches
  // the git fetch underneath, and without one a fetch that stalls rather than
  // fails would leave this view (and the dialog's keys) inert with no deadline
  // to break out of. Held in a ref because it must survive the re-render the
  // busy branch causes, and cleared in the same `finally` that clears the flag.
  const updateAbortRef = useRef<AbortController | null>(null);
  // The action the user last activated from the detail list. The busy branches
  // unmount that list, so it is remounted when the action settles; without this
  // the cursor would re-seed to the first row — and on a failed update, where
  // the list comes back unchanged, the row under it would then be "Disable"
  // rather than the "Update Now" the user just pressed.
  const [lastActivatedAction, setLastActivatedAction] = useState<
    PluginDetailAction | undefined
  >(undefined);

  // Result of an in-view "check for updates" (Mark for Update), which takes
  // precedence over the background-checked state passed in via props so the
  // "Update Now" action appears immediately after a positive check.
  const [checkedUpdateState, setCheckedUpdateState] = useState<
    string | undefined
  >(undefined);
  const currentUpdateState = checkedUpdateState ?? updateState;
  const hasUpdate =
    currentUpdateState === ExtensionUpdateState.UPDATE_AVAILABLE;

  const settingScopeFor = (s: ExtensionScope) =>
    s === 'user' ? SettingScope.User : SettingScope.Workspace;

  const handleAction = useCallback(
    async (action: PluginDetailAction) => {
      if (!manager) return;
      const name = extension.name;
      try {
        switch (action) {
          case 'toggle': {
            let activationResult;
            if (enabled) {
              activationResult = await manager.disableExtension(
                name,
                settingScopeFor(scope),
              );
            } else {
              activationResult = await manager.enableExtension(
                name,
                settingScopeFor(scope),
              );
            }
            setEnabled(!enabled);
            const warnings = activationResult.warnings ?? [];
            onStatus({
              type: warnings.length > 0 ? 'warning' : 'success',
              text:
                warnings.length > 0
                  ? t('"{{name}}" changed with warnings: {{detail}}', {
                      name,
                      detail: warnings
                        .map((warning) => warning.error)
                        .join('; '),
                    })
                  : t('"{{name}}" {{state}}.', {
                      name,
                      state: enabled ? t('disabled') : t('enabled'),
                    }),
            });
            onReload();
            break;
          }
          case 'favorite': {
            const now = manager.toggleFavorite(name);
            setIsFavorite(now);
            onStatus({
              type: 'info',
              text: now
                ? t('Added "{{name}}" to favorites.', { name })
                : t('Removed "{{name}}" from favorites.', { name }),
            });
            onReload();
            break;
          }
          case 'change-scope':
            setSub('scope-select');
            break;
          case 'mark-update': {
            // Check only the selected extension (not every installed one), and
            // surface the result so "Update Now" can appear right away. Git /
            // GitHub-release / npm checks hit the network, so show a pending
            // line first; other types resolve instantly.
            onStatus({
              type: 'info',
              text: t('Checking "{{name}}" for updates...', { name }),
            });
            const target =
              manager.getExtensionsForUpdate?.().find((e) => e.name === name) ??
              extension;
            const checked = await checkForExtensionUpdate(target, manager);
            setCheckedUpdateState(checked);
            if (
              checked === ExtensionUpdateState.UP_TO_DATE ||
              checked === ExtensionUpdateState.UPDATE_AVAILABLE
            ) {
              onUpdateStateChange?.(name, checked);
            }
            if (checked === ExtensionUpdateState.UPDATE_AVAILABLE) {
              onStatus({
                type: 'info',
                text: t('Update available for "{{name}}".', { name }),
              });
            } else if (checked === ExtensionUpdateState.ERROR) {
              onStatus({
                type: 'error',
                text: t('Failed to check "{{name}}" for updates.', { name }),
              });
            } else if (checked === ExtensionUpdateState.NOT_UPDATABLE) {
              onStatus({
                type: 'info',
                // Claude marketplace plugins are install-time conversions with
                // no git remote, so there's nothing to diff against — spell out
                // the reason and the workaround.
                text:
                  target.installMetadata?.originSource === 'Claude'
                    ? t(
                        '"{{name}}" cannot be update-checked (Claude marketplace plugins update by reinstalling).',
                        { name },
                      )
                    : t('"{{name}}" does not support update checks.', { name }),
              });
            } else {
              onStatus({
                type: 'info',
                text: t('"{{name}}" is already up to date.', { name }),
              });
            }
            break;
          }
          case 'update': {
            setLastActivatedAction(action);
            setUpdateBusy(true);
            const controller = new AbortController();
            updateAbortRef.current = controller;
            try {
              // The manager's callback is a state transition, not a progress
              // string: it emits UPDATING and then the state the update
              // settled on. Adopting the last emission is what stops the menu
              // offering "Update Now" for an extension that is current again.
              // An aborted run rejects instead of emitting a terminal state, so
              // nothing is adopted and the "Update Now" row stays.
              let settledState: ExtensionUpdateState | undefined;
              const target =
                manager
                  .getExtensionsForUpdate?.()
                  .find((e) => e.name === name) ?? extension;
              const result = await manager.updateExtension(
                target,
                ExtensionUpdateState.UPDATE_AVAILABLE,
                (_extensionName, state) => {
                  settledState = state;
                },
                // Passed explicitly: the fifth argument is the signal, and the
                // reload behaviour this parameter drives is load-bearing (it
                // decides whether the settled state is UPDATED or
                // UPDATED_NEEDS_RESTART).
                true,
                controller.signal,
              );
              if (settledState) {
                setCheckedUpdateState(settledState);
                onUpdateStateChange?.(name, settledState);
              }
              if (result?.warnings?.length) {
                onStatus({
                  type: 'warning',
                  text: t('Updated "{{name}}" with warnings: {{warnings}}.', {
                    name,
                    warnings: result.warnings
                      .map((warning) => `${warning.code}: ${warning.error}`)
                      .join('; '),
                  }),
                });
              } else {
                onStatus({
                  type: 'success',
                  text: t('Updated "{{name}}".', { name }),
                });
              }
              onReload();
            } finally {
              updateAbortRef.current = null;
              setUpdateBusy(false);
            }
            break;
          }
          case 'uninstall':
            setSub('uninstall-confirm');
            break;
          default:
            break;
        }
      } catch (error) {
        onStatus({
          type: 'error',
          text: getExtensionUpdateErrorMessage(error),
        });
      }
    },
    [
      manager,
      extension,
      enabled,
      scope,
      onStatus,
      onReload,
      onUpdateStateChange,
    ],
  );

  const handleScope = useCallback(
    async (newScope: ExtensionScope) => {
      if (!manager) return;
      const name = extension.name;
      setScopeBusy(true);
      try {
        const result = await manager.setExtensionActivationScope(
          extension.id,
          newScope === 'user'
            ? { scope: 'user' }
            : { scope: 'workspace', workspacePath: process.cwd() },
        );
        let preferenceWarning: string | undefined;
        try {
          manager.setExtensionScope(name, newScope);
        } catch (error) {
          preferenceWarning = getErrorMessage(error);
        }
        setScope(newScope);
        setEnabled(true);
        const warnings = [
          ...(result.warnings ?? []).map((warning) => warning.error),
          ...(preferenceWarning ? [preferenceWarning] : []),
        ];
        onStatus({
          type: warnings.length > 0 ? 'warning' : 'success',
          text:
            warnings.length > 0
              ? t('Set "{{name}}" scope with warnings: {{detail}}', {
                  name,
                  detail: warnings.join('; '),
                })
              : t('Set "{{name}}" scope to {{scope}}.', {
                  name,
                  scope: t(SCOPE_LABEL[newScope]),
                }),
        });
        onReload();
      } catch (error) {
        onStatus({ type: 'error', text: getErrorMessage(error) });
      }
      setScopeBusy(false);
      setSub('detail');
    },
    [manager, extension, onStatus, onReload],
  );

  const handleUninstall = useCallback(
    async (ext: Extension) => {
      if (!manager) return;
      setUninstallBusy(true);
      try {
        const result = await manager.uninstallExtension(ext.name, false);
        const warnings = result.warnings ?? [];
        onStatus({
          type: warnings.length > 0 ? 'warning' : 'success',
          text:
            warnings.length > 0
              ? t('Uninstalled "{{name}}" with warnings: {{detail}}', {
                  name: ext.name,
                  detail: warnings.map((warning) => warning.error).join('; '),
                })
              : t('Uninstalled "{{name}}".', { name: ext.name }),
        });
        onReload();
      } catch (error) {
        onStatus({ type: 'error', text: getErrorMessage(error) });
      } finally {
        setUninstallBusy(false);
      }
      onExit();
    },
    [manager, onStatus, onReload, onExit],
  );

  // Escape: from the detail leaves; from a sub-view returns to the detail.
  // While an update is in flight Escape cancels the run rather than leaving —
  // leaving would unmount this view while the operation keeps running and let
  // the user start a second one from a fresh mount. Cancelling (rather than
  // ignoring the key) matters because the update can sit in a fetch with no
  // deadline of its own, and this view can neither bound nor see it: ignoring
  // Escape would leave every key in the dialog inert while the footer still
  // promises "Esc to go back". The abort rejects the awaited call, so the catch
  // below reports it and the `finally` clears the guard.
  // A scope change is ignored while it runs: it has no cancellation of its own
  // and is short-lived.
  useKeypress(
    (key) => {
      if (key.name !== 'escape') return;
      if (updateBusy) {
        updateAbortRef.current?.abort();
        return;
      }
      if (scopeBusy) return;
      if (sub === 'detail') onExit();
      else setSub('detail');
    },
    { isActive: isActive && sub !== 'uninstall-confirm' },
  );

  if (sub === 'scope-select') {
    const items = scopeItems();
    // Default the cursor to the extension's current scope so the user can see
    // what is in effect (and that a prior change took hold).
    const currentIndex = Math.max(
      0,
      items.findIndex((item) => item.value === scope),
    );
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text color={theme.text.primary}>
            {t('Change scope for "{{name}}":', { name: extension.name })}
          </Text>
          <Text color={theme.text.secondary}>
            {t('Current: {{scope}}', { scope: items[currentIndex].label })}
          </Text>
        </Box>
        {scopeBusy ? (
          <Text color={theme.text.secondary}>{t('Changing scope...')}</Text>
        ) : (
          <RadioButtonSelect
            items={items}
            initialIndex={currentIndex}
            isFocused={isActive}
            showNumbers={false}
            onSelect={(value) => void handleScope(value)}
          />
        )}
      </Box>
    );
  }

  if (sub === 'uninstall-confirm') {
    if (uninstallBusy) {
      return (
        <Text color={theme.text.secondary}>
          {t('Uninstalling "{{name}}"...', { name: extension.name })}
        </Text>
      );
    }
    return (
      <UninstallConfirmStep
        selectedExtension={extension}
        isActive={isActive}
        onConfirm={handleUninstall}
        onNavigateBack={() => setSub('detail')}
      />
    );
  }

  if (updateBusy) {
    return (
      <Text color={theme.text.secondary}>
        {t('Updating {{name}}...', { name: extension.name })}
      </Text>
    );
  }

  return (
    <PluginDetailView
      extension={{ ...extension, isActive: enabled }}
      scope={t(SCOPE_LABEL[scope])}
      isFavorite={isFavorite}
      showFavorite={showFavorite}
      hasUpdateAvailable={hasUpdate}
      updateCheckError={
        currentUpdateState === 'git_credentials_required'
          ? t('Check your Git credentials and retry the update.')
          : undefined
      }
      isFocused={isActive && sub === 'detail'}
      initialAction={lastActivatedAction}
      onAction={handleAction}
    />
  );
};
