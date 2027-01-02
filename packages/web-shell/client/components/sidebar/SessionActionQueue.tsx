import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { ListFilterIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { sessionActionMessages } from '../../i18n/session-action-queue';
import { getShadowAwareActiveElement } from '../../utils/dom';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';

const states = ['todo', 'running', 'waiting'] as const;
const reasons = [
  'conflict',
  'ci',
  'verification',
  'review',
  'changes',
  'manual',
  'turn',
] as const;
const filters = ['all', ...states, ...reasons] as const;
type Filter = (typeof filters)[number];
type Reason =
  | (typeof reasons)[number]
  | 'fixing'
  | 'pendingCi'
  | 'pendingReview'
  | 'pendingVerify';

export interface SessionActionQueueRow {
  sessionId: string;
  workspaceCwd: string;
  workspaceLabel: string;
  title: string;
  state: (typeof states)[number];
  primaryPriority: number;
  reasons: readonly Reason[];
  manualReasons?: readonly (
    | 'permission'
    | 'question'
    | 'continuation'
    | 'needsHuman'
  )[];
  pullRequests?: readonly string[];
  current?: boolean;
}

function readView(key: string) {
  let filter: Filter = 'all';
  try {
    const saved = window.localStorage.getItem(key);
    filter = filters.find((value) => value === saved) ?? 'all';
  } catch {
    // Storage may be blocked in embedded hosts.
  }
  return { key, filter, open: false };
}

export function useSessionActionView(daemonScope: string) {
  const key = `qwen.sidebar.actionQueue:${daemonScope}`;
  const [saved, setView] = useState(() => readView(key));
  const view = saved.key === key ? saved : readView(key);
  if (saved !== view) setView(view);
  return {
    filter: view.filter,
    open: view.open,
    enabled: view.open || view.filter !== 'all',
    setOpen: (open: boolean) => setView((prev) => ({ ...prev, open })),
    select(filter: Filter) {
      setView({ key, filter, open: false });
      try {
        window.localStorage.setItem(key, filter);
      } catch {
        // Keep the in-memory choice when persistence is unavailable.
      }
    },
  };
}

export interface SessionActionQueueProps {
  view: ReturnType<typeof useSessionActionView>;
  rows: readonly SessionActionQueueRow[];
  coverage: 'loading' | 'partial' | 'complete' | 'error';
  onSelect: (row: SessionActionQueueRow) => void;
  onRetry?: () => void;
  children: ReactNode;
}

const control =
  'min-h-8 rounded-md px-2 text-xs hover:bg-accent aria-pressed:bg-accent aria-pressed:font-semibold focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11';

function ActionRowTooltip({
  title,
  reason,
  children,
}: {
  title: string;
  reason: string;
  children: ReactNode;
}) {
  const [showContent, setShowContent] = useState(false);
  const frame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  function onOpenChange(open: boolean) {
    cancelAnimationFrame(frame.current);
    // Radix dismisses on scroll. Let Tab scroll the trigger into view first.
    if (open) frame.current = requestAnimationFrame(() => setShowContent(true));
    else setShowContent(false);
  }

  return (
    <Tooltip onOpenChange={onOpenChange}>
      <TooltipTrigger asChild aria-describedby={undefined}>
        {children}
      </TooltipTrigger>
      {showContent && (
        <TooltipContent
          side="top"
          align="start"
          aria-label={reason ? `${title} · ${reason}` : title}
          data-web-shell-action-queue-tooltip
          className="pointer-events-none whitespace-normal"
        >
          <span className="flex min-w-0 flex-col items-start gap-0.5 [overflow-wrap:anywhere]">
            <bdi className="font-medium">{title}</bdi>
            {reason && <span>{reason}</span>}
          </span>
        </TooltipContent>
      )}
    </Tooltip>
  );
}

export function SessionActionQueue({
  view,
  rows,
  coverage,
  onSelect,
  onRetry,
  children,
}: SessionActionQueueProps) {
  const { language, isRtl, t } = useI18n();
  const labels = sessionActionMessages[language] ?? sessionActionMessages.en;
  const manualLabels = {
    permission: t('sidebar.waitingForApprovalShort'),
    question: t('sidebar.userInputNeededShort'),
    continuation: t('sidebar.continuationNeededShort'),
    needsHuman: labels.manual,
  };
  function reasonText(row: SessionActionQueueRow) {
    return Array.from(new Set(row.reasons), (reason) =>
      reason === 'manual' && row.manualReasons?.length
        ? row.manualReasons.map((key) => manualLabels[key]).join(' · ')
        : labels[reason],
    ).join(' · ');
  }
  const { filter, open } = view;
  const complete = coverage === 'complete';
  const status = useRef<HTMLDivElement>(null);
  const retryButton = useRef<HTMLButtonElement | null>(null);
  const setRetryButton = useCallback((node: HTMLButtonElement | null) => {
    const previous = retryButton.current;
    if (
      !node &&
      previous &&
      getShadowAwareActiveElement(previous) === previous
    ) {
      status.current?.focus({ preventScroll: true });
    }
    retryButton.current = node;
  }, []);
  const [retrying, setRetrying] = useState<'idle' | 'pending' | 'active'>(
    'idle',
  );
  if ((complete || filter === 'all') && retrying !== 'idle')
    setRetrying('idle');
  else if (retrying === 'pending' && coverage === 'loading')
    setRetrying('active');
  else if (retrying === 'active' && coverage !== 'loading') setRetrying('idle');
  const visible = useMemo(
    () =>
      filter === 'all'
        ? []
        : rows
            .filter(
              (row) =>
                row.state === filter ||
                (row.state === 'todo' &&
                  row.reasons.some((reason) => reason === filter)),
            )
            .sort((a, b) => a.primaryPriority - b.primaryPriority),
    [filter, rows],
  );
  const counts = useMemo(() => {
    const result = new Map<Filter | Reason, number>();
    for (const row of rows) {
      result.set(row.state, (result.get(row.state) ?? 0) + 1);
      if (open && row.state === 'todo') {
        for (const reason of new Set(row.reasons)) {
          result.set(reason, (result.get(reason) ?? 0) + 1);
        }
      }
    }
    return result;
  }, [open, rows]);
  function count(value: number) {
    return complete ? String(value) : value ? `${value}+` : '…';
  }
  const todo = counts.get('todo');
  const badge = todo ? count(todo) : undefined;
  function option(value: Filter) {
    return (
      <DropdownMenuRadioItem
        key={value}
        value={value}
        onSelect={() => view.select(value)}
        className="min-h-8 pointer-coarse:min-h-11"
      >
        {labels[value]}
        <bdi className="ms-auto tabular-nums">
          {count(counts.get(value) ?? 0)}
        </bdi>
      </DropdownMenuRadioItem>
    );
  }
  return (
    <>
      <div
        data-web-shell-session-action-queue
        role="group"
        aria-label={labels.menu}
        className="flex flex-wrap items-center gap-1 px-2 py-1 text-foreground"
      >
        {(['all', 'todo'] as const).map((value) => (
          <button
            key={value}
            type="button"
            className={control}
            aria-pressed={filter === value}
            aria-description={value === 'todo' ? badge : undefined}
            onClick={() => view.select(value)}
          >
            {labels[value]}
            {value === 'todo' && badge && (
              <bdi dir="ltr" aria-hidden="true" className="ms-1 tabular-nums">
                {badge}
              </bdi>
            )}
          </button>
        ))}
        <DropdownMenu
          dir={isRtl ? 'rtl' : 'ltr'}
          open={open}
          onOpenChange={view.setOpen}
        >
          <DropdownMenuTrigger
            aria-label={labels.menu}
            className={`${control} ms-auto grid min-w-9 place-items-center pointer-coarse:min-w-11`}
          >
            <ListFilterIcon size={16} aria-hidden />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            collisionPadding={8}
            aria-label={labels.menu}
            className="w-64 max-w-[calc(100vw-1rem)]"
          >
            {!complete && (
              <DropdownMenuLabel role="status">
                {labels[coverage]}
              </DropdownMenuLabel>
            )}
            <DropdownMenuRadioGroup value={filter}>
              <DropdownMenuRadioItem
                value="all"
                onSelect={() => view.select('all')}
                className="min-h-8 pointer-coarse:min-h-11"
              >
                {labels.all}
              </DropdownMenuRadioItem>
              <DropdownMenuSeparator />
              {states.map(option)}
              <DropdownMenuSeparator />
              <DropdownMenuLabel>{labels.reasons}</DropdownMenuLabel>
              {reasons.map(option)}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {filter === 'all' ? (
        children
      ) : (
        <section
          aria-label={labels[filter]}
          className="min-w-0 px-2 text-xs text-foreground [overflow-wrap:anywhere]"
        >
          <div
            ref={status}
            role="status"
            tabIndex={-1}
            className="px-2 py-1 text-muted-foreground"
          >
            {labels[filter]}{' '}
            <bdi className="tabular-nums">{count(visible.length)}</bdi>
            {!complete && (
              <div>
                {labels[coverage]}
                {(coverage !== 'loading' || retrying !== 'idle') && onRetry && (
                  <button
                    ref={setRetryButton}
                    type="button"
                    className={`${control} underline aria-disabled:opacity-50`}
                    aria-disabled={coverage === 'loading' || undefined}
                    onClick={() => {
                      if (coverage === 'loading') return;
                      setRetrying('pending');
                      onRetry();
                    }}
                  >
                    {labels.retry}
                  </button>
                )}
              </div>
            )}
            {complete && !visible.length && <div>{labels.empty}</div>}
          </div>
          <TooltipProvider delayDuration={300} disableHoverableContent>
            <ul className="m-0 list-none p-0">
              {visible.map((row) => {
                const title = row.title || row.sessionId;
                const reason = reasonText(row);
                return (
                  <li key={JSON.stringify([row.workspaceCwd, row.sessionId])}>
                    <ActionRowTooltip title={title} reason={reason}>
                      <button
                        type="button"
                        className="grid min-h-11 w-full grid-cols-[minmax(0,1fr)_fit-content(50%)] items-center gap-x-2 gap-y-0.5 rounded-md px-2 py-1.5 text-start hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=page]:bg-accent"
                        aria-current={row.current ? 'page' : undefined}
                        onClick={() => onSelect(row)}
                      >
                        <bdi className="truncate text-sm font-medium [@media(any-pointer:coarse)]:whitespace-normal">
                          {title}
                        </bdi>
                        {reason && (
                          <span className="min-w-0 truncate font-medium [@media(any-pointer:coarse)]:whitespace-normal">
                            {reason}
                          </span>
                        )}
                        <span className="col-span-2 text-muted-foreground">
                          <bdi>{row.workspaceLabel || row.workspaceCwd}</bdi>
                          {row.pullRequests?.map((pr) => (
                            <span key={pr}>
                              {' '}
                              · <bdi>{pr}</bdi>
                            </span>
                          ))}
                        </span>
                      </button>
                    </ActionRowTooltip>
                  </li>
                );
              })}
            </ul>
          </TooltipProvider>
        </section>
      )}
    </>
  );
}
