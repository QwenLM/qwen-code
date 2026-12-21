import { useEffect, useMemo, useState } from 'react';
import { HistoryIcon } from 'lucide-react';
import { isSafeModelHistoryName } from '@qwen-code/acp-bridge/modelHistoryDisplayName';
import type { DaemonConnectionState } from '../daemon/session/types';
import { useI18n } from '../i18n';
import type {
  ManagedAgentSessionEvent,
  ManagedModelSelection,
} from './managed/managed-agent-provider';
import { Button } from './ui/button';

type Entry = { id?: string; at?: number };
type Controls = { disabled?: boolean; onBack: (id: string) => void };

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
  const [open, setOpen] = useState(false);
  const previous = rows[rows.length - 2];
  const current = rows[rows.length - 1];
  if (!previous || !current) return null;
  const target = previous.id;
  const available =
    target &&
    target !== current.id &&
    models.filter((model) => model.id === target).length === 1;
  const backBlocked = Boolean(disabled) || !available;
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
  return (
    <div
      className="min-w-0 text-xs text-muted-foreground"
      data-testid="session-model-history"
    >
      <div className="flex min-w-0 items-center justify-center gap-1">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 min-w-0 shrink"
          aria-label={`${t('model.history')}: ${summary}`}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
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
          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 shrink-0 aria-disabled:opacity-50"
          disabled={backBlocked && !softDisabled}
          aria-disabled={backBlocked || undefined}
          title={t('model.backHint')}
          onClick={() => {
            if (backBlocked) return;
            if (target) onBack(target);
          }}
        >
          {available ? t('model.back') : t('model.historyUnavailable')}
        </Button>
      </div>
      {open && (
        <ol
          className="mx-auto max-h-[20dvh] max-w-md overflow-y-auto px-2"
          aria-label={t('model.history')}
        >
          {rows
            .map(({ at, id }, i) => (
              <li className="flex items-baseline justify-between gap-2" key={i}>
                <bdi className="break-all">
                  {labels[i]}
                  {!models.some((model) => model.id === id) &&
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

export function DaemonModelHistory({
  connection,
  models,
  keepStaleTail = false,
  ...controls
}: Controls & {
  connection: DaemonConnectionState;
  models: readonly { id: string; label?: string }[];
  keepStaleTail?: boolean;
}) {
  const { context, sessionId, currentModel } = connection;
  if (
    !sessionId ||
    !context ||
    context.sessionId !== sessionId ||
    !currentModel
  )
    return null;
  const state = context.state.models as
    | { _meta?: { modelHistory?: unknown } }
    | undefined;
  const history = state?._meta?.modelHistory;
  if (!Array.isArray(history)) return null;
  const rows: Entry[] = [];
  for (const item of history.slice(-20)) {
    if (!item || typeof item !== 'object') return null;
    const { id, at } = item as Record<string, unknown>;
    rows.push({
      id: typeof id === 'string' ? id : undefined,
      at: typeof at === 'string' ? Date.parse(at) : undefined,
    });
  }
  const tailMatches = rows[rows.length - 1]?.id === currentModel;
  if (!tailMatches && !keepStaleTail) return null;
  return (
    <SessionModelHistory
      {...controls}
      disabled={Boolean(controls.disabled) || !tailMatches}
      softDisabled={keepStaleTail}
      models={models}
      rows={rows}
    />
  );
}

export function ManagedModelHistory({
  sessionId,
  events,
  selection,
  models,
  softDisabled = false,
  ...controls
}: Controls & {
  sessionId: string;
  events: readonly ManagedAgentSessionEvent[];
  selection?: ManagedModelSelection;
  models?: readonly { modelId: string; label: string }[];
  softDisabled?: boolean;
}) {
  const [observed, setObserved] = useState<ManagedModelSelection[]>([]);
  useEffect(() => {
    if (selection?.modelId)
      setObserved((old) =>
        old[old.length - 1]?.revision === selection.revision
          ? old
          : [...old.slice(-19), selection],
      );
  }, [selection]);
  const revisions = useMemo(() => {
    const result = new Map<number, Entry>();
    for (const { modelId, revision } of observed)
      result.set(revision, { id: modelId });
    for (const event of events) {
      if (event.sessionId !== sessionId || event.type !== 'context_changed')
        continue;
      const data = event.data as Record<string, unknown> | undefined;
      const revision = data?.['revision'];
      const id = data?.['modelId'];
      if (
        data?.['modelChanged'] === true &&
        typeof revision === 'number' &&
        selection &&
        revision <= selection.revision &&
        revision > selection.revision - 20 &&
        typeof id === 'string'
      )
        result.set(revision, { id, at: event.at });
    }
    if (selection?.modelId && !result.has(selection.revision)) {
      result.set(selection.revision, { id: selection.modelId });
    }
    return result;
  }, [sessionId, observed, events, selection]);
  if (
    !selection?.modelId ||
    !models ||
    revisions.get(selection.revision)?.id !== selection.modelId
  )
    return null;
  const rows: Entry[] = [];
  for (let i = selection.revision; i >= 0 && i > selection.revision - 20; i--) {
    const row = revisions.get(i);
    if (!row) break;
    if (rows[0]?.id !== row.id) rows.unshift(row);
  }
  return (
    <SessionModelHistory
      {...controls}
      softDisabled={softDisabled}
      rows={rows}
      models={models.map(({ modelId, label }) => ({ id: modelId, label }))}
    />
  );
}
