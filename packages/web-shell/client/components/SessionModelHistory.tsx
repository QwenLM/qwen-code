import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { HistoryIcon } from 'lucide-react';
import { isSafeModelHistoryName } from '@qwen-code/acp-bridge/modelHistoryDisplayName';
import type { DaemonConnectionState } from '../daemon/session/types';
import { useI18n } from '../i18n';
import type {
  ManagedAgentSessionEvent,
  ManagedModelSelection,
} from './managed/managed-agent-provider';
import { Button } from './ui/button';

const ModelHistoryPickerContext = createContext<{
  busy?: boolean;
  dismiss?: () => void;
  onInteract?: () => void;
  placement?: 'popover' | 'sheet';
}>({});

export function ModelHistoryPickerSlot({
  placement,
  busy,
  dismiss,
  onInteract,
  children,
}: {
  placement: 'popover' | 'sheet';
  busy?: boolean;
  dismiss?: () => void;
  onInteract?: () => void;
  children?: ReactNode;
}) {
  const value = useMemo(
    () => ({ placement, busy, dismiss, onInteract }),
    [placement, busy, dismiss, onInteract],
  );
  if (!children) return null;
  return (
    <ModelHistoryPickerContext.Provider value={value}>
      {children}
    </ModelHistoryPickerContext.Provider>
  );
}

export function useObservedManagedModelSelections(
  scopeKey: string | undefined,
  selection?: ManagedModelSelection,
): readonly ManagedModelSelection[] {
  const [state, setState] = useState<{
    scopeKey: string | undefined;
    items: ManagedModelSelection[];
  }>({ scopeKey, items: [] });
  useEffect(() => {
    if (!scopeKey) {
      setState((old) =>
        old.scopeKey === undefined && old.items.length === 0
          ? old
          : { scopeKey: undefined, items: [] },
      );
      return;
    }
    setState((old) => {
      const base = old.scopeKey === scopeKey ? old.items : [];
      if (!selection?.modelId) {
        return old.scopeKey === scopeKey ? old : { scopeKey, items: [] };
      }
      if (base[base.length - 1]?.revision === selection.revision) {
        return old.scopeKey === scopeKey ? old : { scopeKey, items: base };
      }
      return { scopeKey, items: [...base.slice(-19), selection] };
    });
  }, [scopeKey, selection]);
  return state.scopeKey === scopeKey ? state.items : [];
}

type Entry = { id?: string; at?: number };
type Controls = { disabled?: boolean; onBack: (id: string) => unknown };

function SessionModelHistory({
  rows,
  models,
  disabled,
  softDisabled = false,
  onBack,
}: Controls & {
  rows: Entry[];
  models: readonly { id: string; label?: string }[];
  softDisabled?: boolean;
}) {
  const { t } = useI18n();
  const picker = useContext(ModelHistoryPickerContext);
  const [open, setOpen] = useState(false);
  const previous = rows[rows.length - 2];
  const current = rows[rows.length - 1];
  if (!previous || !current) return null;
  const target = previous.id;
  const available =
    target &&
    target !== current.id &&
    models.filter((model) => model.id === target).length === 1;
  const backBlocked = Boolean(disabled) || Boolean(picker.busy) || !available;
  const keepFocusable = softDisabled || Boolean(picker.busy);
  const names = rows.map(({ id }) => {
    const matches = id
      ? models.filter((model) => model.id === id)
      : ([] as { id: string; label?: string }[]);
    const label = matches.length === 1 ? matches[0].label?.trim() : undefined;
    return label && isSafeModelHistoryName(label) ? label : t('model.unknown');
  });
  const labels = rows.map(({ id }, index) => {
    const name = names[index];
    const peers = [
      ...new Set(rows.filter((_, i) => names[i] === name).map((row) => row.id)),
    ];
    return peers.length > 1 ? `${name} #${peers.indexOf(id) + 1}` : name;
  });
  const summary = labels.slice(-2).join(' → ');
  const containerClassName =
    picker.placement === 'sheet'
      ? 'mx-3 mt-1 shrink-0 border-t border-border pt-1.5 text-xs text-muted-foreground'
      : picker.placement === 'popover'
        ? 'mt-1.5 w-0 min-w-full shrink-0 border-t border-border pt-1.5 text-xs text-muted-foreground'
        : 'min-w-0 text-xs text-muted-foreground';
  return (
    <div
      className={containerClassName}
      data-vaul-no-drag={picker.placement === 'sheet' ? '' : undefined}
      data-testid="session-model-history"
      onPointerEnter={picker.onInteract}
      onFocusCapture={picker.onInteract}
    >
      <div className="flex min-w-0 items-center justify-between gap-1">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 min-w-0 shrink justify-start px-1.5"
          aria-label={`${t('model.history')}: ${summary}`}
          aria-expanded={open}
          onClick={() => {
            picker.onInteract?.();
            setOpen(!open);
          }}
        >
          <HistoryIcon aria-hidden="true" />
          <bdi dir="ltr" className="min-w-0 truncate">
            {summary}
          </bdi>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 shrink-0 px-2 aria-disabled:opacity-50"
          disabled={backBlocked && !keepFocusable}
          aria-disabled={backBlocked || undefined}
          title={available ? t('model.backHint') : undefined}
          onClick={() => {
            if (backBlocked || !target) return;
            if (onBack(target) !== false) picker.dismiss?.();
          }}
        >
          {available ? t('model.back') : t('model.historyUnavailable')}
        </Button>
      </div>
      {open && (
        <ol
          className={
            picker.placement === 'sheet'
              ? 'mt-1 max-h-[min(14dvh,112px)] overflow-y-auto px-1.5'
              : 'mt-1 max-h-[min(20dvh,160px)] overflow-y-auto px-1.5'
          }
          aria-label={t('model.history')}
        >
          {rows
            .map(({ at, id }, i) => (
              <li className="flex items-baseline justify-between gap-2" key={i}>
                <bdi className="break-all">
                  {labels[i]}
                  {models.filter((model) => model.id === id).length !== 1 &&
                    ` · ${t('model.historyUnavailable')}`}
                </bdi>
                {at !== undefined && Number.isFinite(at) && (
                  <time className="shrink-0 tabular-nums">
                    {new Date(at).toLocaleString()}
                  </time>
                )}
              </li>
            ))
            .reverse()}
        </ol>
      )}
    </div>
  );
}

