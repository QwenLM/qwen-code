/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import type {
  DaemonClient,
  DaemonSettingUpdateResult,
} from '@qwen-code/sdk/daemon';
import {
  qualifiedWorkspaceClient,
  unsetTargetedModelSetting,
  type VoiceWorkspaceTarget,
} from './voice-workspace-target';

type Scope = 'workspace' | 'user';
type RoutedModelWriteKey =
  | 'visionModel'
  | 'visionBridgeTimeoutMs'
  | 'videoModel'
  | 'imageModel'
  | 'fastModel'
  | 'compactionModel';
type RevisionSetter = (update: (revision: number) => number) => void;
type WorkspaceRevisionSetter = (
  update: (revisions: Record<string, number>) => Record<string, number>,
) => void;

/**
 * Owns the voice revision bump and routed model setting writes/resets so the
 * settings panel mutates overrides on the workspace that owns them.
 */
export function useVoiceModelSettingReset(params: {
  client: DaemonClient;
  target: VoiceWorkspaceTarget | null | undefined;
  features: readonly string[];
  sessionIsStandalone: boolean;
  setWorkspaceSetting: (
    scope: Scope,
    key: string,
    value: unknown,
  ) => Promise<DaemonSettingUpdateResult>;
  unsetWorkspaceSetting: (
    scope: Scope,
    key: string,
  ) => Promise<DaemonSettingUpdateResult>;
  setVoiceUserRevision: RevisionSetter;
  setVoiceWorkspaceRevisions: WorkspaceRevisionSetter;
  isVisionBridgeSetting: (key: string) => boolean;
  unavailableMessage: string;
}): {
  bumpVoiceRevision: (
    target: VoiceWorkspaceTarget | null | undefined,
    scope: Scope,
  ) => void;
  writeModelSetting: (
    scope: Scope,
    key: RoutedModelWriteKey,
    value: unknown,
  ) => Promise<DaemonSettingUpdateResult>;
  setValue: (
    scope: Scope,
    key: string,
    value: unknown,
  ) => Promise<DaemonSettingUpdateResult>;
  unsetValue: (scope: Scope, key: string) => Promise<DaemonSettingUpdateResult>;
} {
  const {
    client,
    target,
    features,
    sessionIsStandalone,
    setWorkspaceSetting,
    unsetWorkspaceSetting,
    setVoiceUserRevision,
    setVoiceWorkspaceRevisions,
    isVisionBridgeSetting,
    unavailableMessage,
  } = params;

  const writeModelSetting = useCallback(
    async (scope: Scope, key: RoutedModelWriteKey, value: unknown) => {
      if (
        scope === 'user' ||
        target?.route === 'legacy-primary' ||
        // Standalone Settings exposes the primary's workspace model picker.
        (sessionIsStandalone &&
          (key === 'visionModel' ||
            key === 'imageModel' ||
            key === 'videoModel' ||
            key === 'fastModel' ||
            key === 'compactionModel'))
      ) {
        return setWorkspaceSetting(scope, key, value);
      }
      const scopedClient = target && qualifiedWorkspaceClient(client, target);
      if (!scopedClient) throw new Error(unavailableMessage);
      return scopedClient.setWorkspaceSetting('workspace', key, value);
    },
    [
      client,
      sessionIsStandalone,
      setWorkspaceSetting,
      target,
      unavailableMessage,
    ],
  );

  const setValue = useCallback(
    (scope: Scope, key: string, value: unknown) =>
      isVisionBridgeSetting(key) ||
      key === 'imageModel' ||
      key === 'videoModel' ||
      key === 'fastModel' ||
      key === 'compactionModel'
        ? writeModelSetting(scope, key as RoutedModelWriteKey, value)
        : setWorkspaceSetting(scope, key, value),
    [isVisionBridgeSetting, setWorkspaceSetting, writeModelSetting],
  );

  const bumpVoiceRevision = useCallback(
    (next: VoiceWorkspaceTarget | null | undefined, scope: Scope) => {
      if (!next) return;
      if (scope === 'user') {
        setVoiceUserRevision((revision) => revision + 1);
        return;
      }
      setVoiceWorkspaceRevisions((revisions) => ({
        ...revisions,
        [next.workspaceKey]: (revisions[next.workspaceKey] ?? 0) + 1,
      }));
    },
    [setVoiceUserRevision, setVoiceWorkspaceRevisions],
  );

  const unsetValue = useCallback(
    (scope: Scope, key: string) =>
      isVisionBridgeSetting(key) ||
      key === 'imageModel' ||
      key === 'videoModel' ||
      key === 'fastModel' ||
      key === 'compactionModel' ||
      key === 'voiceModel'
        ? unsetTargetedModelSetting({
            client,
            target,
            features,
            sessionIsStandalone,
            scope,
            key: key as RoutedModelWriteKey | 'voiceModel',
            unsetWorkspaceSetting,
            bumpVoiceRevision,
            unavailableMessage,
          })
        : unsetWorkspaceSetting(scope, key),
    [
      bumpVoiceRevision,
      client,
      features,
      isVisionBridgeSetting,
      sessionIsStandalone,
      target,
      unavailableMessage,
      unsetWorkspaceSetting,
    ],
  );

  return { bumpVoiceRevision, writeModelSetting, setValue, unsetValue };
}
