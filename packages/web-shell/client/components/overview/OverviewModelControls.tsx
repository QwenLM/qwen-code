/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import { getSessionIdentity, type SessionCard } from './overview-model';
import {
  previewStatus,
  runSwitch,
  type ModelRoute,
  type ModelRow,
} from './overview-model-switch';
import { OverviewPrBatchDispatchDialog } from './OverviewPrBatchDispatchDialog';

interface Props {
  rows: ModelRow[];
  selected: ModelRow[];
  client: DaemonClient;
  disabled: boolean;
  loading: boolean;
  model: string;
  channel: string;
  onModel: (v: string) => void;
  onChannel: (v: string) => void;
  onResult: (row: ModelRow) => void;
  onRefresh: () => void;
  switchOnly?: boolean;
  modelsEnabled?: boolean;
  prBatchDisabled?: boolean;
  isManagedOnly?: boolean;
  isRestrictedCard?: (card: SessionCard) => boolean;
}

function label(route: ModelRoute) {
  return `${route.model} · ${route.channel}`;
}

const selectClass =
  'min-h-11 min-w-0 max-w-full rounded-md border bg-background px-2 text-foreground sm:min-h-9';

export function OverviewModelControls({
  rows,
  selected,
  client,
  disabled,
  loading,
  model,
  channel,
  onModel,
  onChannel,
  onResult,
  onRefresh,
  switchOnly = false,
  modelsEnabled = true,
  prBatchDisabled,
  isManagedOnly = false,
  isRestrictedCard,
}: Props) {
  const { t } = useI18n();
  const [snapshot, setSnapshot] = useState<ModelRow[]>([]);
  const [targetKey, setTargetKey] = useState('');
  const [results, setResults] = useState<Map<string, ModelRow> | null>(null);
  const [running, setRunning] = useState(false);
  const targets = new Map(
    snapshot.flatMap((row) =>
      row.routes.map((route) => [route.key, route] as const),
    ),
  );
  const target = targets.get(targetKey);
  const preview = snapshot.map((row) => ({
    ...row,
    status: target ? previewStatus(row, targetKey) : row.status,
  }));
  const candidates = results
    ? [...results.values()].filter((row) => row.status === 'failed')
    : preview.filter((row) => row.status === 'ready');
  const blocked = disabled || loading || running;

  async function apply() {
    if (blocked || !target || !candidates.length) return;
    setRunning(true);
    const next = new Map(results);
    for (const row of candidates) next.delete(getSessionIdentity(row.card));
    setResults(new Map(next));
    try {
      await runSwitch(candidates, targetKey, client, (row) => {
        next.set(getSessionIdentity(row.card), row);
        setResults(new Map(next));
        onResult(row);
      });
    } finally {
      setRunning(false);
    }
  }

  function filter(
    field: 'model' | 'channel',
    value: string,
    change: (v: string) => void,
    title: string,
  ) {
    const options = new Set([value]);
    for (const row of rows) if (row.current) options.add(row.current[field]);
    options.delete('');
    return (
      <select
        className={`${selectClass} flex-1 basis-28 truncate`}
        aria-label={title}
        value={value}
        onChange={(event) => change(event.target.value)}
      >
        <option value="">{title}</option>
        {[...options].sort().map((option) => (
          <option key={option}>{option}</option>
        ))}
      </select>
    );
  }

  if (
    switchOnly &&
    (!modelsEnabled || (selected.length === 0 && snapshot.length === 0))
  ) {
    return null;
  }

  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      {modelsEnabled && !switchOnly && (
        <>
          {filter('model', model, onModel, t('sessionsOverview.model.all'))}
          {filter(
            'channel',
            channel,
            onChannel,
            t('sessionsOverview.model.channels'),
          )}
          <Button
            type="button"
            variant="outline"
            className="min-h-11 sm:min-h-9"
            disabled={blocked}
            onClick={onRefresh}
          >
            {t(
              loading
                ? 'sessionsOverview.model.loading'
                : 'sessionsOverview.model.refresh',
            )}
          </Button>
        </>
      )}
      {modelsEnabled && (
        <Dialog
          open={snapshot.length > 0}
          onOpenChange={(open) => {
            if (running) return;
            setSnapshot(open ? selected : []);
            setResults(null);
            setTargetKey('');
          }}
        >
          {selected.length > 0 && (
            <DialogTrigger asChild>
              <Button
                type="button"
                className="min-h-11 sm:min-h-9"
                disabled={blocked}
              >
                {t('sessionsOverview.model.switch')}
              </Button>
            </DialogTrigger>
          )}
          <DialogContent
            className="flex flex-col sm:max-w-xl"
            showCloseButton={!running}
          >
            <DialogHeader className="pe-8">
              <DialogTitle>{t('sessionsOverview.model.switch')}</DialogTitle>
              <DialogDescription>
                {t('sessionsOverview.model.hint')}
              </DialogDescription>
            </DialogHeader>
            <label className="flex shrink-0 flex-col gap-1">
              {t('sessionsOverview.model.target')}
              <select
                className={selectClass}
                disabled={!!results || !targets.size || blocked}
                value={targetKey}
                onChange={(event) => setTargetKey(event.target.value)}
              >
                <option value="">{t('sessionsOverview.model.choose')}</option>
                {[...targets.values()].map((route) => (
                  <option key={route.key} value={route.key}>
                    {label(route)}
                  </option>
                ))}
              </select>
            </label>
            <ul
              className="min-h-16 divide-y overflow-y-auto [overflow-wrap:anywhere]"
              aria-live="polite"
            >
              {preview.map(({ card, current, status }) => {
                const id = getSessionIdentity(card);
                const outcome =
                  results?.get(id)?.status ??
                  (results && status === 'ready' ? 'running' : status);
                return (
                  <li key={id} className="py-2">
                    <strong>{card.label}</strong> · {card.sessionId}
                    <div className="text-muted-foreground">
                      {card.workspaceCwd}
                    </div>
                    <div>
                      {current
                        ? label(current)
                        : t('sessionsOverview.model.unknown')}
                      {target && ` → ${label(target)}`}
                    </div>
                    <span
                      className={
                        outcome === 'failed'
                          ? 'text-destructive'
                          : 'font-medium'
                      }
                    >
                      {t(`sessionsOverview.model.${outcome}`)}
                    </span>
                  </li>
                );
              })}
            </ul>
            {(!results || running || candidates.length > 0) && (
              <DialogFooter className="shrink-0">
                <Button
                  type="button"
                  className="h-auto min-h-11 whitespace-normal sm:min-h-9"
                  disabled={blocked || !target || !candidates.length}
                  onClick={() => void apply()}
                >
                  {t(
                    running
                      ? 'sessionsOverview.model.running'
                      : results
                        ? 'sessionsOverview.model.retry'
                        : 'sessionsOverview.model.apply',
                  )}
                </Button>
              </DialogFooter>
            )}
          </DialogContent>
        </Dialog>
      )}
      {!switchOnly && (
        <OverviewPrBatchDispatchDialog
          selectedRows={selected}
          client={client}
          disabled={prBatchDisabled ?? blocked}
          isManagedOnly={isManagedOnly}
          isRestrictedCard={isRestrictedCard}
          onModelRowResult={onResult}
        />
      )}
    </div>
  );
}