type DaemonModelHistoryConnection = Pick<
  DaemonConnectionState,
  'status' | 'sessionId' | 'currentModel' | 'context'
>;

function parseDaemonModelHistoryRows(
  connection: DaemonModelHistoryConnection,
  keepStaleTail: boolean,
): { rows: Entry[]; tailMatches: boolean } | undefined {
  const { context, sessionId, currentModel } = connection;
  if (
    !sessionId ||
    !context ||
    context.sessionId !== sessionId ||
    !currentModel
  )
    return undefined;
  const state = context.state.models as
    | { _meta?: { modelHistory?: unknown } }
    | undefined;
  const history = state?._meta?.modelHistory;
  if (!Array.isArray(history) || history.length < 2) return undefined;
  const rows: Entry[] = [];
  for (const item of history.slice(-20)) {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      return undefined;
    const { id, at } = item as Record<string, unknown>;
    rows.push({
      id: typeof id === 'string' ? id : undefined,
      at: typeof at === 'string' ? Date.parse(at) : undefined,
    });
  }
  const tailMatches = rows[rows.length - 1]?.id === currentModel;
  if (!tailMatches && !keepStaleTail) return undefined;
  return { rows, tailMatches };
}

export function DaemonModelHistory({
  connection,
  models,
  keepStaleTail = false,
  ...controls
}: Controls & {
  connection: DaemonModelHistoryConnection;
  models: readonly { id: string; label?: string }[];
  keepStaleTail?: boolean;
}) {
  const parsed = parseDaemonModelHistoryRows(connection, keepStaleTail);
  if (!parsed) return null;
  return (
    <SessionModelHistory
      {...controls}
      disabled={
        Boolean(controls.disabled) ||
        connection.status !== 'connected' ||
        !parsed.tailMatches
      }
      softDisabled={keepStaleTail}
      models={models}
      rows={parsed.rows}
    />
  );
}

