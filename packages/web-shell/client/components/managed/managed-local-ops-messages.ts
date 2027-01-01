/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

/**
 * Interactive-only strings for `ManagedLocalOpsCard` and the local Managed
 * workspace PR preview. Replaced with
 * `managed-local-ops-messages.transcript-stub.ts` during `--mode transcript`
 * builds so exported HTML transcripts stay lean.
 */
export const MANAGED_LOCAL_OPS_MESSAGES_EN: Record<string, MessageEntry> = {
  'resources.title': 'Runtime resources',
  'resources.description': 'Bulk actions apply across all pages.',
  'resources.shared': 'Shared process',
  'resources.processes': 'Identified processes',
  'resources.reclaimable': 'Estimated reclaimable memory',
  'resources.none': 'No runtime resources yet',
  'resources.details': 'Details',
  'resources.unavailable':
    'Runtime inventory unavailable. Check access and service version; diagnostics remain available.',
  'resources.search': 'Search runtimes',
  'resources.sort': 'Sort runtimes',
  'resources.memory': 'Highest memory first',
  'resources.recent': 'Most recent first',
  'resources.active': 'Last active:',
  'resources.showRetired': 'Show retired',
  'resources.empty': 'No matching runtimes',
  'resources.idle': 'Idle',
  'resources.busy': 'Busy',
  'resources.unknown': 'Unknown',
  'resources.retired': 'Retired',
  'resources.remoteRelease': 'Release remote runtime',
  'resources.remoteIdle': 'Idle (remote)',
  'resources.release': 'Release',
  'resources.workspace': 'Release idle in workspace',
  'resources.all': 'Release all matching idle',
  'resources.preview': (v) =>
    `Release ${v?.['count']} runtimes? Estimated RSS: ${v?.['total']}`,
  'resources.notice':
    'Sessions and workspace files are preserved. Runtimes restart on demand. Busy runtimes will be skipped.',
  'resources.pending': 'Releasing…',
  'resources.confirm': 'Confirm release',
  'resources.released': 'Released',
  'resources.skipped': 'Not released',
  'managed.prRefreshPending':
    'PR bindings are changing. Refresh when the update finishes.',
  'managed.prRefreshUnsupported':
    'This workspace does not support online PR refresh. Your bindings are unchanged.',
  'managed.prRefreshCredentials':
    'Refreshing PRs requires GitHub credentials. Your bindings are unchanged.',
  'managed.prRefreshFailed': 'PR refresh failed. Showing the previous results.',
  'managed.prListExpired': 'This list has expired. Refresh to load it again.',
  'managed.prListTimeout':
    'Refresh timed out. Showing the last successful result.',
  'managed.workspaceRemovedList': 'Removed workspaces',
  'managed.workspaceBackToDirectory': 'Back to directory path',
  'managed.workspaceRemovedEmpty': 'No removed workspaces.',
  'managed.workspaceSelectionLostNotice': (v) =>
    `The selected workspace (${v?.['name'] ?? ''}) is no longer available. Please select another workspace.`,
  'managed.workspaceSelectionFallbackNotice': (v) =>
    `The selected workspace (${v?.['name'] ?? ''}) is no longer available. Switched to the default workspace.`,
  'managed.workspaceStorageRemovedHint':
    'A removed workspace still uses this parent folder. Restore it before importing other folders from the same parent, or go back.',
  'managed.workspaceStorageRestoreUnavailable':
    'The workspace that blocked this import is unavailable to restore. Try importing the directory again.',
  'managed.workspaceRestore': 'Restore workspace',
  'managed.workspaceRestoreChoose': 'Choose a workspace to restore.',
  'managed.workspaceRestoreConfirm':
    'Restore this workspace with its original ID, name and session history?',
  'managed.workspaceSharedStorage':
    'Workspaces with shared storage cannot be removed.',
  'managed.workspaceRemoveBlocked':
    'Close open sessions and finish running work before removing this workspace.',
  'managed.workspaceDetails': 'Workspace details',
  'managed.workspaceCopyId': 'Copy workspace ID',
  'managed.workspaceCopyFailed': 'Could not copy workspace ID',
  'managed.workspaceRemoveConfirm':
    'Remove this workspace from the list? Files and session history will be kept.',
  'managed.prPreview': 'PR quick preview',
  'managed.prPreviewFull': 'Open full list',
  'managed.prPreviewLoad': 'Load CI',
  'managed.prPreviewRetry': 'Retry CI',
  'managed.prPreviewCoverage': 'Confirmed CI',
  'managed.prPreviewLimit':
    'Only the latest 30 PRs are shown. Open the full list for all filters and actions.',
  'managed.prPreviewNotice':
    'Read-only preview. Open the full list for all filters and actions.',
  'managed.prPreviewExpired': 'Preview expired. Refresh to try again.',
  'managed.prPreviewError':
    'Preview unavailable. A local workspace, a public github.com repository and a workspace token are required. Open the full list to check credentials.',
  'managed.prPreviewAll': 'All',
  'managed.prPreviewDraft': 'Draft',
  'managed.prPreviewNone': 'No checks',
  'managed.prPreviewUnavailable': 'CI temporarily unavailable',
  'managed.prPreviewEmpty': 'No matching PRs',
  'managed.prPreviewCachedBadge': 'Cached summary',
  'managed.prPreviewCachedObserved': (v) =>
    `Cache window age ${v?.['seconds'] ?? 0}s`,
  'managed.prPreviewObservedAt': 'Observed at',
  'managed.prCommentsObservedAt': 'Comments observed at',
  'managed.prThreadsIncomplete': 'Unknown (incomplete)',
  'managed.prPreviewCachedAt': 'Cached at',
  'managedLocalOps.title': 'Local Managed runtime',
  'managedLocalOps.subtitle':
    'Java control plane, Hosted Harness, H2 storage, and restart lease takeover',
  'managedLocalOps.subtitleMysql':
    'Java control plane, Hosted Harness, MySQL storage, and restart lease takeover',
  'managedLocalOps.openDialogButton': 'Local service status',
  'managedLocalOps.dialogDescription':
    'Check local service status and manage runtime resources.',
  'managedLocalOps.refresh': 'Refresh',
  'managedLocalOps.refreshing': 'Refreshing…',
  'managedLocalOps.loading': 'Loading local Managed diagnostics…',
  'managedLocalOps.loadFailed': 'Failed to load local Managed diagnostics',
  'managedLocalOps.status.ok': 'Healthy',
  'managedLocalOps.status.degraded': 'Degraded',
  'managedLocalOps.status.error': 'Unhealthy',
  'managedLocalOps.java.title': 'Java control plane',
  'managedLocalOps.java.readiness': 'Readiness',
  'managedLocalOps.java.status.up': 'Ready (UP)',
  'managedLocalOps.java.status.down': 'Not ready (DOWN)',
  'managedLocalOps.java.status.degraded': 'Degraded',
  'managedLocalOps.java.status.unreachable': 'Unreachable',
  'managedLocalOps.java.components': 'Actuator checks',
  'managedLocalOps.java.latency': 'Probe latency',
  'managedLocalOps.java.latencyValue': (v) => `${v?.['ms'] ?? 0} ms`,
  'managedLocalOps.java.process': 'Process',
  'managedLocalOps.harness.title': 'Hosted Harness',
  'managedLocalOps.harness.status.ok': 'Accepting work',
  'managedLocalOps.harness.status.draining': 'Draining',
  'managedLocalOps.harness.status.degraded': 'Degraded',
  'managedLocalOps.harness.status.unavailable': 'Unavailable',
  'managedLocalOps.harness.state': 'State',
  'managedLocalOps.harness.pollStatus': 'Poll status',
  'managedLocalOps.harness.lastPoll': 'Last poll',
  'managedLocalOps.harness.stale': 'Health file is stale',
  'managedLocalOps.processAlive': (v) => `PID ${v?.['pid'] ?? ''} (alive)`,
  'managedLocalOps.processExited': (v) => `PID ${v?.['pid'] ?? ''} (exited)`,
  'managedLocalOps.processUnknown': (v) => `PID ${v?.['pid'] ?? ''}`,
  'managedLocalOps.storage.title': 'Managed storage',
  'managedLocalOps.storage.dataDir': 'Data directory',
  'managedLocalOps.storage.totalSize': 'Total data size',
  'managedLocalOps.storage.databaseBackend': 'Database',
  'managedLocalOps.storage.databaseSize': 'H2 database',
  'managedLocalOps.storage.logsSize': 'Log files',
  'managedLocalOps.storage.diskFree': 'Disk available',
  'managedLocalOps.storage.diskUsage': (v) =>
    `${v?.['free'] ?? ''} free of ${v?.['total'] ?? ''} (${v?.['percent'] ?? 0}% used)`,
  'managedLocalOps.storage.partial': 'Partial (bounded scan)',
  'managedLocalOps.workers.title': 'Durable workers & lease takeover',
  'managedLocalOps.workers.summary': 'Persisted workers',
  'managedLocalOps.workers.summaryCounts': (v) =>
    `${v?.['alive'] ?? 0} alive / ${v?.['total'] ?? 0} total (${v?.['ready'] ?? 0} ready, ${v?.['stale'] ?? 0} stale, ${v?.['retired'] ?? 0} retired)`,
  'managedLocalOps.workers.none': 'No persisted durable workers recorded yet.',
  'managedLocalOps.workers.truncated':
    'Scan bounded to the 256 newest worker records',
  'managedLocalOps.workers.itemsTruncated':
    'Showing the first 50 summarized workers',
  'managedLocalOps.workers.aliveTag': 'alive',
  'managedLocalOps.workers.staleTag': 'stale',
  'managedLocalOps.workers.recordFormatV1': (v) =>
    `record format v${v?.['version'] ?? 1}`,
  'managedLocalOps.workers.recordFormatCgroupV2': 'cgroup v2 format',
  'managedLocalOps.takeover.phase': 'SQL writer lease',
  'managedLocalOps.takeover.steady': (v) =>
    `Steady (${v?.['seconds'] ?? 60}s lease window)`,
  'managedLocalOps.takeover.settling': (v) =>
    `Takeover settling — ${v?.['remaining'] ?? 0}s remaining`,
  'managedLocalOps.takeover.banner': (v) =>
    `Post-restart SQL writer lease takeover in progress: ~${v?.['remaining'] ?? 0}s remaining (${v?.['workers'] ?? 0} surviving durable workers adoptable).`,
  'managedLocalOps.logs.title': 'Sanitized tail logs',
  'managedLocalOps.logs.source.server': 'Java server log',
  'managedLocalOps.logs.source.harness': 'Hosted Harness log',
  'managedLocalOps.logs.load': 'Load logs',
  'managedLocalOps.logs.reload': 'Refresh logs',
  'managedLocalOps.logs.hide': 'Hide logs',
  'managedLocalOps.logs.copy': 'Copy logs',
  'managedLocalOps.logs.copied': 'Copied',
  'managedLocalOps.logs.loading': 'Loading sanitized tail logs…',
  'managedLocalOps.logs.empty': 'Log file is currently empty.',
  'managedLocalOps.logs.unavailable': 'Unavailable',
  'managedLocalOps.logs.loadFailed': 'Failed to load logs',
  'managedLocalOps.logs.meta': (v) =>
    `${v?.['lines'] ?? 0} lines · ${v?.['size'] ?? ''}`,
  'managedLocalOps.logs.truncated': 'Truncated to bounded tail',
  'managedLocalOps.logs.redacted': (v) => `${v?.['count'] ?? 0} lines redacted`,
  'managedLocalOps.none': 'None',
  'managedLocalOps.issue.inspect': 'Inspect Managed runtime',
  'managedLocalOps.runtime.title': 'Runtime & config',
  'managedLocalOps.runtime.totalRss': 'Managed stack RSS',
  'managedLocalOps.runtime.approvalMode': 'Approval mode',
  'managedLocalOps.runtime.models': 'Models',
  'managedLocalOps.runtime.modelsValue': (v) =>
    `${v?.['count'] ?? 0} configured`,
  'managedLocalOps.runtime.modelsWithDefault': (v) =>
    `${v?.['count'] ?? 0} · default ${v?.['defaultModel'] ?? ''}`,
  'managedLocalOps.runtime.javaRuntime': 'Java runtime',
  'managedLocalOps.runtime.javaSource.bundled': 'bundled',
  'managedLocalOps.runtime.javaSource.system': 'system',
  'managedLocalOps.runtime.serverBuild': 'Server JAR',
  'managedLocalOps.runtime.bridges': 'Local bridges',
  'managedLocalOps.runtime.bridgeOn': 'on',
  'managedLocalOps.runtime.bridgeOff': 'off',
  'managedLocalOps.harness.suspension': 'Suspension / cold open',
  'managedLocalOps.harness.suspensionSummary': (v) =>
    `${v?.['clean'] ?? 0} suspended · ${v?.['coldOpens'] ?? 0} cold opens`,
  'managedLocalOps.harness.suspensionSummaryWithAvg': (v) =>
    `${v?.['clean'] ?? 0} suspended · ${v?.['coldOpens'] ?? 0} cold opens (avg ${v?.['avgMs'] ?? 0} ms)`,
  'managedLocalOps.harness.suspensionAlerts': 'Suspension alerts',
  'managedLocalOps.storage.workspacesSize': 'Workspaces',
  'managedLocalOps.storage.backupsSize': 'H2 backups',
  'managedLocalOps.storage.runtimeSize': 'Runtime state',
  'managedLocalOps.storage.lastBackup': 'Last H2 backup',
  'managedLocalOps.storage.backupSummary': (v) => `${v?.['count'] ?? 0} saved`,
  'managedLocalOps.workers.rss': 'Workers RSS',
  'managedLocalOps.workers.rssValue': (v) =>
    `${v?.['rss'] ?? ''} (${v?.['sampled'] ?? 0} sampled)`,
  'managedLocalOps.java.jvmHeap': 'JVM heap',
  'managedLocalOps.java.jvmMeta': (v) =>
    `${v?.['threads'] ?? 0} threads · GC ${v?.['gcCount'] ?? 0} (${v?.['gcTimeMs'] ?? 0} ms)`,
  'managedLocalOps.java.dbPool': 'DB pool',
  'managedLocalOps.java.dbPoolValue': (v) =>
    `${v?.['active'] ?? 0} active · ${v?.['idle'] ?? 0} idle / ${v?.['max'] ?? 0} max`,
  'managedLocalOps.java.dbPoolAlerts': 'DB pool pressure',
  'managedLocalOps.workload.title': 'Control plane workload',
  'managedLocalOps.workload.sessions': 'Active sessions',
  'managedLocalOps.workload.sessionsValue': (v) =>
    `${v?.['active'] ?? 0} active · ${v?.['placed'] ?? 0} on Harness`,
  'managedLocalOps.workload.turns': 'Active turns',
  'managedLocalOps.workload.turnsValue': (v) =>
    `${v?.['active'] ?? 0} active · ${v?.['parked'] ?? 0} parked`,
  'managedLocalOps.workload.pendingActions': 'Pending actions',
  'managedLocalOps.workload.claimQueue': 'Claim queue',
  'managedLocalOps.workload.claimQueueEmpty': '0 waiting',
  'managedLocalOps.workload.claimQueueWaiting': (v) =>
    `${v?.['count'] ?? 0} waiting (oldest ${v?.['seconds'] ?? 0}s)`,
  'managedLocalOps.workload.recoveryBlocked': (v) =>
    `Recovery blocked: ${v?.['turns'] ?? 0} turn(s), ${v?.['heads'] ?? 0} session head(s)`,
  'managedLocalOps.workload.claimBacklogAlert': (v) =>
    `Harness claim queue delayed: ${v?.['count'] ?? 0} waiting (oldest ${v?.['seconds'] ?? 0}s)`,
  'managedLocalOps.workload.unavailable':
    'Control-plane workload SQL query failed (JVM & DB pool metrics still live)',
  'managedLocalOps.pauseRefresh': 'Pause refresh',
  'managedLocalOps.resumeRefresh': 'Resume refresh',
  'managedLocalOps.copyDiagnostics': 'Copy diagnostics',
  'managedLocalOps.copiedDiagnostics': 'Copied',
  'managedLocalOps.issues.title': 'Issues',
  'managedLocalOps.issues.severity.error': 'Error',
  'managedLocalOps.issues.severity.warning': 'Warning',
  'managedLocalOps.worker.title': 'Personal Worker on this machine',
  'managedLocalOps.worker.gatewayOffline': 'Gateway offline',
  'managedLocalOps.worker.connecting': 'Connecting to gateway',
  'managedLocalOps.worker.reconnecting': 'Reconnecting to gateway',
  'managedLocalOps.worker.gatewayOnline': 'Gateway online',
  'managedLocalOps.worker.gatewayUnverified': 'Gateway connection unverified',
  'managedLocalOps.worker.sharingNotice':
    'Concurrent local and remote writes to shared directories are not isolated. Use separate worktrees.',
  'managedLocalOps.worker.invalidPairing':
    'Invalid pairing input. Use an HTTPS origin (HTTP only on loopback). Check that directories exist and exclude the entire home and private data.',
  'managedLocalOps.worker.pairFailed':
    'Pairing failed. Refresh to check status, verify gateway access and directory permissions, then retry with a fresh token if still unpaired.',
  'managedLocalOps.worker.requestFailed':
    'Request failed. Check the local service and refresh status.',
  'managedLocalOps.worker.tokenRequired': 'Enter a one-time enrollment token.',
  'managedLocalOps.worker.rootsInvalid':
    'Enter 1–32 directories, one absolute path per line.',
  'managedLocalOps.worker.processRunning': 'Process running',
  'managedLocalOps.worker.processStopped': 'Process stopped',
  'managedLocalOps.worker.autoStartOn': 'Auto-start on',
  'managedLocalOps.worker.autoStartOff': 'Auto-start off',
  'managedLocalOps.worker.exitedHint':
    'Process exited. Select Start to resume manually.',
  'managedLocalOps.worker.restartToApplyVersion': (v) =>
    `Restart worker to apply ${v?.['version'] ?? ''}.`,
  'managedLocalOps.worker.allowedRoots': 'Read/write directories',
  'managedLocalOps.worker.shell': 'Shell',
  'managedLocalOps.worker.shellAllowed': 'allowed',
  'managedLocalOps.worker.shellDenied': 'denied',
  'managedLocalOps.worker.lifecycleNote':
    'Start enables auto-start; Stop disables it. Disconnect removes local credentials, not the remote registration. Pairing again requires a fresh token.',
  'managedLocalOps.worker.start': 'Start',
  'managedLocalOps.worker.stop': 'Stop',
  'managedLocalOps.worker.disconnect': 'Disconnect locally',
  'managedLocalOps.worker.disconnectConfirm':
    'Stop the process and remove local credentials? The remote registration will remain.',
  'managedLocalOps.worker.pairAgain': 'Pair again',
  'managedLocalOps.worker.pairAgainConfirm':
    'Stop and delete local credentials before entering a fresh token? This cannot be undone. The remote registration will remain.',
  'managedLocalOps.worker.pairSummary':
    'Pair this machine (does not start the Worker)',
  'managedLocalOps.worker.pairNotice':
    'Only pair with a trusted gateway. Remote tasks can read and write the granted directories. Shell commands run as your local user and may access files outside those directories.',
  'managedLocalOps.worker.gatewayUrl': 'Gateway URL',
  'managedLocalOps.worker.enrollmentToken': 'One-time enrollment token',
  'managedLocalOps.worker.allowedDirs':
    'Allowed directories (one absolute path per line)',
  'managedLocalOps.worker.allowedDirsHint':
    'Up to 32 existing project directories. Exclude the entire home, .qwen and local service data.',
  'managedLocalOps.worker.allowShell': 'Allow Shell commands',
  'managedLocalOps.worker.pair': 'Pair',
};
export const MANAGED_LOCAL_OPS_MESSAGES_JA: Record<string, MessageEntry> = {
  'resources.title': 'ランタイムリソース',
  'resources.description': '一括操作は全ページが対象です。',
  'resources.shared': '共有プロセス',
  'resources.processes': '識別済みプロセス',
  'resources.reclaimable': '解放可能なメモリの推定量',
  'resources.none': '現在、ランタイムリソースはありません',
  'resources.details': '詳細',
  'resources.unavailable':
    'ランタイム一覧を取得できません。権限とサービスのバージョンを確認してください。診断情報は引き続き確認できます。',
  'resources.search': 'ランタイムを検索',
  'resources.sort': 'ランタイムの並べ替え',
  'resources.memory': 'メモリ使用量の多い順',
  'resources.recent': '最近のアクティビティ順',
  'resources.active': '最終利用：',
  'resources.showRetired': '終了済みを表示',
  'resources.empty': '該当するランタイムはありません',
  'resources.idle': 'アイドル',
  'resources.busy': '使用中',
  'resources.unknown': '不明',
  'resources.retired': '終了済み',
  'resources.remoteRelease': 'リモート環境を解放',
  'resources.remoteIdle': 'アイドル（リモート）',
  'resources.release': '解放',
  'resources.workspace': 'ワークスペースのアイドル分を解放',
  'resources.all': '該当するアイドル分をすべて解放',
  'resources.preview': (v) =>
    `${v?.['count']} 件を解放しますか？推定 RSS：${v?.['total']}`,
  'resources.notice':
    'セッションとワークスペースのファイルは保持され、必要時に再起動します。使用中のランタイムはスキップします。',
  'resources.pending': '解放中…',
  'resources.confirm': '解放を確定',
  'resources.released': '解放済み',
  'resources.skipped': '未解放',
  'managed.prRefreshPending':
    'PR の紐付けを変更中です。完了後に更新してください。',
  'managed.prRefreshUnsupported':
    'このワークスペースでは PR のオンライン更新はサポートされていません。紐付けは変更されていません。',
  'managed.prRefreshCredentials':
    'PR の更新には GitHub の認証情報が必要です。紐付けは変更されていません。',
  'managed.prRefreshFailed':
    'PR の更新に失敗しました。前回の結果を表示しています。',
  'managed.prListExpired': '一覧の有効期限が切れました。更新してください。',
  'managed.prListTimeout':
    '更新がタイムアウトしました。前回取得した結果を表示しています。',
  'managed.workspaceRemovedList': '削除済みのワークスペース',
  'managed.workspaceBackToDirectory': 'ディレクトリ入力に戻る',
  'managed.workspaceRemovedEmpty': '削除されたワークスペースはありません。',
  'managed.workspaceSelectionLostNotice': (v) =>
    `選択したワークスペース（${v?.['name'] ?? ''}）は利用できなくなりました。別のワークスペースを選択してください。`,
  'managed.workspaceSelectionFallbackNotice': (v) =>
    `選択したワークスペース（${v?.['name'] ?? ''}）は利用できなくなったため、デフォルトのワークスペースに切り替えました。`,
  'managed.workspaceStorageRemovedHint':
    '削除されたワークスペースがこの親フォルダーを使用しています。同じ親フォルダー内の別のフォルダーを読み込む前に、そのワークスペースを復元してください。',
  'managed.workspaceStorageRestoreUnavailable':
    'インポートを妨げていたワークスペースは復元できません。ディレクトリのインポートをやり直してください。',
  'managed.workspaceRestore': 'ワークスペースを復元',
  'managed.workspaceRestoreChoose':
    '復元するワークスペースを選択してください。',
  'managed.workspaceRestoreConfirm':
    '元の ID と名前でワークスペースとセッション履歴を復元しますか？',
  'managed.workspaceSharedStorage':
    '共有ストレージを使用するワークスペースは削除できません。',
  'managed.workspaceRemoveBlocked':
    '開いているセッションを閉じ、実行中の処理を完了してから削除してください。',
  'managed.workspaceDetails': 'ワークスペースの詳細',
  'managed.workspaceCopyId': 'ワークスペース ID をコピー',
  'managed.workspaceCopyFailed': 'ワークスペース ID をコピーできませんでした',
  'managed.workspaceRemoveConfirm':
    'このワークスペースを一覧から削除しますか？ファイルとセッション履歴は保持されます。',
  'managed.prPreview': 'PR クイックプレビュー',
  'managed.prPreviewFull': '全件表示',
  'managed.prPreviewLoad': 'CI を読み込む',
  'managed.prPreviewRetry': 'CI を再試行',
  'managed.prPreviewCoverage': '確認済みの CI',
  'managed.prPreviewLimit':
    '最新の 30 件のみ表示しています。すべてのフィルターと操作を使うには全件表示に切り替えてください。',
  'managed.prPreviewNotice':
    '読み取り専用のプレビューです。すべてのフィルターと操作を使うには全件表示に切り替えてください。',
  'managed.prPreviewExpired':
    'プレビューの有効期限が切れました。更新してください。',
  'managed.prPreviewError':
    'プレビューを利用できません。ローカルワークスペース、github.com の公開リポジトリ、ワークスペーストークンが必要です。「全件表示」で認証情報を確認してください。',
  'managed.prPreviewAll': 'すべて',
  'managed.prPreviewDraft': '下書き',
  'managed.prPreviewNone': 'チェックなし',
  'managed.prPreviewUnavailable': 'CI は一時的に利用できません',
  'managed.prPreviewEmpty': '一致する PR はありません',
  'managed.prPreviewCachedBadge': 'キャッシュ済み概要',
  'managed.prPreviewCachedObserved': (v) =>
    `キャッシュウィンドウの経過時間 ${v?.['seconds'] ?? 0}秒`,
  'managed.prPreviewObservedAt': '観測時刻',
  'managed.prCommentsObservedAt': 'コメントの観測時刻',
  'managed.prThreadsIncomplete': '不明（一部のみ取得）',
  'managed.prPreviewCachedAt': 'キャッシュ時刻',
  'managedLocalOps.title': 'ローカル Managed ランタイム',
  'managedLocalOps.subtitle':
    'Java コントロールプレーン、Hosted Harness、H2 ストレージ、再起動時のリース引き継ぎ',
  'managedLocalOps.subtitleMysql':
    'Java コントロールプレーン、Hosted Harness、MySQL ストレージ、再起動時のリース引き継ぎ',
  'managedLocalOps.openDialogButton': 'ローカルサービスの状態',
  'managedLocalOps.dialogDescription':
    'ローカルサービスの状態を確認し、ランタイムリソースを管理します。',
  'managedLocalOps.refresh': '更新',
  'managedLocalOps.refreshing': '更新中…',
  'managedLocalOps.loading': 'ローカルの Managed 診断情報を読み込み中…',
  'managedLocalOps.loadFailed':
    'ローカルの Managed 診断情報の読み込みに失敗しました',
  'managedLocalOps.status.ok': '正常',
  'managedLocalOps.status.degraded': '機能低下',
  'managedLocalOps.status.error': '異常',
  'managedLocalOps.java.title': 'Java コントロールプレーン',
  'managedLocalOps.java.readiness': '準備状況',
  'managedLocalOps.java.status.up': '準備完了 (UP)',
  'managedLocalOps.java.status.down': '準備未完了 (DOWN)',
  'managedLocalOps.java.status.degraded': '機能低下',
  'managedLocalOps.java.status.unreachable': '到達不可',
  'managedLocalOps.java.components': 'アクチュエーターチェック',
  'managedLocalOps.java.latency': 'プローブのレイテンシ',
  'managedLocalOps.java.latencyValue': (v) => `${v?.['ms'] ?? 0} ミリ秒`,
  'managedLocalOps.java.process': 'プロセス',
  'managedLocalOps.harness.title': 'Hosted Harness ホスト',
  'managedLocalOps.harness.status.ok': '作業を受け付け中',
  'managedLocalOps.harness.status.draining': 'ドレイン中',
  'managedLocalOps.harness.status.degraded': '機能低下',
  'managedLocalOps.harness.status.unavailable': '利用不可',
  'managedLocalOps.harness.state': '状態',
  'managedLocalOps.harness.pollStatus': 'ポーリングステータス',
  'managedLocalOps.harness.lastPoll': '最終ポーリング',
  'managedLocalOps.harness.stale': 'ヘルスファイルが古くなっています',
  'managedLocalOps.processAlive': (v) => `PID ${v?.['pid'] ?? ''} (稼働中)`,
  'managedLocalOps.processExited': (v) => `PID ${v?.['pid'] ?? ''} (終了済み)`,
  'managedLocalOps.processUnknown': (v) => `プロセス ${v?.['pid'] ?? ''}`,
  'managedLocalOps.storage.title': 'マネージドストレージ',
  'managedLocalOps.storage.dataDir': 'データディレクトリ',
  'managedLocalOps.storage.totalSize': '合計データサイズ',
  'managedLocalOps.storage.databaseBackend': 'データベース',
  'managedLocalOps.storage.databaseSize': 'H2 データベース',
  'managedLocalOps.storage.logsSize': 'ログファイル',
  'managedLocalOps.storage.diskFree': 'ディスク空き容量',
  'managedLocalOps.storage.diskUsage': (v) =>
    `${v?.['free'] ?? ''} 空き / 全 ${v?.['total'] ?? ''} (${v?.['percent'] ?? 0}% 使用)`,
  'managedLocalOps.storage.partial': '部分的 (範囲限定スキャン)',
  'managedLocalOps.workers.title': '永続ワーカーとリースの引き継ぎ',
  'managedLocalOps.workers.summary': '永続化されたワーカー',
  'managedLocalOps.workers.summaryCounts': (v) =>
    `${v?.['alive'] ?? 0} 稼働中 / ${v?.['total'] ?? 0} 合計(${v?.['ready'] ?? 0} 件準備完了、${v?.['stale'] ?? 0} 古い, ${v?.['retired'] ?? 0} 終了)`,
  'managedLocalOps.workers.none':
    '永続化されたデュアラブルワーカーはまだ記録されていません。',
  'managedLocalOps.workers.truncated':
    'スキャンは最新の 256 件のワーカーレコードに限定されています',
  'managedLocalOps.workers.itemsTruncated':
    '要約されたワーカーの先頭 50 件を表示中',
  'managedLocalOps.workers.aliveTag': '稼働中',
  'managedLocalOps.workers.staleTag': '古い',
  'managedLocalOps.workers.recordFormatV1': (v) =>
    `記録形式 v${v?.['version'] ?? 1}`,
  'managedLocalOps.workers.recordFormatCgroupV2': 'cgroup v2 形式',
  'managedLocalOps.takeover.phase': 'SQL ライターリース',
  'managedLocalOps.takeover.steady': (v) =>
    `安定 (${v?.['seconds'] ?? 60}秒のリース期間)`,
  'managedLocalOps.takeover.settling': (v) =>
    `引き継ぎを処理中 — ${v?.['remaining'] ?? 0}秒残り`,
  'managedLocalOps.takeover.banner': (v) =>
    `再起動後の SQL ライターリース引き継ぎ中: ~${v?.['remaining'] ?? 0}秒残り (${v?.['workers'] ?? 0} 存続中の永続ワーカーを引き継ぎ可能)。`,
  'managedLocalOps.logs.title': 'サニタイズされた末尾ログ',
  'managedLocalOps.logs.source.server': 'Java サーバーログ',
  'managedLocalOps.logs.source.harness': 'Hosted Harness ログ',
  'managedLocalOps.logs.load': 'ログを読み込む',
  'managedLocalOps.logs.reload': 'ログを更新',
  'managedLocalOps.logs.hide': 'ログを非表示',
  'managedLocalOps.logs.copy': 'ログをコピー',
  'managedLocalOps.logs.copied': 'コピーしました',
  'managedLocalOps.logs.loading': 'サニタイズ済みの末尾ログを読み込み中…',
  'managedLocalOps.logs.empty': 'ログファイルは現在空です。',
  'managedLocalOps.logs.unavailable': '利用不可',
  'managedLocalOps.logs.loadFailed': 'ログの読み込みに失敗しました',
  'managedLocalOps.logs.meta': (v) =>
    `${v?.['lines'] ?? 0} 行 · ${v?.['size'] ?? ''}`,
  'managedLocalOps.logs.truncated': '末尾の上限サイズに切り詰めました',
  'managedLocalOps.logs.redacted': (v) =>
    `${v?.['count'] ?? 0} 行をマスキング済み`,
  'managedLocalOps.none': 'なし',
  'managedLocalOps.issue.inspect': 'マネージドランタイムを検査',
  'managedLocalOps.runtime.title': 'ランタイムと設定',
  'managedLocalOps.runtime.totalRss': 'マネージドスタック RSS',
  'managedLocalOps.runtime.approvalMode': '承認モード',
  'managedLocalOps.runtime.models': 'モデル',
  'managedLocalOps.runtime.modelsValue': (v) => `${v?.['count'] ?? 0} 設定済み`,
  'managedLocalOps.runtime.modelsWithDefault': (v) =>
    `${v?.['count'] ?? 0} · デフォルト ${v?.['defaultModel'] ?? ''}`,
  'managedLocalOps.runtime.javaRuntime': 'Java ランタイム',
  'managedLocalOps.runtime.javaSource.bundled': '同梱',
  'managedLocalOps.runtime.javaSource.system': 'システム',
  'managedLocalOps.runtime.serverBuild': 'サーバー JAR',
  'managedLocalOps.runtime.bridges': 'ローカルブリッジ',
  'managedLocalOps.runtime.bridgeOn': 'オン',
  'managedLocalOps.runtime.bridgeOff': 'オフ',
  'managedLocalOps.harness.suspension': '中断 / コールドオープン',
  'managedLocalOps.harness.suspensionSummary': (v) =>
    `${v?.['clean'] ?? 0} 一時停止 · ${v?.['coldOpens'] ?? 0} コールドオープン`,
  'managedLocalOps.harness.suspensionSummaryWithAvg': (v) =>
    `${v?.['clean'] ?? 0} 一時停止 · ${v?.['coldOpens'] ?? 0} コールドオープン (平均 ${v?.['avgMs'] ?? 0} ms)`,
  'managedLocalOps.harness.suspensionAlerts': '中断アラート',
  'managedLocalOps.storage.workspacesSize': 'ワークスペース',
  'managedLocalOps.storage.backupsSize': 'H2 バックアップ',
  'managedLocalOps.storage.runtimeSize': 'ランタイムの状態',
  'managedLocalOps.storage.lastBackup': '前回の H2 バックアップ',
  'managedLocalOps.storage.backupSummary': (v) =>
    `${v?.['count'] ?? 0} 保存済み`,
  'managedLocalOps.workers.rss': 'ワーカー RSS',
  'managedLocalOps.workers.rssValue': (v) =>
    `${v?.['rss'] ?? ''} (${v?.['sampled'] ?? 0} サンプリング済み)`,
  'managedLocalOps.java.jvmHeap': 'JVM ヒープ',
  'managedLocalOps.java.jvmMeta': (v) =>
    `${v?.['threads'] ?? 0} スレッド · GC ${v?.['gcCount'] ?? 0} (${v?.['gcTimeMs'] ?? 0} ms)`,
  'managedLocalOps.java.dbPool': 'DB プール',
  'managedLocalOps.java.dbPoolValue': (v) =>
    `${v?.['active'] ?? 0} アクティブ · ${v?.['idle'] ?? 0} アイドル / ${v?.['max'] ?? 0} 最大`,
  'managedLocalOps.java.dbPoolAlerts': 'DB プールの負荷',
  'managedLocalOps.workload.title': 'コントロールプレーンのワークロード',
  'managedLocalOps.workload.sessions': 'アクティブなセッション',
  'managedLocalOps.workload.sessionsValue': (v) =>
    `${v?.['active'] ?? 0} アクティブ · ${v?.['placed'] ?? 0} 件 (Harness)`,
  'managedLocalOps.workload.turns': 'アクティブなターン',
  'managedLocalOps.workload.turnsValue': (v) =>
    `${v?.['active'] ?? 0} アクティブ · ${v?.['parked'] ?? 0} 休止中`,
  'managedLocalOps.workload.pendingActions': '保留中のアクション',
  'managedLocalOps.workload.claimQueue': 'キューを引き受ける',
  'managedLocalOps.workload.claimQueueEmpty': '0 件待機中',
  'managedLocalOps.workload.claimQueueWaiting': (v) =>
    `${v?.['count'] ?? 0} 待機中 (最古 ${v?.['seconds'] ?? 0}s)`,
  'managedLocalOps.workload.recoveryBlocked': (v) =>
    `復旧がブロックされました: ${v?.['turns'] ?? 0} ターン、 ${v?.['heads'] ?? 0} セッションヘッド`,
  'managedLocalOps.workload.claimBacklogAlert': (v) =>
    `ハーネスの取得キューが遅延: ${v?.['count'] ?? 0} 待機中 (最古 ${v?.['seconds'] ?? 0}s)`,
  'managedLocalOps.workload.unavailable':
    'コントロールプレーンのワークロードの SQL クエリに失敗しました（JVM と DB プールのメトリクスは引き続き取得中）',
  'managedLocalOps.pauseRefresh': '更新を一時停止',
  'managedLocalOps.resumeRefresh': '更新を再開',
  'managedLocalOps.copyDiagnostics': '診断情報をコピー',
  'managedLocalOps.copiedDiagnostics': 'コピーしました',
  'managedLocalOps.issues.title': '問題',
  'managedLocalOps.issues.severity.error': 'エラー',
  'managedLocalOps.issues.severity.warning': '警告',
  'managedLocalOps.worker.title': 'このマシンの Personal Worker',
  'managedLocalOps.worker.gatewayOffline': 'ゲートウェイはオフラインです',
  'managedLocalOps.worker.connecting': 'ゲートウェイに接続しています',
  'managedLocalOps.worker.reconnecting': 'ゲートウェイに再接続しています',
  'managedLocalOps.worker.gatewayOnline': 'ゲートウェイはオンラインです',
  'managedLocalOps.worker.gatewayUnverified': 'ゲートウェイ接続は未確認です',
  'managedLocalOps.worker.sharingNotice':
    'ローカルとリモートで同じディレクトリを共有する場合、同時書き込みは分離されません。別の worktree を使用してください。',
  'managedLocalOps.worker.invalidPairing':
    'ペアリング入力が無効です。HTTPS のゲートウェイルート URL を使用してください（HTTP はループバックのみ）。ディレクトリが存在し、ホーム全体やプライベートデータを含まないことを確認してください。',
  'managedLocalOps.worker.pairFailed':
    'ペアリングに失敗しました。状態を更新してゲートウェイとディレクトリの権限を確認し、未ペアリングの場合は新しいトークンで再試行してください。',
  'managedLocalOps.worker.requestFailed':
    'リクエストに失敗しました。ローカルサービスを確認し、状態を更新してください。',
  'managedLocalOps.worker.tokenRequired':
    'ワンタイム登録トークンを入力してください。',
  'managedLocalOps.worker.rootsInvalid':
    '1～32 個の絶対パスを 1 行に 1 つ入力してください。',
  'managedLocalOps.worker.processRunning': 'プロセス実行中',
  'managedLocalOps.worker.processStopped': 'プロセス停止中',
  'managedLocalOps.worker.autoStartOn': '自動起動オン',
  'managedLocalOps.worker.autoStartOff': '自動起動オフ',
  'managedLocalOps.worker.exitedHint':
    'プロセスが終了しました。「開始」を選択して手動で再開してください。',
  'managedLocalOps.worker.restartToApplyVersion': (v) =>
    `${v?.['version'] ?? ''} を適用するにはワーカーを再起動してください。`,
  'managedLocalOps.worker.allowedRoots': '読み書き可能なディレクトリ',
  'managedLocalOps.worker.shell': 'シェル',
  'managedLocalOps.worker.shellAllowed': '許可',
  'managedLocalOps.worker.shellDenied': '禁止',
  'managedLocalOps.worker.lifecycleNote':
    '開始で自動起動を有効にし、停止で無効にします。切断はローカル認証情報のみを削除し、リモート登録は維持します。再ペアリングには新しいトークンが必要です。',
  'managedLocalOps.worker.start': '開始',
  'managedLocalOps.worker.stop': '停止',
  'managedLocalOps.worker.disconnect': 'ローカル切断',
  'managedLocalOps.worker.disconnectConfirm':
    'プロセスを停止してローカル認証情報を削除しますか？リモート登録は維持されます。',
  'managedLocalOps.worker.pairAgain': '再ペアリング',
  'managedLocalOps.worker.pairAgainConfirm':
    'プロセスを停止してローカル認証情報を削除してから、新しいトークンを入力しますか？元のペアリングは復元できません。リモート登録は維持されます。',
  'managedLocalOps.worker.pairSummary':
    'このマシンをペアリングする（Worker は自動起動しません）',
  'managedLocalOps.worker.pairNotice':
    '信頼できるゲートウェイとのみペアリングしてください。リモートタスクは許可されたディレクトリを読み書きできます。Shell を許可するとローカルユーザーとしてコマンドを実行でき、許可ディレクトリ外にアクセスする可能性があります。',
  'managedLocalOps.worker.gatewayUrl': 'ゲートウェイ URL',
  'managedLocalOps.worker.enrollmentToken': 'ワンタイム登録トークン',
  'managedLocalOps.worker.allowedDirs':
    '許可ディレクトリ（1 行に 1 つの絶対パス）',
  'managedLocalOps.worker.allowedDirsHint':
    '最大 32 個の既存プロジェクトディレクトリ。ホーム全体、.qwen、ローカルサービスのデータは指定しないでください。',
  'managedLocalOps.worker.allowShell': 'Shell コマンドを許可',
  'managedLocalOps.worker.pair': 'ペアリング',
};

