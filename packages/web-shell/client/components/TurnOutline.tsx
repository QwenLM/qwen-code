import { createContext, useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, ListTree } from 'lucide-react';
import type {
  DaemonTurnNavigationSnapshot,
  DaemonTurnNavigationStore,
} from '../daemon/session/turn-navigation-store';
import { WEB_SHELL_TURN_INDEX_PAGE_SIZE } from '../constants/sessions';
import { useI18n } from '../i18n';
import { Button } from './ui/button';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';

export const TurnOutlineSlot = createContext<HTMLElement | null>(null);

const PAGE_SIZE = 25;

interface OutlineProps {
  state: DaemonTurnNavigationSnapshot;
  store: DaemonTurnNavigationStore;
  current?: number;
  readCurrent?: () => number | undefined;
  onSelect: (ordinal: number) => void;
}

export function TurnOutline(props: OutlineProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [atOpen, setAtOpen] = useState<number>();
  const title = t('timeline.outline');
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setAtOpen(props.readCurrent?.());
        setOpen(next);
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          data-turn-outline-trigger
          variant="ghost"
          size="icon"
          className="pointer-events-auto self-center bg-background text-muted-foreground"
          aria-label={title}
          title={title}
        >
          <ListTree aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        data-turn-outline
        aria-label={title}
        collisionPadding={10}
        className="max-h-[min(70dvh,var(--radix-popover-content-available-height))] w-[min(25rem,90vw)] gap-1"
      >
        <OutlinePage
          {...props}
          current={atOpen ?? props.current}
          onSelect={(ordinal) => {
            setOpen(false);
            props.onSelect(ordinal);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

function OutlinePage({ state, store, current, onSelect }: OutlineProps) {
  const { t, language } = useI18n();
  const count = state.effectiveTurnCount;
  const [page, setPage] = useState(() =>
    current === undefined ? 0 : Math.floor((count - 1 - current) / PAGE_SIZE),
  );
  const active = Math.max(0, Math.min(page, Math.ceil(count / PAGE_SIZE) - 1));
  const end = count - active * PAGE_SIZE;
  const start = Math.max(0, end - PAGE_SIZE);
  const entries = new Map(
    [...state.indexPages.values()].flatMap((p) =>
      p.turns.map((turn) => [turn.ordinal, turn] as const),
    ),
  );
  const ordinals = Array.from({ length: end - start }, (_, i) => end - 1 - i);
  const missing = new Map<number, number>();
  for (const ordinal of ordinals) {
    if (ordinal < state.totalTurns && !entries.has(ordinal))
      missing.set(
        Math.floor(ordinal / WEB_SHELL_TURN_INDEX_PAGE_SIZE),
        ordinal,
      );
  }
  const targets = [...missing.values()].join(',');
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    setFailed(false);
    if (!targets) return;
    let cancelled = false;
    void Promise.all(
      targets.split(',').map((value) => store.loadOrdinal(Number(value))),
    ).catch(() => {
      if (!cancelled) setFailed(true);
    });
    return () => {
      cancelled = true;
    };
  }, [targets, store, retry]);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const date = new Intl.DateTimeFormat(language, { dateStyle: 'medium' });
  const monthDay = new Intl.DateTimeFormat(language, {
    month: 'short',
    day: 'numeric',
  });
  function dayLabel(stamp: number) {
    const day = new Date(stamp);
    if (day.toDateString() === today.toDateString()) return t('activity.today');
    if (day.toDateString() === yesterday.toDateString())
      return t('activity.yesterday');
    return day.getFullYear() === today.getFullYear()
      ? monthDay.format(day)
      : date.format(day);
  }
  const time = new Intl.DateTimeFormat(language, { timeStyle: 'short' });
  let previousDay: string | undefined;
  return (
    <>
      <div className="flex items-center gap-1 border-b pb-1">
        <strong className="me-auto text-sm">{t('timeline.outline')}</strong>
        <span dir="auto" className="text-xs text-muted-foreground tabular-nums">
          {count > PAGE_SIZE ? (
            <bdi dir="ltr">
              {start + 1}–{end} / {count}
            </bdi>
          ) : (
            t(count === 1 ? 'goal.turn' : 'goal.turns', { count })
          )}
        </span>
        {count > PAGE_SIZE && (
          <>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={t('common.previous')}
              disabled={!active}
              onClick={() => setPage(active - 1)}
            >
              <ChevronUp />
            </Button>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={t('common.next')}
              disabled={!start}
              onClick={() => setPage(active + 1)}
            >
              <ChevronDown />
            </Button>
          </>
        )}
      </div>
      {failed && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => setRetry(retry + 1)}
        >
          {t('history.retry')}
        </Button>
      )}
      <ol
        key={active}
        className="m-0 min-h-0 list-none overflow-y-auto overscroll-contain p-0"
      >
        {ordinals.map((ordinal) => {
          const entry = entries.get(ordinal);
          const label =
            entry?.label ||
            state.provisionalTurns[ordinal - state.totalTurns]?.label ||
            t('timeline.turnPrefix', { index: ordinal + 1 });
          const stamp = entry?.timestamp ? Date.parse(entry.timestamp) : NaN;
          const day = Number.isFinite(stamp) ? dayLabel(stamp) : undefined;
          const heading = day !== previousDay && day;
          previousDay = day;
          return (
            <li key={ordinal}>
              {heading && (
                <div className="px-2 pt-2 text-xs font-medium text-muted-foreground">
                  {heading}
                </div>
              )}
              <button
                type="button"
                data-outline-ordinal={ordinal}
                aria-current={current === ordinal ? 'location' : undefined}
                title={label}
                className="flex min-h-8 pointer-coarse:min-h-11 w-full items-center gap-2 rounded-md px-2 py-1 text-start hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=location]:bg-accent aria-[current=location]:text-accent-foreground"
                onClick={() => onSelect(ordinal)}
              >
                <span
                  className="shrink-0 text-end text-xs text-muted-foreground tabular-nums"
                  style={{ width: `${String(end).length}ch` }}
                >
                  {ordinal + 1}
                </span>
                <span
                  dir="auto"
                  className={`min-w-0 flex-1 truncate${current === ordinal ? ' font-medium' : ''}`}
                >
                  {label}
                </span>
                {day && (
                  <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground tabular-nums">
                    {time.format(stamp)}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ol>
    </>
  );
}
