/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MANAGED_LIFECYCLE_MESSAGES_RU } from './components/managed/managed-lifecycle-messages.js';
import { MESSAGE_DELETION_MESSAGES_RU } from './components/message-deletion-messages.js';
import { TURN_BOOKMARKS_MESSAGES_RU } from './components/turn-bookmarks-messages.js';
import { REPLY_QUOTE_MESSAGES_RU } from './utils/reply-quote-messages.js';
import { TRAJECTORY_EXECUTION_MESSAGES_RU } from './trajectory/execution-messages.js';
import { FILES_MESSAGES_RU } from './components/artifacts/files-messages.js';
import { TOKEN_USAGE_MESSAGES_RU } from './components/artifacts/token-usage-messages.js';
import { COMPOSER_COMPRESSION_STRIP_MESSAGES_RU } from './components/composer/composer-compression-strip-messages.js';
import { CONTEXT_COMPRESSION_MODES_MESSAGES_RU } from './components/composer/context-compression-modes-messages.js';
import { TRAJECTORY_FILTER_MESSAGES_RU } from './trajectory/filter-messages.js';
import { TRAJECTORY_WINDOW_MESSAGES_RU } from './trajectory/window-messages.js';
import { VOICE_MESSAGES_RU } from './voice/messages.js';
import { LIVE_MESSAGES_RU } from './live/messages.js';
import { SHELL_MODE_MESSAGES_RU } from './components/composer/shell-mode-messages.js';
import { MCP_APP_MESSAGES_RU } from './mcp-app/messages.js';
import { COLLAB_MESSAGES_RU } from './components/workspace-agents/messages.js';
import { SETTINGS_MESSAGES_RU } from './settings/messages.js';
import { MANAGED_TASK_MESSAGES_RU } from './components/managed/managed-task-messages.js';
import { BROWSER_NOTIFICATION_MESSAGES_RU } from './browser-notifications/messages.js';
import { READ_ALOUD_MESSAGES_RU } from './read-aloud/messages.js';
import { WORKSPACE_REGISTRATION_MESSAGES_RU } from './components/managed/managed-workspace-messages.js';
import { ARTIFACT_LIBRARY_MESSAGES_RU } from './components/managed/managed-artifact-library-messages.js';
import { WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_RU } from './components/artifacts/workspace-artifact-library-messages.js';
import { CONTEXT_COMPRESSION_UX_MESSAGES_RU } from './components/context-compression-ux-messages.js';
import { ARCHIVED_SESSIONS_MESSAGES_RU } from './components/sidebar/archived-sessions-messages.js';
import { PR_ATTENTION_MESSAGES_RU } from './components/sidebar/pr-attention-messages.js';
import { PR_DISCUSSION_MESSAGES_RU } from './components/pr/pr-discussion-messages.js';
import { SESSION_STACK_MESSAGES_RU } from './components/sidebar/session-stack-lifecycle-messages.js';
import { BACKGROUND_STATUS_MESSAGES_RU } from './components/background-status-messages.js';
import { WORKSPACE_PAGINATION_MESSAGES_RU } from './components/sidebar/workspace-pagination-messages.js';
import { WORKING_FOLD_MESSAGES_RU } from './components/sidebar/working-fold-messages.js';
import { DAEMON_STATUS_CONTROLS_MESSAGES_RU } from './components/dialogs/daemon-status-controls-messages.js';
import { DAEMON_STATUS_MESSAGES_RU } from './components/dialogs/daemon-status-messages.js';
import { DAEMON_CLEANUP_MESSAGES_RU } from './components/dialogs/daemon-cleanup-messages.js';
import { DAEMON_LOGS_MESSAGES_RU } from './components/dialogs/daemon-logs-messages.js';
import { FONT_SCALE_MESSAGES_RU } from './typography/font-scale-messages.js';
import { CHAT_NOISE_MODE_MESSAGES_RU } from './chat-noise-mode/chat-noise-mode-messages.js';
import { CARE_MODE_MESSAGES_RU } from './care-mode/care-mode-messages.js';
import { SPREADSHEET_MESSAGES_RU } from './components/artifacts/spreadsheet-messages.js';
import { MARKDOWN_TABLE_CONTROLS_MESSAGES_RU } from './components/messages/markdown-table-controls-messages.js';
import { OVERVIEW_MESSAGES_RU } from './components/overview/overview-messages.js';
import { TRANSCRIPT_TOO_LARGE_MESSAGES_RU } from './components/transcript-too-large-messages.js';
import { DAEMON_OPS_MESSAGES_RU } from './components/dialogs/daemon-ops-messages.js';
import { LOCAL_WORKSPACE_MANAGED_IMPORT_MESSAGES_RU } from './components/managed/local-workspace-managed-import-messages.js';
import { WORKSPACE_PRS_S1_MESSAGES_RU } from './components/dialogs/workspace-prs-s1-messages.js';
import { WORKSPACE_PRS_S2_MESSAGES_RU } from './components/dialogs/workspace-prs-s2-messages.js';
import { WORKSPACE_PRS_S3_MESSAGES_RU } from './components/dialogs/workspace-prs-s3-messages.js';
import { WORKSPACE_PRS_S4_MESSAGES_RU } from './components/dialogs/workspace-prs-s4-messages.js';
import { SKILL_EDITOR_MESSAGES_RU } from './components/skills/skill-editor-messages.js';
import { PR_PANEL_MESSAGES_RU } from './components/pr-panel/pr-panel-messages.js';
import { WATCH_FLEET_MESSAGES_RU } from './components/autofixPr/watch-fleet-messages.js';
import { WATCH_FIX_CHECK_MESSAGES_RU } from './components/watch-fix-check-messages.js';
import { MANAGED_LOCAL_OPS_MESSAGES_RU } from './components/managed/managed-local-ops-messages.js';
import { MONITOR_MESSAGES_RU } from './components/monitor/monitor-messages.js';
import { WORKTREE_LOCK_MESSAGES_RU } from './components/dialogs/worktree-lock-messages.js';
import { SCHEDULED_TASK_WEBHOOK_MESSAGES_RU } from './components/dialogs/scheduled-task-webhook-messages.js';
import { LIVE_COMMAND_MESSAGES } from './components/messages/live-command-messages.js';
import { TASK_OBSERVABILITY_MESSAGES_RU } from './components/tasks/task-observability-messages.js';
import { NEW_SESSION_POLICY_MESSAGES_RU } from './components/new-session-policy-messages.js';
import { PORTABLE_SESSION_MESSAGES_RU } from './components/dialogs/portable-session-messages.js';
import { GOAL_STAGES_MESSAGES_RU } from './components/workflow/goal-stages-messages.js';
import { TEAM_PANEL_MESSAGES_RU } from './components/team/team-messages.js';
import { SWARM_PANEL_MESSAGES_RU } from './components/swarm/swarm-messages.js';
import { ARTIFACT_LIST_MESSAGES_RU } from './components/artifacts/artifact-list-messages.js';
import { EVENT_INBOX_MESSAGES_RU } from './components/event-inbox/event-inbox-messages.js';
import { CHANNELS_HUB_MESSAGES_RU } from './components/channels/channels-hub-messages.js';
import { WORKSPACE_REMOVAL_MESSAGES_RU } from './components/workspaces/workspace-removal-messages.js';
import { MANAGED_MCP_MESSAGES_RU } from './components/managed/managed-mcp-messages.js';
// The Russian catalog is split so `--mode transcript` can stub these
// modules (see vite.lib.config.ts). Exported HTML would otherwise ship a
// third full UI dictionary to every reader.
import { RU_PART1 } from './i18n-ru-part1.js';
import { RU_PART2 } from './i18n-ru-part2.js';
import { RU_PART3 } from './i18n-ru-part3.js';
import { RU_PART4 } from './i18n-ru-part4.js';
import { RU_PART5 } from './i18n-ru-part5.js';
import { RU_PART6 } from './i18n-ru-part6.js';
import { RU_REMAINDER } from './i18n-ru-remainder.js';
import type { Messages } from './i18n.js';