export function useDaemonModelHistoryElement({
  sessionKey,
  connection,
  connectionRef,
  models,
  keepStaleTail,
  disabled,
  onSelectModel,
}: {
  sessionKey: string | undefined;
  connection: DaemonConnectionState;
  connectionRef: { current: DaemonConnectionState };
  models: readonly { id: string; label?: string }[];
  keepStaleTail: boolean;
  disabled: boolean;
  onSelectModel: (id: string, sessionOnly: true) => unknown;
}): ReactNode {
  const { status, sessionId, currentModel, context } = connection;
  const contextSessionId = context?.sessionId;
  const contextModels = context?.state.models;
  return useMemo(() => {
    if (!sessionKey || !sessionId || !contextSessionId) return undefined;
    const slice: DaemonModelHistoryConnection = {
      status,
      sessionId,
      currentModel,
      context: {
        v: 1,
        sessionId: contextSessionId,
        workspaceCwd: '',
        state: { models: contextModels },
      },
    };
    if (!parseDaemonModelHistoryRows(slice, keepStaleTail)) return undefined;
    return (
      <DaemonModelHistory
        key={sessionKey}
        connection={slice}
        models={models}
        keepStaleTail={keepStaleTail}
        disabled={disabled}
        onBack={(id) => {
          const live = connectionRef.current;
          if (
            live.status !== 'connected' ||
            live.sessionId !== sessionId ||
            live.currentModel !== currentModel ||
            live.context?.sessionId !== contextSessionId ||
            live.context?.state.models !== contextModels
          ) {
            return false;
          }
          return onSelectModel(id, true);
        }}
      />
    );
  }, [
    sessionKey,
    status,
    sessionId,
    currentModel,
    contextSessionId,
    contextModels,
    models,
    keepStaleTail,
    disabled,
    connectionRef,
    onSelectModel,
  ]);
}

function buildManagedModelHistoryRows(
  sessionId: string,
  observed: readonly ManagedModelSelection[],
  events: readonly ManagedAgentSessionEvent[],
  selection?: ManagedModelSelection,
): Entry[] {
  if (!selection?.modelId) return [];
  const revisions = new Map<number, Entry>();
  for (const { modelId, revision } of observed)
    revisions.set(revision, { id: modelId });
  for (const event of events) {
    if (event.sessionId !== sessionId || event.type !== 'context_changed')
      continue;
    const data = event.data as Record<string, unknown> | undefined;
    const revision = data?.['revision'];
    const id = data?.['modelId'];
    if (
      data?.['modelChanged'] === true &&
      typeof revision === 'number' &&
      revision <= selection.revision &&
      revision > selection.revision - 20 &&
      typeof id === 'string'
    )
      revisions.set(revision, { id, at: event.at });
  }
  if (!revisions.has(selection.revision)) {
    revisions.set(selection.revision, { id: selection.modelId });
  }
  if (revisions.get(selection.revision)?.id !== selection.modelId) return [];
  const rows: Entry[] = [];
  for (let i = selection.revision; i >= 0 && i > selection.revision - 20; i--) {
    const row = revisions.get(i);
    if (!row) break;
    if (rows[0]?.id !== row.id) rows.unshift(row);
  }
  return rows;
}

export function ManagedModelHistory({
  sessionId,
  events,
  selection,
  observed: observedProp,
  models,
  softDisabled = false,
  ...controls
}: Controls & {
  sessionId: string;
  events: readonly ManagedAgentSessionEvent[];
  selection?: ManagedModelSelection;
  observed?: readonly ManagedModelSelection[];
  models?: readonly { modelId: string; label: string }[];
  softDisabled?: boolean;
}) {
  const localObserved = useObservedManagedModelSelections(
    observedProp ? undefined : sessionId,
    observedProp ? undefined : selection,
  );
  const observed = observedProp ?? localObserved;
  const rows = useMemo(
    () => buildManagedModelHistoryRows(sessionId, observed, events, selection),
    [sessionId, observed, events, selection],
  );
  if (!models || rows.length < 2) return null;
  return (
    <SessionModelHistory
      {...controls}
      softDisabled={softDisabled}
      rows={rows}
      models={models.map(({ modelId, label }) => ({ id: modelId, label }))}
    />
  );
}

export function useManagedModelHistoryElement({
  scopeKey,
  sessionId,
  supported,
  events,
  selection,
  models,
  softDisabled,
  disabled,
  onBack,
}: {
  scopeKey: string | undefined;
  sessionId: string | undefined;
  supported: boolean;
  events: readonly ManagedAgentSessionEvent[];
  selection?: ManagedModelSelection;
  models?: readonly { modelId: string; label: string }[];
  softDisabled: boolean;
  disabled: boolean;
  onBack: (id: string) => unknown;
}): ReactNode {
  const observed = useObservedManagedModelSelections(scopeKey, selection);
  const rows = useMemo(
    () =>
      sessionId && supported
        ? buildManagedModelHistoryRows(sessionId, observed, events, selection)
        : [],
    [sessionId, supported, observed, events, selection],
  );
  if (!scopeKey || !sessionId || !supported || !models || rows.length < 2) {
    return undefined;
  }
  return (
    <ManagedModelHistory
      key={scopeKey}
      sessionId={sessionId}
      events={events}
      selection={selection}
      observed={observed}
      models={models}
      softDisabled={softDisabled}
      disabled={disabled}
      onBack={onBack}
    />
  );
}
