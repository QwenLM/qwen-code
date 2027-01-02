import type { Messages } from './i18n.js';
import { BROWSER_NOTIFICATION_MESSAGES_AR } from './browser-notifications/messages.js';
import { READ_ALOUD_MESSAGES_AR } from './read-aloud/messages.js';
import { COLLAB_MESSAGES_AR } from './components/workspace-agents/messages.js';
import { FILES_MESSAGES_AR } from './components/artifacts/files-messages.js';
import { LIVE_MESSAGES_AR } from './live/messages.js';
import { SHELL_MODE_MESSAGES_AR } from './components/composer/shell-mode-messages.js';
import { MANAGED_LIFECYCLE_MESSAGES_AR } from './components/managed/managed-lifecycle-messages.js';
import { MANAGED_MCP_MESSAGES_AR } from './components/managed/managed-mcp-messages.js';
import { MANAGED_TASK_MESSAGES_AR } from './components/managed/managed-task-messages.js';
import { MCP_APP_MESSAGES_AR } from './mcp-app/messages.js';
import { MESSAGE_DELETION_MESSAGES_AR } from './components/message-deletion-messages.js';
import { TURN_BOOKMARKS_MESSAGES_AR } from './components/turn-bookmarks-messages.js';
import { REPLY_QUOTE_MESSAGES_AR } from './utils/reply-quote-messages.js';
import { SETTINGS_MESSAGES_AR } from './settings/messages.js';
import { TOKEN_USAGE_MESSAGES_AR } from './components/artifacts/token-usage-messages.js';
import { COMPOSER_COMPRESSION_STRIP_MESSAGES_AR } from './components/composer/composer-compression-strip-messages.js';
import { CONTEXT_COMPRESSION_MODES_MESSAGES_AR } from './components/composer/context-compression-modes-messages.js';
import { TRAJECTORY_EXECUTION_MESSAGES_AR } from './trajectory/execution-messages.js';
import { TRAJECTORY_FILTER_MESSAGES_AR } from './trajectory/filter-messages.js';
import { TRAJECTORY_WINDOW_MESSAGES_AR } from './trajectory/window-messages.js';
import { VOICE_MESSAGES_AR } from './voice/messages.js';
import { WORKSPACE_REGISTRATION_MESSAGES_AR } from './components/managed/managed-workspace-messages.js';
import { AR_INTERACTIVE_MESSAGES } from './i18n/ar-interactive.js';
import { AR_TRANSCRIPT_MESSAGES } from './i18n/ar-transcript.js';
import { DAEMON_STATUS_MESSAGES_AR } from './components/dialogs/daemon-status-messages.js';
import { PR_DISCUSSION_MESSAGES_AR } from './components/pr/pr-discussion-messages.js';
import { DAEMON_CLEANUP_MESSAGES_AR } from './components/dialogs/daemon-cleanup-messages.js';
import { DAEMON_LOGS_MESSAGES_AR } from './components/dialogs/daemon-logs-messages.js';
import { FONT_SCALE_MESSAGES_AR } from './typography/font-scale-messages.js';
import { CHAT_NOISE_MODE_MESSAGES_AR } from './chat-noise-mode/chat-noise-mode-messages.js';
import { CARE_MODE_MESSAGES_AR } from './care-mode/care-mode-messages.js';
import { SPREADSHEET_MESSAGES_AR } from './components/artifacts/spreadsheet-messages.js';
import { MARKDOWN_TABLE_CONTROLS_MESSAGES_AR } from './components/messages/markdown-table-controls-messages.js';
import { OVERVIEW_MESSAGES_AR } from './components/overview/overview-messages.js';
import { TRANSCRIPT_TOO_LARGE_MESSAGES_AR } from './components/transcript-too-large-messages.js';
import { EVENT_INBOX_MESSAGES_AR } from './components/event-inbox/event-inbox-messages.js';
import { CHANNELS_HUB_MESSAGES_AR } from './components/channels/channels-hub-messages.js';
import { SESSION_STACK_MESSAGES_AR } from './components/sidebar/session-stack-lifecycle-messages.js';
import { CONTEXT_COMPRESSION_UX_MESSAGES_AR } from './components/context-compression-ux-messages.js';
import { BACKGROUND_STATUS_MESSAGES_AR } from './components/background-status-messages.js';
import { ARCHIVED_SESSIONS_MESSAGES_AR } from './components/sidebar/archived-sessions-messages.js';
import { WORKSPACE_PAGINATION_MESSAGES_AR } from './components/sidebar/workspace-pagination-messages.js';
import { WORKING_FOLD_MESSAGES_AR } from './components/sidebar/working-fold-messages.js';
import { DAEMON_OPS_MESSAGES_AR } from './components/dialogs/daemon-ops-messages.js';
import { LOCAL_WORKSPACE_MANAGED_IMPORT_MESSAGES_AR } from './components/managed/local-workspace-managed-import-messages.js';
import { WORKSPACE_PRS_S1_MESSAGES_AR } from './components/dialogs/workspace-prs-s1-messages.js';
import { WORKSPACE_PRS_S2_MESSAGES_AR } from './components/dialogs/workspace-prs-s2-messages.js';
import { WORKSPACE_PRS_S3_MESSAGES_AR } from './components/dialogs/workspace-prs-s3-messages.js';
import { WORKSPACE_PRS_S4_MESSAGES_AR } from './components/dialogs/workspace-prs-s4-messages.js';
import { SKILL_EDITOR_MESSAGES_AR } from './components/skills/skill-editor-messages.js';
import { PR_PANEL_MESSAGES_AR } from './components/pr-panel/pr-panel-messages.js';
import { WATCH_FLEET_MESSAGES_AR } from './components/autofixPr/watch-fleet-messages.js';
import { WATCH_FIX_CHECK_MESSAGES_AR } from './components/watch-fix-check-messages.js';
import { MANAGED_LOCAL_OPS_MESSAGES_AR } from './components/managed/managed-local-ops-messages.js';
import { MONITOR_MESSAGES_AR } from './components/monitor/monitor-messages.js';
import { WORKTREE_LOCK_MESSAGES_AR } from './components/dialogs/worktree-lock-messages.js';
import { SCHEDULED_TASK_WEBHOOK_MESSAGES_AR } from './components/dialogs/scheduled-task-webhook-messages.js';
import { LIVE_COMMAND_MESSAGES } from './components/messages/live-command-messages.js';
import { TASK_OBSERVABILITY_MESSAGES_AR } from './components/tasks/task-observability-messages.js';
import { GOAL_STAGES_MESSAGES_AR } from './components/workflow/goal-stages-messages.js';
import { TEAM_PANEL_MESSAGES_AR } from './components/team/team-messages.js';
import { SWARM_PANEL_MESSAGES_AR } from './components/swarm/swarm-messages.js';
import { ARTIFACT_LIST_MESSAGES_AR } from './components/artifacts/artifact-list-messages.js';
import { WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_AR } from './components/artifacts/workspace-artifact-library-messages.js';
import { NEW_SESSION_POLICY_MESSAGES_AR } from './components/new-session-policy-messages.js';

