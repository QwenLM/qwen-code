import { useEffect, useMemo, useState } from 'react';
import { HistoryIcon } from 'lucide-react';
import type { DaemonConnectionState } from '../daemon/session/types';
import { useI18n } from '../i18n';
import type {
  ManagedAgentSessionEvent,
  ManagedModelSelection,
} from './managed/managed-agent-provider';
import { Button } from './ui/button';

type Entry = { id?: string; name?: string; at?: number };
type Controls = { disabled?: boolean; onBack: (id: string) => void };

function isSafeModelName(name: string): boolean {
  return (
    /^[\w.:-][\w./:+-]{0,127}$/.test(name) &&
    !name.includes('//') &&
    !name.includes('@') &&
    !/^(?:https?|ftp|file|wss?|ssh|git)(?:[+.-][a-z0-9.-]+)*:/i.test(name) &&
    !/^[a-z][a-z0-9+.-]*:[^:]*\//i.test(name) &&
    !/^[a-z][a-z0-9+.-]*:[^:]*\.[a-z][a-z0-9-]*(?:$|[^a-z0-9-])/i.test(name) &&
    !/^[a-z][a-z0-9+.-]*:[a-z][a-z0-9+.-]*:/i.test(name) &&
    !/^[^/]+:\d+(?:\/|$)/.test(name) &&
    !/(?:^|[^\d])\d{1,3}(?:\.\d{1,3}){3}(?:[^\d]|$)/.test(name) &&
    !/^[0-9a-f]*:[0-9a-f:]*:[0-9a-f]*$/i.test(name)
  );
}

function SessionModelHistory({
  rows,
  models,
  disabled,
  onBack,
}: Controls & {
  rows: Entry[];
  models: readonly { id: string }[];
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
  const names = rows.map(({ name }) =>
    name && isSafeModelName(name) ? name : t('model.unknown'),
  );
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
          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 min-w-0"
          aria-label={`${t('model.history')}: ${summary}`}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <HistoryIcon aria-hidden="true" />
          <bdi dir="ltr" className="truncate">
            {summary}
          </bdi>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 shrink-0"
          disabled={disabled || !available}
          title={t('model.backHint')}
          onClick={() => target && onBack(target)}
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
  ...controls
}: Controls & {
  connection: DaemonConnectionState;
  models: readonly { id: string }[];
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
    const { id, name, at } = item as Record<string, unknown>;
    rows.push({
      id: typeof id === 'string' ? id : undefined,
      name: typeof name === 'string' ? name : undefined,
      at: typeof at === 'string' ? Date.parse(at) : undefined,
    });
  }
  if (rows[rows.length - 1]?.id !== currentModel) return null;
  return <SessionModelHistory {...controls} models={models} rows={rows} />;
}

export function ManagedModelHistory({
  sessionId,
  events,
  selection,
  models,
  ...controls
}: Controls & {
  sessionId: string;
  events: readonly ManagedAgentSessionEvent[];
  selection?: ManagedModelSelection;
  models?: readonly { modelId: string }[];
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
      result.set(revision, { id: modelId, name: modelId });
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
        result.set(revision, { id, name: id, at: event.at });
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
      rows={rows}
      models={models.map(({ modelId }) => ({ id: modelId }))}
    />
  );
}
