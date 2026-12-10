import { useEffect, type ReactNode } from 'react';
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
  const state = useSettings({ workspaceCwd, autoLoad: true, enabled: true });
  useEffect(() => {
    reloadRef.current = state.reload;
    return () => {
      reloadRef.current = undefined;
    };
  }, [reloadRef, state.reload]);
  useEffect(() => {
    onSettingsChange({ workspaceCwd, settings: state.settings });
  }, [onSettingsChange, state.settings, workspaceCwd]);
  useEffect(
    () => () => {
      onSettingsChange(undefined);
    },
    [onSettingsChange],
  );
  return <>{render({ ...state, liveSetup })}</>;
}
