/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type {
  DaemonCapabilities,
  DaemonClient,
  DaemonSettingUpdateResult,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { isSettingVisible, type WebShellSettingsOptions } from '../settings';
import { extractBareModelId } from '../utils/modelEncoding';
import type { VoiceModelOption } from '../voice/voiceModels';
import {
  loadVoiceStatus,
  setVoiceModelSetting,
  supportsVoiceModelSettings,
  type VoiceWorkspaceTarget,
} from '../voice/voice-workspace-target';
import {
  reloadVoiceSettingsAfterWrite,
  resolveSettingsVoiceTarget,
} from './model-setting-target';

export function useVoiceModelPicker(params: {
  client: DaemonClient;
  capabilities: DaemonCapabilities | undefined;
  ordinaryWorkspaces: ReadonlyArray<DaemonWorkspaceCapability>;
  hasWorkspaceCatalog: boolean;
  mainVoiceTarget: VoiceWorkspaceTarget | undefined;
  voiceModelSettingsSupported: boolean;
  secondarySettingsWorkspaceCwd: string | undefined;
  secondarySettingsWorkspaceCwdRef: { current: string | undefined };
  secondarySettingsReloadRef: {
    current: (() => Promise<unknown>) | undefined;
  };
  modelSettingScope: 'workspace' | 'user';
  activePanel: string | null;
  mainView: string;
  modelDialogMode: string | null;
  showFallbacksDialog: boolean;
  showAuthDialog: boolean;
  activePanelRef: { current: string | null };
  mainViewRef: { current: string };
  modelDialogModeRef: { current: string | null };
  showFallbacksDialogRef: { current: boolean };
  showAuthDialogRef: { current: boolean };
  settingsPresentationRef: { current: WebShellSettingsOptions | undefined };
  setWorkspaceSetting: (
    scope: 'workspace' | 'user',
    key: string,
    value: unknown,
  ) => Promise<DaemonSettingUpdateResult>;
  reloadWorkspaceSettings: () => Promise<unknown>;
  reloadQualifiedWorkspaceSettings: () => Promise<unknown>;
  bumpVoiceRevision: (
    target: VoiceWorkspaceTarget | null | undefined,
    scope: 'workspace' | 'user',
  ) => void;
  setVoiceModels: Dispatch<SetStateAction<VoiceModelOption[]>>;
  setModelSettingScope: Dispatch<SetStateAction<'workspace' | 'user'>>;
  setModelSettingWorkspaceCwd: Dispatch<SetStateAction<string | undefined>>;
  openVoiceDialog: () => void;
  closeVoiceDialog: () => void;
  pushToast: (kind: 'info' | 'warning' | 'error', message: string) => void;
  reportError: (error: unknown, fallback: string) => void;
  t: (key: string) => string;
}) {
  const {
    client,
    capabilities,
    ordinaryWorkspaces,
    hasWorkspaceCatalog,
    mainVoiceTarget,
    voiceModelSettingsSupported,
    secondarySettingsWorkspaceCwd,
    secondarySettingsWorkspaceCwdRef,
    secondarySettingsReloadRef,
    modelSettingScope,
    activePanel,
    mainView,
    modelDialogMode,
    showFallbacksDialog,
    showAuthDialog,
    activePanelRef,
    mainViewRef,
    modelDialogModeRef,
    showFallbacksDialogRef,
    showAuthDialogRef,
    settingsPresentationRef,
    setWorkspaceSetting,
    reloadWorkspaceSettings,
    reloadQualifiedWorkspaceSettings,
    bumpVoiceRevision,
    setVoiceModels,
    setModelSettingScope,
    setModelSettingWorkspaceCwd,
    openVoiceDialog,
    closeVoiceDialog,
    pushToast,
    reportError,
    t,
  } = params;

  const settingsVoiceTarget = useMemo(
    () =>
      resolveSettingsVoiceTarget({
        scope: modelSettingScope,
        secondarySettingsWorkspaceCwd,
        mainVoiceTarget,
        capabilities,
        ordinaryWorkspaces,
        hasWorkspaceCatalog,
      }),
    [
      capabilities,
      hasWorkspaceCatalog,
      mainVoiceTarget,
      modelSettingScope,
      ordinaryWorkspaces,
      secondarySettingsWorkspaceCwd,
    ],
  );
  const settingsVoiceModelSettingsSupported = supportsVoiceModelSettings(
    settingsVoiceTarget,
    capabilities?.features ?? [],
  );

  const mainVoiceTargetRef = useRef(mainVoiceTarget);
  const settingsVoiceTargetRef = useRef(settingsVoiceTarget);
  const voiceFeaturesRef = useRef(capabilities?.features ?? []);
  useLayoutEffect(() => {
    mainVoiceTargetRef.current = mainVoiceTarget;
    settingsVoiceTargetRef.current = settingsVoiceTarget;
    voiceFeaturesRef.current = capabilities?.features ?? [];
  }, [capabilities?.features, mainVoiceTarget, settingsVoiceTarget]);

  const voicePickerRequestRef = useRef(0);
  const pendingVoicePickerSourceRef = useRef<
    'command' | 'settings' | undefined
  >(undefined);
  const pendingVoicePickerScopeRef = useRef<'workspace' | 'user' | undefined>(
    undefined,
  );
  const pendingVoicePickerOwnerRef = useRef<string | undefined>(undefined);
  const voicePickerSourceRef = useRef<'command' | 'settings'>('command');
  const voicePickerTargetRef = useRef(mainVoiceTarget);

  useEffect(
    () => () => {
      voicePickerRequestRef.current++;
      pendingVoicePickerSourceRef.current = undefined;
      pendingVoicePickerScopeRef.current = undefined;
    },
    [],
  );

  const writeVoiceModelForTarget = useCallback(
    async (
      value: string,
      scope: 'workspace' | 'user',
      target = mainVoiceTarget,
    ) => {
      if (
        !target ||
        !supportsVoiceModelSettings(target, capabilities?.features ?? [])
      ) {
        throw new Error(
          'Voice model settings are unavailable for this workspace.',
        );
      }
      try {
        if (target.route === 'legacy-primary' || scope === 'user') {
          await setWorkspaceSetting(scope, 'voiceModel', value);
        } else {
          await setVoiceModelSetting(client, target, scope, value);
        }
      } finally {
        bumpVoiceRevision(target, scope);
        await reloadVoiceSettingsAfterWrite({
          scope,
          target,
          mainTargetOwnerKey: mainVoiceTargetRef.current?.ownerKey,
          secondaryWorkspaceCwd: secondarySettingsWorkspaceCwdRef.current,
          reloadPrimary: reloadWorkspaceSettings,
          reloadQualified: reloadQualifiedWorkspaceSettings,
          reloadSecondary: secondarySettingsReloadRef.current,
        });
      }
    },
    [
      bumpVoiceRevision,
      capabilities?.features,
      client,
      mainVoiceTarget,
      reloadQualifiedWorkspaceSettings,
      reloadWorkspaceSettings,
      secondarySettingsReloadRef,
      secondarySettingsWorkspaceCwdRef,
      setWorkspaceSetting,
    ],
  );

  const applyVoiceCatalog = useCallback(
    (status: Awaited<ReturnType<typeof loadVoiceStatus>>) => {
      if (status.modelCatalogWarning)
        pushToast('warning', status.modelCatalogWarning);
      setVoiceModels(
        status.availableVoiceModels.map((model) => ({
          id: model.id,
          label: model.transport
            ? `${model.name || extractBareModelId(model.id)} · ${t(
                model.transport === 'qwen-asr-chat'
                  ? 'settings.dictation.batch'
                  : 'settings.dictation.realtime',
              )}`
            : model.name,
          channelKey: model.channelKey,
          baseUrl: model.baseUrl,
          contextWindow: model.contextWindow,
          authType: model.authType ?? 'openai',
          modalities: { audio: true },
        })),
      );
    },
    [pushToast, setVoiceModels, t],
  );

  const reloadVoicePicker = async () => {
    const target = voicePickerTargetRef.current;
    if (!target) return false;
    const status = await loadVoiceStatus(client, target, {
      refreshModels: true,
    });
    if (
      target !== voicePickerTargetRef.current ||
      target.ownerKey !== settingsVoiceTargetRef.current?.ownerKey
    )
      return false;
    applyVoiceCatalog(status);
    return true;
  };

  const openVoiceModelPicker = useCallback(
    async (scope: 'workspace' | 'user', source: 'command' | 'settings') => {
      // Resolve from the scope being opened, not from `modelSettingScope`: that
      // state is only updated after the catalog load, so reading it here would
      // serve the previously selected scope's workspace catalog.
      const targetForScope = (next: 'workspace' | 'user') =>
        source === 'settings'
          ? resolveSettingsVoiceTarget({
              scope: next,
              secondarySettingsWorkspaceCwd:
                secondarySettingsWorkspaceCwdRef.current,
              mainVoiceTarget: mainVoiceTargetRef.current,
              capabilities,
              ordinaryWorkspaces,
              hasWorkspaceCatalog,
            })
          : mainVoiceTargetRef.current;
      const currentTarget = () => targetForScope(scope);
      const target = currentTarget();
      if (
        !target ||
        !supportsVoiceModelSettings(target, capabilities?.features ?? [])
      ) {
        reportError(
          new Error('Voice model settings are unavailable for this workspace.'),
          t('model.setVoice'),
        );
        return;
      }
      const request = ++voicePickerRequestRef.current;
      pendingVoicePickerSourceRef.current = source;
      pendingVoicePickerScopeRef.current = scope;
      pendingVoicePickerOwnerRef.current = target.ownerKey;
      const intentIsCurrent = () =>
        request === voicePickerRequestRef.current &&
        currentTarget()?.ownerKey === target.ownerKey &&
        supportsVoiceModelSettings(currentTarget(), voiceFeaturesRef.current) &&
        (source === 'settings'
          ? activePanelRef.current === 'settings' &&
            isSettingVisible('voiceModel', settingsPresentationRef.current)
          : activePanelRef.current === null) &&
        mainViewRef.current === 'chat' &&
        modelDialogModeRef.current === null &&
        !showFallbacksDialogRef.current &&
        !showAuthDialogRef.current;
      try {
        const status = await loadVoiceStatus(client, target, {
          refreshModels: true,
        });
        if (!intentIsCurrent()) {
          if (request === voicePickerRequestRef.current) {
            pendingVoicePickerSourceRef.current = undefined;
            pendingVoicePickerScopeRef.current = undefined;
          }
          return;
        }
        pendingVoicePickerSourceRef.current = undefined;
        pendingVoicePickerScopeRef.current = undefined;
        voicePickerSourceRef.current = source;
        voicePickerTargetRef.current = target;
        applyVoiceCatalog(status);
        setModelSettingScope(scope);
        setModelSettingWorkspaceCwd(
          source === 'settings'
            ? secondarySettingsWorkspaceCwdRef.current
            : undefined,
        );
        openVoiceDialog();
      } catch (error) {
        if (!intentIsCurrent()) {
          if (request === voicePickerRequestRef.current) {
            pendingVoicePickerSourceRef.current = undefined;
            pendingVoicePickerScopeRef.current = undefined;
          }
          return;
        }
        pendingVoicePickerSourceRef.current = undefined;
        pendingVoicePickerScopeRef.current = undefined;
        reportError(error, t('model.setVoice'));
      }
    },
    [
      activePanelRef,
      capabilities,
      client,
      hasWorkspaceCatalog,
      mainViewRef,
      modelDialogModeRef,
      openVoiceDialog,
      ordinaryWorkspaces,
      applyVoiceCatalog,
      reportError,
      secondarySettingsWorkspaceCwdRef,
      setModelSettingScope,
      setModelSettingWorkspaceCwd,
      settingsPresentationRef,
      showAuthDialogRef,
      showFallbacksDialogRef,
      t,
    ],
  );

  useEffect(() => {
    const source = pendingVoicePickerSourceRef.current;
    if (!source) return;
    // Resolve from the scope that started the in-flight open, not from
    // `modelSettingScope`: that state only updates after the catalog load, so a
    // User-tab pick opened while `modelSettingScope` is `'workspace'` would
    // otherwise be compared against the secondary workspace and silently dropped.
    const pendingScope = pendingVoicePickerScopeRef.current;
    const expectedTarget =
      source === 'settings' && pendingScope
        ? resolveSettingsVoiceTarget({
            scope: pendingScope,
            secondarySettingsWorkspaceCwd,
            mainVoiceTarget,
            capabilities,
            ordinaryWorkspaces,
            hasWorkspaceCatalog,
          })
        : mainVoiceTarget;
    const expectedSupported = supportsVoiceModelSettings(
      expectedTarget,
      capabilities?.features ?? [],
    );
    if (
      pendingVoicePickerOwnerRef.current !== expectedTarget?.ownerKey ||
      !expectedSupported
    ) {
      voicePickerRequestRef.current++;
      pendingVoicePickerSourceRef.current = undefined;
      pendingVoicePickerScopeRef.current = undefined;
    }
  }, [
    capabilities,
    hasWorkspaceCatalog,
    mainVoiceTarget,
    ordinaryWorkspaces,
    secondarySettingsWorkspaceCwd,
  ]);

  useEffect(() => {
    const source = pendingVoicePickerSourceRef.current;
    const sourceSurfaceIsCurrent =
      source === 'settings' ? activePanel === 'settings' : activePanel === null;
    if (source && !sourceSurfaceIsCurrent) {
      voicePickerRequestRef.current++;
      pendingVoicePickerSourceRef.current = undefined;
      pendingVoicePickerScopeRef.current = undefined;
    }
  }, [activePanel]);

  useEffect(() => {
    if (
      pendingVoicePickerSourceRef.current &&
      (mainView !== 'chat' ||
        modelDialogMode !== null ||
        showFallbacksDialog ||
        showAuthDialog)
    ) {
      voicePickerRequestRef.current++;
      pendingVoicePickerSourceRef.current = undefined;
      pendingVoicePickerScopeRef.current = undefined;
    }
  }, [mainView, modelDialogMode, showAuthDialog, showFallbacksDialog]);

  useEffect(() => {
    const pickerTarget = voicePickerTargetRef.current;
    const expectedTarget =
      voicePickerSourceRef.current === 'settings'
        ? settingsVoiceTarget
        : mainVoiceTarget;
    const expectedSupported =
      voicePickerSourceRef.current === 'settings'
        ? settingsVoiceModelSettingsSupported
        : voiceModelSettingsSupported;
    if (
      modelDialogMode === 'voice' &&
      (pickerTarget?.ownerKey !== expectedTarget?.ownerKey ||
        !expectedSupported ||
        mainView !== 'chat')
    ) {
      closeVoiceDialog();
    }
  }, [
    closeVoiceDialog,
    mainView,
    mainVoiceTarget,
    modelDialogMode,
    settingsVoiceModelSettingsSupported,
    settingsVoiceTarget,
    voiceModelSettingsSupported,
  ]);

  const handleVoiceModelSelect = useCallback(
    (modelId: string) => {
      // Model IDs from the voice picker arrive as bare model IDs (baseModelId),
      // not ACP format. The voice status API supplies the raw model id.
      const bareModelId = extractBareModelId(modelId);
      const expectedTarget =
        voicePickerSourceRef.current === 'settings'
          ? settingsVoiceTargetRef.current
          : mainVoiceTargetRef.current;
      const target = voicePickerTargetRef.current;
      if (!target || target.ownerKey !== expectedTarget?.ownerKey) {
        reportError(
          new Error(
            'The Voice workspace changed before the selection applied.',
          ),
          t('model.setVoice'),
        );
        return;
      }
      void writeVoiceModelForTarget(
        bareModelId,
        modelSettingScope,
        target,
      ).catch((error: unknown) => reportError(error, t('model.setVoice')));
    },
    [modelSettingScope, reportError, t, writeVoiceModelForTarget],
  );

  const cancelPendingSettingsVoicePicker = useCallback(() => {
    if (pendingVoicePickerSourceRef.current === 'settings') {
      voicePickerRequestRef.current++;
      pendingVoicePickerSourceRef.current = undefined;
      pendingVoicePickerScopeRef.current = undefined;
    }
  }, []);

  const isPendingSettingsVoicePicker = useCallback(
    () => pendingVoicePickerSourceRef.current === 'settings',
    [],
  );

  return {
    mainVoiceTargetRef,
    voiceFeaturesRef,
    writeVoiceModelForTarget,
    openVoiceModelPicker,
    reloadVoicePicker,
    handleVoiceModelSelect,
    cancelPendingSettingsVoicePicker,
    isPendingSettingsVoicePicker,
  };
}
