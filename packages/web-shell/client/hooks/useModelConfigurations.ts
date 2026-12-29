import { useCallback } from 'react';
import type { DaemonModelConfiguration } from '@qwen-code/sdk/daemon';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { useCwdAttributedLoader } from '../daemon/workspace/hooks/useCwdAttributedLoader';
import { useDaemonResource } from '../daemon/workspace/hooks/useDaemonResource';
import { useWorkspaceEventReload } from '../daemon/workspace/hooks/useWorkspaceEventReload';
import { useDaemonWorkspaceEventSignals } from '../daemon/session/DaemonSessionProvider';

const NO_MODELS: DaemonModelConfiguration[] = [];

export function useModelConfigurations(
  enabled: boolean,
  cwd?: string,
  scene?: 'video',
) {
  const { client } = useWorkspace();
  const loader = useCallback(
    (target?: string) => {
      const owner = target ? client.workspaceByCwd(target) : client;
      return scene
        ? owner.modelConfigurations(scene)
        : owner.modelConfigurations();
    },
    [client, scene],
  );
  const { load, isCurrentData, isCurrentError } = useCwdAttributedLoader(
    loader,
    cwd,
  );
  const result = useDaemonResource(load, { enabled, autoLoad: enabled });
  const signals = useDaemonWorkspaceEventSignals();
  useWorkspaceEventReload(
    signals?.settingsVersion,
    result.reload,
    enabled,
    enabled,
  );
  // Attribute by the settling client-bound loader: the resource keeps the
  // previous payload and error across client and workspace swaps.
  const data = isCurrentData() ? result.data : undefined;
  const error = isCurrentError() ? result.error : undefined;
  return { ...result, data, error, models: data?.models ?? NO_MODELS };
}

export function useImageModelConfigurations(enabled: boolean, cwd?: string) {
  const { client } = useWorkspace();
  const loader = useCallback(
    (target?: string) =>
      (target
        ? client.workspaceByCwd(target)
        : client
      ).imageModelConfigurations(),
    [client],
  );
  const { load, isCurrentData, isCurrentError } = useCwdAttributedLoader(
    loader,
    cwd,
  );
  const result = useDaemonResource(load, { enabled, autoLoad: enabled });
  const data = isCurrentData() ? result.data : undefined;
  const error = isCurrentError() ? result.error : undefined;
  return { ...result, data, error, models: data?.models ?? NO_MODELS };
}
