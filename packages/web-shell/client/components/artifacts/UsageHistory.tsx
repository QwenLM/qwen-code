import { createContext, useContext } from 'react';
import type { DaemonSessionStatsStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import styles from './TokenUsagePanel.module.css';

type Status = Pick<
  DaemonSessionStatsStatus,
  'sessionId' | 'workspaceCwd' | 'usageHistory'
>;
export const UsageNavigation = createContext<
  ((status: Status, promptId: string) => (() => void) | undefined) | undefined
>(undefined);

const labels = {
  en: {
    history: 'Live history · 1 min',
    cache: 'Cache hit',
    context: 'Last input',
    avg: 'Avg ms',
    requests: 'Calls',
    errors: 'Errors',
    tools: 'Tools',
    turns: 'User turns',
    slow: 'Slowest (ms)',
    cut: 'Older data omitted',
    retry: 'Retry',
    compression: 'Compression',
    modelChange: 'Model switch',
    jump: 'Go to turn',
  },
  zh: {
    history: '实时历史 · 分钟',
    cache: '缓存命中',
    context: '末次输入',
    avg: '平均毫秒',
    requests: '请求',
    errors: '失败',
    tools: '工具',
    turns: '用户轮次',
    slow: '最慢（毫秒）',
    cut: '较早数据已截断',
    retry: '重试',
    compression: '压缩',
    modelChange: '模型切换',
    jump: '跳转到轮次',
  },
};

export function UsageHistory({ status }: { status: Status }) {
  const { language } = useI18n();
  const navigate = useContext(UsageNavigation);
  const text = language.startsWith('zh') ? labels.zh : labels.en;
  const history = status.usageHistory;
  if (!history || (!history.minutes.length && !history.turns.length))
    return null;
  const time = new Intl.DateTimeFormat(language, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const peak = Math.max(1, ...history.minutes.map((m) => m.contextTokens ?? 0));
  return (
    <details className={styles.section} open>
      <summary className={styles.sectionHeader}>
        <span className={styles.sectionTitle}>{text.history}</span>
        {history.truncated && (
          <span className={styles.sectionSummary}>{text.cut}</span>
        )}
      </summary>
      <div className="max-h-64 overflow-auto py-2 text-xs tabular-nums">
        <table className="w-full text-end whitespace-nowrap">
          <thead>
            <tr>
              {[
                '',
                text.requests,
                text.errors,
                text.avg,
                text.cache,
                text.context,
              ].map((s) => (
                <th key={s} className="px-1 font-medium text-muted-foreground">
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
                    <td>{time.format(m.startMs)}</td>
                    <td>{m.requests}</td>
                    <td>{m.errors}</td>
                    <td>
                      {m.requests ? Math.round(m.durationMs / m.requests) : '—'}
                    </td>
                    <td>
                      {rate === undefined ? (
                        '—'
                      ) : (
                        <>
                          {rate.toFixed(1)}%
                          <div
                            className="h-1 rounded bg-primary"
                            style={{ width: `${rate}%` }}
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
                        {events.map((k) => `${text[k]} ×${m[k]}`).join(' · ')}
                      </td>
                    </tr>
                  )}
                </tbody>
              );
            })}
        </table>
      </div>
      {!!history.turns.length && (
        <div className="max-h-48 overflow-auto pb-3 text-xs tabular-nums">
          <table className="w-full whitespace-nowrap">
            <thead>
              <tr>
                {[
                  text.turns,
                  text.requests,
                  text.errors,
                  text.tools,
                  text.slow,
                ].map((s) => (
                  <th
                    key={s}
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
                  return (
                    <tr key={turn.turnId} className="text-center">
                      <td>
                        {time.format(turn.startMs)}:
                        {String(new Date(turn.startMs).getSeconds()).padStart(
                          2,
                          '0',
                        )}
                      </td>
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
                            title={text.jump}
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
    </details>
  );
}
