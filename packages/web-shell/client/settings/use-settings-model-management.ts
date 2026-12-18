/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MutableRefObject } from 'react';
import type { ModelManagementProps } from '../components/messages/ModelManagementSection';
import { useProviders } from '../daemon-react-sdk';
import { useModelConfigurations } from '../hooks/useModelConfigurations';
import { isItemVisible, type WebShellSettingsOptions } from '../settings';

export interface BuildSettingsModelManagementPropsArgs {
  enabled: boolean;
  policy: Pick<ModelManagementProps, 'allowAdd' | 'allowDelete'>;
  providersState: {
    providers: ModelManagementProps['providers'];
    loading: boolean;
    error: ModelManagementProps['error'];
  };
  modelConfigurations: {
    models: ModelManagementProps['configurations'];
    loading: boolean;
    error: ModelManagementProps['error'];
  };
  connection: {
    sessionId?: string;
    currentModel?: string;
  };
  onUpdateContextWindow: ModelManagementProps['onUpdateContextWindow'];
  currentModel?: string;
  busy: boolean;
  onSelectModel: ModelManagementProps['onSelectModel'];
  onDeleteModel: ModelManagementProps['onDeleteModel'];
  allowAddRef: MutableRefObject<{ allowAdd?: boolean }>;
  settingsPresentation: WebShellSettingsOptions | undefined;
  settingsDialogKeyRef: MutableRefObject<string | undefined>;
  setShowAuthDialog: (show: boolean) => void;
}

export function buildSettingsModelManagementProps(
  args: BuildSettingsModelManagementPropsArgs,
): ModelManagementProps | undefined {
  if (!args.enabled) return undefined;
  return {
    ...args.policy,
    providers: args.providersState.providers,
    configurations: args.modelConfigurations.models,
    onUpdateContextWindow: args.onUpdateContextWindow,
    currentModelId:
      (args.connection.sessionId
        ? args.connection.currentModel
        : args.currentModel || args.connection.currentModel) ?? undefined,
    loading: args.providersState.loading || args.modelConfigurations.loading,
    error: args.providersState.error ?? args.modelConfigurations.error,
    busy: args.busy,
    onSelectModel: args.onSelectModel,
    onDeleteModel: args.onDeleteModel,
    onAddModel: () => {
      if (
        !args.allowAddRef.current.allowAdd ||
        !isItemVisible('builtin:model-management', args.settingsPresentation)
      ) {
        return;
      }
      args.settingsDialogKeyRef.current = 'builtin:model-management';
      args.setShowAuthDialog(true);
    },
  };
}

export interface UseSettingsModelManagementPropsArgs
  extends BuildSettingsModelManagementPropsArgs {
  /**
   * The Settings workspace when it differs from the active session workspace.
   * Its catalog and configurations are read from workspace-qualified routes.
   */
  secondaryWorkspaceCwd?: string;
}

export function useSettingsModelManagementProps(
  args: UseSettingsModelManagementPropsArgs,
): ModelManagementProps | undefined {
  const secondaryWorkspaceCwd = args.secondaryWorkspaceCwd;
  const scopedEnabled = args.enabled && secondaryWorkspaceCwd !== undefined;
  const scopedProviders = useProviders({
    autoLoad: scopedEnabled,
    enabled: scopedEnabled,
    workspaceCwd: secondaryWorkspaceCwd,
  });
  const scopedModelConfigurations = useModelConfigurations(
    scopedEnabled,
    secondaryWorkspaceCwd,
  );
  if (!args.enabled) return undefined;
  if (secondaryWorkspaceCwd === undefined) {
    return buildSettingsModelManagementProps(args);
  }
  // Model mutations (add/delete/select/context-window) and current-session
  // selection are only defined for the active session workspace. Keep the
  // secondary workspace's catalog and per-model defaults, but disable those
  // session-bound actions instead of silently applying them to the primary.
  const awaitingScopedData =
    (scopedProviders.data === undefined &&
      scopedProviders.error === undefined) ||
    (scopedModelConfigurations.data === undefined &&
      scopedModelConfigurations.error === undefined);
  const scopedProps = buildSettingsModelManagementProps({
    ...args,
    policy: { allowAdd: false, allowDelete: false },
    providersState: {
      ...scopedProviders,
      loading:
        awaitingScopedData ||
        scopedProviders.loading ||
        scopedModelConfigurations.loading,
    },
    modelConfigurations: scopedModelConfigurations,
    connection: {},
    currentModel: undefined,
    onUpdateContextWindow: undefined,
    busy: false,
    onSelectModel: () => {},
    onDeleteModel: () => {},
  });
  if (!scopedProps) return undefined;
  return {
    ...scopedProps,
    allowAdd: false,
    allowDelete: false,
    allowSelect: false,
    otherWorkspaceNotice: true,
    suppressCurrent: true,
    onAddModel: () => {},
    currentModelId: undefined,
  };
}
