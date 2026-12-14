import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import { isShellResultDisplay } from '../../../utils/shell-result-display';
import type { ACPToolCall } from '../../../adapters/types';
import { isActiveToolStatus } from '../toolFormatting';
import { useI18n } from '../../../i18n';

export type ToolDetailsNote =
  | 'input_too_large'
  | 'result_unavailable'
  | 'media_omitted';

export type LoadedToolDetails = Pick<ACPToolCall, 'args' | 'rawOutput'> & {
  notes?: readonly ToolDetailsNote[];
};

export type ToolDetailsLoader = (
  callId: string,
  signal: AbortSignal,
) => Promise<LoadedToolDetails>;

export const ToolDetailsContext = createContext<ToolDetailsLoader | undefined>(
  undefined,
);

export function useToolDetails(tool: ACPToolCall, expanded: boolean) {
  const load = useContext(ToolDetailsContext);
  const [loaded, setLoaded] = useState<{
    load: ToolDetailsLoader;
    callId: string;
    status: ACPToolCall['status'];
    revision?: number;
    details?: LoadedToolDetails;
  }>();
  const {
    callId,
    status,
    args,
    rawOutput,
    toolDetailsRevision: revision,
  } = tool;
  const needed =
    Boolean(load) &&
    expanded &&
    !isActiveToolStatus(status) &&
    (args === undefined || rawOutput === undefined);
  useEffect(() => {
    if (
      !load ||
      !expanded ||
      isActiveToolStatus(status) ||
      (args !== undefined && rawOutput !== undefined)
    )
      return;
    const abort = new AbortController();
    const identity = { load, callId, status, revision };
    void load(callId, abort.signal)
      .then((details) => {
        if (!abort.signal.aborted) setLoaded({ ...identity, details });
      })
      .catch(() => {
        if (!abort.signal.aborted) setLoaded({ ...identity });
      });
    return () => abort.abort();
  }, [load, expanded, callId, status, args, rawOutput, revision]);
  const current =
    loaded &&
    loaded.load === load &&
    loaded.callId === callId &&
    loaded.status === status &&
    loaded.revision === revision
      ? loaded
      : undefined;
  return {
    tool: current?.details
      ? {
          ...tool,
          args: args ?? current.details.args,
          rawOutput: isShellResultDisplay(current.details.rawOutput)
            ? current.details.rawOutput
            : (rawOutput ?? current.details.rawOutput),
        }
      : tool,
    notes: current?.details?.notes ?? [],
    loading: needed && current === undefined,
  };
}

export function ToolDetails({
  tool,
  enabled,
  children,
}: {
  tool: ACPToolCall;
  enabled: boolean;
  children: (tool: ACPToolCall, notes: readonly ToolDetailsNote[]) => ReactNode;
}) {
  const { t } = useI18n();
  const detail = useToolDetails(tool, enabled);
  if (detail.loading) return <p role="status">{t('managed.loading')}</p>;
  return <>{children(detail.tool, detail.notes)}</>;
}
