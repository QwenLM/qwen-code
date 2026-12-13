import { useState, type ReactNode } from 'react';
import type { DaemonSessionStatsStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { formatDuration } from '../messages/StatsMessage';
import { Button } from '../ui/button';
import { UsageSection } from './UsageSection';

type Status = Pick<
  DaemonSessionStatsStatus,
  'sessionId' | 'executionSpans' | 'executionSpansTruncated'
>;
type Span = NonNullable<Status['executionSpans']>[number];

type Range = Pick<Span, 'startMs' | 'endMs'>;

const BACKGROUND_MEMORY_RE =
  /^managed-auto-memory-(?:extractor|dreamer)(?:-|$)/i;

function formatBackgroundAgentName(id: string): string {
  const match = /^(managed-auto-memory-(?:extractor|dreamer))-(.+)$/i.exec(id);
  if (!match) return id;
  return `${match[1]} · ${match[2].slice(0, 8)}`;
}

function recorded(spans?: readonly Span[]) {
  const seen = new Set<string>();
  if (!Array.isArray(spans)) return [];
  const rows: readonly Span[] = spans;
  return rows
    .filter((s) => {
      if (
        !s ||
        typeof s.id !== 'string' ||
        !s.id.trim() ||
        seen.has(s.id) ||
        !['model', 'tool', 'agent', 'wait'].includes(s.kind) ||
        !Number.isSafeInteger(s.startMs) ||
        !Number.isSafeInteger(s.endMs) ||
        s.startMs < 0 ||
        s.endMs <= s.startMs ||
        s.endMs > 8.64e15 ||
        [s.label, s.agentId, s.turnId].some(
          (v) => v !== undefined && typeof v !== 'string',
        )
      )
        return false;
      seen.add(s.id);
      return true;
    })
    .sort((a, b) => a.startMs - b.startMs);
}

function clip(spans: Span[], range: Range) {
  return spans
    .filter((s) => s.endMs > range.startMs && s.startMs < range.endMs)
    .map((s) => ({
      ...s,
      startMs: Math.max(s.startMs, range.startMs),
      endMs: Math.min(s.endMs, range.endMs),
    }));
}

function duration(r: Range) {
  return r.endMs - r.startMs;
}

function inside(r: Range | undefined, bounds: Range) {
  return r && r.startMs >= bounds.startMs && r.endMs <= bounds.endMs
    ? r
    : undefined;
}

export function UsageTimeline({
  status,
  fallback = null,
}: {
  status: Status;
  fallback?: ReactNode;
}) {
  const { t } = useI18n();
  const spans = recorded(status.executionSpans);
  if (!spans.length) return fallback;
  const fullEnd = spans.reduce((end, s) => Math.max(end, s.endMs), 0);
  const summary = t('timeline.summary', {
    spans: spans.length,
    duration: formatDuration(Math.max(0, fullEnd - spans[0].startMs)),
  });
  return (
    <UsageSection
      id="timeline"
      title={t('timeline.title')}
      summary={summary}
      defaultOpen={fallback !== null ? true : undefined}
    >
      {(open) => (
        <>
          {open && status.executionSpansTruncated && (
            <p className="mt-2 text-xs text-muted-foreground">
              {t('timeline.truncated')}
            </p>
          )}
          <Timeline spans={spans} open={open} />
        </>
      )}
    </UsageSection>
  );
}

function Timeline({ spans, open }: { spans: Span[]; open: boolean }) {
  const { t, language } = useI18n();
  const [zoom, setZoom] = useState<Range>();
  const [selection, setSelection] = useState<Range>();
  const [pin, setPin] = useState<Range>();
  const full = {
    startMs: spans[0].startMs,
    endMs: spans.reduce((end, s) => Math.max(end, s.endMs), 0),
  };
  const view = inside(zoom, full) ?? full;
  const current = inside(selection, view) ?? view;
  const reference = inside(pin, full);
  if (zoom && zoom !== view) setZoom(undefined);
  if (selection && selection !== current) setSelection(undefined);
  if (pin && !reference) setPin(undefined);
  if (!open) return null;
  const fullClock = new Intl.DateTimeFormat(language, {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
    timeZoneName: 'shortOffset',
  });
  const dayFormat = new Intl.DateTimeFormat(language, {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  });
  const sameDay =
    dayFormat.format(full.startMs) === dayFormat.format(full.endMs);
  const timeZoneLabel =
    fullClock
      .formatToParts(full.startMs)
      .find((part) => part.type === 'timeZoneName')?.value ?? '';
  const compactClock = new Intl.DateTimeFormat(language, {
    ...(sameDay ? {} : { month: 'numeric', day: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
  });
  const ms = new Intl.NumberFormat(language, {
    style: 'unit',
    unit: 'millisecond',
  });
  const times = (r: Range) =>
    `${compactClock.format(r.startMs)} – ${compactClock.format(r.endMs)}`;
  const narrowed = current.startMs > view.startMs || current.endMs < view.endMs;
  function summary(range: Range, title: string) {
    const rows = clip(spans, range);
    let work = 0;
    let wait = 0;
    let until = range.startMs;
    for (const row of rows) {
      if (row.kind === 'wait') {
        wait += Math.max(0, row.endMs - Math.max(row.startMs, until));
        until = Math.max(until, row.endMs);
      } else if (row.kind !== 'agent') work += duration(row);
    }
    return (
      <div className="rounded-md bg-muted p-2">
        <strong>{title}</strong> <span dir="ltr">{times(range)}</span>
        <div>
          {t('timeline.elapsed')}: {ms.format(duration(range))}
        </div>
        {rows.length ? (
          <>
            <div>
              {t('timeline.work')}: {ms.format(work)}
            </div>
            <div>
              {t('timeline.wait')}: {ms.format(wait)}
            </div>
          </>
        ) : (
          t('timeline.gap')
        )}
      </div>
    );
  }
  const groups = new Map<string, Span[]>();
  for (const span of clip(spans, view)) {
    const id = span.agentId || '';
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(span);
  }
  const groupEntries = [...groups];
  const foregroundGroups = groupEntries.filter(
    ([id]) => !BACKGROUND_MEMORY_RE.test(id),
  );
  const backgroundGroups = groupEntries.filter(([id]) =>
    BACKGROUND_MEMORY_RE.test(id),
  );
  const position = (r: Range) => ({
    left: `${(100 * (r.startMs - view.startMs)) / duration(view)}%`,
    width: `${(100 * duration(r)) / duration(view)}%`,
  });
  const renderLane = ([id, rows]: [string, Span[]], labelText?: string) => (
    <section key={id} className="mt-2">
      <strong>
        {id
          ? `${t('timeline.agent')} · ${labelText ?? id}`
          : t('tokenUsage.mainAgent')}
      </strong>
      {rows.map((row) => (
        <div key={row.id} className="mt-1">
          <div>
            {[t(`timeline.${row.kind}`), row.label, ms.format(duration(row))]
              .filter(Boolean)
              .join(' · ')}
          </div>
          <div
            className="relative h-3 overflow-hidden rounded-sm bg-muted"
            aria-hidden="true"
          >
            {narrowed && (
              <div
                className="absolute inset-y-0 border-x border-foreground bg-foreground/10"
                style={position(current)}
              />
            )}
            <div
              className={`absolute top-0.5 h-2 min-w-px ${{ model: 'bg-blue-500', tool: 'bg-teal-600', agent: 'bg-violet-500', wait: 'bg-amber-600' }[row.kind]}`}
              style={position(row)}
            />
          </div>
          <div
            className="text-muted-foreground"
            dir="ltr"
            title={`${fullClock.format(row.startMs)} – ${fullClock.format(row.endMs)}`}
          >
            {times(row)}
          </div>
        </div>
      ))}
    </section>
  );
  return (
    <div className="min-w-0 pt-2 text-xs tabular-nums [overflow-wrap:anywhere]">
      <p className="text-muted-foreground">{t('timeline.note')}</p>
      {(['startMs', 'endMs'] as const).map((key) => {
        const start = key === 'startMs';
        const label = t(start ? 'timeline.start' : 'timeline.end');
        return (
          <label key={key} className="mt-1 block">
            {label}: <span dir="ltr">{compactClock.format(current[key])}</span>
            <input
              type="range"
              dir="ltr"
              className="block h-11 w-full min-w-0"
              aria-label={label}
              aria-valuetext={fullClock.format(current[key])}
              min={start ? 0 : 1}
              max={duration(view) - (start ? 1 : 0)}
              value={current[key] - view.startMs}
              onChange={(e) => {
                const value = view.startMs + e.target.valueAsNumber;
                setSelection(
                  start
                    ? {
                        ...current,
                        startMs: Math.min(value, current.endMs - 1),
                      }
                    : {
                        ...current,
                        endMs: Math.max(value, current.startMs + 1),
                      },
                );
              }}
            />
          </label>
        );
      })}
      <div className="flex flex-wrap gap-1">
        <Button
          variant="outline"
          className="h-auto min-h-11 max-w-full whitespace-normal"
          onClick={() => {
            setPin(current);
            setZoom(undefined);
            setSelection(undefined);
          }}
        >
          {t('timeline.pin')}
        </Button>
        <Button
          variant="outline"
          className="h-auto min-h-11 max-w-full whitespace-normal"
          disabled={duration(current) === duration(view)}
          onClick={() => {
            setZoom(current);
            setSelection(undefined);
          }}
        >
          {t('timeline.zoom')}
        </Button>
        <Button
          variant="outline"
          className="h-auto min-h-11 max-w-full whitespace-normal"
          onClick={() => {
            setZoom(undefined);
            setSelection(undefined);
            setPin(undefined);
          }}
        >
          {t('timeline.reset')}
        </Button>
      </div>
      <div className="my-2 grid gap-1" aria-live="polite">
        {summary(current, t('timeline.selection'))}
        {reference && summary(reference, t('timeline.reference'))}
      </div>
      <div
        className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground"
        dir="ltr"
      >
        <span>
          {sameDay
            ? [dayFormat.format(full.startMs), timeZoneLabel]
                .filter(Boolean)
                .join(' · ')
            : timeZoneLabel}
        </span>
        <span>{times(view)}</span>
      </div>
      {foregroundGroups.length > 0 ? (
        <>
          {foregroundGroups.map((entry) => renderLane(entry))}
          {backgroundGroups.length > 0 && (
            <details className="mt-2 rounded-md border border-border/60 px-2.5 py-1.5">
              <summary className="cursor-pointer font-medium text-muted-foreground">
                {t('timeline.backgroundMemory', {
                  runs: backgroundGroups.length,
                  spans: backgroundGroups.reduce(
                    (sum, [, rows]) => sum + rows.length,
                    0,
                  ),
                })}
              </summary>
              {backgroundGroups.map((entry) =>
                renderLane(entry, formatBackgroundAgentName(entry[0])),
              )}
            </details>
          )}
        </>
      ) : (
        backgroundGroups.map((entry) =>
          renderLane(entry, formatBackgroundAgentName(entry[0])),
        )
      )}
    </div>
  );
}