export const MANAGED_LOCAL_OPS_MESSAGES_ZH: Record<string, MessageEntry> = {
  'resources.title': '运行资源',
  'resources.description': '批量操作适用于所有页面。',
  'resources.shared': '共享进程',
  'resources.processes': '已识别进程',
  'resources.reclaimable': '预计可释放',
  'resources.none': '暂无运行资源',
  'resources.details': '详情',
  'resources.unavailable':
    '运行资源暂不可用。请检查访问权限和服务版本，诊断信息仍可查看。',
  'resources.search': '搜索运行资源',
  'resources.sort': '运行资源排序',
  'resources.memory': '内存从高到低',
  'resources.recent': '最近活动优先',
  'resources.active': '最近活动：',
  'resources.showRetired': '显示已退役进程',
  'resources.empty': '没有符合条件的运行资源',
  'resources.idle': '空闲',
  'resources.busy': '忙碌',
  'resources.unknown': '未知',
  'resources.retired': '已退役',
  'resources.remoteRelease': '释放远程运行环境',
  'resources.remoteIdle': '空闲（远程）',
  'resources.release': '释放',
  'resources.workspace': '释放本工作区空闲进程',
  'resources.all': '释放全部匹配的空闲进程',
  'resources.preview': (v) =>
    `释放 ${v?.['count']} 个进程？预估 RSS：${v?.['total']}`,
  'resources.notice':
    '会话记录和工作区文件会保留，进程将在需要时重建。已转为忙碌的进程会跳过。',
  'resources.pending': '正在释放…',
  'resources.confirm': '确认释放',
  'resources.released': '已释放',
  'resources.skipped': '未释放',
  'managed.prRefreshPending': '正在更改 PR 绑定，请在完成后刷新。',
  'managed.prRefreshUnsupported': '此工作区不支持在线刷新 PR，原有绑定已保留。',
  'managed.prRefreshCredentials': '刷新 PR 需要 GitHub 凭据，原有绑定已保留。',
  'managed.prRefreshFailed': '刷新 PR 失败，仍显示上次的结果。',
  'managed.prListExpired': '列表已过期，请刷新。',
  'managed.prListTimeout': '刷新超时，正在显示上次成功获取的结果。',
  'managed.workspaceRemovedList': '已移除的工作区',
  'managed.workspaceBackToDirectory': '返回目录输入',
  'managed.workspaceRemovedEmpty': '没有已移除的工作区。',
  'managed.workspaceSelectionLostNotice': (v) =>
    `所选工作区（${v?.['name'] ?? ''}）已不可用，请选择其他工作区。`,
  'managed.workspaceSelectionFallbackNotice': (v) =>
    `所选工作区（${v?.['name'] ?? ''}）已不可用，已切换到默认工作区。`,
  'managed.workspaceStorageRemovedHint':
    '某个已移除的工作区仍占用此父文件夹。请先恢复该工作区，再导入同一父文件夹下的其他目录，或返回修改路径。',
  'managed.workspaceStorageRestoreUnavailable':
    '此前阻止导入的工作区已无法恢复。请重试导入此目录。',
  'managed.workspaceRestore': '恢复工作区',
  'managed.workspaceRestoreChoose': '选择要恢复的工作区。',
  'managed.workspaceRestoreConfirm':
    '使用原 ID 和名称恢复此工作区及其会话历史记录？',
  'managed.workspaceSharedStorage': '使用共享存储的工作区无法移除。',
  'managed.workspaceRemoveBlocked':
    '请先关闭打开的会话并等待运行中的任务结束，再移除此工作区。',
  'managed.workspaceDetails': '工作区详情',
  'managed.workspaceCopyId': '复制工作区 ID',
  'managed.workspaceCopyFailed': '无法复制工作区 ID',
  'managed.workspaceRemoveConfirm':
    '从列表中移除此工作区？文件和会话历史记录将保留。',
  'managed.prPreview': 'PR 快速预览',
  'managed.prPreviewFull': '打开完整列表',
  'managed.prPreviewLoad': '加载 CI',
  'managed.prPreviewRetry': '重试 CI',
  'managed.prPreviewCoverage': '已确认 CI',
  'managed.prPreviewLimit': '仅显示最近 30 条，完整筛选和操作请打开完整列表',
  'managed.prPreviewNotice': '只读预览，完整筛选和操作请打开完整列表',
  'managed.prPreviewExpired': '预览已过期，请刷新',
  'managed.prPreviewError':
    '预览不可用。预览需要本地工作区、github.com 公开仓库和工作区令牌。请打开完整列表检查凭据。',
  'managed.prPreviewAll': '全部',
  'managed.prPreviewDraft': '草稿',
  'managed.prPreviewNone': '无检查',
  'managed.prPreviewUnavailable': 'CI 暂不可用',
  'managed.prPreviewEmpty': '无匹配的 PR',
  'managed.prPreviewCachedBadge': '缓存摘要',
  'managed.prPreviewCachedObserved': (v) =>
    `缓存窗口已计时 ${v?.['seconds'] ?? 0} 秒`,
  'managed.prPreviewObservedAt': '观测时间',
  'managed.prCommentsObservedAt': '评论观测时间',
  'managed.prThreadsIncomplete': '未知（结果不完整）',
  'managed.prPreviewCachedAt': '缓存时间',
  'managedLocalOps.title': '本地 Managed 运行态运维',
  'managedLocalOps.subtitle':
    'Java 控制面、Hosted Harness、H2 存储与重启租约接管状态',
  'managedLocalOps.subtitleMysql':
    'Java 控制面、Hosted Harness、MySQL 存储与重启租约接管状态',
  'managedLocalOps.openDialogButton': '本地服务状态',
  'managedLocalOps.dialogDescription': '查看本地服务状态，管理运行资源。',
  'managedLocalOps.refresh': '刷新',
  'managedLocalOps.refreshing': '刷新中…',
  'managedLocalOps.loading': '正在加载本地 Managed 诊断信息…',
  'managedLocalOps.loadFailed': '加载本地 Managed 诊断信息失败',
  'managedLocalOps.status.ok': '健康',
  'managedLocalOps.status.degraded': '降级',
  'managedLocalOps.status.error': '异常',
  'managedLocalOps.java.title': 'Java 控制面',
  'managedLocalOps.java.readiness': '就绪状态',
  'managedLocalOps.java.status.up': '就绪（UP）',
  'managedLocalOps.java.status.down': '未就绪（DOWN）',
  'managedLocalOps.java.status.degraded': '降级',
  'managedLocalOps.java.status.unreachable': '不可达',
  'managedLocalOps.java.components': 'Actuator 探针',
  'managedLocalOps.java.latency': '探测耗时',
  'managedLocalOps.java.latencyValue': (v) => `${v?.['ms'] ?? 0} 毫秒`,
  'managedLocalOps.java.process': '进程',
  'managedLocalOps.harness.title': 'Hosted Harness',
  'managedLocalOps.harness.status.ok': '正常接单',
  'managedLocalOps.harness.status.draining': '排空中',
  'managedLocalOps.harness.status.degraded': '降级',
  'managedLocalOps.harness.status.unavailable': '不可用',
  'managedLocalOps.harness.state': '运行态',
  'managedLocalOps.harness.pollStatus': '轮询状态',
  'managedLocalOps.harness.lastPoll': '最近轮询',
  'managedLocalOps.harness.stale': '健康文件已过期',
  'managedLocalOps.processAlive': (v) => `进程 ${v?.['pid'] ?? ''}（存活）`,
  'managedLocalOps.processExited': (v) => `进程 ${v?.['pid'] ?? ''}（已退出）`,
  'managedLocalOps.processUnknown': (v) => `进程 ${v?.['pid'] ?? ''}`,
  'managedLocalOps.storage.title': 'Managed 数据与存储',
  'managedLocalOps.storage.dataDir': '数据目录',
  'managedLocalOps.storage.totalSize': '数据目录总计',
  'managedLocalOps.storage.databaseBackend': '数据库',
  'managedLocalOps.storage.databaseSize': 'H2 数据库',
  'managedLocalOps.storage.logsSize': '日志文件',
  'managedLocalOps.storage.diskFree': '磁盘余量',
  'managedLocalOps.storage.diskUsage': (v) =>
    `可用 ${v?.['free'] ?? ''} / 共 ${v?.['total'] ?? ''}（已用 ${v?.['percent'] ?? 0}%）`,
  'managedLocalOps.storage.partial': '部分统计（有界扫描）',
  'managedLocalOps.workers.title': '持久化 Worker 与租约接管',
  'managedLocalOps.workers.summary': '持久化 Worker',
  'managedLocalOps.workers.summaryCounts': (v) =>
    `存活 ${v?.['alive'] ?? 0} / 总计 ${v?.['total'] ?? 0}（就绪 ${v?.['ready'] ?? 0}、陈旧 ${v?.['stale'] ?? 0}、已退役 ${v?.['retired'] ?? 0}）`,
  'managedLocalOps.workers.none': '尚无持久化 Runtime Worker 记录。',
  'managedLocalOps.workers.truncated': '仅扫描最新 256 条 Worker 记录',
  'managedLocalOps.workers.itemsTruncated': '仅展示前 50 条 Worker 摘要',
  'managedLocalOps.workers.aliveTag': '存活',
  'managedLocalOps.workers.staleTag': '陈旧',
  'managedLocalOps.workers.recordFormatV1': (v) =>
    `记录格式 v${v?.['version'] ?? 1}`,
  'managedLocalOps.workers.recordFormatCgroupV2': 'cgroup v2 格式',
  'managedLocalOps.takeover.phase': 'SQL Writer 租约',
  'managedLocalOps.takeover.steady': (v) =>
    `稳态（租约窗口 ${v?.['seconds'] ?? 60} 秒）`,
  'managedLocalOps.takeover.settling': (v) =>
    `接管收敛中 — 剩余 ${v?.['remaining'] ?? 0} 秒`,
  'managedLocalOps.takeover.banner': (v) =>
    `重启后 SQL writer 租约接管中：预计剩余 ${v?.['remaining'] ?? 0} 秒（可接管存活持久化 Worker ${v?.['workers'] ?? 0} 个）。`,
  'managedLocalOps.logs.title': '脱敏尾部日志',
  'managedLocalOps.logs.source.server': 'Java 控制面日志',
  'managedLocalOps.logs.source.harness': 'Hosted Harness 日志',
  'managedLocalOps.logs.load': '查看日志',
  'managedLocalOps.logs.reload': '刷新日志',
  'managedLocalOps.logs.hide': '收起日志',
  'managedLocalOps.logs.copy': '复制日志',
  'managedLocalOps.logs.copied': '已复制',
  'managedLocalOps.logs.loading': '正在拉取脱敏尾部日志…',
  'managedLocalOps.logs.empty': '当前日志文件为空。',
  'managedLocalOps.logs.unavailable': '不可用',
  'managedLocalOps.logs.loadFailed': '拉取日志失败',
  'managedLocalOps.logs.meta': (v) =>
    `共 ${v?.['lines'] ?? 0} 行 · ${v?.['size'] ?? ''}`,
  'managedLocalOps.logs.truncated': '已按有界尾部截断',
  'managedLocalOps.logs.redacted': (v) => `已脱敏 ${v?.['count'] ?? 0} 行`,
  'managedLocalOps.none': '无',
  'managedLocalOps.issue.inspect': '查看 Managed 运行态',
  'managedLocalOps.runtime.title': '运行配置与资源',
  'managedLocalOps.runtime.totalRss': 'Managed 栈总内存 (RSS)',
  'managedLocalOps.runtime.approvalMode': '审批模式',
  'managedLocalOps.runtime.models': '模型目录',
  'managedLocalOps.runtime.modelsValue': (v) =>
    `已配置 ${v?.['count'] ?? 0} 个`,
  'managedLocalOps.runtime.modelsWithDefault': (v) =>
    `${v?.['count'] ?? 0} 个 · 默认 ${v?.['defaultModel'] ?? ''}`,
  'managedLocalOps.runtime.javaRuntime': 'Java 运行时',
  'managedLocalOps.runtime.javaSource.bundled': '内置',
  'managedLocalOps.runtime.javaSource.system': '系统',
  'managedLocalOps.runtime.serverBuild': 'Server JAR 构建',
  'managedLocalOps.runtime.bridges': '本地桥接',
  'managedLocalOps.runtime.bridgeOn': '已启用',
  'managedLocalOps.runtime.bridgeOff': '未启用',
  'managedLocalOps.harness.suspension': '挂起与冷启动',
  'managedLocalOps.harness.suspensionSummary': (v) =>
    `挂起 ${v?.['clean'] ?? 0} 次 · 冷开 ${v?.['coldOpens'] ?? 0} 次`,
  'managedLocalOps.harness.suspensionSummaryWithAvg': (v) =>
    `挂起 ${v?.['clean'] ?? 0} 次 · 冷开 ${v?.['coldOpens'] ?? 0} 次（均 ${v?.['avgMs'] ?? 0} 毫秒）`,
  'managedLocalOps.harness.suspensionAlerts': '挂起异常计数',
  'managedLocalOps.storage.workspacesSize': '工作区数据',
  'managedLocalOps.storage.backupsSize': 'H2 备份',
  'managedLocalOps.storage.runtimeSize': 'Runtime 状态',
  'managedLocalOps.storage.lastBackup': '最近 H2 备份',
  'managedLocalOps.storage.backupSummary': (v) => `共 ${v?.['count'] ?? 0} 份`,
  'managedLocalOps.workers.rss': 'Worker 总内存',
  'managedLocalOps.workers.rssValue': (v) =>
    `${v?.['rss'] ?? ''}（已采样 ${v?.['sampled'] ?? 0} 个）`,
  'managedLocalOps.java.jvmHeap': 'JVM 堆内存',
  'managedLocalOps.java.jvmMeta': (v) =>
    `${v?.['threads'] ?? 0} 线程 · GC ${v?.['gcCount'] ?? 0} 次（${v?.['gcTimeMs'] ?? 0} 毫秒）`,
  'managedLocalOps.java.dbPool': '数据库连接池',
  'managedLocalOps.java.dbPoolValue': (v) =>
    `活跃 ${v?.['active'] ?? 0} · 空闲 ${v?.['idle'] ?? 0} / 上限 ${v?.['max'] ?? 0}`,
  'managedLocalOps.java.dbPoolAlerts': '连接池压力',
  'managedLocalOps.workload.title': '控制面业务负载',
  'managedLocalOps.workload.sessions': '活跃会话',
  'managedLocalOps.workload.sessionsValue': (v) =>
    `活跃 ${v?.['active'] ?? 0} · 已挂 Harness ${v?.['placed'] ?? 0}`,
  'managedLocalOps.workload.turns': '活跃轮次',
  'managedLocalOps.workload.turnsValue': (v) =>
    `活跃 ${v?.['active'] ?? 0} · 审批挂起 ${v?.['parked'] ?? 0}`,
  'managedLocalOps.workload.pendingActions': '待处理审批',
  'managedLocalOps.workload.claimQueue': '认领队列',
  'managedLocalOps.workload.claimQueueEmpty': '0 个等待',
  'managedLocalOps.workload.claimQueueWaiting': (v) =>
    `${v?.['count'] ?? 0} 个等待（最长 ${v?.['seconds'] ?? 0} 秒）`,
  'managedLocalOps.workload.recoveryBlocked': (v) =>
    `恢复阻塞：${v?.['turns'] ?? 0} 个轮次、${v?.['heads'] ?? 0} 个会话头`,
  'managedLocalOps.workload.claimBacklogAlert': (v) =>
    `Harness 认领队列积压：${v?.['count'] ?? 0} 个等待（最长 ${v?.['seconds'] ?? 0} 秒）`,
  'managedLocalOps.workload.unavailable':
    '控制面业务负载查询失败（JVM 与数据库连接池指标仍可用）',
  'managedLocalOps.pauseRefresh': '暂停刷新',
  'managedLocalOps.resumeRefresh': '恢复刷新',
  'managedLocalOps.copyDiagnostics': '复制诊断信息',
  'managedLocalOps.copiedDiagnostics': '已复制',
  'managedLocalOps.issues.title': '异常与警告',
  'managedLocalOps.issues.severity.error': '错误',
  'managedLocalOps.issues.severity.warning': '警告',
  'managedLocalOps.worker.title': '本机个人 Worker',
  'managedLocalOps.worker.gatewayOffline': '网关离线',
  'managedLocalOps.worker.connecting': '正在连接网关',
  'managedLocalOps.worker.reconnecting': '正在重连网关',
  'managedLocalOps.worker.gatewayOnline': '网关在线',
  'managedLocalOps.worker.gatewayUnverified': '网关连接未确认',
  'managedLocalOps.worker.sharingNotice':
    '本地与远端共享目录时，不保证并发写入隔离。建议使用独立的 worktree。',
  'managedLocalOps.worker.invalidPairing':
    '配对参数无效。请使用 HTTPS 网关根地址（仅回环地址可用 HTTP），检查目录是否存在且不涉及主目录整体或私有数据。',
  'managedLocalOps.worker.pairFailed':
    '配对操作失败。请刷新确认状态，检查网关和目录权限，仍未配对时使用新令牌重试。',
  'managedLocalOps.worker.requestFailed':
    '操作失败，请检查本机服务并刷新状态。',
  'managedLocalOps.worker.tokenRequired': '请输入一次性注册令牌。',
  'managedLocalOps.worker.rootsInvalid':
    '请填写 1–32 个授权目录，每行一个绝对路径。',
  'managedLocalOps.worker.processRunning': '进程运行中',
  'managedLocalOps.worker.processStopped': '进程已停止',
  'managedLocalOps.worker.autoStartOn': '自动启动已开启',
  'managedLocalOps.worker.autoStartOff': '自动启动已关闭',
  'managedLocalOps.worker.exitedHint': '进程已退出，请点击“启动”手动恢复。',
  'managedLocalOps.worker.restartToApplyVersion': (v) =>
    `重启 Worker 以应用 ${v?.['version'] ?? ''}。`,
  'managedLocalOps.worker.allowedRoots': '可读写目录',
  'managedLocalOps.worker.shell': 'Shell 命令',
  'managedLocalOps.worker.shellAllowed': '允许',
  'managedLocalOps.worker.shellDenied': '禁止',
  'managedLocalOps.worker.lifecycleNote':
    '启动会开启自动启动，停止会关闭自动启动。断开仅删除本机凭据，不注销远端节点。重新配对需要新令牌。',
  'managedLocalOps.worker.start': '启动',
  'managedLocalOps.worker.stop': '停止',
  'managedLocalOps.worker.disconnect': '断开本机',
  'managedLocalOps.worker.disconnectConfirm':
    '停止进程并删除本机凭据？远端节点将保留。',
  'managedLocalOps.worker.pairAgain': '重新配对',
  'managedLocalOps.worker.pairAgainConfirm':
    '先停止进程并删除本机凭据，再填写新令牌。原配对无法恢复，远端节点将保留。继续？',
  'managedLocalOps.worker.pairSummary': '配对本机（不会自动启动）',
  'managedLocalOps.worker.pairNotice':
    '仅配对可信网关。远端任务可读写授权目录。允许 Shell 可用本机账户执行命令，访问范围可能超出授权目录。',
  'managedLocalOps.worker.gatewayUrl': '网关地址',
  'managedLocalOps.worker.enrollmentToken': '一次性注册令牌',
  'managedLocalOps.worker.allowedDirs': '授权目录（每行一个绝对路径）',
  'managedLocalOps.worker.allowedDirsHint':
    '最多 32 个已存在的项目目录。不要授权整个主目录、.qwen 或本机服务数据目录。',
  'managedLocalOps.worker.allowShell': '允许执行 Shell 命令',
  'managedLocalOps.worker.pair': '配对',
};

