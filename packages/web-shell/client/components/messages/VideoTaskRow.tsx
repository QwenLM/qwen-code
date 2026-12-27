import { createContext, useContext, useState } from 'react';
import type { DaemonVideoTaskSnapshot } from '@qwen-code/sdk/daemon';
import { useSharedNow } from '../../hooks/useSharedNow';
import { useI18n } from '../../i18n';
import { formatRuntime } from '../../utils/formatRuntime';
import { Button } from '../ui/button';
import styles from './TasksStatusMessage.module.css';

type RetryDownload = (
  sessionId: string,
  taskId: string,
) => Promise<{ retried: boolean }>;

export const VideoTasksContext = createContext<
  | {
      tasks: readonly DaemonVideoTaskSnapshot[];
      refresh: () => void;
      retryDownload?: RetryDownload;
    }
  | undefined
>(undefined);

export function InlineVideoTask({
  toolCallId,
  receipt,
}: {
  toolCallId: string;
  receipt: string | null;
}) {
  const context = useContext(VideoTasksContext);
  const taskId = receipt?.match(/\bvid_[a-f0-9]{32}\b/)?.[0];
  const matches = context?.tasks.filter(
    (item) => item.toolCallId === toolCallId,
  );
  const task = taskId
    ? matches?.find((item) => item.taskId === taskId)
    : matches?.length === 1
      ? matches[0]
      : undefined;
  return task ? (
    <VideoTaskRow task={task} retryDownload={context?.retryDownload} />
  ) : null;
}

export function VideoTaskRow({
  task,
  retryDownload,
}: {
  task: DaemonVideoTaskSnapshot;
  retryDownload?: RetryDownload;
}) {
  const { t } = useI18n();
  const context = useContext(VideoTasksContext);
  const [retrying, setRetrying] = useState(false);
  const [failed, setFailed] = useState(false);
  const { active } = task;
  const now = useSharedNow(active);
  const retry = async () => {
    setRetrying(true);
    setFailed(false);
    try {
      const result = await retryDownload?.(task.sessionId, task.taskId);
      if (result?.retried) context?.refresh();
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setRetrying(false);
    }
  };
  return (
    <div className={styles.task}>
      <div>
        {t('tasks.video')} · {task.operation} · {t(`tasks.${task.phase}`)}
        {active && ' · ' + formatRuntime(Math.max(0, now - task.createdAt))}
      </div>
      {task.outputs.map((output) => (
        <div key={output.role} className={styles.secondary}>
          {t(`tasks.${output.role}`)} ·{' '}
          {output.workspacePath ?? t(`tasks.${output.state}`)}
        </div>
      ))}
      {task.error && <div className={styles.warning}>{task.error}</div>}
      {task.canRetry && retryDownload && (
        <>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={retrying}
            onClick={() => void retry()}
          >
            {t('tasks.retryDownload')}
          </Button>
          {failed && <div role="alert">{t('tasks.retryDownloadFailed')}</div>}
        </>
      )}
    </div>
  );
}
