import { useCallback } from 'react';
import type { DaemonModelConfiguration } from '@qwen-code/sdk/daemon';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { useDaemonResource } from '../daemon/workspace/hooks/useDaemonResource';
import { useWorkspaceEventReload } from '../daemon/workspace/hooks/useWorkspaceEventReload';
import { useDaemonWorkspaceEventSignals } from '../daemon/session/DaemonSessionProvider';

const NO_MODELS: DaemonModelConfiguration[] = [];

export function useModelConfigurations(enabled: boolean, cwd?: string) {
  const { client } = useWorkspace();
  const load = useCallback(
    async () => ({
      ...(await (
        cwd ? client.workspaceByCwd(cwd) : client
      ).modelConfigurations()),
      cwd,
      client,
    }),
    [client, cwd],
  );
  const result = useDaemonResource(load, { enabled, autoLoad: enabled });
  const signals = useDaemonWorkspaceEventSignals();
  useWorkspaceEventReload(signals?.settingsVersion, result.reload, enabled);
  const data =
    result.data && result.data.cwd === cwd && result.data.client === client
      ? result.data
      : undefined;
  const error =
    result.data && result.data.cwd !== cwd ? undefined : result.error;
  return { ...result, data, error, models: data?.models ?? NO_MODELS };
}

export function useImageModelConfigurations(enabled: boolean, cwd?: string) {
  const { client } = useWorkspace();
  const load = useCallback(
    async () => ({
      ...(await (
        cwd ? client.workspaceByCwd(cwd) : client
      ).imageModelConfigurations()),
      cwd,
      client,
    }),
    [client, cwd],
  );
  const result = useDaemonResource(load, { enabled, autoLoad: enabled });
  const data =
    result.data && result.data.cwd === cwd && result.data.client === client
      ? result.data
      : undefined;
  const error =
    result.data && result.data.cwd !== cwd ? undefined : result.error;
  return { ...result, data, error, models: data?.models ?? NO_MODELS };
}