export const MANAGED_LOCAL_OPS_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'resources.title': '執行資源',
  'resources.description': '批次操作適用於所有頁面。',
  'resources.shared': '共用程序',
  'resources.processes': '已識別程序',
  'resources.reclaimable': '預計可釋放',
  'resources.none': '暫無執行資源',
  'resources.details': '詳細資料',
  'resources.unavailable':
    '執行資源目前無法使用。請檢查存取權限與服務版本，診斷資訊仍可檢視。',
  'resources.search': '搜尋執行資源',
  'resources.sort': '執行資源排序',
  'resources.memory': '記憶體由高到低',
  'resources.recent': '最近活動優先',
  'resources.active': '最近活動：',
  'resources.showRetired': '顯示已退役程序',
  'resources.empty': '沒有符合條件的執行資源',
  'resources.idle': '閒置',
  'resources.busy': '忙碌',
  'resources.unknown': '未知',
  'resources.retired': '已退役',
  'resources.remoteRelease': '釋放遠端執行環境',
  'resources.remoteIdle': '閒置（遠端）',
  'resources.release': '釋放',
  'resources.workspace': '釋放本工作區閒置程序',
  'resources.all': '釋放所有符合條件的閒置程序',
  'resources.preview': (v) =>
    `釋放 ${v?.['count']} 個程序？預估 RSS：${v?.['total']}`,
  'resources.notice':
    '會保留工作階段記錄與工作區檔案，程序將在需要時重建。已轉為忙碌的程序會略過。',
  'resources.pending': '正在釋放…',
  'resources.confirm': '確認釋放',
  'resources.released': '已釋放',
  'resources.skipped': '未釋放',
  'managed.prRefreshPending': '正在變更 PR 繫結，請在完成後重新整理。',
  'managed.prRefreshUnsupported':
    '此工作區不支援線上重新整理 PR，已保留原有繫結。',
  'managed.prRefreshCredentials':
    '重新整理 PR 需要 GitHub 憑證，已保留原有繫結。',
  'managed.prRefreshFailed': '重新整理 PR 失敗，仍顯示上次的結果。',
  'managed.prListExpired': '清單已過期，請重新整理。',
  'managed.prListTimeout': '重新整理逾時，正在顯示上次成功取得的結果。',
  'managed.workspaceRemovedList': '已移除的工作區',
  'managed.workspaceBackToDirectory': '返回目錄輸入',
  'managed.workspaceRemovedEmpty': '沒有已移除的工作區。',
  'managed.workspaceSelectionLostNotice': (v) =>
    `所選工作區（${v?.['name'] ?? ''}）已不可用，請選擇其他工作區。`,
  'managed.workspaceSelectionFallbackNotice': (v) =>
    `所選工作區（${v?.['name'] ?? ''}）已不可用，已切換到預設工作區。`,
  'managed.workspaceStorageRemovedHint':
    '某個已移除的工作區仍佔用此父資料夾。請先還原該工作區，再匯入同一父資料夾下的其他目錄，或返回修改路徑。',
  'managed.workspaceStorageRestoreUnavailable':
    '先前阻止匯入的工作區已無法還原。請重新匯入此目錄。',
  'managed.workspaceRestore': '還原工作區',
  'managed.workspaceRestoreChoose': '選擇要還原的工作區。',
  'managed.workspaceRestoreConfirm':
    '使用原始 ID 和名稱還原此工作區及其工作階段歷程記錄？',
  'managed.workspaceSharedStorage': '無法移除使用共用儲存空間的工作區。',
  'managed.workspaceRemoveBlocked':
    '請先關閉開啟的工作階段並等待執行中的任務結束，再移除此工作區。',
  'managed.workspaceDetails': '工作區詳細資訊',
  'managed.workspaceCopyId': '複製工作區 ID',
  'managed.workspaceCopyFailed': '無法複製工作區 ID',
  'managed.workspaceRemoveConfirm':
    '從清單中移除此工作區？檔案和工作階段歷程記錄將保留。',
  'managed.prPreview': 'PR 快速預覽',
  'managed.prPreviewFull': '開啟完整清單',
  'managed.prPreviewLoad': '載入 CI',
  'managed.prPreviewRetry': '重試 CI',
  'managed.prPreviewCoverage': '已確認 CI',
  'managed.prPreviewLimit': '僅顯示最近 30 筆，完整篩選和操作請開啟完整清單',
  'managed.prPreviewNotice': '唯讀預覽，完整篩選和操作請開啟完整清單',
  'managed.prPreviewExpired': '預覽已過期，請重新整理',
  'managed.prPreviewError':
    '無法使用預覽。預覽需要本機工作區、github.com 公開儲存庫和工作區權杖。請開啟完整清單檢查認證資訊。',
  'managed.prPreviewAll': '全部',
  'managed.prPreviewDraft': '草稿',
  'managed.prPreviewNone': '無檢查',
  'managed.prPreviewUnavailable': 'CI 暫時無法使用',
  'managed.prPreviewEmpty': '沒有符合條件的 PR',
  'managed.prPreviewCachedBadge': '快取摘要',
  'managed.prPreviewCachedObserved': (v) =>
    `快取視窗已計時 ${v?.['seconds'] ?? 0} 秒`,
  'managed.prPreviewObservedAt': '觀測時間',
  'managed.prCommentsObservedAt': '留言觀測時間',
  'managed.prThreadsIncomplete': '未知（結果不完整）',
  'managed.prPreviewCachedAt': '快取時間',
  'managedLocalOps.title': '本機 Managed 執行態維運',
  'managedLocalOps.subtitle':
    'Java 控制面、Hosted Harness、H2 儲存與重啟租約接管狀態',
  'managedLocalOps.subtitleMysql':
    'Java 控制面、Hosted Harness、MySQL 儲存與重啟租約接管狀態',
  'managedLocalOps.openDialogButton': '本機服務狀態',
  'managedLocalOps.dialogDescription': '檢視本機服務狀態，管理執行資源。',
  'managedLocalOps.refresh': '重新整理',
  'managedLocalOps.refreshing': '重新整理中…',
  'managedLocalOps.loading': '正在載入本機 Managed 診斷資訊…',
  'managedLocalOps.loadFailed': '載入本機 Managed 診斷資訊失敗',
  'managedLocalOps.status.ok': '健康',
  'managedLocalOps.status.degraded': '降級',
  'managedLocalOps.status.error': '異常',
  'managedLocalOps.java.title': 'Java 控制面',
  'managedLocalOps.java.readiness': '就緒狀態',
  'managedLocalOps.java.status.up': '就緒（UP）',
  'managedLocalOps.java.status.down': '未就緒（DOWN）',
  'managedLocalOps.java.status.degraded': '降級',
  'managedLocalOps.java.status.unreachable': '無法連線',
  'managedLocalOps.java.components': 'Actuator 檢查',
  'managedLocalOps.java.latency': '探測耗時',
  'managedLocalOps.java.latencyValue': (v) => `${v?.['ms'] ?? 0} 毫秒`,
  'managedLocalOps.java.process': '處理程序',
  'managedLocalOps.harness.title': 'Hosted Harness 元件',
  'managedLocalOps.harness.status.ok': '正常承接工作',
  'managedLocalOps.harness.status.draining': '排空中',
  'managedLocalOps.harness.status.degraded': '降級',
  'managedLocalOps.harness.status.unavailable': '不可用',
  'managedLocalOps.harness.state': '執行狀態',
  'managedLocalOps.harness.pollStatus': '輪詢狀態',
  'managedLocalOps.harness.lastPoll': '最近輪詢',
  'managedLocalOps.harness.stale': '健康檔案已過期',
  'managedLocalOps.processAlive': (v) => `處理程序 ${v?.['pid'] ?? ''}（存活）`,
  'managedLocalOps.processExited': (v) =>
    `處理程序 ${v?.['pid'] ?? ''}（已結束）`,
  'managedLocalOps.processUnknown': (v) => `處理程序 ${v?.['pid'] ?? ''}`,
  'managedLocalOps.storage.title': 'Managed 資料與儲存',
  'managedLocalOps.storage.dataDir': '資料目錄',
  'managedLocalOps.storage.totalSize': '資料目錄總計',
  'managedLocalOps.storage.databaseBackend': '資料庫',
  'managedLocalOps.storage.databaseSize': 'H2 資料庫',
  'managedLocalOps.storage.logsSize': '日誌檔案',
  'managedLocalOps.storage.diskFree': '磁碟可用空間',
  'managedLocalOps.storage.diskUsage': (v) =>
    `可用 ${v?.['free'] ?? ''} / 共 ${v?.['total'] ?? ''}（已用 ${v?.['percent'] ?? 0}%）`,
  'managedLocalOps.storage.partial': '部分統計（有界掃描）',
  'managedLocalOps.workers.title': '持久化 Worker 與租約接管',
  'managedLocalOps.workers.summary': '持久化 Worker',
  'managedLocalOps.workers.summaryCounts': (v) =>
    `存活 ${v?.['alive'] ?? 0} / 總計 ${v?.['total'] ?? 0}（就緒 ${v?.['ready'] ?? 0}、陳舊 ${v?.['stale'] ?? 0}、已退役 ${v?.['retired'] ?? 0}）`,
  'managedLocalOps.workers.none': '尚無持久化 Runtime Worker 紀錄。',
  'managedLocalOps.workers.truncated': '僅掃描最新 256 筆 Worker 紀錄',
  'managedLocalOps.workers.itemsTruncated': '僅顯示前 50 筆 Worker 摘要',
  'managedLocalOps.workers.aliveTag': '存活',
  'managedLocalOps.workers.staleTag': '陳舊',
  'managedLocalOps.workers.recordFormatV1': (v) =>
    `紀錄格式 v${v?.['version'] ?? 1}`,
  'managedLocalOps.workers.recordFormatCgroupV2': 'cgroup v2 格式',
  'managedLocalOps.takeover.phase': 'SQL Writer 租約',
  'managedLocalOps.takeover.steady': (v) =>
    `穩態（租約視窗 ${v?.['seconds'] ?? 60} 秒）`,
  'managedLocalOps.takeover.settling': (v) =>
    `接管收斂中 — 剩餘 ${v?.['remaining'] ?? 0} 秒`,
  'managedLocalOps.takeover.banner': (v) =>
    `重啟後 SQL writer 租約接管中：預計剩餘 ${v?.['remaining'] ?? 0} 秒（可接管存活持久化 Worker ${v?.['workers'] ?? 0} 個）。`,
  'managedLocalOps.logs.title': '遮蔽憑證尾部日誌',
  'managedLocalOps.logs.source.server': 'Java 控制面日誌',
  'managedLocalOps.logs.source.harness': 'Hosted Harness 日誌',
  'managedLocalOps.logs.load': '檢視日誌',
  'managedLocalOps.logs.reload': '重新整理日誌',
  'managedLocalOps.logs.hide': '收合日誌',
  'managedLocalOps.logs.copy': '複製日誌',
  'managedLocalOps.logs.copied': '已複製',
  'managedLocalOps.logs.loading': '正在載入已遮蔽尾部日誌…',
  'managedLocalOps.logs.empty': '目前日誌檔案為空。',
  'managedLocalOps.logs.unavailable': '不可用',
  'managedLocalOps.logs.loadFailed': '載入日誌失敗',
  'managedLocalOps.logs.meta': (v) =>
    `共 ${v?.['lines'] ?? 0} 行 · ${v?.['size'] ?? ''}`,
  'managedLocalOps.logs.truncated': '已依有界尾部截斷',
  'managedLocalOps.logs.redacted': (v) => `已遮蔽 ${v?.['count'] ?? 0} 行`,
  'managedLocalOps.none': '無',
  'managedLocalOps.issue.inspect': '檢視 Managed 執行態',
  'managedLocalOps.runtime.title': '執行配置與資源',
  'managedLocalOps.runtime.totalRss': 'Managed 堆疊總記憶體 (RSS)',
  'managedLocalOps.runtime.approvalMode': '審批模式',
  'managedLocalOps.runtime.models': '模型目錄',
  'managedLocalOps.runtime.modelsValue': (v) =>
    `已配置 ${v?.['count'] ?? 0} 個`,
  'managedLocalOps.runtime.modelsWithDefault': (v) =>
    `${v?.['count'] ?? 0} 個 · 預設 ${v?.['defaultModel'] ?? ''}`,
  'managedLocalOps.runtime.javaRuntime': 'Java 執行環境',
  'managedLocalOps.runtime.javaSource.bundled': '內建',
  'managedLocalOps.runtime.javaSource.system': '系統',
  'managedLocalOps.runtime.serverBuild': 'Server JAR 建置',
  'managedLocalOps.runtime.bridges': '本機橋接',
  'managedLocalOps.runtime.bridgeOn': '已啟用',
  'managedLocalOps.runtime.bridgeOff': '未啟用',
  'managedLocalOps.harness.suspension': '掛起與冷啟動',
  'managedLocalOps.harness.suspensionSummary': (v) =>
    `掛起 ${v?.['clean'] ?? 0} 次 · 冷開 ${v?.['coldOpens'] ?? 0} 次`,
  'managedLocalOps.harness.suspensionSummaryWithAvg': (v) =>
    `掛起 ${v?.['clean'] ?? 0} 次 · 冷開 ${v?.['coldOpens'] ?? 0} 次（均 ${v?.['avgMs'] ?? 0} 毫秒）`,
  'managedLocalOps.harness.suspensionAlerts': '掛起異常計數',
  'managedLocalOps.storage.workspacesSize': '工作區資料',
  'managedLocalOps.storage.backupsSize': 'H2 備份',
  'managedLocalOps.storage.runtimeSize': 'Runtime 狀態',
  'managedLocalOps.storage.lastBackup': '最近 H2 備份',
  'managedLocalOps.storage.backupSummary': (v) => `共 ${v?.['count'] ?? 0} 份`,
  'managedLocalOps.workers.rss': 'Worker 總記憶體',
  'managedLocalOps.workers.rssValue': (v) =>
    `${v?.['rss'] ?? ''}（已取樣 ${v?.['sampled'] ?? 0} 個）`,
  'managedLocalOps.java.jvmHeap': 'JVM 堆積記憶體',
  'managedLocalOps.java.jvmMeta': (v) =>
    `${v?.['threads'] ?? 0} 執行緒 · GC ${v?.['gcCount'] ?? 0} 次（${v?.['gcTimeMs'] ?? 0} 毫秒）`,
  'managedLocalOps.java.dbPool': '資料庫連線池',
  'managedLocalOps.java.dbPoolValue': (v) =>
    `使用中 ${v?.['active'] ?? 0} · 閒置 ${v?.['idle'] ?? 0} / 上限 ${v?.['max'] ?? 0}`,
  'managedLocalOps.java.dbPoolAlerts': '連線池壓力',
  'managedLocalOps.workload.title': '控制面業務負載',
  'managedLocalOps.workload.sessions': '活躍工作階段',
  'managedLocalOps.workload.sessionsValue': (v) =>
    `活躍 ${v?.['active'] ?? 0} · 已掛 Harness ${v?.['placed'] ?? 0}`,
  'managedLocalOps.workload.turns': '活躍輪次',
  'managedLocalOps.workload.turnsValue': (v) =>
    `活躍 ${v?.['active'] ?? 0} · 審批掛起 ${v?.['parked'] ?? 0}`,
  'managedLocalOps.workload.pendingActions': '待處理審批',
  'managedLocalOps.workload.claimQueue': '認領佇列',
  'managedLocalOps.workload.claimQueueEmpty': '0 個等待',
  'managedLocalOps.workload.claimQueueWaiting': (v) =>
    `${v?.['count'] ?? 0} 個等待（最長 ${v?.['seconds'] ?? 0} 秒）`,
  'managedLocalOps.workload.recoveryBlocked': (v) =>
    `復原阻塞：${v?.['turns'] ?? 0} 個輪次、${v?.['heads'] ?? 0} 個工作階段頭`,
  'managedLocalOps.workload.claimBacklogAlert': (v) =>
    `Harness 認領佇列積壓：${v?.['count'] ?? 0} 個等待（最長 ${v?.['seconds'] ?? 0} 秒）`,
  'managedLocalOps.workload.unavailable':
    '控制面業務負載查詢失敗（JVM 與資料庫連線池指標仍可用）',
  'managedLocalOps.pauseRefresh': '暫停重新整理',
  'managedLocalOps.resumeRefresh': '恢復重新整理',
  'managedLocalOps.copyDiagnostics': '複製診斷資訊',
  'managedLocalOps.copiedDiagnostics': '已複製',
  'managedLocalOps.issues.title': '異常與警告',
  'managedLocalOps.issues.severity.error': '錯誤',
  'managedLocalOps.issues.severity.warning': '警告',
  'managedLocalOps.worker.title': '本機個人 Worker',
  'managedLocalOps.worker.gatewayOffline': '閘道離線',
  'managedLocalOps.worker.connecting': '正在連線閘道',
  'managedLocalOps.worker.reconnecting': '正在重新連線閘道',
  'managedLocalOps.worker.gatewayOnline': '閘道線上',
  'managedLocalOps.worker.gatewayUnverified': '閘道連線未確認',
  'managedLocalOps.worker.sharingNotice':
    '本機與遠端共用目錄時，不保證並行寫入隔離。建議使用獨立的 worktree。',
  'managedLocalOps.worker.invalidPairing':
    '配對參數無效。請使用 HTTPS 閘道根位址（僅迴圈位址可用 HTTP），檢查目錄是否存在且不涉及主目錄整體或私有資料。',
  'managedLocalOps.worker.pairFailed':
    '配對操作失敗。請重新整理確認狀態，檢查閘道和目錄權限，仍未配對時使用新權杖重試。',
  'managedLocalOps.worker.requestFailed':
    '操作失敗，請檢查本機服務並重新整理狀態。',
  'managedLocalOps.worker.tokenRequired': '請輸入一次性註冊權杖。',
  'managedLocalOps.worker.rootsInvalid':
    '請填寫 1–32 個授權目錄，每行一個絕對路徑。',
  'managedLocalOps.worker.processRunning': '程序執行中',
  'managedLocalOps.worker.processStopped': '程序已停止',
  'managedLocalOps.worker.autoStartOn': '自動啟動已開啟',
  'managedLocalOps.worker.autoStartOff': '自動啟動已關閉',
  'managedLocalOps.worker.exitedHint': '程序已結束，請點擊「啟動」手動恢復。',
  'managedLocalOps.worker.restartToApplyVersion': (v) =>
    `重啟 Worker 以套用 ${v?.['version'] ?? ''}。`,
  'managedLocalOps.worker.allowedRoots': '可讀寫目錄',
  'managedLocalOps.worker.shell': 'Shell 指令',
  'managedLocalOps.worker.shellAllowed': '允許',
  'managedLocalOps.worker.shellDenied': '禁止',
  'managedLocalOps.worker.lifecycleNote':
    '啟動會開啟自動啟動，停止會關閉自動啟動。中斷僅刪除本機憑證，不註銷遠端節點。重新配對需要新權杖。',
  'managedLocalOps.worker.start': '啟動',
  'managedLocalOps.worker.stop': '停止',
  'managedLocalOps.worker.disconnect': '中斷本機',
  'managedLocalOps.worker.disconnectConfirm':
    '停止程序並刪除本機憑證？遠端節點將保留。',
  'managedLocalOps.worker.pairAgain': '重新配對',
  'managedLocalOps.worker.pairAgainConfirm':
    '先停止程序並刪除本機憑證，再填寫新權杖。原配對無法恢復，遠端節點將保留。繼續？',
  'managedLocalOps.worker.pairSummary': '配對本機（不會自動啟動）',
  'managedLocalOps.worker.pairNotice':
    '僅配對可信閘道。遠端工作可讀寫授權目錄。允許 Shell 可用本機帳戶執行命令，存取範圍可能超出授權目錄。',
  'managedLocalOps.worker.gatewayUrl': '閘道位址',
  'managedLocalOps.worker.enrollmentToken': '一次性註冊權杖',
  'managedLocalOps.worker.allowedDirs': '授權目錄（每行一個絕對路徑）',
  'managedLocalOps.worker.allowedDirsHint':
    '最多 32 個已存在的專案目錄。不要授權整個主目錄、.qwen 或本機服務資料目錄。',
  'managedLocalOps.worker.allowShell': '允許執行 Shell 命令',
  'managedLocalOps.worker.pair': '配對',
};

