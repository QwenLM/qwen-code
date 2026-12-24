import { useEffect, useMemo, useRef } from 'react';
import type { DaemonSessionTaskStatus } from '@qwen-code/sdk/daemon';
import { ArrowLeftIcon, GitBranchIcon } from 'lucide-react';
import type { ACPToolCall, TodoItem } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { PlanExecutionView } from '../messages/PlanExecutionView';
import {
  buildSessionWorkflowProjection,
  getDefaultWorkflowTodoId,
  type SessionWorkflowProjection,
} from './session-workflow-model';
import styles from './SessionWorkflowCockpit.module.css';

interface SessionWorkflowCockpitProps {
  sessionId: string;
  connected: boolean;
  sessionName?: string;
  workspaceCwd?: string;
  todos: readonly TodoItem[];
  tools: readonly ACPToolCall[];
  tasks: readonly DaemonSessionTaskStatus[];
  /**
   * The projection shared by every workflow surface for this render. The app
   * derives it once (it also feeds the inspector beside this cockpit); when
   * absent — a standalone mount, a test — it is derived from the raw props.
   */
  projection?: SessionWorkflowProjection;
  selectedTodoId?: string;
  onSelectedTodoIdChange: (todoId: string | undefined) => void;
  onBackToChat: () => void;
  onOpenSubagent: (tool: ACPToolCall) => void;
  showStepDetails?: boolean;
  /** Opts into the Goal Stages dot-grid canvas; the legacy cockpit stays plain. */
  goalStagesMode?: boolean;
}

export function SessionWorkflowCockpit({
  sessionId,
  connected,
  sessionName,
  workspaceCwd,
  todos,
  tools,
  tasks,
  projection: sharedProjection,
  selectedTodoId,
  onSelectedTodoIdChange,
  onBackToChat,
  onOpenSubagent,
  showStepDetails = false,
  goalStagesMode = false,
}: SessionWorkflowCockpitProps) {
  const { t } = useI18n();
  const backButtonRef = useRef<HTMLButtonElement>(null);
  // Fallback only: with a shared projection this memo returns the passed-in
  // object without rebuilding, and the embedded graph reuses it too, so one
  // render of the whole workflow surface derives the projection once.
  const projection = useMemo(
    () =>
      sharedProjection ?? buildSessionWorkflowProjection(todos, tools, tasks),
    [sharedProjection, tasks, todos, tools],
  );
  const defaultTodoId = getDefaultWorkflowTodoId(todos, projection);

  useEffect(() => {
    if (!projection.todosById.has(selectedTodoId ?? '')) {
      onSelectedTodoIdChange(defaultTodoId);
    }
  }, [
    defaultTodoId,
    onSelectedTodoIdChange,
    projection.todosById,
    selectedTodoId,
  ]);

  useEffect(() => {
    backButtonRef.current?.focus();
  }, []);

  if (todos.length === 0) {
    return (
      <div className={styles.emptyCockpit} data-testid="cockpit-empty">
        <GitBranchIcon aria-hidden="true" />
        <h1>{t('workflow.empty.title')}</h1>
        <p>{t('workflow.empty.copy')}</p>
        <button onClick={onBackToChat} ref={backButtonRef} type="button">
          {t('workflow.empty.action')}
        </button>
      </div>
    );
  }

  return (
    <div className={styles.cockpit} data-testid="session-workflow-cockpit">
      <header className={styles.header}>
        <div className={styles.identity}>
          <button
            className={styles.backButton}
            data-testid="workflow-back-to-chat"
            onClick={onBackToChat}
            ref={backButtonRef}
            type="button"
          >
            <ArrowLeftIcon className="rtl:-scale-x-100" aria-hidden="true" />
            {t('workflow.chatTitle')}
          </button>
          <div>
            <h1 title={sessionName}>
              {sessionName || t('workflow.session.defaultTitle')}
            </h1>
            <small>
              <span>{t('workflow.inspector.graphCanvas')}</span>
              <span
                className={styles.workspaceName}
                title={workspaceCwd || undefined}
              >
                {workspaceCwd?.split('/').at(-1) ||
                  t('workflow.session.workspace')}
              </span>
              <span className={styles.sessionRef}>{sessionId.slice(0, 8)}</span>
            </small>
          </div>
        </div>
        <div className={styles.headerStatus}>
          <span data-status={projection.taskStatusTone}>
            {t(projection.taskStatusI18nKey)}
          </span>
          <span data-connected={connected || undefined}>
            <span className={styles.connectionDot} />
            {t(
              connected
                ? 'workflow.connection.connected'
                : 'workflow.connection.reconnecting',
            )}
          </span>
        </div>
      </header>
      <main
        className={styles.canvas}
        data-goal-stages={goalStagesMode || undefined}
      >
        <PlanExecutionView
          hideTitle
          projection={projection}
          todos={todos}
          tools={tools}
          tasks={tasks}
          onOpenSubagent={onOpenSubagent}
          selection={{
            value: selectedTodoId,
            onChange: onSelectedTodoIdChange,
          }}
          showStepDetails={showStepDetails}
        />
      </main>
    </div>
  );
}
