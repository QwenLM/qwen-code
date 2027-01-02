import { useState } from 'react';
import { useI18n } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { Button } from '../ui/button';
import type { DataResult } from './data-result';
import { dataResultMessages } from './data-result-messages';
import { sqlResultMessages } from './sql-result-messages';
import { sanitizeControlChars } from './toolFormatting';

const statusMessages = {
  success: 'succeeded',
  error: 'failed',
  cancelled: 'cancelled',
} as const;

function localeFor(language: string) {
  return language === 'en' ? 'en-US' : language;
}

function formatDuration(durationMs: number, language: string) {
  const format = (
    unit: 'millisecond' | 'second' | 'minute' | 'hour',
    value: number,
  ) =>
    new Intl.NumberFormat(localeFor(language), {
      style: 'unit',
      unit,
      unitDisplay: 'short',
      maximumFractionDigits: 1,
    }).format(value);
  if (durationMs < 1000) return format('millisecond', durationMs);
  const [unit, scale] =
    durationMs < 60_000
      ? (['second', 1000] as const)
      : durationMs < 3_600_000
        ? (['minute', 60_000] as const)
        : (['hour', 3_600_000] as const);
  return format(unit, Math.floor((durationMs * 10) / scale) / 10);
}

export function ExecutionMetadata({
  execution,
}: {
  execution?: DataResult['execution'];
}) {
  const { language } = useI18n();
  if (!execution) return null;
  const m = dataResultMessages[language];
  const statusKey = execution.status
    ? statusMessages[execution.status]
    : undefined;
  const executionStatus = statusKey ? m[statusKey] : undefined;
  return (
    <>
      {executionStatus && (
        <span>
          {m.status}: <bdi>{executionStatus}</bdi>
        </span>
      )}
      {execution.durationMs !== undefined && (
        <span>
          {m.duration}:{' '}
          <bdi>{formatDuration(execution.durationMs, language)}</bdi>
        </span>
      )}
      {execution.timestamp && (
        <span>
          {m.time}:{' '}
          <bdi>
            <time dateTime={execution.timestamp}>
              {new Date(execution.timestamp).toLocaleString(
                localeFor(language),
              )}
            </time>
          </bdi>
        </span>
      )}
      {execution.engine && (
        <span>
          {m.engine}: <bdi>{sanitizeControlChars(execution.engine)}</bdi>
        </span>
      )}
    </>
  );
}

function CopySql({ sql }: { sql: string }) {
  const { language, t } = useI18n();
  const [status, setStatus] = useState<'pending' | 'copied' | 'copyFailed'>();
  async function copy() {
    if (status === 'pending') return;
    setStatus('pending');
    try {
      await writeClipboardText(sql);
      setStatus('copied');
    } catch {
      setStatus('copyFailed');
    }
  }
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        aria-disabled={status === 'pending'}
        onClick={() => void copy()}
      >
        {dataResultMessages[language].copySql}
      </Button>
      <span role="status">
        {status && status !== 'pending' && t(`trajectory.inspector.${status}`)}
      </span>
    </>
  );
}

export function SqlResultPreview({
  result,
  onDraft,
}: {
  result: DataResult;
  onDraft?: (text: string) => void;
}) {
  const { language } = useI18n();
  const [wrap, setWrap] = useState(true);
  const {
    displaySql,
    rows,
    truncated,
    totalRows,
    source,
    resultId,
    revision,
    execution,
  } = result;
  if (!displaySql) return null;
  const sql = sanitizeControlChars(displaySql);
  const m = dataResultMessages[language];
  const labels = sqlResultMessages[language];
  return (
    <div className="min-w-0 space-y-2 text-xs text-foreground [overflow-wrap:anywhere]">
      <div className="flex flex-wrap gap-x-3 gap-y-1 tabular-nums">
        {(truncated || totalRows !== undefined) && (
          <strong>{truncated ? m.preview : m.complete}</strong>
        )}
        <span>
          {m.shown}:{' '}
          <bdi dir="ltr">
            {rows.length}
            {totalRows !== undefined && ` / ${totalRows}`}
          </bdi>
        </span>
        {totalRows === undefined && <span>{m.unknown}</span>}
        {source && (
          <span>
            {m.source}: <bdi>{sanitizeControlChars(source)}</bdi>
          </span>
        )}
        {resultId && (
          <span>
            ID: <bdi>{sanitizeControlChars(resultId)}</bdi>
          </span>
        )}
        {revision && (
          <span>
            {m.revision}: <bdi>{sanitizeControlChars(revision)}</bdi>
          </span>
        )}
        <ExecutionMetadata execution={execution} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant={wrap ? 'secondary' : 'outline'}
          aria-pressed={wrap}
          onClick={() => setWrap(!wrap)}
        >
          {labels.wrap}
        </Button>
        <CopySql key={sql} sql={sql} />
      </div>
      <div
        role="region"
        aria-label="SQL"
        dir="ltr"
        tabIndex={0}
        className="max-h-72 overflow-auto rounded-md border border-border bg-muted p-2 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <pre
          dir="ltr"
          className={`m-0 font-mono leading-relaxed ${wrap ? 'whitespace-pre-wrap' : 'whitespace-pre'}`}
        >
          <code>{sql}</code>
        </pre>
      </div>
      {onDraft && (
        <div className="flex flex-wrap gap-2">
          {(['explain', 'modify'] as const).map((action) => (
            <Button
              key={action}
              type="button"
              variant="outline"
              size="sm"
              className="h-auto max-w-full py-1 whitespace-normal"
              onClick={(event) => {
                // WebKit doesn't focus tapped buttons. A blocked draft needs
                // focus here so leaving the preview clears its status.
                event.currentTarget.focus({ preventScroll: true });
                onDraft(`${labels[`${action}Prompt`]}\n\n${sql}`);
              }}
            >
              {labels[action]}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
