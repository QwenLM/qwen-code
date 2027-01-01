import { createContext, useContext } from 'react';
import { useI18n } from '../../i18n';
import { formatDuration } from '../messages/StatsMessage';
import type { SessionUsagePanelSnapshot } from './tokenUsageTotals';
import { UsageSection } from './UsageSection';

type Status = Pick<
  SessionUsagePanelSnapshot,
  'sessionId' | 'workspaceCwd' | 'usageHistory'
>;
export type UsageNavigationResolver = ((
  status: Status,
  promptId: string,
) => (() => void) | undefined) & {
  getPromptPreview?: (status: Status, promptId: string) => string | undefined;
};
export const UsageNavigation = createContext<
  UsageNavigationResolver | undefined
>(undefined);

const EVENT_KEYS = {
  retry: 'tokenUsage.history.retry',
  compression: 'tokenUsage.history.compression',
  modelChange: 'tokenUsage.history.modelChange',
} as const;

export function UsageHistory({ status }: { status: Status }) {
  const { language, t } = useI18n();
  const navigate = useContext(UsageNavigation);
  const history = status.usageHistory;
  if (!history || (!history.minutes.length && !history.turns.length))
    return null;
  const dayKey = new Intl.DateTimeFormat(language, {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  });
  const shortDay = new Intl.DateTimeFormat(language, {
    month: 'numeric',
    day: 'numeric',
  });
  const minuteSameDay =
    history.minutes.length > 0 &&
    history.minutes.every(
      (m) =>
        dayKey.format(m.startMs) === dayKey.format(history.minutes[0].startMs),
    );
  const turnSameDay =
    history.turns.length > 0 &&
    history.turns.every(
      (turn) =>
        dayKey.format(turn.startMs) === dayKey.format(history.turns[0].startMs),
    );
  const minuteClock = new Intl.DateTimeFormat(language, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const compactMinuteClock = new Intl.DateTimeFormat(language, {
    ...(minuteSameDay ? {} : { month: 'numeric', day: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const turnClock = new Intl.DateTimeFormat(language, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const compactTurnClock = new Intl.DateTimeFormat(language, {
    ...(turnSameDay ? {} : { month: 'numeric', day: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const peak = Math.max(1, ...history.minutes.map((m) => m.contextTokens ?? 0));
  return (
    <UsageSection
      id="history"
      title={t('tokenUsage.history.title')}
      summary={history.truncated ? t('tokenUsage.history.truncated') : null}
      lazy
    >
      {!!history.minutes.length && (
        <div className="max-h-64 overflow-auto py-2 text-xs tabular-nums">
          <table className="w-full text-end whitespace-nowrap">
            <caption className="caption-top mb-1.5 text-start text-[11px] font-medium text-muted-foreground">
              {minuteSameDay
                ? `${t('tokenUsage.history.minutesSection')} · ${shortDay.format(history.minutes[0].startMs)}`
                : t('tokenUsage.history.minutesSection')}
            </caption>
            <thead>
              <tr>
                {[
                  '',
                  t('tokenUsage.history.requests'),
                  t('tokenUsage.history.errors'),
                  t('tokenUsage.history.avg'),
                  t('tokenUsage.history.cache'),
                  t('tokenUsage.history.context'),
                ].map((s, i) => (
                  <th
                    key={i}
                    className={`px-1 pb-1 font-medium text-muted-foreground ${i === 0 ? 'text-start' : 'text-end'}`}
                  >
                    {s}
                  </th>
                ))}
              </tr>
            </thead>
            {history.minutes
              .slice()
              .reverse()
              .map((m) => {
                const rate = m.cacheInput
                  ? (100 * m.cached) / m.cacheInput
                  : undefined;
                const events = (
                  ['retry', 'compression', 'modelChange'] as const
                ).filter((k) => m[k]);
                return (
                  <tbody key={m.startMs}>
                    <tr>
                      <td
                        className="py-0.5 pr-1 text-start"
                        title={minuteClock.format(m.startMs)}
                      >
                        {compactMinuteClock.format(m.startMs)}
                      </td>
                      <td className="px-1 py-0.5">{m.requests}</td>
                      <td className="px-1 py-0.5">{m.errors}</td>
                      <td className="px-1 py-0.5">
                        {m.requests
                          ? formatDuration(
                              Math.round(m.durationMs / m.requests),
                            )
                          : '—'}
                      </td>
                      <td className="px-1 py-0.5">
                        {rate === undefined ? (
                          '—'
                        ) : (
                          <>
                            {rate.toFixed(1)}%
                            <div
                              className="h-1 rounded bg-primary"
                              style={{
                                width: `${Math.min(100, Math.max(0, rate))}%`,
                              }}
                            />
                          </>
                        )}
                      </td>
                      <td className="pl-1 py-0.5">
                        {m.contextTokens === undefined ? (
                          '—'
                        ) : (
                          <>
                            {m.contextTokens.toLocaleString(language)}
                            <div
                              className="h-1 rounded bg-muted-foreground"
                              style={{
                                width: `${(100 * m.contextTokens) / peak}%`,
                              }}
                            />
                          </>
                        )}
                      </td>
                    </tr>
                    {!!events.length && (
                      <tr>
                        <td colSpan={6} className="pt-0 pb-1.5 pl-2 text-start">
                          <div className="flex flex-wrap gap-1 border-l-2 border-border pl-2 text-[11px] text-primary">
                            {events.map((k) => (
                              <span
                                key={k}
                                className="rounded bg-muted px-1.5 py-0.5 font-medium"
                              >
                                {t(EVENT_KEYS[k])} ×{m[k]}
                              </span>
                            ))}
                          </div>
                        </td>
                      </tr>
                    )}
                  </tbody>
                );
              })}
          </table>
        </div>
      )}
      {!!history.turns.length && (
        <div className="mt-2 max-h-56 overflow-auto pb-2 text-xs tabular-nums">
          <table className="w-full text-end whitespace-nowrap">
            <caption className="caption-top mb-1.5 text-start text-[11px] font-medium text-muted-foreground">
              {t('tokenUsage.history.turns')}
            </caption>
            <thead>
              <tr>
                {[
                  turnSameDay &&
                  (!history.minutes.length ||
                    !minuteSameDay ||
                    dayKey.format(history.turns[0].startMs) !==
                      dayKey.format(history.minutes[0].startMs))
                    ? shortDay.format(history.turns[0].startMs)
                    : '',
                  t('tokenUsage.history.requests'),
                  t('tokenUsage.history.errors'),
                  t('tokenUsage.history.tools'),
                  t('tokenUsage.history.slow'),
                ].map((s, i) => (
                  <th
                    key={i}
                    className={`px-1 pb-1 font-medium text-muted-foreground ${i === 0 ? 'text-start' : 'text-end'}`}
                  >
                    {s}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {history.turns
                .slice()
                .reverse()
                .map((turn) => {
                  const jump = turn.daemonPromptId
                    ? navigate?.(status, turn.daemonPromptId)
                    : undefined;
                  const promptPreview = turn.daemonPromptId
                    ? navigate?.getPromptPreview?.(status, turn.daemonPromptId)
                    : undefined;
                  const timeLabel = compactTurnClock.format(turn.startMs);
                  const fullTimeLabel = turnClock.format(turn.startMs);
                  const durationText = turn.requests
                    ? formatDuration(turn.slowestMs)
                    : '—';
                  return (
                    <tr
                      key={turn.turnId}
                      className="border-t border-border/40 align-top"
                    >
                      <td
                        className="py-1 pr-2 text-start"
                        title={fullTimeLabel}
                      >
                        <div>{timeLabel}</div>
                        {promptPreview && (
                          <div
                            className="max-w-[140px] truncate text-[11px] font-normal text-muted-foreground"
                            title={promptPreview}
                          >
                            {promptPreview}
                          </div>
                        )}
                      </td>
                      <td className="px-1 py-1">{turn.requests}</td>
                      <td className="px-1 py-1">{turn.errors}</td>
                      <td className="px-1 py-1">
                        {turn.tools === undefined ? '—' : turn.tools}
                      </td>
                      <td className="pl-1 py-1 text-end">
                        {!turn.requests ? (
                          '—'
                        ) : jump ? (
                          <button
                            type="button"
                            className="cursor-pointer text-primary underline"
                            title={t('tokenUsage.history.jump')}
                            aria-label={`${t('tokenUsage.history.jump')} · ${fullTimeLabel}`}
                            onClick={jump}
                          >
                            {durationText} ↗
                          </button>
                        ) : (
                          durationText
                        )}
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>
      )}
    </UsageSection>
  );
}