export const MANAGED_LOCAL_OPS_MESSAGES_RU: Record<string, MessageEntry> = {
  'resources.title': 'Ресурсы среды выполнения',
  'resources.description': 'Групповые действия охватывают все страницы.',
  'resources.shared': 'Общий процесс',
  'resources.processes': 'Распознанные процессы',
  'resources.reclaimable': 'Можно освободить (оценка)',
  'resources.none': 'Пока нет ресурсов среды выполнения',
  'resources.details': 'Подробнее',
  'resources.unavailable':
    'Список недоступен. Проверьте права доступа и версию службы; диагностика остаётся доступной.',
  'resources.search': 'Поиск процессов',
  'resources.sort': 'Порядок процессов',
  'resources.memory': 'Сначала по объёму памяти',
  'resources.recent': 'Сначала недавние',
  'resources.active': 'Последняя активность:',
  'resources.showRetired': 'Показать завершённые',
  'resources.empty': 'Подходящих процессов нет',
  'resources.idle': 'Простаивает',
  'resources.busy': 'Занят',
  'resources.unknown': 'Неизвестно',
  'resources.retired': 'Завершён',
  'resources.remoteRelease': 'Освободить удалённую среду',
  'resources.remoteIdle': 'Простаивает (удалённо)',
  'resources.release': 'Освободить',
  'resources.workspace': 'Освободить простаивающие в области',
  'resources.all': 'Освободить все подходящие простаивающие',
  'resources.preview': (v) =>
    `Освободить процессы (${v?.['count']})? Оценка RSS: ${v?.['total']}`,
  'resources.notice':
    'Сеансы и файлы сохранятся. Процессы запустятся снова при необходимости. Занятые процессы будут пропущены.',
  'resources.pending': 'Освобождение…',
  'resources.confirm': 'Подтвердить освобождение',
  'resources.released': 'Освобождён',
  'resources.skipped': 'Не освобождён',
  'managed.prRefreshPending':
    'Привязки PR меняются. Обновите данные после завершения операции.',
  'managed.prRefreshUnsupported':
    'Эта рабочая область не поддерживает обновление PR через сеть. Привязки сохранены.',
  'managed.prRefreshCredentials':
    'Для обновления PR нужны учётные данные GitHub. Привязки сохранены.',
  'managed.prRefreshFailed':
    'Не удалось обновить PR. Показаны предыдущие результаты.',
  'managed.prListExpired': 'Срок действия списка истёк. Обновите его.',
  'managed.prListTimeout':
    'Время обновления истекло. Показан последний успешный результат.',
  'managed.workspaceRemovedList': 'Удалённые рабочие области',
  'managed.workspaceBackToDirectory': 'Назад к вводу каталога',
  'managed.workspaceRemovedEmpty': 'Нет удалённых рабочих пространств.',
  'managed.workspaceSelectionLostNotice': (v) =>
    `Выбранное рабочее пространство (${v?.['name'] ?? ''}) больше недоступно. Выберите другое рабочее пространство.`,
  'managed.workspaceSelectionFallbackNotice': (v) =>
    `Выбранное рабочее пространство (${v?.['name'] ?? ''}) больше недоступно. Выполнено переключение на рабочее пространство по умолчанию.`,
  'managed.workspaceStorageRemovedHint':
    'Удалённое рабочее пространство всё ещё использует эту родительскую папку. Сначала восстановите его, чтобы импортировать другие папки из того же родителя, или вернитесь назад.',
  'managed.workspaceStorageRestoreUnavailable':
    'Рабочая область, которая блокировала импорт, недоступна для восстановления. Повторите импорт каталога.',
  'managed.workspaceRestore': 'Восстановить рабочую область',
  'managed.workspaceRestoreChoose':
    'Выберите рабочую область для восстановления.',
  'managed.workspaceRestoreConfirm':
    'Восстановить рабочую область с исходным ID, названием и историей сеансов?',
  'managed.workspaceSharedStorage':
    'Нельзя удалить рабочую область с общим хранилищем.',
  'managed.workspaceRemoveBlocked':
    'Закройте открытые сеансы и дождитесь завершения работы, прежде чем удалять рабочую область.',
  'managed.workspaceDetails': 'Сведения о рабочей области',
  'managed.workspaceCopyId': 'Копировать ID рабочей области',
  'managed.workspaceCopyFailed': 'Не удалось скопировать ID рабочей области',
  'managed.workspaceRemoveConfirm':
    'Убрать рабочую область из списка? Файлы и история сеансов сохранятся.',
  'managed.prPreview': 'Быстрый просмотр PR',
  'managed.prPreviewFull': 'Открыть полный список',
  'managed.prPreviewLoad': 'Загрузить CI',
  'managed.prPreviewRetry': 'Повторить загрузку CI',
  'managed.prPreviewCoverage': 'Подтверждённые результаты CI',
  'managed.prPreviewLimit':
    'Показаны только последние 30 PR. Откройте полный список для доступа ко всем фильтрам и действиям.',
  'managed.prPreviewNotice':
    'Только просмотр. Откройте полный список для доступа ко всем фильтрам и действиям.',
  'managed.prPreviewExpired': 'Срок просмотра истёк. Обновите данные.',
  'managed.prPreviewError':
    'Предпросмотр недоступен. Требуются локальное рабочее пространство, публичный репозиторий на github.com и токен рабочего пространства. Откройте полный список, чтобы проверить учётные данные.',
  'managed.prPreviewAll': 'Все',
  'managed.prPreviewDraft': 'Черновики',
  'managed.prPreviewNone': 'Нет проверок',
  'managed.prPreviewUnavailable': 'CI временно недоступен',
  'managed.prPreviewEmpty': 'Нет подходящих PR',
  'managed.prPreviewCachedBadge': 'Кэшированная сводка',
  'managed.prPreviewCachedObserved': (v) =>
    `Возраст окна кэша: ${v?.['seconds'] ?? 0} с`,
  'managed.prPreviewObservedAt': 'Время наблюдения',
  'managed.prCommentsObservedAt': 'Время проверки комментариев',
  'managed.prThreadsIncomplete': 'Неизвестно (неполные данные)',
  'managed.prPreviewCachedAt': 'Кэшировано',
  'managedLocalOps.title': 'Локальная среда Managed',
  'managedLocalOps.subtitle':
    'Контрольная плоскость Java, Hosted Harness, хранилище H2 и перехват аренды при перезапуске',
  'managedLocalOps.subtitleMysql':
    'Контрольная плоскость Java, Hosted Harness, хранилище MySQL и перехват аренды при перезапуске',
  'managedLocalOps.openDialogButton': 'Состояние локальной службы',
  'managedLocalOps.dialogDescription':
    'Проверяйте состояние локальной службы и управляйте ресурсами среды выполнения.',
  'managedLocalOps.refresh': 'Обновить',
  'managedLocalOps.refreshing': 'Обновление…',
  'managedLocalOps.loading': 'Загрузка локальной диагностики Managed…',
  'managedLocalOps.loadFailed':
    'Не удалось загрузить локальную диагностику Managed',
  'managedLocalOps.status.ok': 'Исправно',
  'managedLocalOps.status.degraded': 'Деградация',
  'managedLocalOps.status.error': 'Неисправно',
  'managedLocalOps.java.title': 'Контрольная плоскость Java',
  'managedLocalOps.java.readiness': 'Готовность',
  'managedLocalOps.java.status.up': 'Готово (UP)',
  'managedLocalOps.java.status.down': 'Не готово (DOWN)',
  'managedLocalOps.java.status.degraded': 'Деградация',
  'managedLocalOps.java.status.unreachable': 'Недоступно',
  'managedLocalOps.java.components': 'Проверки Actuator',
  'managedLocalOps.java.latency': 'Задержка проверки',
  'managedLocalOps.java.latencyValue': (v) => `${v?.['ms'] ?? 0} мс`,
  'managedLocalOps.java.process': 'Процесс',
  'managedLocalOps.harness.title': 'Узел Hosted Harness',
  'managedLocalOps.harness.status.ok': 'Принимает задачи',
  'managedLocalOps.harness.status.draining': 'Завершение работы',
  'managedLocalOps.harness.status.degraded': 'Деградация',
  'managedLocalOps.harness.status.unavailable': 'Недоступно',
  'managedLocalOps.harness.state': 'Состояние',
  'managedLocalOps.harness.pollStatus': 'Статус опроса',
  'managedLocalOps.harness.lastPoll': 'Последний опрос',
  'managedLocalOps.harness.stale': 'Файл состояния устарел',
  'managedLocalOps.processAlive': (v) => `PID ${v?.['pid'] ?? ''} (активен)`,
  'managedLocalOps.processExited': (v) => `PID ${v?.['pid'] ?? ''} (завершён)`,
  'managedLocalOps.processUnknown': (v) => `Процесс ${v?.['pid'] ?? ''}`,
  'managedLocalOps.storage.title': 'Локальное хранилище Managed',
  'managedLocalOps.storage.dataDir': 'Каталог данных',
  'managedLocalOps.storage.totalSize': 'Общий объём данных',
  'managedLocalOps.storage.databaseBackend': 'База данных',
  'managedLocalOps.storage.databaseSize': 'База данных H2',
  'managedLocalOps.storage.logsSize': 'Файлы журналов',
  'managedLocalOps.storage.diskFree': 'Свободно на диске',
  'managedLocalOps.storage.diskUsage': (v) =>
    `Свободно ${v?.['free'] ?? ''} из ${v?.['total'] ?? ''} (занято ${v?.['percent'] ?? 0}%)`,
  'managedLocalOps.storage.partial': 'Частично (ограниченный обход)',
  'managedLocalOps.workers.title': 'Постоянные воркеры и аренда',
  'managedLocalOps.workers.summary': 'Постоянные воркеры',
  'managedLocalOps.workers.summaryCounts': (v) =>
    `${v?.['alive'] ?? 0} активных / ${v?.['total'] ?? 0} всего (${v?.['ready'] ?? 0} готово, ${v?.['stale'] ?? 0} устарело, ${v?.['retired'] ?? 0} выведено)`,
  'managedLocalOps.workers.none': 'Постоянные воркеры ещё не зарегистрированы.',
  'managedLocalOps.workers.truncated':
    'Обход ограничен 256 самыми новыми записями воркеров',
  'managedLocalOps.workers.itemsTruncated':
    'Показаны первые 50 сводок по воркерам',
  'managedLocalOps.workers.aliveTag': 'активен',
  'managedLocalOps.workers.staleTag': 'устарел',
  'managedLocalOps.workers.recordFormatV1': (v) =>
    `формат записи v${v?.['version'] ?? 1}`,
  'managedLocalOps.workers.recordFormatCgroupV2': 'формат cgroup v2',
  'managedLocalOps.takeover.phase': 'Аренда SQL-записи',
  'managedLocalOps.takeover.steady': (v) =>
    `Стабильно (окно аренды ${v?.['seconds'] ?? 60} с)`,
  'managedLocalOps.takeover.settling': (v) =>
    `Перехват аренды — осталось ${v?.['remaining'] ?? 0} с`,
  'managedLocalOps.takeover.banner': (v) =>
    `После перезапуска идёт перехват аренды SQL-записи: осталось ~${v?.['remaining'] ?? 0} с (активных воркеров для подхвата: ${v?.['workers'] ?? 0}).`,
  'managedLocalOps.logs.title': 'Очищенные хвосты журналов',
  'managedLocalOps.logs.source.server': 'Журнал Java-сервера',
  'managedLocalOps.logs.source.harness': 'Журнал Hosted Harness',
  'managedLocalOps.logs.load': 'Загрузить журнал',
  'managedLocalOps.logs.reload': 'Обновить журнал',
  'managedLocalOps.logs.hide': 'Скрыть журнал',
  'managedLocalOps.logs.copy': 'Копировать журнал',
  'managedLocalOps.logs.copied': 'Скопировано',
  'managedLocalOps.logs.loading': 'Загрузка очищенного хвоста журнала…',
  'managedLocalOps.logs.empty': 'Файл журнала сейчас пуст.',
  'managedLocalOps.logs.unavailable': 'Недоступно',
  'managedLocalOps.logs.loadFailed': 'Не удалось загрузить журнал',
  'managedLocalOps.logs.meta': (v) =>
    `${v?.['lines'] ?? 0} строк · ${v?.['size'] ?? ''}`,
  'managedLocalOps.logs.truncated': 'Обрезано до ограниченного хвоста',
  'managedLocalOps.logs.redacted': (v) =>
    `Скрыто секретов в ${v?.['count'] ?? 0} строках`,
  'managedLocalOps.none': 'Нет',
  'managedLocalOps.issue.inspect': 'Проверить Managed',
  'managedLocalOps.runtime.title': 'Конфигурация и ресурсы',
  'managedLocalOps.runtime.totalRss': 'Память стека Managed (RSS)',
  'managedLocalOps.runtime.approvalMode': 'Режим подтверждения',
  'managedLocalOps.runtime.models': 'Модели',
  'managedLocalOps.runtime.modelsValue': (v) =>
    `Настроено: ${v?.['count'] ?? 0}`,
  'managedLocalOps.runtime.modelsWithDefault': (v) =>
    `${v?.['count'] ?? 0} · по умолчанию ${v?.['defaultModel'] ?? ''}`,
  'managedLocalOps.runtime.javaRuntime': 'Среда Java',
  'managedLocalOps.runtime.javaSource.bundled': 'встроенная',
  'managedLocalOps.runtime.javaSource.system': 'системная',
  'managedLocalOps.runtime.serverBuild': 'Сборка Server JAR',
  'managedLocalOps.runtime.bridges': 'Локальные мосты',
  'managedLocalOps.runtime.bridgeOn': 'вкл',
  'managedLocalOps.runtime.bridgeOff': 'выкл',
  'managedLocalOps.harness.suspension': 'Приостановка и запуск',
  'managedLocalOps.harness.suspensionSummary': (v) =>
    `Приостановлено: ${v?.['clean'] ?? 0} · холодных запусков: ${v?.['coldOpens'] ?? 0}`,
  'managedLocalOps.harness.suspensionSummaryWithAvg': (v) =>
    `Приостановлено: ${v?.['clean'] ?? 0} · холодных запусков: ${v?.['coldOpens'] ?? 0} (ср. ${v?.['avgMs'] ?? 0} мс)`,
  'managedLocalOps.harness.suspensionAlerts': 'Сбои приостановки',
  'managedLocalOps.storage.workspacesSize': 'Рабочие области',
  'managedLocalOps.storage.backupsSize': 'Резервные копии H2',
  'managedLocalOps.storage.runtimeSize': 'Состояние runtime',
  'managedLocalOps.storage.lastBackup': 'Последняя копия H2',
  'managedLocalOps.storage.backupSummary': (v) =>
    `Сохранено: ${v?.['count'] ?? 0}`,
  'managedLocalOps.workers.rss': 'Память воркеров',
  'managedLocalOps.workers.rssValue': (v) =>
    `${v?.['rss'] ?? ''} (измерено: ${v?.['sampled'] ?? 0})`,
  'managedLocalOps.java.jvmHeap': 'Куча JVM',
  'managedLocalOps.java.jvmMeta': (v) =>
    `потоков: ${v?.['threads'] ?? 0} · GC ${v?.['gcCount'] ?? 0} (${v?.['gcTimeMs'] ?? 0} мс)`,
  'managedLocalOps.java.dbPool': 'Пул БД',
  'managedLocalOps.java.dbPoolValue': (v) =>
    `акт.: ${v?.['active'] ?? 0} · своб.: ${v?.['idle'] ?? 0} / макс. ${v?.['max'] ?? 0}`,
  'managedLocalOps.java.dbPoolAlerts': 'Нагрузка пула БД',
  'managedLocalOps.workload.title': 'Нагрузка контрольной плоскости',
  'managedLocalOps.workload.sessions': 'Активные сессии',
  'managedLocalOps.workload.sessionsValue': (v) =>
    `активных: ${v?.['active'] ?? 0} · в Harness: ${v?.['placed'] ?? 0}`,
  'managedLocalOps.workload.turns': 'Активные ходы',
  'managedLocalOps.workload.turnsValue': (v) =>
    `активных: ${v?.['active'] ?? 0} · ожидают: ${v?.['parked'] ?? 0}`,
  'managedLocalOps.workload.pendingActions': 'Ожидающие действия',
  'managedLocalOps.workload.claimQueue': 'Очередь захвата',
  'managedLocalOps.workload.claimQueueEmpty': '0 в очереди',
  'managedLocalOps.workload.claimQueueWaiting': (v) =>
    `в очереди: ${v?.['count'] ?? 0} (макс. ${v?.['seconds'] ?? 0} с)`,
  'managedLocalOps.workload.recoveryBlocked': (v) =>
    `Блокировка восстановления: ходов ${v?.['turns'] ?? 0}, голов сессий ${v?.['heads'] ?? 0}`,
  'managedLocalOps.workload.claimBacklogAlert': (v) =>
    `Задержка очереди захвата Harness: ${v?.['count'] ?? 0} (макс. ${v?.['seconds'] ?? 0} с)`,
  'managedLocalOps.workload.unavailable':
    'Ошибка SQL-запроса нагрузки контрольной плоскости (метрики JVM и пула БД доступны)',
  'managedLocalOps.pauseRefresh': 'Приостановить обновление',
  'managedLocalOps.resumeRefresh': 'Возобновить обновление',
  'managedLocalOps.copyDiagnostics': 'Скопировать диагностику',
  'managedLocalOps.copiedDiagnostics': 'Скопировано',
  'managedLocalOps.issues.title': 'Проблемы',
  'managedLocalOps.issues.severity.error': 'Ошибка',
  'managedLocalOps.issues.severity.warning': 'Предупреждение',
  'managedLocalOps.worker.title': 'Personal Worker на этом компьютере',
  'managedLocalOps.worker.gatewayOffline': 'Шлюз недоступен',
  'managedLocalOps.worker.connecting': 'Подключение к шлюзу',
  'managedLocalOps.worker.reconnecting': 'Переподключение к шлюзу',
  'managedLocalOps.worker.gatewayOnline': 'Шлюз в сети',
  'managedLocalOps.worker.gatewayUnverified':
    'Подключение к шлюзу не подтверждено',
  'managedLocalOps.worker.sharingNotice':
    'При общем доступе к каталогам одновременная запись локально и удалённо не изолируется. Используйте отдельные worktree.',
  'managedLocalOps.worker.invalidPairing':
    'Недопустимые параметры привязки. Используйте HTTPS-адрес корня шлюза (HTTP только для loopback). Проверьте существование каталогов и исключите весь домашний каталог и личные данные.',
  'managedLocalOps.worker.pairFailed':
    'Не удалось выполнить привязку. Обновите состояние, проверьте доступ к шлюзу и права на каталоги, затем повторите с новым токеном, если привязка не завершена.',
  'managedLocalOps.worker.requestFailed':
    'Запрос не выполнен. Проверьте локальную службу и обновите состояние.',
  'managedLocalOps.worker.tokenRequired':
    'Введите одноразовый токен регистрации.',
  'managedLocalOps.worker.rootsInvalid':
    'Укажите от 1 до 32 каталогов, по одному абсолютному пути в строке.',
  'managedLocalOps.worker.processRunning': 'Процесс выполняется',
  'managedLocalOps.worker.processStopped': 'Процесс остановлен',
  'managedLocalOps.worker.autoStartOn': 'Автозапуск включён',
  'managedLocalOps.worker.autoStartOff': 'Автозапуск отключён',
  'managedLocalOps.worker.exitedHint':
    'Процесс завершён. Нажмите «Запустить», чтобы возобновить вручную.',
  'managedLocalOps.worker.restartToApplyVersion': (v) =>
    `Перезапустите воркер, чтобы применить ${v?.['version'] ?? ''}.`,
  'managedLocalOps.worker.allowedRoots': 'Каталоги для чтения и записи',
  'managedLocalOps.worker.shell': 'Оболочка',
  'managedLocalOps.worker.shellAllowed': 'Разрешено',
  'managedLocalOps.worker.shellDenied': 'Запрещено',
  'managedLocalOps.worker.lifecycleNote':
    'Запуск включает автозапуск, остановка отключает его. Отключение удаляет только локальные учётные данные, удалённая регистрация сохраняется. Для новой привязки нужен новый токен.',
  'managedLocalOps.worker.start': 'Запустить',
  'managedLocalOps.worker.stop': 'Остановить',
  'managedLocalOps.worker.disconnect': 'Отключить локально',
  'managedLocalOps.worker.disconnectConfirm':
    'Остановить процесс и удалить локальные учётные данные? Удалённая регистрация сохранится.',
  'managedLocalOps.worker.pairAgain': 'Привязать заново',
  'managedLocalOps.worker.pairAgainConfirm':
    'Остановить процесс и удалить локальные учётные данные, затем ввести новый токен? Исходную привязку восстановить нельзя. Удалённая регистрация сохранится.',
  'managedLocalOps.worker.pairSummary':
    'Привязать этот компьютер (Worker не запускается автоматически)',
  'managedLocalOps.worker.pairNotice':
    'Привязывайте только к доверенному шлюзу. Удалённые задачи могут читать и записывать разрешённые каталоги. При разрешённом Shell команды выполняются от имени локального пользователя и могут обращаться к файлам вне этих каталогов.',
  'managedLocalOps.worker.gatewayUrl': 'Адрес шлюза',
  'managedLocalOps.worker.enrollmentToken': 'Одноразовый токен регистрации',
  'managedLocalOps.worker.allowedDirs':
    'Разрешённые каталоги (по одному абсолютному пути в строке)',
  'managedLocalOps.worker.allowedDirsHint':
    'До 32 существующих каталогов проектов. Не указывайте весь домашний каталог, .qwen или каталог данных локальной службы.',
  'managedLocalOps.worker.allowShell': 'Разрешить команды Shell',
  'managedLocalOps.worker.pair': 'Привязать',
};

