/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MANAGED_EXTENSION_MESSAGES_JA } from './components/managed/managed-extension-messages.js';
import { MANAGED_LIFECYCLE_MESSAGES_JA } from './components/managed/managed-lifecycle-messages.js';
import { ACTIVITY_MESSAGES_JA } from './components/sidebar/activity-messages.js';
import { MESSAGE_DELETION_MESSAGES_JA } from './components/message-deletion-messages.js';
import { TURN_BOOKMARKS_MESSAGES_JA } from './components/turn-bookmarks-messages.js';
import { REPLY_QUOTE_MESSAGES_JA } from './utils/reply-quote-messages.js';
import { TRAJECTORY_EXECUTION_MESSAGES_JA } from './trajectory/execution-messages.js';
import { FILES_MESSAGES_JA } from './components/artifacts/files-messages.js';
import { TOKEN_USAGE_MESSAGES_JA } from './components/artifacts/token-usage-messages.js';
import { COMPOSER_COMPRESSION_STRIP_MESSAGES_JA } from './components/composer/composer-compression-strip-messages.js';
import { CONTEXT_COMPRESSION_MODES_MESSAGES_JA } from './components/composer/context-compression-modes-messages.js';
import { CHANNEL_EVENTS_MESSAGES_JA } from './components/channels/channel-events-messages.js';
import { TRAJECTORY_FILTER_MESSAGES_JA } from './trajectory/filter-messages.js';
import { TRAJECTORY_WINDOW_MESSAGES_JA } from './trajectory/window-messages.js';
import { VOICE_MESSAGES_JA } from './voice/messages.js';
import { LIVE_MESSAGES_JA } from './live/messages.js';
import { MCP_APP_MESSAGES_JA } from './mcp-app/messages.js';
import { COLLAB_MESSAGES_JA } from './components/workspace-agents/messages.js';
import { SETTINGS_MESSAGES_JA } from './settings/messages.js';
import { MANAGED_TASK_MESSAGES_JA } from './components/managed/managed-task-messages.js';
import { BROWSER_NOTIFICATION_MESSAGES_JA } from './browser-notifications/messages.js';
import { READ_ALOUD_MESSAGES_JA } from './read-aloud/messages.js';
import { WORKSPACE_REGISTRATION_MESSAGES_JA } from './components/managed/managed-workspace-messages.js';
import { ARTIFACT_LIBRARY_MESSAGES_JA } from './components/managed/managed-artifact-library-messages.js';
import { WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_JA } from './components/artifacts/workspace-artifact-library-messages.js';
import { ARTIFACT_LIST_MESSAGES_JA } from './components/artifacts/artifact-list-messages.js';
import { CONTEXT_COMPRESSION_UX_MESSAGES_JA } from './components/context-compression-ux-messages.js';
import { MANAGED_DELIVERABLES_MESSAGES_JA } from './components/managed/managed-deliverables-messages.js';
import { ARCHIVED_SESSIONS_MESSAGES_JA } from './components/sidebar/archived-sessions-messages.js';
import { PR_ATTENTION_MESSAGES_JA } from './components/sidebar/pr-attention-messages.js';
import { SESSION_STACK_MESSAGES_JA } from './components/sidebar/session-stack-lifecycle-messages.js';
import { BACKGROUND_STATUS_MESSAGES_JA } from './components/background-status-messages.js';
import { REMOTE_ACCESS_APPROVAL_MESSAGES_JA } from './components/remote-access-approval-messages.js';
import { WORKSPACE_PAGINATION_MESSAGES_JA } from './components/sidebar/workspace-pagination-messages.js';
import { WORKING_FOLD_MESSAGES_JA } from './components/sidebar/working-fold-messages.js';
import { DAEMON_STATUS_CONTROLS_MESSAGES_JA } from './components/dialogs/daemon-status-controls-messages.js';
import { DAEMON_STATUS_MESSAGES_JA } from './components/dialogs/daemon-status-messages.js';
import { DAEMON_CLEANUP_MESSAGES_JA } from './components/dialogs/daemon-cleanup-messages.js';
import { DAEMON_LOGS_MESSAGES_JA } from './components/dialogs/daemon-logs-messages.js';
import { FONT_SCALE_MESSAGES_JA } from './typography/font-scale-messages.js';
import { WORKSPACE_HOOKS_MESSAGES_JA } from './components/dialogs/workspace-hooks-messages.js';
import { CARE_MODE_MESSAGES_JA } from './care-mode/care-mode-messages.js';
import { SPREADSHEET_MESSAGES_JA } from './components/artifacts/spreadsheet-messages.js';
import { MARKDOWN_TABLE_CONTROLS_MESSAGES_JA } from './components/messages/markdown-table-controls-messages.js';
import { OVERVIEW_MESSAGES_JA } from './components/overview/overview-messages.js';
import { TRANSCRIPT_TOO_LARGE_MESSAGES_JA } from './components/transcript-too-large-messages.js';
import { DAEMON_OPS_MESSAGES_JA } from './components/dialogs/daemon-ops-messages.js';
import { LOCAL_WORKSPACE_MANAGED_IMPORT_MESSAGES_JA } from './components/managed/local-workspace-managed-import-messages.js';
import { WORKSPACE_PRS_S1_MESSAGES_JA } from './components/dialogs/workspace-prs-s1-messages.js';
import { WORKSPACE_PRS_S2_MESSAGES_JA } from './components/dialogs/workspace-prs-s2-messages.js';
import { WORKSPACE_PRS_S3_MESSAGES_JA } from './components/dialogs/workspace-prs-s3-messages.js';
import { WORKSPACE_PRS_S4_MESSAGES_JA } from './components/dialogs/workspace-prs-s4-messages.js';
import { SKILL_EDITOR_MESSAGES_JA } from './components/skills/skill-editor-messages.js';
import { PR_PANEL_MESSAGES_JA } from './components/pr-panel/pr-panel-messages.js';
import { PR_DISCUSSION_MESSAGES_JA } from './components/pr/pr-discussion-messages.js';
import { WATCH_FLEET_MESSAGES_JA } from './components/autofixPr/watch-fleet-messages.js';
import { WATCH_FIX_CHECK_MESSAGES_JA } from './components/watch-fix-check-messages.js';
import { MANAGED_LOCAL_OPS_MESSAGES_JA } from './components/managed/managed-local-ops-messages.js';
import { MONITOR_MESSAGES_JA } from './components/monitor/monitor-messages.js';
import { WORKTREE_LOCK_MESSAGES_JA } from './components/dialogs/worktree-lock-messages.js';
import { LIVE_COMMAND_MESSAGES } from './components/messages/live-command-messages.js';
import { CHAT_NOISE_MODE_MESSAGES_JA } from './chat-noise-mode/chat-noise-mode-messages.js';
import { TASK_OBSERVABILITY_MESSAGES_JA } from './components/tasks/task-observability-messages.js';
import { GOAL_STAGES_MESSAGES_JA } from './components/workflow/goal-stages-messages.js';
import { TEAM_PANEL_MESSAGES_JA } from './components/team/team-messages.js';
import { SWARM_PANEL_MESSAGES_JA } from './components/swarm/swarm-messages.js';
import { NEW_SESSION_POLICY_MESSAGES_JA } from './components/new-session-policy-messages.js';
import { EVENT_INBOX_MESSAGES_JA } from './components/event-inbox/event-inbox-messages.js';
import { CHANNELS_HUB_MESSAGES_JA } from './components/channels/channels-hub-messages.js';
import { WORKSPACE_REMOVAL_MESSAGES_JA } from './components/workspaces/workspace-removal-messages.js';
import { MANAGED_MCP_MESSAGES_JA } from './components/managed/managed-mcp-messages.js';
import { OAUTH_SESSION_MESSAGES_JA } from './components/oauth-session-messages.js';
import type { MessageValue, Messages } from './i18n.js';
import { WEB_SHELL_LANGUAGES } from './i18n-language.js';

function actionCount(noun: string, verb = '', unit = noun): MessageValue {
  return (v) => {
    const count = v?.count ?? 0;
    const label = v?.compact ? noun : unit;
    return (v?.compact ? '' : verb) + count + ' ' + label;
  };
}

export const JA: Messages = {
  "You've used up your weekly credits.{{reset}} You can wait or run /upgrade to get more credits.":
    (v) =>
      `週間クレジットを使い切りました。${v?.['reset'] ?? ''} 待機するか、/upgrade を実行してクレジットを追加できます。`,
  "You've used up your weekly credits.{{reset}} Please try again after the reset.":
    (v) =>
      `週間クレジットを使い切りました。${v?.['reset'] ?? ''} リセット後に再度お試しください。`,
  "You've used up your credits.{{reset}} Please try again after the reset.": (
    v,
  ) =>
    `クレジットを使い切りました。${v?.['reset'] ?? ''} リセット後に再度お試しください。`,
  ' Your credits are expected to reset in {{time}}.': (v) =>
    ` クレジットのリセットまで ${v?.['time'] ?? ''}.`,
  '{{days}} and {{hours}}': (v) =>
    `${v?.['days'] ?? ''} および ${v?.['hours'] ?? ''}`,
  '1 day': '1 日',
  '{{count}} days': (v) => `${v?.['count'] ?? ''} 日`,
  '1 hour': '1 時間',
  '{{count}} hours': (v) => `${v?.['count'] ?? ''} 時間`,
  'subscription.entryTitle': 'サブスクリプション付き Qwen アカウント',
  'subscription.entryDescription':
    'chat.qwen.ai の Plus/Pro プランで Qwen Code + Agent を利用可能に',
  'subscription.new': '新規',
  'subscription.openPlansDescription':
    'ブラウザで Qwen Code のプランページを開きます',
  'subscription.switchProviderDescription': '別のモデルプロバイダーを選択',
  'subscription.upgradeDescription': 'Qwen のサブスクリプションプランを開く',
  'subscription.commandUnavailable':
    'このコマンドを使用するには、Qwen にサインインして Qwen サブスクリプションのモデルを選択してください。',
  'subscription.upgradeFailed':
    'Qwen のサブスクリプションプランを開けませんでした。もう一度お試しください。',
  'subscription.signOutDescription': 'このデバイスを Qwen アカウントから切断',
  'subscription.title': 'Qwen サブスクリプション',
  'subscription.waiting':
    'ブラウザで chat.qwen.ai を開いています… そこでサインインして Qwen Code を接続してください。',
  'subscription.browserFallback':
    'ブラウザが開かなかった場合は、次にアクセスしてください:',
  'subscription.pending': 'サインインを待っています…',
  'subscription.checking': 'サブスクリプションを確認中…',
  'subscription.waitingForPurchase':
    'サブスクリプションが有効になるのを待っています…',
  'subscription.included': 'Qwen Code は Qwen Plus および Pro に含まれています',
  'subscription.openAuthorization': '認可ページを開く',
  'subscription.openPlans': 'プランを表示',
  'subscription.checkAgain': '接続を再試行',
  'subscription.switchProvider': 'プロバイダーを切り替え',
  'subscription.useAnotherAccount': '別のアカウントを使用',
  'subscription.successTitle': 'サインインしました',
  'subscription.successDescription': 'Qwen Code を使用できるようになりました。',
  'subscription.accountLabel': 'アカウント',
  'subscription.planLabel': 'プラン',
  'subscription.modelLabel': 'モデル',
  'subscription.startUsing': '使用を開始',
  'subscription.signOut': 'サインアウト',
  'subscription.signedOut':
    'Qwen からサインアウトしました。再度サインインするには /auth を使用してください。',
  'subscription.signedOutLocally':
    'ローカルではサインアウトしましたが、リモートセッションを無効化できませんでした。',
  'subscription.signOutFailed':
    'Qwen からサインアウトできませんでした。もう一度お試しください。',
  'subscription.logoutNotRequired':
    'この接続では /logout は不要です。モデルプロバイダーを切り替えるには /auth を使用してください。',
  'subscription.unavailable':
    'このビルドでは Qwen サブスクリプションを利用できません。',
  'subscription.cancel': 'キャンセル',
  'subscription.connecting': 'プロバイダーからモデルを読み込み中…',
  'subscription.refreshFailed':
    'Qwen セッションを更新できませんでした。もう一度お試しください。',
  'subscription.credentialsFailed':
    'Qwen の認証情報を読み込みまたは保存できませんでした。ローカルファイルの権限とディスクの空き容量を確認してください。',
  'subscription.rateLimited':
    'リクエストが多すぎます。しばらくしてからもう一度お試しください。',
  'subscription.networkFailed':
    'ネットワークリクエストが失敗したか、タイムアウトしました。',
  'subscription.modelsUnavailable':
    'モデルを読み込めませんでした。アカウントはサインインしたままです。もう一度お試しください。',
  'subscription.connected': (v) => `✓ サインインしました · ${v?.email ?? ''}  
✓ 現在のプラン: Qwen ${v?.plan ?? ''}。Qwen Code の準備ができました。${
    v?.model
      ? `  
モデル: ${v.model}. /upgrade でプランのアップグレード、/usage で使用状況の確認、/model でモデルの切り替えができます。`
      : ''
  }${
    v?.url
      ? `  
ブラウザが開かなかった場合は、次の URL にアクセスしてください:  
${v.url}`
      : ''
  }  
よく使うコマンド: /usage   /upgrade   /model   /status   /logout`,
  'subscription.signedIn': (v) => `サインインしました · ${v?.email ?? ''}`,
  'subscription.modelSummary': (v) =>
    `モデル: ${v?.model ?? ''}. /upgrade でプランのアップグレード、/usage で使用状況の確認、/model でモデルの切り替えができます。`,
  'subscription.commonCommands':
    'よく使うコマンド: /usage   /upgrade   /model   /status   /logout',
  'subscription.loginRequired':
    'ログイン認証情報が無効になりました。/auth を実行して再度サインインしてください。',
  'subscription.signedInWithPlan': (v) =>
    `サインイン中のアカウント: ${v?.email ?? ''} (Qwen ${v?.plan ?? ''})`,
  'subscription.ready': (v) =>
    `現在のプラン: Qwen ${v?.plan ?? ''}。Qwen Code の準備ができました。`,
  'subscription.purchase-required': (v) =>
    `次のアカウントでサインインしています: ${v?.plan ?? ''} アカウントで、Qwen Code は含まれていません。ブラウザで Plus または Pro を選択してください。ご契約後、Qwen Code は自動的に続行します。`,
  'remoteAccess.title': 'リモート接続を許可',
  'remoteAccess.description':
    'サーバーを再起動せずに、このサーバーへのアクセスを有効にします。ローカルのセッションとタスクは実行を継続します。',
  'remoteAccess.server': '現在のサーバー',
  'remoteAccess.loading': 'リモートアクセスの状態を読み取り中…',
  'remoteAccess.on': 'リモートアクセスは有効です。',
  'remoteAccess.off':
    'リモートアクセスはオフです。必要なときにここで有効にしてください。サーバーの再起動後はデフォルトでオフになります。',
  'remoteAccess.external':
    'プライマリリスナーは外部で構成されています。このスイッチでは、起動時やプロキシ設定によって開かれたアクセスを閉じることはできません。',
  'remoteAccess.localOnly':
    'このサーバーの承認済みローカル接続から設定を開き、リモートアクセスを管理します。',
  'remoteAccess.unavailable':
    'このデーモンはリモートアクセス設定に対応していません。',
  'remoteAccess.network': 'ネットワークインターフェース',
  'remoteAccess.noNetwork':
    'このサーバーでは外部 IPv4 インターフェースを利用できません。',
  'remoteAccess.address': '接続アドレス',
  'remoteAccess.reveal': 'トークンを表示',
  'remoteAccess.hide': 'トークンを非表示',
  'remoteAccess.copyToken': 'トークンをコピー',
  'remoteAccess.reset': 'トークンをリセット',
  'remoteAccess.resetHint':
    'アクセスをオフにするかトークンをリセットすると、リモートクライアントが切断されます。実行中のサーバータスクは継続します。',
  'remoteAccess.http':
    'HTTP は暗号化されません。信頼できるネットワークでこのアドレスを使用してください。HTTPS ページには HTTPS エンドポイントが必要です。',
  'remoteAccess.encrypted':
    'このエンドポイントは HTTPS を使用しています。クライアントはその証明書を信頼する必要があります。',
  'remoteAccess.certificateSubject': '件名',
  'remoteAccess.certificateIssuer': '発行者',
  'remoteAccess.certificateFingerprint': 'SHA-256 フィンガープリント',
  'remoteAccess.certificateValidTo': '有効期限',
  'remoteAccess.certificateTrust':
    'プライベート CA 証明書の場合は、ブラウザーのマシンでその発行元ルート CA を信頼する (例: mkcert の rootCA.pem)、このアドレスを開く際に証明書を一度承認する、または信頼された HTTPS プロキシをデーモンの前段に配置してください。',
  'remoteAccess.advanced': '詳細な接続設定',
  'remoteAccess.port': 'ポート (空欄の場合は現在のサーバーポートを使用)',
  'remoteAccess.origins': '追加のページオリジン (1 行に 1 つ)',
  'remoteAccess.originsHint':
    'localhost と 127.0.0.1 の HTTP ページは、どのポートでもすでに許可されています。オリジンを適用すると、リモートクライアントが再接続されます。',
  'remoteAccess.apply': 'オリジンを適用',
  'remoteAccess.copied': 'コピーしました。',
  'remoteAccess.copyFailed':
    'コピーできませんでした。値を表示して選択し、手動でコピーしてください。',
  'remoteAccess.rejectedOrigins': 'ブロックされたページオリジン',
  'remoteAccess.rejectedOriginsHint':
    'オリジンを許可すると、新しいオリジン許可リストが適用され、既存のリモート接続は切断されます。',
  'remoteAccess.rejectedOriginCount': (v) =>
    `ブロックされた試行: ${v?.count ?? 0}`,
  'remoteAccess.allowOrigin': '許可',
  'capacityChoice.persistenceUnconfirmed':
    '最後に中断されたターンの保存を確認できませんでした。',
  'capacityChoice.title': '停止するワークスペースを選択',
  'capacityChoice.description':
    '利用可能な ACP の空きがありません。セッションを停止するワークスペースを選択するか、キャンセルして作業を続けてください。',
  'capacityChoice.warning':
    '停止すると、一覧にあるすべてのセッションとそのツールが中断されます。ファイル、ワークスペースの登録、保存済みの履歴は保持されます。未保存の作業は失われる可能性があります。確認後にこのダイアログを閉じても、停止は取り消されません。',
  'capacityChoice.outdated':
    '下書き、セッション、またはデーモンが変更されました。キャンセルして、元の操作をもう一度やり直してください。',
  'capacityChoice.inProgress':
    '選択した停止処理はまだ解決中です。続行する前にそのステータスを更新してください。',
  'capacityChoice.failedUnreleased':
    '停止に失敗しました。以前のプロセスの停止が確認されるまで、このワークスペースは利用できません。容量は引き続き予約されています。更新してクリーンアップを確認してください。',
  'capacityChoice.failedUnknownCleanup':
    '停止に失敗しました。クリーンアップを確認できませんでした。続行する前にステータスを更新してください。',
  'capacityChoice.workspaces': '停止するワークスペース',
  'capacityChoice.requester':
    '続行しようとしている操作はこのワークスペースが所有しています。',
  'capacityChoice.running': '実行中',
  'capacityChoice.waiting': 'あなたの応答を待機中',
  'capacityChoice.background': 'バックグラウンド処理を実行中',
  'capacityChoice.backgroundUnknown': 'バックグラウンド処理の状態は不明',
  'capacityChoice.none':
    '現在ここで停止できるワークスペースはありません。上記の理由を確認し、独立した作業を停止するか、キャンセルしてください。',
  'capacityChoice.refresh': 'ステータスを更新',
  'capacityChoice.continue': '元の操作を続行',
  'capacityChoice.confirm': 'これらのセッションを停止して続行',
  'capacityChoice.stopped':
    'ACP の容量を空けるためにこのワークスペースは停止されました。必要になったらこの会話を再開してください。',
  'capacityChoice.resume': '会話を再開',
  'capacityChoice.blocked.stopping': '停止中',
  'capacityChoice.blocked.not_live': 'ライブ ACP なし',
  'capacityChoice.blocked.release_unavailable':
    '所有プロセスの解放を確認できません',
  'capacityChoice.blocked.session_start_pending':
    'セッションの起動または復元を実行中',
  'capacityChoice.blocked.workspace_control_pending':
    'ワークスペース管理または MCP の処理中',
  'capacityChoice.blocked.session_closing':
    'セッションのクローズまたはリセットを実行中',
  'capacityChoice.blocked.runtime_unavailable':
    'ワークスペースが利用できないか、信頼されていません',
  'capacityChoice.blocked.special_runtime': '特殊用途のワークスペース',
  'capacityChoice.blocked.unsupported':
    'ランタイムの停止はサポートされていません',
  'capacityChoice.blocked.activity_unknown':
    'アクティビティを観測できませんでした',
  'capacityChoice.blocked.pendingSessionStarts': 'セッションの起動待ち',
  'capacityChoice.blocked.acpConnections': 'ACP クライアントが接続されています',
  'capacityChoice.blocked.memoryTasks': 'メモリタスク実行中',
  'capacityChoice.blocked.channelWorkers': 'チャンネルワーカー実行中',
  'capacityChoice.blocked.voiceSessions': '音声セッション実行中',
  'capacityChoice.blocked.management_pending': 'ワークスペース管理が保留中',
  'capacityChoice.blocked.scheduler_pending':
    'スケジュールされたセッション復元を実行中',
  'capacityChoice.blocked.enabled_scheduled_tasks':
    '有効なスケジュールタスクを先に無効化してください',
  'capacityChoice.blocked.scheduled_tasks_unknown':
    'スケジュールタスクを読み込めませんでした',
  'capacityChoice.capacity': (v) => `ACP 容量: ${v?.used} / ${v?.limit}`,
  'capacityChoice.sessions': (v) => `${v?.count} 件のセッションを読み込み済み`,
  'capacityChoice.queued': (v) => `${v?.count} 件待機中`,
  'capacityChoice.outcome': (v) =>
    `${v?.closed} 件のセッションを閉じました; ${v?.remaining} 残り。`,
  'footnotes.note': (v) => `脚注 ${v?.number ?? ''}`,
  'footnotes.references': (v) => `表示 ${v?.count ?? ''} 件の参照`,
  'footnotes.preview': '参照プレビュー',
  'footnotes.previous': '前の参照',
  'footnotes.next': '次の参照',
  'footnotes.citations': (v) => `${v?.count ?? 0} 件の引用`,
  'daemon.connection.paused':
    'サービスに接続できません。再接続中は自動更新を一時停止しています。',
  'daemon.connection.offline':
    '現在オフラインです。オンラインに戻ると自動的に再接続します。',
  'daemon.connection.authRequired':
    'サービスの認証に失敗しました。認証情報を確認してください。自動更新は一時停止されています。',
  'daemon.connection.unavailable': 'サービスに接続できません。',
  'localControl.connectionRetry':
    '接続が中断されました。再試行して QR コードを更新してください。',
  'daemon.connection.retry': '接続を再試行',
  'hooksApproval.title': 'このプロジェクトはフックの実行を求めています',
  'hooksApproval.description':
    'このプロジェクトの .qwen/settings.json 内のフックは、お使いのマシンでコマンドを実行します。この構成をそのまま承認するまでは無効のままです。フックやプロジェクトの .env が変更されると、再度確認を求めます。',
  'hooksApproval.scopeNote':
    '承認すると、このプロジェクトにのみ決定が記録されます。フォルダーの信頼が有効で、このフォルダーが信頼されていない場合、フォルダーが信頼されるまでフックは無効のままになります。',
  'hooksApproval.approve': 'フックを承認',
  'hooksApproval.reject': '無効のままにする',
  'hooksApproval.failed':
    '決定を保存できませんでした。変更はありません。もう一度お試しください。',
  'daemon.capacity.exhausted':
    'サービスが同時実行の上限に達しているため、このセッションを開始できません。後で再試行するか、この操作をキャンセルしてください。',
  'managed.title': 'マネージドエージェント',
  'managed.executionMode': '実行モード',
  'workspace.executionDaemon': 'ローカル (デーモン)',
  'workspace.executionManaged': 'マネージド (Managed Agent)',
  'workspace.executionHint':
    'このワークスペースの新しいタスクは、選択したサービスを使用します。',
  'managed.localMode': 'ローカル',
  'managed.managedMode': '管理対象',
  'managed.sessions': 'マネージドセッション',
  'managed.conversation': 'マネージド会話',
  'managed.new': '新しい管理タスク',
  'managed.refresh': '更新',
  'managed.empty': '管理タスクはまだありません。',
  'managed.loading': '読み込み中…',
  'managed.toolDetails.inputTooLarge': '引数が大きすぎて表示できません。',
  'managed.toolDetails.mediaOmitted':
    '結果内の画像やファイルは表示されません。',
  'managed.listLoadFailed': 'マネージドセッションを読み込めませんでした。',
  'managed.listRetry': 'セッションの読み込みを再試行',
  'managed.errorDetails': (v) =>
    `HTTP ${v?.status ?? ''} · ${v?.code ?? ''}${v?.requestId ? ` · リクエスト ID: ${v.requestId}` : ''}`,
  'managed.todo.loadedWindow': '読み込まれたセッションのトランスクリプトから。',
  'managed.more': 'さらに読み込む',
  'managed.titleSearch': 'セッションタイトルを検索',
  'managed.titleSearchPlaceholder': 'タイトルでフィルター…',
  'managed.searchTruncated':
    '上位の一致結果を表示しています。さらに表示するには検索条件を絞り込んでください。',
  'managed.prompt': '管理対象エージェントにメッセージを送信',
  'managed.queue.title': 'キュー内のメッセージ',
  'managed.queue.pausedTitle': 'メッセージキュー · 一時停止中',
  'managed.queue.emptyPausedNotice':
    'キュー内のメッセージはありません。再開するまで、新しいメッセージはキューに一時停止されたままになります。',
  'managed.queue.paused': '一時停止中',
  'managed.queue.resume': '送信を続ける',
  'managed.queue.resumeEmpty': 'キューを再開',
  'managed.queue.edit': '編集',
  'managed.queue.withdraw': '撤回',
  'managed.queue.discard': 'キューから破棄',
  'managed.queue.unknownDelivery':
    '配信が未確認です。破棄するとこのメッセージによるキューのブロックは解消されますが、すでに受信した入力は取り消されません。その後は明示的に送信を続けてください。',
  'managed.queue.save': '保存',
  'managed.queue.cancelEdit': '編集をキャンセル',
  'managed.queue.waiting': '挿入待ち',
  'managed.queue.claimed': '配信を準備中',
  'managed.queue.blocked': '配信の復旧が必要',
  'managed.queue.imagesIdleOnly':
    '画像を送信する前に現在のターンの完了を待ってください。',
  'managed.queue.attachmentsIdleOnly':
    '添付ファイルを送信する前に現在のターンの完了を待ってください。',
  'managed.acp.attachments.imageUnsupported':
    'このセッションでは画像の添付はサポートされていません。',
  'managed.acp.attachments.fileUnsupported':
    'このセッションではファイルの添付はサポートされていません。',
  'managed.acp.attachments.fileNotUtf8': (v) =>
    `ファイル添付 "${v?.name ?? ''}" は UTF-8 テキストとして送信できません。`,
  'managed.queue.placeholder': '実行中のターンに指示を追加',
  'managed.runtime': '環境',
  'managed.unavailable':
    'このデーモンではマネージドエージェントを利用できません。',
  'managed.send': '送信',
  'managed.sending': '送信中…',
  'managed.elapsed': (v) => `${v?.seconds ?? 0}秒経過`,
  'managed.runningHint':
    'このターンは実行中です。別のメッセージの送信は一時停止されています。',
  'managed.retry': '同じリクエストを再試行',
  'managed.cancel': 'ターンをキャンセル',
  'managed.uncertain':
    '前回のメッセージは送信が確認されていません。再試行では同じリクエストを再利用するため、二重に実行されることはありません。',
  'managed.pendingElsewhere':
    '別の会話に未確認のリクエストがあります。新しいメッセージを送信する前に、その会話に戻ってください。',
  'managed.openPendingOwner': '元の会話を開く',
  'managed.discard': 'このリクエストを破棄',
  'managed.pendingRestoreFailed':
    '保留中のリクエストは復元できず、すでに送信されている可能性があります。この保留レコードを破棄する前にセッションを確認してください。',
  'managed.pendingDiscardFailed':
    'このリクエストを破棄できませんでした。ブラウザのストレージを利用できません。再試行するか、ページを再読み込みしてください。',
  'managed.discarded': 'リクエストを破棄しました。下書きは入力欄に戻りました。',
  'managed.newRequired': '新しいタスクを開始して別のメッセージを送信します。',
  'managed.truncated': '[詳細は省略されました]',
  'managed.actions.title': '保留中のリクエスト',
  'managed.actions.root': 'このセッション',
  'managed.actions.child': (v) => `子セッション · ${v?.session}`,
  'managed.actions.childSource': '子セッションのリクエスト',
  'managed.actions.question': '質問',
  'managed.actions.permission': '権限',
  'managed.actions.expired': '期限切れ',
  'managed.actions.expires': (v) => `有効期限 ${v?.time}`,
  'managed.question.other': 'その他の回答',
  'managed.question.expired':
    'この質問は有効期限が切れています。更新してセッションを確認してください。',
  'managed.question.tooLarge':
    '各テキスト回答は 8192 文字以内、すべての回答合計は 32 KiB 以内に収めてください。',
  'managed.question.failed':
    '回答を確認できませんでした。同じ回答を再試行するか、更新して状態を確認してください。',
  'managed.question.forbidden':
    'これらの質問に回答できるのは、セッションの所有者またはワークスペースのオペレーターのみです。',
  'managed.approval.failed':
    '承認の回答を確認できませんでした。同じオプションを再試行するか、更新して状態を確認してください。',
  'managed.approval.loadFailed': '保留中のリクエストを読み込めませんでした。',
  'managed.approval.refreshFailed':
    '保留中のリクエストを更新できませんでした。',
  'managed.approval.retry': 'リクエストの読み込みを再試行',
  'managed.approval.forbidden':
    'この承認に応答できるのは、セッションの所有者またはワークスペースのオペレーターのみです。',
  'managed.approval.argumentsUnavailable':
    'この承認ではツール引数を利用できません。',
  'managed.approval.previewComplete': (v) =>
    `入力プレビュー: ${v?.bytes ?? 0} バイト。`,
  'managed.approval.previewTruncated': (v) =>
    `入力プレビューを省略しました。完全な入力: ${v?.bytes ?? 0} バイト。`,
  'managed.result.range': (v) => `バイト ${v?.start}–${v?.end} / ${v?.total}`,
  'managed.result.outputs': '出力',
  'managed.result.view': '出力を表示',
  'managed.result.empty': '公開済みの出力はまだありません。',
  'managed.result.description':
    'コマンドを再実行せずに保存済みの出力を読み取ります。',
  'managed.result.preview': '承認済みのプレビュー',
  'managed.result.previewTruncated':
    'プレビューは省略されていますが、取得された出力が不完全というわけではありません。',
  'managed.result.execution.success': 'コマンドが成功しました',
  'managed.result.execution.error': 'コマンドが失敗しました',
  'managed.result.execution.cancelled': 'コマンドをキャンセルしました',
  'managed.result.execution.not_started': 'コマンドは実行されませんでした',
  'managed.result.capture.complete': 'キャプチャ完了',
  'managed.result.capture.partial': 'キャプチャ未完了',
  'managed.result.capture.unavailable': 'キャプチャ利用不可',
  'managed.result.capture.none': 'キャプチャなし',
  'managed.result.delivery.pending': '出力を保存中',
  'managed.result.delivery.committed': '出力を保存しました',
  'managed.result.delivery.blocked': '出力の配信がブロックされました',
  'managed.result.forbidden':
    'お使いのアカウントでは元の出力を利用できません。',
  'managed.result.unavailable': '保存されたバイト数は現在利用できません。',
  'managed.result.downloadUnsupported':
    'ストリーミングダウンロードを保存するには、このブラウザでホスト連携が必要です。',
  'managed.result.previous': '前のページ',
  'managed.result.next': '次のページ',
  'managed.result.expired': 'この出力リビジョンは有効期限が切れています。',
  'managed.result.changed':
    'この出力リビジョンは変更されました。更新して最新のリビジョンを選択してください。',
  'managed.result.reading': '出力を読み取り中…',
  'managed.result.emptyStream': '空の出力（0 バイト）',
  'managed.result.close': '出力を閉じる',
  'managed.result.refresh': '出力を更新',
  'managed.result.catalog.itemId': '項目 ID',
  'managed.result.catalog.turnId': 'ターン ID',
  'managed.result.catalog.reasonCode': '理由コード',
  'managed.result.catalog.stdoutArtifact': 'stdout アーティファクトあり',
  'managed.result.catalog.noStdoutArtifact': 'stdout アーティファクトなし',
  'managed.phase.created': '作成済み',
  'managed.creationSkillsFromSettings':
    'スキルページで有効にしたスキルは、新しいマネージドセッションに追加されます。既存のセッションは元のスキルを維持します。',
  'managed.creationSkillsSourceChanged':
    'Skills のソースが変更されました。選択したソースで再試行してください。',
  'managed.creationSkillsUnavailable':
    'このマネージドセッションでは、有効なスキルを読み込めませんでした。',
  'managed.workspaceCreateTitle': 'Workspace セッションを作成',
  'managed.workspaceLabel': 'ワークスペース',
  'managed.modelPreset': 'モデル / エージェントプリセット',
  'managed.modelDefault': 'サーバーのデフォルトモデル',
  'managed.modelPinned':
    '初期モデルとエージェントプリセットを選択します。対応する会話では、待機中にモデルを変更できます。',
  'managed.workspaceChoose': 'ワークスペースを選択',
  'managed.workspaceDirectory': '相対ディレクトリ',
  'managed.workspaceWorkingDirectory': '作業ディレクトリ',
  'managed.workspaceWorkingDirectoryDescription':
    'ワークスペース内でこのセッションを開始する場所を選択します。ワークスペースのルートには . を指定します。',
  'managed.cwd.path': 'ワークスペースルートからの相対ディレクトリ',
  'managed.workspaceCreate': 'セッションを作成',
  'managed.workspaceBound': '紐付け済みワークスペース',
  'managed.workspaceExecutionUnavailable':
    'ワークスペースがバインドされています。このセッションではメッセージを送信できません。',
  'managed.workspaceSharedFiles':
    '同じワークスペース内のセッションはファイルを共有します。実行前にディレクトリの利用可否を確認します。',
  'send.commandCase': '小文字の /send を使用してください。',
  'send.managedNewOnly':
    'ローカルセッションから --daemon と --session-id を指定せずに新しい管理対象セッションを開始してください。',
  'send.managedUnavailable':
    'セッションを開始できる管理対象ワークスペースが見つかりません。',
  'send.managedInvalid':
    '有効な小文字の managed:<workspaceId> セレクターを使用してください。',
  'managed.workspaceEmpty': '読み取り可能なワークスペースがありません。',
  'managed.newWorkspaceTitle': '新しいワークスペース',
  'managed.modelFixed':
    'このタスクではモデルが固定されています。別のモデルを選択するには、新しいタスクを開始してください。',
  'managed.approvalChange.loading': '承認ポリシーを読み込み中…',
  'managed.approvalChange.optionsError': '承認ポリシーを読み込めませんでした。',
  'managed.approvalChange.reload': 'ポリシーを再読み込み',
  'managed.approvalChange.nextTurn':
    '承認ポリシーの変更は次のターンに適用されます。',
  'managed.approvalChange.live':
    '承認ポリシーの変更は、このターン内の以降のツール呼び出しに適用されます。',
  'managed.approvalChange.changing': '承認ポリシーを変更しています…',
  'managed.approvalChange.unconfirmed':
    '承認の変更が確認されていません。元のリクエストの確認を続けてください。',
  'managed.approvalChange.confirm': '確認を続ける',
  'managed.approvalChange.busy':
    '承認ポリシーを変更する前に、現在のターンまたは復旧処理を完了してください。',
  'managed.approvalChange.storage':
    'ブラウザのセッションストレージが利用できません。承認の変更は送信されませんでした。',
  'managed.approvalChange.conflict':
    '承認ポリシーが別の場所で変更されました。現在の選択内容を確認してください。',
  'managed.approvalChange.failed':
    '承認の変更が拒否されました。利用可能なポリシーを確認してください。',
  'managed.permissionRules.title': '権限ルール',
  'managed.permissionRules.description':
    'ルールはこの会話に属します。アイドル時に編集できます。Deny が優先され、明示的な Ask は YOLO 中も常にあなたの承認が必要です。',
  'managed.permissionRules.syntax':
    '1 行に 1 つのルールを記述します: Read、Bash(git status*)、WebFetch(domain:example.com)、mcp__server__tool など。パスルールはサポートされていません。許可は最大 64 件、確認と拒否は各最大 32 件、合計最大 64 件です。',
  'managed.permissionRules.allow': '許可',
  'managed.permissionRules.ask': '毎回確認する',
  'managed.permissionRules.deny': '拒否',
  'managed.permissionRules.invalid':
    'ルールの構文、重複、上限を確認してください: ルールごとに UTF-8 で 512 バイト、合計で 8 KiB です。',
  'managed.permissionRules.clear': 'ルールをクリア',
  'managed.permissionRules.save': 'ルールを保存',
  'managed.model.loading': '利用可能なモデルを読み込み中…',
  'managed.model.optionsError': '利用可能なモデルを読み込めませんでした。',
  'managed.model.reload': 'モデルを再読み込み',
  'managed.model.nextTurn':
    '次のメッセージから選択したモデルが使用されます。実行中のタスクは現在のモデルを維持し、会話履歴も保持されます。',
  'managed.model.changing': 'モデルを変更しています…',
  'managed.model.busy':
    'このセッションではモデルの変更が一時的に利用できません。しばらくしてから再試行してください。',
  'managed.model.conflict':
    'モデルが変更されました。現在の選択を確認して、もう一度お試しください。',
  'managed.model.failed':
    'モデルを変更できませんでした。現在の選択を確認して、もう一度お試しください。',
  'managed.approvalOptionsLoading': '承認モードを読み込み中…',
  'managed.approvalOptionsLoadFailed': '承認モードを読み込めませんでした。',
  'managed.approvalOptionsInvalid':
    'サービスがサポートされていない承認モードを返しました。',
  'managed.approvalFixed':
    'このセッションは承認ポリシーの変更をサポートしていません。',
  'managed.newWorkspaceDescription':
    '既存のプロジェクトディレクトリを選択するか、新しい空のワークスペースに名前を付けてください。',
  'managed.workspaceDirectoryRoot': '許可されたディレクトリ',
  'managed.localDirectoryHint':
    'このコンピューター上の既存のプロジェクトを選択します。ワークスペースのセットアップは自動で行われます。',
  'managed.workspaceDirectoryHint':
    'この許可されたルート内で、実行ホスト上の既存のプロジェクトを選択してください。',
  'managed.workspaceChooseDirectory': '既存のディレクトリを選択',
  'managed.workspaceDirectoryScope':
    '選択したルート内のディレクトリを選択してください。',
  'managed.newWorkspaceName': 'ワークスペース名',
  'managed.newWorkspaceNameInvalid':
    '制御文字を含まない 1–128 文字の名前を使用してください。',
  'managed.newWorkspaceCreate': 'ワークスペースを作成',
  'managed.newWorkspaceCreating': 'ワークスペースを作成中…',
  'managed.newWorkspaceUncertain':
    '作成がまだ確認されていません。再試行して同じワークスペースを確認するか、ローカルの確認を破棄して最初からやり直してください。破棄しても、すでに存在している可能性のあるワークスペースは削除されません。',
  'managed.newWorkspaceResume': 'ワークスペースの作成を再開',
  'managed.newWorkspaceClose': '閉じる',
  'managed.workspaceUnsupported':
    'このサービスは Workspace のバインドをサポートしていません。',
  'managed.workspacePermission': 'Workspace を検出する権限がありません。',
  'managed.workspaceLoadFailed': 'Workspaces を読み込めませんでした。',
  'managed.workspaceStorageUnavailable':
    'ブラウザのセッションストレージが利用できません。作成を安全に開始できません。',
  'managed.workspaceUncertain':
    '作成が確認できません。保存されたリクエストを再試行するか、保存されたセッションを読み込んでください。',
  'managed.workspaceRetryRead': 'セッションの読み取りを再試行',
  'managed.workspaceSessionId': 'セッション ID',
  'managed.workspaceProtocolError': (v) =>
    `セッション ${v?.sessionId ?? ''} は作成されましたが、ワークスペースの紐付けを確認できませんでした。`,
  'managed.workspaceAbandon': 'ローカル確認を破棄',
  'managed.workspaceAbandonWarning':
    '元の空のセッションはまだ存在している可能性があります。このレコードを破棄しても、そのセッションは削除されません。',
  'managed.workspaceAbandonInputWarning':
    'この入力のセッションが既に存在するか、実行中の可能性があります。この記録を破棄しても、そのセッションはキャンセルされません。再送信すると新しい要求が開始され、影響が重複する可能性があります。',
  'managed.workspaceSwitchTitle': 'ワークスペースを切り替えますか？',
  'managed.workspaceSwitchDescription':
    '切り替えると、相対ディレクトリがワークスペースのルートにリセットされます。',
  'managed.workspaceKeep': '選択を保持',
  'managed.workspaceSwitch': '切り替え',
  'managed.phase.admitted': '受理済み',
  'managed.phase.runtime_starting': '環境を準備中',
  'managed.phase.agent_running': '思考中 / 応答中',
  'managed.phase.waiting_runtime': '環境を待機中',
  'managed.phase.tool_running': 'ツールを実行中',
  'managed.phase.cancelling': 'キャンセル中',
  'managed.phase.completed': '完了済み',
  'managed.phase.failed': '失敗',
  'managed.phase.cancelled': 'キャンセル済み',
  'managed.runtime.unknown': '不明',
  'managed.runtime.starting': '準備中',
  'managed.runtime.ready': '準備完了',
  'managed.runtime.failed': '準備に失敗しました',
  'git.currentBranch': (v) => `現在の Git ブランチ: ${v?.branch ?? ''}`,
  'git.detached': 'デタッチされた HEAD',
  'git.clean': '作業ツリーはクリーン',
  'git.operation.merge': 'マージ中',
  'git.operation.rebase': 'リベース中',
  'git.operation.cherry-pick': 'チェリーピック中',
  'git.operation.revert': '元に戻しています',
  'git.operation.bisect': 'バイセクト中',
  'git.conflicted': (v) => `${v?.count ?? 0} 件競合`,
  'git.staged': (v) => `${v?.count ?? 0} ステージ済み`,
  'git.unstaged': (v) => `${v?.count ?? 0} 件変更`,
  'git.untracked': (v) => `${v?.count ?? 0}未追跡`,
  'git.ahead': (v) => `${v?.count ?? 0} 先行`,
  'git.behind': (v) => `${v?.count ?? 0} 遅れ`,
  'git.stash': (v) => `${v?.count ?? 0} スタッシュ済み`,
  'branchPicker.label': 'Git',
  'branchPicker.search': 'ブランチとアクションを検索',
  'branchPicker.loading': 'ブランチを読み込み中…',
  'branchPicker.noBranches': 'ブランチなし',
  'branchPicker.noTags': 'タグなし',
  'branchPicker.action.pull': 'プロジェクトを更新',
  'branchPicker.action.push': 'プッシュ',
  'branchPicker.action.commit': 'コミット',
  'branchPicker.action.newBranch': '新しいブランチ…',
  'branchPicker.action.checkoutRef': 'タグまたはリビジョンをチェックアウト…',
  'branchPicker.action.viewChanges': '変更を表示',
  'branchPicker.action.worktrees': 'ワークツリー…',
  'branchPicker.action.createBranchHere': 'ここにブランチを作成',
  'branchPicker.action.handoffToLocal': 'ローカルへ引き継ぐ',
  'branchPicker.action.moveToWorktree': 'ワークツリーに移動',
  'branchPicker.moveToWorktreeHint':
    'ローカルのチェックアウトには未コミットの変更が保持されます。後で返却するには、ローカルのチェックアウトがクリーンである必要があります。',
  'branchPicker.action.history': '履歴',
  'branchPicker.newBranchPlaceholder': 'ブランチ名',
  'branchPicker.createBranchPlaceholder': '新しいブランチ名',
  'branchPicker.invalidBranchName':
    'ブランチ名が不正です — 空白、~、^、:、?、*、先頭の - は使用できません',
  'branchPicker.checkoutRefPlaceholder': 'タグ名またはコミット SHA',
  'branchPicker.section.recent': '最近',
  'branchPicker.section.local': 'ローカル',
  'branchPicker.section.remote': 'リモート',
  'branchPicker.section.tags': 'タグ',
  'branchPicker.checkedOut': (v) =>
    `チェックアウトしました: ${v?.branch ?? ''}`,
  'branchPicker.createdBranch': (v) =>
    `ブランチを作成しました ${v?.branch ?? ''}`,
  'branchPicker.pushSuccess': 'プッシュしました',
  'branchPicker.pullSuccess': '正常に更新されました',
  'branchPicker.pullBlocked': '未コミットの変更があるため更新できません',
  'branchPicker.pullStash': '変更をスタッシュして更新',
  'branchPicker.pullDiscard': '変更を破棄して更新…',
  'branchPicker.pullDiscardConfirm':
    'コミットされていないすべての変更（未追跡ファイルを含む）を破棄しますか？この操作は元に戻せません。',
  'branchPicker.pullDiscardGo': '破棄して更新',
  'branchPicker.pullStashConflict': (v) =>
    `更新しましたが、スタッシュした変更の復元に失敗しました。変更はスタッシュエントリに保持されています ${String(v?.sha ?? '').slice(0, 12) || '（git stash list を参照）'} — コンフリクトマーカーを解決してから、手動で復元してください。`,
  'branchPicker.checkoutBlocked':
    '未コミットの変更があるため切り替えできません',
  'branchPicker.checkoutStash': '変更をスタッシュして切り替え',
  'branchPicker.checkoutDiscard': '変更を破棄して切り替え…',
  'branchPicker.checkoutDiscardGo': '破棄して切り替え',
  'branchPicker.checkoutStashKept': (v) =>
    `切り替え済み ${v?.branch ?? ''}. ローカルの変更は次の stash エントリに保持されています ${String(v?.sha ?? '').slice(0, 12) || '（git stash list を参照）'} — 必要になったら git stash apply で復元してください。`,
  'branchPicker.cancel': 'キャンセル',
  'branchPicker.hint.upToDate': '最新です',
  'branchPicker.hint.noUpstream': 'アップストリームなし',
  'branchPicker.hint.upstreamGone': 'アップストリームが消失',
  'branchPicker.hint.behindDirty': (v) =>
    `↓${v?.count ?? 0} · 未コミットの変更`,
  'branchPicker.hint.setsUpstream': 'プッシュ時にアップストリームを設定',
  'branchPicker.hint.createsPushBranch': (v) => `作成します ${v?.target ?? ''}`,
  'branchPicker.hint.aheadBehind': (v) =>
    `↑${v?.ahead ?? 0} ↓${v?.behind ?? 0} · 分岐あり`,
  'branchPicker.hint.nothingToPush': 'プッシュする対象がありません',
  'branchPicker.hint.noChanges': '変更なし',
  'branchPicker.hint.changes': (v) => `${v?.count ?? 0} 件の変更`,
  'branchPicker.hint.changesUntracked': (v) =>
    `${v?.count ?? 0} 件の変更 (${v?.untracked ?? 0} 件未追跡)`,
  'branchPicker.action.manageRemotes': 'リモートを管理…',
  'branchPicker.remotes.title': 'リモート',
  'branchPicker.remotes.back': 'ブランチ一覧に戻る',
  'branchPicker.remotes.loading': 'リモートを読み込み中…',
  'branchPicker.remotes.empty': 'リモートが設定されていません',
  'branchPicker.remotes.noMatches': '検索に一致するリモートはありません',
  'branchPicker.remotes.namePlaceholder': 'リモート名',
  'branchPicker.remotes.urlPlaceholder': 'リモートURL',
  'branchPicker.remotes.add': '追加',
  'branchPicker.remotes.remove': (v) => `削除 ${v?.['name'] ?? ''}`,
  'branchPicker.remotes.removeConfirm': '確認',
  'branchPicker.remotes.removeConfirmFor': (v) =>
    `削除の確認 ${v?.['name'] ?? ''}${v?.extras ? ` (${v.extras})` : ''}`,
  'branchPicker.remotes.invisibleName': '（不可視の名前）',
  'branchPicker.remotes.hiddenChars': '（非表示文字）',
  'branchPicker.remotes.lookalikeName': '（よく似た名前）',
  'branchPicker.remotes.searchPlaceholder': 'リモートを検索',
  'branchPicker.remotes.urlTooltipFetch': (v) => `fetch: ${v?.url ?? ''}`,
  'branchPicker.remotes.urlTooltipPush': (v) => `プッシュ: ${v?.url ?? ''}`,
  'branchPicker.remotes.promisor': '部分クローン',
  'branchPicker.remotes.partialClone': (v) => `部分クローン (${v?.filter})`,
  'branchPicker.remotes.customRefspec': 'カスタム refspec',
  'branchPicker.remotes.extraUrls': (v) => `+${v?.count ?? 0} 件の URL`,
  'branchPicker.remotes.otherSettings': (v) =>
    `${v?.count ?? 0} ${v?.count === 1 ? '件のその他の設定' : '件のその他の設定'}`,
  'branchPicker.remotes.added': (v) =>
    `リモートを追加しました ${v?.['name'] ?? ''}`,
  'branchPicker.remotes.removed': (v) =>
    `リモートを削除しました ${v?.['name'] ?? ''}`,
  'branchPicker.remotes.invalidInput':
    'リモート名と URL を入力してください（先頭に - は使用できません）',
  'gitCommit.title': 'コミット',
  'gitCommit.messagePlaceholder':
    'コミットメッセージ（⌘/Ctrl+Enter でコミット）',
  'gitCommit.generating': 'コミットメッセージを生成中…',
  'gitCommit.genFailed':
    '自動生成に失敗しました — メッセージを入力してください',
  'gitCommit.prLogUnavailable':
    '選択したベースブランチのコミットを読み込めませんでした。',
  'gitCommit.prPushFirst':
    'プルリクエストを作成する前に、ブランチをリモートにプッシュしてください。',
  'gitCommit.commit': 'コミット',
  'gitCommit.commitAndPush': 'コミットしてプッシュ',
  'gitCommit.createPr': 'プルリクエストを作成',
  'gitCommit.prTitlePlaceholder': 'プルリクエストのタイトル',
  'gitCommit.prBodyPlaceholder': '説明 (任意)',
  'gitCommit.prEdit': '編集',
  'gitCommit.prPreview': 'プレビュー',
  'gitCommit.prSubmit': '作成',
  'gitCommit.prCreated': (v) =>
    `プルリクエスト #${v?.number ?? ''} を作成しました`,
  'gitCommit.commitSuccess': (v) => `コミット済み ${v?.sha ?? ''}`,
  'gitCommit.commitPushSuccess': (v) =>
    `コミット＆プッシュ済み ${v?.sha ?? ''}`,
  'gitCommit.commitSuccessPushFailed': (v) =>
    `コミット済み ${v?.sha ?? ''} — プッシュに失敗しました: ${v?.error ?? '不明'}`,
  'branchSelect.baseBranch': 'ベースブランチ',
  'branchSelect.search': 'ブランチを検索…',
  'branchSelect.loading': '読み込み中…',
  'branchSelect.noMatches': '一致なし',
  'branchSelect.error': 'ブランチの読み込みに失敗しました',
  'branchSelect.retry': '再試行',
  'branchSelect.local': 'ローカル',
  'gitDiff.title': '変更',
  'gitDiff.summary': (v) =>
    `${v?.count ?? 0} ファイル · +${v?.added ?? 0} −${v?.removed ?? 0}`,
  'gitDiff.loading': '変更を読み込み中…',
  'gitDiff.empty': 'ワーキングツリーに変更はありません',
  'gitDiff.unavailable': 'このワークスペースではGitを利用できません',
  'gitDiff.error': '変更内容の読み込みに失敗しました',
  'gitDiff.binary': 'バイナリ',
  'gitDiff.untracked': '未追跡',
  'gitDiff.deleted': '削除済み',
  'gitDiff.noDiff': '表示する変更はありません',
  'gitDiff.fileError': 'この差分の読み込みに失敗しました',
  'gitDiff.truncated':
    '差分を省略しました — ファイルが大きすぎて全体を表示できません',
  'gitDiff.hidden': (v) => `${v?.count ?? 0} 件のファイルは表示されていません`,
  'gitDiff.expand': (v) => `変更を表示 ${v?.path ?? 'ファイル'}`,
  'gitDiff.collapse': (v) => `次の変更を非表示 ${v?.path ?? 'ファイル'}`,
  'gitMode.title': 'Gitモード',
  'gitMode.current': '現在のブランチ',
  'gitMode.currentDesc': (v) => `直接開発する対象: ${v?.branch ?? 'メイン'}`,
  'gitMode.branch': '新しいブランチ',
  'gitMode.branchDesc': (v) =>
    `次を基点に新しいブランチを作成: ${v?.branch ?? 'メイン'}`,
  'gitMode.branchPlaceholder': 'feat/my-feature',
  'gitMode.branchLabel': 'ブランチ名',
  'gitMode.branchConflictWarning':
    'ワークスペースごとに同時に実行できるブランチセッションは 1 つだけです',
  'gitMode.branchHint': '作業ディレクトリを新しいブランチに切り替えます',
  'gitMode.branchInvalidName': 'ブランチ名が不正です',
  'gitMode.worktree': 'ワークツリー',
  'gitMode.worktreeDesc':
    '最初のメッセージを送信すると、分離されたコピーが作成されます',
  'gitMode.confirmBranch': 'ブランチを作成',
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'gitMode.worktreeBaseRefLabel': 'ベース参照',
        'gitMode.worktreeBaseRefPlaceholder': 'origin/main',
        'gitMode.worktreeHint':
          'ベースが空の場合は自動選択されます。現在のコミットを使うには HEAD を入力してください。ブランチが空の場合は分離状態になります。',
        'gitMode.confirmWorktree': 'ワークツリーを作成',
      }),
  'gitMode.resetToCurrent': '現在のブランチにリセット',
  'gitLog.title': '履歴',
  'gitLog.subtitle': (v) => `${v?.count ?? 0} コミット`,
  'gitLog.loading': '履歴を読み込み中…',
  'gitLog.empty': 'まだコミットはありません',
  'gitLog.unavailable': 'このワークスペースではGitを利用できません',
  'gitLog.error': '履歴の読み込みに失敗しました',
  'gitLog.loadMore': 'さらに読み込む',
  'gitLog.loadingMore': '読み込み中…',
  'gitLog.files': (v) =>
    `${v?.count ?? 0} ファイル · +${v?.added ?? 0} −${v?.removed ?? 0}`,
  'gitLog.detailError': 'コミットの詳細の読み込みに失敗しました',
  'gitLog.hidden': (v) => `${v?.count ?? 0} 件のファイルは表示されていません`,
  'gitLog.copySha': (v) => `コミットをコピー ${v?.sha ?? ''}`,
  'gitLog.allBranches': 'すべてのブランチ',
  'gitLog.search': 'メッセージ、作成者、ハッシュを検索',
  'gitLog.noMatches': '一致するコミットはありません',
  'gitWorktrees.title': 'ワークツリー',
  'gitWorktrees.subtitle': (v) => `${v?.count ?? 0} ワークツリー`,
  'gitWorktrees.loading': 'ワークツリーを読み込み中…',
  'gitWorktrees.error': 'ワークツリーの読み込みに失敗しました',
  'gitWorktrees.unavailable': 'このワークスペースではGitを利用できません',
  'gitWorktrees.empty': 'ワークツリーなし',
  'gitWorktrees.noMatches': '一致するワークツリーがありません',
  'gitWorktrees.newSession': '新しいワークツリーセッション…',
  'gitWorktrees.main': 'メイン',
  'gitWorktrees.current': 'このワークスペース',
  'gitWorktrees.detached': '分離 HEAD',
  'gitWorktrees.bare': 'ベア',
  'gitWorktrees.locked': 'ロック済み',
  'gitWorktrees.prunable': '古い',
  'gitWorktrees.clean': 'クリーン',
  'gitWorktrees.dirty': (v) => `${v?.count ?? 0} 件の変更`,
  'gitWorktrees.statusError': 'ステータス利用不可',
  'gitWorktrees.remove': '削除',
  'gitWorktrees.removeLabel': (v) => `ワークツリーを削除 ${v?.['name'] ?? ''}`,
  'gitWorktrees.removing': '削除中…',
  'gitWorktrees.cancel': 'キャンセル',
  'gitWorktrees.confirm':
    'このワークツリーを削除しますか? ディレクトリはディスクから削除されますが、ブランチは保持されます。',
  'gitWorktrees.confirmStale':
    'この古いエントリを削除しますか? Git は見つけられなくなったワークツリーの追跡を停止します。ディレクトリに残っているものはそのまま残りますが、Git が保持している管理情報は削除されます。',
  'gitWorktrees.confirmDetached':
    'このワークツリーを削除しますか? ディレクトリはディスクから削除されます。detached HEAD 状態のため、保持するブランチはありません。',
  'gitWorktrees.blockedDirty': (v) =>
    `${v?.count ?? 0}未コミットの変更が破棄されます。`,
  'gitWorktrees.blockedInUse': (v) =>
    `${v?.count ?? 0} 件の実行中セッションがチェックアウトを失います。`,
  'gitWorktrees.blockedInUseUnknown': (v) =>
    `次の場所を読み取れませんでした: ${v?.count ?? 0} 件の実行中セッションが作業しています。ここで作業しているセッションはチェックアウトを失います。`,
  'gitWorktrees.blockedUnknown':
    'ワーキングツリーに未コミットの変更があるか確認できませんでした。変更がある場合は破棄されます。',
  'gitWorktrees.blockedOperation': (v) =>
    `未完了の ${v?.operation ?? 'git'} は失われます。`,
  'gitWorktrees.blockedUnmerged': (v) =>
    `ここにコミットを保持しているブランチはありません; ${String(v?.head ?? '').slice(0, 7)} は git の回収対象として残ります。`,
  'gitWorktrees.blockedLocked': (v) =>
    v?.reason
      ? `このワークツリーはロックされています: ${v.reason}`
      : 'このワークツリーはロックされています。',
  'gitWorktrees.blockedRefused': 'Gitがこのワークツリーの削除を拒否しました。',
  'gitWorktrees.blockedWorkspaceHere': (v) =>
    v?.name
      ? `ワークスペース ${v.name} はこの worktree 内にあるため、削除するとワークスペースも失われます。先にワークスペースを削除してください。`
      : '登録済みのワークスペースがこのワークツリー内にあるため、削除するとワークスペースも失われます。先にワークスペースを削除してください。',
  'gitWorktrees.blockedSubmodules':
    'このワークツリーのサブモジュールは独自のリポジトリを持っており、ワークツリーを削除するとそのリポジトリも削除されます。',
  'gitWorktrees.blockedSubmodulesUnknown':
    'この worktree のサブモジュールが独自のリポジトリを持っているかを確認できませんでした。持っている場合、worktree を削除するとそのリポジトリも削除されます。',
  'gitWorktrees.refreshFailed':
    '一覧を更新できなかったため、最新ではない可能性があります。',
  'gitWorktrees.removeAnyway': 'それでも削除',
  'gitWorktrees.removeFailed': 'ワークツリーを削除できませんでした',
  'gitWorktrees.keptDirectory': (v) =>
    `Gitの追跡対象から外れました: ${v?.['name'] ?? ''}、ただしそのディレクトリはディスク上に残っています。`,
  'gitWorktrees.refusedElsewhere': (v) =>
    v?.reason
      ? `削除中 ${v?.['name'] ?? ''} はあなたが他の画面を見ている間に拒否されました: ${v.reason}`
      : `削除中 ${v?.['name'] ?? ''} はあなたが他の画面を見ている間に拒否されました。`,
  'githubPrs.title': 'プルリクエスト',
  'githubPrs.subtitle': (v) => `${v?.count ?? 0} 件オープン`,
  'githubPrs.loading': 'プルリクエストを読み込み中…',
  'githubPrs.empty': 'オープン中のプルリクエストはありません',
  'githubPrs.unavailable': 'このワークスペースは git リポジトリではありません',
  'githubPrs.error': 'プルリクエストの読み込みに失敗しました',
  'githubPrs.cliUnavailable':
    'デーモンホストに GitHub CLI (gh) がインストールされていません。\nインストールして `gh auth login` を実行し、もう一度お試しください。',
  'githubPrs.reviewApproved': '承認済み',
  'githubPrs.reviewChanges': '変更要求あり',
  'githubPrs.reviewRequired': 'レビューが必要',
  'githubPrs.checksPassing': 'チェック成功',
  'githubPrs.checksFailing': 'チェック失敗',
  'githubPrs.checksPending': 'チェック保留中',
  'githubPrs.open': (v) =>
    `プルリクエストを開く #${v?.number ?? ''} 件 (GitHub)`,
  'sessionsOverview.bindPr': 'PR をバインド',
  'sessionsOverview.bindPrPlaceholder': 'PR 番号または URL',
  'sessionsOverview.bindPrSubmit': 'バインド',
  'sessionsOverview.bindPrInvalid':
    'PR 番号または完全な PR URL を入力してください。',
  'sessionsOverview.bindPrNotInList': (v) =>
    `PR #${v?.number ?? ''} はオープン中の PR 一覧にありません。代わりに完全な URL を貼り付けてください。`,
  'sessionsOverview.bindPrListFailed':
    'PR 一覧を読み込めませんでした。代わりに PR の完全な URL を貼り付けてください。',
  'sessionsOverview.bindPrFailed': 'PR のバインドに失敗しました',
  'sessionsOverview.bulkMoveHint': (v) =>
    v?.count === 1
      ? '選択した 1 件のセッションを別のワークスペースへ移動'
      : `選択した ${v?.count ?? 0} 件のセッションを別のワークスペースへ移動`,
  'sessionsOverview.bindPrUnavailable':
    'このワークスペースは git リポジトリではないため、PR 番号を検索できません。代わりに完全な PR URL を貼り付けてください。',
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'sessionsOverview.boundPrsLabel': '紐付け済み PR',
        'sessionsOverview.unbindPrAction': (v) =>
          `削除する PR #${v?.number ?? ''}`,
        'sessionsOverview.unbindPrFailed': 'PR の関連付け解除に失敗しました',
      }),
  'workspace.paneLabel': (v) => `ワークスペース: ${v?.['name'] ?? ''}`,
  'about.auth': '認証',
  'about.baseUrl': 'ベース URL',
  'about.fastModel': '高速モデル',
  'about.memoryUsage': 'メモリ使用量',
  'about.model': 'モデル',
  'about.noProxy': 'プロキシなし',
  'about.noSandbox': 'サンドボックスなし',
  'about.platform': 'OS',
  'about.proxy': 'プロキシ',
  'about.runtime': 'ランタイム',
  'about.sandbox': 'サンドボックス',
  'about.sessionId': 'セッション ID',
  'about.title': 'ステータス',
  'agent.back': '戻る',
  'agent.builtInBadge': '（組み込み）',
  'agent.action.delete': 'エージェントを削除',
  'agent.action.edit': 'エージェントを編集',
  'agent.action.view': 'エージェントを表示',
  'agent.chooseAction': (v) => `アクションを選択: ${v?.['name'] ?? ''}`,
  'agent.chooseActionTitle': 'アクションを選択',
  'agent.colorLabel': '色: ',
  'agent.colorUpdated': (v) => `色を更新: ${v?.['name'] ?? ''}`,
  'agent.create': '新しいサブエージェントを作成',
  'agent.create.button': '作成',
  'agent.create.confirm': '確認して保存',
  'agent.create.desc': '新しいサブエージェントを作成',
  'agent.create.descPlaceholder': 'このエージェントは何をしますか？',
  'agent.create.describeAgent': '要件を記述',
  'agent.create.description': '説明',
  'agent.create.editAgain': '編集',
  'agent.create.enterDescription': '説明を入力',
  'agent.create.enterName': 'サブエージェント名を入力',
  'agent.create.enterPrompt': 'システムプロンプトを入力',
  'agent.create.generateFailed': (v) =>
    `サブエージェントの生成に失敗しました: ${v?.error ?? '不明なエラー'}`,
  'agent.create.generate': '生成',
  'agent.create.generatedDescription': '説明',
  'agent.create.generatedSystemPrompt': 'システムプロンプト',
  'agent.create.generatingConfig': 'サブエージェント設定を生成中...',
  'agent.create.generatingPrompt': '生成中...',
  'agent.create.loading': '作成中...',
  'agent.create.location': '場所を選択',
  'agent.create.method': '生成方法を選択',
  'agent.create.method.manual': '手動作成',
  'agent.create.method.qwen': 'Qwen Codeで生成',
  'agent.create.method.qwen.recommended': 'Qwen Codeで生成（推奨）',
  'agent.create.method.qwen.desc': 'LLM が説明とシステムプロンプトを生成します',
  'agent.create.name': '名前',
  'agent.create.namePlaceholder': 'my-agent',
  'agent.create.nameHelp':
    'このサブエージェントに分かりやすく一意な名前を付けてください。',
  'agent.create.project': 'プロジェクト',
  'agent.create.project.cli': 'ワークスペース',
  'agent.create.project.desc': 'プロジェクトレベルのサブエージェントを作成',
  'agent.create.prompt': 'システムプロンプト',
  'agent.create.promptPlaceholder': 'あなたは次のような専門エージェントです...',
  'agent.create.promptPlaceholder.cli':
    '例: あなたは熟練したコードレビュアーです...',
  'agent.create.promptHelp':
    'このサブエージェントの動作を定義するシステムプロンプトを記述してください。詳細に記述するほど良い結果が得られます。',
  'agent.create.preview': 'プレビュー',
  'agent.create.qwenHint':
    '責務、使用シナリオ、重要な制約を説明し、その後各フィールドを個別に生成してください。',
  'agent.create.qwenPlaceholder':
    '> 例: ベストプラクティスに基づいてコードをレビューする熟練のコードレビュアー...',
  'agent.create.regenerate': '下書きを再生成',
  'agent.create.required': '名前、説明、システムプロンプトは必須です。',
  'agent.create.tools': '許可するツール',
  'agent.create.toolsHelp':
    '正式なツール名をカンマまたは改行で区切って入力してください。MCP ツールは mcp__server__tool の形式です。空欄にするとすべてのツールを継承します。',
  'agent.create.disallowedTools': '許可されていないツール',
  'agent.create.model': 'モデル',
  'agent.create.approvalMode': '承認モード',
  'agent.create.maxTurns': '最大実行ターン数',
  'agent.create.maxTurnsHelp':
    '1 つのタスクにおけるモデルの推論ラウンド数を制限します。上限に達すると実行を停止します。空欄にするとエージェント固有の上限は設定されません。',
  'agent.create.maxTurnsInvalid':
    '最大実行ターン数は正の整数で指定してください。',
  'agent.create.mcpServers': 'MCP サーバー',
  'agent.create.mcpServers.empty': '利用可能な MCP サーバーがありません。',
  'agent.create.mcpServers.select': 'MCP サーバーを選択',
  'agent.create.mcpServers.noneSelected': 'MCP サーバーが選択されていません。',
  'agent.create.modelGenerate': 'モデルで生成',
  'agent.create.modelGenerate.description':
    '必要な内容を記述し、その後、説明とシステムプロンプトを個別に生成して確認してください。',
  'agent.create.color': '色',
  'agent.create.jsonObjectHelp':
    'JSON オブジェクトを入力するか、空欄のままにしてください。',
  'agent.create.save': 'エージェントを保存',
  'agent.create.scope': 'カテゴリ',
  'agent.create.manualDescHelp':
    'このサブエージェントをいつ、どのように使うべきかを記述してください。',
  'agent.create.manualDescPlaceholder':
    '例: ベストプラクティスと潜在的なバグの観点でコードをレビューします。',
  'agent.create.tools.builtin': '組み込みツール',
  'agent.create.tools.empty': '利用可能なツールはありません。',
  'agent.create.tools.mcp': 'MCP ツール',
  'agent.create.tools.type': 'ツール種別',
  'agent.create.tools.selectServer': 'MCP サーバーを選択',
  'agent.create.tools.selectTool': 'ツールを選択',
  'agent.create.tools.noneSelected': 'ツールが選択されていません。',
  'agent.create.tools.initializing': 'ツールカタログを初期化しています...',
  'agent.create.tools.preheatFailed': 'ACP のプレヒートが完了しませんでした。',
  'agent.create.tools.loadFailed': '組み込みツールの読み込みに失敗しました。',
  'agent.create.removeSelection': (v) => `削除 ${v?.['name'] ?? ''}`,
  'agent.create.toolsSelectHelp':
    'このサブエージェントが使用できるツールを選択します。すべて未選択にすると、すべてのツールを継承します。',
  'agent.create.toolsSelection': 'ツールを選択',
  'agent.create.tools.all': 'すべてのツール',
  'agent.create.tools.allDefault': 'すべてのツール（デフォルト）',
  'agent.create.tools.allInfo': 'MCP ツールを含むすべてのツールを選択中',
  'agent.create.tools.allInfoFallback':
    'MCP ツールを含むすべてのツールを選択中',
  'agent.create.tools.editLabel': '• 編集ツール:',
  'agent.create.tools.executionLabel': '• 実行ツール:',
  'agent.create.tools.none': '（なし）',
  'agent.create.tools.readEdit': '読み取り・編集ツール',
  'agent.create.tools.readEditExecute': '読み取り・編集・実行ツール',
  'agent.create.tools.readOnlyLabel': '• 読み取り専用ツール:',
  'agent.create.tools.readOnly': '読み取り専用ツール',
  'agent.create.tools.selected': '選択したツール:',
  'agent.create.user': 'ユーザー',
  'agent.create.user.cli': 'グローバル',
  'agent.create.user.desc': 'ユーザーレベルのサブエージェントを作成',
  'agent.create.useGenerated': 'この下書きを使用',
  'agent.approval.inherit': 'デフォルト',
  'agent.approval.default': 'デフォルトの承認',
  'agent.approval.plan': '計画のみ',
  'agent.approval.auto-edit': '編集を自動承認',
  'agent.approval.yolo': 'すべてのアクションを自動承認',
  'agent.approval.bubble': 'バブル承認',
  'agent.approval.desc.inherit':
    'サブエージェントのデフォルトの承認ルールを使用します。',
  'agent.approval.desc.bubble':
    'ツールの承認リクエストを親セッションに転送します。',
  'agent.createFirstHint':
    "'/agents create' を使って最初のサブエージェントを作成してください。",
  'agent.created': (v) => `作成しました ${v?.['name'] ?? ''}`,
  'agent.edit.save': '変更を保存',
  'agent.updated': (v) => `更新: ${v?.['name'] ?? ''}`,
  'agent.turnsBadge': (v) => `${v?.count ?? 0} ターン`,
  'agent.delete': '削除',
  'agent.delete.confirm': (v) =>
    `削除してもよろしいですか: "${v?.['name'] ?? ''}"?`,
  'agent.delete.loading': '削除中...',
  'agent.delete.no': 'いいえ',
  'agent.delete.title': (v) => `削除 ${v?.['name'] ?? ''}`,
  'agent.delete.yes': 'はい、削除します',
  'agent.deleted': (v) => `削除しました ${v?.['name'] ?? ''}`,
  'agent.edit': '編集',
  'agent.edit.color': '色を編集',
  'agent.edit.tools': 'ツールを編集',
  'agent.editColorTitle': (v) => `色を編集: ${v?.['name'] ?? ''}`,
  'agent.editTitle': (v) => `編集 ${v?.['name'] ?? ''}`,
  'agent.empty': 'サブエージェントが見つかりません。',
  'agent.noMatches': '一致するサブエージェントが見つかりませんでした。',
  'agent.footer.back': 'Esc で戻る',
  'agent.footer.cliBack': 'Enter で選択、↑↓ で移動、Esc で戻る',
  'agent.footer.cliSelect': 'Enter で選択、↑↓ で移動、Esc で閉じる',
  'agent.footer.close': 'Esc で閉じる',
  'agent.footer.deleteConfirm': 'Enter で確定、Esc でキャンセル',
  'agent.footer.enterNext': 'Enter で続行、Esc で戻る',
  'agent.footer.generating': 'Esc でキャンセル',
  'agent.footer.createLocation': 'Enter で続行、↑↓ で移動、Esc でキャンセル',
  'agent.footer.createContinue': 'Enter で続行、↑↓ で移動、Esc で戻る',
  'agent.footer.final': 'Enter で保存、e で保存して編集、Esc で戻る',
  'agent.footer.nav': '↑↓ 移動 · Enter 選択 · Esc 戻る',
  'agent.footer.navBack': '↑↓ 移動 · Enter 選択 · Esc 戻る',
  'agent.footer.navSelect': '↑↓ 移動 · Enter 選択 · Esc 閉じる',
  'agent.footer.viewerBack': 'Esc で戻る',
  'agent.filePathLabel': 'ファイルパス: ',
  'agent.label': 'エージェント',
  'agent.location': '場所',
  'agent.level.builtin': '組み込み',
  'agent.level.extension': '拡張機能',
  'agent.level.project': 'プロジェクト',
  'agent.level.user': 'ユーザー',
  'agent.level.filter': 'エージェントレベルでフィルター',
  'agent.manage': '管理',
  'agent.manage.desc': '既存のサブエージェントを管理',
  'agent.modelLabel': 'モデル: ',
  'agent.overriddenBadge': '（プロジェクトレベルのエージェントにより上書き）',
  'agent.readonly': 'このエージェントは読み取り専用です。',
  'agent.select': 'エージェントを選択してください。',
  'agent.selectAction': 'アクションを選択',
  'agent.descriptionLabel': '説明:',
  'agent.systemPromptLabel': 'システムプロンプト:',
  'agent.level.label': 'レベル',
  'agent.step': (v) => `ステップ ${v?.n ?? ''}`,
  'agent.tools': 'ツール',
  'agent.toolsLabel': 'ツール: ',
  'agent.detail.overview': '基本情報',
  'agent.detail.tools': 'ツール',
  'agent.detail.mcp': 'MCP',
  'agent.detail.hooks': 'フック',
  'agent.detail.systemPrompt': 'システムプロンプト',
  'agent.toolsUpdated': (v) => `ツールを更新: ${v?.['name'] ?? ''}`,
  'agent.usingCount': (v) => `使用中: ${v?.count ?? 0} エージェント`,
  'agent.view': '表示',
  'agents.closed': 'エージェントパネルを閉じました。',
  'agents.title': 'エージェント',
  'subagent.result': '結果',
  'subagent.tools': (v) => `ツール (${v?.count ?? 0})`,
  'subagent.toolsCount': (v) => `${v?.count ?? 0} ツール`,
  'subagent.toggleStream': 'エージェントストリームの詳細を表示/非表示',
  'subagent.creating': '作成中…',
  'subagent.pending': '保留中',
  'subagent.running': '実行中',
  'subagent.background': 'バックグラウンドタスク',
  'subagent.completed': '完了済み',
  'subagent.failed': '失敗',
  'subagent.cancelled': 'キャンセル済み',
  'subagent.paused': '一時停止中',
  'subagent.detailsLoading': 'エージェントの詳細を読み込み中…',
  'subagent.detailsLoadFailed': 'エージェントの詳細の読み込みに失敗しました。',
  'agentType.general-purpose': '汎用',
  'agentType.explore': '探索',
  'agentType.statusline-setup': 'ステータスラインの設定',
  'agentType.review-agent': 'レビューエージェント',
  'agentType.test-engineer': 'テストエンジニア',
  'agentType.fork': 'フォーク',
  'timeline.parallelAgents': '並列エージェント',
  'timeline.thinking': '思考中',
  'timeline.assistantUpdate': 'アシスタントの更新',
  'timeline.toolCalls': (v) => `${v?.count ?? 0} 件のツール呼び出し`,
  'timeline.planUpdate': '計画の更新',
  'timeline.statusUpdate': 'ステータス更新',
  'timeline.userTurn': 'ユーザーターン',
  'timeline.planDetail': '計画の更新',
  'timeline.parallelAgentsDetail': (v) =>
    `${v?.count ?? 0} 件の並列エージェント`,
  'timeline.noActivity': 'アクティビティなし',
  'timeline.sessionTimeline': 'セッションタイムライン',
  'timeline.outline': '会話のアウトライン',
  'timeline.turnPrefix': (v) => `ターン ${v?.index ?? 0}`,
  'timeline.chapter': '会話のチャプター',
  'timeline.chapterTurns': (v) => {
    const count = v?.count ?? 0;
    return `${count} ${count === 1 ? 'ターン' : 'ターン'}`;
  },
  'timeline.currentTurn': '現在のターン',
  'timeline.kind.thought': '思考中',
  'timeline.kind.commentary': 'アシスタントの更新',
  'timeline.kind.tool': 'ツール呼び出し',
  'timeline.kind.agents': '並列エージェント',
  'timeline.kind.plan': '計画の更新',
  'timeline.kind.status': 'ステータス更新',
  'timeline.kind.none': 'ターン',
  'common.copy': 'コピー',
  'common.download': 'ダウンロード',
  'common.downloading': 'ダウンロード中…',
  'common.downloadFailed': (v) =>
    `ダウンロードに失敗しました: ${v?.message ?? ''}`,
  'common.open': '開く',
  'common.openFailed': (v) => `リンクを開けませんでした: ${v?.message ?? ''}`,
  'excel.worksheet': 'ワークシート',
  'excel.row': '行',
  'excel.truncated': (v) =>
    `プレビューの上限: ${v?.cells} セルまで(ワークシートごと)。すべての内容は元のファイルをダウンロードしてください。`,
  'excel.previousWorksheets': '前のワークシート',
  'excel.nextWorksheets': '次のワークシート',
  'excel.empty': 'このワークシートは空です。',
  'excel.notCalculated': '未計算',
  'excel.tooLarge':
    'Excel のプレビューは 10 MiB までのファイルに対応しています。開くには元のファイルをダウンロードしてください。',
  'excel.invalid':
    'このワークブックはプレビューできません。破損、パスワード保護、複雑すぎる、またはこのブラウザでサポートされていない可能性があります。元のファイルをダウンロードできます。',
  'excel.timeout':
    'このワークブックはプレビューに時間がかかりすぎています。元のファイルをダウンロードして開いてください。',
  'docx.tooLarge':
    'DOCX のプレビューは 10 MiB までのファイルに対応しています。開くには元のファイルをダウンロードしてください。',
  'docx.invalid':
    'この DOCX ドキュメントはプレビューできません。元のファイルをダウンロードできます。',
  'docx.timeout':
    'このドキュメントのプレビューに時間がかかりすぎています。元のファイルをダウンロードするか、もう一度お試しください。',
  'artifact.openLink': 'リンクを開く',
  'artifact.longDocument':
    'ファイルが大きいため、既定でソースを表示しています。',
  'artifact.renderFullPreview': '完全なプレビューをレンダリング',
  'artifact.registrationFailed': (v) =>
    `エクスポートされた成果物を追加できませんでした: ${v?.message ?? ''}`,
  'artifact.previewFailed': (v) =>
    `プレビューを読み込めませんでした: ${v?.message ?? ''}`,
  'artifact.showSource': 'ソースを表示',
  'artifact.detailTitle': 'アーティファクト',
  'artifact.automationSnapshot': '自動化スナップショット',
  'artifact.field.type': '種類',
  'artifact.field.storage': 'ストレージ',
  'artifact.field.status': 'ステータス',
  'artifact.field.source': 'ソース',
  'artifact.field.size': 'サイズ',
  'artifact.field.created': '作成済み',
  'artifact.field.updated': '更新済み',
  'artifact.field.tool': 'ツール',
  'artifact.field.toolCall': 'ツール呼び出し',
  'artifact.field.turn': 'ターン',
  'artifact.field.revision': 'リビジョン',
  'artifact.field.content': 'コンテンツ',
  'artifact.descriptionSection': '説明',
  'artifact.detailsSection': '詳細',
  'artifact.locationSection': '場所',
  'artifact.automationId': '自動化 ID',
  'artifact.schedule': 'スケジュール',
  'artifact.timezone': 'タイムゾーン',
  'artifact.nextRun': '次回の実行',
  'artifact.loading': 'アーティファクトを読み込み中...',
  'artifact.notFound': 'アーティファクトが見つかりません。',
  'artifact.loadingImage': '画像を読み込み中...',
  'artifact.noFileChanges': 'レビューするファイル変更はありません。',
  'artifact.noDiff': '差分はありません。',
  'artifact.diffUnavailable': (v) => `差分を表示できません: ${v?.error ?? ''}`,
  'artifact.directoryUnsupported':
    'ディレクトリはアーティファクトとして開けません。',
  'artifact.badge': 'アーティファクト',
  'artifact.closeTab': (v) => `閉じる ${v?.title ?? ''}`,
  'artifact.closeTabTitle': '閉じる',
  'artifact.downloadFile': (v) => `ダウンロード ${v?.['name'] ?? ''}`,
  'artifact.previewTitle': (v) => `プレビュー ${v?.path ?? ''}`,
  'artifact.value.kind.Audio': '音声',
  'artifact.value.kind.HTML': 'HTML',
  'artifact.value.kind.Markdown': 'Markdown',
  'artifact.value.kind.PDF': 'PDF',
  'artifact.value.kind.Image': '画像',
  'artifact.value.kind.Video': '動画',
  'artifact.value.kind.Word': '単語',
  'artifact.value.kind.Excel': 'Excel',
  'artifact.value.kind.PowerPoint': 'PowerPoint',
  'artifact.value.kind.CSV': 'CSV',
  'artifact.value.kind.Notebook': 'ノートブック',
  'artifact.value.kind.Document': 'ドキュメント',
  'artifact.value.kind.image': '画像',
  'artifact.value.kind.video': '動画',
  'artifact.value.kind.audio': '音声',
  'artifact.value.kind.file': 'ファイル',
  'artifact.value.kind.link': 'リンク',
  'artifact.value.kind.other': 'その他',
  'artifact.value.kind.artifact': 'アーティファクト',
  'artifact.value.storage.workspace': 'ワークスペース',
  'artifact.value.storage.external_url': 'external_url',
  'artifact.value.storage.managed': '管理済み',
  'artifact.value.storage.published': '公開済み',
  'artifact.value.source.tool': 'ツール',
  'artifact.value.source.hook': 'フック',
  'artifact.value.source.client': 'クライアント',
  'artifact.value.status.available': '利用可能',
  'artifact.value.status.missing': '欠落',
  'artifact.value.status.changed': '変更済み',
  'diff.fileDiff': 'ファイルの差分',
  'common.na': '該当なし',
  'common.server': 'サーバー',
  'common.agent': 'エージェント',
  'common.auto': '自動',
  'common.runtime': 'ランタイム',
  'common.failedToLoad': '読み込みに失敗しました',
  'common.rightPanel': '右パネル',
  'spinner.label': '読み込み中',
  'auth.notSet': '（未設定）',
  'auth.apiKeyPlaceholder': 'sk-...',
  'auth.modelsPlaceholder': 'model-id-1, model-id-2',
  'model.usingModel': (v) =>
    `使用中 ${v?.isRuntime ? '実行時間 ' : ''}モデル: ${v?.modelId ?? ''}`,
  'mermaid.label': 'mermaid',
  'mermaid.errorLabel': 'mermaid（エラー）',
  'user.uploadedImage': (v) =>
    `ユーザーがアップロードした画像 ${v?.index ?? 1}`,
  'resume.failedToLoad': 'セッションの読み込みに失敗しました',
  'toast.dismiss': '通知を閉じる',
  'toast.dismissShort': '閉じる',
  'insight.ready': 'インサイトレポートを生成しました！',
  'request.cancelled': 'リクエストをキャンセルしました。',
  'visionBridge.model': 'ビジョンモデル',
  'visionBridge.skipped': (v) =>
    `ビジョンブリッジをキャンセルしました。${v?.egressOccurred === 1 ? ` 画像とプロンプト/コンテキストは次のモデルに送信されました: ${v?.target ?? ''}.` : ''}`,
  'visionBridge.failed': (v) =>
    v?.egressOccurred === 1
      ? `ビジョンブリッジ (${v?.modelName ?? ''}）が失敗しました: ビジョンモデルへのリクエストが失敗しました。画像とプロンプト/コンテキストの送信先: ${v?.target ?? ''}. 画像は解釈されませんでした。`
      : `ビジョンブリッジ (${v?.target ?? ''}）が失敗しました: ビジョンブリッジを実行できませんでした。画像は解釈されていません。`,
  'visionBridge.ok': (v) =>
    `変換しました ${v?.convertedCount ?? 0} 画像${Number(v?.omittedCount ?? 0) > 0 ? ` (${v?.omittedCount ?? 0} 画像を省略)` : ''} でテキスト送信 / 経由 ${v?.target ?? ''}.${v?.egressOccurred === 1 ? ' 画像とプロンプト/コンテキストはそのモデルに送信されました。' : ''}`,
  'approval.goal.title': 'セッション目標の確認',
  'approval.goal.overview': '目標の概要',
  'approval.goal.full': '全文',
  'approval.goal.outcome': '結果',
  'approval.goal.doneWhen': '完了条件',
  'approval.goal.mustNot': '制約',
  'approval.goal.budget': '予算',
  'approval.goal.onBlock': 'ブロックされたとき',
  'approval.goal.context': 'コンテキスト',
  'approval.goal.confirm': '目標を設定して続行',
  'approval.goal.reject': '後で',
  'approval.goal.hint':
    'この目標を設定すると実行が継続され、各ターン後に進捗を確認します。ブロッカーは報告されます。',
  'approval.goal.pending': '送信中…',
  'approval.goal.failed':
    '選択を送信できませんでした。もう一度お試しください。',
  'approval.execQuestion': (v) => `次の実行を許可: '${v?.tool ?? ''}'?`,
  'approval.changeQuestion': 'この変更を適用しますか?',
  'approval.localOnly.hint':
    'このデーモンは自身のマシン上でのみ承認を受け付けるため、ここで選択した内容は拒否される場合があります。',
  'approval.localOnly.refused':
    'このデーモンは自身のマシン上でのみ承認を受け付けます。このリクエストはそちらで承認してください。ここでは拒否のみ可能です。',
  'approval.launchAgentQuestion': 'このエージェントを起動しますか？',
  'approval.explain': '説明',
  'approval.explanation': 'コマンドの説明',
  'approval.explaining': '説明中…',
  'approval.explanationThinking': '思考中…',
  'approval.explanationFailed': '説明に失敗しました',
  'approval.reExplain': 'もう一度説明',
  'approval.autoMode.external_read':
    '自動モードでワークスペース外のファイルを読み取るには手動承認が必要です。',
  'approval.autoMode.external_write':
    '自動モードでワークスペース外に書き込むには手動承認が必要です。',
  'approval.autoMode.external_directory':
    '自動モードでワークスペース外でコマンドを実行するには手動承認が必要です。',
  'approval.autoMode.safety_check':
    '自動モードでコミットを書き換えるには手動承認が必要です。',
  'approval.autoMode.classifier_blocked_retry':
    '自動モードで以前に同じ操作がブロックされました。手動で確認してください。',
  'approval.autoMode.consecutive_block': (vars) =>
    `自動モードでこの操作の連続拒否回数が上限に達しました${vars?.['detail'] ?? ''}。手動で確認してください。`,
  'approval.autoMode.total_denial': (vars) =>
    `自動モードでこのセッションの拒否回数が上限に達しました${vars?.['detail'] ?? ''}。手動で確認してください。`,
  'approval.autoMode.consecutive_unavailable':
    '自動モードで操作の分類に連続して失敗しました。この操作を手動で確認してください。',
  'approval.autoMode.classifier_unavailable': (vars) =>
    `自動モードでこの操作を分類できませんでした${vars?.['detail'] ?? ''}。手動で確認してください。分類器を使わずに続行する場合は、デフォルトモードへの切り替えをお勧めします。`,
  'approval.autoMode.plan_classifier_unavailable': (vars) =>
    `自動モードでこの操作を分類できませんでした${vars?.['detail'] ?? ''}。手動で確認してください。`,
  'approval.option.allowOnce': 'はい、1 回のみ許可',
  'approval.option.approvalScopes': '承認オプション',
  'approval.option.allowOnceAndSwitchToDefault':
    '一度だけ許可してデフォルトモードに切り替える',
  'approval.option.restorePrevious': 'はい、以前のモードに戻します',
  'approval.option.rejectOnce': '拒否',
  'approval.option.allowAllEdits': 'すべての編集を許可',
  'approval.option.allowAlwaysProject': 'このプロジェクトでは常に許可',
  'approval.option.sessionWorkspace':
    'このセッション中はこのワークスペースへのアクセスを許可',
  'approval.option.sessionDirectory':
    'このセッション中はこのディレクトリへのアクセスを許可',
  'approval.option.allowAlwaysUser': 'このユーザーには常に許可',
  'approval.option.allowAlwaysServer': 'このサーバーでは常に許可',
  'approval.option.allowAlwaysTool': 'このツールでは常に許可',
  'assistant.branch': 'ここから新しいチャット',
  'assistant.copyContent': '内容をコピー',
  'hooks.title': 'フック統計',
  'hooks.thisTurn': 'このターン · メインエージェント',
  'hooks.executions': '実行回数',
  'hooks.blocked': 'ブロック済み',
  'hooks.unsuccessful': '失敗',
  'hooks.count': (v) => String(v?.count ?? 0),
  'hooks.duration': '合計時間',
  'hooks.compactSummary': (v) =>
    `${v?.executions ?? 0} 回の実行 · ${v?.blocked ?? 0} ブロック済み · ${v?.unsuccessful ?? 0} 失敗 · ${v?.duration ?? '—'}`,
  'hooks.partial': '部分的な記録です。合計は記録された実行のみを対象とします。',
  'hooks.more': '返信のその他の操作',
  'hooks.loading': 'フックを読み込み中…',
  'hooks.loadFailed': 'フックの記録を読み込めませんでした。',
  'hooks.retry': '再試行',
  'hooks.loadMore': 'さらに 50 件読み込む',
  'hooks.type': 'フックの種類',
  'hooks.started': '開始済み',
  'hooks.ended': '終了済み',
  'hooks.exitCode': '終了コード',
  'hooks.dispatchDuration': 'ディスパッチ所要時間',
  'hooks.dispatchHelp':
    'バックグラウンドに送信しました。最終結果は収集されません。',
  'hooks.unknownHelp':
    'ターミナルの結果が記録されていないか、接続が中断されました。',
  'hooks.status.running': '実行中',
  'hooks.status.unknown': '結果を取得できません',
  'hooks.status.dispatched': 'バックグラウンドに送信しました',
  'hooks.status.success': '成功',
  'hooks.status.blocked': 'ブロック済み',
  'hooks.status.error': '失敗',
  'hooks.status.timeout': 'タイムアウトしました',
  'hooks.status.cancelled': 'キャンセル済み',
  'hooks.source.system': 'システム',
  'hooks.source.user': 'ユーザー',
  'hooks.source.project': 'プロジェクト',
  'hooks.source.extensions': '拡張機能',
  'hooks.source.session': 'セッション',
  'hooks.source.unknown': '不明なソース',
  'hooks.coverage.recorded': 'フックの実行記録はありません。',
  'hooks.coverage.unrecorded':
    'このターンではフックの実行が記録されませんでした。',
  'hooks.coverage.unsupported':
    'このランタイムではフック統計はサポートされていません。',
  'hooks.coverage.partial': '保持されている記録に実行はありません。',
  'assistant.selectionCopy': '選択範囲をコピー',
  'assistant.copyPlainText': 'プレーンテキストをコピー',
  'assistant.copyMarkdown': 'Markdown をコピー',
  'assistant.copyMarkdownSource': 'Markdown ソースをコピー',
  'artifact.selectionPromptPlaceholder': '選択範囲について Qwen に質問…',
  'artifact.selectionPromptLabel': '選択テキストへの指示',
  'artifact.selectionMenuLabel': '選択範囲の操作',
  'artifact.selectionAddToChat': 'チャットに追加',
  'artifact.selectionAddNote': 'メモを保存',
  'artifact.selectionAddNoteHint':
    'まとめて送信するには、まずメモを入力してください',
  'artifact.selectionNotesCountOne': 'メモ 1 件',
  'artifact.selectionNotesCount': (v) => `メモ ${v?.count ?? 0} 件`,
  'artifact.selectionNotesShow': 'メモを表示',
  'artifact.selectionNotesHide': 'メモを隠す',
  'artifact.selectionNotesInsertAll': 'すべてチャットに挿入',
  'artifact.selectionNotesClearAll': 'すべてクリア',
  'artifact.selectionNoteOutdated': '変更済み',
  'artifact.selectionNoteOutdatedTitle':
    'この箇所はドキュメント内で変更されました',
  'artifact.selectionNoteLocate': '該当箇所へ移動',
  'artifact.selectionNoteInsert': 'チャットに挿入',
  'artifact.selectionNoteEdit': 'メモを編集',
  'artifact.selectionNoteSave': '保存',
  'artifact.selectionNoteCancel': 'キャンセル',
  'artifact.selectionNoteDelete': 'メモを削除',
  'artifact.selectionActionRemove': 'これを削除',
  'artifact.selectionActionRemovePrefix': 'この部分を削除してください: ',
  'artifact.selectionActionGoDeeper': 'さらに詳しく',
  'artifact.selectionActionGoDeeperPrefix':
    'この部分についてさらに詳しく説明してください: ',
  'artifact.selectionActionRephrase': '言い換え',
  'artifact.selectionActionRephrasePrefix': 'この部分を言い換えてください: ',
  'assistant.dissatisfied': '未達成',
  'assistant.satisfied': '充足',
  'agentMessage.status.failed': '失敗',
  'agentMessage.status.cancelled': '停止済み',
  'agentMessage.status.offline': 'ランタイム オフライン',
  'agentMessage.tokens': (v) => `${v?.count ?? 0} トークン`,
  'agentMessage.steps': 'ステップ',
  'agentMessage.noAction': (v) =>
    `${v?.['name'] ?? ''} は実行する処理がありませんでした`,
  'agentMessage.step.running': '実行中',
  'agentMessage.step.completed': '完了',
  'agentMessage.step.failed': '失敗',
  'agentMessage.step.stopped': '停止済み',
  'at.category.extensions': '拡張機能',
  'at.category.extensions.description': 'アクティブな拡張機能を参照',
  'at.category.files': 'ファイル',
  'at.category.files.description': 'ワークスペースファイルを参照',
  'at.category.sessions': 'セッション',
  'at.category.sessions.description': '過去のワークスペースセッションを参照',
  'at.files.upload': 'ファイルをアップロード',
  'at.files.upload.description': 'このフォルダにファイルをアップロード',
  'composer.upload.pending': '待機中',
  'composer.upload.uploading': 'アップロード中',
  'composer.upload.done': 'アップロード済み',
  'composer.upload.error': '失敗',
  'composer.upload.error.noDaemon': 'デーモン接続なし',
  'composer.upload.error.tooLarge': (v) =>
    `ファイルが上限を超えています ${v?.limit ?? ''} アップロード上限`,
  'composer.upload.error.tooManyFiles': (v) =>
    `${v?.count ?? 0} 件のファイルは追加されませんでした (バッチごとの上限)`,
  'composer.upload.cancel': 'アップロードをキャンセル',
  'composer.upload.dismiss': '閉じる',
  'composer.upload.renamed': '保存名',
  'composer.upload.drop': 'ファイルをドロップ',
  'composer.removeTag': (v) => `削除 ${v?.['name'] ?? ''}`,
  'composer.removeImage': '画像を削除',
  'composer.dropChoice.title': (v) =>
    Number(v?.count) === 1
      ? 'ドロップしたファイルを追加'
      : `追加 ${v?.count ?? 0} ドロップされたファイル`,
  'composer.dropChoice.description':
    'ファイルをこのメッセージに添付してエージェントに読ませるか、ワークスペースにアップロードして @ 参照を挿入します。',
  'composer.dropChoice.cancel': 'キャンセル',
  'composer.dropChoice.upload': 'ワークスペースにアップロード',
  'composer.dropChoice.reference': 'メッセージに添付',
  'composer.dropChoice.moreFiles': (v) =>
    `および ${v?.count ?? 0} 件のファイル`,
  'composerAdd.trigger': 'メッセージに追加',
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'composerMobile.expand': 'エディターを展開',
        'composerMobile.tapOrHold': '入力するか、長押しして話す',
        'composerMobile.advancedMode': '詳細モードに切り替え',
        'composerMobile.simpleMode': 'シンプルモードに切り替え',
        'composerMobile.hideKeyboard': 'キーボードを非表示',
        'composerMobile.collapseComposer': '入力を非表示',
        'composerMobile.expandComposer': '入力を表示',
        'composerMobile.expandComposerWithDraft': '入力を表示 (未送信の下書き)',
        'composerMobile.expandComposerRunning': '入力を表示 (応答生成中)',
        'composerMobile.expandComposerRunningWithDraft':
          '入力を表示 (応答生成中、未送信の下書き)',
        'composerMobile.done': '完了',
        'composerMobile.photos': '写真',
        'composerMobile.camera': '写真を撮る',
        'composerMobile.files': 'ファイルを添付',
        'composerMobile.commands': 'すべてのコマンド',
        'composerMobile.searchCommands': 'コマンドを検索',
        'composerMobile.history': '入力履歴',
        'composerMobile.acceptFollowup': '候補を確定',
        'composerMobile.dismissFollowup': '提案を却下',
        'composerMobile.caretUp': 'カーソルを上に移動',
        'composerMobile.caretDown': 'カーソルを下に移動',
        'composerMobile.caretRight': 'カーソルを右に移動',
        'composerMobile.insertSlash': 'スラッシュを挿入',
        'composerMobile.insertAt': '@ を挿入',
        'composerMobile.stop': '停止',
        'composerMobile.attachments': (v) =>
          `添付されたファイル/画像: ${v?.count ?? 0}`,
      }),
  'composerAdd.emptyState': 'ここでは追加操作を利用できません',
  'composerAdd.noResults': '結果がありません',
  'composerAdd.loadError': '結果の読み込みに失敗しました',
  'composerAdd.unavailable': '利用不可',
  'composerAdd.file.label': 'ファイルを追加',
  'composerAdd.file.description': 'ファイルを添付またはアップロード',
  'composerAdd.file.attachDisabled': 'メッセージの添付ファイルは利用できません',
  'composerAdd.file.uploadDisabled':
    'ワークスペースへのアップロードは利用できません',
  'composerAdd.referenceFile.label': '参照ファイル',
  'composerAdd.referenceFile.description': 'ファイルまたはフォルダーを参照',
  'composerAdd.referenceFile.searchPlaceholder':
    'ワークスペースのファイルを検索',
  'composerAdd.extensions.label': '拡張機能',
  'composerAdd.extensions.description': '有効な拡張機能を参照',
  'composerAdd.extensions.empty': '有効な拡張機能はありません',
  'composerAdd.mcp.label': 'MCP',
  'composerAdd.mcp.description': 'MCPサーバーを参照',
  'composerAdd.mcp.empty': '利用可能な MCP サーバーがありません',
  'managed.mcp.catalog': (v) =>
    `カタログスナップショット: ${`${v?.tools ?? 0} ツール`} (${v?.toolsState}); ${`${v?.resources ?? 0} リソース`} (${v?.resourcesState}); ${`${v?.prompts ?? 0} プロンプト`} (${v?.promptsState})`,
  'managed.mcp.discovery.complete': '完了',
  'managed.mcp.discovery.partial': '部分的',
  'managed.mcp.discovery.failed': '失敗',
  'managed.mcp.discovery.stale': '古い',
  'composerAdd.skills.label': 'スキル',
  'composerAdd.skills.description': '専用スキルを使用',
  'composerAdd.plan.label': '計画モード',
  'composerAdd.plan.description': 'まず計画を立て、承認後に実行',
  'composerAdd.plan.busy': 'モードを切り替え中',
  'composerAdd.btw.label': 'ちょっとした質問をする',
  'composerAdd.btw.description': 'メインタスクを実行し続ける',
  'composerAdd.btw.textOnly': '先に添付ファイルを削除してください',
  'local.send': '別のセッションにメッセージを送信',
  'send.noAttachments':
    '/send はテキストのみ送信できます。先に添付ファイルを削除してください',
  'send.workspaceLocked':
    'このビューでは、そのワークスペース内のセッションにのみ送信したり、セッションを開いたりできます。',
  'send.remoteSessionUnavailable': (v) =>
    `このサブセッションは、リンクされたデーモン "${v?.['name'] ?? ''}"。開くには、このブラウザをそのデーモンに接続してください。`,
  'send.daemonUnavailable':
    '/send --daemon を使用するには、Web Shell、SDK、および送信側のデーモンを更新してください。',
  'send.missingMessage': '/send で送信するメッセージを入力してください。',
  'send.missingValue': (v) => `${v?.option ?? ''} には値が必要です`,
  'send.duplicateOption': (v) => `${v?.option ?? ''} が 2 回指定されています`,
  'send.option.daemon': 'デーモンリンク (--workspace が必要)',
  'send.option.workspace': '対象ワークスペース',
  'send.option.sessionId': '送信先のセッション (デフォルト: 新規セッション)',
  'at.category.mcpResources': 'MCP リソース',
  'at.category.mcpResources.description': 'MCPサーバーのリソースを参照',
  'at.menu': '参照メニュー',
  'at.previousTab': '前のタブ',
  'at.nextTab': '次のタブ',
  'common.back': '戻る',
  'common.all': 'すべて',
  'common.add': '追加',
  'common.cancel': 'キャンセル',
  'common.close': '閉じる',
  'common.done': '完了',
  'common.fullscreen': '全画面表示',
  'common.exitFullscreen': '全画面表示を終了',
  'common.continue': '続行',
  'common.current': '現在',
  'common.disabled': '無効',
  'common.enabled': '有効',
  'common.enterSelect': 'Enter で選択',
  'common.invalid': '無効',
  'common.loading': '読み込み中...',
  'common.retry': '再試行',
  'session.recovery.interrupted_prompt':
    '前回のリクエストは、応答が完了する前に中断されました。',
  'session.recovery.interrupted_turn':
    '前回のタスクは中断されました。一部のツール結果は保存されていません。',
  'session.recovery.degraded_history':
    '会話履歴が不完全です。中断されたタスクは続行できません。',
  'session.recovery.continue': '実行を続行',
  'session.recovery.switchRetry': 'モデルを切り替えて再試行',
  'session.recovery.switchContinue': 'モデルを切り替えて続行',
  'session.recovery.switchConfirm': (v) =>
    `切り替え先 ${v?.model} このセッションのみに適用しますか?操作が繰り返される可能性があります。`,
  'session.recovery.confirmContinue': '確認して続行',
  'session.recovery.continuing': '続行中…',
  'session.recovery.failed': '会話を続行できませんでした。',
  'session.recovery.unknownCancellation':
    'この古いセッションはキャンセルされましたが、理由が記録されていません。続行する前に確認してください。',
  'session.recovery.confirmCancellation':
    'このターンは意図的に停止された可能性があります。続行しますか?',
  'restartRecovery.title': (v) =>
    `再起動により ${v?.['count'] ?? 0} 件のタスクが中断されました`,
  'restartRecovery.review': 'レビュー',
  'restartRecovery.hide': '非表示',
  'restartRecovery.continue': '続行',
  'restartRecovery.continueAll': 'すべて続行',
  'restartRecovery.dismiss': '閉じる',
  'restartRecovery.dismissAll': 'すべて閉じる',
  'restartRecovery.confirmToolTurn': '確認して続行',
  'restartRecovery.toolTurnHint':
    'このタスクはツール呼び出し中に停止しました。続行すると、未完了の呼び出しを失敗として終了してからモデルが再開します。',
  'restartRecovery.inFlight': 'プロセスが中断されました',
  'restartRecovery.daemonShutdown': 'デーモンを再起動しました',
  'restartRecovery.interrupted': '中断',
  'restartRecovery.workspaceRemoved': 'ワークスペースが削除されました',
  'restartRecovery.trustReconfigured':
    'ワークスペースの信頼設定が変更されました',
  'restartRecovery.cancellationNeedsConversation':
    'このキャンセルを確認するには、会話を開いてください。',
  'restartRecovery.notContinuable': 'このタスクは復旧待ちではなくなりました。',
  'restartRecovery.failed': '続行できませんでした',
  'restartRecovery.dismissFailed': '閉じられませんでした',
  'restartRecovery.batchStopped':
    'デーモンから応答がありません。以前のセッションがすでに実行中の可能性があります。再試行する前に状態を確認してください。',
  'restartRecovery.dismissBatchStopped':
    'デーモンから応答がありません。以前の却下操作はすでに保存されている可能性があります。再試行する前に更新してください。',
  'restartRecovery.loadFailed': '中断されたタスクを読み取れませんでした',
  'restartRecovery.retry': '再試行',
  'restartRecovery.truncated':
    'スキャン上限を超えて、中断されたタスクがさらに存在する可能性があります。再試行して再度スキャンしてください。',
  'restartRecovery.scanFailedWorkspaces': (v) =>
    `スキャンできませんでした: ${v?.workspaces ?? ''}`,
  'session.archived': 'この会話はアーカイブされています',
  'session.archivedDescription': '会話を開く前にアーカイブを解除してください。',
  'session.capabilitiesFailed':
    'デーモンの機能情報を読み込めませんでした。この会話を開く前に再試行してください。',
  'session.contextConflict':
    'スタンドアロンまたは Live の会話リンクに、ワークスペースのターゲットを含めることはできません。',
  'session.loadFailed': '会話の読み込みに失敗しました',
  'session.splitAddFailed':
    '一部のセッションを分割ビューに追加できませんでした。もう一度お試しください。',
  'session.notFound': '会話が見つかりません',
  'session.notFoundDescription':
    'このスタンドアロンの会話は存在しなくなりました。',
  'session.resolving': '会話を開いています...',
  'session.standaloneUnavailable': 'スタンドアロンの会話は利用できません',
  'session.standaloneUpgradeRequired':
    'スタンドアロンの会話を開くには、デーモンをアップグレードしてください。',
  'session.stillCreating':
    '会話は現在も作成中です。もう一度確認してみてください。',
  'session.recoveryPending':
    '作成は成功した可能性がありますが、結果を確認できませんでした。会話が重複して作成されるのを避けるため、送信を一時停止しています。',
  'session.recoveryChecking': '予約された会話 ID を確認しています...',
  'session.recoveryStillCreating':
    '会話は現在も作成中です。しばらくしてから再度確認してください。',
  'session.recoveryAbsent':
    '予約された ID に対応する会話は存在しません。新しい会話を明示的に開始できます。',
  'session.recoveryUnknown':
    '作成結果がまだ不明です。別の会話を始める前に、もう一度確認してください。',
  'session.recoveryArchived':
    '復元された会話はアーカイブされています。開く前にアーカイブを解除してください。',
  'session.recoveryCheckFailed': '会話の作成確認に失敗しました',
  'session.recoveryBlocksAction':
    '続行する前に、保留中のスタンドアロン会話の状態を解決してください。',
  'session.checkStatus': '状態を確認',
  'session.retryCreation': '新しい会話を開始',
  'session.writerBlocked':
    '別の Qwen プロセスまたは未解放のライターロックがこの会話をブロックしている可能性があります。他のプロセスで会話を閉じてから再試行してください。それでも失敗する場合は、復旧の前にローカルデーモンの診断を確認してください。',
  'session.directoryRecreated':
    'トランスクリプトは復元されましたが、以前のプライベートディレクトリのファイルは利用できませんでした。',
  'session.directoryMissing':
    'この会話のプライベート作業ディレクトリが見つかりません。次のプロンプトを送信する前に修復してください。',
  'session.directoryCompromised':
    'このプライベート作業ディレクトリは安全ではなく、自動では修復できません。トランスクリプトをエクスポートしてから、会話を削除してください。',
  'session.repair': 'ディレクトリを修復',
  'session.repairing': '修復中...',
  'session.repairFailed': 'プライベート作業ディレクトリを修復できませんでした',
  'session.repairSucceeded': 'プライベート作業ディレクトリを修復しました。',
  'session.unarchive': 'アーカイブ解除',
  'session.unarchiveFailed': 'この会話のアーカイブを解除できませんでした。',
  'session.workspaceActionUnavailable':
    'この操作はプロジェクトの会話でのみ利用できます。',
  'session.backendActionUnavailable':
    'この操作は現在のセッションバックエンドではサポートされていません。',
  'common.save': '保存',
  'common.navigate': '↑↓ 移動',
  'common.next': '次へ',
  'common.noResults': '結果がありません',
  'common.previous': '前へ',
  'common.expand': '展開',
  'common.collapse': '折りたたむ',
  'common.refresh': '更新',
  'common.search': '検索',
  'common.valid': '有効',
  'common.clients': (v) => `${v?.count ?? 0} クライアント`,
  'agent.count': (v) => `${v?.count ?? 0} エージェント`,
  'askUser.submit': '送信',
  'askUser.submitting': '送信中...',
  'askUser.submitFailed': '回答を送信できませんでした',
  'askUser.submitOptionUnavailable': '送信オプションは利用できません',
  'askUser.ignore': '無視',
  'askUser.askDetails': '詳細を尋ねる',
  'askUser.askDetailsHint':
    '回答する前に、この質問を説明するサイドタスクを開いてください',
  'askUser.detailsPrompt': (v) =>
    import.meta.env.MODE === 'transcript'
      ? ''
      : `${v?.questions ?? ''}

メインセッションは、上記の質問に私が答えるのを待っています。答える前に詳細を理解したいです。まず関連するコードとコンテキストを読んでください。すべての主張は検証した事実に基づき、未検証のものは明示してください。

説明は、単一ファイルで完結する HTML（インライン CSS、外部リソースなし）として書いてください。言語要件: ページ全体を英語で書くこと — すべての見出し、本文の文、リスト項目、ラベルは英語でなければなりません。他の言語を混在させないでください。ASD-STE100 管理言語の文規則に従ってください: 1 文に 1 つの概念、能動態、短い文（最大約 20 語）、1 つの概念に 1 つの用語、条件を動作の前に置く、3 つ以上の項目はリストにする、比喩や感嘆表現は使わない。コード、コマンド、パス、設定キーは原文のまま保持してください。各質問の背景、すべての選択肢の意味、違い、影響とリスク、理由付きの推奨事項を網羅してください。私の代わりに質問に答えたり、メインセッションを変更したりしないでください。ファイルを .qwen/tmp/ 配下（例: .qwen/tmp/ask-details.html）に保存してください。.qwen/tmp/ 配下のファイルは自動的にセッション成果物として登録されないため、保存後に record_artifact ツールを呼び出してください（title は短い見出し、kind は html、workspacePath は保存したファイル）。そうするとページが turn-output カードとして Preview 操作付きで表示されます。最後にファイルパスと 1 文の要約を返信してください。`,
  'askUser.multiHint': '複数選択',
  'askUser.recommended': '推奨',
  'askUser.progress': (v) => `${v?.current ?? 0}/${v?.total ?? 0} 件の質問`,
  'askUser.selectAnswer': '回答を選択',
  'askUser.typePlaceholder': '何か入力してください...',
  'chat.promptNotConfirmed': 'プロンプトが確認されていません',
  'chat.promptNotAdmitted': 'プロンプトが受け付けられませんでした',
  'chat.failedToSend': 'メッセージを送信できませんでした',
  'chat.followupSuggestions': 'こんな質問もできます',
  'chat.approvalNotAccepted': '承認が受け入れられませんでした',
  'chat.acknowledgeUnknown': 'セッションを確認しました',
  'chat.stopNotConfirmed': '停止要求が確認されませんでした',
  'askUser.shortcuts.previous': '← 前へ',
  'askUser.shortcuts.optionsSingle': '↑↓ 選択 · Enter 送信',
  'askUser.shortcuts.optionsNext': '↑↓ 選択 · Enter 次へ',
  'askUser.shortcuts.optionsFinal': '↑↓ 選択 · Enter 送信',
  'askUser.shortcuts.multiSingle':
    '↑↓ 移動 · Space 選択/解除 · Enter 選択して送信',
  'askUser.shortcuts.multiNext':
    '↑↓ 移動 · Space 選択/解除 · Enter 選択して次へ',
  'askUser.shortcuts.multiFinal':
    '↑↓ 移動 · Space 選択/解除 · Enter 選択して送信',
  'askUser.shortcuts.customTrigger': '↑↓ 選択 · Enter 編集',
  'askUser.shortcuts.customTriggerMulti': '↑↓ 移動 · Enter 編集',
  'askUser.shortcuts.inputEmpty': '回答を入力 · Esc で編集を終了',
  'askUser.shortcuts.inputSingle': 'Enter で送信 · Esc で編集を終了',
  'askUser.shortcuts.inputNext': 'Enter で次へ · Esc で編集を終了',
  'askUser.shortcuts.inputFinal': 'Enter で送信 · Esc で編集を終了',
  'copy.failedFallback': 'クリップボードへのコピーに失敗しました',
  'copy.inlineLatexMissing':
    '直前の AI 出力に一致するインライン LaTeX 式が見つかりませんでした。',
  'copy.latexMissing':
    '直前の AI 出力に一致する LaTeX ブロックが見つかりませんでした。',
  'copy.noOutput': '履歴に出力がありません',
  'copy.noText': '直前の AI 出力にはコピーできるテキストがありません。',
  'copy.codeMissing':
    '直前の AI 出力に一致するコードブロックが見つかりませんでした。',
  'copy.outputCopied': '直前の出力をクリップボードにコピーしました',
  'copy.toClipboard': (v) =>
    `${v?.label ?? '選択'} をクリップボードにコピーしました`,
  'code.copy': 'コピー',
  'code.copied': 'コピーしました！',
  'echartsChart.noData': 'データなし',
  'echartsChart.tableNotice': (v) => {
    const omittedRows = Number(v?.omittedRows ?? 0);
    const omittedColumns = Number(v?.omittedColumns ?? 0);
    if (omittedRows > 0 && omittedColumns > 0) {
      return `Showing ${v?.visibleRows ?? 0} of ${v?.totalRows ?? 0} rows and ${v?.visibleColumns ?? 0} of ${v?.totalColumns ?? 0} columns`;
    }
    if (omittedColumns > 0) {
      return `Showing ${v?.visibleColumns ?? 0} of ${v?.totalColumns ?? 0} columns`;
    }
    return `表示中 ${v?.visibleRows ?? 0} / ${v?.totalRows ?? 0} 行`;
  },
  'echartsChart.rendering': 'チャートをレンダリング中',
  'echartsChart.renderFailed': 'チャートの描画に失敗しました。',
  'echartsChart.viewMode': '表示モード',
  'echartsChart.showChart': 'グラフを表示',
  'echartsChart.showData': 'データを表示',
  'echartsChart.chart': 'グラフ',
  'echartsChart.data': 'データ',
  'echartsChart.nodes': 'ノード',
  'echartsChart.links': 'リンク',
  'echartsChart.name': '名前',
  'echartsChart.category': 'カテゴリ',
  'echartsChart.id': 'ID',
  'echartsChart.source': 'ソース',
  'echartsChart.target': 'ターゲット',
  'echartsChart.value': '値',
  'echartsChart.depth': '深さ',
  'echartsChart.path': 'パス',
  'echartsChart.idPath': 'ID パス',
  'echartsChart.subtreeTotal': 'サブツリー合計（算出値）',
  'markdownTable.blank': '（空白）',
  'markdownTable.column': (v) => `列 ${v?.index ?? ''}`,
  'markdownTable.rows': (v) => {
    const count = Number(v?.count ?? 0);
    return `${count} 行`;
  },
  'markdownTable.rowsFiltered': (v) => `${v?.visible ?? 0}/${v?.total ?? 0} 行`,
  'markdownTable.hint':
    'ヘッダーをクリックして並べ替え、▾ からフィルターを開きます。',
  'markdownTable.filtersActive': (v) => {
    const count = Number(v?.count ?? 0);
    return `${count} 件のフィルター`;
  },
  'markdownTable.selection.selected': '選択済み',
  'markdownTable.selection.nonEmpty': '空でない',
  'markdownTable.selection.numeric': '数値',
  'markdownTable.selection.statistics': '数値選択の統計',
  'markdownTable.selection.sum': '合計',
  'markdownTable.selection.average': '平均',
  'markdownTable.selection.min': '最小',
  'markdownTable.selection.max': '最大',
  'markdownTable.copyTsv': 'テキストをコピー',
  'markdownTable.copyTsvHint': '表計算アプリに貼り付けるためのテキストをコピー',
  'markdownTable.copyVisible': 'コピー',
  'markdownTable.copyMarkdown': 'Markdown をコピー',
  'markdownTable.customColumns': 'カスタム列',
  'markdownTable.customColumns.tableSection': 'テーブルに表示する列',
  'markdownTable.customColumns.detailSection': '展開した行に表示するフィールド',
  'markdownTable.customColumns.toggleAllTable':
    'テーブルのすべての列を表示/非表示',
  'markdownTable.customColumns.toggleAllDetails':
    '展開行のすべてのフィールドを表示/非表示',
  'markdownTable.customColumns.reset': 'リセット',
  'markdownTable.customColumns.noDetails':
    '展開行のフィールドが選択されていません。',
  'markdownTable.freezeFirstColumn': '先頭列を固定',
  'markdownTable.unfreezeFirstColumn': '先頭列の固定を解除',
  'markdownTable.densityLabel': 'テーブルの密度',
  'markdownTable.densityCurrent': (v) => `${v?.density ?? ''}の密度`.trim(),
  'markdownTable.density': (v) => `密度: ${v?.density ?? ''}`,
  'markdownTable.density.standard': '標準',
  'markdownTable.density.compact': 'コンパクト',
  'markdownTable.density.comfortable': 'ゆったり',
  'markdownTable.expandLongText': 'テキストを展開',
  'markdownTable.collapseLongText': 'テキストを折りたたむ',
  'markdownTable.emptyValue': '（空白）',
  'markdownTable.hideColumn': '列を非表示',
  'markdownTable.showHiddenColumns': (v) => {
    const count = Number(v?.count ?? 0);
    return `${count} 件の非表示列を表示`;
  },
  'markdownTable.moveColumn': (v) => `移動 ${v?.column ?? ''}`,
  'markdownTable.resizeColumn': (v) => `サイズ変更 ${v?.column ?? ''}`,
  'markdownTable.rowDetails': '詳細',
  'markdownTable.rowDetailsAria': (v) => `行の詳細を表示 ${v?.index ?? ''}`,
  'markdownTable.closeRowDetailsAria': (v) =>
    `次の行の詳細を非表示 ${v?.index ?? ''}`,
  'markdownTable.detailsHeader': '行の詳細',
  'markdownTable.cellDialogTitle': '現在のフィールド値',
  'markdownTable.readability.cellDialogTitle': (v) =>
    v?.column ? `現在のフィールド値 · ${v.column}` : '現在のフィールド値',
  'markdownTable.copyCell': 'コピー',
  'markdownTable.close': '閉じる',
  'markdownTable.actions': 'アクション',
  'markdownTable.sortByColumn': (v) => `並べ替え基準 ${v?.column ?? ''}`,
  'markdownTable.sortByColumnAsc': (v) =>
    `並べ替え基準 ${v?.column ?? ''}、昇順`,
  'markdownTable.sortByColumnDesc': (v) =>
    `並べ替え基準 ${v?.column ?? ''}、降順`,
  'markdownTable.filterColumn': (v) => `フィルター ${v?.column ?? ''}`,
  'markdownTable.empty': 'このテーブルにはデータがありません。',
  'markdownTable.emptyFiltered': 'フィルターに一致する行はありません。',
  'markdownTable.sort.asc': '昇順で並べ替え',
  'markdownTable.sort.desc': '降順で並べ替え',
  'markdownTable.sort.clear': '並べ替えをクリア',
  'markdownTable.filter.searchPlaceholder': 'フィルター値を検索',
  'markdownTable.filter.searchAria': (v) => `検索 ${v?.column ?? ''}`,
  'markdownTable.filter.selectVisible': '現在の結果を選択',
  'markdownTable.filter.optionLimit': (v) =>
    `先頭 ${v?.count ?? 0} 件。検索して結果を絞り込んでください。`,
  'markdownTable.filter.noOptions': '一致なし',
  'markdownTable.filter.custom': 'カスタムフィルター',
  'markdownTable.filter.numberAria': (v) =>
    `数値フィルター: ${v?.column ?? ''}`,
  'markdownTable.filter.textAria': (v) =>
    `テキストフィルター: ${v?.column ?? ''}`,
  'markdownTable.filter.numberPlaceholder': '値',
  'markdownTable.filter.toPlaceholder': '終了',
  'markdownTable.filter.textPlaceholder': 'フィルター条件を入力してください',
  'markdownTable.filter.reset': 'リセット',
  'markdownTable.filter.cancel': 'キャンセル',
  'markdownTable.filter.confirm': '確認',
  'markdownTable.filter.text.contains': '含む',
  'markdownTable.filter.text.equals': '等しい',
  'markdownTable.filter.text.notEquals': '等しくない',
  'markdownTable.filter.text.startsWith': '次で始まる',
  'markdownTable.filter.text.endsWith': 'で終わる',
  'markdownTable.filter.number.gt': 'より大きい',
  'markdownTable.filter.number.gte': '以上',
  'markdownTable.filter.number.lt': '未満',
  'markdownTable.filter.number.lte': '以下',
  'markdownTable.filter.number.between': '間',
  'mermaid.rendering': 'ダイアグラムをレンダリング中...',
  'mermaid.viewCode': '</>',
  'mermaid.viewDiagram': '⊞',
  'mermaid.zoomIn': '+',
  'mermaid.zoomOut': '−',
  'mermaid.zoomReset': '↺',
  'contextUsage.active': 'アクティブ',
  'contextUsage.autocompactBuffer': '自動圧縮バッファ',
  'contextUsage.bodyLoaded': '本文を読み込みました',
  'contextUsage.builtinTools': '組み込みツール',
  'contextUsage.contextWindow': 'コンテキストウィンドウ',
  'contextUsage.detailHint':
    '項目ごとの内訳を表示するには /context detail を実行してください。',
  'contextUsage.estimatedOverhead': '推定基本オーバーヘッド',
  'contextUsage.estimatedUsage': '会話を含む推定使用量',
  'contextUsage.usageEstimatedWithConversation':
    'プロバイダーの使用実績はまだありません。以下の見積もりには会話が含まれます。',
  'contextUsage.estimatedUntilProviderUsage':
    'プロバイダーから使用量を受信するまで、トークン使用量は推定値です。',
  'contextUsage.free': '空き',
  'contextUsage.instructionFiles': '指示ファイル',
  'contextUsage.autoMemory': '自動メモリ',
  'contextUsage.memoryFiles': 'メモリファイル',
  'contextUsage.messages': 'メッセージ',
  'contextUsage.startupContext': '起動時のコンテキスト',
  'contextUsage.unattributed': '帰属不明',
  'contextUsage.cachedPrefix': 'キャッシュ済みプレフィックス',
  'contextUsage.mcpTools': 'MCP ツール',
  'contextUsage.model': 'モデル',
  'contextUsage.noSession':
    'まだアクティブなセッションがありません。コンテキスト使用量を表示する前に最初のメッセージを送信してください。',
  'contextUsage.usageUnavailable':
    '現在のコンテキスト使用量は取得できません。以下の見積もりは基本オーバーヘッドのみを対象としており、会話メッセージは含まれません。',
  'contextUsage.overLimit':
    'コンテキストが上限を超えています！/compress または /clear で削減してください。',
  'contextUsage.skills': 'スキル',
  'contextUsage.systemPrompt': 'システムプロンプト',
  'contextUsage.title': 'コンテキスト使用量',
  'contextUsage.sampledAt': (v) => `読み取り時刻 ${v?.time}`,
  'contextUsage.samples': (v) => `最終 ${v?.count} 件の読み取り`,
  'contextUsage.beforeCompression': '自動圧縮まで',
  'contextUsage.composition': '推定内訳',
  'contextUsage.ofUsed': '% / 使用トークン',
  'contextUsage.tokens': 'トークン',
  'contextUsage.used': '使用済み',
  'contextUsage.viewDetails': '詳細を表示',
  'daemon.title': 'デーモンの状態',
  'daemon.connection.title': '接続',
  'daemon.connection.target': '現在のターゲット',
  'daemon.connection.state': '接続状態',
  'daemon.connection.address': 'デーモンのアドレス',
  'daemon.connection.token': 'Bearer トークン (任意)',
  'daemon.connection.connect': '接続',
  'daemon.connection.add': '接続を追加',
  'daemon.connection.saved': '接続済みのコンピューター',
  'daemon.connection.forget': (v) => `登録解除 ${v?.address}`,
  'workspaceHost.local': 'ローカル',
  'workspaceHost.remote': 'リモート',
  'workspaceHost.openHost': (v) => `開く ${v?.host ?? ''}`,
  'workspaceHost.statusOffline': 'オフライン',
  'workspaceHost.statusUnauthorized': '未認証',
  'workspaceHost.focused': '接続済み',
  'workspaceHost.focusedHint':
    'このページはこのデーモンに接続されています — チャットはこのデーモンに対して実行されます。',
  'workspaceHost.offlineHint':
    'このホストに接続できませんでした。最後に確認されたプロジェクトを表示しています。',
  'workspaceHost.unauthorizedHint':
    '保存された認証情報が拒否されました。このホストを開いて再度サインインしてください。',
  'daemon.connection.invalid':
    '有効な HTTP または HTTPS オリジンを入力してください。',
  'daemon.connection.notReady':
    'デーモンが接続を受け入れませんでした。保存済みの認証情報は変更されていません。',
  'daemon.connection.authFailed':
    'デーモンがそのトークンを拒否しました。保存されている認証情報は変更されていません。',
  'daemon.connection.unreachable':
    'ブラウザーがデーモンに接続できませんでした。ネットワーク、証明書、またはクロスオリジンの問題が原因の可能性があります。以下のリモート接続設定を確認してください。保存済みのトークンは変更されていません。',
  'daemon.connection.policyBlocked':
    'サーバーまたはプロキシがリクエストを拒否しました (HTTP 403)。アクセスルール、Host ポリシー、許可されているページオリジンを確認してください。',
  'daemon.connection.mixedContent':
    'このHTTPSページはリモートのHTTPデーモンに接続できません。リモートサービスにはHTTPSアドレスを使用してください。',
  'daemon.connection.copyOrigin': 'ページオリジンをコピー',
  'daemon.connection.copyOriginCopied': 'コピーしました',
  'daemon.connection.copyOriginFailed':
    'コピーに失敗しました。手動でコピーしてください。',
  'daemon.connection.setup': 'リモート接続のセットアップ',
  'daemon.connection.pageOrigin': 'このページのオリジン',
  'daemon.connection.setupCommand':
    'サーバー側で [設定] → [接続] を開き、[リモート接続を許可] をオンにしてください。次に、表示されたアドレスとベアラートークンをここに入力します。',
  'daemon.connection.setupHttps':
    'HTTPS アドレスには信頼できる TLS 証明書または HTTPS プロキシが必要です。信頼できないネットワークでは HTTPS を使用してください。',
  'daemon.connection.setupOrigins':
    'HTTPS ページまたはカスタムのページホスト名を使用する場合は、上に表示されているページオリジンをサーバーのリモート接続の詳細設定に追加してください。',
  'daemon.connection.existingService':
    '切り替えはサーバーを再起動せずに反映されます。個別に構成された既存のリスナーやプロキシは、引き続き独立して管理されます。',
  'daemon.connection.reloadUnavailable':
    'ブラウザのストレージが利用できないため、新しいトークンをこの接続に適用できませんでした。',
  'daemon.connection.switchUnavailable':
    'ブラウザのストレージが利用できないため、トークンをそのデーモンに引き継げませんでした。',
  'daemon.connection.status.idle': 'アイドル',
  'daemon.connection.status.connecting': '接続中',
  'daemon.connection.status.adding': '追加中',
  'daemon.connection.status.connected': '接続済み',
  'daemon.connection.status.error': 'エラー',
  'daemon.details.loading': '診断情報を読み込み中...',
  'daemon.details.failed': '診断情報の読み込みに失敗しました。',
  'daemon.refresh': '更新',
  'daemon.loading': 'デーモンのステータスを読み込み中...',
  'daemon.loadFailed': 'デーモンの状態の読み込みに失敗しました',
  'daemon.updatedAt': (v) => `更新: ${v?.time ?? ''}`,
  'daemon.none': 'なし',
  'daemon.level.ok': 'OK',
  'daemon.level.warning': '警告',
  'daemon.level.error': 'エラー',
  'daemon.level.unavailable': '利用不可',
  'daemon.issues.title': '問題',
  'daemon.overview.title': 'デーモン',
  'daemon.overview.version': 'バージョン',
  'daemon.overview.pid': 'PID',
  'daemon.overview.mode': 'モード',
  'daemon.overview.uptime': '稼働時間',
  'daemon.overview.workspace': 'ワークスペース',
  'daemon.runtime.title': 'ランタイム',
  'daemon.runtime.activeSessions': 'アクティブなセッション',
  'daemon.runtime.activePrompts': 'アクティブなプロンプト',
  'daemon.runtime.idle': 'アイドル時間',
  'daemon.runtime.noActivity': 'アクティビティはまだありません',
  'daemon.runtime.pendingPermissions': '保留中の権限',
  'daemon.runtime.permissionPolicy': '権限ポリシー',
  'daemon.runtime.channel': 'ACP チャンネル',
  'daemon.runtime.channelLive': 'ライブ',
  'daemon.runtime.channelDown': '下',
  'daemon.runtime.startingUp': 'ランタイムを起動しています...',
  'daemon.runtime.startFailed': 'ランタイムの起動に失敗しました',
  'daemon.runtime.channelWorker': 'チャンネルワーカー',
  'daemon.runtime.channelWorkerRestarts': 'ワーカーの再起動',
  'daemon.runtime.memory': 'メモリ (RSS / ヒープ)',
  'daemon.transport.title': 'トランスポート',
  'daemon.transport.restSse': 'REST SSE ストリーム',
  'daemon.transport.sseAdmission': 'SSE 受け入れ (使用 / 上限)',
  'daemon.transport.acpDisabled': 'ACP トランスポート無効',
  'daemon.transport.acpConnections': 'ACP 接続数',
  'daemon.transport.acpStreams': 'ACP ストリーム (セッション/SSE/WS)',
  'daemon.transport.pendingRequests': '保留中のクライアントリクエスト',
  'daemon.transport.rateLimitRejected': 'レート制限による拒否',
  'daemon.security.title': 'セキュリティ',
  'daemon.security.token': 'Bearer トークン',
  'daemon.security.requireAuth': '認証を必須にする',
  'daemon.security.loopback': 'ループバックバインド',
  'daemon.security.allowOrigin': '許可するオリジン',
  'daemon.security.shell': 'セッションのシェルコマンド',
  'daemon.security.configured': '設定済み',
  'daemon.security.notConfigured': '未設定',
  'daemon.limits.title': '制限',
  'daemon.limits.unlimited': '無制限',
  'daemon.limits.maxSessions': '最大セッション数',
  'daemon.limits.maxPendingPrompts':
    'セッションあたりの保留中プロンプトの最大数',
  'daemon.limits.maxConnections': 'リスナーの最大接続数',
  'daemon.limits.eventRing': 'イベントリングサイズ',
  'daemon.limits.promptDeadline': 'プロンプトの期限',
  'daemon.limits.sessionIdle': 'セッションのアイドルタイムアウト',
  'daemon.capabilities.title': '機能',
  'daemon.capabilities.titleCount': (v) => `機能 (${v?.count ?? 0})`,
  'daemon.full.sessions.title': 'セッション',
  'daemon.full.sessions.empty': 'アクティブなセッションはありません',
  'daemon.full.session.pendingPrompts': (v) =>
    `${v?.count ?? 0} 件の保留中のプロンプト`,
  'daemon.full.session.pendingPermissions': (v) =>
    `${v?.count ?? 0} 件の保留中の権限`,
  'daemon.full.session.prompting': 'プロンプト送信中',
  'daemon.full.workspace.title': 'ワークスペース診断',
  'daemon.full.workspace.empty': 'ワークスペースの診断結果は報告されていません',
  'daemon.full.auth.title': '認証',
  'daemon.full.auth.providers': 'デバイスフロー対応プロバイダー',
  'daemon.full.auth.pending': '保留中のデバイスフロー',
  'daemon.full.acp.title': 'ACP 接続数',
  'daemon.tab.overview': '概要',
  'daemon.tab.usage': '使用量',
  'daemon.tab.metrics': 'メトリクス',
  'daemon.tab.diagnostics': '診断',
  'daemon.charts.title': 'メトリクス',
  'daemon.charts.empty':
    'メトリクスを収集中… 最初のサンプルが取得されるとグラフが表示されます。',
  'daemon.charts.concurrency': '同時実行数',
  'daemon.charts.activePrompts': 'アクティブなタスク',
  'daemon.charts.activeSessions': 'セッション',
  'daemon.charts.requests': 'リクエスト',
  'daemon.charts.reqTotal': '合計',
  'daemon.charts.reqErrors': 'エラー',
  'daemon.charts.apiLatency': 'API レイテンシ',
  'daemon.charts.promptLatency': 'プロンプトのレイテンシ',
  'daemon.charts.queueWait': 'キュー待機',
  'daemon.charts.promptDuration': '所要時間',
  'daemon.charts.eventLoop': 'イベントループの遅延',
  'daemon.charts.eventLoopLag': 'ラグ p99',
  'daemon.charts.queuedPrompts': '待機中',
  'daemon.charts.reqRejected': '拒否済み',
  'daemon.charts.llmLatency': 'LLM API レイテンシ',
  'daemon.charts.apiHealth': 'モデル API の状態',
  'daemon.charts.apiErrors': 'API エラー',
  'daemon.charts.apiRetries': '再試行回数',
  'daemon.charts.cpu': 'CPU',
  'daemon.charts.pipe': 'IPC パイプ',
  'daemon.charts.pipeIn': '内',
  'daemon.charts.pipeOut': '出力',
  'daemon.charts.connections': '接続',
  'daemon.charts.cpuDaemon': 'デーモン',
  'daemon.charts.cpuChild': '子',
  'daemon.charts.rssDaemon': 'デーモン RSS',
  'daemon.charts.rssChild': '子プロセス RSS',
  'daemon.charts.memory': 'メモリ',
  'daemon.charts.heap': 'ヒープ',
  'daemon.charts.tokens': 'トークン消費',
  'daemon.charts.tokensIn': '入力',
  'daemon.charts.tokensOut': '出力',
  'daemon.charts.peak': 'ピーク',
  'daemon.charts.syncBarLabel': '同期されたタイムライン',
  'daemon.charts.syncLive': 'ライブ',
  'daemon.charts.syncComparing': '比較中',
  'daemon.charts.syncPinned': 'ピン留め済み',
  'daemon.charts.syncHint':
    'いずれかのグラフをホバーまたはタップすると、タイムラインが揃います',
  'daemon.charts.syncClear': 'クリア',
  'daemon.charts.concurrency.help':
    '各サンプル時点のライブ負荷: 現在実行中のプロンプト、キュー内のプロンプト（受け付け済みだが未ディスパッチ）、アクティブなセッション。キューがアクティブを上回って増えている場合はバックプレッシャーです。',
  'daemon.charts.requests.help':
    'ウィンドウごとのクライアント↔デーモン HTTP トラフィック — モデル呼び出しではありません。総リクエスト数、4xx/5xx を返したリクエスト、レートリミッターが拒否したリクエストを示します。',
  'daemon.charts.apiLatency.help':
    'クライアント↔デーモンの HTTP リクエスト所要時間 (p50/p95) — モデルではなく、デーモンの応答速度です。LLM API のレイテンシと比較して、「こちらが遅い」のか「モデルが遅い」のかを切り分けられます。',
  'daemon.charts.llmLatency.help':
    'ラウンドごとのモデル API 往復 (daemon→model→daemon) の p50/p95。モデル側のレイテンシであり、上記の HTTP API レイテンシとは異なります。',
  'daemon.charts.apiHealth.help':
    'プロバイダー側の LLM の失敗です。失敗した試行 1 回 = エラー 1 件、自動バックオフ 1 回 = リトライ 1 件としてカウントします。一時的な 429/5xx は通常リトライで吸収されます (エラー ≈ リトライ)。エラーがリトライを上回って増えている場合は、呼び出しがそのまま失敗していることを意味します。',
  'daemon.charts.promptLatency.help':
    'プロンプト (タスク) ごと: ディスパッチ前にセッション別キューで待機した時間の p95 と、エンドツーエンドの実行時間の p95。キュー待機時間が増加している場合はバックプレッシャーの兆候です。',
  'daemon.charts.eventLoop.help':
    'ウィンドウごとのデーモンのイベントループ遅延 p99 — CPU 飽和 / ブロックを示すシグナルです。遅延が大きい場合はデーモンがリソース不足に陥り、すべての処理が遅くなります。',
  'daemon.charts.cpu.help':
    '各サンプリング時点の CPU 使用率 (全コアに対する %): デーモンと ACP 子プロセス (LLM/ツールの処理が実行される場所)。子プロセスが 0% の場合は、子プロセスが実行されていないことを意味します。',
  'daemon.charts.memory.help':
    '各サンプル時点の常駐メモリ: デーモン RSS、デーモン V8 ヒープ、ACP 子プロセス RSS。時間とともに増え続ける場合は、メモリリークの可能性があります。',
  'daemon.charts.pipe.help':
    '各ウィンドウで ACP 子プロセスとの間に stdio パイプを流れたバイト数。大量のデータが継続的に流れている場合は、デーモンと子プロセス間のフレーミングのやり取りが頻繁であることを示します。',
  'daemon.charts.connections.help':
    '各サンプル時点のライブクライアントのトランスポート接続数: REST/SSE ストリーム、ACP WebSocket ストリーム、ACP 接続。',
  'daemon.charts.tokens.help':
    'ウィンドウごとにモデルのターンに割り当てられた入力（プロンプト）および出力（補完）トークン — 時間経過に伴うモデルの消費量。',
  'daemon.usage.today': '今日',
  'daemon.usage.period7d': '7D',
  'daemon.usage.period30d': '30D',
  'daemon.usage.rangeWeek': '過去 7 日間',
  'daemon.usage.rangeMonth': '過去 30 日間',
  'daemon.usage.rangeGroup': '要約期間',
  'daemon.usage.tokensConsumed': '消費トークン数',
  'daemon.usage.sessions': 'セッション',
  'daemon.usage.requests': 'リクエスト',
  'daemon.usage.tools': 'ツール',
  'daemon.usage.changes': '変更',
  'daemon.usage.breakdownTitle': 'トークン内訳',
  'daemon.usage.inputTokens': '入力トークン',
  'daemon.usage.inputHint': 'リクエスト + キャッシュ読み取り',
  'daemon.usage.outputTokens': '出力トークン',
  'daemon.usage.outputHint': 'レスポンス + 推論',
  'daemon.usage.cacheRead': 'キャッシュ読み取り',
  'daemon.usage.cacheHint': 'キャッシュ読み取りの割合',
  'daemon.usage.heatmapTitle': 'トークンヒートマップ',
  'daemon.usage.heatmapSub': (v) =>
    `最近の ${v?.months ?? 12} か月 · 日次集計トークン`,
  'daemon.usage.low': '低',
  'daemon.usage.high': '高',
  'daemon.usage.dowMon': '月',
  'daemon.usage.dowWed': '水',
  'daemon.usage.dowFri': '金',
  'daemon.usage.empty': 'トークン使用量はまだ記録されていません。',
  'daemon.usage.loading': '使用状況を読み込み中…',
  'daemon.usage.failed': '使用量の読み込みに失敗しました',
  'daemon.usage.cellTokens': (v) =>
    `${v?.date ?? ''} · トークン: ${v?.tokens ?? '0'} · キャッシュ: ${v?.cache == null ? '—' : `${v.cache}%`}`,
  'daemon.usage.rangeWordToday': '今日',
  'daemon.usage.rangeWordWeek': '7 日',
  'daemon.usage.rangeWordMonth': '30 日',
  'daemon.usage.modelShareTitle': 'モデル比率',
  'daemon.usage.modelShareSub': 'トークン比率 · 薄緑はキャッシュ読み取りを示す',
  'daemon.usage.modelMeta': (v) =>
    `${v?.tokens ?? '0'} トークン · キャッシュ ${v?.cache ?? 0}%`,
  'daemon.usage.skillTitle': 'スキル呼び出し',
  'daemon.usage.skillSub': 'スキル名 / 回数',
  'daemon.usage.skillName': 'スキル名',
  'daemon.usage.skillCount': '件数',
  'daemon.usage.dailyTokensTitle': 'トークン',
  'daemon.usage.dailyTokensSub': '1 日あたりのトークン合計',
  'daemon.usage.dailySessionsTitle': 'セッション',
  'daemon.usage.dailySessionsSub': '1 日あたりのアクティブセッション数',
  'delete.cannotCurrent': '実行中の現在のセッションは削除できません。',
  'delete.action': '削除',
  'delete.deleted': 'セッションを削除しました。',
  'delete.deletedCount': (v) =>
    `${v?.count ?? 0} 件のセッションを削除しました。`,
  'delete.deleting': '削除中...',
  'delete.failed': (v) =>
    `セッションの削除に失敗しました。${v?.reason ? ` ${v.reason}` : ''}`,
  'delete.footer': '↑↓ 移動 · Space 選択 · Enter 削除 · Esc キャンセル',
  'delete.noMatch': (v) =>
    `一致するセッションがありません: "${v?.query ?? ''}"`,
  'delete.none': '削除するセッションがありません',
  'delete.allFailed': (v) =>
    `削除に失敗しました: ${v?.count ?? 0} セッション: ${v?.reason ?? '不明なエラー'}`,
  'delete.nonRemoved': '削除されたセッションはありません。',
  'delete.notFound':
    'セッションが見つかりません — すでに削除された可能性があります。',
  'delete.partialFail': (v) =>
    `${v?.removed ?? 0} 件削除、 ${v?.failed ?? 0} 失敗: ${v?.detail ?? '不明なエラー'}`,
  'delete.matches': (v) => `${v?.count ?? 0} 件が一致`,
  'delete.pressSearch': '/ キーで検索、Space で選択、Enter で削除',
  'delete.selected': (v) => `${v?.count ?? 0} 選択中`,
  'delete.title': 'セッションを削除',
  'time.justNow': 'たった今',
  'time.minutesAgo': (v) => `${v?.count ?? 0} 分前`,
  'time.hoursAgo': (v) => `${v?.count ?? 0}時間前`,
  'time.daysAgo': (v) => `${v?.count ?? 0}日前`,
  'dialog.close': '閉じる',
  'breadcrumb.label': 'パンくずリスト',
  'breadcrumb.more': 'その他',
  'dialog.footer.close': 'Esc で閉じる',
  'dialog.footer.confirmCancel': 'Enter で確定 · Esc でキャンセル',
  'release.cannotCurrent': '現在のアクティブなセッションは解放できません。',
  'release.action': 'リリース',
  'release.released': 'セッションを正常に解放しました。',
  'release.failed': (v) =>
    `セッションを解放できませんでした。${v?.reason ? ` ${v.reason}` : ''}`,
  'release.footer': '↑↓ 移動 · Enter 解放 · Esc キャンセル',
  'release.inactive': 'アクティブなライブセッションのみ解放できます。',
  'release.inactiveBadge': '非アクティブ',
  'release.noMatch': (v) =>
    `一致するセッションがありません: "${v?.query ?? ''}"`,
  'release.matches': (v) => `${v?.count ?? 0} 件が一致`,
  'release.none': '解放するライブセッションはありません',
  'release.pressSearch': '/ キーで検索、Enter で選択中のライブセッションを解放',
  'release.releasing': 'リリース中...',
  'release.title': 'セッションを解放',
  'session.limit.reached':
    'ライブセッションの上限に達しました。アイドル状態のセッションを解放するか、実行中の処理が完了するまでお待ちください。',
  'session.limit.release': 'アイドル状態のセッションを解放',
  'dialog.footer.menu': 'Esc でメニューへ',
  'dialog.footer.mcpServers': '↑↓ 移動 · Enter 詳細 · r 更新 · Esc 閉じる',
  'dialog.footer.mcpSelect': '↑↓ 移動 · Enter 選択 · Esc 戻る',
  'dialog.footer.modelFast':
    '↑↓ 移動 · / 検索 · c カスタム · Enter 高速モデルを設定 · Esc キャンセル',
  'dialog.footer.navSelectCancel': '↑↓ 移動 · Enter 選択 · Esc キャンセル',
  'dialog.footer.navSelectClose': '↑↓ 移動 · Enter 選択 · Esc 閉じる',
  'dialog.footer.navSelectMenu': '↑↓ 移動 · Enter 選択 · Esc メニューへ',
  'dialog.footer.navOpenClose': '↑↓ 移動 · Enter 開く · Esc 閉じる',
  'dialog.footer.navOpenMenu': '↑↓ 移動 · Enter 開く · Esc メニューへ',
  'dialog.footer.back': 'Esc で戻る',
  'dialog.footer.backClose': 'Esc で閉じる',
  'dialog.footer.saveClose':
    '↑↓ フィールド切り替え · ⌘/Ctrl+Enter 保存 · Esc 閉じる',
  'dialog.footer.saveMenu':
    '↑↓ フィールド切り替え · ⌘/Ctrl+Enter 保存 · Esc メニューへ',
  'dialog.footer.search': '入力して検索 · Enter で確定 · Esc でクリア',
  'dialog.footer.select': 'Enter で選択',
  'editor.escClearHint': 'もう一度 Esc を押すとクリア',
  'editor.hintCommands': 'コマンド',
  'editor.hintFiles': 'ファイル',
  'editor.hintNext': '次へ',
  'editor.hintPrev': '前へ',
  'editor.hintSearch': '検索',
  'editor.noHistory': '一致する履歴がありません',
  'editor.placeholder': 'メッセージを入力、または @ でファイルパスを指定',
  'history.loadingEarlier': '以前のメッセージを読み込み中…',
  'history.openEarlier': '以前の履歴を開く',
  'history.loadEarlier': '以前を読み込む',
  'history.loadNewer': '新しいものを読み込む',
  'history.returnLatest': '最新に戻る',
  'history.viewUnavailable':
    'セッションの再接続中または会話記録の修復中は、履歴を一時的に利用できません。',
  'history.snapshotView': '履歴スナップショット · 読み取り専用',
  'history.viewError':
    'このセクションを読み込めませんでした。閲覧位置を移動して再試行するか、最新に戻ってください。',
  'history.capacityReached':
    '履歴の表示上限に達しました。それ以前のメッセージは保存されています。',
  'history.paginationError': '以前の履歴を読み込めませんでした。',
  'history.retry': '再試行',
  'editor.shellPlaceholder': 'ターミナルコマンドを入力してください',
  'editor.send': 'メッセージを送信',
  'editor.imagesSkipped': (v) =>
    `${v?.count ?? 0} 件のファイルが利用できず、スキップしました。`,
  'editor.imagesReadFailed': (v) =>
    `${v?.count ?? 0} 件のファイルを読み取れませんでした。`,
  'editor.imagesTooLarge': (v) =>
    `${v?.count ?? 0} 件のファイルが添付サイズの上限を超えています。`,
  'editor.pastedTextShowInEditor': 'インラインで表示',
  'editor.connectionDisconnected':
    '接続が中断されました。再接続後に再度お試しください。',
  'editor.sessionLoading':
    'セッションはまだ読み込み中です。少し待ってから再試行してください。',
  'editor.processing': '処理中です。新しいメッセージはキューに追加されます。',
  'editor.searchHint': '↑/↓ 選択 · tab 挿入 · enter 送信 · esc キャンセル',
  'editor.searchLabel': 'reverse-i-search:',
  'editor.searchPlaceholder': '入力して検索...',
  'editor.historySection.pinned': 'ピン留め済み',
  'editor.historySection.frequent': 'よく使う',
  'editor.historySection.recent': '最近',
  'editor.historyPin': 'ピン留め',
  'editor.historyUnpin': 'ピン留め解除',
  'editor.historySend': '今すぐ送信',
  'editor.historyDelete': '履歴から削除',
  'editor.historyMore': 'その他の操作',
  'editor.historyCancel': 'キャンセル',
  'editor.historyDeletePrompt': 'このエントリを履歴から削除しますか?',
  'editor.historyDeleteConfirm': '削除',
  'editor.longSessionHintShort':
    '会話が長くなっています。新しいチャットをお試しください。',
  'editor.longSessionHint':
    'このチャットは長くなっています。新しいチャットの方が良い結果が得られる場合があります。',
  'editor.continuationTitle': 'このチャットを参照して新しいチャットで続行',
  'editor.continuationPrompt':
    '前のチャットを読んで、中断したところから続けてください。',
  'editor.continuationUnavailable':
    '以前のチャットを読み取れませんでした。再試行するか、参照を削除してください。',
  'editor.continuationAttachments':
    '新しいチャットに移動できるのはテキストとファイル参照のみです。その他の添付ファイルはこのチャットに残してください。',
  'editor.newSessionSuggestionTitle': 'これは新しいトピックのようです',
  'editor.newSessionSuggestionStart': '新しいセッションで送信',
  'editor.btwSuggestionTitle': 'これは補足的な質問のようです',
  'editor.btwSuggestionSend': 'BTW で質問',
  'quickActions.extensions': '拡張機能',
  'quickActions.help': 'ヘルプ',
  'quickActions.auth': '認証',
  'quickActions.settings': '設定',
  'quickActions.copy': '出力をコピー',
  'quickActions.shellMode': 'シェルモード',
  'quickActions.exitShellMode': 'Shell を終了',
  'session.missing': '現在のセッションが存在しません',
  'session.new': '新しいセッション',
  'workspace.loadFailed': 'ワークスペースの読み込みに失敗しました',
  'workspace.notFound': 'ワークスペースが見つかりません',
  'workspace.notFoundDescription':
    'このワークスペースは削除されたか、リンクが無効になっている可能性があります。',
  'workspace.loadFailedDescription':
    'ワークスペースサービスに接続できませんでした。デーモンを確認して再試行してください。',
  'scheduledTasks.title': 'スケジュールタスク',
  'scheduledTasks.subtitle':
    'スケジュールに従ってタスクを自動実行したり、いつでも手動でトリガーできます。',
  'scheduledTasks.loading': '読み込み中…',
  'scheduledTasks.count': (v) => `${v?.count ?? 0} 件のタスク`,
  'scheduledTasks.refresh': '更新',
  'scheduledTasks.new': '新しいスケジュールタスク',
  'scheduledTasks.createViaChat': 'チャットで作成',
  'scheduledTasks.chatStarter':
    '繰り返し実行されるスケジュールタスクの設定を手伝ってください (長期間維持してください)。やりたいこと: ',
  'scheduledTasks.name': '名前',
  'scheduledTasks.workspace': 'ワークスペース',
  'scheduledTasks.workspaceFixedByHost': 'ホストが修正済み',
  'scheduledTasks.session.label': '会話',
  'scheduledTasks.session.dedicated': 'タスク専用の会話',
  'scheduledTasks.session.current': '現在の会話',
  'scheduledTasks.session.dedicatedHint':
    '実行は、このタスク用に作成された別の会話に保存されます。',
  'scheduledTasks.session.currentHint':
    '今後の実行は、現在開いている会話で続行されます。',
  'scheduledTasks.session.currentUnsupported':
    'このデーモンでは現在の会話のスケジュールは利用できません。',
  'scheduledTasks.session.currentUnavailable':
    '現在の会話を選択する前に、既存の会話を開いてください。',
  'scheduledTasks.session.currentManagedUnsupported':
    'Managed 会話では利用できません。スケジュールタスクはローカルデーモンの会話でのみ実行されます。',
  'scheduledTasks.scope.managedNotice': (v) =>
    `スケジュールタスクは Managed ワークスペース ${v?.workspace ?? ''} ではなくローカルデーモンで実行されます。タスクを作成する前にローカルデーモンのワークスペースを選択してください。`,
  'scheduledTasks.scope.managedSessionNotice':
    'スケジュールタスクは現在の Managed 会話ではなくローカルデーモンで実行されます。タスクを作成する前にローカルデーモンのワークスペースを選択してください。',
  'scheduledTasks.workspace.chooseLocal':
    'ローカルデーモンのワークスペースを選択…',
  'scheduledTasks.workspace.notSelected':
    '未選択（ローカルデーモンのワークスペースを選択）',
  'scheduledTasks.workspace.localDaemonHint':
    '現在の Managed ワークスペースではなく、ローカルデーモンで実行されます。',
  'scheduledTasks.error.workspaceRequired':
    'スケジュールタスクを作成する前に、ローカルデーモンのワークスペースを選択してください。',
  'workspaceTools.service.localDaemon': 'ローカルデーモン',
  'workspaceTools.service.managed': 'Managed',
  'workspaceTools.scope.localDaemonOnly': 'ローカルデーモン専用',
  'workspaceTools.scope.service': 'サービス',
  'autofixPrWatches.scope.managedNotice': (v) =>
    `PR 監視は Managed ワークスペース ${v?.workspace ?? ''} ではなく、ローカルデーモン（${v?.targets ?? ''}）で検査・実行されます。`,
  'autofixPrWatches.scope.managedSessionNotice': (v) =>
    `PR 監視は現在の Managed 会話ではなく、ローカルデーモン（${v?.targets ?? ''}）で検査・実行されます。`,
  'autofixPr.dialog.chooseLocalWorkspace':
    'ローカルデーモンのワークスペースを選択…',
  'autofixPr.dialog.workspaceRequired':
    'PR 監視を開始する前に、ローカルデーモンのワークスペースを選択してください。',
  'autofixPr.dialog.localDaemonNotice':
    'PR 監視は現在の Managed ワークスペースではなく、ローカルデーモンで実行されます。対象のローカルワークスペースを選択してください。',
  'scheduledTasks.session.currentBusy':
    '現在のターンまたは保留中の操作が完了するまで待ってください。',
  'scheduledTasks.session.currentIneligible':
    'この会話タイプではスケジュールタスクを所有できません。',
  'scheduledTasks.session.currentWorkspaceMismatch':
    '現在の会話は別のワークスペースに属しています。',
  'scheduledTasks.session.currentAlreadyBound':
    '現在の会話はすでにスケジュールタスクに紐付けられています。',
  'scheduledTasks.taskId': 'タスク ID',
  'scheduledTasks.schedule': 'スケジュール',
  'scheduledTasks.type': '種類',
  'scheduledTasks.status': 'ステータス',
  'scheduledTasks.namePlaceholder': '任意 — 既定ではプロンプトを使用します',
  'scheduledTasks.prompt': 'プロンプト',
  'scheduledTasks.promptPlaceholder': 'このタスクは何をしますか？',
  'workflowRuns.title': 'ワークフロー',
  'workflowRuns.saved': '保存済み',
  'workflowRuns.active': '実行中',
  'workflowRuns.history': '履歴',
  'workflowRuns.create': '新規',
  'workflowRuns.refresh': '更新',
  'workflowRuns.loading': 'ワークフローの実行を読み込み中…',
  'workflowRuns.loadFailed': 'ワークフロー実行の読み込みに失敗しました。',
  'workflowRuns.noSession':
    'このプロジェクトのセッションを開くと、そのワークフローの実行を表示できます。',
  'workflowRuns.emptyActive': '現在実行中のワークフローはありません。',
  'workflowRuns.emptyHistory': '保存済みのワークフロー実行はまだありません。',
  'workflowRuns.emptySaved':
    '再利用可能なワークフローはまだ保存されていません。',
  'workflowRuns.emptySavedHint':
    '「新規」を選択して Qwen Code で作成するか、ターミナルから完了した実行を保存するか、.qwen/workflows に .js ファイルを追加してください。',
  'workflowRuns.project': 'プロジェクト',
  'workflowRuns.user': 'ユーザー',
  'workflowRuns.projectDescription': 'このプロジェクトで利用可能',
  'workflowRuns.userDescription': 'すべてのプロジェクトで利用可能',
  'workflowRuns.extension': '拡張機能',
  'workflowRuns.extensionDescription': 'インストール済みの拡張機能によって提供',
  'workflowRuns.detail.toggle': (v) => `詳細を表示 ${v?.['name'] ?? ''}`,
  'workflowRuns.detail.loading': 'ワークフロー定義を読み込み中…',
  'workflowRuns.detail.unavailable':
    'このワークフロー定義は利用できなくなりました。',
  'workflowRuns.detail.loadFailed': 'ワークフロー定義を読み取れませんでした。',
  'workflowRuns.detail.retry': '再試行',
  'workflowRuns.detail.noDescription':
    'このワークフローには説明が定義されていません。',
  'workflowRuns.detail.whenToUse': '使用するタイミング',
  'workflowRuns.detail.metaError': (v) =>
    `メタブロックを解析できませんでした: ${v?.error ?? ''}`,
  'workflowRuns.detail.phases': (v) => `フェーズ (${v?.count ?? 0})`,
  'workflowRuns.detail.recentRuns': '最近の実行',
  'workflowRuns.detail.noRuns': 'このセッションにはまだ実行がありません。',
  'workflowRuns.detail.viewRuns': (v) =>
    `履歴で ${v?.count ?? 0} 件の実行を表示`,
  'workflowRuns.detail.showSource': 'ソースを表示',
  'workflowRuns.detail.hideSource': 'ソースを非表示',
  'workflowRuns.run': '実行',
  'workflowRuns.starting': '開始しています…',
  'workflowRuns.runNamed': (v) => `実行 ${v?.['name'] ?? ''}`,
  'workflowRuns.startFailed':
    '開始を確認できません。保存済み一覧を更新し、ワークスペースの信頼設定と実行記録を確認してください。',
  'workflowRuns.startInvalid':
    '検証に失敗しました。ワークフローの定義と入力を確認してください。',
  'workflowRuns.startBusy':
    'セッションまたはサービスがビジーです。処理が終わってから更新してください。',
  'workflowRuns.startAccess':
    'アクセスが拒否されました。ログイン状態とワークスペースの権限を確認してください。',
  'workflowRuns.startSession':
    'セッションを利用できません。再接続するか、このプロジェクトでセッションを開いてください。',
  'workflowRuns.startTimeout':
    '開始要求がタイムアウトしました。すでに開始された可能性があります。再度開始する前に更新し、「実行中」と「履歴」を確認してください。',
  'workflowRuns.startUnknown':
    '開始を確認できません。接続を確認し、再度開始する前に更新して「実行中」と「履歴」を確認してください。',
  'workflowRuns.startUnsupported':
    'このセッションはワークフローの引数に対応していません。再接続してから再試行してください。',
  'scheduledTasks.reference.extension': '拡張機能',
  'scheduledTasks.reference.skill': 'スキル',
  'scheduledTasks.reference.mcp': 'MCP',
  'scheduledTasks.referencePicker': '参照ピッカー',
  'scheduledTasks.reference.remove': '削除',
  'scheduledTasks.reference.loading': '読み込み中…',
  'scheduledTasks.reference.empty': '利用可能な項目はありません。',
  'scheduledTasks.frequency': '頻度',
  'scheduledTasks.freq.daily': '毎日',
  'scheduledTasks.freq.weekdays': '平日',
  'scheduledTasks.freq.weekly': '毎週',
  'scheduledTasks.freq.hourly': '毎時',
  'scheduledTasks.freq.minutes': 'N 分ごと',
  'scheduledTasks.freq.custom': 'カスタム (cron)',
  'scheduledTasks.time': '時間',
  'scheduledTasks.weekday': '平日',
  'scheduledTasks.interval': '分',
  'scheduledTasks.cron': 'Cron 式',
  'scheduledTasks.weekdayNames': '日,月,火,水,木,金,土',
  'scheduledTasks.human.daily': (v) => `毎日 ${v?.time ?? ''}`,
  'scheduledTasks.human.weekdays': (v) => `平日 ${v?.time ?? ''}`,
  'scheduledTasks.human.weekly': (v) =>
    `毎 ${v?.day ?? ''} 時刻: ${v?.time ?? ''}`,
  'scheduledTasks.human.hourly': (v) => `毎時 :${v?.min ?? '00'}`,
  'scheduledTasks.human.everyMinutes': (v) => `毎 ${v?.n ?? ''} 分`,
  'scheduledTasks.never': '未実行',
  'scheduledTasks.repeats': '繰り返し回数',
  'scheduledTasks.runsOnce': '1回実行',
  'scheduledTasks.list.search': '名前、プロンプト、ワークスペース、#PR',
  'scheduledTasks.list.filters': '絞り込み',
  'scheduledTasks.list.clear': '絞り込みを解除',
  'scheduledTasks.list.empty': '一致するタスクがありません',
  'scheduledTasks.list.all': 'すべて',
  'scheduledTasks.list.enabled': '有効',
  'scheduledTasks.list.paused': '一時停止',
  'scheduledTasks.list.attention': '要確認',
  'scheduledTasks.list.mode': 'セッションモード',
  'scheduledTasks.list.feature': '機能',
  'scheduledTasks.list.gate': 'ゲート',
  'scheduledTasks.list.webhook': 'Webhook',
  'scheduledTasks.list.watch': 'PR 監視',
  'scheduledTasks.list.created': '新しい順',
  'scheduledTasks.list.next': '次回実行',
  'scheduledTasks.list.recent': '最近のトリガー',
  'scheduledTasks.list.first': '要確認を優先',
  'scheduledTasks.lastFired': (v) => `前回の実行: ${v?.when ?? ''}`,
  'scheduledTasks.lastChecked': (v) => `最終チェック: ${v?.when ?? ''}`,
  'scheduledTasks.runNow': '今すぐ実行',
  'scheduledTasks.more': 'その他のタスク操作',
  'scheduledTasks.triggered': 'トリガー済み',
  'scheduledTasks.noTrigger': 'トリガー記録なし',
  'scheduledTasks.dispatchFailed': '送信失敗 · セッションなし',
  'scheduledTasks.fallback': 'タスクのセッションにフォールバック',
  'scheduledTasks.quiet': 'ゲート静音 · プロンプト未送信',
  'scheduledTasks.delivered': 'ゲートから送信済み',
  'scheduledTasks.runDiag.withheld':
    'スキップしました。前提条件を確認してください。',
  'scheduledTasks.runDiag.gateFailed':
    'ゲート失敗。コマンドと依存関係を確認してください。',
  'scheduledTasks.runDiag.gateBlocked':
    'ゲートがブロックされました。ワークスペースの信頼設定とコマンドの権限を確認してください。',
  'scheduledTasks.summary': '設定の概要',
  'scheduledTasks.advanced': '詳細設定',
  'scheduledTasks.sessionModel': 'セッションのモデルを使用',
  'scheduledTasks.oneShotSchedule': (v) =>
    `次に条件に一致したときに1回だけ実行（${v?.schedule}）`,
  'scheduledTasks.previousCheck': (v) => `前回のチェック · ${v?.result}`,
  'scheduledTasks.confirmOneShot': (v) =>
    `「${v?.name}」を今すぐ実行しますか？一度限りの実行なので、予定時刻には実行されません。`,
  'scheduledTasks.nextRunLocal': (v) =>
    `次回の実行: ${v?.when}（ブラウザーの現地時間）`,
  'scheduledTasks.dailyTriggers': (v) =>
    `1 日（24 時間）あたりの理論上のトリガー回数は ${v?.count} 回です。`,
  'scheduledTasks.gateTip':
    'ゲートコマンドで変化がないときの実行をスキップできます。',
  'scheduledTasks.enable': '有効化',
  'scheduledTasks.disable': '無効化',
  'scheduledTasks.delete': '削除',
  'scheduledTasks.deleteConfirmTitle': 'スケジュール済みタスクを削除',
  'scheduledTasks.deleteConfirm': (v) =>
    `スケジュール済みタスクを削除 "${v?.['name'] ?? ''}"?`,
  'scheduledTasks.deletedSnapshot':
    'このスケジュール済みタスクは削除されました。作成時のスナップショットを表示しています。',
  'scheduledTasks.sessionScopedSnapshot':
    'これはセッション限定のスケジュールタスクです。作成時のスナップショットを表示しています。',
  'scheduledTasks.empty':
    'スケジュールされたタスクはまだありません。作成して始めましょう。',
  'scheduledTasks.create': '作成',
  'scheduledTasks.creating': '作成中…',
  'scheduledTasks.cancel': 'キャンセル',
  'scheduledTasks.error.invalidSchedule': 'スケジュールが不正です',
  'scheduledTasks.error.workspaceUnavailable':
    '選択したワークスペースは利用できないか、信頼されていません',
  'scheduledTasks.error.emptyPrompt': 'プロンプトは必須です',
  'scheduledTasks.error.gateUnavailable':
    'このデーモンはゲートの変更を受け付けません。ゲートの変更を取り消すか、ゲートコマンドに対応したデーモンに再接続してください',
  'scheduledTasks.error.promptTooLong': (v) =>
    `プロンプトが超過しています ${v?.max ?? 100_000}文字制限`,
  'scheduledTasks.error.goalActive':
    'Goal がアクティブな間はスケジュールされたタスクを開始できません。',
  'scheduledTasks.error.toggleFailed': 'タスクを更新できませんでした',
  'scheduledTasks.error.deleteFailed': 'タスクの削除に失敗しました',
  'scheduledTasks.edit': '編集',
  'scheduledTasks.editTitle': 'スケジュール済みタスクを編集',
  'scheduledTasks.save': '保存',
  'scheduledTasks.saving': '保存中…',
  'scheduledTasks.runHistory': (v) => `実行履歴 (${v?.count ?? 0})`,
  'scheduledTasks.viewHistory': (v) => `会話を表示 (${v?.count ?? 0})`,
  'scheduledTasks.viewHistoryEmpty': '会話を表示',
  'scheduledTasks.viewHistoryHint': 'タスクのセッションを開いて実行履歴を確認',
  'scheduledTasks.runKind.catchUp': '遅延',
  'scheduledTasks.runKind.manual': '手動',
  'scheduledTasks.runKind.withheld': 'スキップ済み',
  'scheduledTasks.runKind.sessionDispatchFailed':
    '新規セッションを作成できず未送信です。モデルとグループを確認して再試行してください。',
  'scheduledTasks.runKind.sessionDispatchFallback':
    '新規セッションを作成できずタスクセッションに切り替えました。再試行前に会話を確認してください。',
  'scheduledTasks.openRunSession': 'この実行セッションを開く',
  'scheduledTasks.runContext.title': 'スケジュールタスクの実行',
  'scheduledTasks.runContext.taskId': 'タスク ID',
  'scheduledTasks.runContext.schedule': 'スケジュール',
  'scheduledTasks.runContext.triggeredAt': 'トリガー済み',
  'scheduledTasks.runContext.trigger.scheduled': 'スケジュール済み',
  'scheduledTasks.runContext.trigger.manual': '手動で実行',
  'scheduledTasks.error.runFailed': '実行を記録できませんでした',
  'scheduledTasks.error.oneShotConsumedButFailed':
    'タスクは削除されましたが、プロンプトを配信できませんでした — 実行されていません。再試行するには作成し直してください。',
  'scheduledTasks.dueNow': '期限到来',
  'scheduledTasks.dur.d': 'd',
  'scheduledTasks.dur.h': 'h',
  'scheduledTasks.dur.m': 'm',
  'scheduledTasks.dur.s': 's',
  'scheduledTasks.runIn': '実行先',
  'scheduledTasks.sessionMode.perRun': '実行ごとに新しいセッション',
  'scheduledTasks.sessionMode.persistent': '永続タスクセッション',
  'scheduledTasks.sessionMode.perRun.hint':
    '各実行にはクリーンなコンテキストと専用の会話が割り当てられます。',
  'scheduledTasks.sessionMode.persistent.hint':
    'すべての実行は同じタスク会話で続行されます。',
  'scheduledTasks.model': 'モデル',
  'scheduledTasks.model.workspaceDefault': 'ワークスペースのデフォルト',
  'scheduledTasks.model.hint':
    '選択したモデルは、新しい実行セッションが作成されるたびに適用されます。',
  'scheduledTasks.group': 'セッショングループ',
  'scheduledTasks.group.none': 'グループなし',
  'scheduledTasks.group.create': '新しいグループを作成…',
  'scheduledTasks.group.name': '新しいグループ名',
  'scheduledTasks.group.color': 'グループの色',
  'scheduledTasks.group.hint':
    '各実行の会話はすべてこのグループに配置されます。',
  'scheduledTasks.group.nameRequired':
    '新しいグループの名前を入力してください。',
  'scheduledTasks.routing.loading': 'モデルとグループを読み込み中…',
  'scheduledTasks.delivery.channel': '配信チャネル',
  'scheduledTasks.delivery.addChannel': '配信チャネルを追加',
  'scheduledTasks.delivery.chooseChannel': 'チャンネルを選択',
  'scheduledTasks.delivery.removeChannel': (v) => `削除 ${v?.channel ?? ''}`,
  'scheduledTasks.delivery.multiHint':
    'スケジュール実行が成功した場合の最終応答を、選択した各送信先に送信します。',
  'scheduledTasks.delivery.limit': (v) =>
    `選択できるのは最大 ${v?.count ?? 0} チャンネル。`,
  'scheduledTasks.delivery.configuredGroupHint':
    'メッセージはこの Channel に設定されたグループに送られます。',
  'scheduledTasks.delivery.configuredEndpointHint':
    'メッセージはこの Channel に設定されたエンドポイントに送られます。',
  'scheduledTasks.delivery.endpoint': 'エンドポイント',
  'scheduledTasks.delivery.configuredHint':
    'メッセージはこの Channel に設定された送信先に送られます。',
  'scheduledTasks.delivery.useConfiguredDestination': '設定された送信先を使用',
  'scheduledTasks.delivery.differentConfiguredDestination':
    '保存された送信先が、Channel に設定された送信先と異なります。',
  'scheduledTasks.delivery.off': '配信オフ',
  'scheduledTasks.delivery.hint':
    'スケジュール実行が成功した場合の最終応答をこの送信先に送信します。配信はチャネルに依存し、受信は保証されません。',
  'scheduledTasks.delivery.unavailable':
    'このデーモンはチャンネルの配信設定の変更に対応していません。',
  'scheduledTasks.delivery.discardChanges': '配信の変更を破棄',
  'scheduledTasks.delivery.perRun':
    '実行ごとに新しいセッションを作成する設定は、チャンネル配信をサポートしていません。永続セッションを選択するか、保存前に配信をオフにしてください。',
  'scheduledTasks.delivery.required':
    'チャンネルを選択し、宛先 ID を入力してください。',
  'scheduledTasks.delivery.whitespace':
    'このIDの先頭または末尾に空白があり、送信先の一部として送信されます。',
  'scheduledTasks.delivery.trimWhitespace': '前後の空白を削除',
  'scheduledTasks.delivery.loading': 'チャンネルを読み込み中…',
  'scheduledTasks.delivery.loadingContacts': '推奨の移動先を読み込み中…',
  'scheduledTasks.delivery.channelsFailed':
    'Channels を読み込めませんでした。フォームを閉じて再度開くと再試行できます。既存の配信は保持されます。',
  'scheduledTasks.delivery.noChannels':
    'このワークスペースにはチャンネルが設定されていません。まずチャンネルで設定してください。',
  'scheduledTasks.delivery.targetUnavailable':
    'このチャンネルはこのワークスペースでは利用できません。保存された送信先は保持されます。別のチャンネルを選択するか、配信をオフにできます。',
  'scheduledTasks.delivery.notObserved':
    'この送信先は最近の候補には含まれていません。ID は保持されており、配信に連絡先の検索は必要ありません。',
  'scheduledTasks.delivery.suggestion': '推奨の宛先',
  'scheduledTasks.delivery.manual': '下に宛先 ID を入力してください',
  'scheduledTasks.delivery.contactsFailed':
    '候補を読み込めませんでした。送信先 ID は直接入力できます。既存の配信は保持されます。',
  'scheduledTasks.delivery.suggestionsHint':
    '提案は最近確認された連絡先に基づきます。Channel が対応している既知のユーザー ID またはチャット ID を入力することもできます。',
  'scheduledTasks.delivery.type': '宛先の種類',
  'scheduledTasks.delivery.id': '宛先 ID',
  'scheduledTasks.delivery.user': 'ユーザー',
  'scheduledTasks.delivery.chat': 'チャット',
  'scheduledTasks.delivery.cardPrefix': '配信:',
  'scheduledTasks.gate': 'ゲートコマンド (任意)',
  'scheduledTasks.gatePlaceholder':
    '例: ./check-pr.sh 15057 — 変更点のみを出力するコマンド',
  'scheduledTasks.gate.hint':
    'スケジュールされた各実行の前に、モデルの外部でプロジェクトディレクトリから実行されます。出力を伴う終了コード 0 の場合は、その出力をデータとして添付してセッションを起動します。stdout に何も出力せずに終了コード 0 の場合は、ターンなしでその実行をスキップします。0 以外の終了コードは stderr のみを報告し、それもゲートが失敗し始めたときだけです。セッションが同じコマンドを確認なしで実行できる場合 — 保存済みの Monitor(…) または Bash(…) ルール、読み取り専用コマンド、auto または yolo セッション — にのみ無人で実行されます。それ以外の場合はすべての実行がブロックされます。',
  'scheduledTasks.gate.cardPrefix': 'ゲート:',
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'watchManagement.all': 'すべて',
        'watchManagement.attention': '対応が必要',
        'watchManagement.fixing': '修正中',
        'watchManagement.normal': '監視中',
        'watchManagement.ended': '完了',
        'watchManagement.search':
          '#番号、リポジトリまたはセッションタイトルを検索',
        'watchManagement.noResults': '一致するウォッチがありません',
        'watchManagement.here': 'このセッション',
        'watchManagement.other': '別のセッション',
        'watchManagement.interval': (v) => `毎 ${v?.minutes} 分`,
        'watchManagement.inPlace': 'そのまま',
        'watchManagement.worktree': '別のワークツリー',
        'watchManagement.reply': '返信',
        'watchManagement.resolve': 'スレッドを解決',
        'watchManagement.on': 'オン',
        'watchManagement.off': 'オフ',
        'watchManagement.passing': 'CI 成功',
        'watchManagement.none': 'チェックなし',
      }),
  'autofixPrWatches.title': 'PR 監視',
  'autofixPrWatches.description':
    '紐付け済みセッション、Verify と Autofix の監視、最近の GitHub Channel イベント。監視は実行を意味しません。',
  'prLinks.bound': 'バインド済み',
  'prLinks.verify': '検証ウォッチ',
  'prLinks.unknown': '不明',
  'prLinks.partial': '一部の PR リンクまたは Channel 履歴を利用できません。',
  'prLinks.threads': '未解決のスレッド',
  'prLinks.conflicts': 'マージ状況',
  'prLinks.history': '最近のチャンネル',
  'prLinks.mergeable.mergeable': 'マージ可能',
  'prLinks.mergeable.conflicting': '競合中',
  'prLinks.lifecycle.link': 'タスクをリンク（クローズまたはマージ時に無効化）',
  'prLinks.lifecycle.pause': 'タスクを一時停止',
  'prLinks.lifecycle.resume': 'タスクを再開',
  'prLinks.lifecycle.stop': '無効化してリンク解除',
  'prLinks.lifecycle.stale':
    'タスクが変更されました — 更新して再試行してください。',
  'prLinks.lifecycle.unlinked': '未リンク',
  'prLinks.role.fix': '自動修正',
  'prLinks.role.review': 'レビュー',
  'prLinks.role.verify': '検証',
  'prLinks.state.active': 'アクティブ',
  'prLinks.state.paused': '一時停止中',
  'prLinks.state.closed': 'クローズ済み',
  'prLinks.state.merged': 'マージ済み',
  'prLinks.state.disabled': '無効',
  'autofixPrWatches.rowKind': '自動修正',
  'autofixPrWatches.empty':
    '/autofix-pr のウォッチはまだありません。セッションで /autofix-pr <PR> を実行すると開始できます。',
  'autofixPrWatches.loadFailed': 'PR のウォッチを読み込めませんでした',
  'autofixPrWatches.unreadable': (v) =>
    `ウォッチを読み取れませんでした: PR #${v?.pr ?? ''}: ${v?.error ?? ''}`,
  'autofixPrWatches.phase.merged': 'PR がマージされました — 監視を停止できます',
  'autofixPrWatches.phase.closed':
    'PR がクローズされました — 監視を停止できます',
  'autofixPrWatches.phase.ended': (v) => `停止: ${v?.reason ?? ''}`,
  'autofixPrWatches.phase.unscheduled': 'スケジュールされたチェックなし',
  'autofixPrWatches.phase.fixing': (v) =>
    `バックグラウンドで修正中 (${v?.minutes ?? 0} 分)`,
  'autofixPrWatches.phase.fixingStarting': 'バックグラウンドで修正中',
  'autofixPrWatches.phase.abandonedFix':
    'バックグラウンドの修正が未処理のまま残っています — 次のラウンドでやり直されます',
  'autofixPrWatches.phase.watching': '監視中',
  'autofixPrWatches.phase.idle': '最近チェックされていません',
  'autofixPrWatches.health.initializing': '初回ラウンド',
  'autofixPrWatches.health.watching': '監視中',
  'autofixPrWatches.health.fixing': '修正中',
  'autofixPrWatches.health.stalled': '中断',
  'autofixPrWatches.health.degraded': '機能低下',
  'autofixPrWatches.health.needs_human': 'あなたの判断が必要',
  'autofixPrWatches.health.paused': '一時停止中',
  'autofixPrWatches.health.completed': '完了済み',
  'autofixPrWatches.manualRecovery':
    'ここでは再開できません。再開する前に、元のセッションでこの PR とそのスケジュールを確認してください。',
  'autofixPrWatches.pushes': (v) => `プッシュ ${v?.count ?? 0}/${v?.max ?? 0}`,
  'autofixPrWatches.lastCheck': (v) => `最終チェック ${v?.when ?? ''}`,
  'autofixPrWatches.neverChecked': 'まだチェックされていません',
  'autofixPrWatches.lastRound': (v) => `前回のラウンド ${v?.when ?? ''}`,
  'autofixPrWatches.needsHuman': (v) => `あなたの判断が必要 (${v?.count ?? 0})`,
  'autofixPrWatches.staleTask':
    'このタスクはウォッチを駆動しなくなりました。次回の実行時に停止します。',
  'autofixPrWatches.openSession': 'セッションを開く',
  'autofixPrWatches.stop': '監視を停止',
  'autofixPrWatches.stopHint': (v) =>
    `/autofix-pr stop を実行 ${v?.pr ?? ''} ウォッチを所有するセッションで`,
  'autofixPrWatches.outsideDaemon':
    'この Web Shell 外のセッション (ターミナルなど) が所有しています。そこで停止してください。',
  'autofixPrWatches.stopFailed': 'ウォッチを停止できませんでした',
  'autofixPrWatches.noOwner': (v) =>
    `この Web Shell のセッションでは実行されていません。そのワークスペースのセッションで /autofix-pr stop ${v?.pr ?? ''} でクリーンアップするか、/autofix-pr resume ${v?.pr ?? ''} 再度開始します。`,
  'autofixPrWatches.addWatch': 'PR を監視',
  'autofixPrWatches.resume': '監視を再開',
  'autofixPrWatches.resumeHint': (v) =>
    `/autofix-pr resume を実行 ${v?.pr ?? ''} でこのウォッチを再開`,
  'autofixPrWatches.restart': '監視を再起動',
  'autofixPrWatches.restartHint': (v) =>
    `/autofix-pr を実行 ${v?.pr ?? ''} 新しいセッションでウォッチを再開します`,
  'autofixPrWatches.cleanUp': 'クリーンアップ',
  'autofixPrWatches.cleanUpHint': (v) =>
    `/autofix-pr stop を実行 ${v?.pr ?? ''} 所有元のセッションでこのウォッチをクリーンアップします`,
  'autofixPrWatches.cleanUpNewSessionHint': (v) =>
    `/autofix-pr stop を実行 ${v?.pr ?? ''} 新しいセッションでこのウォッチをクリーンアップします`,
  'autofixPrWatches.stopNewSessionHint': (v) =>
    `/autofix-pr stop を実行 ${v?.pr ?? ''} 新しいセッションでこのウォッチを停止します`,
  'autofixPrWatches.resumeFailed': 'ウォッチを再開できませんでした',
  'autofixPrWatches.startFailed': '/autofix-pr を開始できませんでした',
  'autofixPrWatches.fleetPaused': 'すべての PR 監視が一時停止されています。',
  'autofixPr.action.resume': '再開',
  'autofixPr.action.resumeHint': (v) =>
    `/autofix-pr 監視を再開: PR #${v?.number ?? ''}`,
  'autofixPr.action.watching': '監視中',
  'autofixPr.action.fixing': '修正中',
  'autofixPr.action.retrying': '再試行中',
  'autofixPr.action.needsHuman': (v) => `あなたの対応が必要 (${v?.count ?? 0})`,
  'autofixPr.action.openWatchHint': (v) =>
    `/autofix-pr ウォッチを開く PR #${v?.number ?? ''}`,
  'autofixPr.sessionTitle': (v) => `PR #${v?.number ?? ''} を監視`,
  'autofixPr.dialog.title': 'プルリクエストを監視',
  'autofixPr.dialog.workspace': 'ワークスペース',
  'autofixPr.dialog.prLabel': 'プルリクエスト',
  'autofixPr.dialog.prPlaceholder': 'PR URL または #番号',
  'autofixPr.dialog.prInvalid':
    'GitHub プルリクエストの URL または正の PR 番号を入力してください。',
  'autofixPr.dialog.openPrs': 'プルリクエストを開く',
  'autofixPr.dialog.loadingPrs': 'オープン中のプルリクエストを読み込み中…',
  'autofixPr.dialog.watchedBadge': '監視中',
  'autofixPr.dialog.mode': 'モード',
  'autofixPr.dialog.modeWatch': '継続監視',
  'autofixPr.dialog.modeOnce': 'ワンショット (--once)',
  'autofixPr.dialog.every': 'チェック間隔（分）',
  'autofixPr.dialog.everyInvalid':
    '1、2、5、10、15、30、60 分のいずれかを選択してください。',
  'autofixPr.dialog.reply': 'PR に返信を投稿する',
  'autofixPr.dialog.instructions': '追加の指示 (任意)',
  'autofixPr.dialog.instructionsPlaceholder': '例: 公開 API は変更しない',
  'autofixPr.dialog.cancel': 'キャンセル',
  'autofixPr.dialog.submit': '監視を開始',
  'autofixPr.dialog.openWatch': 'ウォッチを開く',
  'autofixPr.dialog.alreadyWatched': 'このプルリクエストはすでに監視中です。',
  'autofixPr.error.workspaceUnavailable':
    '選択したワークスペースは利用できないか、信頼されていません。',
  'autofixPr.menu.resume': (v) => `監視を再開: PR #${v?.number ?? ''}`,
  'autofixPr.menu.openWatch': (v) =>
    `PR #${v?.number ?? ''} ウォッチ (${v?.status ?? ''})`,
  'sidebar.prWatchesActive': (v) => `PR 監視 · ${v?.count ?? 0} アクティブ`,
  'sidebar.prWatchesNeedsHuman': (v) =>
    `PR 監視 · ${v?.count ?? 0} あなたの応答待ち`,
  'scheduledTasks.gate.notRunYet': 'ゲートは未実行',
  'scheduledTasks.gate.neverDelivered': 'なし',
  'scheduledTasks.gate.lastFailed': '前回の実行は失敗',
  'scheduledTasks.gate.lastBlocked': 'ブロック済み',
  'scheduledTasks.gate.status': (v) =>
    `静音 ×${v?.quiet ?? 0} · 最終配信 ${v?.delivered ?? 'なし'} · ${v?.failures ?? 0} 件の失敗`,
  'scheduledTasks.runKind.gateFailed': 'ゲートが失敗',
  'scheduledTasks.runKind.gateBlocked': 'ゲートがブロック',
  'turnOutputs.filesEdited': (v) => `編集済み ${v?.count ?? 0} ファイル`,
  'turnOutputs.imagePreview': '画像プレビュー',
  'turnOutputs.viewChanges': '変更を表示',
  'turnOutputs.review': '変更',
  'turnOutputs.reviewLatest': '最近のファイル変更を表示',
  'changeOverview.title': '変更の概要',
  'changeOverview.uncommitted': '未コミット',
  'changeOverview.loading': '変更を読み込み中…',
  'changeOverview.notGit':
    'このワークスペースは git リポジトリではありません。',
  'changeOverview.loadFailed':
    '変更の概要を読み込めませんでした。更新して再試行してください。',
  'changeOverview.empty': 'このスコープに変更はありません。',
  'changeOverview.files': (v) => `${v?.count ?? 0} ファイル`,
  'changeOverview.prUnavailable':
    'ファイル一覧を利用できません: 読み込めませんでした。更新して再試行してください。',
  'changeOverview.prUnavailableCli':
    'ファイル一覧を利用できません: デーモンのホストに GitHub CLI (gh) がインストールされていません。',
  'changeOverview.prUnavailableRoute':
    'ファイル一覧を利用できません: このデーモンは PR ファイル一覧ルートが追加される前のバージョンです。',
  'changeOverview.refresh': '更新',
  'changeOverview.openPr': 'PR を開く',
  'changeOverview.description': 'デリバリー単位ごとの変更ファイルと規模。',
  'changeOverview.hiddenFiles': (v) =>
    `…ほか ${`${v?.count ?? 0} 件の追加ファイル`}`,
  'changeOverview.hiddenCommits': '…ほかのコミット',
  'codeReview.authoritativeVerdict': '最終判定',
  'codeReview.targetEffort': (v) =>
    `対象: ${v?.target ?? ''} · 推論強度: ${v?.effort ?? ''}`,
  'codeReview.openReport': 'Markdown レポートを開く',
  'codeReview.loadingReport': 'Markdown レポートを読み込み中...',
  'codeReview.back': 'レビューに戻る',
  'codeReview.reviewCounts': '件数を確認',
  'codeReview.total': '合計',
  'codeReview.confidence': (v) => `${v?.value ?? ''} 信頼度`,
  'codeReview.held': '保持中',
  'codeReview.heldByMeasurement': '測定により Critical を回避',
  'codeReview.caps': '機能',
  'codeReview.none': 'なし',
  'codeReview.severity': '重大度',
  'codeReview.confidenceLabel': '信頼度',
  'codeReview.all': 'すべて',
  'codeReview.noMatches': 'これらのフィルターに一致する検出結果はありません。',
  'codeReview.source': (v) => `ソース: ${v?.value ?? ''}`,
  'codeReview.failureScenario': '失敗シナリオ',
  'codeReview.witness': '証人',
  'codeReview.suggestedFix': '修正案',
  'codeReview.fixWitness': '証跡を修正',
  'codeReview.outcome': '結果',
  'codeReview.locations': '場所',
  'codeReview.evidence': '根拠',
  'codeReview.notLinked': '未リンク',
  'codeReview.loadErrorTitle': 'コードレビューを表示できません',
  'codeReview.loading': 'コードレビューを読み込み中...',
  'codeReview.artifactTruncated':
    'コードレビューの成果物が切り捨てられているため、検証できません。',
  'codeReview.reportTruncated': 'Markdown レポートが省略されています。',
  'codeReview.unavailable': (v) =>
    `このコードレビューは正式なものではなくなっています。成果物のステータス: ${v?.status ?? '不明'}。表示するにはレビューを再生成してください。`,
  'codeReview.workspaceRequired':
    'コードレビューの成果物は、読み取り可能なワークスペース内のファイルである必要があります。',
  'sideTask.title': 'サイドタスク',
  'sideTask.description': 'サイドタスクを表示または作成',
  'sideTask.listLoadFailed': 'アクティブなサイドタスクを読み込めませんでした',
  'sideTask.new': '新規',
  'sideTask.create': '新しいサイドタスク',
  'sideTask.archiveCompleted': 'アーカイブが完了しました',
  'sideTask.archiveUnavailable': '完了したサイドタスクのみアーカイブできます。',
  'webPreview.title': 'Web プレビュー',
  'webPreview.openHint': 'Webアプリをプレビュー',
  'webPreview.address': '開発 URL',
  'webPreview.open': '開く',
  'webPreview.refresh': 'プレビューを更新',
  'webPreview.desktop': 'デスクトップ幅',
  'webPreview.mobile': 'モバイル幅 (390 px)',
  'webPreview.external': '外部で開く',
  'webPreview.frame': 'Web プレビューフレーム',
  'webPreview.saved': '保存されたバージョン',
  'webPreview.savedFrame': '保存されたウェブページのバージョン',
  'webPreview.savedUnavailable':
    'この保存済みバージョンが見つからないか、変更されています。開くことができません。',
  'webPreview.savedLoadFailed':
    'この保存済みバージョンを読み込めませんでした。もう一度お試しください。',
  'webPreview.page': 'アプリケーションのプレビュー',
  'webPreview.empty':
    '開発サーバーを起動してから、上の欄にその URL を入力してください。',
  'webPreview.reachable':
    'このブラウザからアクセスできるアドレスを使用してください。リモートサーバーの場合は、アクセス可能な URL または既存のポートフォワードを使用してください。',
  'webPreview.fallback':
    'ページが空白ですか？サーバーを確認するか、外部で開いてください。アドレスと更新にはエントリ URL が使用されます。',
  'webPreview.live':
    'ライブページ。以前のメッセージのリンクを開くと、保存された版ではなく現在の内容が表示されます。',
  'webPreview.invalidUrl':
    'ホスト名または IPv4 アドレスを含む、ログイン認証情報のない別の HTTP/HTTPS 開発用アドレスを使用してください。Web Shell とデーモンのアドレスはプレビューできません。',
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'webPreview.reuse': '空のプレビューを再利用',
        'webPreview.new': '新しい Web プレビュー',
        'webPreview.services.heading': 'このセッションのプレビューを開く',
        'webPreview.services.monitor': 'タスク出力',
        'webPreview.services.published': '公開済み',
        'webPreview.services.local':
          'localhost と 127.0.0.1 はこのブラウザの端末を指し、リモートワークスペースではありません。',
        'webPreview.inspect': '要素を選択',
        'webPreview.inspectHint':
          'プレビュー内の任意の要素をクリックすると、そのセレクターと HTML をチャットに送信します',
        'webPreview.inspectLoopbackOnly':
          'Inspect はローカルループバックの開発サーバー（localhost / 127.0.0.1）で利用できます',
        'webPreview.inspectActive':
          'Inspect モードが有効です — 要素をクリックするとチャットに送信されます（Shift+クリックで複数選択、Esc でキャンセル）。',
        'webPreview.diagnostics': 'コンソール',
        'webPreview.diagnosticsHint':
          'このプレビューのコンソールエラーと実行時例外をキャプチャします',
        'webPreview.diagnosticsEmpty':
          'まだコンソールの警告やランタイムエラーは記録されていません。',
        'webPreview.sendDiagnostics': 'チャットに送信',
        'webPreview.clearDiagnostics': '取得した診断情報をクリア',
        'webPreview.bridgeFailed':
          'ローカルプレビューのインスペクターブリッジを開始できませんでした。',
        'webPreview.stopCapture': 'キャプチャを停止',
        'webPreview.stopCaptureHint':
          'インスペクターブリッジセッションを取り消して、直接プレビューに戻る',
      }),
  'terminal.title': 'ターミナル',
  'terminal.tabs.new': '新しいターミナル',
  'terminal.tabs.rename': 'ターミナル名を変更',
  'terminal.tabs.close': '終了して閉じる',
  'terminal.tabs.confirm':
    '次のターミナルを終了して閉じますか？実行中のコマンドが停止する場合があります。続行するにはパネルを折りたたんでください。',
  'terminal.tabs.duplicateTitle': '同じ名前のターミナルが既に存在します。',
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'terminal.surface.connecting': '接続中…',
        'terminal.surface.reconnecting': '再接続中…',
        'terminal.surface.restoring': '復元中…',
        'terminal.surface.connected': '接続済み',
        'terminal.surface.failed': 'ターミナルエラー',
        'terminal.surface.restart': '再起動',
        'terminal.surface.cwd': '起動ディレクトリ',
        'terminal.surface.copyPath': '起動ディレクトリをコピー',
        'terminal.surface.search': 'ターミナルを検索',
        'terminal.surface.previous': '前の一致',
        'terminal.surface.next': '次の一致',
        'terminal.surface.case': '大文字と小文字を区別',
        'terminal.surface.regex': '正規表現',
        'terminal.surface.invalid': '無効な正規表現',
        'terminal.surface.clear': '画面をクリア',
        'terminal.surface.copy': '選択範囲をコピー',
        'terminal.surface.paste': '貼り付け',
        'terminal.surface.preview':
          '複数行でコマンドが実行される可能性があります。貼り付けますか？',
        'terminal.surface.clipboard': 'クリップボードを使用できません',
        'terminal.surface.copied': 'コピーしました',
      }),
  'terminal.open': 'ターミナルを開く',
  'terminal.notice.exited': (v) =>
    `プロセスが終了しました。終了コード ${v?.exitCode ?? '?'}`,
  'terminal.notice.error': (v) => `エラー: ${v?.message ?? ''}`,
  'terminal.notice.unknownError': '不明なエラー',
  'terminal.notice.reconnecting': '接続が失われました — 再接続中…',
  'terminal.notice.lost': 'このターミナルは利用できなくなりました。',
  'terminal.notice.protocolMismatch':
    'ターミナルのプロトコルが変更されました。デーモンを再起動して、このページを再読み込みしてください。',
  'localFiles.title': 'ローカルファイル',
  'localFiles.trigger': 'ローカルファイル',
  'localFiles.hint':
    'このセッションが、自分のマシン上の 1 つのディレクトリを読み書きできるようにします。ファイルはあなたのコンピューターに残り、エージェントが要求した内容だけが送信されます。',
  'localFiles.connect': 'ディレクトリを接続…',
  'localFiles.reconnect': '再接続',
  'localFiles.disconnect': '切断',
  'localFiles.openInNewTab': '新しいタブで開く',
  'localFiles.directory': 'ディレクトリ',
  'localFiles.browser.title': 'ローカルファイルを参照',
  'localFiles.browser.description':
    '接続中のローカルディレクトリにあるファイルを参照します。',
  'localFiles.browser.search': 'ファイルを検索',
  'localFiles.browser.close': 'ファイルブラウザーを閉じる',
  'localFiles.browser.copyPath': 'パスをコピー',
  'localFiles.browser.pathCopied': 'パスをコピーしました',
  'localFiles.browser.pathCopyFailed': 'パスをコピーできませんでした',
  'localFiles.browser.reference': '引用',
  'localFiles.staleReference':
    'ローカルファイルの参照が無効です。参照を削除し、ファイルを選択し直してください。',
  'localFiles.browser.selectFile':
    '内容をプレビューするファイルを選択してください。',
  'localFiles.browser.loading': '読み込み中…',
  'localFiles.browser.empty': 'ファイルが見つかりません。',
  'localFiles.browser.noMatches': '一致するファイルがありません。',
  'localFiles.browser.retry': '再試行',
  'localFiles.browser.emptyDirectory': '空のディレクトリ',
  'localFiles.browser.truncated':
    'このディレクトリは一部の項目が省略されています。',
  'localFiles.browser.previewLoading': 'ファイルを読み込み中…',
  'localFiles.browser.previewTruncated':
    'プレビューは途中まで表示されています。ファイルには続きがあります。',
  'localFiles.browser.emptyFile': '（空のファイル）',
  'localFiles.browser.lines': (v) => `${v?.count ?? 0} 行`,
  'localFiles.browser.expand': '展開',
  'localFiles.browser.collapse': '折りたたむ',
  'localFiles.device': 'この端末',
  'localFiles.workspace': 'ワークスペース',
  'localFiles.examples': 'プロンプトを挿入',
  'localFiles.analyze':
    '接続中のローカルディレクトリの構成を説明してください。',
  'localFiles.search':
    '接続中のローカルディレクトリで次の内容を検索してください： ',
  'localFiles.readme':
    '接続中のローカルディレクトリ用に README の下書きを作成してください。',
  'localFiles.tools': (v) => `${v?.count ?? 0} ツール`,
  'localFiles.status.idle': '未接続',
  'localFiles.status.connecting': '接続中…',
  'localFiles.status.registering': '登録中…',
  'localFiles.status.connected': '接続済み',
  'localFiles.status.reconnecting': '再接続中…',
  'localFiles.status.heldElsewhere': '別のタブで接続済み',
  'localFiles.status.needsSession': 'セッションを待機中',
  'localFiles.status.needsGesture': '続行するには再接続してください',
  'localFiles.status.failed': '失敗',
  'localFiles.status.unavailable': 'ここでは利用できません',
  'localFiles.status.resolving': '解決中…',
  'localFiles.needsSessionHint':
    '先にセッションを開始してください。ブリッジは 1 つのセッションにのみ紐づくため、他のセッションからファイルにアクセスすることはできません。',
  'localFiles.blocker.insecureContext': (v) =>
    v?.localPort !== undefined
      ? `このページはセキュアコンテキストではないため、ブラウザはローカルファイルへのアクセスを許可しません。Web Shell を https で提供するか、コピーした SSH トンネルコマンドを実行して http://localhost:${v.localPort} を開いてください。`
      : 'このページはセキュアコンテキストではないため、ブラウザはローカルファイルへのアクセスを許可しません。Web Shell を https で提供するか、SSH でデーモンのポートを転送して http://localhost:<port> を開いてください。',
  'localFiles.blocker.crossOriginFrame':
    'クロスオリジンのフレーム内ではローカルファイルへのアクセスがブロックされます。ディレクトリを接続するには、Web Shell を単独のブラウザタブで開いてください。',
  'localFiles.blocker.unsupportedBrowser':
    'このブラウザには File System Access API がありません。ローカルディレクトリを接続するには Chrome または Edge を使用してください。',
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'localFiles.blocker.mobileUnsupported':
          'このモバイルブラウザではローカルディレクトリをマウントできません。デスクトップの Chrome または Edge で Web Shell を使用してください。',
        'localFiles.blocker.mobileInsecureContext':
          'このページはセキュアコンテキストではないため、ブラウザはローカルファイルへのアクセスを許可しません。Android の Chrome 132+ で https 経由の Web Shell を開くか、デスクトップの Chrome または Edge を使用してください（iOS のブラウザはディレクトリアクセスに対応していません）。',
      }),
  'localFiles.blocker.workspaceIneligible':
    'この会話のワークスペースではローカルディレクトリをホストできません（信頼されていないワークスペースまたはライブワークスペース）。代わりに、信頼された通常のワークスペースのセッションを使用してください。',
  'localFiles.blocker.workspaceResolving':
    'この会話がどのワークスペースに属しているかは、まだ不明です。',
  'localFiles.blocker.unsupportedDaemon':
    'このデーモンはクライアントファイルシステムブリッジ（client_mcp_over_ws）を公開していません。ローカルファイルを有効にするには、QWEN_SERVE_CLIENT_MCP_OVER_WS=1 を指定してデーモンを起動してください。',
  'localFiles.changeDirectory': 'ディレクトリを変更…',
  'localFiles.session': 'セッション',
  'localFiles.newSession': '新しいセッション',
  'localFiles.retry': '再試行',
  'localFiles.copyStartupCommand': '起動コマンドをコピー',
  'localFiles.copyTunnelCommand': 'SSH トンネルコマンドをコピー',
  'localFiles.copied': 'コマンドをコピーしました',
  'localFiles.copyFailed': 'コマンドをコピーできませんでした',
  'localFiles.changeDirectoryFailed':
    'ディレクトリを変更できませんでした。現在のディレクトリは引き続き接続されています。',
  'localFiles.changeDirectoryDeferred':
    'ディレクトリの変更を保存しました。ワークスペースの解決が完了すると有効になります。それまでは現在のディレクトリに接続されたままです。',
  'localFiles.gestureToast': (v) =>
    v?.name
      ? `ローカルディレクトリ "${v.name}" を再接続する必要があります。ローカルファイルを開いて、再度アクセスを許可してください。`
      : 'ローカルファイルを再接続する必要があります。「ローカルファイル」を開いて、再度アクセスを許可してください。',
  ...FILES_MESSAGES_JA,
  ...ACTIVITY_MESSAGES_JA,
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'runningCommands.history.succeeded': (v) => `${v?.count} 成功`,
        'runningCommands.history.failed': (v) => `${v?.count} 失敗`,
        'runningCommands.history.cancelled': (v) =>
          `${v?.count} キャンセル済み`,
        'runningCommands.history.unknown': (v) => `${v?.count}不明`,
        'runningCommands.history.first': '最初に失敗したコマンドへ移動',
        'runningCommands.history.poll': (v) =>
          `${v?.waits} 回待機 · ${v?.checks} 回確認`,
      }),
  'rightPanel.add': 'パネルを追加',
  'attachment.showPreview': 'プレビュー',
  'attachment.showSource': 'ソース',
  'attachment.previewUnsupported': 'このファイル形式はプレビューできません。',
  'attachment.readFailed': '添付ファイルを読み込めませんでした。',
  'attachment.loadingFile': 'ファイルを読み込み中...',
  'attachment.loadingPreview': 'プレビューを読み込み中...',
  'pdf.previousPage': '前のページ',
  'pdf.nextPage': '次のページ',
  'pdf.openFull': 'PDF 全体を開く',
  'pdf.page': (v) => `PDF ページ ${v?.page ?? 1}`,
  'pdf.fileChanged':
    '読み込み中にファイルが変更されました。プレビューを開き直して再試行してください。',
  'pdf.workerFailed': 'PDF プレビューを開始できませんでした。',
  'pdf.externalFontMap':
    'このPDFにはフォントマップが必要です。表示するには完全なPDFを開いてください。',
  'sideTask.creating': 'サイドタスクを作成中…',
  'sideTask.createFailed': 'サイドタスクの作成に失敗しました',
  'sideTask.commandsLoadingTimedOut':
    'コマンド情報をまだ取得できません。サイドタスクのプロンプトは保持されており、読み込み時に確認されます。',
  'sideTask.promptFailed': 'サイドタスクの質問を送信できませんでした',
  'sideTask.renameFailed': 'サイドタスクの名前を設定できませんでした',
  'turnOutputs.preview': 'プレビュー',
  'turnOutputs.collapseFiles': 'ファイルを折りたたむ',
  'turnOutputs.showMoreFiles': (v) => `表示 ${v?.count ?? 0} 件のファイル`,
  'turnOutputs.collapseArtifacts': '成果物を折りたたむ',
  'turnOutputs.showMoreArtifacts': (v) =>
    `表示 ${v?.count ?? 0} 件のアーティファクトを追加`,
  'turnOutputs.previousTurn': '前のターン',
  'turnOutputs.fileCount': (v) => `${v?.count ?? 0} ファイル`,
  'turnOutputs.openFileTree': 'ファイルツリーを開く',
  'turnOutputs.closeFileTree': 'ファイルツリーを閉じる',
  'turnOutputs.artifactMissing': 'ワークスペースにファイルが見つかりません',
  'turnOutputs.artifactChanged': '記録後に変更あり',
  'turnOutputs.artifactReference': '参照',
  'turnOutputs.artifactOversized': 'サイズ超過',
  'turnOutputs.artifactContentUnavailable': '利用不可',
  'turnOutputs.artifactUnavailable': (v) =>
    v?.path
      ? `ワークスペースにファイルが見つかりません · ${v.path}`
      : 'ワークスペースにファイルが見つかりません',
  'sidebar.label': 'ワークスペースサイドバー',
  'sidebar.home': 'ホーム',
  'sidebar.channelSettings': '設定',
  'sidebar.liveSettings': '設定',
  'sidebar.liveSettingsUnavailable':
    'このサーバーではライブ設定は利用できません。',
  'sidebar.more': 'その他',
  'sidebar.navigation': 'メインナビゲーション',
  'sidebar.toggleMenu': 'メニューを表示/非表示',
  'sidebar.newTask': '新しいセッション',
  'sidebar.overloadPaused': 'システムが過負荷です — 新しいタスクを一時停止中',
  'sidebar.overloadDetail': (v) =>
    `ホスト負荷率 ${v?.['ratio'] ?? '?'}、イベントループ p99 ${v?.['lag'] ?? '?'} ms (${v?.['reason'] ?? '不明'}）。負荷が下がると新しいタスクを再開します。`,
  'sidebar.newWorktreeTask': '新しいワークツリーセッション',
  'sidebar.moveWorkspaceUp': '上に移動',
  'sidebar.moveWorkspaceDown': '下に移動',
  'sidebar.plugins': 'プラグイン',
  'sidebar.channels': 'チャンネル',
  'sidebar.channelEvents': 'チャンネルイベント',
  'sidebar.sessionSource': 'セッションソース',
  'sidebar.archiveSessionSource': 'アーカイブ済みセッションのソース',
  'sidebar.sessionSource.tasks': 'タスク',
  'sidebar.sessionSource.channels': 'チャンネル',
  'sidebar.channelType.other': 'その他のチャネル',
  'sidebar.live': 'ライブ',
  'sidebar.liveVoicePending': '音声チャット',
  'sidebar.project': 'ワークスペース',
  'sidebar.pinnedSessions': 'ピン留め済み',
  'sidebar.sessionSort': 'セッションを並べ替え',
  'sidebar.sessionDisplay': '表示オプション',
  'sidebar.rowLayout': 'セッションレイアウト',
  'sidebar.compactRows': 'コンパクト',
  'sidebar.detailedRows': '詳細',
  'sidebar.groupBy': 'グループ化',
  'sidebar.groupWorkspace': 'ワークスペース',
  'sidebar.groupActivityDate': 'アクティビティの日付',
  'sidebar.groupThisWeek': '今週',
  'sidebar.groupLast30Days': '過去 30 日間',
  'sidebar.groupOlder': '以前',
  'sidebar.recentConversations': '最近の会話',
  'sidebar.sortBy': '並べ替え基準',
  'sidebar.sortActivity': '最近のアクティビティ',
  'sidebar.sortQuestion': '前回の質問',
  'sidebar.workspaceFilter': 'ワークスペース',
  'sidebar.filterAll': 'すべて',
  'sidebar.restoreDefaults': 'デフォルトに戻す',
  'sidebar.recentSessions': '最近',
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'sidebar.viewBy': '表示方法',
        'sidebar.recentlyVisited': '最近開いたセッション',
        'sidebar.recentActivity': '最近のアクティビティ',
      }),
  'sidebar.standalonePinUnavailable':
    'ワークスペースなしのセッションのピン留めはまだサポートされていません。',
  'sidebar.workspaceSelectLabel': 'ワークスペース',
  'sidebar.noWorkspace': 'ワークスペースなし',
  'sidebar.liveSessions': 'ライブセッション',
  'sidebar.noWorkspaceSessions': 'ワークスペースなしのセッション',
  'sidebar.copySessionId': 'セッション ID をコピー',
  'sidebar.copySessionIdFailed': 'セッション ID のコピーに失敗しました',
  'sidebar.sessionIdCopied': 'セッション ID をコピーしました',
  'sidebar.copySessionLink': 'セッションリンクをコピー',
  'sidebar.sessionLinkCopied': 'セッションリンクをコピーしました',
  'sidebar.sessionLinkCopyFailed': 'セッションリンクのコピーに失敗しました',
  'sidebar.actionBusy': 'アクション実行中',
  'sidebar.pullRequests': 'プルリクエスト',
  'sidebar.sessionDetails': 'セッションの詳細',
  'sidebar.workspaceUntrusted': '未信頼',
  'sidebar.manageWorkspaces': 'ワークスペースを管理…',
  'sidebar.collapseAllWorkspaces': 'すべてのワークスペースを折りたたむ',
  'sidebar.expandAllWorkspaces': 'すべてのワークスペースを展開',
  'sidebar.workspaceOrderError':
    'ワークスペースの並び順を読み込みまたは保存できませんでした。再読み込みして、もう一度お試しください。',
  'sidebar.workspaceReadOnly': '読み取り専用',
  'sidebar.workspaceDiff': '差分',
  'sidebar.workspaceTrustToOpen':
    'セッションを開くには、このワークスペースを信頼してください。',
  'sidebar.addWorkspace': 'ワークスペースを追加',
  'sidebar.newWorkspace': '新しいワークスペース',
  'sidebar.startFromScratch': 'ゼロから開始',
  'sidebar.useExistingFolder': '既存のフォルダを使用…',
  'sidebar.scratchOutcomeUnknownTitle': 'ワークスペースの作成を確認',
  'sidebar.scratchOutcomeUnknown':
    'デーモンの応答が中断されました。別のワークスペースを作成する前に、更新されたワークスペース一覧を確認してください。',
  'sidebar.scratchOutcomeRefresh': 'ワークスペース一覧を更新',
  'sidebar.scratchOutcomeAcknowledge': 'ワークスペース一覧を確認しました',
  'sidebar.addWorkspaceTitle': 'ワークスペースを追加',
  'sidebar.addWorkspacePath': 'ディレクトリパス',
  'sidebar.addWorkspaceBrowse': '参照…',
  'sidebar.addWorkspaceBrowsing': 'ディレクトリを選択中…',
  'sidebar.addWorkspaceBrowseError':
    'フォルダー選択を開けません。代わりに絶対パスを入力してください。',
  'sidebar.addWorkspaceDisplayName': '表示名 (任意)',
  'sidebar.addWorkspaceDisplayNameHint':
    'Web Shell に表示されます。ディレクトリパスは引き続きワークスペースの識別子です。',
  'sidebar.addWorkspaceRegister': 'ワークスペースを追加',
  'sidebar.addWorkspaceCancel': 'キャンセル',
  'sidebar.addWorkspaceError': 'ワークスペースの追加に失敗しました',
  'sidebar.addWorkspaceBusyError': '別のワークスペース操作が進行中です',
  'sidebar.addWorkspacePersistenceError':
    'デーモンがワークスペースの永続的な登録を確認しませんでした',
  'sidebar.addWorkspaceRefreshError':
    'ワークスペースを追加しましたが、ワークスペース一覧を更新できませんでした',
  'sidebar.addWorkspaceAbsError':
    '絶対パスまたは SSH ワークスペース URL を入力してください。',
  'sidebar.addWorkspaceHint':
    'ローカルの絶対パス、または ssh://user@host/absolute/project を入力してください。SSH には鍵認証、信頼できるホストキー、およびリモートコンピューター上の Python 3 が必要です。シェルコマンドには Bash も必要ですが、Qwen は不要です。',
  'sidebar.addWorkspaceSuggestions': 'ディレクトリの候補',
  'sidebar.addWorkspacePersist': 'デーモン再起動後も保持',
  'sidebar.addWorkspacePersistHint':
    'このワークスペースの登録をデーモン設定に保存します。',
  'sidebar.addWorkspaceAdding': '追加中…',
  'sidebar.addWorkspaceSource': 'ソース',
  'sidebar.addWorkspaceSourceDirectory': '既存のディレクトリ',
  'sidebar.addWorkspaceSourceGit': 'Gitリポジトリ',
  'sidebar.gitCloneUrl': 'リポジトリ URL',
  'sidebar.gitCloneUrlPlaceholder': 'https://github.com/org/repo.git',
  'sidebar.gitCloneUrlHint':
    '公開 URL、SSH エージェントのアドレス、トークンを含む URL を使用できます。デーモンはトークンを Git に渡しますが、クローンしたリポジトリには一切書き込みません。ホストに設定された Git の認証情報は使用されません。',
  'sidebar.gitCloneTarget': 'クローン先',
  'sidebar.gitCloneTargetPlaceholder': '/absolute/path/for/new/repo',
  'sidebar.gitCloneTargetHint':
    'まだ存在しない絶対パスです。親ディレクトリは既に存在している必要があります。',
  'sidebar.gitCloneTargetSuggestHint':
    '親パスを入力すると、そのサブフォルダーから選択できます。',
  'sidebar.gitCloneSubmit': 'クローンして追加',
  'sidebar.gitCloneProgress': (vars) => `クローン中… ${vars?.percent}%`,
  'sidebar.gitCloneProgressLabel': 'クローンの進行状況',
  'sidebar.gitCloneCancel': 'クローンをキャンセル',
  'sidebar.gitCloneCancelled': 'クローンをキャンセルしました。',
  'sidebar.gitCloneFailed': 'クローンに失敗しました',
  'sidebar.gitCloneInvalidInput':
    'Git URL と絶対ターゲットパスを入力してください。',
  'sidebar.gitCloneInvalidTarget': '対象の絶対パスを入力してください。',
  'sidebar.gitCloneUnknown':
    'クローンの結果を確認できませんでした。再度クローンする前にワークスペース一覧を確認してください。',
  'sidebar.gitCloneJobGone':
    'このクローンジョブはすでに利用できないため、結果を確認できません。再度クローンする前に、ワークスペース一覧または対象が存在するかを確認してください。',
  'sidebar.gitCloneRecheck': '再確認',
  'sidebar.gitCloneBack': '戻る',
  'sidebar.gitCloneRegisterRetry': (vars) =>
    `クローン先: ${vars?.path}. 送信して登録してください。`,
  'workspaceHost.source': 'フォルダーソース',
  'workspaceHost.thisComputer': 'このコンピュータ',
  'workspaceHost.folderOn': (vars) => `フォルダー: ${vars?.address}`,
  'workspaceHost.folderOnThisComputer': 'このコンピューター上のフォルダー',
  'workspaceHost.browseHint':
    '下からフォルダーを選択するか、絶対パスを入力してください。',
  'workspaceHost.parent': '親フォルダー',
  'workspaceHost.addFolder': 'このフォルダーを追加',
  'workspaceHost.noFolders': 'このディレクトリにサブフォルダーはありません。',
  'workspaceHost.folderListError':
    'このコンピューターのフォルダーを読み取れませんでした。パスまたは接続を確認してください。',
  'workspaceHost.navigationUnavailable':
    'ブラウザのストレージが利用できないため、リモートフォルダーの操作を安全に続行できません。',
  'workspaceHost.unsupported':
    'このコンピュータはワークスペースの追加に対応していません。',
  'workspaceHost.loadingFolders': 'このコンピューターのフォルダーを読み込み中…',
  'workspaceHost.connectionError':
    'このコンピューターからワークスペースの機能を読み込めませんでした。',
  'workspaceDirectories.title': 'ワークスペースディレクトリ',
  'workspaceDirectories.description':
    'ツールはワークスペースルートに加えてこれらのディレクトリを読み取り・編集できます。新しいセッションはこのリストを引き継ぎます。',
  'workspaceDirectories.warning':
    'ディレクトリを追加すると、ワークスペースのルートを超えてファイルにアクセスできるようになります。信頼できるディレクトリのみを追加してください。',
  'workspaceDirectories.primary': 'プライマリ',
  'workspaceDirectories.empty': '追加のディレクトリはありません。',
  'workspaceDirectories.add': 'ディレクトリを追加',
  'workspaceDirectories.addTitle': 'ワークスペースにディレクトリを追加',
  'workspaceDirectories.addSubmit': 'ディレクトリを追加',
  'workspaceDirectories.pathHint':
    'このワークスペースを実行しているマシン上の絶対パスを入力してください。',
  'workspaceDirectories.remove': 'ディレクトリを削除',
  'workspaceDirectories.loading': 'ディレクトリを読み込み中…',
  'workspaceDirectories.loadFailed':
    'ワークスペースのディレクトリを読み込めませんでした。',
  'workspaceDirectories.removeFailed': 'ディレクトリを削除できませんでした',
  'sidebar.removeWorkspace': 'ワークスペースを削除',
  'sidebar.workspaceActions': 'ワークスペースの操作',
  'sidebar.workerWorkspaceActions': 'リモートワークスペースの操作',
  'sidebar.renameWorkspace': '名前を変更…',
  'sidebar.renameWorkspaceTitle': 'ワークスペース名を変更',
  'sidebar.workspaceNamePrompt': '表示名',
  'sidebar.workspaceNameHint': '空欄にするとフォルダー名を表示します。',
  'sidebar.workspaceNameInvalid': '名前に制御文字を含めることはできません。',
  'sidebar.renameWorkspaceFailed': 'ワークスペースの名前を変更できませんでした',
  'sidebar.copyWorkspacePath': 'パスをコピー',
  'sidebar.copyWorkspacePathFailed': 'ワークスペースパスのコピーに失敗しました',
  'sidebar.openWorkspaceFolder': 'フォルダを開く',
  'sidebar.openWorkspaceFolderFailed':
    'ワークスペースフォルダーを開けませんでした',
  'sidebar.openWorkspaceFolderOpened': 'ワークスペースフォルダーを開きました',
  'sidebar.openWorkspaceTerminal': 'ターミナルを開く',
  'sidebar.openWorkspaceTerminalFailed': 'ターミナルを開けませんでした',
  'sidebar.openWorkspaceTerminalOpened':
    'ワークスペースでターミナルを開きました',
  'sidebar.manageWorkspace': '管理',
  'sidebar.trustWorkspace': 'ワークスペースを信頼',
  'sidebar.trustingWorkspace': '信頼設定中…',
  'sidebar.reloadWorkspace': 'ランタイムを再読み込み',
  'sidebar.reloadWorkspaceFailed':
    'ワークスペースのランタイムを再読み込みできませんでした',
  'sidebar.workspaceCount': (v) => `${v?.count ?? 0} ワークスペース`,
  'sidebar.sessionsRunning': (v) => `${v?.count ?? 0} 件の実行中セッション`,
  'sidebar.sessionsAttention': (v) =>
    `${v?.count ?? 0} 件のセッションが応答待ち`,
  'sidebar.sessionsTotal': (v) =>
    `${v?.count ?? 0}${v?.truncated ? '+' : ''} 件のセッション`,
  'sidebar.overview.sessions': 'セッション',
  'sidebar.overview.mcp': 'MCP',
  'sidebar.overview.skills': 'スキル',
  'sidebar.overview.extensions': '拡張機能',
  'sidebar.overview.channels': 'チャンネル',
  'sidebar.overview.context': 'コンテキスト',
  'sidebar.overview.hooks': 'フック',
  'sidebar.overview.settings': '設定',
  'sidebar.overview.mcpDetail': (v) =>
    `${v?.connected ?? 0} / ${v?.configured ?? 0} 件接続済み` +
    (Number(v?.failed) > 0 ? `, ${v?.failed} 失敗` : '') +
    (Number(v?.disabled) > 0 ? `, ${v?.disabled} 件無効` : ''),
  'sidebar.overview.skillsDetail': (v) =>
    `${v?.enabled ?? 0} / ${v?.total ?? 0} 有効`,
  'sidebar.overview.extensionsDetail': (v) =>
    `${v?.active ?? 0} / ${v?.total ?? 0} アクティブ`,
  'sidebar.overview.channelsDetail': (v) =>
    `${v?.connected ?? 0} / ${v?.configured ?? 0} 件接続済み` +
    (Number(v?.failed) > 0 ? `, ${v?.failed} 失敗` : ''),
  'sidebar.overview.contextDetail': (v) =>
    `${v?.files ?? 0} 件のコンテキストファイル, ${v?.rules ?? 0} 件のルール`,
  'sidebar.overview.hooksDetail': (v) => `${v?.count ?? 0} 件のフック`,
  'sidebar.overview.hooksDisabled': (v) => `${v?.count ?? 0} 件のフック (無効)`,
  'sidebar.overview.hooksUntrusted': (v) =>
    `${v?.count ?? 0} 件のフック, ${v?.untrusted ?? 0} 件未読み込み (フォルダーが信頼されていません)。security.folderTrust.enabled を有効にしてフォルダーを信頼するか、qwen を対話的に実行して確認してください。`,
  'sidebar.overview.hooksBroken': (v) =>
    `${v?.count ?? 0} 件のフック, ${v?.broken ?? 0} 件破損しています。Hooks 管理を開いて無効化または修正してください。`,
  'sidebar.overview.openFacet': (v) =>
    `管理 ${v?.facet ?? ''} 対象: ${v?.workspace ?? ''}: ${v?.detail ?? ''}`,
  'sidebar.forceRemoveWorkspace': '強制削除',
  'sidebar.removeWorkspaceTitle': 'ワークスペースを削除',
  'sidebar.removeWorkspaceConfirm': (v) =>
    `次のランタイムと永続登録を削除 “${v?.['name'] ?? ''}”？ ファイル、設定、セッション履歴は削除されません。`,
  'sidebar.removeWorkspaceBusy': (v) =>
    `“${v?.['name'] ?? ''}” には実行中のランタイムリソースがあります。強制削除するとそれらは終了されます。`,
  'sidebar.removeWorkspaceCurrentSession':
    '強制削除する前に、別のワークスペースに切り替えるか、現在のセッションを閉じてください。',
  'sidebar.removeWorkspaceInProgress':
    '別のクライアントがすでにこのワークスペースを削除中です。その処理が完了してから再読み込みしてください。',
  'sidebar.removeWorkspaceError': 'ワークスペースを削除できませんでした',
  'sidebar.removeWorkspaceSessions': (v) => `セッション: ${v?.count ?? 0}`,
  'sidebar.removeWorkspacePrompts': (v) =>
    `アクティブなプロンプト: ${v?.count ?? 0}`,
  'sidebar.removeWorkspaceStarts': (v) =>
    `開始待ちのセッション: ${v?.count ?? 0}`,
  'sidebar.removeWorkspaceConnections': (v) => `ACP 接続数: ${v?.count ?? 0}`,
  'sidebar.removeWorkspaceMemoryTasks': (v) => `メモリタスク: ${v?.count ?? 0}`,
  'sidebar.removeWorkspaceWorkers': (v) =>
    `チャンネルワーカー: ${v?.count ?? 0}`,
  'sidebar.removeWorkspaceVoiceSessions': (v) =>
    `音声セッション: ${v?.count ?? 0}`,
  'sidebar.noSessions': 'セッションがありません。',
  'sidebar.untitledSession': '無題のセッション',
  'user.sentFrom': (v) => `取得元 ${v?.workspace ?? ''} · ${v?.session ?? ''}`,
  'user.sentTo': (v) => `宛先 ${v?.workspace ?? ''} · ${v?.session ?? ''}`,
  'user.sentFromParent': (v) => `親セッション · ${v?.session ?? ''}`,
  'user.sentFromParentWorkspace': (v) =>
    `親セッション · ${v?.workspace ?? ''} · ${v?.session ?? ''}`,
  'user.sentFromByPerson': '人による送信',
  'sidebar.projectFallback': 'ワークスペース',
  'sidebar.sessionsOverview': 'セッション概要',
  'sidebar.splitView': '分割ビュー',
  'sidebar.addToSplitView': '分割ビューに追加',
  'sidebar.splitAtCapacity': (v) =>
    `分割ビューにはすでに表示されています ${v?.max ?? 6} セッション — ペインを閉じると別のセッションを追加できます`,
  'sidebar.splitAlreadyOpen':
    'このセッションはすでに分割ビューで開かれています',
  'sidebar.splitCurrentDisabled':
    '分割表示が閉じている間は、現在のセッションを追加できません',
  'sidebar.settings': '設定',
  'update.button': '更新',
  'update.restarting': '再起動中…',
  'update.readyTitle': (v) => `更新: v${v?.version} して再起動`,
  'update.manualTitle': (v) => `更新: v${v?.version} (手動)`,
  'update.adoptTitle': (v) => `更新: v${v?.version} (承認が必要)`,
  'update.retryTitle': (v) =>
    v?.version ? `更新: v${v.version} を再試行` : '更新を再試行',
  'update.adoptButton': '許可して更新を準備',
  'update.adoptHint':
    '更新後、Local Managed は Qwen がバージョンごとにキャッシュしたランタイムを使用します。元のランタイムは変更されません。',
  'update.manualHint':
    'このインストールは Web Shell から更新できません。更新手順:',
  'update.failed':
    '更新を完了できませんでした。サービスへの接続を確認して再試行してください。',
  'sidebar.daemonStatus': 'デーモンの状態',
  'sidebar.scheduledTasks': 'スケジュールタスク',
  'sidebar.workflows': 'ワークフロー',
  'sidebar.goals': '目標',
  'sidebar.prWatches': 'PR 監視',
  'sidebar.themeLight': 'ライトテーマに切り替え',
  'sidebar.themeDark': 'ダークテーマに切り替え',
  'sidebar.collapse': '折りたたむ',
  'sidebar.expand': '展開',
  'sidebar.showAllSessions': 'すべて表示',
  'sidebar.showMoreSessions': (v) => `表示 ${v?.['count'] ?? 0} 件追加`,
  'sidebar.subSessions': (v) => `${v?.['count'] ?? 0} サブセッション`,
  'sidebar.parentSession': '親セッション',
  'sidebar.parentSessionNamed': (v) => `親: ${v?.['name'] ?? ''}`,
  'sidebar.subSessionStatusError': 'エラー',
  'sidebar.collapseProject': 'ワークスペースを折りたたむ',
  'sidebar.expandProject': 'ワークスペースを展開',
  'sidebar.search': 'セッションを検索',
  'sidebar.searchPlaceholder': 'セッションを検索',
  'sidebar.searchResults': 'セッション',
  'sidebar.searchLoading': 'セッションを検索中…',
  'sidebar.searchEmpty': 'セッションが見つかりません',
  'sidebar.searchEmptyHint': '別のタイトルや会話内のフレーズをお試しください。',
  'sidebar.searchRecentEmpty': '最近のセッションがここに表示されます。',
  'sidebar.searchPartialFailure': '一部のセッションを検索できませんでした。',
  'sidebar.searchStageMetadata': 'タイトル、ブランチ、PR を照合中',
  'sidebar.searchStageContent': '会話を検索中',
  'sidebar.searchWorkspaceProgress': (v) =>
    `${v?.['completed'] ?? 0}/${v?.['total'] ?? 0} ワークスペース`,
  'sidebar.searchFileProgress': (v) =>
    `${v?.['scanned'] ?? 0}/${v?.['total'] ?? 0} ファイル`,
  'sidebar.searchStop': '停止',
  'sidebar.searchStopped': '検索を停止しました。',
  'sidebar.searchTimedOut':
    '一部のワークスペースがタイムアウトしたため、結果は部分的です。',
  'sidebar.searchTruncated':
    'ワークスペースごとに直近 200 件のセッションのみを検索します。',
  'sidebar.searchScopeAll': 'すべてのワークスペース',
  'sidebar.searchScopeCurrent': '現在のワークスペース',
  'sidebar.searchNavigate': '移動',
  'sidebar.searchOpen': '開く',
  'sidebar.rename': '名前を変更',
  'sidebar.branch': 'ブランチチャット',
  'sidebar.export': '会話記録をエクスポート',
  'sidebar.exportFailed': 'セッションのエクスポートに失敗しました',
  'sidebar.delete': '削除',
  'sidebar.archive': 'アーカイブ',
  'sidebar.unarchive': '復元',
  'sidebar.moreActions': 'その他の操作',
  'sidebar.archiveCurrentDisabled': '現在のセッションはアーカイブできません',
  'sidebar.archiveRunningDisabled':
    '実行中のセッションはアーカイブできません。アーカイブすると作業が停止します',
  'sidebar.deleteRunningDisabled':
    'バックグラウンド作業があるセッションは削除できません。削除すると作業が停止します',
  'sidebar.archivedTitle': 'アーカイブ済み',
  'sidebar.standaloneLoadFailed': '最近の会話の読み込みに失敗しました',
  'sidebar.standaloneActionFailed': '会話の操作に失敗しました',
  'sidebar.standaloneDeleteConfirm':
    'この会話とそのプライベートファイルを削除しますか?',
  'sidebar.standaloneCleanupPending':
    '会話を削除しました。プライベートファイルのクリーンアップは自動的に完了します。',
  'sidebar.archivedEmpty': 'アーカイブされたセッションはありません。',
  'sidebar.archiveFailed': 'セッションのアーカイブに失敗しました',
  'sidebar.unarchiveFailed': 'セッションを復元できませんでした',
  'sidebar.loadFailed':
    'セッションの読み込みに失敗しました。クリックして再試行してください。',
  'sidebar.renameFailed': 'セッションの名前を変更できませんでした',
  'sidebar.renameAiSuggest': 'AIでタイトルを生成',
  'sidebar.renameAiSuggesting': 'タイトルを生成中…',
  'sidebar.renameAiSuggestEmpty': 'タイトルを生成するには会話が不十分です',
  'sidebar.renameAiSuggestTooLarge':
    '会話が長すぎるためタイトルを生成できません',
  'sidebar.renameAiSuggestNoModel':
    '高速モデルを利用できません。モデル設定で構成してから、もう一度お試しください。',
  'sidebar.renameAiSuggestRateLimited':
    '高速モデルがレート制限中か、クォータを使い切っています。しばらくしてから再試行するか、モデル設定で別の高速モデルを選択してください。',
  'sidebar.renameAiSuggestAuthError':
    '高速モデルが認証を拒否しました。API キーを確認するか、モデル設定で別の高速モデルを選択してください。',
  'sidebar.renameAiSuggestNetworkError':
    '高速モデルのエンドポイントに接続できませんでした。ネットワークまたはエンドポイントを確認して、もう一度お試しください。',
  'sidebar.renameAiSuggestTimeout':
    '高速モデルがタイムアウトしました。再試行するか、モデル設定で別の高速モデルを選択してください。',
  'sidebar.renameAiSuggestInvalidResponse':
    '高速モデルが使用できない応答を返しました。再試行するか、モデル設定で別の高速モデルを選択してください。',
  'sidebar.renameAiSuggestFailed': 'タイトルの生成に失敗しました',
  'sidebar.deleteFailed': 'セッションの削除に失敗しました',
  'sidebar.newSessionFailed': '新しいセッションの作成に失敗しました',
  'sidebar.switchFailed': 'セッションを切り替えられませんでした',
  'sidebar.currentDeleteDisabled':
    '現在のセッションは実行中のため、削除できません',
  'sidebar.currentStandaloneDeleteDisabled':
    '現在のワークスペースなしのセッションを削除するには、まず別のチャットを開いてください',
  'sidebar.deleteConfirmDescription': (v) =>
    `削除 "${v?.['name'] ?? ''}"? この操作は元に戻せません。`,
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'sidebar.deleteConfirmWorktreeHint':
          'マネージド worktree はクリーンな場合に自動的に削除されます。未コミットの変更がある worktree はディスク上に残ります。',
        'sidebar.deleteConfirmIncludeChildren': (v) =>
          `子セッション ${v?.count ?? 0}${v?.atLeast ? '+' : ''} 件も削除`,
        'sidebar.bulkDeleteConfirmIncludeChildren': (v) =>
          `未選択の子セッション ${v?.count ?? 0}${v?.atLeast ? '+' : ''} 件も削除`,
        'sidebar.deleteConfirmIncludeChildrenUnknown':
          '子セッションも削除（検出未完了）',
        'sidebar.deleteConfirmActiveChildrenWarning': (v) =>
          `子セッション ${v?.count ?? 0}${v?.atLeast ? '+' : ''} 件がまだアクティブです。このセッションを削除すると子セッションは実行を続けますが、結果は返せなくなります。`,
        'sidebar.deleteConfirmProtectedChildrenSkipped': (v) =>
          `アクティブまたは保護された子セッション ${v?.count ?? 0}${v?.atLeast ? '+' : ''} 件はスキップされます。`,
        'sidebar.deleteConfirmIncludesCurrentChildHint':
          '現在このタブで開いているセッションが含まれており、削除すると閉じられます。',
        'sidebar.deleteChildrenSkippedNotice': (v) =>
          `親セッションを削除しました。アクティブまたは保護された子セッション ${v?.count ?? 0} 件をスキップしました。`,
      }),
  'sidebar.clients': (v) => `${v?.count ?? 0} 件のクライアント`,
  'sidebar.running': '実行中',
  'retryStatus.compact': (v) => {
    const reason = v?.['reason'];
    const rawAttempt = Number(v?.attempt ?? 0);
    const rawMax = Number(v?.maxRetries ?? 0);
    const attempt = Number.isFinite(rawAttempt)
      ? Math.max(0, Math.trunc(rawAttempt))
      : 0;
    const maxRetries = Number.isFinite(rawMax)
      ? Math.max(0, Math.trunc(rawMax))
      : 0;
    const counter =
      maxRetries > 0
        ? `${attempt}/${maxRetries}`
        : attempt > 0
          ? `${attempt}回目`
          : '';
    const detail = [counter, reason].filter(Boolean).join(' · ');
    return detail ? `再試行中 (${detail})` : '再試行中';
  },
  'sidebar.activeWork': 'アクティブな作業',
  'sidebar.activityUnknown': 'バックグラウンドのアクティビティは不明',
  'sidebar.waitingForApproval': '承認を待機中',
  'sidebar.waitingForApprovalShort': '承認',
  'sidebar.sessionPr': (v) => `プルリクエスト #${v?.number ?? ''}`,
  'sidebar.sessionPrMultiple': (v) =>
    `プルリクエスト #${v?.number ?? ''} (${v?.count ?? 0} 合計)`,
  'sidebar.sessionPrOpenExternal': (v) =>
    `プルリクエストを開く #${v?.number ?? ''} 件 (GitHub)`,
  'sidebar.sessionGoal': (v) =>
    `目標: ${v?.status ?? ''} — ${v?.objective ?? ''}`,
  'sidebar.sessionPrStateMerged': 'マージ済み',
  'sidebar.sessionPrStateClosed': 'クローズ済み',
  'sidebar.sessionIssue': (v) => `Issue #${v?.number ?? ''}`,
  'sidebar.sessionIssueStateCompleted': '完了済み',
  'sidebar.sessionIssueStateNotPlanned': '未計画',
  'sidebar.userInputNeeded': 'ユーザー入力が必要',
  'sidebar.userInputNeededShort': '入力',
  'sidebar.continuationNeeded': '実行の続行が必要',
  'sidebar.continuationNeededShort': '続行',
  'sidebar.completedUnread': '完了',
  'sidebar.pin': 'ピン留め',
  'sidebar.selectSessions': 'セッションを選択',
  'sidebar.exitSelection': '選択を終了',
  'sidebar.selectedSessions': (v) =>
    `${v?.count ?? 0} ${v?.count === 1 ? 'セッション' : 'セッション'} 選択中`,
  'sidebar.selectAll': 'すべて選択',
  'sidebar.deselectAll': 'すべての選択を解除',
  'sidebar.selectAllInWorkspace': (v) =>
    `表示中のセッションをすべて選択 ${v?.['name'] ?? ''}`,
  'sidebar.deselectAllInWorkspace': (v) =>
    `表示中のすべてのセッションの選択を解除: ${v?.['name'] ?? ''}`,
  'sidebar.bulkDeleteConfirmTitle': (v) =>
    v?.count === 1
      ? '1 件のセッションを削除しますか?'
      : `削除 ${v?.count ?? 0} 件のセッション?`,
  'sidebar.bulkDeleteConfirmDescription': (v) =>
    v?.count === 1
      ? '選択した 1 件のセッションとその会話履歴が完全に削除されます。この操作は元に戻せません。'
      : `${v?.count ?? 0} 件の選択したセッションとその会話履歴が完全に削除されます。この操作は元に戻せません。`,
  'sidebar.bulkDeleteIncludesCurrent':
    '現在の会話も含まれており、削除後に閉じられます。',
  'sidebar.deleteUnavailable': '削除不可',
  'sidebar.deleteSkipped': 'スキップ予定',
  'sidebar.deleteNotDirect': '直接削除の対象外',
  'sidebar.deleteCascadeNote':
    'このグループの子セッションは、確認時にアイドル状態であれば親と一緒に削除される場合があります。',
  'sidebar.bulkDeleteSkippedNote': (v) =>
    v?.count === 1
      ? '選択したセッションのうち 1 件は実行中または削除できないため、スキップされます。'
      : `${v?.count ?? 0} 件の選択したセッションは実行中または削除できないため、スキップされます。`,
  'sidebar.unpin': 'ピン留め解除',
  'sidebar.sessionGroup': 'グループ',
  'sidebar.moveToWorkspace': 'ワークスペースに移動…',
  'sidebar.moveToWorkspaceHint':
    '会話は選択したワークスペースで続き、ツールもそこで実行されます。このワークスペースのグループからは外れます。',
  'sidebar.moveToWorkspaceFailed': 'セッションを移動できませんでした',
  'sidebar.moveToWorkspaceWorktreeHint':
    'ワークツリーセッションは、両方のワークスペースが同じ Git リポジトリを共有している場合、ブランチとローカルの変更を移動します。異なるリポジトリ間では会話のみが移動し、変更のあるソースワークツリーはそのまま保持されます。',
  'sidebar.moveToWorkspaceSearchPlaceholder': 'ワークスペースを絞り込む…',
  'sidebar.moveToWorkspaceNoMatches': '一致するワークスペースはありません',
  'sidebar.moveToWorkspaceBulkTitle': (v) =>
    v?.count === 1
      ? '1 件のセッションをワークスペースへ移動…'
      : `${v?.count ?? 0} 件のセッションをワークスペースへ移動…`,
  'sidebar.moveToWorkspaceBulkSkippedNote': (v) =>
    v?.count === 1
      ? '選択したセッションのうち 1 件は実行中または移動できないため、スキップされます。'
      : `${v?.count ?? 0} 件の選択したセッションは実行中または移動できないため、スキップされます。`,
  'sidebar.moveToWorkspaceBulkPartialFailed': (v) =>
    `${v?.moved ?? 0} 件のセッションを移動しました。${v?.failed ?? 0} 件は移動できませんでした。`,
  'sidebar.moveToWorkspacePreservedWorktree': (v) =>
    `ソースワークツリーは ${v?.path ?? ''} に保持されています。`,
  'sidebar.moveToWorkspaceMigratedPreservedWorktree': (v) =>
    `ブランチとローカルの変更を新しいワークツリーへ移動しました。ソースワークツリーは ${v?.path ?? ''} に保持されています。`,
  'sidebar.bulkMove': '移動',
  'sidebar.moveRunningDisabled': 'セッションを移動する前に完了を待ってください',
  'sidebar.groupFilter': 'セッショングループ',
  'sidebar.groupAll': 'すべて',
  'sidebar.groupPinned': 'ピン留め済み',
  'sidebar.groupUngrouped': 'グループなし',
  'sidebar.groupRecent': '最近',
  'sidebar.groupCreate': 'グループを作成',
  'sidebar.groupRename': 'グループ名を変更',
  'sidebar.groupDelete': 'グループを削除',
  'sidebar.groupColor': 'グループの色',
  'sidebar.groupNamePrompt': 'グループ名',
  'sidebar.groupDeleteConfirm': (v) => `グループを削除 "${v?.['name'] ?? ''}"?`,
  'sidebar.groupsLoadFailed': 'セッショングループの読み込みに失敗しました',
  'sidebar.groupCreateFailed': 'グループの作成に失敗しました',
  'sidebar.groupAssignFailedAfterCreate':
    'グループを作成しましたが、セッションの移動に失敗しました',
  'sidebar.groupUpdateFailed': 'グループを更新できませんでした',
  'sidebar.groupDeleteFailed': 'グループの削除に失敗しました',
  'sidebar.organizationFailed': 'セッションの整理を更新できませんでした',
  'sidebar.groupColor.red': '赤',
  'sidebar.groupColor.orange': 'オレンジ',
  'sidebar.groupColor.yellow': '黄色',
  'sidebar.groupColor.green': 'グリーン',
  'sidebar.groupColor.blue': '青',
  'sidebar.groupColor.purple': '紫',
  'sidebar.groupColor.custom': 'カスタム…',
  'sidebar.groupColor.picker': 'カスタムグループカラーを選択',
  'sidebar.groupColor.hex': '16進カラー',
  'sidebar.groupColor.invalid':
    '#416ef5 のような 6 桁の 16 進カラーを入力してください。',
  'quickKeys.retry': '再試行に失敗しました',
  'error.unsupportedTheme':
    'サポートされていないテーマです。/theme light または /theme dark を使用してください。',
  'queue.delete': '削除',
  'queue.edit': '編集',
  'queue.insert': '挿入',
  'queue.cleared': 'キューをクリアしました。',
  'queue.deleteTip': 'キューから削除',
  'queue.editTip': 'キューから削除して再編集',
  'queue.shellEdit': 'シェルコマンドを編集',
  'queue.shellEditTip': 'キューから削除して入力欄に挿入',
  'queue.shellDelete': 'シェルコマンドを削除',
  'queue.shellDeleteTip': 'キュー内のこのシェルコマンドを削除',
  'shellHistory.quickLabel': '最近のシェルコマンド',
  'shellHistory.quickHint': 'クリックすると入力欄に入り、編集できます',
  'queue.submitting': '送信中...',
  'queue.midTurnQueued': 'キュー待ち...',
  'queue.serverQueued': 'サーバーでキューに追加しました...',
  'queue.editing': '編集中...',
  'queue.inserting': '挿入中...',
  'queue.removing': '更新中...',
  'queue.submittingDisabled': 'キュー内のメッセージを送信中...',
  'queue.summaryEditDisabled':
    '復元されたこのキュー概要では、元の添付ファイルを復元できません。',
  'queue.admissionUnknown':
    '配信が不明です。再試行する前にセッションを確認してください。',
  'queue.commandBlocked':
    'ターンの実行中はスラッシュコマンドをキューに追加できません。',
  'queue.commandGoalBlocked':
    'Goal がセッションを所有している間、またはその状態を読み込んでいる間は、スラッシュコマンドを使用できません。',
  'queue.shellQueued':
    'シェルコマンドをキューに追加しました — 現在のターンが終了した後に実行されます。',
  'queue.shellDropped': (v) => {
    const count = v?.count ?? 0;
    return count === 1
      ? 'キュー内のシェルコマンド 1 件は実行されません。'
      : `${count} 件の待機中のシェルコマンドは実行されません。`;
  },
  'queue.queueFailed': 'メッセージをキューに追加できませんでした',
  'queue.attachmentCleanupFailed':
    'アップロードした添付ファイルの破棄に失敗しました',
  'queue.deleteFailed': 'メッセージをキューから移動できませんでした',
  'queue.editFailed': 'キュー内のメッセージの編集に失敗しました',
  'queue.insertFailed': 'キュー内のメッセージの挿入に失敗しました',
  'queue.insertTip': '現在のターンに挿入',
  'queue.insertCommandDisabled':
    'ターンの途中にコマンドを挿入することはできません',
  'queue.sendNow': '今すぐ送信',
  'queue.sendingNow': '送信中...',
  'queue.sendNowPending':
    '今すぐ送信をリクエストしました — 現在のステップが受け取れる状態になるのを待っています。',
  'queue.sendAll': '今すぐすべて送信',
  'queue.thisTurn': 'このターン',
  'queue.midTurnCount': (v) => `${v?.count} 件がこのターンで待機中`,
  'queue.sendNowTip':
    'キュー内のメッセージを今すぐ送信します。現在の応答やツールが中断される場合があります。対象となるシェルコマンドはバックグラウンドで実行を継続します。',
  'queue.sendNowFailed': 'キュー内のメッセージを今すぐ送信できませんでした',
  'queue.dragToReorder': 'ドラッグして並べ替え',
  'queue.reorderFailed': 'キュー内のメッセージの順序を変更できませんでした',
  'queue.footer': '↑ でキュー内の最新メッセージを編集 · Esc でキューをクリア',
  'queue.imageCount': (v) => `(+${v?.count ?? 0} 画像)`,
  'queue.fileCount': (v) => `(+${v?.count ?? 0} ファイル)`,
  'queue.more': (v) => `... (+${v?.count ?? 0} 件)`,
  'help.builtIn': '組み込みコマンド',
  'help.commandCount': (v) => `${v?.count ?? 0} コマンド`,
  'help.commandMeta.builtIn': '組み込み',
  'help.commandMeta.custom': 'カスタム',
  'help.commandMeta.subcommands': (v) => `${v?.count ?? 0} サブコマンド`,
  'help.commandsIntro': '組み込みコマンドを参照:',
  'help.customGroup': 'カスタム、スキル、プラグイン、MCP',
  'help.customIntro': 'カスタム、スキル、プラグイン、MCP コマンドを参照:',
  'help.empty': '現在利用可能なコマンドはありません。',
  'help.emptyCustom': '現在利用可能なカスタムコマンドはありません。',
  'help.footer':
    'Tab/Shift+Tab でタブ切り替え · ↑/↓ または PgUp/PgDn でスクロール · Esc で閉じる',
  'help.intro':
    'Qwen Code はコードベースを理解し、あなたの許可を得て編集を行い、ターミナルから直接コマンドを実行します。',
  'help.section.shortcuts': 'ショートカット',
  'help.search': 'コマンドを検索',
  'help.shortcut.addContext': 'ファイルやフォルダーをコンテキストとして追加',
  'help.shortcut.altWords': '単語単位で移動',
  'help.shortcut.clear': '画面をクリア',
  'help.shortcut.commandMenu': 'コマンドメニューを開く',
  'help.shortcut.completion': '補完を確定するかヘルプタブを切り替え',
  'help.shortcut.history':
    'プロンプト履歴を順に切り替える、またはリストをスクロール',
  'help.shortcut.searchHistory': 'プロンプト履歴を検索',
  'help.shortcut.newline': '改行を挿入',
  'help.shortcut.pasteImages': '画像を貼り付け',
  'help.shortcut.shell': 'シェルコマンドを実行',
  'help.shortcut.togglePanel': 'このパネルを表示/非表示',
  'help.shortcut.retry': '最後のリクエストを再試行',
  'retry.hint': 'Ctrl+Y を押すかクリックして再試行',
  'retry.none': '再試行する失敗したリクエストはありません。',
  'system.taskNotification': 'タスク通知',
  'background.result': 'バックグラウンドの結果',
  'background.agent': 'バックグラウンドエージェント',
  'background.running': 'バックグラウンドタスク実行中',
  'background.task': 'バックグラウンドタスク',
  'background.peer': 'セッション間メッセージ',
  'background.details': '詳細を表示',
  'background.processing': (v) => `処理中 ${v?.label ?? ''} 件の結果`,
  'background.peerFrom': (v) => `別のセッションから (${v?.who ?? ''})`,
  'background.peerController': (v) => `コントローラー (${v?.who ?? ''})`,
  'background.peerProcess': (v) => `プロセス (${v?.who ?? ''})`,
  'background.source': 'ソース',
  'background.pending': '処理待ち',
  'background.pendingCompact': '保留中',
  'background.rounds.shell': (v) =>
    `${v?.count ?? 0} バックグラウンドシェルのラウンド`,
  'background.rounds.monitor': (v) => `${v?.count ?? 0} 回のモニターラウンド`,
  'background.rounds.agent': (v) =>
    `${v?.count ?? 0} バックグラウンドエージェントのラウンド`,
  'background.rounds.workflow': (v) =>
    `${v?.count ?? 0} バックグラウンドワークフローのラウンド`,
  'background.rounds.generic': (v) =>
    `${v?.count ?? 0} バックグラウンドラウンド`,
  'background.rounds.expand': 'バックグラウンドのラウンドを展開',
  'background.rounds.collapse': 'バックグラウンドラウンドを折りたたむ',
  'system.taskCompleted': 'バックグラウンドタスクが完了しました',
  'system.taskFailed': 'バックグラウンドタスクが失敗しました',
  'system.taskCancelled': 'バックグラウンドタスクをキャンセルしました',
  'notification.shell.completed': (v) =>
    `バックグラウンドシェル "${v?.command ?? ''}" が完了しました。`,
  'notification.shell.failed': (v) =>
    `バックグラウンドシェル "${v?.command ?? ''}" が失敗しました。`,
  'notification.shell.cancelled': (v) =>
    `バックグラウンドシェル "${v?.command ?? ''}" がキャンセルされました。`,
  'notification.monitor.completed': (v) =>
    `モニター "${v?.description ?? ''}" が完了しました。(${v?.events ?? 0} 件のイベント${v?.droppedLines ? `, ${v.droppedLines} 行がスロットリングにより破棄されました` : ''})`,
  'notification.monitor.failed': (v) =>
    `モニター "${v?.description ?? ''}" が失敗しました。(${v?.events ?? 0} 件のイベント${v?.droppedLines ? `, ${v.droppedLines} 行がスロットリングにより破棄されました` : ''})`,
  'notification.monitor.cancelled': (v) =>
    `モニター "${v?.description ?? ''}" がキャンセルされました。(${v?.events ?? 0} 件のイベント${v?.droppedLines ? `, ${v.droppedLines} 行がスロットリングにより破棄されました` : ''})`,
  'notification.agent.completed': (v) =>
    `バックグラウンドエージェント "${v?.description ?? ''}" が完了しました。`,
  'notification.agent.failed': (v) =>
    `バックグラウンドエージェント "${v?.description ?? ''}" が失敗しました。`,
  'notification.agent.cancelled': (v) =>
    `バックグラウンドエージェント "${v?.description ?? ''}" がキャンセルされました。`,
  'branch.failed': 'セッションの分岐に失敗しました。',
  'branch.openFailed': '分岐を作成しました。セッション一覧から開いてください。',
  'branch.stale':
    'この応答は現在の履歴パス上にありません。会話履歴を更新しました。',
  'branch.staleRefreshFailed':
    'この応答は現在の履歴パス上になく、会話履歴を更新できませんでした。再試行してください。',
  'branch.staleUnsupported':
    'この応答は現在の履歴パス上にありません。現在のセッションでは、この地点からの分岐はサポートされていません。',
  'branch.success': (v) =>
    `セッションをコピーしました。新しいセッション名: "${v?.['name'] ?? ''}"。新しいセッションに切り替えました。`,
  'branch.dialog.title': 'ブランチセッション',
  'branch.dialog.current.title': '現在のワークスペース',
  'branch.dialog.current.description':
    '会話をコピーして、現在のチェックアウトを引き続き使用します。',
  'branch.dialog.worktree.title': '新しいワークツリー',
  'branch.dialog.worktree.description':
    '現在の Git HEAD から分離されたチェックアウトを作成します。ファイルがこの応答時点の状態に復元されることはありません。',
  'branch.dialog.cancel': 'キャンセル',
  'branch.dialog.confirm': 'ブランチ',
  'branch.dialog.creating': '作成中…',
  'branch.worktreeActivationFailed':
    '分岐セッションを作成しましたが、その worktree を自動的に開けませんでした。セッション一覧から開き直してください。',
  'fork.empty': '指示を指定してください。使い方: /fork <directive>',
  'fork.failed': (v) => `フォークの起動に失敗しました: ${v?.reason ?? ''}`,
  'fork.notStarted': 'バックグラウンドエージェントは起動されませんでした。',
  'fork.started': (v) =>
    `バックグラウンドエージェントを開始しました: "${v?.['name'] ?? ''}"。バックグラウンドタスクで進捗を確認できます。`,
  'command.hidden': 'このコマンドは使用できません。',
  'help.shortcut.approvals': '承認モードを順に切り替える',
  'help.shortcut.cancel': 'ダイアログを閉じるか操作をキャンセル',
  'bug.failed': 'バグ報告用のシステム情報の読み込みに失敗しました。',
  'bug.popupBlocked':
    'ポップアップがブロックされました — ポップアップを許可して再試行してください。',
  'bug.submitted': 'バグ報告を新しいタブで開きました。',
  'clear.blocked':
    'ストリーミング中はクリアできません — 先にキャンセルしてください (Esc)。',
  'error.unknown': '不明なエラー',
  'error.modelStreamInterrupted':
    'モデルの応答ストリームが中断されました。再試行してください。',
  'error.loopDetected':
    'モデルがツールの使用中に行き詰まったか、安全上の上限に達したため、このターンを停止しました。セッションは引き続き開いています。続行するには、より具体的な指示をお試しください。',
  'error.loopDetected.explicitCap': (vars) =>
    `このターンは次の上限に達しました ${vars?.limit}ツール呼び出し回数の上限(model.maxToolCallsPerTurn で設定)に達したため、停止しました。セッションは引き続き開いています—設定で上限を引き上げるか、新しい指示を送信して続行してください。`,
  'error.loopDetected.providerDuplicateId':
    'モデルサービスがすでに実行済みのツール呼び出しを送信したため、再実行せずにこのターンを停止しました。セッションは引き続き開いています。続行するには新しいメッセージを送信してください。',
  'shell.command': 'シェルコマンド',
  'managed.shell.unavailable':
    'このセッションではシェルコマンドを使用できません。',
  'managed.shell.idle':
    'シェルコマンドを実行する前に、このセッションがアイドル状態になるまで待ってください。',
  'managed.shell.textOnly': '添付ファイルなしでコマンドを入力してください。',
  'shell.result.timedOut': 'タイムアウトしました',
  'shell.result.notices': '通知',
  'shell.result.truncated': '出力プレビューを省略しました',
  'shell.result.outputFiles': '出力ファイル',
  'shell.result.output': '出力',
  'shell.result.command': 'コマンド',
  'shell.result.copy': 'コマンドをコピー',
  'shell.result.details': '実行の詳細',
  'shell.result.directory': 'ディレクトリ',
  'shell.result.timeout': 'タイムアウト',
  'shell.result.timeoutMs': (v) => `${v?.milliseconds} ms`,
  'shell.result.defaultTimeout': 'デフォルトを使用',
  'shell.result.exitCode': '終了コード',
  'shell.result.signal': 'シグナル',
  'shell.result.pending': '保留中',
  'shell.result.elapsed': '経過時間',
  'shell.result.lines': '出力行数',
  'shell.result.bytes': '出力バイト数',
  'shell.result.running': '実行中',
  'shell.result.completed': '完了済み',
  'shell.result.success': '成功',
  'shell.result.cancelled': 'キャンセル済み',
  'shell.result.waiting': '出力を待っています…',
  'shell.result.empty': '出力なし',
  'shell.result.unavailable': 'このツール呼び出しの出力は利用できません。',
  'shell.result.exited': (v) => `終了コード ${v?.code}`,
  'shell.wait.title': '待機',
  'shell.wait.planned': '予定時間',
  'shell.wait.actual': '実際の時間',
  'shell.card.aborted': '中止されました',
  'shell.card.timedOut': 'タイムアウトしました',
  'shell.card.failed': '失敗',
  'shell.card.exitCode': (v) => `exit ${v?.code}`,
  'shell.card.rerun': '再実行',
  'shell.card.edit': 'コマンドを編集',
  'shell.card.stop': '停止',
  'shell.card.openTerminal': 'ターミナルで開く',
  'shell.card.expand': 'すべて表示',
  'shell.card.collapse': '表示を減らす',
  'shell.card.copyOutput': '出力をコピー',
  'turnCalls.open': 'ツール呼び出しを表示',
  'turnCalls.title': 'ツール呼び出し',
  'turnCalls.count': (v) => `${v?.count ?? 0}ツール呼び出し`,
  'turnCalls.tool': 'ツール呼び出し',
  'turnCalls.elapsed': (v) => `経過時間: ${v?.duration ?? ''}`,
  'turnCalls.startedAt': (v) => `開始時刻: ${v?.time ?? ''}`,
  'turnCalls.endedAt': (v) => `終了時刻: ${v?.time ?? ''}`,
  'turnCalls.empty': 'このターンのツール呼び出し記録はありません',
  'turnCalls.arguments': '引数',
  'turnCalls.result': '結果',
  'turnCalls.other': 'その他',
  'turnCalls.completed': '完了済み',
  'turnCalls.unknown': '不明なステータス',
  'turnCalls.loading': 'このターンの呼び出しレコードを読み込み中…',
  'turnCalls.loadError':
    'このターンの呼び出し記録をすべて読み込めませんでした。',
  'turnCalls.indexError': 'プロンプト一覧を更新できませんでした。',
  'turnCalls.unresolved':
    'セッション履歴でこのプロンプトが見つかりませんでした。更新してみてください。',
  'turnCalls.running': '実行中',
  'turnCalls.pending': '保留中',
  'turnCalls.cancelled': 'キャンセル済み',
  'turnCalls.filter': 'ツール種別でフィルター',
  'turnCalls.prompt': 'プロンプト',
  'turnCalls.refresh': '更新',
  'turnCalls.all': 'すべてのツール',
  'help.subcommands': 'サブコマンド',
  'help.tab.commands': '組み込みコマンド',
  'help.tab.custom': 'カスタムコマンド',
  'help.tab.general': 'ショートカット',
  'help.title': 'ヘルプ',
  'slash.category.custom': 'カスタムコマンド',
  'slash.category.skill': 'スキルコマンド',
  'slash.category.system': 'システムコマンド',
  'language.changed': (v) => `UI 言語を変更しました: ${v?.language ?? ''}`,
  'language.current': (v) => `現在の UI 言語: ${v?.language ?? ''}`,
  'language.invalid': `言語が不正です。利用可能: ${WEB_SHELL_LANGUAGES.join(', ')}`,
  'language.options': '利用可能なオプション:',
  'language.set': 'UI 言語を設定',
  'language.outputBusy':
    'セッションが処理中の間は出力言語を変更できません。アイドル状態になってから再試行してください。',
  'language.outputGoalBlocked':
    'Goal がこのセッションを所有している間、またはその状態を読み込み中の間は、出力言語を変更できません。',
  'language.refreshFailed':
    'UI 言語を保存しましたが、完全には適用できませんでした。',
  'language.usage': `使い方: /language ui [${WEB_SHELL_LANGUAGES.join('|')}] [--project|--global] | output <language>`,
  'localCommand.noSession':
    'まだアクティブなセッションがありません。このコマンドを使用する前に最初のメッセージを送信してください。',
  'localCommand.diffNoWorkspace':
    '変更を表示できるワークスペースがまだありません。',
  'localCommand.logNoWorkspace':
    '履歴を表示できるワークスペースがまだありません。',
  'localCommand.prsNoWorkspace':
    'プルリクエストを表示できるワークスペースがまだありません。',
  'localCommand.prsUnsupported':
    'このデーモンはプルリクエストの一覧表示に対応していません。',
  'prCommand.usage':
    '使い方: /pr [number|url|~number|unbind <number|url>|depends <delivery-url> (<upstream-url> [--if-empty]|clear)]',
  'prCommand.noneBound': 'このセッションに紐付けられた PR はありません。',
  'prCommand.boundList': (v) => `紐付け済み PR: ${v?.list ?? ''}`,
  'prCommand.invalidRef':
    'PR の参照が不正です。使用法: /pr [number|url|~number|unbind <number|url>|depends <delivery-url> (<upstream-url> [--if-empty]|clear)]',
  'prCommand.resolveFailed': (v) =>
    `PR を解決できませんでした: PR #${v?.number ?? ''} gh 経由。代わりに完全な PR URL を指定してください。`,
  'prCommand.ghUnavailable':
    'GitHub CLI (gh) が利用できないか、タイムアウトしました。完全なPR URLを指定すると、CLIなしで紐付けできます。',
  'prCommand.bound': (v) =>
    `紐付け済み PR #${v?.number ?? ''} このセッションへ: ${v?.url ?? ''}`,
  'prCommand.alreadyBound': (v) =>
    `PR #${v?.number ?? ''} はすでにこのセッションにバインドされています: ${v?.url ?? ''}`,
  'prCommand.bindFailed': (v) =>
    `PR のバインドに失敗しました: #${v?.number ?? ''}.`,
  'prCommand.bindFailedWithMessage': (v) =>
    `PR のバインドに失敗しました: #${v?.number ?? ''}: ${v?.message ?? ''}`,
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'prCommand.unbound': (v) =>
          `このセッションから PR #${v?.number ?? ''} の紐付けを解除しました: ${v?.url ?? ''}`,
        'prCommand.notBound': (v) =>
          `PR #${v?.number ?? ''} はこのセッションに紐付けられていません。`,
        'prCommand.urlMismatch': (v) =>
          `PR #${v?.number ?? ''} はこのセッションで別の URL に紐付けられています: ${v?.url ?? ''}`,
        'prCommand.unbindFailed': (v) => `PR #${v?.number ?? ''}.`,
        'prCommand.unbindFailedWithMessage': (v) =>
          `PR #${v?.number ?? ''}: ${v?.message ?? ''}`,
        'prCommand.unbindUnsupported':
          'このデーモンはプルリクエストの紐付け解除に対応していません。',
      }),
  'prCommand.readFailed':
    'このセッションの PR の紐付けを読み取れませんでした。',
  'prCommand.attachmentsUnsupported':
    '/pr の前に添付ファイルを削除してください。',
  'local.agents': 'サブエージェントを管理',
  'local.bug': 'バグを報告',
  'local.compress': 'コンテキストを要約に圧縮します',
  'local.compressFast': 'AI を使わない高速なコンテキスト圧縮',
  'local.config': 'ドットパスキーで任意の設定を取得または変更',
  'local.diff': 'HEAD と比較したワーキングツリーの変更統計を表示',
  'local.log': 'ワークスペースのコミット履歴を表示',
  'local.prs': 'ワークスペースのオープン中の GitHub プルリクエストを表示',
  'local.directory': 'ワークスペースのディレクトリを管理',
  'local.docs': 'Qwen Code の完全なドキュメントを開く',
  'local.doctor': 'インストールと環境の診断を実行する',
  'local.dream': '管理対象の自動メモリトピックファイルを統合',
  'local.effort': '対応モデルの推論の強度を設定',
  'local.export': '現在のセッション履歴をファイルにエクスポート',
  'local.forget': '管理対象の自動メモリから一致するエントリを削除',
  'local.pr': 'GitHub のプルリクエストをこのセッションにバインドします',
  'local.hooks': 'Qwen Code フックを管理',
  'local.importConfig': 'Claude の設定から MCP サーバーをインポート',
  'local.init': 'プロジェクトを分析して QWEN.md ファイルを作成する',
  'local.insight': 'チャット履歴からプログラミングのインサイトを生成',
  'local.lsp': 'LSP サーバーの状態を表示',
  'local.remember': '永続的なメモリをメモリシステムに保存します',
  'local.summary': 'プロジェクトのサマリーファイルを生成',
  'local.workflows':
    'ワークフローの実行を一覧表示、または実行中のワークフローを協調的に一時停止/再開します',
  'skilldesc.autofixPr':
    'プルリクエストを監視し、CI、レビューのフィードバック、コンフリクトを修正します',
  'skilldesc.batch': '多数のファイルに対する一括操作を並列で実行する',
  'skilldesc.dataviz': 'グラフとデータ可視化のデザインガイド',
  'skilldesc.extensionCreator':
    'Qwen Code 拡張機能の作成、テスト、カスタマイズ',
  'skilldesc.goalDraft': '曖昧な意図を検証可能な /goal の目標に変える',
  'skilldesc.loop':
    'スケジュールまたはセルフペースのウェイクアップでプロンプトを実行する',
  'skilldesc.qcHelper': 'Qwen Code の使い方に関する質問に回答します',
  'skilldesc.review':
    '変更されたコードをバグ、セキュリティ、品質の観点でレビュー',
  'skilldesc.simplify': '最近の変更を整理して再利用しやすくシンプルにします',
  'skilldesc.stuck': 'フリーズまたは低速な Qwen Code セッションを診断',
  'skilldesc.agentReproduceAlign':
    '移植された Codex/Claude Code の機能を元の仕様と一致させる',
  'skilldesc.agentReproduceFeature': 'Codex/Claude Code の既存機能を再現',
  'skilldesc.autofix':
    'ローカルの変更を確認して修正するか、リポジトリの Autofix ワークフローを実行してください',
  'skilldesc.bugfix': 'GitHub issue のバグを再現優先で修正',
  'skilldesc.codegraph': 'グラフとベクトルインデックスでコードベースを分析する',
  'skilldesc.createIssue': 'アイデアから GitHub Issue を下書きして送信',
  'skilldesc.docsAuditAndRefresh': 'コードベースと照合して docs/ を監査・更新',
  'skilldesc.docsUpdateFromDiff':
    'ローカルの git diff から公式ドキュメントを更新',
  'skilldesc.e2eTesting': 'Qwen Code CLI のエンドツーエンドテストを実行する',
  'skilldesc.featDev': '本格的な機能のエンドツーエンドワークフロー',
  'skilldesc.memoryLeakDebug':
    'ヒープスナップショットで CLI のメモリリークを診断',
  'skilldesc.preparePr': 'ブランチから GitHub PR のタイトルと本文を作成する',
  'skilldesc.qwenCodeClaw': 'Qwen Code をコード理解エージェントとして使う',
  'skilldesc.structuredDebugging': '難解なバグに対する仮説駆動型メソッド',
  'skilldesc.terminalCapture':
    'ターミナル UI のスクリーンショットテストを自動化',
  'skilldesc.tmuxRealUserTesting': 'tmux による実ユーザーテスト、ログを保存',
  'skilldesc.triage': 'Qwen Code の issue と PR をトリアージしてレビューする',
  'local.approvalMode': '承認モードを変更',
  'local.auth': 'LLM プロバイダーを接続',
  'auth.title': 'プロバイダーを接続',
  'auth.connectModel': 'モデルを接続',
  'auth.required': 'メッセージを送信する前にモデルを接続してください。',
  'auth.saved': 'モデル設定を保存しました。',
  'auth.step.group': '種類',
  'auth.step.authorization': '認可',
  'auth.step.provider': 'プロバイダー',
  'auth.step.protocol': 'プロトコル',
  'auth.step.api': 'API',
  'auth.step.baseUrl': 'ベース URL',
  'auth.step.apiKey': 'API キー',
  'auth.step.models': 'モデル ID',
  'auth.step.advanced': '詳細設定',
  'auth.format': 'API 形式',
  'auth.optionalAdvanced': '詳細設定（任意）',
  'auth.reviewConfig': '設定を確認',
  'auth.protocol.openai': 'OpenAI-compatible',
  'auth.protocol.openaiDesc': '標準の OpenAI API 形式 (最も一般的)',
  'auth.protocol.anthropic': 'Anthropic-compatible',
  'auth.protocol.anthropicDesc': 'Anthropic Messages API 形式',
  'auth.protocol.gemini': 'Gemini-compatible',
  'auth.protocol.geminiDesc': 'Google Gemini API 形式',
  'auth.api.chatCompletions': 'Chat Completions',
  'auth.api.responses': 'レスポンス',
  'auth.apiKeyRequired': 'API キーを空にすることはできません。',
  'auth.baseUrlInvalid':
    '認証情報を含まない有効な HTTP または HTTPS URL を入力してください。',
  'auth.baseUrlPrompt':
    'このプロトコルの API エンドポイントを入力してください。',
  'auth.baseUrlRequired': 'ベース URL は空にできません。',
  'auth.documentation': 'ドキュメント',
  'auth.modelsRequired': 'モデル ID は空にできません。',
  'auth.review': 'レビュー',
  'auth.reviewText': '保存する前に、接続とモデルの設定を確認してください。',
  'auth.save': '保存',
  'auth.saving': '保存中...',
  'auth.termsTitle': '利用規約とプライバシーに関する通知',
  'auth.continue': '続行',
  'auth.modelsPrompt': (v) =>
    `モデル ID をカンマで区切って入力してください。例: ${v?.modelIds ?? ''}`,
  'auth.advanced.prompt': '任意: 生成の詳細設定を行います。',
  'auth.advanced.thinking': '思考を有効化',
  'auth.advanced.thinkingDesc':
    '拡張推論を有効にします。オフにするとモデルのデフォルトを使用します。',
  'auth.advanced.modality': 'モダリティを有効化',
  'auth.advanced.modalityDesc':
    'マルチモーダル入力機能（画像、動画など）を有効にします。',
  'auth.advanced.modalityImage': '画像',
  'auth.advanced.modalityVideo': '動画',
  'auth.advanced.modalityAudio': '音声',
  'auth.advanced.modalityPdf': 'PDF',
  'auth.advanced.contextWindow': 'コンテキストウィンドウ',
  'auth.advanced.contextDesc':
    'コンテキストウィンドウの容量（トークン数）。空欄の場合はモデル ID から上限を推定します。',
  'auth.advanced.contextPlaceholder': 'コンテキストウィンドウ（任意）',
  'auth.advanced.maxTokens': '最大出力トークン数',
  'auth.advanced.maxTokensDesc':
    '1 回の応答あたりの最大トークン数。空欄の場合はモデル ID から上限を推定します。',
  'auth.advanced.tokenLimitInvalid': (v) =>
    `${v?.field ?? 'トークン上限'} は 1 から 10,000,000 までの整数である必要があります。`,
  'auth.advanced.modalitiesRequired':
    '入力タイプを 1 つ以上選択するか、モダリティをオフにしてください。',
  'auth.advanced.defaults': 'モデルのデフォルトを使用',
  'auth.apiKeySet': '設定済み (非表示)',
  'local.btw':
    'メインの会話に影響を与えずにちょっとした質問ができます。使い方: /btw <質問>',
  'btw.empty': '質問を指定してください。使い方: /btw <your question>',
  'btw.side.empty': '質問を指定してください。使い方: /btw side <your question>',
  'btw.emptyAnswer': '応答を受信できませんでした。',
  'btw.failed': 'btw の質問への回答に失敗しました',
  'btw.answering': '+ 回答中...',
  'btw.shortcuts.pending': 'Escape、Ctrl+C、または Ctrl+D でキャンセル',
  'btw.shortcuts.done': 'Space、Enter、または Escape で閉じる',
  'local.clear':
    'コンテキストを空にして新しいセッションを開始します。前のセッションはディスクに残ります (/resume で再開可能)',
  'local.context':
    'コンテキストウィンドウの使用状況の内訳を表示します。項目ごとの内訳は "/context detail" を使用してください。',
  'local.copy': '最後の出力またはスニペットをコピー',
  'local.delete': 'セッションを完全に削除',
  'local.release': '実行中のセッションを解放',
  'local.rewind': '現在の会話を巻き戻す',
  'local.branch': '現在の会話を新しいセッションにフォークする',
  'local.fork': 'この会話からバックグラウンドエージェントを開始',
  'local.help': 'ヘルプとコマンドを表示',
  'local.language': 'UI 言語を変更',
  'local.mcp': 'MCP サーバーを管理',
  'local.memory': 'メモリを管理',
  'local.model': 'モデルを切り替えるか高速モデルを設定',
  'local.new': '新しい会話を開始',
  'local.plan': 'プランモードに入る',
  'local.goal': '目標を設定し、達成するまで作業を続ける',
  'local.recap': 'セッションの要約を生成',
  'recap.label': '要約',
  'recap.title': '前回のターンの要約',
  'recap.lastTurn': '最新のターン開始',
  'recap.dismiss': '要約を閉じる',
  'recap.regenerate': '要約を再生成',
  'recap.loading': '要約を生成中...',
  'recap.empty': '要約を作成するのに十分な会話コンテキストがまだありません。',
  'recap.failed': '要約の生成に失敗しました',
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'recap.unavailable': '要約はありません。',
        'recap.goal': '目標（リクエスト）',
        'recap.done': '完了済み',
        'recap.blocked': 'ブロッカー',
        'recap.next': '次のステップ',
        'recap.request': 'リクエストを表示',
        'recap.answer': '回答を表示',
        'recap.draft': '次のステップを下書き',
        'recap.sourceMissing':
          'ソースは利用できなくなりました。/recap を再度実行してください。',
        'recap.draftBlocked':
          '下書きは変更されていません。ソースを確認し、メッセージボックスを空にしてください。',
      }),
  'rewind.action': '巻き戻し',
  'rewind.confirm': '巻き戻しの確認',
  'rewind.empty':
    'このセッションで利用可能な巻き戻しスナップショットはありません。',
  'rewind.failed': (v) =>
    `セッションを巻き戻せませんでした: ${v?.reason ?? ''}`,
  'rewind.identityUnavailable':
    'このスナップショットには、巻き戻し先となるプロンプトの識別情報がありません。',
  'rewind.loading': '巻き戻しスナップショットを読み込み中...',
  'rewind.promptFallback': (v) => `プロンプト ${v?.id ?? ''}`,
  'rewind.rewinding': '巻き戻し中...',
  'rewind.subtitle': '会話のみを巻き戻します。ファイルは変更されません。',
  'rewind.title': '会話を巻き戻す',
  'rewind.turn': (v) => `プロンプト ${v?.turn ?? 0}`,
  'local.rename': '現在のセッション名を変更',
  'rename.empty':
    'セッション名を入力してください。例: /rename project debugging、または /rename --auto を使用してください。',
  'rename.success': (v) => `セッション名を変更しました: ${v?.['name'] ?? ''}`,
  'local.reset': '現在の会話をリセット',
  'local.resume': '以前のセッションを再開',
  'local.skills': '利用可能なスキルを表示',
  'local.stats': 'セッション統計を表示',
  'local.tasks': 'バックグラウンドタスクを表示',
  'local.status': 'バージョン情報を表示',
  'local.theme': 'テーマを変更',
  'local.settings': '設定の表示と編集',
  'local.schedule': 'スケジュールされたタスクを管理',
  'local.extensions':
    '拡張機能を管理します。使い方: /extensions manage|install <source>',
  'extensions.label': '拡張機能',
  'extensions.action.failed': (v) =>
    `拡張機能のアクションに失敗しました${v?.name ? ` 対象: "${v.name}"` : v?.source ? ` 参照元: "${v.source}"` : ''}: ${v?.error ?? '不明なエラー'}`,
  'extensions.commands.refreshFailed': '拡張コマンドを更新できませんでした。',
  'extensions.install.failed': (v) =>
    `拡張機能のインストールに失敗しました${v?.source ? ` 参照元: "${v.source}"` : ''}: ${v?.error ?? '不明なエラー'}`,
  'extensions.manage.agents': 'エージェント:',
  'extensions.manage.actions': '拡張機能のアクション',
  'extensions.manage.add': '追加',
  'extensions.manage.checkingUpdates': 'アップデートを確認しています...',
  'extensions.manage.checkUpdates': 'アップデートを確認',
  'extensions.manage.commands': 'コマンド:',
  'extensions.manage.contextFiles': 'コンテキストファイル:',
  'extensions.manage.count': (v) =>
    `${v?.count ?? 0} 件の拡張機能をインストール済み`,
  'extensions.manage.setting.disabled': '無効',
  'extensions.manage.setting.default': 'デフォルト',
  'extensions.manage.setting.enabled': '有効',
  'extensions.manage.setting.unknown': '利用不可',
  'extensions.manage.setting.unavailableDescription':
    'サービスがスコープ付きの Extension 設定を返しませんでした。qwen serve を再起動して再試行してください。',
  'extensions.manage.userSetting': 'グローバル設定',
  'extensions.manage.userSettingDescription':
    'ワークスペース側の設定で上書きされない限り、すべてのワークスペースに適用されます。',
  'extensions.manage.workspaceSetting': 'ワークスペース設定',
  'extensions.manage.workspaceSettingDescription':
    '現在のワークスペースにのみ適用されます。',
  'extensions.manage.disable': '拡張機能を無効化',
  'extensions.manage.disabled': (v) =>
    `拡張機能 "${v?.name ?? '拡張機能'}" を無効にしました。`,
  'extensions.manage.disabling': (v) =>
    `拡張機能を無効化: "${v?.name ?? '拡張機能'}"…`,
  'extensions.manage.inherited': (v) =>
    `拡張機能 "${v?.name ?? '拡張機能'}" はグローバル設定を使用するようになりました。`,
  'extensions.manage.inheriting': (v) =>
    `拡張機能をリセット中 "${v?.name ?? '拡張機能'}" をグローバル設定に…`,
  'extensions.manage.empty': '拡張機能はインストールされていません。',
  'extensions.manage.emptyAgents': 'この拡張機能にはエージェントがありません。',
  'extensions.manage.emptyCommands': 'この拡張機能にはコマンドがありません。',
  'extensions.manage.emptyContextFiles':
    'この拡張機能にはコンテキストファイルがありません。',
  'extensions.manage.emptyDescription':
    '拡張機能をインストールして、コマンド、スキル、エージェント、MCP サーバーを追加します。',
  'extensions.manage.emptyMcpServers':
    'この拡張機能には MCP サーバーがありません。',
  'extensions.manage.emptySkills': 'この拡張機能にはスキルがありません。',
  'extensions.manage.enable': '拡張機能を有効化',
  'extensions.manage.enabled': (v) =>
    `拡張機能 "${v?.name ?? '拡張機能'}" を有効にしました。`,
  'extensions.manage.enabling': (v) =>
    `拡張機能を有効化しています: "${v?.name ?? '拡張機能'}"…`,
  'extensions.manage.install': 'インストール',
  'extensions.manage.installDescription':
    'GitHub、Git、npm のソースを入力するか、拡張機能のアーカイブをアップロードしてください。',
  'extensions.manage.sourceTab': 'ソース',
  'extensions.manage.archiveTab': 'アーカイブ',
  'extensions.manage.archiveSelect':
    '.zip または .tar.gz アーカイブを選択してください。',
  'extensions.manage.archiveSelected': (v) =>
    `選択したアーカイブ: ${v?.name ?? '拡張機能アーカイブ'}`,
  'extensions.manage.archiveTooLarge':
    '拡張機能のアーカイブは 10 MB 以下にしてください。',
  'extensions.manage.archiveEmpty': '選択した Extension アーカイブは空です。',
  'extensions.manage.archiveInvalid':
    'ファイル名が有効で 255 バイト以内の .zip または .tar.gz 拡張機能アーカイブを選択してください。',
  'extensions.manage.installSelectPluginDescription': (v) =>
    `プラグインの選択元: "${v?.marketplace ?? 'このマーケットプレイス'}".`,
  'extensions.manage.installTitle': '拡張機能を追加',
  'extensions.manage.installType': 'インストールタイプ:',
  'extensions.manage.mcpServers': 'MCP サーバー:',
  'extensions.manage.marketplaceRoot': 'マーケットプレイスのルート',
  'extensions.manage.name': '名前:',
  'extensions.manage.notUpdatable': '更新不可',
  'extensions.manage.operationFailed': '拡張機能の操作に失敗しました。',
  'extensions.manage.noDescription': '説明なし',
  'extensions.manage.noMatches': '一致する拡張機能はありません。',
  'extensions.manage.origin': 'オリジン:',
  'extensions.manage.overview': '概要',
  'extensions.manage.path': 'パス:',
  'extensions.manage.queued': (v) =>
    `拡張機能のアクションをキューに追加しました: "${v?.name ?? '拡張機能'}".`,
  'extensions.manage.refreshFailed': (v) =>
    `拡張機能のアクションは成功しましたが、セッションの更新に失敗しました${v?.error ? `: ${v.error}` : '.'}`,
  'extensions.manage.restartRequired': '更新しました。再起動が必要です',
  'extensions.manage.search': '拡張機能を検索…',
  'extensions.manage.selectExtension': '拡張機能を選択',
  'extensions.manage.settings': '設定:',
  'extensions.manage.skills': 'スキル:',
  'extensions.manage.source': 'ソース:',
  'extensions.manage.sourcePlaceholder': 'https://github.com/owner/repository',
  'extensions.manage.status': 'ステータス:',
  'extensions.manage.status.disabled': '無効',
  'extensions.manage.status.enabled': '有効',
  'extensions.manage.title': '拡張機能を管理',
  'extensions.manage.unknownUpdate': '不明',
  'extensions.manage.uninstalled': (v) =>
    `拡張機能 "${v?.name ?? '拡張機能'}" をアンインストールしました。`,
  'extensions.manage.uninstalling': (v) =>
    `拡張機能をアンインストール中: "${v?.name ?? '拡張機能'}"…`,
  'extensions.manage.uninstallAction': '拡張機能をアンインストール',
  'extensions.manage.uninstallConfirm': (v) =>
    `拡張機能をアンインストール: "${v?.name ?? '拡張機能'}"?`,
  'extensions.manage.upToDate': '最新です',
  'extensions.manage.update': '拡張機能を更新',
  'extensions.manage.updateAvailable': 'アップデートがあります',
  'extensions.manage.updateError': 'アップデートの確認に失敗しました',
  'extensions.manage.updateComplete': '更新済み',
  'extensions.manage.updatedWithWarnings': '警告付きで更新しました',
  'extensions.manage.updateStatus': '更新ステータス:',
  'extensions.manage.updating': '更新中…',
  'extensions.manage.updatingExtension': (v) =>
    `拡張機能を更新中 "${v?.name ?? '拡張機能'}"…`,
  'extensions.manage.updated': (v) =>
    `拡張機能 "${v?.name ?? '拡張機能'}" を更新しました。`,
  'extensions.manage.updatedWithVersion': (v) =>
    `拡張機能 "${v?.name ?? '拡張機能'}" を更新しました: v${v?.version ?? ''}.`,
  'extensions.manage.version': 'バージョン:',
  'extensions.manage.viewDetails': '詳細を表示',
  'extensions.install.installed': (v) =>
    `拡張機能 "${v?.name ?? '拡張機能'}" をインストールしました。`,
  'extensions.install.installedWithVersion': (v) =>
    `拡張機能 "${v?.name ?? '拡張機能'}" v${v?.version ?? ''} インストール済み。`,
  'extensions.install.missingOptionValue': (v) =>
    `値が指定されていません: ${v?.option ?? 'option'}`,
  'extensions.install.requestFailed': '拡張機能のインストールに失敗しました',
  'extensions.install.started': (v) =>
    `拡張機能をインストール中: "${v?.source ?? ''}"...`,
  'extensions.install.unknownOption': (v) =>
    `不明なオプション ${v?.option ?? ''}`,
  'extensions.install.usage': '使い方: /extensions manage|install <source>',
  'extensions.install.waitForSession':
    '拡張機能をインストールする前にセッションの接続を待ってください。',
  'local.tools': '利用可能なツールを一覧表示します。使用法: /tools [desc]',
  'loadWarning.commands':
    'コマンド一覧の読み込みに失敗しました。スラッシュコマンドが不完全な場合があります。',
  'loadWarning.context':
    'セッションコンテキストの読み込みに失敗しました。現在のモードが正確でない場合があります。',
  'loadWarning.models':
    'モデル一覧の読み込みに失敗しました。一部のモデルの詳細は表示できない場合があります。',
  'mcp.action.auth': '認証',
  'mcp.action.authHint': 'デーモンによってまだ公開されていません',
  'mcp.action.authMessage': 'daemon serve はまだ MCP 認証を公開していません。',
  'mcp.action.clearAuth': '認証をクリア',
  'mcp.action.disable': '無効化',
  'mcp.action.done': (v) => `${v?.action ?? 'アクション'} が完了しました。`,
  'mcp.action.enable': '有効化',
  'mcp.action.enableMessage':
    'daemon serve はまだ MCP の有効化/無効化を公開していません。',
  'mcp.action.failed': (v) => `失敗: ${v?.error ?? ''}`,
  'mcp.action.running': (v) => `${v?.action ?? 'アクション'}...`,
  'mcp.action.reauth': '再認証',
  'mcp.action.approve': '承認',
  'mcp.actions': 'サーバーアクション',
  'mcp.annotation.destructive': '破壊的',
  'mcp.annotation.idempotent': '冪等',
  'mcp.annotation.openWorld': 'オープンワールド',
  'mcp.annotation.readOnly': '読み取り専用',
  'mcp.annotations': '注釈',
  'mcp.oauth.server': 'サーバー',
  'mcp.oauth.starting': (v) =>
    `MCP サーバーの OAuth 認証を開始しています: '${v?.['name'] ?? ''}'...`,
  'mcp.oauth.title': 'OAuth 認証',
  'mcp.oauth.timeout':
    '認証がタイムアウトしました。更新して状態を確認してください。',
  'mcp.oauth.authenticationFailed': '認証に失敗しました。',
  'mcp.oauth.statusFailed': '認証状態の確認に失敗しました。',
  'mcp.oauth.serverRemoved': '認証中に MCP サーバーが削除されました。',
  'mcp.clientBudget': (v) =>
    `${v?.count ?? 0}/${v?.budget ?? 0} クライアント · ${v?.mode ?? 'オフ'}`,
  'mcp.command': 'コマンド',
  'mcp.description': '説明:',
  'mcp.descriptionTitle': '説明',
  'mcp.basicInfo': '基本情報',
  'mcp.action.reconnect': '再接続',
  'mcp.action.edit': '編集',
  'mcp.reconnect.skipped': (v) =>
    `再接続が完了しませんでした: ${v?.reason ?? '不明な理由'}.`,
  'mcp.reconnect.authenticationRequired': '再接続するには認証が必要です。',
  'mcp.action.restart': '再起動',
  'mcp.action.tools': 'ツールを表示',
  'mcp.action.toolsHint': 'Enter で確認',
  'mcp.empty': 'MCP サーバーは未設定です。',
  'mcp.emptyDescription': 'MCP サーバーを追加すると、ここで管理できます。',
  'mcp.emptyTools': 'ツールは検出されませんでした。',
  'mcp.expand': 'MCP サーバーを展開',
  'mcp.collapse': 'MCP サーバーを折りたたむ',
  'mcp.inputSchema': '入力スキーマ',
  'mcp.loadingStatus': 'MCP ステータスを読み込み中...',
  'mcp.loadingTools': 'ツールを読み込み中...',
  'mcp.name': '名前',
  'mcp.noDescription': '説明なし',
  'mcp.noMatches': '一致する MCP サーバーはありません。',
  'mcp.add.button': '追加',
  'mcp.add.adding': 'MCP サーバーを追加中…',
  'mcp.add.title': 'MCP サーバーを追加',
  'mcp.add.description':
    '名前と設定を指定して MCP サーバーをこのワークスペースに保存します。',
  'mcp.add.name': '名前',
  'mcp.add.serverDescription': '説明',
  'mcp.add.serverDescriptionPlaceholder': 'この MCP サーバーを説明',
  'mcp.add.scope': '場所',
  'mcp.add.scope.global': 'グローバル',
  'mcp.add.nameRequired': 'MCP サーバー名を入力してください。',
  'mcp.add.config': '設定 (JSON)',
  'mcp.add.configInvalid': '設定は JSON オブジェクトである必要があります。',
  'mcp.add.done': (v) => `追加しました ${v?.name ?? 'MCP サーバー'}.`,
  'mcp.edit.title': 'MCP サーバーを編集',
  'mcp.edit.description':
    '説明または設定を更新します。名前と場所は変更できません。',
  'mcp.edit.save': '変更を保存',
  'mcp.edit.saving': '変更を保存中…',
  'mcp.edit.done': (v) => `更新: ${v?.name ?? 'MCP サーバー'}.`,
  'mcp.edit.notFound': 'MCP サーバーは設定に存在しなくなりました。',
  'mcp.runtime.notUpdated':
    '設定を保存しましたが、現在のセッションは更新されませんでした。',
  'mcp.runtime.removeNotUpdated':
    '設定を削除しましたが、現在のセッションは更新されませんでした。',
  'mcp.discovery.empty': 'MCP サーバーが設定されていません。',
  'mcp.discovery.timeout':
    'MCP の検出に予想以上の時間がかかっています。更新して再確認してください。',
  'mcp.add.settingsUnavailable': 'ワークスペース設定は利用できません。',
  'mcp.action.remove': '削除',
  'mcp.remove.title': 'MCP サーバーを削除',
  'mcp.remove.description': (v) =>
    `削除する MCP サーバー “${v?.['name'] ?? ''}” をこのワークスペースから削除しますか?`,
  'mcp.remove.description.global': (v) =>
    `削除する MCP サーバー “${v?.['name'] ?? ''}” をグローバル設定から削除しますか?`,
  'mcp.remove.done': (v) => `削除しました ${v?.name ?? 'MCP サーバー'}.`,
  'mcp.remove.notWorkspace':
    'このMCPサーバーはワークスペース設定で定義されていません。',
  'mcp.source.all': 'すべて',
  'mcp.noSchema': '入力スキーマはありません。',
  'mcp.oauth.open': '認証ページを開く',
  'mcp.serverTool': 'サーバーツール',
  'mcp.servers': (v) => `${v?.count ?? 0} サーバー`,
  'mcp.configuredServers': '設定済みの MCP サーバー:',
  'mcp.fromExtension': (v) => `（取得元: ${v?.['name'] ?? ''})`,
  'mcp.extensionMcp': '拡張機能 MCP',
  'mcp.invalidReason': (v) => `無効: ${v?.reason ?? ''}`,
  'mcp.invalidReasonLabel': '理由:',
  'mcp.invalidToolHelp':
    'LLM がツールを使用するには、名前と説明の両方が必要です。',
  'mcp.invalidToolWarning': '警告: このツールは LLM から呼び出せません',
  'mcp.manageServers': 'MCP サーバーを管理',
  'mcp.viewDetails': '詳細を表示',
  'mcp.parameters': 'パラメータ:',
  'mcp.required': ' 件必須',
  'mcp.resources': 'リソース',
  'mcp.resourcesUnavailable': 'リソースの詳細は利用できません。',
  'mcp.noResources': 'リソースがありません。',
  'mcp.resourceCount': (v) => `${v?.count ?? 0} 件のリソース`,
  'mcp.promptCount': (v) => `${v?.count ?? 0} 件のプロンプト`,
  'mcp.resource.uriLabel': 'URI:',
  'mcp.resource.nameLabel': '名前:',
  'mcp.resource.mimeTypeLabel': 'MIME タイプ:',
  'mcp.resource.sizeLabel': 'サイズ:',
  'mcp.resource.bytes': (v) => `${v?.count ?? 0} バイト`,
  'mcp.scrollPosition': (v) => `${v?.current ?? 0}/${v?.total ?? 0}`,
  'mcp.shortcut.back': 'Esc で戻る',
  'mcp.shortcut.close': 'Esc で閉じる',
  'mcp.shortcut.selectBack': '↑↓ 移動 · Enter 選択 · Esc 戻る',
  'mcp.shortcut.selectClose': '↑↓ 移動 · Enter 選択 · Esc 閉じる',
  'mcp.settings': '設定',
  'mcp.extension': (v) => `拡張機能: ${v?.['name'] ?? ''}`,
  'mcp.starting': (v) =>
    `⏳ MCP サーバーを起動中 (${v?.count ?? 0} 初期化中)...`,
  'mcp.startingNote':
    '注意: 初回起動には時間がかかる場合があります。ツールの利用可否は自動的に更新されます。',
  'mcp.restartSkipped': (v) =>
    `スキップ ${v?.['name'] ?? ''}: ${v?.reason ?? ''}`,
  'mcp.restarted': (v) =>
    `再起動しました ${v?.['name'] ?? ''} 内: ${v?.duration ?? 0}ms`,
  'mcp.restartEntries': (v) =>
    `再起動しました ${v?.restarted ?? 0}/${v?.total ?? 0} ${v?.['name'] ?? ''} 件のエントリ${v?.failedReasons ? ` (失敗: ${v.failedReasons})` : ''}`,
  'mcp.source': 'ソース',
  'mcp.source.bundled': '組み込み',
  'mcp.source.extension': '拡張機能',
  'mcp.source.project': 'プロジェクトMCP (.mcp.json)',
  'mcp.source.workspace': 'ワークスペース設定',
  'mcp.source.user': 'グローバル設定',
  'mcp.status': 'ステータス',
  'mcp.status.blocked': 'ブロック済み',
  'mcp.status.authenticating': '認証中',
  'mcp.status.authenticationFailed': '認証に失敗しました',
  'mcp.status.needsAuthentication': '認証が必要',
  'mcp.status.needsApproval': '承認が必要',
  'mcp.status.rejected': '拒否済み',
  'mcp.status.connected': '接続済み',
  'mcp.status.standby': '待機中',
  'mcp.status.connecting': '接続中',
  'mcp.status.disconnected': '切断済み',
  'mcp.status.disconnectedTitle': '切断されました',
  'mcp.status.disabled': '無効',
  'mcp.status.ready': '準備完了',
  'mcp.status.starting':
    '起動しています... (初回の起動には時間がかかる場合があります)',
  'mcp.status.unknown': '不明',
  'mcp.tipDesc': 'サーバーとツールの説明を表示する',
  'mcp.tipNodesc': '説明を非表示にする',
  'mcp.tipSchema': 'ツールパラメータのスキーマを表示する',
  'mcp.tips': '💡 ヒント:',
  'mcp.toolCount': (v) => `${v?.count ?? 0}ツール`,
  'mcp.toolsCount': (v) => `${v?.count ?? 0} ツール`,
  'mcp.toolsLabel': 'ツール:',
  'mcp.title': 'MCP サーバー',
  'mcp.toolDetail': 'ツール詳細',
  'mcp.tools': 'ツール',
  'mcp.toolsForServer': (v) => `ツール対象: ${v?.name ?? 'サーバー'}`,
  'mcp.transport': 'トランスポートプロトコル',
  'mcp.use': '使用',
  'mcp.userMcp': 'グローバルMCP',
  'mcp.workingDirectory': '作業ディレクトリ',
  'goal.aborted': '目標を中止しました',
  'goal.blocked': '目標がブロックされました',
  'goal.usageLimited': '目標の使用が制限されました',
  'goal.paused': '目標を一時停止しました',
  'goal.achieved': '目標を達成しました',
  'goal.check': '目標チェック',
  'goal.cleared': '目標をクリアしました',
  'goal.failed': '目標を達成できませんでした',
  'goal.judge': '判定',
  'goal.label': '目標',
  'goal.expandDetails': '詳細を展開',
  'goal.collapseDetails': '詳細を折りたたむ',
  'goal.lastCheck': '最終チェック',
  'goal.notYetMet': '未達成',
  'goal.set': '目標を設定しました',
  'goal.statusActive': '/goal アクティブ',
  'goal.status.active': '進行中',
  'goal.status.paused': '一時停止中',
  'goal.status.blocked': 'ブロック済み',
  'goal.status.usage_limited': '使用量制限',
  'goal.status.complete': '完了',
  'goal.activity.idle': '待機中',
  'goal.activity.running': '作業中',
  'goal.activity.verifying': '検証中',
  'goal.edit': '目標を編集',
  'goal.pause': 'ゴールを一時停止',
  'goal.resume': '目標を再開',
  'goal.turn': (v) => `${v?.count ?? 0} ターン`,
  'goal.turnLabel': (v) => `ターン ${v?.count ?? 0}`,
  'goal.turns': (v) => `${v?.count ?? 0} ターン`,
  'goal.turnsOfBudget': (v) =>
    `${v?.count ?? 0} / ${v?.budget ?? 0} ${v?.budget === 1 ? 'ターン' : 'ターン'}`,
  'goal.activeOfBudget': (v) => `${v?.used ?? ''} / ${v?.budget ?? ''}`,
  'goal.tokens': (v) => `${v?.used ?? 0} トークン`,
  'goal.tokensOfBudget': (v) => `${v?.used ?? 0} / ${v?.budget ?? 0} トークン`,
  'goals.title': '目標',
  'goals.subtitle':
    'ゴールは、条件が満たされるまでセッションを稼働させ続けます。ここには現在読み込まれているセッションのみが表示されます — ゴールはセッションの実行中のみ進行します。',
  'goals.loading': '目標を読み込み中…',
  'goals.count': (v) => `${v?.count ?? 0} 件のアクティブなゴール`,
  'goals.empty':
    'アクティブな目標はありません。/goal <condition> で設定してください。',
  'goals.refresh': '更新',
  'goals.new': '新しい目標',
  'goals.workspace': 'ワークスペース',
  'goals.newHint':
    'ゴールは新しいセッションで開始され、条件が満たされるまで実行されます。ターン数や時間の上限を適用するには、チャットで /config model.goalMaxTurns=20 または /config model.goalMaxActiveMinutes=30 を実行してください。デーモンの再起動後に、それ以降に作成されるゴールに適用されます。',
  'goals.condition': '条件',
  'goals.conditionPlaceholder':
    '例: `npm test` が終了コード 0 で終了し、`npm run lint` が警告を報告しない（出力を貼り付ける）。テストファイルは変更しない。モデル向けの目安として、20 ターンで blocked として停止する',
  'goals.cancel': 'キャンセル',
  'goals.create': '目標を設定',
  'goals.creating': '開始しています…',
  'goals.saving': '保存中…',
  'goals.save': '保存',
  'goals.edit': '目標を編集',
  'goals.objective': '目的',
  'goals.clear': '目標をクリア',
  'goals.clearConfirm': (v) => `目標をクリア: "${v?.condition ?? ''}"?`,
  'goals.running': '作業中',
  'goals.idle': '待機中',
  'goals.dropped': (v) =>
    `${v?.count ?? 0} 件のセッションに到達できませんでした — 実行中のゴールはこのリストに含まれていません。`,
  'goals.workspacesSkipped': (v) =>
    `${v?.count ?? 0} 件のワークスペースは表示されません (信頼されていないかリモートです)。`,
  'goals.notYetEvaluated': '未評価',
  'goals.openSessionHint': 'この目標のセッションを開く',
  'goals.viewAll': 'すべての目標を表示',
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'goals.filterAll': 'すべて',
        'goals.filterActive': '進行中',
        'goals.attention': '要対応',
        'goals.search': '目標またはセッションを検索',
        'goals.allWorkspaces': 'すべてのワークスペース',
        'goals.sort': '目標の並べ替え',
        'goals.newest': '新しい順',
        'goals.budgetSort': '予算使用率が高い順',
        'goals.reset': '絞り込みをリセット',
        'goals.noMatches': '条件に一致する目標はありません。',
        'goals.confirmClear':
          '目標をクリアしますか？自律的な続行を停止し、会話は保持します。',
        'goals.confirmRenew': '再開すると、自律実行の予算枠を再度承認します。',
        'goals.renew': '承認して再開',
        'goals.details': '目標の詳細',
        'goals.blockedHint':
          'セッションを開いて問題を解決してから再開してください。',
        'goals.limitedHint': '再試行の前にセッションで原因を確認してください。',
        'goals.error.goalChanged':
          '目標が変更されました。確認してからやり直してください。',
      }),
  'goals.budget.turns': 'ターン数',
  'goals.budget.tokens': 'トークン',
  'goals.budget.time': 'アクティブ時間',
  'goals.error.emptyCondition': '目標の条件を入力してください。',
  'goals.error.clearKeyword': (v) =>
    `"${v?.word ?? ''}" は目標を設定するのではなくクリアします。目指す条件を記述してください。`,
  'goals.error.createFailed': 'ゴールを開始できませんでした',
  'goals.error.workspaceUnavailable':
    '選択したワークスペースは利用できないか、信頼されていません。',
  'goals.error.saveFailed': 'ゴールを保存できませんでした',
  'goals.error.goalUnavailable': 'このゴールは利用できなくなりました。',
  'goals.error.requiresObjective': (v) =>
    `/goal ${v?.keyword ?? 'set'} には目的の指定が必要です。`,
  'goals.error.invalidCommand': '/goal コマンドが不正です',
  'goals.error.goalsUnavailable': 'この画面ではゴールビューを利用できません。',
  'goals.error.attachmentsUnsupported':
    '/goal を使用する前に添付ファイルを削除してください。',
  'goals.error.editFailed': 'ゴールの編集に失敗しました',
  'goals.error.pauseFailed': 'ゴールを一時停止できませんでした',
  'goals.error.resumeFailed': 'ゴールを再開できませんでした',
  'goals.error.clearFailed': 'ゴールのクリアに失敗しました',
  'goals.error.controlBusy':
    '別のゴール制御がまだ実行中です。完了してから再試行してください。',
  'memory.add': '追加',
  'memory.add.desc': '永続メモリを書き込む',
  'memory.autoDream': (v) =>
    `Auto-dream: ${v?.status ?? '不明'} · ${v?.lastDream ?? 'なし'} · /dream で実行`,
  'memory.autoDreamUnsupported':
    'Auto-dream の設定は、まだ web-shell から利用できません。',
  'memory.autoFolder': '自動メモリフォルダを開く',
  'memory.autoMemory': (v) => `自動メモリ: ${v?.status ?? '不明'}`,
  'memory.autoMemoryUnsupported':
    '自動メモリの設定は、まだ web-shell から利用できません。',
  'memory.autoSkill': (v) => `自動スキル: ${v?.status ?? '不明'}`,
  'memory.autoSkillUnsupported':
    '自動スキル設定は、web-shell ではまだ利用できません。',
  'memory.chooseScope': 'メモリの保存先を選択',
  'memory.closed': 'メモリパネルを閉じました。',
  'memory.contentEmpty': 'メモリの内容が空です。',
  'memory.file': 'メモリファイル',
  'memory.fileOpen': 'メモリファイルを開きました。',
  'memory.fileTruncated':
    'メモリファイルの完全なテキストを取得できないため、編集は無効になっています。',
  'memory.files': 'メモリファイル',
  'memory.footer': 'Enter で確定 · Esc でキャンセル',
  'memory.footer.back': 'Esc で戻る',
  'memory.global': 'ユーザー',
  'memory.global.desc': 'グローバルのユーザーメモリファイルに保存しました',
  'memory.globalReadUnsupported':
    'グローバルメモリはバインドされたワークスペースの外部にあるため、現在のデーモンのファイル読み取りAPIではその内容を開けません。',
  'memory.loading': 'メモリを読み込み中...',
  'memory.loadingFile': 'メモリファイルを読み込み中...',
  'memory.lastDream': '5 時間前',
  'memory.menu': 'メモリ',
  'memory.never': 'なし',
  'memory.noFiles': 'メモリファイルが見つかりませんでした。',
  'memory.on': 'オン',
  'memory.openFolderUnsupported':
    '自動メモリフォルダーを web-shell から開く機能はまだ利用できません。',
  'memory.placeholder': (v) =>
    `書き込み ${v?.scope ?? 'memory'} の内容を入力...`,
  'memory.project': 'ワークスペース',
  'memory.project.desc': 'このワークスペースのメモリファイルに保存しました',
  'memory.refresh': '更新',
  'memory.refresh.desc': 'メモリファイル情報を再読み込み',
  'memory.refreshed': 'メモリを更新しました。',
  'memory.refreshFailed':
    'メモリを更新できませんでした。もう一度お試しください。',
  'memory.refreshSuperseded':
    '更新中にメモリが変更されました。もう一度お試しください。',
  'memory.save': 'メモリを保存',
  'memory.savedIn': (v) => `保存先 ${v?.path ?? ''}`,
  'memory.saved': (v) =>
    `${v?.scope ?? 'メモリ'} 保存済み: ${v?.bytes ?? 0} バイト -> ${v?.path ?? ''}`,
  'memory.saving': '保存中...',
  'memory.show': '表示',
  'memory.show.desc': '設定済みのメモリファイルを表示',
  'memory.status': 'ワークスペースとユーザーのメモリファイル',
  'memory.unknown': '不明',
  'memory.write': 'メモリの内容を書き込む',
  'mode.auto.notice':
    'Auto が有効になりました。安全なツール呼び出しは自動承認され、危険な操作はブロックまたは確認されます。Auto を終了するには、承認モードのメニューに他のモードがあれば、その中から選択してください。',
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'autoApproval.title': 'Auto 承認',
        'autoApproval.result.reviewing': '確認中',
        'autoApproval.result.approved': '承認済み',
        'autoApproval.result.blocked': 'ブロック済み',
        'autoApproval.result.fallback': '手動確認へ',
        'autoApproval.result.cancelled': 'キャンセル済み',
        'autoApproval.sourceLabel': '判定元',
        'autoApproval.source.policy': 'ポリシー',
        'autoApproval.source.allow-rule': '許可ルール',
        'autoApproval.source.classifier': '自動評価',
        'autoApproval.source.fallback': '手動フォールバック',
        'autoApproval.source.fast-path:shell': 'シェル高速パス',
        'autoApproval.source.fast-path:non-shell': 'ワークスペース高速パス',
        'autoApproval.source.blocked:destructive-command': '破壊的コマンド保護',
        'autoApproval.reasonLabel': '理由',
        'autoApproval.reason.classifier_blocked': '評価によりブロック',
        'autoApproval.reason.destructive_command': '破壊的なコマンド',
        'autoApproval.reason.safety_check': '安全性チェック',
        'autoApproval.reason.ask_rule': '確認ルール',
        'autoApproval.reason.plan_mode_floor': 'プランモード要件',
        'autoApproval.reason.org_ask_ceiling': '組織ポリシー',
        'autoApproval.reason.classifier_unavailable': '評価サービス利用不可',
        'autoApproval.reason.external_write': 'ワークスペース外への書き込み',
        'autoApproval.reason.external_read': 'ワークスペース外の読み込み',
        'autoApproval.reason.external_directory':
          'ワークスペース外のディレクトリ',
        'autoApproval.reason.classifier_blocked_retry':
          '以前ブロックされた操作の再試行',
        'autoApproval.reason.consecutive_block': '連続ブロック上限',
        'autoApproval.reason.consecutive_unavailable': '連続利用不可上限',
        'autoApproval.reason.total_denial': 'セッション拒否上限',
        'autoApproval.stage.fast': '高速',
        'autoApproval.stage.thinking': '思考',
        'autoApproval.stage.main': 'メインモデル',
        'autoApproval.stageStatus.running': '実行中',
        'autoApproval.stageStatus.completed': '完了',
        'autoApproval.stageStatus.unavailable': '利用不可',
        'autoApproval.stageStatus.cancelled': 'キャンセル済み',
        'autoApproval.duration': '所要時間',
        'autoApproval.stageDuration': 'ステージ所要時間',
        'autoApproval.model': 'モデル',
        'autoApproval.inputTokens': '入力トークン',
        'autoApproval.outputTokens': '出力トークン',
        'autoApproval.totalTokens': '合計トークン',
      }),
  'mode.footer': '（Enter で選択、Esc でキャンセル）',
  'mode.name.plan': 'プラン',
  'mode.name.default': 'デフォルト',
  'mode.name.auto-edit': 'auto-edit',
  'mode.name.yolo': 'yolo',
  'plan.toggle.on': '実行前に計画を立てる',
  'plan.toggle.off': (v) =>
    `計画中。実行するには ${v?.mode} 承認後。クリックしてプランニングを終了します。`,
  'toolName.exit_plan_mode': '計画の実行を確認',
  'plan.result.started': (v) =>
    `[サブセッション ${v?.id}](${v?.href}) で実行を開始しました。このセッションはプランモードのままです。`,
  'plan.result.unconfirmed': (v) =>
    `サブセッションの開始を確認できませんでした（${v?.reason}）。このセッションはプランモードのままです。再度承認を求める前に、実行中のサブセッションがないか確認してください。`,
  'approval.option.executePlan': (v) => `承認して実行 · ${v?.mode}`,
  'approval.option.executeHere': (v) => `このセッションで実行 · ${v?.mode}`,
  'approval.option.executeHereShort': 'このセッションで実行',
  'approval.planSubSessionFailed':
    'サブセッションの開始を確認できませんでした。ツールの結果を確認してから再試行してください。',
  'approval.option.executeInSubSession': (v) =>
    `新しいサブセッションで実行（計画のみ） · ${v?.mode}`,
  'approval.option.executeInSubSessionShort': '新サブセッションで実行',
  'approval.plan.hereDescription':
    '計画の文脈を保持し、プランモードを終了して実行します',
  'approval.plan.subSessionDescription':
    '計画のみを引き継ぎ、親セッションをプランモードのまま維持します',
  'approval.plan.chooseDestination': '実行先を選択',
  'approval.plan.chooseMode': '実行承認モード',
  'approval.plan.chooseModel': 'モデルと思考強度',
  'approval.plan.switchedToSubSession':
    '親セッションのモデルを変更しないよう、新しいサブセッションに切り替えました。',
  'approval.plan.resetModel': '戻す',
  'approval.plan.noReasoning': '非対応',
  'mode.label.plan': 'プラン',
  'mode.label.default': '承認を求める',
  'mode.label.auto-edit': '自動編集',
  'mode.label.auto': 'Auto',
  'mode.label.yolo': 'フルアクセス',
  'mode.listLabel.plan': '計画 (plan)',
  'mode.listLabel.default': '承認を求める (デフォルト)',
  'mode.listLabel.auto-edit': '自動編集 (auto-edit)',
  'mode.listLabel.auto': 'Auto (auto)',
  'mode.listLabel.yolo': 'フルアクセス (yolo)',
  'mode.desc.plan': '分析のみ行い、ファイルの変更やコマンドの実行はしない',
  'mode.desc.default':
    'コマンドの実行、ファイルの編集、外部リソースへのアクセスの前に確認する',
  'mode.desc.auto-edit':
    'ファイル編集は自動承認し、コマンド実行やその他の重要な操作の前に確認します',
  'mode.desc.auto':
    '安全なツール呼び出しは自動承認し、危険な操作はブロックするか確認を求めます',
  'mode.desc.yolo':
    '信頼されたコンテキストではすべてのツール呼び出しを自動承認',
  'mode.select': '承認モード',
  'mode.changePending':
    'モード変更またはプランの確認が保留中です。完了後に再試行してください。',
  'mode.autoApproved': (v) =>
    v?.tool
      ? `自動承認: ${v.tool}`
      : 'モード切り替えにより保留中のツール呼び出しが自動承認されました。',
  'mode.auto-edit': '編集を自動承認',
  'mode.auto-edit.desc': 'ファイルの読み書き操作を自動承認',
  'mode.default': 'デフォルトモード',
  'mode.default.desc': 'ツール呼び出しのたびに確認する',
  'mode.plan': '計画モード',
  'mode.plan.desc': 'ツールを実行せずに分析と計画を行う',
  'mode.unknown': '不明なモード',
  'mode.yolo': 'YOLO モード',
  'mode.yolo.desc': 'すべての操作を自動承認',
  'plan.title': 'プラン',
  'model.contextWindow': 'コンテキストウィンドウ',
  'model.contextWindow.unknown': '（不明）',
  'model.current': (v) => `現在: ${v?.model ?? '不明'}`,
  'model.modality': 'モダリティ',
  'model.modality.text': 'テキスト',
  'model.modality.textOnly': 'テキストのみ',
  'model.modality.image': '画像',
  'model.modality.pdf': 'pdf',
  'model.modality.audio': '音声',
  'model.modality.video': '動画',
  'model.baseUrl': 'ベース URL',
  'model.apiKey': 'API キー',
  'model.default': '（デフォルト）',
  'model.notSet': '（未設定）',
  'model.footer': 'Enter で選択、↑↓ で移動、Esc で閉じる',
  'model.searchHint': '/ キーで検索',
  'model.fastHint': '提案やサブタスク向け',
  'model.refresh': 'モデルを更新',
  'model.refreshing': 'モデルを更新中…',
  'model.refreshFailed': (v) => `モデルを更新できません: ${v?.error ?? ''}`,
  'model.noMatch': (v) => `一致するモデルがありません: "${v?.query ?? ''}"`,
  'model.unavailable':
    'モデルを利用できないため、デーモンのデフォルトが使用されます。',
  'model.none': '利用可能なモデルがありません',
  'model.select': 'モデルを選択',
  'model.manage': 'モデルを管理',
  'model.favorites': 'お気に入り',
  'model.recent': '最近使用',
  'model.pin': 'お気に入りに追加',
  'model.unpin': 'お気に入りから削除',
  'model.alias': 'ローカル別名',
  'model.samples': 'サンプル不足',
  'model.success': '成功率',
  'model.ttft': (v) => `平均 TTFT ${v?.['ms']} ミリ秒`,
  'model.section': 'モデル',
  'model.search': 'モデルを検索',
  'reasoning.options': 'オプション',
  'reasoning.thinking': '思考中',
  'reasoning.thinkingOff': '思考オフ',
  'reasoning.effort': '思考レベル',
  'reasoning.effort.none': 'オフ',
  'reasoning.effort.default': 'オン',
  'reasoning.effort.low': '低',
  'reasoning.effort.medium': '中',
  'reasoning.effort.high': '高',
  'reasoning.effort.xhigh': '非常に高い',
  'reasoning.effort.max': '最大',
  'reasoning.updateFailed': '推論オプションを更新できませんでした',
  'model.setFast': '高速モデルを設定',
  'model.setVoice': '音声モデルを設定',
  'auth.purpose.label': 'モデルの用途',
  'auth.purpose.chat': '会話',
  'auth.purpose.chatHint':
    '会話にこのプロバイダーを使用します。現在のモデルが構成に含まれている場合は、そのまま維持されます。',
  'auth.purpose.image': '画像生成',
  'auth.purpose.voice': '音声文字起こし',
  'auth.purpose.realtime': 'ライブ音声',
  'auth.purpose.imageHint':
    'DashScope または MiniMax 互換の HTTPS 画像生成エンドポイントを使用してください。クエリやフラグメントは含めません。このモデルを追加しても会話モデルは変更されません。',
  'auth.purpose.voiceHint':
    'OpenAI Chat Completions で qwen3-asr-flash、qwen3-asr-flash-realtime、fun-asr-realtime、または paraformer-realtime を使用します。このモデルを追加しても会話モデルは変更されません。',
  'model.setAdvisor': 'アドバイザーモデルを設定',
  'model.setImage': '画像モデルを設定',
  'model.useMain': 'メインモデルを使用',
  'model.disabled': '無効',
  'model.setVision': 'ビジョンモデルを設定',
  'model.switch': 'モデルを切り替え',
  'model.unknown': '不明',
  'resume.current': '現在',
  'resume.activePrompt': 'アクティブなプロンプト',
  'resume.filter': 'フィルター',
  'resume.noMatch': (v) =>
    `一致するセッションがありません: "${v?.query ?? ''}"`,
  'resume.none': '再開するセッションがありません',
  'resume.pressSearch': '/ キーで検索',
  'resume.search': '検索',
  'resume.title': 'セッションを再開',
  'parallelAgents.title': '並列エージェント',
  'parallelAgents.done': (v) => `${v?.done ?? 0}/${v?.total ?? 0} 完了`,
  'parallelAgents.failed': (v) => `${v?.count ?? 0} 失敗`,
  'skills.actions': 'スキルアクション',
  'skills.disable': '無効化',
  'skills.disableInWorkspace': 'このワークスペースで無効化',
  'skills.disabled': 'スキルを無効にしました。',
  'skills.enable': '有効化',
  'skills.enabled': 'スキルを有効にしました。',
  'skills.install.action': 'アップロード',
  'skills.install.description':
    'GitHub、ローカルフォルダー、または ZIP アーカイブからスキルをインストールします。',
  'skills.install.archiveHelp': (v) =>
    `ZIP: ${v?.compressed ?? ''} MiB（圧縮後）、${v?.expanded ?? ''} MiB（展開後）、${v?.entries ?? ''} 件のエントリ。ルートの SKILL.md は最大 ${v?.manifest ?? ''} MiB。アップロードが完了するとインストールを続行します。`,
  'skills.install.legacyHelp':
    '合計 64 MiB、1 ファイルあたり 32 MiB、最大 2000 ファイルまで。',
  'skills.install.legacyZipHelp':
    'ZIP は最大 7,864,071 バイト。展開後 64 MiB、ファイルあたり 32 MiB、2000 ファイルまで。',
  'skills.install.error.archiveTooLarge': (v) =>
    `ZIP アーカイブが次の上限を超えています ${v?.limit ?? ''} MiB（圧縮後）の上限。`,
  'skills.install.error.archivePackageTooLarge':
    'アーカイブの展開後サイズが 200 MiB を超えているか、ルートの SKILL.md が 32 MiB を超えています。',
  'skills.install.error.archiveEntries':
    'アーカイブ内の ZIP エントリが多すぎます (フォルダーや無視されるメタデータを含めて最大 4096 件)。',
  'skills.install.error.zipUpgrade':
    'このデーモンが受け付ける ZIP ファイルは最大 7,864,071 バイトです。これより大きいアーカイブをアップロードするには、デーモンをアップグレードしてください。',
  'skills.install.checkingResult': 'インストール結果を確認しています…',
  'skills.install.stillRunning':
    'インストールはまだ実行中です。結果をもう一度確認してください。アーカイブが再アップロードされることはありません。',
  'skills.install.resultUnknown':
    'インストールの結果を確認できませんでした。もう一度確認してください。インストールが失敗したという意味ではありません。',
  'skills.install.notCommitted':
    'このアーカイブはインストールされませんでした。',
  'skills.install.recoveryRequired':
    'インストールの復旧が必要です。以下に示す復旧パスを保持してください。',
  'skills.install.checkResult': '結果を確認',
  'skills.install.stopChecking': 'チェックを停止',
  'skills.install.stoppedChecking':
    'チェックを停止しました。インストールのキャンセルや取り消しは行われません。再度アップロードする前に、その結果を確認してください。',
  'skills.install.cancelRequest': 'インストールをキャンセル',
  'skills.install.activationWarning': (v) =>
    `インストールしましたが、ランタイムの有効化に失敗しました: ${v?.detail ?? ''}`,
  'skills.install.error.authentication':
    'スキルをアップロードするには認証が必要です。',
  'skills.install.error.folderRequired': 'フォルダーのパスを入力してください。',
  'skills.install.error.githubRequired':
    'GitHub の SKILL.md URL を入力してください。',
  'skills.install.error.invalidName':
    'my-skill のような名前を、ASCII の英字、数字、ドット、アンダースコア、ハイフンのみで入力してください。',
  'skills.install.error.manifestMissing':
    'パッケージのルートに SKILL.md ファイルを含める必要があります。',
  'skills.install.error.invalidPackage':
    '報告されたファイルまたはパッケージ構成を修正してから、スキルを再度アップロードしてください。',
  'skills.install.error.frontmatter':
    '開始の --- を SKILL.md の 1 行目に置き (先頭の空行は削除)、YAML フィールドの後に終了の --- を追加してください。',
  'skills.install.error.invalidManifest':
    'SKILL.md を開き、上記で報告されたフィールドを修正してから、スキルを再度アップロードしてください。',
  'skills.install.error.nameMismatch':
    '入力したスキル名を SKILL.md 内の名前と一致させてから、スキルを再度アップロードしてください。',
  'skills.install.error.unsafePath':
    'シンボリックリンクではなく通常のスキルディレクトリとファイルを使用し、報告されたインストールパスを確認してください。',
  'skills.install.error.packageTooLarge':
    'スキルがインストーラーの上限（1ファイルあたり32 MiB、合計64 MiB）を超えています。',
  'skills.install.error.tooManyFiles':
    'スキルパッケージのファイル数が多すぎます（最大2000）。',
  'skills.install.error.zipTooLarge':
    'ZIP ファイルは 7,864,071 バイトを超えてはなりません。',
  'skills.install.error.invalidFolder':
    '有効なローカルスキルフォルダーを入力してください。',
  'skills.install.error.githubFailed':
    'GitHub からスキルをダウンロードできませんでした。URL または認証を確認して、もう一度お試しください。',
  'skills.install.error.invalidScope':
    'ワークスペースまたはグローバルのインストール先を選択してください。',
  'skills.install.error.invalidSource':
    'デーモンがこのアップロード元を認識できません。更新後のデーモンを再起動して、もう一度お試しください。',
  'skills.install.error.notFound': '指定されたスキルが見つかりません。',
  'skills.install.error.nameRequired': 'スキル名を入力してください。',
  'skills.install.error.untrusted':
    'スキルをアップロードする前に、このワークスペースを信頼してください。',
  'skills.install.failed': 'スキルをアップロードできませんでした。',
  'skills.install.folder': 'ローカルフォルダー',
  'skills.install.folderPath': 'フォルダーのパス',
  'skills.install.githubUrl': 'SKILL.md URL',
  'skills.install.name': 'スキル名',
  'skills.install.scope': 'インストール先',
  'skills.install.scope.global': 'グローバル',
  'skills.install.scope.workspace': 'ワークスペース',
  'skills.install.selectZip': 'ZIP アーカイブを選択してください。',
  'skills.install.title': 'スキルをアップロード',
  'skills.install.succeeded': (v) =>
    `スキル “${v?.['name'] ?? ''}” を正常にインストールしました。`,
  'skills.install.zipSelected': (v) => `選択済み: ${v?.['name'] ?? ''}`,
  'skills.delete.action': 'スキルを削除',
  'skills.delete.description': (v) =>
    `削除 “${v?.['name'] ?? ''}” をディスクから削除しますか? この操作は元に戻せません。`,
  'skills.delete.failed': 'スキルの削除に失敗しました。',
  'skills.delete.succeeded': (v) =>
    `スキル “${v?.['name'] ?? ''}” を削除しました。`,
  'skills.delete.title': 'スキルを削除しますか?',
  'skills.empty': '利用可能なスキルはありません。',
  'skills.count': (v) =>
    [
      `${v?.count ?? 0} skills`,
      ...(v?.enabled ? [`${v.enabled} enabled`] : []),
      ...(v?.disabled ? [`${v.disabled} disabled`] : []),
    ].join(', '),
  'skills.details': 'スキルの詳細',
  'skills.extension': '拡張機能',
  'skills.filter.all': 'すべて',
  'skills.filter.bundled': '組み込み',
  'skills.filter.extension': '拡張機能',
  'skills.filter.label': 'スキルをソースで絞り込む',
  'skills.filter.project': 'ワークスペース設定',
  'skills.filter.status.all': 'すべて',
  'skills.filter.status.disabled': '無効',
  'skills.filter.status.enabled': '有効',
  'skills.filter.status.label': 'スキルをステータスで絞り込む',
  'skills.filter.user': 'グローバル設定',
  'skills.hint': 'ヒント',
  'skills.invocation': '呼び出し',
  'skills.level': 'スコープ',
  'skills.level.bundled': '同梱',
  'skills.level.extension': '拡張機能',
  'skills.level.project': 'プロジェクト',
  'skills.level.user': 'グローバル',
  'skills.loading': 'スキルを読み込み中...',
  'skills.manualReference': '手動参照',
  'skills.manualReferenceHint':
    'モデルはこのスキルを自動的に検出できません。手動で参照してください。',
  'skills.model': 'モデル',
  'skills.modelAccess': 'モデルアクセス',
  'skills.modelAccess.disabled': 'モデルから呼び出し不可',
  'skills.modelAccess.enabled': 'モデル呼び出し可能',
  'skills.modelInvocable': 'モデル',
  'skills.noDescription': '説明なし',
  'skills.noMatches': '一致するスキルがありません。',
  'skills.notToggleable': 'このスキルは有効化または無効化できません。',
  'skills.run': '参照スキル',
  'skills.search': 'スキルを検索…',
  'skills.settingUpdated': 'ワークスペース設定を更新しました。',
  'skills.settingUpdatedAvailabilityUnchanged':
    'ワークスペース設定を更新しました。実効的なスキルの利用可否は変わりませんでした。',
  'skills.settingUnchanged':
    'スキルは既に要求されたワークスペース設定になっているため、設定は変更されませんでした。',
  'skills.status': 'ステータス',
  'skills.status.disabled': '無効',
  'skills.status.enabled': '有効',
  'skills.toggleFailed': 'スキルを更新できませんでした。',
  'skills.error.inactiveExtension':
    'このスキルは無効な拡張機能に属しています。まず拡張機能を有効にしてください。',
  'skills.toggleUnsupported':
    '接続中のデーモンは、スキルの有効化・無効化操作をサポートしていません。',
  'skills.title': 'スキル',
  'plugins.backToChat': '会話に戻る',
  'plugins.extensions': '拡張機能',
  'plugins.agents': 'エージェント',
  'plugins.mcp': 'MCP',
  'plugins.sections': 'プラグインセクション',
  'plugins.skills': 'スキル',
  'plugins.title': 'プラグイン',
  'plugins.tools': 'ツール',
  'stats.accepted': '承認済み:',
  'stats.agreementRate': '全体一致率:',
  'stats.api': 'API',
  'stats.apiTime': 'API 時間',
  'stats.avgDuration': '平均所要時間',
  'stats.avgLatency': '平均レイテンシ',
  'stats.cached': 'キャッシュ済み',
  'stats.cacheDesc':
    'の入力トークンはキャッシュから提供され、コストを削減しました。',
  'stats.calls': '呼び出し',
  'stats.codeChanges': 'コードの変更',
  'stats.decisionSummary': 'ユーザー判断の概要',
  'stats.duration': '所要時間',
  'stats.errors': 'エラー',
  'stats.inputTokens': '入力トークン',
  'stats.metric': 'メトリクス',
  'stats.modelStats': 'モデル統計',
  'stats.modelTip':
    'ヒント: トークンの完全な内訳を見るには /stats model を実行してください。',
  'stats.modelUsage': 'モデル使用状況',
  'stats.modified': '更新日時:',
  'stats.noApiCalls': 'このセッションでは API 呼び出しはまだ行われていません。',
  'stats.noToolCalls':
    'このセッションではツール呼び出しはまだ行われていません。',
  'stats.outputTokens': '出力トークン',
  'stats.overview': 'セッション概要',
  'stats.performance': 'パフォーマンス',
  'stats.prompts': 'プロンプト',
  'stats.rejected': '拒否済み:',
  'stats.reqs': 'リクエスト数',
  'stats.requests': 'リクエスト',
  'stats.savingsHighlight': '節約のハイライト:',
  'stats.successRate': '成功率',
  'stats.thoughts': '思考',
  'stats.title': 'セッション統計',
  'stats.tokens': 'トークン',
  'stats.toolCalls': 'ツール呼び出し',
  'stats.toolName': 'ツール名',
  'stats.toolStats': 'ツール統計',
  'stats.toolTime': 'ツール時間',
  'stats.total': '合計',
  'stats.totalReviewed': 'レビュー済み提案の合計:',
  'stats.unavailable': 'このセッションでは使用量を取得できません。',
  'contextUsage.refresh': '更新',
  'contextUsage.remaining': '残り',
  'contextUsage.advanced': '詳細 · カテゴリ別の使用量',
  'contextUsage.snapshot': 'スナップショット',
  'contextUsage.viewCurrent': '現在のコンテキストを表示',
  'contextUsage.compress': 'コンテキストを圧縮',
  'contextUsage.compressing': '圧縮中…',
  'contextUsage.compressed':
    '圧縮が完了しました。コンテキストの使用状況を更新しました。',
  'contextUsage.compressedUnknown':
    '圧縮が完了しました。コンテキストの使用状況を更新しました。',
  'managed.compression.unconfirmed':
    '圧縮が確認されていません。続行する前に状態を確認してください。',
  'managed.compression.recoveryBlocked': '圧縮は復旧を待機しています。',
  'managed.compression.confirm': '圧縮状態を確認',
  'managed.compression.storage':
    '圧縮リクエストを保存できませんでした。圧縮は開始されていません。',
  'managed.compression.storageUpdate':
    '最新の圧縮ステータスを保存できませんでした。更新してからもう一度確認してください。',
  'managed.compression.conflict':
    'コンテキストが変更されました。最新の状態を確認して、もう一度お試しください。',
  'managed.compression.busy':
    'セッションは処理中です。アイドル状態になるまで待ってから圧縮してください。',
  'contextUsage.compressCancelled':
    'キャンセルを要求しました。更新して現在の使用状況を確認してください。',
  'contextUsage.compressInterrupted':
    '圧縮中に接続が変更されました。更新して現在の使用状況を確認してください。',
  'contextUsage.compressFailed': '圧縮に失敗しました。再試行できます。',
  'contextUsage.previewTruncated':
    'このファイルは大きいため、プレビューには先頭部分のみ表示されます。',
  'contextUsage.compressRefreshFailed':
    '圧縮は完了しましたが、使用状況を更新できませんでした。「更新」で再試行してください。',
  'contextUsage.compressUnavailable':
    'コンテキスト圧縮の権限を持つ、接続済みでアイドル状態のセッションが必要です。',
  'contextCompression.result': (v) =>
    `コンテキストを圧縮しました · ${v?.from ?? ''} → ${v?.to ?? ''} トークン`,
  'contextCompression.instructionsTruncated': (v) =>
    `圧縮の指示が次の長さに切り詰められました ${v?.max ?? ''} 文字。`,
  'contextCompression.noop': '圧縮は不要です。',
  'timelineDivider.model': (v) => `モデル · ${v?.to ?? ''}`,
  'timelineDivider.modelTransition': (v) =>
    `モデル · ${v?.from ?? ''} → ${v?.to ?? ''}`,
  'timelineDivider.modelPending': (v) => `モデルを切り替え中 · ${v?.to ?? ''}…`,
  'timelineDivider.modelPendingTransition': (v) =>
    `モデルを切り替え中 · ${v?.from ?? ''} → ${v?.to ?? ''}…`,
  'timelineDivider.thinkingEffort': (v) => `思考強度 · ${v?.to ?? ''}`,
  'timelineDivider.thinkingEffortTransition': (v) =>
    `思考強度 · ${v?.from ?? ''} → ${v?.to ?? ''}`,
  'timelineDivider.thinkingEffortPending': (v) =>
    `思考強度を変更中 · ${v?.to ?? ''}…`,
  'timelineDivider.thinkingEffortPendingTransition': (v) =>
    `思考強度を変更中 · ${v?.from ?? ''} → ${v?.to ?? ''}…`,
  'contextUsage.retry': '再試行',
  'contextUsage.loadError': 'コンテキスト使用量の読み込みに失敗しました。',
  'contextUsage.previousReading':
    '更新できませんでした。前回の読み取り結果を表示しています。',
  'contextUsage.unavailable':
    'このセッションのコンテキスト使用量は取得できません。',
  'contextUsage.unknown':
    'このセッションのコンテキスト使用量はまだ計測されていません。',
  ...TOKEN_USAGE_MESSAGES_JA,
  ...COMPOSER_COMPRESSION_STRIP_MESSAGES_JA,
  ...CONTEXT_COMPRESSION_MODES_MESSAGES_JA,
  ...CHANNEL_EVENTS_MESSAGES_JA,
  'trajectory.title': '軌跡',
  'trajectory.description': '時間とトークンを表示',
  'trajectory.turn': (v) => `ターン ${v?.index ?? 0}`,
  'trajectory.turnPartial': (v) => `ターン ${v?.index ?? 0} (続き)`,
  'trajectory.turnSummary': (v) =>
    `${`${v?.requests ?? 0} リクエスト`} · ${`${v?.tools ?? 0} ツール`} · メインモデル合計 ${v?.duration ?? ''}`,
  'trajectory.turnSummaryNoRequests': (v) =>
    `— · ${`${v?.tools ?? 0} ツール`} · メインモデル合計 ${v?.duration ?? ''}`,
  'trajectory.request': 'モデルリクエスト',
  'trajectory.requestFailed': 'リクエストに失敗しました',
  'trajectory.toolFailed': 'ツールが失敗しました',
  'trajectory.ttft': (v) => `最初のトークン ${v?.duration ?? ''}`,
  'trajectory.subagentRollup': (v) =>
    `サブエージェント ${`${v?.requests ?? 0} リクエスト`} · ${`${v?.tools ?? 0} ツール`} · ${v?.duration ?? ''}`,
  'trajectory.badge.user': 'あなた',
  'trajectory.badge.message': '発言',
  'trajectory.badge.thought': '思考',
  'trajectory.badge.tool': 'ツール',
  'trajectory.badge.subagent': 'サブ',
  'trajectory.badge.shell': 'シェル',
  'trajectory.badge.permission': '確認',
  'trajectory.badge.status': 'メモ',
  'trajectory.badge.cancelled': '停止',
  'trajectory.badge.other': 'その他',
  'trajectory.cancelled': 'ターンをキャンセルしました',
  'trajectory.overview.label': (v) =>
    `タイムライン ${`${v?.spans ?? 0} タイミング記録`}, ${v?.busy ?? ''} のアクティビティ`,
  'trajectory.overview.busy': (v) => `${v?.duration ?? ''} アクティブ`,
  'trajectory.range.status': (v) =>
    `表示中のレコード ${v?.shown ?? 0} / ウィンドウレコード ${v?.total ?? 0} (コンテキストを含む)`,
  'trajectory.collapsed': (v) => `${v?.count ?? 0} 件のレコードを折りたたみ`,
  'trajectory.expand': (v) => `展開 ${v?.['name'] ?? ''}`,
  'trajectory.collapse': (v) => `折りたたむ ${v?.['name'] ?? ''}`,
  'trajectory.parentUnresolved': '親呼び出しが見つかりません',
  'trajectory.contextRow': 'コンテキスト',
  'trajectory.inspector.hiddenByCollapse':
    'このレコードを含むグループは折りたたまれています。',
  'trajectory.reveal': '展開して位置を表示',
  'trajectory.range.clear': '時間の選択をクリア',
  'trajectory.range.empty':
    '選択した時間帯に実行されたリクエストやツールはありません。',
  'trajectory.mode.clock': '実時間、アイドル時間を含む',
  'trajectory.clock.window': (v) =>
    `${v?.elapsed ?? ''} 経過、 ${v?.active ?? ''} アクティブ`,
  'trajectory.clock.label': (v) =>
    `タイムライン ${v?.spans ?? 0} 件のタイムアウト記録 / 直近 ${v?.elapsed ?? ''}, ${v?.active ?? ''} のアクティビティ`,
  'trajectory.clock.status': 'アイドルを含む実時間を表示',
  'trajectory.active.status': 'アクティブ時間のみ表示',
  'trajectory.zoom.in': '拡大',
  'trajectory.zoom.out': '縮小',
  'trajectory.zoom.reset': '実行全体を表示',
  'trajectory.zoom.window': (v) => `${v?.to ?? ''} / ${v?.busy ?? ''}`,
  'trajectory.zoom.aria': (v) => `、ズーム: ${v?.from ?? ''}–${v?.to ?? ''}`,
  'trajectory.zoom.status': (v) =>
    `表示中 ${v?.from ?? ''}–${v?.to ?? ''} / ${v?.busy ?? ''}`,
  'trajectory.range.aria': (v) => `, ${v?.from ?? ''} 〜 ${v?.to ?? ''} 選択中`,
  'trajectory.metric.elapsed.help':
    '経過スパン: 記録された最も早い開始から最も遅い終了まで（空白期間を含む）。プロットされたレコードのみが対象です。',
  'trajectory.metric.active.help':
    'アクティブカバレッジ: 記録されたリクエストまたはツールが少なくとも 1 つ実行されていた時間。並行して実行された時間は 1 回分としてカウントします。',
  'trajectory.metric.main.help':
    'メインモデル合計: メインセッションのモデルリクエスト時間の合計です。サブエージェントのリクエストとツールは除外されます。失敗した試行も含まれる場合があります。',
  'trajectory.metric.missing.help':
    'プロットされていないリクエストとツールはリストに残ります。エムダッシュは未記録を示し、0 は実測で 0 だったことを示します。',
  'trajectory.unplotted': (v) =>
    `未プロット: ${v?.starts ?? 0} 開始なし · ${v?.timing ?? 0} 期間なし`,
  'trajectory.noStart':
    '記録された継続時間には開始時刻がないため、バーを描画できません。',
  'trajectory.refreshStale':
    '更新に失敗しました。最後に正常に読み込んだ内容を表示しています',
  'trajectory.historyGap':
    '切断中に履歴が変更された可能性があります。最新のウィンドウを更新してください。',
  'trajectory.lifecycleIncomplete':
    'ライフサイクルの詳細は不完全な場合や、保持上限を超えている場合があります。',
  'trajectory.inspector.title': 'レコードの詳細',
  'trajectory.inspector.close': '詳細を閉じる',
  'trajectory.inspector.selectRecord': 'レコードを選択して確認してください。',
  'trajectory.inspector.stale':
    'レコードウィンドウが変更されました。レコードをもう一度選択してください。',
  'trajectory.inspector.hiddenByRange':
    'このレコードは選択した時間の範囲外です。',
  'trajectory.inspector.model': 'モデル',
  'trajectory.inspector.status': 'ステータス',
  'trajectory.inspector.permissionTitle': 'タイトル',
  'trajectory.inspector.permissionPending': '保留中',
  'trajectory.inspector.executionId': '実行 ID',
  'trajectory.inspector.responseId': 'レスポンス ID',
  'trajectory.inspector.promptId': 'プロンプトID',
  'trajectory.inspector.subagent': 'サブエージェント',
  'trajectory.inspector.parentCall': '親呼び出し ID',
  'trajectory.inspector.duration': '所要時間',
  'trajectory.inspector.start': '記録された開始時刻',
  'trajectory.inspector.end': '計算上の終了',
  'trajectory.inspector.ttft': '最初のトークン',
  'trajectory.inspector.invalidTtft':
    '記録された最初のトークンのタイミングに一貫性がありません',
  'trajectory.inspector.tool': 'ツール',
  'trajectory.inspector.callId': '呼び出し ID',
  'trajectory.inspector.kind': '種類',
  'trajectory.inspector.images': '画像タイプ',
  'trajectory.inspector.files': 'ファイル',
  'trajectory.inspector.resourceLinks': 'リソースリンク',
  'trajectory.inspector.command': 'コマンド',
  'trajectory.inspector.reason': '理由',
  'trajectory.inspector.truncated': 'コンテンツを省略しました',
  'trajectory.inspector.formatFailed':
    '記録されたフィールドを整形できませんでした',
  'trajectory.inspector.expand': 'もっと見る',
  'trajectory.inspector.copied': 'コピーしました',
  'trajectory.inspector.copyFailed': '内容をコピーできませんでした',
  'trajectory.mode.group': '時間スケール',
  'trajectory.mode.active': 'アクティブ時間 (アイドルを除く)',
  'trajectory.mode.active.short': 'アクティブ時間',
  'trajectory.mode.clock.short': '実時間',
  'trajectory.legend.ttft': 'メイン: 最初のトークンまでの待機時間',
  'trajectory.legend.after': '最初のトークンの後',
  'trajectory.legend.error': '失敗',
  'trajectory.overview.lane.requests': 'モデルリクエスト数',
  'trajectory.overview.lane.tools': 'ツール呼び出し',
  'trajectory.overview.lane.subagents': 'サブエージェントのリクエスト',
  'status.contextUsed': (v) => `${v?.pct ?? '0.0'}% コンテキスト使用`,
  'status.disconnected': '切断されました',
  'stream.cancel': 'esc でキャンセル',
  'stream.cancelArmed': 'もう一度 Esc を押すと停止',
  'stream.retryNow': '今すぐ再試行',
  'stream.retryStatus': (v) =>
    `再試行中 ${v?.attempt ?? 0}/${v?.maxRetries ?? 0} · ${v?.remaining ?? '0s'}`,
  'stream.retryStatusTitle': (v) =>
    `再試行の試行回数: ${v?.attempt ?? 0} / ${v?.maxRetries ?? 0} 内: ${v?.remaining ?? '0s'}`,
  'stream.duration': (v) => {
    const hours = Number(v?.hours ?? 0);
    const minutes = Number(v?.minutes ?? 0);
    const seconds = Number(v?.seconds ?? 0);
    const parts = [];
    if (hours > 0) parts.push(`${hours}h`);
    if (minutes > 0) parts.push(`${minutes}m`);
    if (seconds > 0) parts.push(`${seconds}s`);
    return parts.length > 0 ? parts.join(' ') : '0s';
  },
  'stream.tokens': (v) => `${v?.count ?? 0}tok`,
  'stream.tokensEstimate':
    'ストリームされた文字数から算出した推定出力トークン数。ツールの引数とサブエージェントの使用分を含みます。',
  'theme.current': (v) => `現在: ${v?.theme ?? ''}`,
  'theme.auto': '自動',
  'theme.dark': 'ダーク',
  'theme.dark.desc': 'ターミナル風のダークスキン。',
  'theme.light': 'ライト',
  'theme.light.desc': 'ターミナル風のライトスキン。',
  'theme.title': 'テーマ',
  'todo.allDone': 'すべてのタスクが完了しました',
  'todo.collapse': 'タスクリストを折りたたむ',
  'todo.completedAbove': (v) => `✓ ${v?.count ?? 0} 件完了`,
  'todo.detail.api': 'API',
  'todo.detail.cached': 'キャッシュ済み',
  'todo.detail.end': '終了',
  'todo.detail.hide': 'タスク詳細を非表示',
  'todo.detail.input': '入力',
  'todo.detail.noResources':
    'このタスクのトークンと時間の使用量は記録されていません。',
  'todo.detail.output': '出力',
  'todo.detail.sectionSpent': '所要時間',
  'todo.detail.sectionTime': '時間',
  'todo.detail.sectionTokens': 'トークン',
  'todo.detail.show': 'タスクの詳細を表示',
  'todo.detail.start': '開始',
  'todo.detail.tool': 'ツール',
  'todo.expand': 'タスクリストを展開',
  'todo.more': (v) => `... ${v?.count ?? 0} 件追加`,
  'todo.moreAbove': (v) => `... ${v?.count ?? 0} 前`,
  'todo.showLess': '表示を減らす',
  'todo.stepProgress': (v) => `ステップ ${v?.current ?? 0} / ${v?.total ?? 0}`,
  'todo.stepFraction': (v) => `${v?.current ?? 0} / ${v?.total ?? 0}`,
  'todo.title': '現在のタスク',
  'planExecution.dialogTitle': '計画とタスク',
  'planExecution.title': '計画の実行',
  'planExecution.overview': 'ワークフローの概要',
  'planExecution.overallProgress': '全体の進捗',
  'planExecution.stepsCompleted': '完了したステップ',
  'planExecution.activeAgents': 'アクティブなエージェント',
  'planExecution.needsAttention': '対応が必要',
  'planExecution.stepDetails': 'ステップの詳細',
  'planExecution.subagents': 'サブエージェント',
  'planExecution.noSubagents':
    'このステップにはまだエージェントが紐付けられていません。',
  'planExecution.openDetails': 'サブエージェントの詳細を開く',
  'planExecution.currentActivity': '現在のアクティビティ:',
  'planExecution.toolCalls': (v) => `${v?.count ?? 0}ツール呼び出し`,
  'planExecution.tokens': (v) => `${v?.count ?? 0} トークン`,
  'planExecution.view': 'プランの実行を表示',
  'planExecution.dependsOn': '依存先:',
  'planExecution.unblocks': 'ブロック解除:',
  'planExecution.unassigned': '未割り当ての実行',
  'planExecution.attention': '対応が必要',
  'planExecution.agentCount': (v) => `${v?.count ?? 0} 件のエージェント`,
  'planExecution.status.running': '実行中',
  'planExecution.status.paused': '一時停止中',
  'planExecution.status.completed': '完了済み',
  'planExecution.status.blocked': 'ブロック済み',
  'planExecution.status.in_progress': '進行中',
  'planExecution.status.ready': '準備完了',
  'planExecution.edgesHidden': (v) =>
    `依存関係が多すぎて描画できません (${v?.count ?? 0}）。代わりに、各ステップの依存先が表示されます。`,
  'workflow.chatTitle': 'チャット',
  'workflow.title': 'ワークフロー',
  'workflow.inspector.summary': 'ワークフローの進捗',
  'workflow.inspector.selectedStep': '選択したステップ',
  'workflow.inspector.allSteps': 'ステップ',
  'workflow.inspector.recentActivity': '最近のエージェントアクティビティ',
  'workflow.inspector.expandGraph': '依存関係グラフを展開',
  'workflow.inspector.graphCanvas': '依存関係グラフ',
  'workflow.inspector.canvasHint':
    'グラフノードを選択すると、依存関係とエージェントの実行がここに表示されます。',
  'workflow.inspector.activeAgents': (v) =>
    `${v?.count ?? 0} 件のアクティブなエージェント`,
  'workflow.inspector.attentionCount': (v) => `${v?.count ?? 0} 件が要対応`,
  'workflow.planReview.title': '計画とレビュー',
  'workflow.planReview.question':
    '計画を確認してコラボレーションを開始しますか？',
  'workflow.planReview.confirm': '確認して開始',
  'workflow.planReview.continuePlanning': '計画を続ける',
  'workflow.empty.title':
    'このセッションにはまだ構造化されたワークフローがありません',
  'workflow.empty.copy':
    'チャットに戻り、Plan & Review に入って、安定した ID と依存関係を持つ Todo を依頼してください。',
  'workflow.empty.action': 'チャットに戻ってプランを作成',
  'workflow.tabs.attention': '対応が必要',
  'workflow.connection.connected': 'デーモン接続済み',
  'workflow.connection.reconnecting': 'デーモン再接続中',
  'workflow.session.defaultTitle': '現在のセッションワークフロー',
  'workflow.session.workspace': 'ワークスペース',
  'workflow.dependencies.upstream': '依存先',
  'workflow.dependencies.none': 'なし',
  'workflow.dependencies.unblocks': 'ブロック解除',
  'workflow.dependencies.noDownstream': '後続ステップなし',
  'workflow.activity.empty':
    'Todo に紐付けられたエージェント実行はまだありません。',
  'workflow.activity.showAll': (v) => `すべて表示 ${v?.count ?? 0} 回の実行`,
  'workflow.deliverables.title': 'セッションの成果物',
  'workflow.deliverables.none': 'まだ公開された成果物はありません',
  'workflow.status.running': '実行中',
  'workflow.status.paused': '一時停止中',
  'workflow.status.completed': '完了済み',
  'workflow.status.failed': '失敗',
  'workflow.status.cancelled': 'キャンセル済み',
  'workflow.task.completed': '完了済み',
  'workflow.task.attention': '対応が必要',
  'workflow.task.running': 'コラボレーション実行中',
  'workflow.task.waitingExecution': '実行待ち',
  'planExecution.locateCurrent': '現在のステップに移動',
  'status.mode': '承認モード',
  'chat.scrollToBottom': '最下部にスクロール',
  'chatHeader.toggleEnvironment': '環境情報を表示/非表示',
  'chatHeader.backToParentSession': (v) =>
    `親セッションに戻る: ${v?.['name'] ?? ''}`,
  'chatHeader.toggleRightPanel': '右パネルを表示/非表示',
  'chatHeader.openArtifacts': (v) => `アーティファクト (${v?.count ?? 0})`,
  'chatHeader.openScheduledTasks': (v) =>
    `スケジュールタスク (${v?.count ?? 0})`,
  'chatHeader.scheduledTasksPaused': (v) =>
    `スケジュールタスク (${v?.count ?? 0}、一時停止中）`,
  'environment.scheduledTasks': 'スケジュールタスク',
  'environment.scheduledTasks.scopeDurable': '永続',
  'environment.scheduledTasks.scopeSession': 'セッション',
  'environment.scheduledTasks.scopeWakeup': 'ループ',
  'environment.scheduledTasks.statusActive': 'アクティブ',
  'environment.scheduledTasks.statusPaused': '一時停止中',
  'environment.scheduledTasks.nextRun': (v) => `次回まで ${v?.when ?? ''}`,
  'environment.scheduledTasks.stop': '停止',
  'environment.scheduledTasks.viewAll': 'すべて管理',
  'scheduledTasks.durableHistoricalSnapshot':
    'これは永続的なスケジュールタスクです。現在の状態を取得できないため、作成時のスナップショットを表示しています。',
  'scheduledTasks.sessionScopedActive':
    'このセッションでアクティブです。停止すると今後の実行が直ちにキャンセルされます。',
  'scheduledTasks.sessionScopedPaused':
    'このセッションで一時停止中です。停止すると残りのスケジュールが削除されます。',
  'scheduledTasks.sessionScopedCancelled':
    'このセッション単位のスケジュール済みタスクは、現在アクティブではありません。',
  'scheduledTasks.stopSessionTask': 'タスクを停止',
  'scheduledTasks.error.cancelFailed':
    'スケジュールされたタスクを停止できませんでした',
  'tasks.pill.scheduled': (v) =>
    `${v?.count ?? 0} ${(v?.count ?? 0) === 1 ? 'スケジュール済みタスク' : 'スケジュール済みタスク'}`,
  'environment.title': '環境',
  'environment.changes': '変更',
  'environment.changeCount': (v) => `${v?.count ?? 0} 変更済み`,
  'environment.clean': 'クリーン',
  'environment.workspace': 'ワークスペース',
  'environment.branch': 'ブランチ',
  'environment.history': 'コミット履歴',
  'environment.agents': 'サブエージェント',
  'environment.unnamedAgent': (v) => `エージェント (${v?.index ?? 0})`,
  'environment.subSessions': 'サブセッション',
  'workflow.open': 'エージェントワークフローを開く',
  'workflow.mainAgent': 'メインエージェント',
  'workflow.empty': 'このワークフローにサブエージェントはありません',
  'workflow.loadFailed': 'エージェントワークフローの読み込みに失敗しました',
  'environment.unavailable': '利用不可',
  'sources.title': 'ソース',
  'sources.count': (v) => `${v?.count ?? 0} 件のソース`,
  'sources.currentTurn': 'このターンのソース',
  'sources.add': 'ソースを追加',
  'sources.empty': '参照用のファイルやリンクを追加します。',
  'sources.explanation':
    '参照を追加しても、その内容がアシスタントに送信されることはありません。',
  'sources.remove': 'ソースを削除',
  'sources.open': 'ソースを開く',
  'sources.viewAll': 'すべて表示',
  'sources.type': '参照の種類',
  'sources.workspaceFile': 'ワークスペースファイル',
  'sources.link': 'リンク',
  'sources.location': 'パスまたはリンク',
  'sources.name': 'タイトル (任意)',
  'sources.description': '説明 (任意)',
  'sources.registrationFailed':
    'メッセージを送信しました。一部のソース詳細を保存できませんでした',
  'sources.attachmentsLoadFailed': (v) =>
    `アップロードされたファイルの読み込みに失敗しました: ${v?.error ?? '不明なエラー'}`,
  'sources.openOriginal': 'オリジナルを開く',
  'sources.openSession': 'セッションを開く',
  'sources.displayOnly': '表示のみ',
  'sources.details': 'ソースの詳細',
  'sources.unavailable':
    'この参照はこのワークスペースでは利用できなくなりました。',
  'environment.attachments': '添付ファイル',
  'environment.artifacts': 'アーティファクト',
  'environment.artifactsEmpty':
    'このセッションで生成されたアーティファクトがここに表示されます。',
  'rightPanel.attachmentLoadFailed': (v) =>
    `添付ファイルの読み込みに失敗しました: ${v?.error ?? '不明なエラー'}`,
  'rightPanel.savedContentUnavailable':
    '保存されたパネルの内容は利用できません',
  'rightPanel.restoreFailed': (v) =>
    `パネルを復元できませんでした: ${v?.error ?? '不明なエラー'}`,
  'userMessage.showMore': 'もっと見る',
  'userMessage.showLess': '折りたたむ',
  'userMessage.automatic.title': '自動トリガー',
  'userMessage.retrySend': '再送信',
  'userMessage.retryUncertain':
    '送信されていない可能性があります — クリックして再送信',
  'userMessage.deliveryUncertain':
    'メッセージが送信されていない可能性があります。! をクリックして再送信してください。',
  'userMessage.edit': 'メッセージを編集',
  'message.moreActions': 'メッセージのその他の操作',
  ...MESSAGE_DELETION_MESSAGES_JA,
  ...TURN_BOOKMARKS_MESSAGES_JA,
  'userMessage.editSubmit': '送信',
  'userMessage.editSending': '送信中…',
  'userMessage.editBusy': '編集する前に現在のターンの完了を待ってください。',
  'userMessage.editStale':
    'メッセージが変更されました。エディターを開き直して、もう一度お試しください。',
  'userMessage.editAttachmentUnavailable':
    '利用できない添付ファイルがあります。メッセージは巻き戻されませんでした。',
  'userMessage.editSyncFailed':
    '巻き戻しを確認できませんでした。同期を待機している間、編集内容は保持されます。',
  'userMessage.editFailed': (v) =>
    `編集したメッセージを再送信できませんでした: ${v?.reason ?? ''}`,
  'turn.processed': '処理済み',
  'turn.processing': '処理中',
  'turn.collapse': 'ステップを折りたたむ',
  'turn.expand': 'ステップを展開',
  'turn.cached': 'キャッシュ済み',
  'turn.executionSteps': (v) => {
    const n = v?.count ?? 0;
    return `${n} ステップ`;
  },
  'turn.toolCalls': (v) => {
    const n = v?.count ?? 0;
    return `${n} 件のツール呼び出し`;
  },
  'turn.thinkingCount': (v) => {
    const n = v?.count ?? 0;
    return `${n} 件の思考`;
  },
  'turn.stopped': 'このリクエストをキャンセルしました',
  'turn.stoppedAfter': (v) =>
    `このリクエストをキャンセルしました。経過時間: ${v?.duration ?? '0s'}`,
  'turn.stoppedNeutral': 'リクエストを停止しました',
  'turn.stoppedNeutralAfter': (v) =>
    `リクエストを停止しました。経過時間: ${v?.duration ?? '0s'}`,
  'turn.stoppedPermissionTimeout':
    '承認待ちがタイムアウトしました。リクエストを停止しました',
  'turn.stoppedPermissionTimeoutAfter': (v) =>
    `承認待ちがタイムアウトしました。リクエスト停止までの時間 ${v?.duration ?? '0s'}`,
  'turn.stoppedQuestionTimeout':
    '回答待ちがタイムアウトしました。リクエストを停止しました',
  'turn.stoppedQuestionTimeoutAfter': (v) =>
    `回答待ちがタイムアウトしました。リクエスト停止までの時間 ${v?.duration ?? '0s'}`,
  'message.renderError': 'このメッセージを表示できませんでした。',
  'tasks.title': 'バックグラウンドタスク',
  'tasks.empty': '現在実行中のタスクはありません',
  'tasks.refreshStale': 'タスクのステータスが古い可能性があります。再接続中...',
  'tasks.cancelFailed': 'タスクのキャンセルに失敗しました',
  'tasks.alreadyStopped': 'タスクはすでに停止しています',
  'tasks.moreAbove': (v) => `^ ${v?.count ?? 0} 件が上にあります`,
  'tasks.moreBelow': (v) => `v ${v?.count ?? 0} 件が下にあります`,
  'tasks.running': '実行中',
  'tasks.pausing': '一時停止しています',
  'tasks.completed': '完了済み',
  'tasks.failed': '失敗',
  'tasks.cancelled': '停止済み',
  'tasks.paused': '一時停止中',
  'tasks.starting': '起動中',
  'tasks.kind.shell': 'シェル',
  'tasks.kind.monitor': 'モニター',
  'tasks.kind.mcpEvents': 'MCP イベント',
  'tasks.kind.workflow': 'ワークフロー',
  'workflow.graph.waiting': '最初のエージェントのディスパッチを待っています…',
  'workflow.graph.notRecorded':
    'エージェントのディスパッチの詳細はありません。',
  'workflow.inline.loading': 'ワークフローのライブ実行を読み込み中…',
  'workflow.inline.unavailable':
    'このワークフロー実行は現在のセッションでは利用できなくなりました。',
  'workflow.graph.omitted': (v) =>
    `パフォーマンスのためグラフを制限: ${v?.lanes ?? 0} フェーズ、 ${v?.nodes ?? 0} エージェント、および ${v?.edges ?? 0} 件の接続を省略しました。`,
  'workflow.noPhase': 'フェーズなし',
  'workflow.phase.notStarted': '未開始',
  'workflow.dispatchCount': (v) => `${v?.count ?? 0} 件のディスパッチ`,
  'workflow.selectedDispatch': '選択したディスパッチ',
  'workflow.dependencies': '依存先',
  'workflow.action.pause': '一時停止',
  'workflow.action.resume': '再開',
  'workflow.action.retry': '失敗したパスを再試行',
  'workflow.action.rerun': 'すべて再実行',
  'workflow.action.unavailable':
    '操作の前にワークフローの状態が変更されました。',
  'workflow.action.argsUnavailable':
    '再起動できません: 履歴に起動時の引数が保存されていません。',
  'workflow.action.failed': 'ワークフローを更新できませんでした。',
  'workflow.history.retry': (v) => `再試行元: ${v?.runId ?? ''}`,
  'workflow.history.rerun': (v) => `再実行の開始位置: ${v?.runId ?? ''}`,
  'workflow.history.cached': (v) => `${v?.count ?? 0} キャッシュ済み`,
  'workflow.history.saved': (v) => `${v?.count ?? 0} 保存済みの実行`,
  'workflow.history.restored': '保存された実行',
  'workflow.history.showRuns': (v) => `実行履歴 (${v?.count ?? 0})`,
  'workflow.history.hideRuns': '履歴を非表示',
  'workflow.history.filter': '実行を絞り込む',
  'workflow.history.filterAll': 'すべてのステータス',
  'workflow.history.visibleCount': (v) => `${v?.count ?? 0} / ${v?.total ?? 0}`,
  'workflow.history.filterEmpty':
    'このフィルターに一致する保存済みの実行はありません。',
  'workflow.history.exportVisible': '表示中の内容をエクスポート',
  'workflow.history.delete': '削除',
  'workflow.history.deleteSaved': '保存した実行を削除',
  'workflow.history.confirmDelete': '削除の確認',
  'workflow.history.deleteUnavailable':
    '保存された実行は利用できなくなりました。',
  'workflow.history.deleteFailed': '保存した実行を削除できませんでした。',
  'workflow.history.compareRun': (v) => `実行を比較 ${v?.runId ?? ''}`,
  'workflow.history.compare': '実行を比較',
  'workflow.history.hideComparison': '比較を非表示',
  'workflow.history.source': 'ソースの実行',
  'workflow.history.compared': '比較した実行',
  'workflow.history.current': '現在の実行',
  'workflow.history.status': 'ステータス',
  'workflow.history.agents': 'エージェント',
  'workflow.approvalNeeded': '承認が必要です',
  'workflow.respondInChat': 'チャットで返信',
  'workflow.metric.agents': 'エージェント',
  'workflow.metric.running': '実行中',
  'workflow.metric.queued': 'キュー待ち',
  'workflow.metric.tokens': 'トークン',
  'workflow.dispatch.queued': '待機中',
  'workflow.dispatch.running': '実行中',
  'workflow.dispatch.completed': '完了済み',
  'workflow.dispatch.failed': '失敗',
  'workflow.dispatch.cancelled': 'キャンセル済み',
  'workflow.dispatch.cached': 'キャッシュ済み',
  'tasks.action.stop': '停止',
  'tasks.action.abandon': '破棄',
  'tasks.action.confirmStop': '停止の確認',
  'tasks.action.confirmAbandon': '破棄の確認',
  'tasks.action.confirmHint': 'ブロック中のターンを終了します。',
  'tasks.pill.agent': (v) => `${v?.count ?? 0} ローカルエージェント`,
  'tasks.pill.agents': (v) => `${v?.count ?? 0} ローカルエージェント`,
  'tasks.pill.session': (v) => `${v?.count ?? 0} 件の他のセッション`,
  'tasks.pill.sessions': (v) => `${v?.count ?? 0} 件の他のセッション`,
  'tasks.pill.sessionWaiting': (v) =>
    `${v?.count ?? 0} ${v?.count === 1 ? '件のセッションが必要' : '件のセッションが必要'} あなたの回答`,
  'tasks.waitingForInput': 'あなたの回答が必要',
  'tasks.pill.monitor': (v) => `${v?.count ?? 0} モニター`,
  'tasks.pill.monitors': (v) => `${v?.count ?? 0} 件のモニター`,
  'tasks.pill.shell': (v) => `${v?.count ?? 0} シェル`,
  'tasks.pill.shells': (v) => `${v?.count ?? 0} シェル`,
  'tasks.pill.workflow': (v) => `${v?.count ?? 0} ワークフロー`,
  'tasks.pill.workflows': (v) => `${v?.count ?? 0} ワークフロー`,
  'tasks.explain.tooltip': 'このタスクの内容を説明',
  'tasks.explain.aria': (v) => `タスクを説明: ${v?.label ?? ''}`,
  'tasks.explain.display': (v) => `このタスクの内容を説明: ${v?.label ?? ''}`,
  'tasks.explain.question': (
    v,
  ) => `このセッションにはバックグラウンドタスクがあります。会話のコンテキストと以下のタスク情報を使って、このタスクが何をしているのか、なぜ開始されたのかを説明してください。2〜4文で簡潔に回答してください。

タスク情報:
${v?.facts ?? ''}`,
  'tasks.confirmStop':
    'もう一度 x で停止を確定 · ブロック中のターンを終了します',
  'tasks.shortcut.select': '↑/↓ 選択',
  'tasks.shortcut.view': 'Enter で表示',
  'tasks.shortcut.stop': 'x 停止',
  'tasks.shortcut.abandon': 'x 中止',
  'tasks.shortcut.listClose': '←/Esc 閉じる',
  'tasks.shortcut.detailBack': '← 戻る',
  'tasks.shortcut.detailClose': 'Esc/Enter/Space で閉じる',
  'tasks.shortcut.close': 'Esc で閉じる',
  'tasks.shortcut.cancelConfirm': 'Esc でキャンセル',
  'tasks.detail.workingDir': '作業ディレクトリ',
  'tasks.detail.outputFile': '出力ファイル',
  'tasks.detail.startedAt': '開始済み',
  'tasks.detail.endedAt': '終了済み',
  'tasks.detail.totalDuration': '合計所要時間',
  'tasks.detail.residentMemory': '常駐メモリ',
  'tasks.detail.output': '出力',
  'tasks.detail.outputSize': (v) => `: ${v?.size ?? ''}`,
  'tasks.detail.outputEmpty': 'まだ出力がありません',
  'tasks.detail.outputNone': '出力なし',
  'tasks.detail.runtimeUnavailable': 'タスクの詳細は利用できなくなりました',
  'tasks.detail.outputPartial':
    '出力は利用できますが、ファイルの詳細を読み取れませんでした',
  'tasks.detail.outputRefreshFailed': '出力を更新できませんでした。 ',
  'tasks.detail.outputTruncated': '末尾のみ表示',
  'tasks.detail.outputUnavailable': '出力を利用できません',
  'tasks.detail.lastWrite': '最終書き込み',
  'tasks.detail.command': 'コマンド',
  'tasks.detail.events': (v) => `${v?.count ?? 0} 件のイベント`,
  'tasks.detail.exit': (v) => `exit ${v?.exitCode ?? ''}`,
  'tasks.detail.dropped': (v) => `${v?.count ?? 0} 破棄済み`,
  'tasks.detail.error': 'エラー',
  'tasks.detail.stoppedBecause': '停止理由',
  'tasks.detail.resumeBlocked': '再開がブロックされました',
  'tasks.detail.progress': '進捗',
  'tasks.detail.prompt': 'プロンプト',
  'tasks.detail.type': '種類',
  'tasks.detail.runtime': '時間',
  'tasks.detail.eventCount': 'イベント',
  'tasks.detail.pid': 'PID',
  'tasks.detail.lastEvent': '最終イベント',
  'tasks.detail.droppedCount': 'ドロップしました',
  'tasks.detail.exitCode': '終了コード',
  'tasks.detail.tokenCount': 'トークン',
  'tasks.detail.toolCallCount': 'ツール呼び出し',
  'tasks.detail.tokens': (v) => `${v?.count ?? 0} トークン`,
  'tasks.detail.toolCalls': (v) => `${v?.count ?? 0}ツール呼び出し`,
  'tasks.detail.nesting': 'ネスト',
  'tasks.detail.nestingValue': (v) =>
    `レベル ${v?.level ?? '?'} · 送信元 ${v?.parent ?? '?'}`,
  'tasks.detail.nestingLevel': (v) => `レベル ${v?.level ?? '?'}`,
  'tasks.row.from': (v) => `取得元 ${v?.parent ?? '?'}`,
  'tasks.row.nested': 'ネスト済み',
  'tips.items':
    '/ を入力すると利用可能なコマンドをすべて表示できます。|@ でファイルパスを参照できます。|Esc で実行中のリクエストをキャンセルできます。|Shift+Enter で改行できます。|↑↓ でメッセージ履歴をたどれます。',
  'tools.available': '利用可能なツール:',
  'tools.none': '利用可能なツールなし。',
  'tools.empty':
    '利用可能な組み込みツールがありません。まずセッションを開いてください。',
  'tools.footer': (v) =>
    v?.name
      ? `${v?.details ? 'Enter/Space で詳細 · ' : ''}t で切り替え ${v.name} · r で更新 · Esc で閉じる`
      : 'r で更新 · Esc で閉じる',
  'tools.details.hide': '詳細を非表示',
  'tools.details.show': '詳細を表示',
  'tools.description': '説明',
  'tools.details': 'ツールの詳細',
  'tools.loading': 'ツールを読み込み中...',
  'tools.name': 'ツール名',
  'tools.noDescription': '説明なし',
  'tools.noMatches': '一致するツールがありません。',
  'tools.search': 'ツールを検索…',
  'tools.status': 'ステータス',
  'tools.status.disabled': '無効',
  'tools.status.enabled': '有効',
  'tools.summary': (v) => `${v?.enabled ?? 0}/${v?.total ?? 0} 有効`,
  'tools.title': 'ツール',
  'tools.update.disable': '無効化',
  'tools.update.enable': '有効化',
  'tools.updating': '更新中...',
  'tool.collapse': '▲ 折りたたむ',
  'tool.expand': '展開',
  'tool.viewFile': 'ファイルを表示',
  'tool.viewImage': '画像を表示',
  'tool.viewCurrentFile': '現在のファイルを表示',
  'tool.collapseHint': '折りたたむ',
  'tool.status.failed': '失敗',
  'toolGroup.moreKinds': (v) => ` +${v?.count ?? 0}`,
  'toolGroup.summary': actionCount('ツール', '実行 '),
  'toolGroup.summary.ranAgents': actionCount('agent', '実行 '),
  'toolGroup.summary.editedFiles': actionCount(
    'ファイル編集',
    '編集したファイル ',
    'time',
  ),
  'toolGroup.summary.ranCommands': actionCount('command', '実行 '),
  'toolGroup.summary.readFiles': actionCount(
    'ファイル読み取り',
    '読み取りファイル ',
    'time',
  ),
  'toolGroup.summary.searched': actionCount('検索', '検索済み ', 'time'),
  'toolGroup.summary.updatedTodos': (v) =>
    `タスクリストを更新しました${v?.count === 1 ? '' : ` ${v?.count ?? 0} 回`}`,
  'toolGroup.summary.provideInformation': '情報を提供',
  'toolGroup.summary.askedQuestions': actionCount('question', '質問済み '),
  'toolGroup.summary.waited': (v) => `待機 ${v?.count ?? 0} 回`,
  'toolGroup.summary.otherTools': actionCount(
    '件のその他の呼び出し',
    '呼び出し ',
    '件のその他のツール',
  ),
  'toolGroup.running': (v) =>
    Number(v?.count ?? 0) > 1
      ? `実行中 ${v?.count ?? 0}ツール: ${v?.name ?? 'ツール'}`
      : `実行中 ${v?.name ?? 'ツール'}`,
  'toolGroup.runningPrefix': '実行中',
  'toolSummary.explicitFailed': (v) => {
    const action = String(v?.action ?? '操作');
    return action.endsWith('失敗') ? action : `${action}に失敗しました`;
  },
  'toolSummary.explicitCancelled': (v) =>
    `${v?.action ?? '操作'}をキャンセルしました`,
  'toolSummary.mcp.running': (v) => `${v?.tool ?? 'ツール'} を呼び出し中`,
  'toolSummary.mcp.completed': (v) => `${v?.tool ?? 'ツール'} を呼び出しました`,
  'toolSummary.mcp.failed': (v) =>
    `${v?.tool ?? 'ツール'} の呼び出しに失敗しました`,
  'toolSummary.mcp.cancelled': (v) =>
    `${v?.tool ?? 'ツール'} の呼び出しをキャンセルしました`,
  'toolSummary.browser.open.running': (v) =>
    v?.target ? `${v.target} を開いています` : 'ページを開いています',
  'toolSummary.browser.open.completed': (v) =>
    v?.target ? `${v.target} を開きました` : 'ページを開きました',
  'toolSummary.browser.open.failed': (v) =>
    v?.target ? `${v.target} を開けませんでした` : 'ページを開けませんでした',
  'toolSummary.browser.open.cancelled': (v) =>
    v?.target
      ? `${v.target} を開く操作をキャンセルしました`
      : 'ページを開く操作をキャンセルしました',
  'toolSummary.browser.script.running': 'ページスクリプトを実行中',
  'toolSummary.browser.script.completed': 'ページスクリプトを実行しました',
  'toolSummary.browser.script.failed': 'ページスクリプトの実行に失敗しました',
  'toolSummary.browser.script.cancelled':
    'ページスクリプトの実行をキャンセルしました',
  'toolSummary.browser.click.running': 'ページ要素をクリック中',
  'toolSummary.browser.click.completed': 'ページ要素をクリックしました',
  'toolSummary.browser.click.failed': 'ページ要素のクリックに失敗しました',
  'toolSummary.browser.click.cancelled':
    'ページ要素のクリックをキャンセルしました',
  'toolSummary.browser.fill.running': 'ページ内容を入力中',
  'toolSummary.browser.fill.completed': 'ページ内容を入力しました',
  'toolSummary.browser.fill.failed': 'ページ内容の入力に失敗しました',
  'toolSummary.browser.fill.cancelled': 'ページ内容の入力をキャンセルしました',
  'toolSummary.browser.screenshot.running':
    'ページのスクリーンショットを撮影中',
  'toolSummary.browser.screenshot.completed':
    'ページのスクリーンショットを撮影しました',
  'toolSummary.browser.screenshot.failed':
    'ページのスクリーンショット撮影に失敗しました',
  'toolSummary.browser.screenshot.cancelled':
    'ページのスクリーンショット撮影をキャンセルしました',
  'toolSummary.browser.snapshot.running': 'ページのスナップショットを取得中',
  'toolSummary.browser.snapshot.completed':
    'ページのスナップショットを取得しました',
  'toolSummary.browser.snapshot.failed':
    'ページのスナップショット取得に失敗しました',
  'toolSummary.browser.snapshot.cancelled':
    'ページのスナップショット取得をキャンセルしました',
  'toolSummary.browser.wait.running': 'ページの応答を待機中',
  'toolSummary.browser.wait.completed': 'ページの待機が完了しました',
  'toolSummary.browser.wait.failed': 'ページの応答待機に失敗しました',
  'toolSummary.browser.wait.cancelled': 'ページの応答待機をキャンセルしました',
  'toolSummary.browser.close.running': 'ページを閉じています',
  'toolSummary.browser.close.completed': 'ページを閉じました',
  'toolSummary.browser.close.failed': 'ページを閉じられませんでした',
  'toolSummary.browser.close.cancelled':
    'ページを閉じる操作をキャンセルしました',
  'toolSummary.browser.listPages.running': 'ページ一覧を確認中',
  'toolSummary.browser.listPages.completed': 'ページ一覧を確認しました',
  'toolSummary.browser.listPages.failed': 'ページ一覧の確認に失敗しました',
  'toolSummary.browser.listPages.cancelled':
    'ページ一覧の確認をキャンセルしました',
  'toolSummary.browser.selectPage.running': 'ページを切り替え中',
  'toolSummary.browser.selectPage.completed': 'ページを切り替えました',
  'toolSummary.browser.selectPage.failed': 'ページの切り替えに失敗しました',
  'toolSummary.browser.selectPage.cancelled':
    'ページの切り替えをキャンセルしました',
  'thinking.expand': '思考を展開',
  'thinking.collapse': '思考を折りたたむ',
  'thinking.running': (v) => `思考中${v?.duration ? ` ${v.duration}` : ''}`,
  'thinking.doneBriefly': '短時間思考しました',
  'thinking.done': (v) => (v?.duration ? `思考時間 ${v.duration}` : '思考完了'),
  'thinking.translate': '翻訳',
  'thinking.translation': '翻訳済みの思考',
  'thinking.translating': '翻訳中...',
  'thinking.translationThinking': '思考中...',
  'thinking.translationFailed': '翻訳に失敗しました',
  'thinking.retranslate': '再翻訳',
  'thinking.cancelTranslation': 'キャンセル',
  'thinking.closeTranslation': '閉じる',
  'thinking.inputTokens': (v) => `入力トークン: ${v?.count ?? '--'}`,
  'thinking.outputTokens': (v) => `出力トークン: ${v?.count ?? '--'}`,
  'sessionsOverview.current': '現在',
  'sessionsOverview.empty':
    'メッセージを送信してセッションを開始し、ここでステータスを追跡します。',
  'changeOverview.emptyUncommitted':
    'ワークスペースのファイルを編集した後は、更新して未コミットの変更を確認してください。',
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'changes.scopeTurn': 'ターン',
        'changes.unifiedDescription':
          'ターンの差分、未コミットの変更、PR を表示します。',
      }),
  'sessionsOverview.loadFailed': 'セッションの読み込みに失敗しました',
  'sessionsOverview.loading': 'セッションを読み込み中…',
  'sessionsOverview.noData': '一致するセッションがありません',
  'sessionsOverview.openInSplit': '分割ビューで開く',
  'sessionsOverview.openInSplitHint':
    '選択したセッションをこのウィンドウに並べて表示',
  'sessionsOverview.splitLimit': (v) =>
    `選択は最大 ${v?.max ?? 6} セッションをまとめて開く`,
  'sessionsOverview.openInTab': '新しいタブで開く',
  'sessionsOverview.openInTabHint':
    '選択したセッションを新しいブラウザタブで分割ビューとして開く',
  'sessionsOverview.popupBlocked':
    'ポップアップがブロックされました。セッションを新しいタブで開くには、このサイトのポップアップを許可してください。',
  'sessionsOverview.refresh': '更新',
  'sessionsOverview.restoreWorktree': 'スナップショットを復元',
  'sessionsOverview.restoreWorktreeUnavailable':
    'このワークスペースではスナップショットを利用できません',
  'sessionsOverview.restoringWorktree': '復元中…',
  'sessionsOverview.restoreWorktreeFailed':
    'スナップショットの復元に失敗しました',
  'sessionsOverview.selectAll': 'すべて選択',
  'sessionsOverview.titleColumn': 'タイトル',
  'sessionsOverview.actions': 'アクション',
  'sessionsOverview.time': '時間',
  'sessionsOverview.selectedRows': (v) =>
    `${v?.count ?? 0} / ${v?.total ?? 0} 行選択中。`,
  'sessionsOverview.previousPage': '前へ',
  'sessionsOverview.nextPage': '次へ',
  'sessionsOverview.pageInfo': (v) =>
    `ページ ${v?.page ?? 0} / ${v?.total ?? 0}`,
  'sessionsOverview.rowsPerPage': 'ページあたりの行数',
  'sessionsOverview.workspaceFilter': 'ワークスペースでフィルター',
  'sessionsOverview.allWorkspaces': 'すべて',
  'sessionsOverview.searchPlaceholder': 'タイトル、ブランチ、PR、ID を検索…',
  'sessionsOverview.workspaceAll': 'すべてのワークスペース',
  'sessionsOverview.workspacesSelected': (v) =>
    `${v?.count ?? 0}/${v?.total ?? 0} ワークスペース`,
  'sessionsOverview.statusColumn': 'ステータス',
  'sessionsOverview.statusFilter': 'セッションのステータスでフィルター',
  'sessionsOverview.filter.all': 'すべて',
  'sessionsOverview.filter.attention': '対応が必要',
  'sessionsOverview.filter.running': '実行中',
  'sessionsOverview.filter.idle': 'アイドル',
  'sessionsOverview.status.idle': 'アイドル',
  'sessionsOverview.details': (v) => `詳細: ${v?.['name'] ?? ''}`,
  'sessionsOverview.sessionCount': (v) => `${v?.total ?? 0} セッション`,
  'sessionsOverview.confirmArchiveTitle': 'セッションをアーカイブしますか?',
  'sessionsOverview.confirmArchive': (v) =>
    `"${v?.['name'] ?? ''}" はアーカイブ済みセッションに移動されます。`,
  'sessionsOverview.confirmArchiveBulkTitle': (v) =>
    `アーカイブ ${v?.count ?? 0} 件のセッション?`,
  'sessionsOverview.confirmArchiveBulk': (v) =>
    `${v?.count ?? 0} 件の選択したセッションをアーカイブ済みセッションに移動します。`,
  'sessionsOverview.confirmDeleteTitle': 'セッションを削除しますか?',
  'sessionsOverview.confirmDelete': (v) =>
    `"${v?.['name'] ?? ''}" とその会話履歴が完全に削除されます。この操作は元に戻せません。`,
  'sessionsOverview.deleteFailed': 'セッションの削除に失敗しました',
  'sessionsOverview.archiveFailed': 'セッションのアーカイブに失敗しました',
  'sessionsOverview.actionUnavailable':
    'この操作は選択したセッションまたはワークスペースでは利用できません',
  'sessionsOverview.bulkArchive': 'アーカイブ',
  'sessionsOverview.bulkArchiveHint': (v) =>
    `アーカイブ ${v?.count ?? 0} 件の選択したセッション`,
  'sessionsOverview.bulkDelete': '削除',
  'sessionsOverview.bulkDeleteHint': (v) =>
    `削除 ${v?.count ?? 0} 件の選択したセッション`,
  'sessionsOverview.confirmDeleteBulkTitle': (v) =>
    `削除 ${v?.count ?? 0} 件のセッション?`,
  'sessionsOverview.confirmDeleteBulk': (v) =>
    `${v?.count ?? 0} 件の選択したセッションとその会話履歴が完全に削除されます。この操作は元に戻せません。`,
  'sessionsOverview.selectSession': (v) => `選択 ${v?.['name'] ?? ''}`,
  'sessionsOverview.status.askUserQuestion': 'ユーザー入力が必要',
  'sessionsOverview.status.needsApproval': '承認が必要',
  'sessionsOverview.status.running': '実行中',
  'sessionsOverview.title': 'セッション概要',
  'workspacesOverview.title': 'ワークスペース',
  'workspacesOverview.count': (v) => `${v?.count ?? 0} ワークスペース`,
  'workspacesOverview.column.name': '名前',
  'workspacesOverview.column.path': 'パス',
  'workspacesOverview.column.sessions': 'セッション',
  'workspacesOverview.column.mcp': 'MCP',
  'workspacesOverview.column.git': 'ブランチ',
  'workspacesOverview.column.lastActivity': '最終アクティビティ',
  'workspacesOverview.column.actions': 'アクション',
  'workspacesOverview.primaryBadge': 'プライマリ',
  'workspacesOverview.running': (v) => `${v?.count ?? 0} 実行中`,
  'workspacesOverview.attention': (v) => `${v?.count ?? 0} 件が要対応`,
  'workspacesOverview.truncated':
    'セッションが 1 ページに収まらないため、件数は下限値です。',
  'workspacesOverview.dirty': (v) => `${v?.count ?? 0} 変更済み`,
  'workspacesOverview.mcpFailed': (v) => `${v?.count ?? 0} 失敗`,
  'workspacesOverview.newTask': '新しいセッション',
  'workspacesOverview.trust': '信頼',
  'workspacesOverview.trusting': '信頼設定中…',
  'workspacesOverview.trustFailed': 'ワークスペースを信頼できませんでした',
  'workspacesOverview.remove': 'ワークスペースを削除',
  'workspacesOverview.back': '戻る',
  'splitView.title': '分割ビュー',
  'splitView.count': (v) => `${v?.count ?? 0} ペイン`,
  'splitView.addPane': 'セッションを追加',
  'splitView.closePane': 'ペインを閉じる',
  'splitView.maximizePane': 'ペインを最大化',
  'splitView.restorePane': 'ペインを復元',
  'splitView.morePaneActions': 'ペインのその他の操作',
  'splitView.defaultActionLabel': 'アクション',
  'splitView.paneError': 'このセッションペインでエラーが発生しました',
  'splitView.paneConnectionError': '接続が失われました',
  'splitView.outerApprovalPending': 'メインセッションは承認待ちです。',
  'splitView.goToApproval': '移動する',
  'splitView.pendingCount': (v) => `${v?.count ?? 0} 入力待ち`,
  'splitView.nextPending': '入力待ちの次のセッションへ移動',
  'splitView.noOtherSessions': '他のセッションはありません',
  'splitView.empty':
    'この分割にはセッションがありません。追加して始めましょう。',
  'splitView.composerPlaceholder': 'このセッションにメッセージを送信…',
  'splitView.openInChat': 'チャットで開く',
  'splitView.paneReconnect': '再接続',
  'splitView.paneReconnecting': '再接続中…',
  'splitView.paneStatusRunning': '実行中',
  'splitView.paneStatusApproval': '入力待ち',
  'splitView.paneStatusError': '接続エラー',
  'splitView.paneTabs': '分割ビューのペイン',
  'splitView.pickerSearchPlaceholder': 'セッションを検索…',
  'splitView.pickerSearchLabel': '追加するセッションを絞り込む',
  'splitView.pickerNoMatches': '一致するセッションがありません',
  'channels.title': 'チャンネル',
  'channels.description':
    'チームがすでに利用している場所に Qwen Code を接続しましょう。',
  'channels.summary': (v) =>
    `${v?.workspace ?? ''} · ${v?.count ?? 0} 設定済み`,
  'channels.workspace.current': '現在のワークスペース',
  'channels.workspace.label': 'ワークスペース',
  'channels.workspace.primary': 'プライマリ',
  'channels.loading': 'チャンネルを読み込み中',
  'channels.configuredCount': (v) => `${v?.count ?? 0} 設定済みチャネル`,
  'channels.configured': '設定済みのチャンネル',
  'channels.configured.description':
    'このワークスペースのメッセージを送受信するボットを管理します。',
  'channels.availablePlatforms': '利用可能なプラットフォーム',
  'channels.availablePlatforms.description':
    'プラットフォームを選択して、このワークスペースに別の接続を追加します。',
  'channels.platform.available': '利用可能',
  'channels.platform.configure': '設定',
  'channels.platform.add': '接続を追加',
  'channels.platform.name.dingtalk': 'DingTalk',
  'channels.platform.name.feishu': 'Feishu',
  'channels.platform.name.wecom': 'WeCom',
  'channels.platform.name.generic-webhook': '汎用Webhook',
  'channels.method.title': (v) => `選択: ${v?.platform ?? 'チャンネル'} 接続`,
  'channels.method.description': (v) =>
    `このチャンネルの接続方法を選択 ${v?.platform ?? 'プラットフォーム'}.`,
  'channels.method.applicationBot': 'アプリケーションボット',
  'channels.method.applicationBot.description':
    'アプリケーションボットでメッセージを受信して返信します。',
  'channels.method.intelligentBot': 'インテリジェントボット',
  'channels.method.intelligentBot.description':
    'インテリジェントボットでメッセージを受信して返信します。',
  'channels.method.webhook': 'Webhook（送信のみ）',
  'channels.method.webhook.description':
    'カスタムボットの Webhook で設定されたグループに通知を送信します。',
  'channels.status.readyToSend': '送信可能',
  'channels.statusDescription.readyToSend':
    'ローカルの準備は完了しています。リモートの認証情報は送信時に確認されます。',
  'channels.statusDescription.notReadyToSend':
    '通知を送信する準備ができていません。',
  'channels.statusDescription.outbound': '設定された送信先に通知を送信します。',
  'channels.platform.configureNamed': (v) =>
    `設定 ${v?.platform ?? 'チャンネル'}`,
  'channels.status.stopped': '停止済み',
  'channels.status.starting': '起動中',
  'channels.health.all': 'すべて',
  'channels.health.filter': '稼働状態で絞り込む',
  'channels.health.inbound': '最終受信',
  'channels.health.outbound': '最終送信',
  'channels.health.poll': '最終ポーリング',
  'channels.health.none': '一致する送受信またはポーリングの記録はありません',
  'channels.health.noneTruncated':
    '最近の記録ウィンドウに一致する送受信またはポーリングの記録はありません',
  'channels.status.connected': '接続済み',
  'channels.status.partial': '部分的に接続',
  'channels.status.error': 'エラー',
  'channels.statusDescription.stopped':
    'オフラインのため、メッセージを受信していません。',
  'channels.statusDescription.starting': 'プラットフォームに接続しています。',
  'channels.statusDescription.connected':
    'オンラインで、メッセージを受信できます。',
  'channels.statusDescription.partial':
    '接続されていますが、一部の機能は利用できません。',
  'channels.statusDescription.error': '接続する前に対応が必要です。',
  'channels.startsWithServe': 'Qwen Code の起動時に接続',
  'channels.startsWithServe.description':
    'Qwen Code の起動後に、このチャンネルを自動的にオンラインにします。',
  'channels.unsupported.title': 'チャンネル管理はサポートされていません',
  'channels.unsupported.description':
    'チャンネル管理に対応したバージョンの Qwen Code に更新してください。',
  'channels.readOnly.title': 'チャンネル管理は読み取り専用です',
  'channels.readOnly.description':
    'チャネルを制御するには、ベアラートークンを指定して Qwen Code を再起動してください。',
  'channels.loadError.title': 'チャンネルを読み込めませんでした',
  'channels.empty.title': 'サポートされているチャンネルが設定されていません',
  'channels.empty.description':
    'WeChat、DingTalk、WeCom、Feishu、GitHub、GitLab、またはメールを設定して、このワークスペースでメッセージを受信します。',
  'channels.runtimeError': 'チャンネルのランタイムエラー',
  'channels.action.back': '戻る',
  'channels.action.refresh': '更新',
  'channels.action.start': '開始',
  'channels.action.stop': '停止',
  'channels.action.restart': '再起動',
  'channels.action.restartNamed': (v) => `再起動 ${v?.name ?? 'チャンネル'}`,
  'channels.action.startWithServeNamed': (v) =>
    `Qwen Code の起動時に接続: ${v?.name ?? 'チャンネル'}`,
  'channels.action.retry': '再試行',
  'channels.action.edit': '編集',
  'channels.action.editNamed': (v) => `編集 ${v?.name ?? 'チャンネル'}`,
  'channels.action.moreNamed': (v) => `その他の操作 ${v?.name ?? 'チャンネル'}`,
  'channels.action.delete': '削除',
  'channels.action.deleteNamed': (v) => `削除 ${v?.name ?? 'チャンネル'}`,
  'channels.delete.title': (v) => `削除 ${v?.name ?? 'チャンネル'}?`,
  'channels.delete.description':
    'チャンネルは停止され、このワークスペースから削除されます。この操作は元に戻せません。',
  'channels.delete.error': 'チャンネルは削除されませんでした',
  'channels.editor.addTitle': (v) => `設定 ${v?.platform ?? 'チャンネル'}`,
  'channels.editor.editTitle': (v) => `編集 ${v?.platform ?? 'チャンネル'}`,
  'channels.editor.addDescription':
    '登録済みのワークスペースを既存のプラットフォームアプリケーションに接続します。',
  'channels.editor.editDescription':
    '公開設定を更新するか、保存されている認証情報を明示的に変更してください。',
  'channels.editor.section.identity': 'アイデンティティ',
  'channels.editor.section.credentials': '認証情報',
  'channels.editor.section.connection': '接続',
  'channels.editor.section.routing': '通知とルーティング',
  'channels.editor.section.boundSessions': 'PR に紐づくセッション',
  'channels.editor.section.boundSessions.description':
    '監視イベントは、ライブセッションに紐づいた PR に適用されます。まず配信を有効にしてから、監視する遷移を選択してください。',
  'channels.editor.section.session': '会話管理',
  'channels.editor.section.access': 'アクセス制御',
  'channels.editor.section.access.description':
    'ダイレクトメッセージとグループのアクセスを個別に設定します。',
  'channels.editor.draftPreview': '下書きのプレビュー',
  'channels.editor.draftPreview.incompatibleWithNamedTasks':
    '名前付きタスクと競合',
  'channels.editor.section.advanced': '詳細設定',
  'channels.editor.section.advanced.description':
    '接続、ルーティング、セッション動作に関する、変更頻度の低い調整設定です。',
  'channels.editor.section.advanced.configuredCount': (v) =>
    `${v?.count ?? 0} 設定済み`,
  'channels.editor.session.isolation': '会話の分離',
  'channels.editor.instanceName': 'インスタンス名',
  'channels.editor.instanceNamePlaceholder': '例: release-bot',
  'channels.editor.workspace': 'ワークスペース',
  'channels.editor.workspace.description':
    'メッセージ、セッション、Channel の設定はこのワークスペースに属します。デフォルトではプライマリワークスペースが選択されます。',
  'channels.editor.workspace.lockedDescription':
    '設定済みのチャンネルは、そのワークスペースに紐づいたままになります。別のワークスペースを使用するには、別のインスタンスを作成してください。',
  'channels.editor.environmentReference': '$ENV_VAR 対応',
  'channels.editor.field.sessionScope': 'セッションスコープ',
  'channels.editor.field.sessionScope.description':
    'どの受信会話が 1 つのエージェントセッションを共有するかを制御します。',
  'channels.editor.field.sessionScope.option.user': 'ユーザーとチャットごと',
  'channels.editor.field.sessionScope.option.thread': 'スレッドごと',
  'channels.editor.field.sessionScope.option.chat_thread':
    'チャットとスレッドごと',
  'channels.editor.field.sessionScope.option.single': '1 つの共有セッション',
  'channels.qrLogin.title': 'QR コードでバインド',
  'channels.qrLogin.description':
    'QQ モバイルアプリでスキャンしてボットを連携します。シークレットはこのマシン内に保持されます。',
  'channels.qrLogin.start': 'スキャンして連携',
  'channels.qrLogin.refresh': '新しいコード',
  'channels.qrLogin.waiting': 'QR コードを準備中…',
  'channels.qrLogin.scanHint':
    'スマートフォンで QQ を開き、このコードをスキャンしてください。',
  'channels.qrLogin.imageAlt': 'QQ ボット連携用 QR コード',
  'channels.qrLogin.bound':
    'Bot を紐付けました。チャンネルは新しい認証情報を使用します。',
  'channels.qrLogin.failed': 'バインドに失敗しました',
  'channels.qrLogin.expired':
    'コードの有効期限が切れました。新しいコードをリクエストしてください。',
  'channels.qrLogin.cancelled': 'バインドをキャンセルしました。',
  'channels.qrLogin.error': 'QR コードによる連携を完了できませんでした。',
  'channels.editor.field.dingtalk.clientId': 'クライアント ID (AppKey)',
  'channels.editor.field.dingtalk.clientSecret':
    'クライアントシークレット (AppSecret)',
  'channels.editor.field.webhook.webhookUrl': 'Webhook URL',
  'channels.editor.field.webhook.webhookUrl.description':
    'カスタムボットの秘密の Webhook アドレスです。',
  'channels.editor.field.webhook.signingSecret': '署名シークレット',
  'channels.editor.field.webhook.signingSecret.description':
    'カスタムボットの署名検証が有効な場合は必須です。',
  'channels.editor.field.genericWebhook.webhookUrl': 'Webhook URL',
  'channels.editor.field.genericWebhook.webhookUrl.description':
    '受信側の HTTPS エンドポイントです。ローカルまたはプライベートなエンドポイントには、下の詳細設定が必要です。',
  'channels.editor.field.genericWebhook.bearerToken': 'Bearer トークン',
  'channels.editor.field.genericWebhook.bearerToken.description':
    'Authorization ヘッダーで送信するトークン（任意）。受信側で必要としない場合は空欄のままにしてください。',
  'channels.editor.field.genericWebhook.allowPrivateNetwork':
    'ローカルおよびプライベートエンドポイントを許可',
  'channels.editor.field.genericWebhook.networkDescription':
    'このエンドポイントのネットワークアクセス。',
  'channels.editor.field.genericWebhook.allowPrivateNetwork.description':
    'このエンドポイントで HTTP を含むローカルアドレスまたはプライベートアドレスの使用を許可します。localhost は Qwen Code デーモンのホストまたはコンテナを指します。公開エンドポイントには引き続き HTTPS が必要です。',
  'channels.editor.field.weixin.groupPolicy': 'グループポリシー',
  'channels.editor.field.weixin.groupPolicy.description':
    'WeChat iLink Bot はダイレクトメッセージのみに対応しているため、グループは無効のままです。',
  'channels.editor.field.weixin.groupPolicy.option.disabled': '無効',
  'channels.editor.field.weixin.allowedUsers': '事前承認済みユーザー (任意)',
  'channels.editor.field.weixin.allowedUsers.description':
    '空欄のままにして、下の "承認待ちリクエスト" で承認してください — 承認した内容は記憶されます。ここに入力するのは、プラットフォームのユーザー ID（oAbCd…@im.wechat のような形式）がすでに分かっている相手を事前承認する場合のみにしてください。WeChat の名前やハンドルはここでは一致せず、警告なしに無視されます。',
  'channels.weixin.title': 'WeChat アカウント',
  'channels.weixin.description':
    'WeChat で QR コードをスキャンしてログインします。このアカウントは、このデーモン上のすべての WeChat チャネルで共有されます。',
  'channels.weixin.loggedIn': 'ログイン済み',
  'channels.weixin.loggedOut': '未ログイン',
  'channels.weixin.login': 'QR コードでログイン',
  'channels.weixin.relogin': '再ログイン',
  'channels.weixin.logout': 'ログアウト',
  'channels.weixin.refresh': 'QRコードを更新',
  'channels.weixin.waiting': 'WeChat で QR コードをスキャンしてください。',
  'channels.weixin.preparing': '新しい QR コードを準備中…',
  'channels.weixin.scanned':
    'スキャン済みです。スマートフォンで確認してください。',
  'channels.weixin.ready': 'WeChat に接続しました。',
  'channels.weixin.expired':
    'QR コードの有効期限が切れました。更新してもう一度お試しください。',
  'channels.weixin.error':
    'WeChat のログインに失敗しました。もう一度お試しください。',
  'channels.weixin.credentialsError':
    'WeChat に接続しましたが、デーモンが認証情報を保存できませんでした。ホームディレクトリが書き込み可能であることを確認してから、もう一度お試しください。',
  'channels.weixin.unsupported':
    'このデーモンは WeChat ログインに対応していません。デーモンを更新するか、ホストで "qwen channel configure-weixin" を実行してください。',
  'channels.weixin.restartHint':
    'すでに実行中のチャンネルは、再起動するまで以前のアカウントを使用し続けます。',
  'channels.weixin.userId': (v) => `ユーザー ID: ${v?.id ?? ''}`,
  'channels.weixin.savedAt': (v) => `ログイン日時 ${v?.time ?? ''}`,
  'channels.weixin.qrAlt': 'WeChat ログイン用 QR コード',
  'channels.weixin.openUrl': 'ログイン URL を開く',
  'channels.editor.field.wecom.botId': 'Bot ID',
  'channels.editor.field.wecom.secret': 'Bot シークレット',
  'channels.editor.field.wecom.wsUrl': 'WebSocket URL',
  'channels.editor.field.feishu.clientId': 'アプリ ID',
  'channels.editor.field.feishu.clientSecret': 'アプリシークレット',
  'channels.editor.field.github.token': 'パーソナルアクセストークン',
  'channels.editor.field.github.token.description':
    '"notifications" スコープを持つクラシック PAT（任意）。ローカルの gh 認証より優先されます',
  'channels.editor.field.github.token.localGhHint':
    'ローカルの gh 認証が選択されています。ここではトークンを編集できず、保存されているトークンは保存時に削除されます。',
  'channels.editor.field.github.allowedRepos': '許可するリポジトリ',
  'channels.editor.field.github.allowedRepos.description':
    'リポジトリのフルネームをカンマ区切りで指定します（例: owner/repo）。',
  'channels.editor.field.github.allowedRepos.placeholder': 'owner/repo',
  'channels.editor.field.gitlab.allowedRepos': '許可するプロジェクト',
  'channels.editor.field.gitlab.allowedRepos.description':
    'プロジェクトパスをカンマ区切りで指定します（例: group/subgroup/project）。',
  'channels.editor.field.gitlab.allowedRepos.placeholder': 'group/project',
  'channels.editor.field.github.useLocalGh': 'ローカルの GitHub CLI 認証を使用',
  'channels.editor.field.github.useLocalGh.description':
    'トークンが設定されていない場合、デーモンホストのアカウント全体の gh ログインを明示的に再利用します',
  'channels.editor.field.github.baseUrl': 'API ベース URL',
  'channels.editor.field.github.baseUrl.description':
    'GitHub Enterprise APIのルート（例: https://ghe.example.com/api/v3）。github.comの場合は空のままにしてください',
  'channels.editor.field.github.pollInterval': 'ポーリング間隔 (ms)',
  'channels.editor.field.github.pollInterval.description':
    'GitHub の新しい通知を確認する間隔。空欄の場合は 60000 (1 分) になります。定常状態のポーリングは、エンドポイントの X-Poll-Interval がそれより大きい場合はその値に引き上げられ、PR の監視も同じ間隔になるため、値を小さくしても検出は速くなりません。デフォルトではヘッダーも 60 秒です。',
  'channels.editor.field.github.repositorySettings': 'リポジトリごとの設定',
  'channels.editor.field.github.repositorySettings.description':
    '許可リストに登録された各リポジトリは、ここでオーバーライドするまで以下のチャネル全体の設定を継承します。',
  'channels.editor.field.github.requireMention': 'メンションを必須にする',
  'channels.editor.field.github.requireMention.inheritOn':
    '継承（メンション必須）',
  'channels.editor.field.github.requireMention.inheritOff':
    '継承（メンションなしで応答）',
  'channels.editor.field.github.requireMention.on': 'メンションを必須にする',
  'channels.editor.field.github.requireMention.off': 'メンションなしで回答',
  'channels.editor.field.github.repositorySenders': '発言できるユーザー',
  'channels.editor.field.github.repositorySenders.inheritOpen': '継承（全員）',
  'channels.editor.field.github.repositorySenders.inheritAllowlist':
    '継承（許可リストのみ）',
  'channels.editor.field.github.repositorySenders.open': '全員',
  'channels.editor.field.github.repositorySenders.allowlist': '許可リストのみ',
  'channels.editor.field.github.repositorySpeakers': '許可する発言者',
  'channels.editor.field.github.repositorySpeakers.placeholder': 'alice, bob',
  'channels.editor.field.github.repositorySpeakers.description':
    'このリポジトリでタスクを開始できるGitHubログイン。空の場合は誰も開始できません。',
  'channels.editor.field.github.repositorySpeakers.inherited':
    'このリポジトリで許可するGitHubログイン。空の場合はチャンネル全体のリストを使用します。',
  'channels.editor.field.gitlab.repositorySpeakers.description':
    'このプロジェクトでタスクを開始できるGitLabユーザー名。空の場合は誰も開始できません。',
  'channels.editor.field.gitlab.repositorySpeakers.inherited':
    'このプロジェクトで許可するGitLabユーザー名。空の場合はチャンネル全体のリストを使用します。',
  'channels.editor.field.github.retainedRepositorySettings.title':
    'リポジトリ設定は引き続き適用されます',
  'channels.editor.field.github.retainedRepositorySettings.description': (v) =>
    `グループポリシーで許可リストを使用しなくなった後も、これらのリポジトリは独自の発言者およびメンション設定を保持します: ${v?.repositories ?? ''}. 編集するには、グループポリシーを Allowlist に戻してください。`,
  'channels.editor.field.github.retainedRepositorySettings.disabled.title':
    'リポジトリ設定は保持されますが適用されません',
  'channels.editor.field.github.retainedRepositorySettings.disabled.description':
    (v) =>
      `グループポリシーが無効になっているため、リポジトリのトラフィックは処理されません。これらのリポジトリは独自の発言者とメンションの設定を保持しており、ポリシーがグループのトラフィックを許可すると再び適用されます: ${v?.repositories ?? ''}. 編集するには、グループポリシーを Allowlist に戻してください。`,
  'channels.editor.field.github.groupPolicy': 'グループポリシー',
  'channels.editor.field.github.groupPolicy.description':
    '通知を流すには "Open"、"Allowlist"、"Pairing" のいずれかにする必要があります',
  'channels.editor.field.github.reasonFilter': '理由フィルター',
  'channels.editor.field.github.reasonFilter.description':
    '任意。チェックした理由の通知のみが処理されます。すべての理由のチェックを外すと、すべて処理されます。',
  'channels.editor.field.github.reasonFilter.option.mention':
    'mention — ボットが @メンションされました',
  'channels.editor.field.github.reasonFilter.option.review_requested':
    'review_requested — ボットまたは所属するチームがプルリクエストのレビューを依頼されました',
  'channels.editor.field.github.reasonFilter.option.assign':
    'assign — ボットが Issue の担当者に割り当てられました',
  'channels.editor.field.github.reasonFilter.option.author':
    'author — ボットがスレッドを作成しました',
  'channels.editor.field.github.reasonFilter.option.comment':
    'comment — ボットがスレッドにコメントした',
  'channels.editor.field.github.reasonFilter.option.ci_activity':
    'ci_activity — ボットがトリガーしたワークフローの実行が完了しました',
  'channels.editor.field.github.reasonFilter.option.manual':
    'manual — ボットが Issue またはプルリクエストからスレッドを購読しました',
  'channels.editor.field.github.reasonFilter.option.state_change':
    'state_change — ボットが issue のクローズなど、スレッドの状態を変更しました',
  'channels.editor.field.github.reasonFilter.option.subscribed':
    'subscribed — ボットがリポジトリをウォッチしています',
  'channels.editor.field.github.reasonFilter.option.team_mention':
    'team_mention — ボットが所属するチームが @メンションされた',
  'channels.editor.field.github.reasonFilter.option.security_alert':
    'security_alert — GitHub がリポジトリでセキュリティ脆弱性を検出しました',
  'channels.editor.field.github.reasonFilter.option.approval_requested':
    'approval_requested — ボットにデプロイのレビューと承認が依頼されました',
  'channels.editor.field.github.reasonFilter.option.invitation':
    'invitation — ボットがリポジトリへのコントリビュート招待を承認した',
  'channels.editor.field.github.reasonFilter.option.member_feature_requested':
    'member_feature_requested — 組織のメンバーが Copilot などの機能の有効化を要求しました',
  'channels.editor.field.github.reasonFilter.option.security_advisory_credit':
    'security_advisory_credit — ボットがセキュリティアドバイザリへの貢献に対してクレジットされました',
  'channels.editor.field.github.repoFilterMode': 'リポジトリフィルター',
  'channels.editor.field.github.repoFilterMode.description':
    '受信する通知をリポジトリで絞り込みます。セッションに紐づいた PR の通知も絞り込まれますが、その PR 状態の監視イベントのみフィルターを通過します。',
  'channels.editor.field.github.repoFilterMode.option.off':
    'オフ — すべてのリポジトリ',
  'channels.editor.field.github.repoFilterMode.option.allowlist':
    '許可リスト — リストに記載されたリポジトリのみ',
  'channels.editor.field.github.repoFilterMode.option.blocklist':
    'ブロックリスト — 一覧のリポジトリ以外すべて',
  'channels.editor.field.github.repoFilter': '絞り込み対象のリポジトリ',
  'channels.editor.field.github.repoFilter.description':
    'owner/repo 形式の名前をカンマ区切りで指定します。リポジトリや PR の URL を貼り付けることもできます。保存時に owner/repo 形式に短縮されます。',
  'channels.editor.field.github.deliverToBoundSessions':
    'PR に紐づくセッションへ配信',
  'channels.editor.field.github.deliverToBoundSessions.description':
    'ライブセッションに紐づいた PR のイベントを、チャネル所有のセッションではなく、そのセッションにプロンプトとして配信します。デーモン管理のチャネルが必要です。',
  'channels.editor.field.github.requireBoundWatch':
    'レビュー/検証セッションでアクティブな監視を必須にする',
  'channels.editor.field.github.requireBoundWatch.description':
    'その PR をアクティブに監視している間のみ、review/verify にバインドされたセッションにイベントを配信します（/autofix-pr の watch または /verify-pr --watch）。ワンショットの /review および /verify-pr セッションはバインドされたままですが、何も受信しません。対象となるセッションがないイベントは、公開返信ではなく非公開で終了します。「PR バインドセッションへの配信」が必要です。監視状態が不明な場合（検出失敗）は配信を継続します。',
  'channels.editor.field.github.requireBoundWatch.disabledHint':
    'アクティブなウォッチを必須にするには、上の "PR に紐づくセッションに配信" を有効にしてください。',
  'channels.editor.field.github.prCommentWatch': 'PR コメント監視',
  'channels.editor.field.github.prCommentWatch.description':
    'バインドされた PR 上の同一アカウントの会話コメントとインラインレビューコメントをポーリングし、新しいコメントを、そのコメントを投稿していないすべてのバインド済みセッションに配信します。デフォルトで有効です。無効にするにはオフにしてください。「Deliver To PR-Bound Sessions」が必要です。',
  'channels.editor.field.github.trustedCiBotLogin':
    '信頼する CI ボットのログイン名',
  'channels.editor.field.github.trustedCiBotLogin.description':
    '信頼できる CI 失敗巡回ボットの GitHub ログイン（任意）。Deliver To PR-Bound Sessions と併せて設定すると、検証済みの CI 失敗通知が、デーモンの PR 監視の観測結果と非公開の重複排除レシートを共有します。',
  'channels.editor.field.github.prWatchEvents': 'PR 監視イベント',
  'channels.editor.field.github.prWatchEvents.description':
    '非推奨です。デーモンが PR の状態遷移を検出するようになりました。デーモン設定で serve.sessionPrWatch を構成してください。この設定が未構成で、かつ Deliver To PR-Bound Sessions がオンの間は、1 つのマイナーリリースに限りこのキーは受け入れられ、このチャンネルの Web ホスト上の PR に対するホスト別エイリアスとして読み取られます。',
  'channels.editor.field.github.prWatchEvents.disabledHint':
    'ウォッチイベントを選択するには、上の "PR に紐づくセッションに配信" を有効にしてください。',
  'channels.editor.field.github.prWatchEvents.option.ci_failure':
    'ci_failure — head コミットで CI チェックが失敗する',
  'channels.editor.field.github.prWatchEvents.option.merge_conflict':
    'merge_conflict — PR でマージ競合が発生しました',
  'channels.editor.field.github.prWatchEvents.option.head_change':
    'head_change — PR の head コミットが変更される',
  'channels.editor.field.github.prWatchEvents.option.state_change':
    'state_change — PR がマージまたはクローズされました',
  'channels.editor.field.github.boundSessionActions':
    '紐付け済みセッションのアクション',
  'channels.editor.field.github.boundSessionActions.description':
    '任意。PR に紐づくセッションへ配信される指示テンプレートです。以下からイベントキーを選択してください。ロール接頭辞（review:、verify:、fix:）を付けると、そのバインディングロールのみが対象になります。Deliver To PR-Bound Sessions が必要です。一致するキーを持つ各ロールにそれぞれ配信され、キーのないロールはそのイベントをスキップします。変数: %repo%、%pr%、%url%、%title%、%event%、%sender%、%role%。% をそのまま出力するには %% を使用します。空欄の場合は既定の汎用プロンプトを使用します。',
  'channels.editor.field.github.boundSessionActions.disabledHint':
    'テンプレートを追加するには、上の "PR に紐づくセッションに配信" を有効にしてください。',
  'channels.editor.field.github.boundSessionActions.group.any': '任意のロール',
  'channels.editor.field.github.boundSessionActions.group.review':
    'review — コードレビューセッション',
  'channels.editor.field.github.boundSessionActions.group.verify':
    'verify — 検証セッション',
  'channels.editor.field.github.boundSessionActions.group.fix':
    'fix — 修正セッション',
  'channels.editor.field.github.boundSessionActions.empty':
    'テンプレートはまだ設定されていません。',
  'channels.editor.field.github.boundSessionActions.addPlaceholder':
    'テンプレートを追加…',
  'channels.editor.field.gitlab.action_prompt_template.empty':
    'テンプレートはまだ設定されていません。',
  'channels.editor.field.gitlab.action_prompt_template.addPlaceholder':
    'テンプレートを追加…',
  'channels.editor.record.addPlaceholder': 'エントリを追加…',
  'channels.editor.record.empty': 'エントリはまだ設定されていません。',
  'channels.editor.record.remove': (v) => `削除 ${v?.key ?? ''}`,
  'channels.editor.field.gitlab.token': 'パーソナルアクセストークン',
  'channels.editor.field.gitlab.token.description':
    '"read_api" + "api" スコープを持つ PAT',
  'channels.editor.field.gitlab.baseUrl': 'インスタンス URL',
  'channels.editor.field.gitlab.baseUrl.description':
    'セルフホストインスタンスの URL (例: https://gitlab.example.com)。gitlab.com の場合は空のままにしてください',
  'channels.editor.field.gitlab.groupPolicy': 'グループポリシー',
  'channels.editor.field.gitlab.groupPolicy.description':
    'ToDo を処理するには "Open"、"Allowlist"、"Pairing" のいずれかにする必要があります',
  'channels.editor.field.gitlab.action_prompt_template':
    'アクションテンプレート',
  'channels.editor.field.gitlab.action_prompt_template.description':
    'テンプレートが設定されているアクションのみ処理され、それ以外はスキップされます。テンプレート変数: %project%、%project_url%、%author%、%target_type%、%iid%、%title%、%description%、%todo_id%。% をそのまま出力するには %% を使用します。「mentioned」の例: プロジェクト: %project% | 作成者: %author% | タイトル: %title%',
  'channels.editor.field.gitlab.action_prompt_template.option.mentioned':
    'メンション — コメントまたは説明で @bot が指定された',
  'channels.editor.field.gitlab.action_prompt_template.option.directly_addressed':
    '直接指名 — コメントが @bot で始まる',
  'channels.editor.field.gitlab.action_prompt_template.option.assigned':
    '割り当て済み — ボットがイシューまたは MR に割り当てられた',
  'channels.editor.field.gitlab.action_prompt_template.option.review_requested':
    'レビュー依頼 — ボットが MR のレビュアーとして依頼されました',
  'channels.editor.field.gitlab.action_prompt_template.option.approval_required':
    '承認が必要 — MR にはボットの承認が必要です',
  'channels.editor.field.gitlab.action_prompt_template.option.marked':
    'マーク済み — 誰かがボットのコメント/issue/MR にスターを付けた',
  'channels.editor.field.gitlab.action_prompt_template.option.build_failed':
    'ビルド失敗 — Bot のブランチ/MR で CI/CD パイプラインが失敗',
  'channels.editor.field.gitlab.action_prompt_template.option.unmergeable':
    'マージ不可 — MR がマージできなくなります (競合)',
  'channels.editor.field.gitlab.action_prompt_template.option.merge_train_removed':
    'マージトレインから削除 — MR がマージトレインから削除された',
  'channels.editor.field.email.address': 'メールボックスアドレス',
  'channels.editor.field.email.imapHost': 'IMAP ホスト',
  'channels.editor.field.email.imapUser': 'IMAP ユーザー名',
  'channels.editor.field.email.imapPassword': 'IMAP パスワード',
  'channels.editor.field.email.smtpHost': 'SMTP ホスト',
  'channels.editor.field.email.smtpUser': 'SMTP ユーザー名',
  'channels.editor.field.email.smtpPassword': 'SMTP パスワード',
  'channels.editor.field.email.folder': 'IMAP フォルダー',
  'channels.editor.field.email.imapPort': 'IMAP ポート',
  'channels.editor.field.email.smtpPort': 'SMTP ポート',
  'channels.editor.field.email.imapSecure': 'IMAP 暗黙的 TLS',
  'channels.editor.field.email.imapSecure.description':
    '無効にすると、STARTTLS が必須になります。',
  'channels.editor.field.email.smtpSecure': 'SMTP Implicit TLS',
  'channels.editor.field.email.smtpSecure.description':
    '無効にすると、STARTTLS が必須になります。',
  'channels.editor.field.email.proactiveRecipients': 'プロアクティブな受信者',
  'channels.editor.field.email.proactiveRecipients.description':
    'メールアドレスのみを明示的に指定します。空欄にするとプロアクティブなメール送信は無効になります。',
  'channels.editor.field.email.pollInterval': 'ポーリング間隔 (ms)',
  'channels.editor.field.email.maxMessageBytes':
    'メッセージサイズ上限 (バイト)',
  'channels.editor.field.email.maxAttachmentBytes':
    '添付ファイルのサイズ上限 (バイト)',
  'channels.editor.field.email.maxTextLength': 'テキストの文字数上限',
  'channels.editor.field.email.allowedUsers': '許可するメールアドレス',
  'channels.editor.field.email.allowedUsers.description':
    'プライベート会話を開始できるメールアドレス（表示名なし）をカンマ区切りで指定します。',
  'channels.editor.field.email.operators': 'セッションオペレーターアドレス',
  'channels.editor.field.email.operators.description':
    '共有セッションでツールの使用を承認し、/cancel、/clear、/loop を実行できるメールアドレス（表示名なし）をカンマ区切りで指定します。',
  'channels.editor.secret.environment': '環境変数に保存',
  'channels.editor.secret.stored': '安全に保存',
  'channels.editor.secret.preserve': '保持',
  'channels.editor.secret.replace': '置換',
  'channels.editor.secret.clear': 'クリア',
  'channels.editor.secret.placeholder': (v) => `Enter ${v?.label ?? 'secret'}`,
  'channels.editor.secret.clearHint': 'この認証情報は保存時に削除されます。',
  'channels.editor.field.shared.outputMode': '出力モード',
  'channels.editor.field.shared.outputMode.description':
    'タスク全体の最終結果、アシスタントの各完全な応答、または各ターンの最後の返信のいずれかを選択します。デフォルトはターンごとです。メインの応答はバックグラウンドの追加処理とは独立して完了します。カードと通常のメッセージに適用されます。',
  'channels.editor.field.shared.outputMode.option.per_task': 'タスクごと',
  'channels.editor.field.shared.outputMode.option.per_response':
    'レスポンスごと',
  'channels.editor.field.shared.outputMode.option.per_turn':
    'ターンごと (デフォルト)',
  'channels.editor.field.shared.privatePolicy':
    'ダイレクトメッセージのポリシー',
  'channels.editor.field.dws.privatePolicy': 'ダイレクトメッセージのポリシー',
  'channels.editor.field.dws.privatePolicy.description':
    'ダイレクトメッセージ、ドキュメント通知、ネイティブ ToDo のタスクを開始できるユーザーを制御します。',
  'channels.editor.field.shared.privatePolicy.description':
    'このチャンネルと直接会話を開始できるユーザーを選択します。',
  'channels.editor.field.shared.privatePolicy.option.disabled': '無効',
  'channels.editor.field.shared.privatePolicy.option.pairing': 'ペアリング',
  'channels.editor.field.shared.privatePolicy.option.allowlist': '許可リスト',
  'channels.editor.field.shared.privatePolicy.option.open': '開く',
  'channels.editor.field.shared.allowedUsers': '許可するユーザー ID',
  'channels.editor.field.shared.allowedUsers.description':
    'ペアリングなしでプライベート会話を開始できる、固定のユーザー ID をカンマ区切りで指定します。',
  'channels.editor.field.shared.groupPolicy': 'グループポリシー',
  'channels.editor.field.shared.groupPolicy.description':
    'このチャンネルを使用できるグループ会話を選択します。',
  'channels.editor.field.shared.groupPolicy.option.disabled': '無効',
  'channels.editor.field.shared.groupPolicy.option.pairing': 'ペアリング',
  'channels.editor.field.shared.groupPolicy.option.allowlist': '許可リスト',
  'channels.editor.field.shared.groupPolicy.option.open': '開く',
  'channels.editor.field.shared.allowedGroupIds': '許可するグループ ID',
  'channels.editor.field.shared.allowedGroupIds.description':
    'この Channel の使用を許可する、固定のチャット ID またはリポジトリ ID をカンマ区切りで指定します。',
  'channels.editor.field.shared.allowedGroupIds.placeholder':
    'group-a, group-b',
  'channels.editor.field.shared.groupSenders': 'グループで発言できるユーザー',
  'channels.editor.field.shared.groupSenders.description':
    '許可されたすべてのグループに適用されます。個別のグループは settings.json で別々に設定できます。',
  'channels.editor.field.shared.groupSenders.option.open':
    '任意のグループメンバー',
  'channels.editor.field.shared.groupSenders.option.allowlist':
    'リストに記載されたメンバーのみ',
  'channels.editor.field.shared.groupAllowedUsers':
    '許可するグループメンバー ID',
  'channels.editor.field.shared.groupAllowedUsers.description':
    'グループで会話できる固定のユーザー ID をカンマ区切りで指定します。ダイレクトメッセージ用の許可ユーザー ID とは別です。',
  'channels.editor.field.shared.groupAllowedUsers.placeholder':
    'user-a, user-b',
  'channels.editor.field.shared.operators': 'セッションオペレーター',
  'channels.editor.field.shared.operators.description':
    '共有セッションでツールの使用を承認し、/cancel、/clear、/loop を実行できるユーザー ID をカンマ区切りで指定します。空欄の場合、共有セッションの操作権限は付与されません。',
  'channels.editor.field.shared.sessionScope': '会話の分離',
  'channels.editor.field.shared.sessionScope.description':
    '会話間で永続的なエージェントコンテキストを共有する方法を選択します。',
  'channels.editor.field.shared.sessionScope.option.user': 'ユーザー別',
  'channels.editor.field.shared.sessionScope.option.thread':
    'スレッド別 (レガシー)',
  'channels.editor.field.shared.sessionScope.option.chat_thread':
    'チャットまたはスレッド別',
  'channels.editor.field.shared.sessionScope.option.single': 'すべて共有',
  'channels.editor.field.shared.sessionScope.detail.user':
    '同じユーザーのメッセージは 1 つの会話で続き、ユーザー同士は分離されます。',
  'channels.editor.field.shared.sessionScope.detail.thread':
    '既存の Channel セッションで使用されている従来のスレッドルーティングを維持します。',
  'channels.editor.field.shared.sessionScope.detail.chat_thread':
    '同じグループまたはトピック内のメッセージは 1 つの会話を共有します。共同作業に最適です。',
  'channels.editor.field.shared.sessionScope.detail.single':
    'すべてのメッセージが 1 つの会話を共有します。単一ボットの当番チャンネルに最適です。',
  'channels.editor.field.shared.multiSession': '名前付きタスク',
  'channels.editor.field.shared.instructions': '指示',
  'channels.editor.field.shared.instructions.description':
    '各チャネルセッションのコンテキストに注入されるガイダンス。これを設定すると、独自のデフォルトガイダンスを置き換えるチャネルもあります。',
  'channels.editor.field.shared.multiSession.description':
    'デーモン管理モードで、名前付きタスクの所有者スコープのカタログを個別に保持します。',
  'channels.editor.policy.disabled.title': '無効',
  'channels.editor.policy.disabled.description':
    'プライベート会話を無効にします。',
  'channels.editor.policy.allowlist.title': '許可リスト',
  'channels.editor.policy.allowlist.description':
    'リストにあるユーザーのみプライベート会話を開始できます。',
  'channels.editor.policy.pairing.title': 'ペアリング',
  'channels.editor.policy.pairing.description':
    '相手にはペアリングコードが渡され、あなたが承認するとチャットできるようになります。',
  'channels.editor.pairing.title': '保留中のリクエスト',
  'channels.editor.pairing.description':
    'アクセスを承認する前に、共有されたコードを照合してください。承認は即座に有効になります。保存やキャンセルでは取り消せません。',
  'channels.editor.pairing.subject.group': (v) =>
    `グループ: ${v?.name ?? '不明'}`,
  'channels.editor.pairing.requestedBy': (v) =>
    `リクエスト者: ${v?.sender ?? '不明'}`,
  'channels.editor.pairing.refresh': 'ペアリングリクエストを更新',
  'channels.editor.pairing.approve': '承認',
  'channels.editor.pairing.approveFor': (v) =>
    `承認 ${v?.sender ?? 'リクエスト'}、コード ${v?.code ?? ''}`,
  'channels.editor.pairing.approved': (v) =>
    `${v?.sender ?? 'この人物'} はこの Channel を使用できるようになりました。`,
  'channels.editor.pairing.error': 'ペアリングリクエストを更新できませんでした',
  'channels.editor.pairing.unavailable':
    'ペアリングリクエストは一時的に利用できません。再試行してください。',
  'channels.editor.pairing.retry': '再試行',
  'channels.editor.pairing.empty.title': '保留中のリクエストはありません',
  'channels.editor.pairing.empty.description':
    '誰かがボットにメッセージを送ると、新しいリクエストがここに表示されます。',
  'channels.editor.pairing.saveFirst.title':
    '先にペアリングモードを保存してください',
  'channels.editor.pairing.saveFirst.description':
    'このチャンネルをペアリングモードで保存すると、保留中のリクエストがここに表示されます。',
  'channels.editor.pairing.approvals.title': 'ペアリングの承認',
  'channels.editor.pairing.approvals.description':
    'このチャンネルでペアリングにより承認されたユーザー ID とグループ ID。',
  'channels.editor.pairing.approvals.refresh': 'ペアリング承認を更新',
  'channels.editor.pairing.approvals.revoke': '取り消し',
  'channels.editor.pairing.approvals.revokeFor': (v) =>
    `取り消す ${v?.senderId ?? 'ペアリング承認'}`,
  'channels.editor.pairing.approvals.revoked': (v) =>
    `ペアリング承認: ${v?.senderId ?? 'この送信者'} は取り消されました。`,
  'channels.editor.pairing.approvals.error':
    'ペアリングの承認を更新できませんでした',
  'channels.editor.pairing.approvals.unavailable':
    'ペアリングの承認は一時的に利用できません。再試行してください。',
  'channels.editor.pairing.approvals.empty.title': 'ペアリング承認はありません',
  'channels.editor.pairing.approvals.empty.description':
    '承認済みのユーザー ID とグループ ID がここに表示されます。',
  'channels.editor.pairing.approvals.confirm.title': (v) =>
    `ペアリング承認を取り消す: ${v?.senderId || 'この送信者'}?`,
  'channels.editor.pairing.approvals.confirm.description':
    'ペアリングで作成された承認のみが削除されます。チャンネルの許可リストで設定したアクセスは変更されません。',
  'channels.editor.pairing.approvals.confirm.action': '承認を取り消す',
  'channels.editor.pairing.allowlist.title': '設定済みの許可リスト',
  'channels.editor.pairing.allowlist.description':
    '許可リストに設定されたユーザーは、ペアリングの承認が取り消された後も許可されたままになります。',
  'channels.editor.policy.open.title': '開く',
  'channels.editor.policy.open.description':
    'ボットにアクセスできる人なら誰でも会話を開始できます。',
  'channels.editor.validation.required': (v) =>
    `${v?.label ?? 'このフィールド'} は必須です。`,
  'channels.editor.validation.credential':
    'トークンを入力するか、ローカルの GitHub CLI 認証を有効にしてください。',
  'channels.editor.validation.duplicate':
    'この名前のチャンネルは既に存在します。',
  'channels.editor.validation.invalidName':
    '別のインスタンス名を選択してください。',
  'channels.editor.validation.invalidGroupId':
    '__proto__、constructor、prototype 以外のグループ ID を入力してください。',
  'channels.editor.validation.invalidRepoId':
    '各リポジトリを owner/repo の形式で入力してください。',
  'channels.editor.validation.invalidProjectPath':
    '各プロジェクトをパス形式で入力してください（例: group/subgroup/project）。',
  'channels.editor.validation.conflictingRepoAliases':
    'このチャンネルでは、同じリポジトリが表記の異なる設定で 2 回登録されています（例: Owner/repo と owner/repo）。保存する前に settings.json からどちらかのエントリを削除してください。',
  'channels.editor.validation.conflictingProjectAliases':
    'このチャンネルでは、同じプロジェクトが表記の異なる設定で 2 回登録されています（例: Group/Project と group/project）。保存する前に settings.json からどちらかのエントリを削除してください。',
  'channels.editor.validation.invalidGroupEntry': (v) =>
    `このチャンネルには、オブジェクトではないグループエントリが保存されています: ${v?.repositories ?? ''}. そのエントリがある間、デーモンはすべての保存を拒否し、フォームには対応する行がありません。settings.json のそのエントリを修正または削除してから、チャンネルを再読み込みしてください。`,
  'channels.editor.validation.invalidOption':
    '許可リストにない値を削除します。',
  'channels.editor.validation.requiresUserScope':
    '会話の分離で「ユーザー別」を選ぶか、「名前付きタスク」を無効にしてください。',
  'channels.editor.validation.requiresBoundDeliveryForActions':
    '「PR に紐づくセッションへ配信」を有効にするか、アクションテンプレートを削除してください。',
  'channels.editor.validation.requiresBoundDeliveryForWatchGate':
    'アクティブなウォッチを必須にするには、"PR に紐づくセッションに配信" を有効にしてください。',
  'channels.editor.validation.repoFilterRequired':
    'リポジトリを 1 つ以上指定するか、リポジトリフィルターをオフに設定してください。',
  'channels.editor.validation.number': '有効な数値を入力してください。',
  'channels.editor.validation.outOfRange': (v) => {
    const lower =
      v?.minInclusive !== undefined
        ? `少なくとも ${v.minInclusive}`
        : v?.min !== undefined
          ? `より大きい ${v.min}`
          : undefined;
    if (lower !== undefined && v?.max !== undefined) {
      return `Enter a number ${lower} and at most ${v.max}.`;
    }
    if (v?.max !== undefined) return `Enter a number at most ${v.max}.`;
    return `数値を入力してください ${lower ?? '0 より大きい'}.`;
  },
  'channels.editor.validation.policy': 'アクセスポリシーを選択してください。',
  'channels.editor.saveError': '変更は保存されませんでした',
  'channels.editor.reloadLatest': '最新を再読み込み',
  'channels.editor.cancel': 'キャンセル',
  'channels.editor.save': '保存',
  'localControl.open': 'モバイルアクセス',
  'localControl.expires': (v) =>
    `ワンタイム QR · 有効期限まで ${v?.seconds ?? ''}秒 · 自動更新`,
  'localControl.expired':
    'QR コードの有効期限が切れました。新しいコードを取得しています…',
  'localControl.retry': '再試行',
  'localControl.noNetwork':
    'ローカルネットワークアドレスを利用できません。スマートフォンからアクセスできるアドレスで Web Shell を開いてください。',
  'localControl.securePairing':
    'スキャンして、このデーモンが再起動するまでのアクセスを許可します。',
  'localControl.insecurePairing':
    'スキャンして、このデーモンが再起動するまでのアクセスを許可します。通信は暗号化されません。信頼できるネットワークを使用してください。',
  'localControl.securePairingDynamic':
    'スキャンしてこのデーモンへのアクセスを許可します。スキャンしたデバイスは、デーモンが再起動するかそのデバイスのタブが閉じられるまでサインイン状態が維持されます。',
  'localControl.insecurePairingDynamic':
    'スキャンしてこのデーモンへのアクセスを許可します。スキャンしたデバイスは、デーモンが再起動するかそのデバイスのタブが閉じられるまでサインイン状態が維持されます。通信は暗号化されません。信頼できるネットワークを使用してください。',
  'localControl.disabledHint':
    'ローカルコントロールはオフです。同じネットワーク上のスマートフォンをペアリングするには、設定でオンにしてください。',
  'localControl.openSettings': '設定を開く',
  'localControl.guide': 'HTTPS とホーム画面の設定',
  'welcome.changeModel': '(/model で変更)',
  'welcome.defaultModel': '不明なモデル',
  'welcome.exitShellForSuggestion':
    'タスク候補を使用するには、シェルモードを終了してください。',
  'welcome.modeHint': 'Shift+Tab または /approval-mode',
  'welcome.placeholder': 'タスクを入力するか、@ でファイルを参照',
  'welcome.prompt': '何をしますか？',
  'welcome.taskSuggestions': 'タスクの提案',
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'welcome.explore': 'プロジェクトを探索',
        'welcome.explorePrompt':
          'このプロジェクトの機能を説明し、主要なファイルを指摘してください。ファイルは変更しないでください。',
        'welcome.run': '実行方法',
        'welcome.runPrompt':
          'プロジェクトのドキュメントと設定を確認してください。コマンドを実行したりファイルを変更したりせずに、ローカルで起動する方法を教えてください。',
      }),
  'welcome.titlePrefix': 'ようこそ',
  'welcome.tipLabel': 'ヒント:',
  ...BROWSER_NOTIFICATION_MESSAGES_JA,
  ...READ_ALOUD_MESSAGES_JA,
  ...MCP_APP_MESSAGES_JA,
  ...VOICE_MESSAGES_JA,
  ...LIVE_MESSAGES_JA,
  ...COLLAB_MESSAGES_JA,
  ...SETTINGS_MESSAGES_JA,
  ...MANAGED_TASK_MESSAGES_JA,
  ...MANAGED_LIFECYCLE_MESSAGES_JA,
  ...WORKSPACE_REGISTRATION_MESSAGES_JA,
  ...ARTIFACT_LIBRARY_MESSAGES_JA,
  ...WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_JA,
  ...ARTIFACT_LIST_MESSAGES_JA,
  ...CONTEXT_COMPRESSION_UX_MESSAGES_JA,
  ...MANAGED_DELIVERABLES_MESSAGES_JA,
  ...MANAGED_MCP_MESSAGES_JA,
  ...MANAGED_EXTENSION_MESSAGES_JA,
  ...TRAJECTORY_EXECUTION_MESSAGES_JA,
  ...TRAJECTORY_FILTER_MESSAGES_JA,
  ...TRAJECTORY_WINDOW_MESSAGES_JA,
  ...ARCHIVED_SESSIONS_MESSAGES_JA,
  ...PR_ATTENTION_MESSAGES_JA,
  ...SESSION_STACK_MESSAGES_JA,
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : BACKGROUND_STATUS_MESSAGES_JA),
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : REMOTE_ACCESS_APPROVAL_MESSAGES_JA),
  ...WORKSPACE_PAGINATION_MESSAGES_JA,
  ...WORKING_FOLD_MESSAGES_JA,
  ...DAEMON_STATUS_CONTROLS_MESSAGES_JA,
  ...OAUTH_SESSION_MESSAGES_JA,
  ...DAEMON_STATUS_MESSAGES_JA,
  ...DAEMON_CLEANUP_MESSAGES_JA,
  ...DAEMON_LOGS_MESSAGES_JA,
  ...FONT_SCALE_MESSAGES_JA,
  ...WORKSPACE_HOOKS_MESSAGES_JA,
  ...CARE_MODE_MESSAGES_JA,
  ...SPREADSHEET_MESSAGES_JA,
  ...MARKDOWN_TABLE_CONTROLS_MESSAGES_JA,
  ...OVERVIEW_MESSAGES_JA,
  ...TRANSCRIPT_TOO_LARGE_MESSAGES_JA,
  ...DAEMON_OPS_MESSAGES_JA,
  ...LOCAL_WORKSPACE_MANAGED_IMPORT_MESSAGES_JA,
  ...WORKSPACE_PRS_S1_MESSAGES_JA,
  ...WORKSPACE_PRS_S2_MESSAGES_JA,
  ...WORKSPACE_PRS_S3_MESSAGES_JA,
  ...WORKSPACE_PRS_S4_MESSAGES_JA,
  ...SKILL_EDITOR_MESSAGES_JA,
  ...PR_PANEL_MESSAGES_JA,
  ...PR_DISCUSSION_MESSAGES_JA,
  ...WATCH_FLEET_MESSAGES_JA,
  ...WATCH_FIX_CHECK_MESSAGES_JA,
  ...MANAGED_LOCAL_OPS_MESSAGES_JA,
  ...MONITOR_MESSAGES_JA,
  ...WORKTREE_LOCK_MESSAGES_JA,
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'worktreeRestore.capacity':
          'セッション数またはプロセス数が上限に達しました。空きができてから確認してください。',
        'worktreeRestore.untrusted':
          'ワークスペースが信頼されていません。元のディレクトリと信頼設定を確認してください。',
        'worktreeRestore.runtime':
          'ワークスペースの準備ができていません。再試行の前に状態を確認してください。',
        'worktreeRestore.unavailable':
          'スナップショットを復元できません。一覧を更新し、元のワークスペースで利用可能か確認してください。',
        'worktreeRestore.retryAvailable': (v) =>
          `入力欄の上にある「${v?.action}」ボタンで再試行できます。`,
        'worktreeRestore.busy':
          'セッションは使用中です。処理が終わってから一覧を更新してください。',
        'worktreeRestore.overloaded':
          'サーバーが過負荷です。しばらくしてからセッションの状態を確認してください。',
        'worktreeRestore.unsupported':
          'ここでは復元できません。元のワークスペースでセッションを確認してください。',
        'worktreeRestore.workspace':
          'ワークスペースが一致しません。元のワークスペースとセッションのディレクトリを確認してください。',
        'worktreeRestore.session':
          'アクティブな一覧でセッションを特定できません。一覧を更新し、アーカイブも確認してください。',
        'worktreeRestore.superseded':
          'この作業ツリーセッションは新しいセッションに置き換えられました。セッション一覧を更新し、後継セッションを開いてください。',
        'worktreeRestore.checkout':
          '作業ツリーがないか、アクセスできません。元のディレクトリと権限を確認してください。',
        'worktreeRestore.integrity':
          '作業ツリーを検証できません。変更前に所有者とメタデータを確認してください。',
        'worktreeRestore.unknown':
          '復元結果を確認できません。再試行の前に接続を確認し、セッション一覧を更新してください。',
        'worktreeRestore.openFailed':
          '復元しましたが、セッションを開けませんでした。一覧を更新して開き直してください。',
      }),
  ...LIVE_COMMAND_MESSAGES.ja,
  ...TASK_OBSERVABILITY_MESSAGES_JA,
  ...GOAL_STAGES_MESSAGES_JA,
  ...TEAM_PANEL_MESSAGES_JA,
  ...SWARM_PANEL_MESSAGES_JA,
  ...NEW_SESSION_POLICY_MESSAGES_JA,
  ...EVENT_INBOX_MESSAGES_JA,
  ...CHANNELS_HUB_MESSAGES_JA,
  ...WORKSPACE_REMOVAL_MESSAGES_JA,
  ...CHAT_NOISE_MODE_MESSAGES_JA,
  ...REPLY_QUOTE_MESSAGES_JA,
};