export const AR: Messages = {
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'goals.filterAll': 'الكل',
        'goals.filterActive': 'قيد التنفيذ',
        'goals.attention': 'تحتاج إلى إجراء',
        'goals.search': 'البحث في الأهداف أو الجلسات',
        'goals.allWorkspaces': 'كل مساحات العمل',
        'goals.sort': 'ترتيب الأهداف',
        'goals.newest': 'الأحدث أولاً',
        'goals.budgetSort': 'الأعلى استهلاكاً للميزانية',
        'goals.reset': 'إعادة ضبط عوامل التصفية',
        'goals.noMatches': 'لا توجد أهداف مطابقة.',
        'goals.confirmClear':
          'مسح الهدف؟ سيتوقف التنفيذ التلقائي مع الاحتفاظ بالمحادثة.',
        'goals.confirmRenew': 'تسمح المتابعة بميزانية جديدة للتنفيذ التلقائي.',
        'goals.renew': 'السماح والمتابعة',
        'goals.details': 'تفاصيل الهدف',
        'goals.blockedHint': 'افتح الجلسة لحل المشكلة قبل المتابعة.',
        'goals.limitedHint': 'تحقق من السبب في الجلسة قبل إعادة المحاولة.',
        'goals.error.goalChanged': 'تغيّر الهدف. راجع الهدف ثم حاول مرة أخرى.',
      }),
  ...AR_TRANSCRIPT_MESSAGES,
  ...AR_INTERACTIVE_MESSAGES,
  ...BROWSER_NOTIFICATION_MESSAGES_AR,
  ...READ_ALOUD_MESSAGES_AR,
  ...COLLAB_MESSAGES_AR,
  ...FILES_MESSAGES_AR,
  ...SHELL_MODE_MESSAGES_AR,
  ...LIVE_MESSAGES_AR,
  ...MANAGED_LIFECYCLE_MESSAGES_AR,
  ...MANAGED_MCP_MESSAGES_AR,
  ...MANAGED_TASK_MESSAGES_AR,
  ...MCP_APP_MESSAGES_AR,
  ...MESSAGE_DELETION_MESSAGES_AR,
  ...TURN_BOOKMARKS_MESSAGES_AR,
  ...REPLY_QUOTE_MESSAGES_AR,
  ...SETTINGS_MESSAGES_AR,
  ...TOKEN_USAGE_MESSAGES_AR,
  ...COMPOSER_COMPRESSION_STRIP_MESSAGES_AR,
  ...CONTEXT_COMPRESSION_MODES_MESSAGES_AR,
  ...TRAJECTORY_EXECUTION_MESSAGES_AR,
  ...TRAJECTORY_FILTER_MESSAGES_AR,
  ...TRAJECTORY_WINDOW_MESSAGES_AR,
  ...VOICE_MESSAGES_AR,
  ...WORKSPACE_REGISTRATION_MESSAGES_AR,
  ...DAEMON_STATUS_MESSAGES_AR,
  ...PR_DISCUSSION_MESSAGES_AR,
  ...DAEMON_CLEANUP_MESSAGES_AR,
  ...DAEMON_LOGS_MESSAGES_AR,
  ...SPREADSHEET_MESSAGES_AR,
  ...MARKDOWN_TABLE_CONTROLS_MESSAGES_AR,
  ...OVERVIEW_MESSAGES_AR,
  ...EVENT_INBOX_MESSAGES_AR,
  ...CHANNELS_HUB_MESSAGES_AR,
  ...SESSION_STACK_MESSAGES_AR,
  ...CONTEXT_COMPRESSION_UX_MESSAGES_AR,
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : BACKGROUND_STATUS_MESSAGES_AR),
  ...ARCHIVED_SESSIONS_MESSAGES_AR,
  ...FONT_SCALE_MESSAGES_AR,
  ...CHAT_NOISE_MODE_MESSAGES_AR,
  ...WORKSPACE_PAGINATION_MESSAGES_AR,
  ...WORKING_FOLD_MESSAGES_AR,
  ...TRANSCRIPT_TOO_LARGE_MESSAGES_AR,
  ...CARE_MODE_MESSAGES_AR,
  ...DAEMON_OPS_MESSAGES_AR,
  ...LOCAL_WORKSPACE_MANAGED_IMPORT_MESSAGES_AR,
  ...WORKSPACE_PRS_S1_MESSAGES_AR,
  ...WORKSPACE_PRS_S2_MESSAGES_AR,
  ...WORKSPACE_PRS_S3_MESSAGES_AR,
  ...WORKSPACE_PRS_S4_MESSAGES_AR,
  ...SKILL_EDITOR_MESSAGES_AR,
  ...PR_PANEL_MESSAGES_AR,
  ...WATCH_FLEET_MESSAGES_AR,
  ...WATCH_FIX_CHECK_MESSAGES_AR,
  ...MANAGED_LOCAL_OPS_MESSAGES_AR,
  ...MONITOR_MESSAGES_AR,
  ...WORKTREE_LOCK_MESSAGES_AR,
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'sessionsOverview.restoreWorktree': 'استعادة اللقطة',
        'sessionsOverview.restoringWorktree': 'جارٍ استعادة اللقطة…',
        'sessionsOverview.restoreWorktreeUnavailable':
          'لا تتوفر لقطة لمساحة العمل هذه',
        'worktreeRestore.capacity':
          'بلغ الخادم الحد الأقصى للجلسات أو العمليات. تحقق مجددًا عند توفر الموارد.',
        'worktreeRestore.untrusted':
          'مساحة العمل غير موثوقة. تحقق من المجلد الأصلي وراجع إعدادات الثقة.',
        'worktreeRestore.runtime':
          'مساحة العمل غير جاهزة. تحقق من حالتها قبل إعادة المحاولة.',
        'worktreeRestore.unavailable':
          'تعذرت استعادة اللقطة. حدّث قائمة الجلسات وتحقق من توفر اللقطة في مساحة العمل الأصلية.',
        'worktreeRestore.retryAvailable': (v) =>
          `لإعادة المحاولة، استخدم زر «${v?.action}» أعلى حقل الرسالة.`,
        'worktreeRestore.busy':
          'الجلسة مشغولة. انتظر انتهاء العملية الحالية ثم حدّث قائمة الجلسات.',
        'worktreeRestore.overloaded':
          'الحمل على الخادم مرتفع. تحقق من حالة الجلسة لاحقًا.',
        'worktreeRestore.unsupported':
          'استعادة اللقطات غير مدعومة هنا. تحقق من الجلسة في مساحة العمل الأصلية.',
        'worktreeRestore.workspace':
          'مساحة العمل غير مطابقة. تحقق من مساحة العمل الأصلية ومجلد الجلسة.',
        'worktreeRestore.session':
          'تعذر تحديد جلسة فريدة في القائمة النشطة. حدّث القائمة وتحقق من الجلسات المؤرشفة.',
        'worktreeRestore.superseded':
          'تم استبدال جلسة شجرة العمل هذه بجلسة أحدث. حدّث قائمة الجلسات وافتح الجلسة البديلة.',
        'worktreeRestore.checkout':
          'شجرة العمل مفقودة أو يتعذر الوصول إليها. تحقق من المجلد الأصلي وأذونات الوصول.',
        'worktreeRestore.integrity':
          'تعذر التحقق من شجرة العمل. تحقق من ملكيتها وبياناتها الوصفية قبل إجراء أي تغييرات.',
        'worktreeRestore.unknown':
          'تعذر تأكيد استعادة اللقطة. تحقق من الاتصال وحدّث قائمة الجلسات قبل إعادة المحاولة.',
        'worktreeRestore.openFailed':
          'تمت استعادة اللقطة لكن تعذر فتح الجلسة. حدّث قائمة الجلسات وافتحها مجددًا.',
      }),
  ...SCHEDULED_TASK_WEBHOOK_MESSAGES_AR,
  ...LIVE_COMMAND_MESSAGES.ar,
  ...TASK_OBSERVABILITY_MESSAGES_AR,
  ...GOAL_STAGES_MESSAGES_AR,
  ...TEAM_PANEL_MESSAGES_AR,
  ...SWARM_PANEL_MESSAGES_AR,
  ...ARTIFACT_LIST_MESSAGES_AR,
  ...WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_AR,
  ...NEW_SESSION_POLICY_MESSAGES_AR,
  'user.sentFrom': (v) => `من ${v?.workspace ?? ''} · ${v?.session ?? ''}`,
  'user.sentTo': (v) => `إلى ${v?.workspace ?? ''} · ${v?.session ?? ''}`,
  'user.sentFromParent': (v) => `الجلسة الأصل · ${v?.session ?? ''}`,
  'user.sentFromParentWorkspace': (v) =>
    `الجلسة الأصل · ${v?.workspace ?? ''} · ${v?.session ?? ''}`,
  'user.sentFromByPerson': 'أرسلها شخص',
  'sidebar.sessionPrOpenExternal': (v) =>
    `فتح طلب السحب #${v?.number ?? ''} على GitHub`,
};