export const MANAGED_LOCAL_OPS_MESSAGES_AR: Record<string, MessageEntry> = {
  'resources.title': 'موارد التشغيل',
  'resources.description': 'تشمل الإجراءات الجماعية جميع الصفحات.',
  'resources.shared': 'عملية مشتركة',
  'resources.processes': 'العمليات التي تم التعرف عليها',
  'resources.reclaimable': 'الذاكرة المتوقع تحريرها',
  'resources.none': 'لا توجد موارد تشغيل حاليًا',
  'resources.details': 'التفاصيل',
  'resources.unavailable':
    'قائمة الموارد غير متاحة. تحقق من الصلاحيات وإصدار الخدمة؛ ما زالت التشخيصات متاحة.',
  'resources.search': 'البحث في موارد التشغيل',
  'resources.sort': 'ترتيب موارد التشغيل',
  'resources.memory': 'الأكثر استهلاكًا للذاكرة أولًا',
  'resources.recent': 'الأحدث نشاطًا أولًا',
  'resources.active': 'آخر نشاط:',
  'resources.showRetired': 'إظهار العمليات المنتهية',
  'resources.empty': 'لا توجد موارد مطابقة',
  'resources.idle': 'خاملة',
  'resources.busy': 'مشغولة',
  'resources.unknown': 'غير معروفة',
  'resources.retired': 'منتهية',
  'resources.remoteRelease': 'تحرير بيئة التشغيل البعيدة',
  'resources.remoteIdle': 'خامل (عن بُعد)',
  'resources.release': 'تحرير',
  'resources.workspace': 'تحرير العمليات الخاملة في مساحة العمل',
  'resources.all': 'تحرير كل العمليات الخاملة المطابقة',
  'resources.preview': (v) =>
    `تحرير العمليات (${v?.['count']})؟ تقدير RSS: ${v?.['total']}`,
  'resources.notice':
    'ستبقى الجلسات والملفات محفوظة. ستبدأ العمليات مجددًا عند الحاجة وسيتم تخطي العمليات المشغولة.',
  'resources.pending': 'جارٍ التحرير…',
  'resources.confirm': 'تأكيد التحرير',
  'resources.released': 'تم التحرير',
  'resources.skipped': 'لم يتم التحرير',
  'managed.prRefreshPending':
    'يجري تغيير روابط طلبات السحب. حدّثها بعد اكتمال العملية.',
  'managed.prRefreshUnsupported':
    'مساحة العمل هذه لا تدعم تحديث طلبات السحب عبر الإنترنت. لم تتغيّر الروابط.',
  'managed.prRefreshCredentials':
    'يتطلّب تحديث طلبات السحب بيانات اعتماد GitHub. لم تتغيّر الروابط.',
  'managed.prRefreshFailed': 'تعذّر تحديث طلبات السحب. تظهر النتائج السابقة.',
  'managed.prListExpired': 'انتهت صلاحية القائمة. حدّثها لتحميلها مجددًا.',
  'managed.prListTimeout': 'انتهت مهلة التحديث. تُعرض آخر نتيجة ناجحة.',
  'managed.workspaceRemovedList': 'مساحات العمل المُزالة',
  'managed.workspaceBackToDirectory': 'العودة إلى إدخال المسار',
  'managed.workspaceRemovedEmpty': 'لا توجد مساحات عمل محذوفة.',
  'managed.workspaceSelectionLostNotice': (v) =>
    `مساحة العمل المحددة (${v?.['name'] ?? ''}) لم تعد متاحة. يرجى اختيار مساحة عمل أخرى.`,
  'managed.workspaceSelectionFallbackNotice': (v) =>
    `مساحة العمل المحددة (${v?.['name'] ?? ''}) لم تعد متاحة. تم التبديل إلى مساحة العمل الافتراضية.`,
  'managed.workspaceStorageRemovedHint':
    'ما زالت مساحة عمل محذوفة تستخدم هذا المجلد الأب. استعدها أولاً لاستيراد مجلدات أخرى من المجلد الأب نفسه، أو ارجع لتحديد مسار آخر.',
  'managed.workspaceStorageRestoreUnavailable':
    'مساحة العمل التي منعت الاستيراد غير متاحة للاستعادة. حاول استيراد المجلد مرة أخرى.',
  'managed.workspaceRestore': 'استعادة مساحة العمل',
  'managed.workspaceRestoreChoose': 'اختر مساحة العمل المراد استعادتها.',
  'managed.workspaceRestoreConfirm':
    'استعادة مساحة العمل بمعرّفها واسمها الأصليين وسجل جلساتها؟',
  'managed.workspaceSharedStorage':
    'لا يمكن إزالة مساحة عمل تستخدم تخزينًا مشتركًا.',
  'managed.workspaceRemoveBlocked':
    'أغلق الجلسات المفتوحة وأنهِ العمل الجاري قبل إزالة مساحة العمل هذه.',
  'managed.workspaceDetails': 'تفاصيل مساحة العمل',
  'managed.workspaceCopyId': 'نسخ معرّف مساحة العمل',
  'managed.workspaceCopyFailed': 'تعذّر نسخ معرّف مساحة العمل',
  'managed.workspaceRemoveConfirm':
    'إزالة مساحة العمل هذه من القائمة؟ سيتم الاحتفاظ بالملفات وسجل الجلسات.',
  'managed.prPreview': 'معاينة سريعة لطلبات السحب',
  'managed.prPreviewFull': 'فتح القائمة الكاملة',
  'managed.prPreviewLoad': 'تحميل نتائج CI',
  'managed.prPreviewRetry': 'إعادة محاولة تحميل نتائج CI',
  'managed.prPreviewCoverage': 'نتائج CI المؤكدة',
  'managed.prPreviewLimit':
    'تظهر أحدث 30 طلب سحب فقط. افتح القائمة الكاملة لاستخدام جميع عوامل التصفية والإجراءات.',
  'managed.prPreviewNotice':
    'معاينة للقراءة فقط. افتح القائمة الكاملة لاستخدام جميع عوامل التصفية والإجراءات.',
  'managed.prPreviewExpired': 'انتهت صلاحية المعاينة. يرجى التحديث.',
  'managed.prPreviewError':
    'المعاينة غير متاحة. تتطلب المعاينة مساحة عمل محلية ومستودعًا عامًا على github.com ورمز وصول لمساحة العمل. افتح القائمة الكاملة للتحقق من بيانات الاعتماد.',
  'managed.prPreviewAll': 'الكل',
  'managed.prPreviewDraft': 'مسودات',
  'managed.prPreviewNone': 'لا توجد فحوصات',
  'managed.prPreviewUnavailable': 'نتائج CI غير متاحة مؤقتًا',
  'managed.prPreviewEmpty': 'لا توجد طلبات سحب مطابقة',
  'managed.prPreviewCachedBadge': 'ملخص مخزّن مؤقتًا',
  'managed.prPreviewCachedObserved': (v) =>
    `مدة نافذة التخزين المؤقت: ${v?.['seconds'] ?? 0} ث`,
  'managed.prPreviewObservedAt': 'وقت الرصد',
  'managed.prCommentsObservedAt': 'وقت رصد التعليقات',
  'managed.prThreadsIncomplete': 'غير معروف (نتائج غير مكتملة)',
  'managed.prPreviewCachedAt': 'وقت التخزين المؤقت',
  'managedLocalOps.title': 'تشغيل Managed المحلي',
  'managedLocalOps.subtitle':
    'مستوى تحكم Java وHosted Harness وتخزين H2 وتولي عقد الإيجار بعد إعادة التشغيل',
  'managedLocalOps.subtitleMysql':
    'مستوى تحكم Java وHosted Harness وتخزين MySQL وتولي عقد الإيجار بعد إعادة التشغيل',
  'managedLocalOps.openDialogButton': 'حالة الخدمة المحلية',
  'managedLocalOps.dialogDescription':
    'تحقق من حالة الخدمة المحلية وأدر موارد التشغيل.',
  'managedLocalOps.refresh': 'تحديث',
  'managedLocalOps.refreshing': 'جارٍ التحديث…',
  'managedLocalOps.loading': 'جارٍ تحميل تشخيصات Managed المحلية…',
  'managedLocalOps.loadFailed': 'تعذر تحميل تشخيصات Managed المحلية',
  'managedLocalOps.status.ok': 'سليم',
  'managedLocalOps.status.degraded': 'متدهور',
  'managedLocalOps.status.error': 'غير سليم',
  'managedLocalOps.java.title': 'مستوى تحكم Java',
  'managedLocalOps.java.readiness': 'الجاهزية',
  'managedLocalOps.java.status.up': 'جاهز (UP)',
  'managedLocalOps.java.status.down': 'غير جاهز (DOWN)',
  'managedLocalOps.java.status.degraded': 'متدهور',
  'managedLocalOps.java.status.unreachable': 'تعذر الوصول',
  'managedLocalOps.java.components': 'فحوصات Actuator',
  'managedLocalOps.java.latency': 'زمن الفحص',
  'managedLocalOps.java.latencyValue': (v) => `${v?.['ms'] ?? 0} مللي ثانية`,
  'managedLocalOps.java.process': 'العملية',
  'managedLocalOps.harness.title': 'مضيف Hosted Harness',
  'managedLocalOps.harness.status.ok': 'يقبل المهام',
  'managedLocalOps.harness.status.draining': 'قيد التفريغ',
  'managedLocalOps.harness.status.degraded': 'متدهور',
  'managedLocalOps.harness.status.unavailable': 'غير متاح',
  'managedLocalOps.harness.state': 'الحالة',
  'managedLocalOps.harness.pollStatus': 'حالة الاستطلاع',
  'managedLocalOps.harness.lastPoll': 'آخر استطلاع',
  'managedLocalOps.harness.stale': 'ملف الصحة قديم',
  'managedLocalOps.processAlive': (v) => `العملية ${v?.['pid'] ?? ''} (نشطة)`,
  'managedLocalOps.processExited': (v) =>
    `العملية ${v?.['pid'] ?? ''} (متوقفة)`,
  'managedLocalOps.processUnknown': (v) => `العملية ${v?.['pid'] ?? ''}`,
  'managedLocalOps.storage.title': 'تخزين Managed المحلي',
  'managedLocalOps.storage.dataDir': 'دليل البيانات',
  'managedLocalOps.storage.totalSize': 'إجمالي حجم البيانات',
  'managedLocalOps.storage.databaseBackend': 'قاعدة البيانات',
  'managedLocalOps.storage.databaseSize': 'قاعدة بيانات H2',
  'managedLocalOps.storage.logsSize': 'ملفات السجلات',
  'managedLocalOps.storage.diskFree': 'المساحة المتاحة على القرص',
  'managedLocalOps.storage.diskUsage': (v) =>
    `متاح ${v?.['free'] ?? ''} من ${v?.['total'] ?? ''} (المستخدم ${v?.['percent'] ?? 0}%)`,
  'managedLocalOps.storage.partial': 'جزئي (مسح محدود)',
  'managedLocalOps.workers.title': 'العمّال الدائمون وتولي عقد الإيجار',
  'managedLocalOps.workers.summary': 'العمّال الدائمون',
  'managedLocalOps.workers.summaryCounts': (v) =>
    `${v?.['alive'] ?? 0} نشط / ${v?.['total'] ?? 0} إجمالي (${v?.['ready'] ?? 0} جاهز، ${v?.['stale'] ?? 0} قديم، ${v?.['retired'] ?? 0} متقاعد)`,
  'managedLocalOps.workers.none': 'لا توجد سجلات لعمّال دائمين بعد.',
  'managedLocalOps.workers.truncated': 'اقتصر المسح على أحدث 256 سجل عامل',
  'managedLocalOps.workers.itemsTruncated': 'تعرض أول 50 ملخصاً للعمّال',
  'managedLocalOps.workers.aliveTag': 'نشط',
  'managedLocalOps.workers.staleTag': 'قديم',
  'managedLocalOps.workers.recordFormatV1': (v) =>
    `تنسيق السجل \u2066v${v?.['version'] ?? 1}\u2069`,
  'managedLocalOps.workers.recordFormatCgroupV2': 'تنسيق cgroup v2',
  'managedLocalOps.takeover.phase': 'عقد إيجار كاتب SQL',
  'managedLocalOps.takeover.steady': (v) =>
    `مستقر (نافذة الإيجار ${v?.['seconds'] ?? 60} ثانية)`,
  'managedLocalOps.takeover.settling': (v) =>
    `جارٍ استقرار التولي — متبقي ${v?.['remaining'] ?? 0} ثانية`,
  'managedLocalOps.takeover.banner': (v) =>
    `تولي عقد إيجار كاتب SQL بعد إعادة التشغيل قيد التنفيذ: متبقي ~${v?.['remaining'] ?? 0} ثانية (العمّال الدائمون الناجون القابلون للتبني: ${v?.['workers'] ?? 0}).`,
  'managedLocalOps.logs.title': 'ذيل السجلات المنقّح',
  'managedLocalOps.logs.source.server': 'سجل خادم Java',
  'managedLocalOps.logs.source.harness': 'سجل Hosted Harness',
  'managedLocalOps.logs.load': 'عرض السجلات',
  'managedLocalOps.logs.reload': 'تحديث السجلات',
  'managedLocalOps.logs.hide': 'إخفاء السجلات',
  'managedLocalOps.logs.copy': 'نسخ السجلات',
  'managedLocalOps.logs.copied': 'تم النسخ',
  'managedLocalOps.logs.loading': 'جارٍ تحميل ذيل السجلات المنقّح…',
  'managedLocalOps.logs.empty': 'ملف السجل فارغ حالياً.',
  'managedLocalOps.logs.unavailable': 'غير متاح',
  'managedLocalOps.logs.loadFailed': 'تعذر تحميل السجلات',
  'managedLocalOps.logs.meta': (v) =>
    `${v?.['lines'] ?? 0} سطر · ${v?.['size'] ?? ''}`,
  'managedLocalOps.logs.truncated': 'مقتطع إلى الذيل المحدود',
  'managedLocalOps.logs.redacted': (v) =>
    `تم تنقيح الأسرار في ${v?.['count'] ?? 0} سطر`,
  'managedLocalOps.none': 'لا يوجد',
  'managedLocalOps.issue.inspect': 'فحص تشغيل Managed',
  'managedLocalOps.runtime.title': 'التكوين والموارد',
  'managedLocalOps.runtime.totalRss': 'إجمالي ذاكرة Managed (RSS)',
  'managedLocalOps.runtime.approvalMode': 'وضع الموافقة',
  'managedLocalOps.runtime.models': 'النماذج',
  'managedLocalOps.runtime.modelsValue': (v) => `تم تكوين ${v?.['count'] ?? 0}`,
  'managedLocalOps.runtime.modelsWithDefault': (v) =>
    `${v?.['count'] ?? 0} · الافتراضي ${v?.['defaultModel'] ?? ''}`,
  'managedLocalOps.runtime.javaRuntime': 'بيئة Java',
  'managedLocalOps.runtime.javaSource.bundled': 'مضمنة',
  'managedLocalOps.runtime.javaSource.system': 'النظام',
  'managedLocalOps.runtime.serverBuild': 'حزمة Server JAR',
  'managedLocalOps.runtime.bridges': 'الجسور المحلية',
  'managedLocalOps.runtime.bridgeOn': 'مفعّل',
  'managedLocalOps.runtime.bridgeOff': 'معطّل',
  'managedLocalOps.harness.suspension': 'التعليق وإعادة الفتح',
  'managedLocalOps.harness.suspensionSummary': (v) =>
    `تعليق ${v?.['clean'] ?? 0} · إعادة فتح باردة ${v?.['coldOpens'] ?? 0}`,
  'managedLocalOps.harness.suspensionSummaryWithAvg': (v) =>
    `تعليق ${v?.['clean'] ?? 0} · إعادة فتح باردة ${v?.['coldOpens'] ?? 0} (متوسط ${v?.['avgMs'] ?? 0} مللي ثانية)`,
  'managedLocalOps.harness.suspensionAlerts': 'تنبيهات التعليق',
  'managedLocalOps.storage.workspacesSize': 'مساحات العمل',
  'managedLocalOps.storage.backupsSize': 'نسخ H2 الاحتياطية',
  'managedLocalOps.storage.runtimeSize': 'حالة التشغيل',
  'managedLocalOps.storage.lastBackup': 'آخر نسخة H2 احتياطية',
  'managedLocalOps.storage.backupSummary': (v) =>
    `محفوظة: ${v?.['count'] ?? 0}`,
  'managedLocalOps.workers.rss': 'ذاكرة العمّال',
  'managedLocalOps.workers.rssValue': (v) =>
    `${v?.['rss'] ?? ''} (تم قياس ${v?.['sampled'] ?? 0})`,
  'managedLocalOps.java.jvmHeap': 'كومة JVM',
  'managedLocalOps.java.jvmMeta': (v) =>
    `${v?.['threads'] ?? 0} خيط · GC ${v?.['gcCount'] ?? 0} (${v?.['gcTimeMs'] ?? 0} مللي ثانية)`,
  'managedLocalOps.java.dbPool': 'تجمع قاعدة البيانات',
  'managedLocalOps.java.dbPoolValue': (v) =>
    `نشط ${v?.['active'] ?? 0} · خامل ${v?.['idle'] ?? 0} / الحد الأقصى ${v?.['max'] ?? 0}`,
  'managedLocalOps.java.dbPoolAlerts': 'ضغط تجمع قاعدة البيانات',
  'managedLocalOps.workload.title': 'حمل عمل مستوى التحكم',
  'managedLocalOps.workload.sessions': 'الجلسات النشطة',
  'managedLocalOps.workload.sessionsValue': (v) =>
    `نشطة ${v?.['active'] ?? 0} · على Harness ${v?.['placed'] ?? 0}`,
  'managedLocalOps.workload.turns': 'الأدوار النشطة',
  'managedLocalOps.workload.turnsValue': (v) =>
    `نشطة ${v?.['active'] ?? 0} · متوقفة مؤقتاً ${v?.['parked'] ?? 0}`,
  'managedLocalOps.workload.pendingActions': 'إجراءات معلقة',
  'managedLocalOps.workload.claimQueue': 'قائمة انتظار المطالبة',
  'managedLocalOps.workload.claimQueueEmpty': '0 في الانتظار',
  'managedLocalOps.workload.claimQueueWaiting': (v) =>
    `${v?.['count'] ?? 0} في الانتظار (الأقدم ${v?.['seconds'] ?? 0} ثانية)`,
  'managedLocalOps.workload.recoveryBlocked': (v) =>
    `الاسترداد محجوب: ${v?.['turns'] ?? 0} دور، ${v?.['heads'] ?? 0} رأس جلسة`,
  'managedLocalOps.workload.claimBacklogAlert': (v) =>
    `تأخر قائمة مطالبة Harness: ${v?.['count'] ?? 0} في الانتظار (الأقدم ${v?.['seconds'] ?? 0} ثانية)`,
  'managedLocalOps.workload.unavailable':
    'تعذر استعلام حمل عمل مستوى التحكم (لا تزال مقاييس JVM وتجمع قاعدة البيانات متاحة)',
  'managedLocalOps.pauseRefresh': 'إيقاف التحديث مؤقتاً',
  'managedLocalOps.resumeRefresh': 'استئناف التحديث',
  'managedLocalOps.copyDiagnostics': 'نسخ التشخيصات',
  'managedLocalOps.copiedDiagnostics': 'تم النسخ',
  'managedLocalOps.issues.title': 'المشكلات',
  'managedLocalOps.issues.severity.error': 'خطأ',
  'managedLocalOps.issues.severity.warning': 'تحذير',
  'managedLocalOps.worker.title': 'Personal Worker على هذا الجهاز',
  'managedLocalOps.worker.gatewayOffline': 'البوابة غير متصلة',
  'managedLocalOps.worker.connecting': 'جارٍ الاتصال بالبوابة',
  'managedLocalOps.worker.reconnecting': 'جارٍ إعادة الاتصال بالبوابة',
  'managedLocalOps.worker.gatewayOnline': 'البوابة متصلة',
  'managedLocalOps.worker.gatewayUnverified': 'اتصال البوابة غير مؤكَّد',
  'managedLocalOps.worker.sharingNotice':
    'عند مشاركة الدلائل محلياً وعن بُعد، لا تُعزل الكتابة المتزامنة. استخدم worktrees منفصلة.',
  'managedLocalOps.worker.invalidPairing':
    'مدخلات الاقتران غير صالحة. استخدم عنوان جذر HTTPS للبوابة (HTTP محلي فقط). تحقق من وجود الدلائل واستبعد مجلد المنزل بالكامل والبيانات الخاصة.',
  'managedLocalOps.worker.pairFailed':
    'فشل الاقتران. حدّث الحالة وتحقق من الوصول إلى البوابة وصلاحيات الدلائل، ثم أعد المحاولة برمز جديد إذا لم تكن مقترناً بعد.',
  'managedLocalOps.worker.requestFailed':
    'فشل الطلب. تحقق من الخدمة المحلية وحدّث الحالة.',
  'managedLocalOps.worker.tokenRequired': 'أدخل رمز تسجيل لمرة واحدة.',
  'managedLocalOps.worker.rootsInvalid':
    'أدخل من 1 إلى 32 دليلاً، مساراً مطلقاً واحداً في كل سطر.',
  'managedLocalOps.worker.processRunning': 'العملية قيد التشغيل',
  'managedLocalOps.worker.processStopped': 'العملية متوقفة',
  'managedLocalOps.worker.autoStartOn': 'التشغيل التلقائي مفعّل',
  'managedLocalOps.worker.autoStartOff': 'التشغيل التلقائي متوقف',
  'managedLocalOps.worker.exitedHint':
    'توقفت العملية. اختر «تشغيل» للاستئناف يدوياً.',
  'managedLocalOps.worker.restartToApplyVersion': (v) =>
    `أعد تشغيل العامل لتطبيق \u2066${v?.['version'] ?? ''}\u2069.`,
  'managedLocalOps.worker.allowedRoots': 'الدلائل القابلة للقراءة والكتابة',
  'managedLocalOps.worker.shell': 'أوامر Shell',
  'managedLocalOps.worker.shellAllowed': 'مسموح',
  'managedLocalOps.worker.shellDenied': 'ممنوع',
  'managedLocalOps.worker.lifecycleNote':
    'التشغيل يفعّل التشغيل التلقائي، والإيقاف يعطّله. قطع الاتصال يحذف بيانات الاعتماد المحلية فقط ولا يلغي التسجيل البعيد. تتطلب إعادة الاقتران رمزاً جديداً.',
  'managedLocalOps.worker.start': 'تشغيل',
  'managedLocalOps.worker.stop': 'إيقاف',
  'managedLocalOps.worker.disconnect': 'قطع الاتصال محلياً',
  'managedLocalOps.worker.disconnectConfirm':
    'إيقاف العملية وحذف بيانات الاعتماد المحلية؟ سيبقى التسجيل البعيد.',
  'managedLocalOps.worker.pairAgain': 'إعادة الاقتران',
  'managedLocalOps.worker.pairAgainConfirm':
    'إيقاف العملية وحذف بيانات الاعتماد المحلية ثم إدخال رمز جديد؟ لا يمكن التراجع. سيبقى التسجيل البعيد.',
  'managedLocalOps.worker.pairSummary':
    'اقتران هذا الجهاز (لن يبدأ Worker تلقائياً)',
  'managedLocalOps.worker.pairNotice':
    'اقترن فقط ببوابة موثوقة. يمكن للمهام البعيدة قراءة الدلائل المصرّح بها وكتابتها. عند السماح بـ Shell تُنفّذ الأوامر باسم المستخدم المحلي وقد تصل إلى ملفات خارج تلك الدلائل.',
  'managedLocalOps.worker.gatewayUrl': 'عنوان البوابة',
  'managedLocalOps.worker.enrollmentToken': 'رمز تسجيل لمرة واحدة',
  'managedLocalOps.worker.allowedDirs':
    'الدلائل المصرّح بها (مسار مطلق واحد في كل سطر)',
  'managedLocalOps.worker.allowedDirsHint':
    'حتى 32 دليلاً لمشاريع موجودة. لا تسمح بمجلد المنزل بالكامل أو ‎.qwen‎ أو بيانات الخدمة المحلية.',
  'managedLocalOps.worker.allowShell': 'السماح بأوامر Shell',
  'managedLocalOps.worker.pair': 'اقتران',
};
