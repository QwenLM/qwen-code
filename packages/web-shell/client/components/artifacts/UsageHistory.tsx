import { createContext, useContext } from 'react';
import type { DaemonSessionStatsStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { UsageSection } from './UsageSection';

type Status = Pick<
  DaemonSessionStatsStatus,
  'sessionId' | 'workspaceCwd' | 'usageHistory'
>;
export type UsageNavigationResolver = (
  status: Status,
  promptId: string,
) => (() => void) | undefined;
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
  const minuteClock = new Intl.DateTimeFormat(language, {
    month: 'numeric',
    day: 'numeric',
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
  const peak = Math.max(1, ...history.minutes.map((m) => m.contextTokens ?? 0));
  return (
    <UsageSection
      id="history"
      title={t('tokenUsage.history.title')}
      summary={history.truncated ? t('tokenUsage.history.truncated') : null}
    >
      {!!history.minutes.length && (
        <div className="max-h-64 overflow-auto py-2 text-xs tabular-nums">
          <table className="w-full text-end whitespace-nowrap">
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
                    className="px-1 font-medium text-muted-foreground"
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
                      <td>{minuteClock.format(m.startMs)}</td>
                      <td>{m.requests}</td>
                      <td>{m.errors}</td>
                      <td>
                        {m.requests
                          ? Math.round(m.durationMs / m.requests)
                          : '—'}
                      </td>
                      <td>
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
                      <td>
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
                        <td colSpan={6} className="text-start text-primary">
                          {events
                            .map((k) => `${t(EVENT_KEYS[k])} ×${m[k]}`)
                            .join(' · ')}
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
        <div className="max-h-48 overflow-auto pb-3 text-xs tabular-nums">
          <table className="w-full whitespace-nowrap">
            <caption className="sr-only">
              {t('tokenUsage.history.turns')}
            </caption>
            <thead>
              <tr>
                {[
                  '',
                  t('tokenUsage.history.requests'),
                  t('tokenUsage.history.errors'),
                  t('tokenUsage.history.tools'),
                  t('tokenUsage.history.slow'),
                ].map((s, i) => (
                  <th
                    key={i}
                    className="px-1 font-medium text-muted-foreground"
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
                  const timeLabel = turnClock.format(turn.startMs);
                  return (
                    <tr key={turn.turnId} className="text-center">
                      <td>{timeLabel}</td>
                      <td>{turn.requests}</td>
                      <td>{turn.errors}</td>
                      <td>{turn.tools}</td>
                      <td>
                        {!turn.requests ? (
                          '—'
                        ) : jump ? (
                          <button
                            type="button"
                            className="cursor-pointer text-primary underline"
                            title={t('tokenUsage.history.jump')}
                            aria-label={`${t('tokenUsage.history.jump')} · ${timeLabel}`}
                            onClick={jump}
                          >
                            {turn.slowestMs} ↗
                          </button>
                        ) : (
                          turn.slowestMs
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
