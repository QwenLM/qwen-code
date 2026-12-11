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
  unsetTargetedModelSetting,
  type VoiceWorkspaceTarget,
} from './voice-workspace-target';

type Scope = 'workspace' | 'user';
type RevisionSetter = (update: (revision: number) => number) => void;
type WorkspaceRevisionSetter = (
  update: (revisions: Record<string, number>) => Record<string, number>,
) => void;

/**
 * Owns the voice revision bump and the routed override reset so the settings
 * panel can clear model overrides on the workspace that owns them.
 */
export function useVoiceModelSettingReset(params: {
  client: DaemonClient;
  target: VoiceWorkspaceTarget | null | undefined;
  features: readonly string[];
  sessionIsStandalone: boolean;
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
  unsetValue: (scope: Scope, key: string) => Promise<DaemonSettingUpdateResult>;
} {
  const {
    client,
    target,
    features,
    sessionIsStandalone,
    unsetWorkspaceSetting,
    setVoiceUserRevision,
    setVoiceWorkspaceRevisions,
    isVisionBridgeSetting,
    unavailableMessage,
  } = params;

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
      isVisionBridgeSetting(key) || key === 'imageModel' || key === 'voiceModel'
        ? unsetTargetedModelSetting({
            client,
            target,
            features,
            sessionIsStandalone,
            scope,
            key: key as
              | 'visionModel'
              | 'visionBridgeTimeoutMs'
              | 'imageModel'
              | 'voiceModel',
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

  return { bumpVoiceRevision, unsetValue };
}
