import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ComponentType,
  type ReactNode,
  type RefObject,
} from 'react';
import { isShellResultDisplay } from '../../../utils/shell-result-display';
import type { ACPToolCall } from '../../../adapters/types';
import type { TurnOutputOpenRequest } from '../../artifacts/TurnOutputs';
import { isActiveToolStatus } from '../toolFormatting';
import { useI18n } from '../../../i18n';
import { TrajectoryLink } from '../../../trajectory/TrajectoryLink';
import styles from './ToolChrome.module.css';

export interface ToolDetailsActionProps {
  tool: ACPToolCall;
  groupSummary?: RefObject<HTMLElement | null>;
  grouped?: boolean;
  target: { callId: string; records?: readonly string[] };
  onTurnOutputOpen?: (request: TurnOutputOpenRequest) => void;
}

export const ToolTurnContext = createContext<string | null>(null);

export const ToolDetailsActionContext = createContext<
  | {
      owner: string;
      workspaceCwd?: string;
      collapsedTurns: Map<string, HTMLElement>;
      Action: ComponentType<ToolDetailsActionProps>;
    }
  | undefined
>(undefined);

export const useCollapsedTurnRef =
  import.meta.env.MODE === 'transcript'
    ? () => undefined
    : function useInteractiveTurnRef(turnId: string) {
        const scope = useContext(ToolDetailsActionContext);
        const register = useCallback(
          (node: HTMLDivElement | null) => {
            if (node) scope?.collapsedTurns.set(turnId, node);
            else scope?.collapsedTurns.delete(turnId);
          },
          [scope, turnId],
        );
        return scope ? register : undefined;
      };

export function ToolRowActions({
  tool,
  sourceRecordIds,
  groupSummary,
  grouped,
  onTurnOutputOpen,
}: Omit<ToolDetailsActionProps, 'target'> & {
  sourceRecordIds?: readonly string[];
}) {
  const scope = useContext(ToolDetailsActionContext);
  const loader = useContext(ToolDetailsContext);
  const target = {
    callId: tool.toolCallId?.trim() || tool.callId,
    records: tool.sourceRecordIds ?? sourceRecordIds,
  };
  return (
    <>
      {!grouped && (
        <TrajectoryLink target={target} className={styles.trajectoryLink} />
      )}
      {scope && !loader && (
        <scope.Action
          key={JSON.stringify([scope.owner, tool.callId, tool.toolName])}
          tool={tool}
          groupSummary={groupSummary}
          grouped={grouped}
          target={target}
          onTurnOutputOpen={onTurnOutputOpen}
        />
      )}
    </>
  );
}

export type ToolDetailsNote =
  | 'input_too_large'
  | 'result_unavailable'
  | 'media_omitted';

export type LoadedToolDetails = Pick<ACPToolCall, 'args' | 'rawOutput'> & {
  notes?: readonly ToolDetailsNote[];
};

const NO_NOTES: readonly ToolDetailsNote[] = [];

export type ToolDetailsLoader = (
  callId: string,
  signal: AbortSignal,
) => Promise<LoadedToolDetails>;

export const ToolDetailsContext = createContext<ToolDetailsLoader | undefined>(
  undefined,
);

type CachedToolDetails = {
  status: ACPToolCall['status'];
  revision?: number;
  details: LoadedToolDetails;
};

const detailCache = new WeakMap<
  ToolDetailsLoader,
  Map<string, CachedToolDetails>
>();

function cachedDetails(
  load: ToolDetailsLoader | undefined,
  callId: string,
  status: ACPToolCall['status'],
  revision?: number,
): CachedToolDetails | undefined {
  const entry = load ? detailCache.get(load)?.get(callId) : undefined;
  return entry && entry.status === status && entry.revision === revision
    ? entry
    : undefined;
}

export function useToolDetails(tool: ACPToolCall, expanded: boolean) {
  const load = useContext(ToolDetailsContext);
  const [settled, setSettled] = useState<{
    load: ToolDetailsLoader;
    callId: string;
    status: ACPToolCall['status'];
    revision?: number;
  }>();
  const {
    callId,
    status,
    args,
    rawOutput,
    toolDetailsRevision: revision,
  } = tool;
  const cached = cachedDetails(load, callId, status, revision);
  const details = cached?.details;
  const needed =
    Boolean(load) &&
    expanded &&
    !isActiveToolStatus(status) &&
    (args === undefined || rawOutput === undefined);
  useEffect(() => {
    if (!expanded) {
      setSettled(undefined);
      return;
    }
    if (
      !load ||
      !needed ||
      cachedDetails(load, callId, status, revision) !== undefined
    )
      return;
    const abort = new AbortController();
    const identity = { load, callId, status, revision };
    void load(callId, abort.signal)
      .then((result) => {
        if (abort.signal.aborted) return;
        let entries = detailCache.get(load);
        if (!entries) detailCache.set(load, (entries = new Map()));
        entries.set(callId, { status, revision, details: result });
        setSettled(identity);
      })
      .catch(() => {
        if (!abort.signal.aborted) setSettled(identity);
      });
    return () => abort.abort();
  }, [load, expanded, needed, callId, status, revision]);
  const isSettled =
    cached !== undefined ||
    (settled !== undefined &&
      settled.load === load &&
      settled.callId === callId &&
      settled.status === status &&
      settled.revision === revision);
  return {
    tool: details
      ? {
          ...tool,
          args: args ?? details.args,
          rawOutput: isShellResultDisplay(details.rawOutput)
            ? details.rawOutput
            : (rawOutput ?? details.rawOutput),
        }
      : tool,
    notes: details?.notes ?? NO_NOTES,
    loading: needed && !isSettled,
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
