import { useEffect, useMemo, type ReactNode } from 'react';
import type { DaemonSettingDescriptor } from '@qwen-code/sdk/daemon';
import { useSettings } from '@qwen-code/web-shell/daemon-react-sdk';
import type { SettingsMessageSettingsState } from '../components/messages/SettingsMessage';
import type { UseLiveVoiceSetupResult } from '../live/useLiveVoiceSetup';
import type { SecondarySettingsSnapshot } from './model-setting-target';

const NO_SETTINGS: DaemonSettingDescriptor[] = [];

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
  // Key on the payload's own array, not on a value the hook derives per render:
  // a fresh array (or a fresh status wrapper) while loading would republish the
  // snapshot, re-render the host, and mint another one — an unbounded loop.
  // Memoizing the snapshot also makes a republish idempotent, so a host that
  // passes an inline callback cannot loop either.
  const settings = state.status?.settings ?? NO_SETTINGS;
  const snapshot = useMemo(
    () => ({ workspaceCwd, settings }),
    [settings, workspaceCwd],
  );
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
