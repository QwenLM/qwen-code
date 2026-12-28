/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, type ReactNode } from 'react';
import { useSettings } from '@qwen-code/web-shell/daemon-react-sdk';
import type { SettingsMessageSettingsState } from '../components/messages/SettingsMessage';
import type { UseLiveVoiceSetupResult } from '../live/useLiveVoiceSetup';
import type { SecondarySettingsSnapshot } from './model-setting-target';

export function SecondaryWorkspaceSettingsBridge({
  workspaceCwd,
  reloadRef,
  liveSetup,
  onSettingsChange,
  render,
}: {
  workspaceCwd: string;
  reloadRef: { current: (() => Promise<unknown>) | undefined };
  liveSetup?: UseLiveVoiceSetupResult;
  onSettingsChange: (snapshot: SecondarySettingsSnapshot | undefined) => void;
  render: (state: SettingsMessageSettingsState) => ReactNode;
}) {
  // Key the inner component on workspaceCwd so a prop change unmounts the old
  // resource instead of publishing the previous workspace's settings under the
  // new cwd while the new load is still pending.
  return (
    <SecondaryWorkspaceSettingsBridgeInner
      key={workspaceCwd}
      workspaceCwd={workspaceCwd}
      reloadRef={reloadRef}
      liveSetup={liveSetup}
      onSettingsChange={onSettingsChange}
      render={render}
    />
  );
}

function SecondaryWorkspaceSettingsBridgeInner({
  workspaceCwd,
  reloadRef,
  liveSetup,
  onSettingsChange,
  render,
}: {
  workspaceCwd: string;
  reloadRef: { current: (() => Promise<unknown>) | undefined };
  liveSetup?: UseLiveVoiceSetupResult;
  onSettingsChange: (snapshot: SecondarySettingsSnapshot | undefined) => void;
  render: (state: SettingsMessageSettingsState) => ReactNode;
}) {
  const state = useSettings({ workspaceCwd, autoLoad: true, enabled: true });
  useEffect(() => {
    reloadRef.current = state.reload;
    return () => {
      reloadRef.current = undefined;
    };
  }, [reloadRef, state.reload]);
  const settings = state.status?.settings ?? [];
  // Compare contents, not array identity: a hook that derives a fresh
  // status.settings array per render must not drive an unbounded publish loop.
  const signature = JSON.stringify(settings);
  const snapshotRef = useRef<SecondarySettingsSnapshot | undefined>(undefined);
  const signatureRef = useRef<string | undefined>(undefined);
  if (
    signatureRef.current !== signature ||
    snapshotRef.current?.workspaceCwd !== workspaceCwd
  ) {
    signatureRef.current = signature;
    snapshotRef.current = { workspaceCwd, settings };
  }
  const snapshot = snapshotRef.current;
  useEffect(() => {
    onSettingsChange(snapshot);
  }, [onSettingsChange, snapshot]);
  useEffect(
    () => () => {
      onSettingsChange(undefined);
    },
    [onSettingsChange],
  );
  return <>{render({ ...state, liveSetup })}</>;
}
