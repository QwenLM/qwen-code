/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, type MutableRefObject } from 'react';
import type {
  DaemonClient,
  DaemonModelConfigurationPatch,
  DaemonModelDeleteRequest,
  DaemonModelDeleteResult,
} from '@qwen-code/sdk/daemon';
import { randomUUID } from '../utils/random-uuid.js';
import { reloadModelCatalogs } from './use-settings-panel-navigation';

export interface UseSettingsModelActionsArgs {
  client: DaemonClient;
  deletePrimaryModel: (
    target: DaemonModelDeleteRequest,
  ) => Promise<DaemonModelDeleteResult | undefined>;
  modelManagementRef: MutableRefObject<{ allowDelete?: boolean }>;
  modelActionTokenRef: MutableRefObject<number>;
  secondarySettingsWorkspaceCwdRef: MutableRefObject<string | undefined>;
  secondarySettingsReloadRef: MutableRefObject<
    (() => Promise<unknown>) | undefined
  >;
  setModelActionBusy: (busy: boolean) => void;
  bumpCatalogVersion: () => void;
  reloadModelConfigurations: () => Promise<unknown>;
  reloadProviders: () => Promise<unknown>;
  reloadWorkspaceSettings: () => Promise<unknown>;
  reloadSecondaryModelConfigurations: () => Promise<unknown>;
  reloadSecondaryProviders: () => Promise<unknown>;
  sessionOwnerGuard: { capture: () => { isCurrent: () => boolean } };
  dispatchStatus: (message: {
    type: 'status';
    promptId: string;
    text: string;
  }) => void;
  reportError: (error: unknown, fallback: string) => void;
  t: (
    key:
      | 'settings.models.runtimeSyncFailed'
      | 'settings.requiresRestart'
      | 'settings.models.deleteFailed',
  ) => string;
}

export function useSettingsModelActions({
  client,
  deletePrimaryModel,
  modelManagementRef,
  modelActionTokenRef,
  secondarySettingsWorkspaceCwdRef,
  secondarySettingsReloadRef,
  setModelActionBusy,
  bumpCatalogVersion,
  reloadModelConfigurations,
  reloadProviders,
  reloadWorkspaceSettings,
  reloadSecondaryModelConfigurations,
  reloadSecondaryProviders,
  sessionOwnerGuard,
  dispatchStatus,
  reportError,
  t,
}: UseSettingsModelActionsArgs) {
  const reloadModelManagementCatalogs = useCallback(
    (includeSettings: boolean, includeSecondarySettings = includeSettings) =>
      reloadModelCatalogs({
        includeSettings,
        includeSecondary: Boolean(secondarySettingsWorkspaceCwdRef.current),
        reloadModelConfigurations,
        reloadProviders,
        reloadWorkspaceSettings,
        reloadSecondaryModelConfigurations,
        reloadSecondaryProviders,
        reloadSecondarySettings: includeSecondarySettings
          ? secondarySettingsReloadRef.current
          : undefined,
        bumpCatalogVersion,
      }),
    [
      bumpCatalogVersion,
      reloadModelConfigurations,
      reloadProviders,
      reloadSecondaryModelConfigurations,
      reloadSecondaryProviders,
      reloadWorkspaceSettings,
      secondarySettingsReloadRef,
      secondarySettingsWorkspaceCwdRef,
    ],
  );

  const handleDeleteModel = useCallback(
    (target: DaemonModelDeleteRequest) => {
      if (!modelManagementRef.current.allowDelete) return;
      const owner = sessionOwnerGuard.capture();
      const modelActionToken = ++modelActionTokenRef.current;
      const targetCwd = secondarySettingsWorkspaceCwdRef.current;
      setModelActionBusy(true);
      (targetCwd
        ? client.workspaceByCwd(targetCwd).deleteModel(target)
        : deletePrimaryModel(target)
      )
        .then((result) => {
          if (owner.isCurrent() && result?.runtimeSync?.status === 'failed') {
            dispatchStatus({
              type: 'status',
              promptId: `local-command:${randomUUID()}`,
              text: t('settings.models.runtimeSyncFailed'),
            });
          }
          if (owner.isCurrent() && result?.requiresRestart) {
            dispatchStatus({
              type: 'status',
              promptId: `local-command:${randomUUID()}`,
              text: t('settings.requiresRestart'),
            });
          }
          void reloadModelManagementCatalogs(true);
        })
        .catch((error: unknown) => {
          if (!owner.isCurrent()) return;
          reportError(error, t('settings.models.deleteFailed'));
        })
        .finally(() => {
          if (modelActionTokenRef.current === modelActionToken) {
            setModelActionBusy(false);
          }
        });
    },
    [
      client,
      deletePrimaryModel,
      dispatchStatus,
      modelActionTokenRef,
      modelManagementRef,
      reloadModelManagementCatalogs,
      reportError,
      secondarySettingsWorkspaceCwdRef,
      sessionOwnerGuard,
      setModelActionBusy,
      t,
    ],
  );

  const handleModelConfigurationUpdate = useCallback(
    async (key: string, patch: DaemonModelConfigurationPatch) => {
      const token = ++modelActionTokenRef.current;
      const targetCwd = secondarySettingsWorkspaceCwdRef.current;
      setModelActionBusy(true);
      try {
        const result = targetCwd
          ? await client
              .workspaceByCwd(targetCwd)
              .updateModelConfiguration(key, patch)
          : await client.updateModelConfiguration(key, patch);
        // modelId / baseUrl / wireApi / envKey edits can atomically migrate
        // persisted settings (selection, aux selectors, fallbacks, session
        // policies), so the settings descriptors must be reloaded too.
        await reloadModelManagementCatalogs(
          patch.modelId !== undefined ||
            patch.baseUrl !== undefined ||
            patch.wireApi !== undefined ||
            patch.envKey !== undefined,
        );
        return result;
      } finally {
        if (modelActionTokenRef.current === token) setModelActionBusy(false);
      }
    },
    [
      client,
      modelActionTokenRef,
      reloadModelManagementCatalogs,
      secondarySettingsWorkspaceCwdRef,
      setModelActionBusy,
    ],
  );

  const handleTestModelConnection = useCallback(
    (key: string) => {
      const targetCwd = secondarySettingsWorkspaceCwdRef.current;
      return targetCwd
        ? client.workspaceByCwd(targetCwd).testModelConnection(key)
        : client.testModelConnection(key);
    },
    [client, secondarySettingsWorkspaceCwdRef],
  );

  return {
    reloadModelManagementCatalogs,
    handleDeleteModel,
    handleModelConfigurationUpdate,
    handleTestModelConnection,
  };
}
