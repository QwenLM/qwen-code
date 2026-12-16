/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import { formatDurationMs } from '../dialogs/daemon-status-format';
import { getSessionIdentity, type SessionCard } from './overview-model';
import styles from './RunningCommandFleet.module.css';

type Commands = NonNullable<SessionCard['runningCommands']>;
const kinds = ['foreground', 'background', 'monitor'] as const;

export function CommandMarker({ commands }: { commands: Commands }) {
  const { t } = useI18n();
  const longest = commands.reduce((a, b) =>
    a.runtimeMs >= b.runtimeMs ? a : b,
  );
  return (
    <span className={styles.marker} data-command-marker="">
      {t(`runningCommands.fleet.${longest.kind}`)}{' '}
      <bdi>{formatDurationMs(longest.runtimeMs)}</bdi>
    </span>
  );
}

export function RunningCommandFleet({
  cards,
  onOpen,
}: {
  cards: SessionCard[];
  onOpen: (card: SessionCard) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [sort, setSort] = useState<'runtimeMs' | 'silentMs'>('runtimeMs');
  const rows = cards.flatMap((card) =>
    card.sourceType === 'standalone' ||
    card.worktree?.worktreeRemoved !== undefined
      ? []
      : (card.runningCommands?.map((command, index) => ({
          card,
          command,
          index,
        })) ?? []),
  );
  if (open)
    rows.sort((a, b) => (b.command[sort] ?? -1) - (a.command[sort] ?? -1));
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm">
          {t('runningCommands.fleet.title')} {rows.length || '—'}
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg grid-cols-1">
        <DialogTitle className="pe-8">
          {t('runningCommands.fleet.title')}
        </DialogTitle>
        <DialogDescription>
          {t('runningCommands.fleet.scope')}
        </DialogDescription>
        {rows.length ? (
          <>
            <div className="flex flex-wrap gap-3">
              {kinds.map((kind) => (
                <span key={kind}>
                  {t(`runningCommands.fleet.${kind}`)}{' '}
                  <strong>
                    {rows.filter((row) => row.command.kind === kind).length}
                  </strong>
                </span>
              ))}
            </div>
            <div className="flex flex-wrap gap-2">
              {(['runtimeMs', 'silentMs'] as const).map((field) => (
                <Button
                  type="button"
                  className="min-h-11"
                  aria-pressed={sort === field}
                  key={field}
                  variant={sort === field ? 'secondary' : 'outline'}
                  onClick={() => setSort(field)}
                >
                  {t(`runningCommands.fleet.${field}`)}
                </Button>
              ))}
            </div>
            <div className={styles.list}>
              {rows.map(({ card, command, index }) => (
                <Button
                  key={`${getSessionIdentity(card)}:${index}`}
                  data-command-owner=""
                  type="button"
                  variant="ghost"
                  className={styles.row}
                  onClick={() => {
                    setOpen(false);
                    onOpen(card);
                  }}
                >
                  <strong dir="auto">{card.label}</strong>
                  <span className="text-muted-foreground" dir="auto">
                    {card.workspaceCwd}
                  </span>
                  <span>
                    {t(`runningCommands.fleet.${command.kind}`)} ·{' '}
                    {t('runningCommands.fleet.runtimeMs')}{' '}
                    <bdi>{formatDurationMs(command.runtimeMs)}</bdi> ·{' '}
                    {t('runningCommands.fleet.silentMs')}{' '}
                    <bdi>
                      {command.silentMs === undefined
                        ? '—'
                        : formatDurationMs(command.silentMs)}
                    </bdi>
                  </span>
                </Button>
              ))}
            </div>
          </>
        ) : (
          <span>{t('runningCommands.fleet.empty')}</span>
        )}
      </DialogContent>
    </Dialog>
  );
}
