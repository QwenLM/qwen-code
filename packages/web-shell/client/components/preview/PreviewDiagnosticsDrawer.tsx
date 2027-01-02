/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { Trash2Icon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { diagnosticMessages } from './diagnostic-messages';
import { repairDraft, type DiagnosticRounds } from './preview-diagnostics';

import { RequestDiagnostics, type RequestSource } from './RequestDiagnostics';

export type DiagnosticRound = 'current' | 'previous';
export type DiagnosticFilter = 'all' | 'errors' | 'warnings';

const kindKeys = {
  'console-error': 'consoleError',
  'console-warn': 'consoleWarn',
  'runtime-error': 'runtimeError',
  'unhandled-rejection': 'unhandledRejection',
} as const;

export function PreviewDiagnosticsDrawer({
  frame,
  session,
  rounds,
  round,
  filter,
  onRoundChange,
  onFilterChange,
  onClear,
  onInsertContext,
}: RequestSource & {
  rounds: DiagnosticRounds;
  round: DiagnosticRound;
  filter: DiagnosticFilter;
  onRoundChange: (round: DiagnosticRound) => void;
  onFilterChange: (filter: DiagnosticFilter) => void;
  onClear: () => void;
  onInsertContext?: (text: string) => void;
}) {
  const { language, t } = useI18n();
  const m = diagnosticMessages[language];
  const [requests, setRequests] = useState(false);
  const groups = rounds[round] ?? [];
  const shown = groups.filter(
    (group) =>
      filter === 'all' ||
      (filter === 'warnings') === (group.kind === 'console-warn'),
  );
  const draft = (items: typeof groups) =>
    onInsertContext?.(repairDraft(items, m[round], m.request));
  return (
    <div
      className="max-h-[45%] min-w-0 shrink-0 space-y-1.5 overflow-auto rounded-lg border border-border bg-muted/40 p-2 text-xs [overflow-wrap:anywhere]"
      data-web-shell-preview-diagnostics
    >
      {rounds.previous && (
        <div className="flex flex-wrap gap-1">
          {(['current', 'previous'] as const).map((r) => (
            <Button
              key={r}
              type="button"
              size="sm"
              variant={r === round ? 'secondary' : 'ghost'}
              aria-pressed={r === round}
              onClick={() => onRoundChange(r)}
            >
              {m[r]} <span className="tabular-nums">{rounds[r]!.length}</span>
            </Button>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1">
        {(['all', 'errors', 'warnings'] as const).map((f) => (
          <Button
            key={f}
            type="button"
            size="sm"
            variant={filter === f ? 'secondary' : 'ghost'}
            aria-pressed={filter === f}
            onClick={() => onFilterChange(f)}
          >
            {m[f]}
          </Button>
        ))}
        {(requests || rounds.current.length > 0 || rounds.previous) && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="ms-auto"
            aria-label={t('webPreview.clearDiagnostics')}
            title={t('webPreview.clearDiagnostics')}
            onClick={() => {
              onRoundChange('current');
              onFilterChange('all');
              setRequests(false);
              onClear();
            }}
          >
            <Trash2Icon />
          </Button>
        )}
      </div>
      <RequestDiagnostics
        frame={frame}
        session={session}
        enabled={requests}
        onChange={setRequests}
      />
      {shown.length === 0 ? (
        <p className="text-muted-foreground">
          {groups.length
            ? m.empty
            : round === 'current' && rounds.previous
              ? m.quiet
              : t('webPreview.diagnosticsEmpty')}
        </p>
      ) : (
        <>
          {onInsertContext && (
            <div className="flex flex-wrap items-center gap-1 text-muted-foreground">
              {shown.length > 1 && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => draft(shown)}
                >
                  {m.bulk} ({Math.min(15, shown.length)}/{shown.length})
                </Button>
              )}
              {m.review}
            </div>
          )}
          <ul className="divide-y divide-border">
            {shown.map((group) => (
              <li key={round + group.key} className="space-y-1 py-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={
                      group.kind === 'console-warn'
                        ? 'text-muted-foreground'
                        : 'text-destructive'
                    }
                  >
                    {m[kindKeys[group.kind]]}{' '}
                    <strong className="tabular-nums">×{group.count}</strong>
                  </span>
                  {round === 'current' &&
                    rounds.previous?.some((item) => item.key === group.key) && (
                      <span>{m.again}</span>
                    )}
                  {onInsertContext && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="ms-auto"
                      onClick={() => draft([group])}
                    >
                      {m.one}
                    </Button>
                  )}
                </div>
                <p dir="auto" className="whitespace-pre-wrap font-mono">
                  {group.message}
                </p>
                {group.stack && (
                  <details>
                    <summary className="cursor-pointer py-1">{m.stack}</summary>
                    <pre dir="ltr" className="whitespace-pre-wrap text-[11px]">
                      {group.stack}
                    </pre>
                  </details>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
