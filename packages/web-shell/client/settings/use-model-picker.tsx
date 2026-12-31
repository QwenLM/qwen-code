import type { DaemonModelConfiguration } from '@qwen-code/sdk/daemon';
import { ModelProviderEditDialog } from '../components/messages/ModelProviderEditDialog';
import {
  ModelDialog,
  type ModelDialogModel,
  type ModelDialogMode,
} from '../components/dialogs/ModelDialog';
import { useEffect, useState, type ComponentProps } from 'react';
import { DialogShell } from '../components/dialogs/DialogShell';
import type { useTranslator } from '../i18n';
import type { DaemonSessionOwnerGuard } from '../daemon/session/types';
import type { useModelConfigurations } from '../hooks/useModelConfigurations';
import type { ModelProviderEditDialogProps } from '../components/messages/ModelProviderEditDialog';
import type { ModelManagementProps } from '../components/messages/ModelManagementSection';
import {
  matchInstalledModel,
  type InstalledModel,
} from './model-setting-target';

type Catalog = ReturnType<typeof useModelConfigurations>;
type Loading = Pick<Catalog, 'loading' | 'error'>;
interface Options {
  t: ReturnType<typeof useTranslator>;
  modelDialogMode: ModelDialogMode | null;
  setModelDialogMode: (mode: ModelDialogMode | null) => void;
  modelDialogModels: Partial<Record<ModelDialogMode, ModelDialogModel[]>>;
  modelHandlers: Record<ModelDialogMode, (id: string) => void>;
  modelDialogDefaultLabel: Partial<Record<ModelDialogMode, string>>;
  modelDialogCurrent: Partial<Record<ModelDialogMode, string>>;
  modelRefresh: ComponentProps<typeof ModelDialog>['modelRefresh'];
  mainModelFilter?: (model: ModelDialogModel) => boolean;
  connectionModels: readonly ModelDialogModel[];
  projectFeaturesAvailable: boolean;
  scopedCatalogActive: boolean;
  pickerProvidersState: Loading;
  providersState: Loading;
  modelConfigurations: Loading;
  imageModelConfigurations: Catalog;
  videoModelConfigurations: Catalog;
  reloadVoicePicker: () => Promise<boolean>;
  reloadModelManagementCatalogs: (
    providers: boolean,
    configurations: boolean,
  ) => Promise<unknown>;
  sessionOwnerGuard: DaemonSessionOwnerGuard;
  secondarySettingsWorkspaceCwd?: string;
  settingsModelProps?: ModelManagementProps;
  modelActionBusy: boolean;
  handleTestModelConnection: ModelProviderEditDialogProps['onTestConnection'];
  handleModelConfigurationUpdate: NonNullable<
    ModelProviderEditDialogProps['onUpdateConfiguration']
  >;
  pushToast: (level: 'warning' | 'info' | 'error', message: string) => void;
  canAdd: boolean;
}
/** Maps each ModelDialogMode to its i18n title key — single source of truth. */
const MODE_TITLE_KEY: Record<ModelDialogMode, string> = {
  main: 'model.select',
  fast: 'model.setFast',
  compaction: 'model.setCompaction',
  voice: 'model.setVoice',
  advisor: 'model.setAdvisor',
  image: 'model.setImage',
  video: 'model.setVideo',
  vision: 'model.setVision',
};

