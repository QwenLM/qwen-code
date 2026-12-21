/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MutableRefObject } from 'react';
import type { ModelManagementProps } from '../components/messages/ModelManagementSection';
import { isItemVisible, type WebShellSettingsOptions } from '../settings';

export interface BuildSettingsModelManagementPropsArgs {
  enabled: boolean;
  policy: Pick<ModelManagementProps, 'allowAdd' | 'allowDelete'>;
  providersState: {
    providers: ModelManagementProps['providers'];
    data?: { errors?: ModelManagementProps['providerWarnings'] };
    loading: boolean;
    error: ModelManagementProps['error'];
    reload?: () => Promise<unknown>;
  };
  modelConfigurations: {
    models: ModelManagementProps['configurations'];
    data?: unknown;
    loading: boolean;
    error: ModelManagementProps['error'];
    reload?: () => Promise<unknown>;
  };
  connection: {
    sessionId?: string;
    currentModel?: string;
  };
  isSecondaryWorkspace?: boolean;
  secondaryWorkspaceCwdRef?: MutableRefObject<string | undefined>;
  sessionWriteBlocked?: boolean;
  t?: (
    key:
      | 'settings.models.switchOtherWorkspace'
      | 'settings.models.switchBlocked'
      | 'settings.models.welcomePreselectHint',
  ) => string;
  catalogVersion?: number;
  bumpCatalogVersion?: () => void;
  workspaceSettings?: ModelManagementProps['workspaceSettings'];
  onUpdateConfiguration?: ModelManagementProps['onUpdateConfiguration'];
  onTestConnection?: ModelManagementProps['onTestConnection'];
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
  const isSecondary = Boolean(args.isSecondaryWorkspace);
  const selectionDisabled = isSecondary || Boolean(args.sessionWriteBlocked);
  const selectionHint = args.t
    ? isSecondary
      ? args.t('settings.models.switchOtherWorkspace')
      : args.sessionWriteBlocked
        ? args.t('settings.models.switchBlocked')
        : !args.connection.sessionId
          ? args.t('settings.models.welcomePreselectHint')
          : undefined
    : undefined;
  const onUpdateContextWindow = args.onUpdateConfiguration
    ? (key: string, contextWindowSize: number | null) =>
        args.onUpdateConfiguration!(key, { contextWindowSize })
    : undefined;
  // A scoped catalog that has neither data nor an error has not been fetched
  // yet; showing it as settled would render an empty secondary workspace.
  const awaitingScopedData =
    isSecondary &&
    ((args.providersState.data === undefined &&
      args.providersState.error === undefined) ||
      (args.modelConfigurations.data === undefined &&
        args.modelConfigurations.error === undefined));
  const loading =
    awaitingScopedData ||
    args.providersState.loading ||
    args.modelConfigurations.loading;
  const reloadProviders = args.providersState.reload;
  const reloadConfigurations = args.modelConfigurations.reload;
  const onRefreshModels =
    reloadProviders || reloadConfigurations
      ? () => {
          const tasks: Array<Promise<unknown>> = [];
          if (reloadProviders) tasks.push(Promise.resolve(reloadProviders()));
          if (reloadConfigurations) {
            tasks.push(Promise.resolve(reloadConfigurations()));
          }
          args.bumpCatalogVersion?.();
          return Promise.allSettled(
            tasks.map((task) =>
              task.catch((err: unknown) => {
                console.warn(
                  '[web-shell] failed to refresh model catalogs',
                  err,
                );
              }),
            ),
          );
        }
      : undefined;
  return {
    ...args.policy,
    providers: args.providersState.providers,
    providerWarnings: args.providersState.data?.errors,
    configurations: args.modelConfigurations.models,
    onUpdateConfiguration: args.onUpdateConfiguration,
    onUpdateContextWindow,
    onTestConnection: args.onTestConnection,
    currentModelId: isSecondary
      ? undefined
      : ((args.connection.sessionId
          ? args.connection.currentModel
          : args.currentModel || args.connection.currentModel) ?? undefined),
    loading,
    error: args.providersState.error ?? args.modelConfigurations.error,
    busy: args.busy,
    selectionDisabled,
    selectionHint,
    catalogVersion: args.catalogVersion,
    onRefreshModels,
    refreshing: loading,
    workspaceSettings: args.workspaceSettings,
    onSelectModel: (modelId) => {
      if (selectionDisabled || args.secondaryWorkspaceCwdRef?.current) return;
      args.onSelectModel(modelId);
    },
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
    ...(isSecondary
      ? {
          // Catalog mutations reach this workspace through the workspace-
          // qualified routes; only the session's current chat model has no
          // meaning here, so suppress it rather than showing the primary's.
          allowSelect: false,
          otherWorkspaceNotice: true,
          suppressCurrent: true,
        }
      : {}),
  };
}

export type UseSettingsModelManagementPropsArgs =
  BuildSettingsModelManagementPropsArgs;

export function useSettingsModelManagementProps(
  args: UseSettingsModelManagementPropsArgs,
): ModelManagementProps | undefined {
  return buildSettingsModelManagementProps(args);
}
