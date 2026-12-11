import { useCallback } from 'react';
import type { DaemonModelConfiguration } from '@qwen-code/sdk/daemon';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { useCwdAttributedLoader } from '../daemon/workspace/hooks/useCwdAttributedLoader';
import { useDaemonResource } from '../daemon/workspace/hooks/useDaemonResource';
import { useWorkspaceEventReload } from '../daemon/workspace/hooks/useWorkspaceEventReload';
import { useDaemonWorkspaceEventSignals } from '../daemon/session/DaemonSessionProvider';

const NO_MODELS: DaemonModelConfiguration[] = [];

export function useModelConfigurations(enabled: boolean, cwd?: string) {
  const { client } = useWorkspace();
  const loader = useCallback(
    async (target?: string) => ({
      ...(await (
        target ? client.workspaceByCwd(target) : client
      ).modelConfigurations()),
      cwd: target,
      client,
    }),
    [client],
  );
  const { load, isCurrentData, isCurrentError } = useCwdAttributedLoader(
    loader,
    cwd,
  );
  const result = useDaemonResource(load, { enabled, autoLoad: enabled });
  const signals = useDaemonWorkspaceEventSignals();
  useWorkspaceEventReload(signals?.settingsVersion, result.reload, enabled);
  // Attribute by the settling request: the resource keeps the previous payload
  // across a failed load, so a retained `data.cwd` cannot identify the error.
  const sameClient = result.data?.client === client;
  const data = isCurrentData() && sameClient ? result.data : undefined;
  const error = isCurrentError() ? result.error : undefined;
  return { ...result, data, error, models: data?.models ?? NO_MODELS };
}

export function useImageModelConfigurations(enabled: boolean, cwd?: string) {
  const { client } = useWorkspace();
  const loader = useCallback(
    async (target?: string) => ({
      ...(await (
        target ? client.workspaceByCwd(target) : client
      ).imageModelConfigurations()),
      cwd: target,
      client,
    }),
    [client],
  );
  const { load, isCurrentData, isCurrentError } = useCwdAttributedLoader(
    loader,
    cwd,
  );
  const result = useDaemonResource(load, { enabled, autoLoad: enabled });
  const sameClient = result.data?.client === client;
  const data = isCurrentData() && sameClient ? result.data : undefined;
  const error = isCurrentError() ? result.error : undefined;
  return { ...result, data, error, models: data?.models ?? NO_MODELS };
}