export function generationOptions(
  t: Options['t'],
  key: 'imageModel' | 'videoModel',
  catalog: Catalog,
  current: unknown,
): ModelDialogModel[] {
  if (catalog.loading || catalog.error || catalog.data === undefined) return [];
  const options: ModelDialogModel[] = [{ id: '', label: t('model.disabled') }];
  for (const model of catalog.models) {
    const id = model[key];
    if (!id) continue;
    options.push({
      id,
      baseModelId: model.modelId,
      channelKey: model.channelKey,
      label: model.name ?? model.modelId,
      authType: model.authType,
      baseUrl: model.baseUrl,
      envKey: model.envKey,
      videoProtocol: model.videoProtocol,
      contextWindow: key === 'imageModel' ? model.contextWindowSize : undefined,
    });
  }
  if (
    typeof current === 'string' &&
    current &&
    !options.some((m) => m.id === current)
  ) {
    options.splice(1, 0, {
      id: current,
      label: current.split('\0')[0],
      disabled: true,
    });
  }
  return options;
}
export function useModelPicker({
  t,
  modelDialogMode,
  setModelDialogMode,
  modelDialogModels,
  modelHandlers,
  modelDialogDefaultLabel,
  modelDialogCurrent,
  modelRefresh,
  mainModelFilter,
  connectionModels,
  projectFeaturesAvailable,
  scopedCatalogActive,
  pickerProvidersState,
  providersState,
  modelConfigurations,
  imageModelConfigurations,
  videoModelConfigurations,
  reloadVoicePicker,
  reloadModelManagementCatalogs,
  sessionOwnerGuard,
  secondarySettingsWorkspaceCwd,
  settingsModelProps,
  modelActionBusy,
  handleTestModelConnection,
  handleModelConfigurationUpdate,
  pushToast,
  canAdd,
}: Options) {
  const {
    error: generationError,
    data: generationCatalog,
    loading: generationLoading,
  } = modelDialogMode === 'video'
    ? videoModelConfigurations
    : imageModelConfigurations;
  useEffect(() => {
    if (modelDialogMode !== 'image' && modelDialogMode !== 'video') return;
    if (generationError) pushToast('error', generationError.message);
    else if (generationCatalog?.modelCatalogWarning)
      pushToast('warning', generationCatalog.modelCatalogWarning);
  }, [modelDialogMode, generationError, generationCatalog, pushToast]);
  const [addingModel, setAddingModel] = useState<{
    mode: Exclude<ModelDialogMode, 'main'>;
    owner: ReturnType<typeof sessionOwnerGuard.capture>;
    installed?: InstalledModel;
  }>();
  const addMode =
    modelDialogMode && modelDialogMode !== 'main' && canAdd
      ? modelDialogMode
      : undefined;
  const addTitle = addMode
    ? t('settings.models.addRole', {
        role: t(`settings.label.${addMode}Model`),
      })
    : '';
  const adding =
    addingModel && addingModel.mode === addMode && addingModel.owner.isCurrent()
      ? addingModel
      : undefined;

  const [editingModel, setEditingModel] = useState<{
    mode: Exclude<ModelDialogMode, 'main'>;
    configuration: DaemonModelConfiguration;
    workspaceCwd?: string;
    owner: ReturnType<typeof sessionOwnerGuard.capture>;
  }>();
  const editing =
    editingModel &&
    editingModel.mode === addMode &&
    editingModel.workspaceCwd === secondarySettingsWorkspaceCwd &&
    editingModel.owner.isCurrent()
      ? editingModel.configuration
      : undefined;
  useEffect(() => {
    if (editingModel && !editing) setEditingModel(undefined);
  }, [editing, editingModel]);

  const refreshPicker = (mode: ModelDialogMode) =>
    mode === 'video'
      ? videoModelConfigurations.reload()
      : mode === 'image'
        ? imageModelConfigurations.reload()
        : mode === 'voice'
          ? reloadVoicePicker()
          : Promise.resolve(true);

  const handleAuxiliarySaved = async (
    installed: InstalledModel,
    syncFailed: boolean,
  ) => {
    if (!adding) return;
    const { mode } = adding;
    const [ready] = await Promise.all([
      refreshPicker(mode).catch(() => false),
      reloadModelManagementCatalogs(false, true),
    ]);
    if (!adding.owner.isCurrent()) return;
    if (!ready || syncFailed || installed.modelIds.length !== 1) {
      pushToast(
        syncFailed || !ready ? 'warning' : 'info',
        t(
          syncFailed || !ready
            ? 'settings.models.runtimeSyncFailed'
            : 'settings.models.chooseSaved',
        ),
      );
      setAddingModel((current) => (current === adding ? undefined : current));
      return;
    }
    setAddingModel((current) =>
      current === adding ? { ...adding, installed } : current,
    );
  };

  const addedId = adding?.installed
    ? matchInstalledModel(
        adding.installed,
        modelDialogModels[adding.mode] ?? connectionModels,
      )
    : undefined;
  const selectAdded =
    addedId && adding ? modelHandlers[adding.mode] : undefined;

  // The selection handlers validate against the catalog from the current render.
  // Wait for the refreshed options before reusing the normal picker action.
  useEffect(() => {
    if (!addingModel) return;
    if (!adding) {
      setAddingModel(undefined);
      return;
    }
    if (!adding.installed) return;
    setAddingModel(undefined);
    if (addedId && selectAdded) {
      selectAdded(addedId);
      setModelDialogMode(null);
    } else {
      pushToast('info', t('settings.models.chooseSaved'));
    }
  }, [
    addingModel,
    adding,
    addedId,
    selectAdded,
    pushToast,
    t,
    setModelDialogMode,
  ]);

  const picker = (
    <>
      {editing && editingModel && (
        <ModelProviderEditDialog
          open
          editImmediately
          entry={{
            rowKey: editing.key,
            modelId: editing.modelId,
            name: editing.name ?? editing.modelId,
            details: [],
            configuration: editing,
          }}
          busy={modelActionBusy}
          onOpenChange={(open) => {
            if (!open) {
              setEditingModel((current) =>
                current === editingModel ? undefined : current,
              );
            }
          }}
          onTestConnection={handleTestModelConnection}
          onUpdateConfiguration={async (key, patch) => {
            const result = await handleModelConfigurationUpdate(key, patch);
            if (editingModel.owner.isCurrent()) {
              const ready = await refreshPicker(editingModel.mode).catch(
                () => false,
              );
              if (!ready || result.runtimeSync?.status === 'failed') {
                pushToast('warning', t('settings.models.runtimeSyncFailed'));
              } else if (result.requiresRestart) {
                pushToast('info', t('settings.models.windowSaved'));
              }
            }
            return result;
          }}
        />
      )}
      {modelDialogMode &&
        !adding &&
        !editing &&
        (projectFeaturesAvailable || modelDialogMode === 'main') && (
          <DialogShell
            title={t(MODE_TITLE_KEY[modelDialogMode])}
            size="lg"
            onClose={() => setModelDialogMode(null)}
          >
            <ModelDialog
              editModel={
                addMode &&
                settingsModelProps?.configurations &&
                !settingsModelProps.loading &&
                !settingsModelProps.error
                  ? {
                      configurations: settingsModelProps.configurations,
                      onClick: (configuration) =>
                        setEditingModel({
                          mode: addMode,
                          configuration,
                          workspaceCwd: secondarySettingsWorkspaceCwd,
                          owner: sessionOwnerGuard.capture(),
                        }),
                    }
                  : undefined
              }
              addModel={
                addMode
                  ? {
                      label: addTitle,
                      onClick: () =>
                        setAddingModel({
                          mode: addMode,
                          owner: sessionOwnerGuard.capture(),
                        }),
                    }
                  : undefined
              }
              mode={modelDialogMode}
              modelRefresh={
                modelDialogMode === 'main' ? modelRefresh : undefined
              }
              models={modelDialogModels[modelDialogMode]}
              loading={
                modelDialogMode === 'advisor'
                  ? providersState.loading || modelConfigurations.loading
                  : modelDialogMode === 'video' || modelDialogMode === 'image'
                    ? generationLoading
                    : scopedCatalogActive &&
                        (modelDialogMode === 'fast' ||
                          modelDialogMode === 'compaction' ||
                          modelDialogMode === 'vision')
                      ? pickerProvidersState.loading
                      : modelDialogMode === 'compaction' &&
                        connectionModels.length === 0 &&
                        providersState.loading
              }
              error={
                modelDialogMode === 'advisor'
                  ? (providersState.error ?? modelConfigurations.error)
                  : modelDialogMode === 'video' || modelDialogMode === 'image'
                    ? generationError
                    : scopedCatalogActive &&
                        (modelDialogMode === 'fast' ||
                          modelDialogMode === 'compaction' ||
                          modelDialogMode === 'vision')
                      ? pickerProvidersState.error
                      : modelDialogMode === 'compaction' &&
                          connectionModels.length === 0
                        ? providersState.error
                        : undefined
              }
              filterModel={
                modelDialogMode === 'main' ? mainModelFilter : undefined
              }
              defaultOptionLabel={modelDialogDefaultLabel[modelDialogMode]}
              currentModelId={modelDialogCurrent[modelDialogMode]}
              onSelect={(modelId) => {
                if (modelDialogMode) {
                  modelHandlers[modelDialogMode](modelId);
                }
                setModelDialogMode(null);
              }}
            />
          </DialogShell>
        )}
    </>
  );
  return {
    picker,
    adding,
    addTitle,
    handleAuxiliarySaved,
    closeAdd: () => setAddingModel(undefined),
  };
}