export const RU: Messages = {
  ...RU_PART1,
  ...RU_PART2,
  ...RU_PART3,
  ...RU_PART4,
  ...RU_PART5,
  ...RU_PART6,
  ...RU_REMAINDER,
  ...FILES_MESSAGES_RU,
  ...TOKEN_USAGE_MESSAGES_RU,
  ...COMPOSER_COMPRESSION_STRIP_MESSAGES_RU,
  ...CONTEXT_COMPRESSION_MODES_MESSAGES_RU,
  ...MESSAGE_DELETION_MESSAGES_RU,
  ...TURN_BOOKMARKS_MESSAGES_RU,
  ...REPLY_QUOTE_MESSAGES_RU,
  ...BROWSER_NOTIFICATION_MESSAGES_RU,
  ...READ_ALOUD_MESSAGES_RU,
  ...MCP_APP_MESSAGES_RU,
  ...VOICE_MESSAGES_RU,
  ...SHELL_MODE_MESSAGES_RU,
  ...LIVE_MESSAGES_RU,
  ...COLLAB_MESSAGES_RU,
  ...SETTINGS_MESSAGES_RU,
  ...MANAGED_TASK_MESSAGES_RU,
  ...MANAGED_LIFECYCLE_MESSAGES_RU,
  ...WORKSPACE_REGISTRATION_MESSAGES_RU,
  ...ARTIFACT_LIBRARY_MESSAGES_RU,
  ...WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_RU,
  ...CONTEXT_COMPRESSION_UX_MESSAGES_RU,
  ...MANAGED_MCP_MESSAGES_RU,
  ...TRAJECTORY_EXECUTION_MESSAGES_RU,
  ...TRAJECTORY_FILTER_MESSAGES_RU,
  ...TRAJECTORY_WINDOW_MESSAGES_RU,
  ...ARCHIVED_SESSIONS_MESSAGES_RU,
  ...PR_ATTENTION_MESSAGES_RU,
  ...PR_DISCUSSION_MESSAGES_RU,
  ...SESSION_STACK_MESSAGES_RU,
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : BACKGROUND_STATUS_MESSAGES_RU),
  ...WORKSPACE_PAGINATION_MESSAGES_RU,
  ...WORKING_FOLD_MESSAGES_RU,
  ...DAEMON_STATUS_CONTROLS_MESSAGES_RU,
  ...DAEMON_STATUS_MESSAGES_RU,
  ...DAEMON_CLEANUP_MESSAGES_RU,
  ...DAEMON_LOGS_MESSAGES_RU,
  ...FONT_SCALE_MESSAGES_RU,
  ...CHAT_NOISE_MODE_MESSAGES_RU,
  ...CARE_MODE_MESSAGES_RU,
  ...SPREADSHEET_MESSAGES_RU,
  ...MARKDOWN_TABLE_CONTROLS_MESSAGES_RU,
  ...OVERVIEW_MESSAGES_RU,
  ...TRANSCRIPT_TOO_LARGE_MESSAGES_RU,
  ...DAEMON_OPS_MESSAGES_RU,
  ...LOCAL_WORKSPACE_MANAGED_IMPORT_MESSAGES_RU,
  ...WORKSPACE_PRS_S1_MESSAGES_RU,
  ...WORKSPACE_PRS_S2_MESSAGES_RU,
  ...WORKSPACE_PRS_S3_MESSAGES_RU,
  ...WORKSPACE_PRS_S4_MESSAGES_RU,
  ...SKILL_EDITOR_MESSAGES_RU,
  ...PR_PANEL_MESSAGES_RU,
  ...WATCH_FLEET_MESSAGES_RU,
  ...WATCH_FIX_CHECK_MESSAGES_RU,
  ...MANAGED_LOCAL_OPS_MESSAGES_RU,
  ...MONITOR_MESSAGES_RU,
  ...WORKTREE_LOCK_MESSAGES_RU,
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'worktreeRestore.capacity':
          'Достигнут предел сеансов или процессов. Проверьте состояние после освобождения ресурсов.',
        'worktreeRestore.untrusted':
          'Рабочая область не является доверенной. Проверьте исходный каталог и настройки доверия.',
        'worktreeRestore.runtime':
          'Рабочая область не готова. Перед повторной попыткой проверьте её состояние.',
        'worktreeRestore.unavailable':
          'Не удалось восстановить снимок. Обновите список сеансов и проверьте доступность снимка в исходной рабочей области.',
        'worktreeRestore.retryAvailable': (v) =>
          `Чтобы повторить попытку, нажмите «${v?.action}» над полем ввода.`,
        'worktreeRestore.busy':
          'Сеанс занят. Дождитесь завершения операции и обновите список сеансов.',
        'worktreeRestore.overloaded':
          'Сервер перегружен. Проверьте состояние сеанса позже.',
        'worktreeRestore.unsupported':
          'Здесь восстановление снимков не поддерживается. Проверьте сеанс в исходной рабочей области.',
        'worktreeRestore.workspace':
          'Рабочая область не совпадает. Проверьте исходную рабочую область и каталог сеанса.',
        'worktreeRestore.session':
          'Не удалось однозначно определить активный сеанс. Обновите список и проверьте архив.',
        'worktreeRestore.superseded':
          'Этот сеанс рабочего дерева был заменён более новым сеансом. Обновите список сеансов и откройте замещающий сеанс.',
        'worktreeRestore.checkout':
          'Рабочее дерево отсутствует или недоступно. Проверьте исходный каталог и права доступа.',
        'worktreeRestore.integrity':
          'Не удалось проверить рабочее дерево. Перед изменениями проверьте владельца и метаданные.',
        'worktreeRestore.unknown':
          'Не удалось подтвердить восстановление снимка. Перед повторной попыткой проверьте соединение и обновите список сеансов.',
        'worktreeRestore.openFailed':
          'Снимок восстановлен, но сеанс не открылся. Обновите список и снова откройте сеанс.',
      }),
  ...SCHEDULED_TASK_WEBHOOK_MESSAGES_RU,
  ...LIVE_COMMAND_MESSAGES.ru,
  ...TASK_OBSERVABILITY_MESSAGES_RU,
  ...NEW_SESSION_POLICY_MESSAGES_RU,
  ...PORTABLE_SESSION_MESSAGES_RU,
  ...GOAL_STAGES_MESSAGES_RU,
  ...TEAM_PANEL_MESSAGES_RU,
  ...SWARM_PANEL_MESSAGES_RU,
  ...ARTIFACT_LIST_MESSAGES_RU,
  ...EVENT_INBOX_MESSAGES_RU,
  ...CHANNELS_HUB_MESSAGES_RU,
  ...WORKSPACE_REMOVAL_MESSAGES_RU,
  'sidebar.sessionPrOpenExternal': (v) =>
    `Открыть пул-реквест #${v?.number ?? ''} на GitHub`,
};
