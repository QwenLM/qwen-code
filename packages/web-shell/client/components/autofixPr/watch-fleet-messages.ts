/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { arPlural, ruPlural } from '../../utils/plural.js';

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const WATCH_FLEET_MESSAGES_EN: Record<string, MessageEntry> = {
  'watchFleet.regionLabel': 'Watch & Fix fleet controls',
  'watchFleet.selection.actionsLabel': 'PR selection actions',
  'watchFleet.selection.selectPr': (v) =>
    `Select PR #${v?.['pr']}${v?.['repo'] ? ` (${v?.['repo']})` : ''}`,
  'watchFleet.selection.selectAll': (v) => `Select all (${v?.['count'] ?? 0})`,
  'watchFleet.selection.selectedCount': (v) =>
    `${v?.['selected'] ?? 0}/${v?.['total'] ?? 0} selected`,
  'watchFleet.selection.startSelected': (v) =>
    `Watch selected (${v?.['count'] ?? 0})`,
  'watchFleet.selection.clear': 'Clear selection',
  'watchFleet.selection.retryFailed': (v) =>
    `Retry failed (${v?.['count'] ?? 0})`,
  'watchFleet.filterLabel': 'Filter PRs by decision state',
  'watchFleet.filter.all': 'All open',
  'watchFleet.filter.readyToMerge': 'Ready to Merge',
  'watchFleet.filter.needsHuman': 'Needs Human',
  'watchFleet.filter.auditing': 'Auditing',
  'watchFleet.filter.active': 'Active',
  'watchFleet.filter.unwatched': 'Unwatched',
  'watchFleet.queue.status': (v) =>
    `Running ${v?.['running'] ?? 0}/${v?.['max'] ?? 0} · Queued ${v?.['queued'] ?? 0}`,
  'watchFleet.queue.auditing': (v) => `Auditing ${v?.['count'] ?? 0}`,
  'watchFleet.queue.paused': 'Paused',
  'watchFleet.action.watchAll': (v) =>
    `Watch all open PRs (${v?.['count'] ?? 0})`,
  'watchFleet.action.watchAllEmpty': 'All open PRs watched',
  'watchFleet.action.watchAllUnavailable': 'No startable open PRs',
  'watchFleet.action.watchAllRunning': (v) =>
    `Starting ${v?.['completed'] ?? 0}/${v?.['total'] ?? 0}…`,
  'watchFleet.action.pauseAll': 'Pause all',
  'watchFleet.action.pausing': 'Pausing…',
  'watchFleet.action.resumeAll': 'Resume all',
  'watchFleet.action.resuming': 'Resuming…',
  'watchFleet.mode.label': 'Watch automation mode',
  'watchFleet.mode.auto': 'Auto',
  'watchFleet.mode.autoHint':
    'Run fix rounds autonomously without waiting for confirmation',
  'watchFleet.mode.ask': 'Ask',
  'watchFleet.mode.askHint':
    'Ask for confirmation before applying changes each round',
  'watchFleet.mode.directStartUnavailableHint':
    'Background direct start is unavailable on this daemon; Auto/Ask and Audit on start apply only when direct start is supported',
  'watchFleet.option.strict': 'Strict',
  'watchFleet.option.strictHint':
    'Require a clean audit and real environment verification for the current HEAD',
  'watchFleet.option.strictUnavailable':
    'Strict requires a linked session and a daemon supporting direct Strict starts.',
  'watchFleet.audit.phase.realVerification': 'Verifying in a real environment',
  'watchFleet.strict.blocked':
    'Strict: waiting for current HEAD audit, real evidence and PR checks',
  'watchFleet.real.passed': 'Verification passed',
  'watchFleet.real.failed': 'Verification failed',
  'watchFleet.real.blocked': 'Verification blocked',
  'watchFleet.real.not_applicable': 'Verification not applicable',
  'watchFleet.real.inconclusive': 'Verification inconclusive',
  'watchFleet.option.auditOnStart': 'Audit on start',
  'watchFleet.option.auditOnStartHint':
    'Run an initial self-audit when starting a watch',
  'watchFleet.badge.readyToMerge': 'Ready to Merge',
  'watchFleet.badge.needsHuman': 'Needs Human',
  'watchFleet.badge.needsHumanCount': (v) =>
    `Needs Human (${v?.['count'] ?? 0})`,
  'watchFleet.badge.queued': 'Queued',
  'watchFleet.badge.queuedPosition': (v) => `Queued #${v?.['position'] ?? 1}`,
  'watchFleet.badge.auto': 'Auto',
  'watchFleet.badge.ask': 'Ask',
  'watchFleet.badge.fixing': 'Fixing',
  'watchFleet.badge.auditing': 'Auditing',
  'watchFleet.badge.watching': 'Watching',
  'watchFleet.badge.unwatched': 'Unwatched',
  'watchFleet.badge.starting': 'Starting…',
  'watchFleet.badge.conflict': 'Merge conflict',
  'watchFleet.badge.verificationFailed': 'Verification failed',
  'watchFleet.badge.blocked': 'Blocked',
  'watchFleet.badge.failed': 'Failed',
  'watchFleet.stackAdvice.regionLabel': 'Stack watch conflict advice',
  'watchFleet.stackAdvice.upstreamConflicts': (v) =>
    `Upstream conflict: ${v?.['prs'] ?? ''}`,
  'watchFleet.stackAdvice.upstreamMixed': (v) =>
    `Upstream conflict: ${v?.['prs'] ?? ''}; other upstream unconfirmed`,
  'watchFleet.stackAdvice.upstreamClear': 'Upstream conflict: none known',
  'watchFleet.stackAdvice.upstreamUnknown': 'Upstream conflict: unconfirmed',
  'watchFleet.stackAdvice.currentConflict': 'This PR conflict: conflicts',
  'watchFleet.stackAdvice.currentClear': 'This PR conflict: none known',
  'watchFleet.stackAdvice.currentUnknown': 'This PR conflict: unconfirmed',
  'watchFleet.stackAdvice.checkUpstream':
    'Check the upstream PR first; keep independent checks on this PR.',
  'watchFleet.stackAdvice.inspectIndependently':
    'Inspect this PR independently; do not infer inheritance from blocked status, shared files, or dirty state.',
  'watchFleet.stackAdvice.readOnly':
    'Read-only advice; nothing is paused or merged.',
  'watchFleet.action.merge': 'Merge',
  'watchFleet.batchMerge.action': (v) => `Batch merge (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.titleSingle': (v) => `Merge PR #${v?.['pr'] ?? ''}`,
  'watchFleet.batchMerge.titleBatch': (v) =>
    `Batch merge PRs (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.description':
    'Each PR is verified for latest HEAD SHA and mergeability before merging sequentially.',
  'watchFleet.batchMerge.methodLabel': 'Merge method',
  'watchFleet.batchMerge.method.squash': 'Squash',
  'watchFleet.batchMerge.method.merge': 'Merge commit',
  'watchFleet.batchMerge.method.rebase': 'Rebase',
  'watchFleet.batchMerge.autoMergeFallback':
    'Enable Auto-Merge if blocked by branch protection',
  'watchFleet.batchMerge.collisionSafeFirst': 'Merge collision-free PRs first',
  'watchFleet.batchMerge.collisionBadge': (v) =>
    `Collision · ${v?.['prs'] ?? 2} PRs${v?.['files'] ? ` · shared: ${v?.['files']}` : ''}`,
  'watchFleet.batchMerge.affectedByMerged': (v) =>
    `Likely conflicted after sibling PR #${v?.['pr'] ?? ''} merged in this batch`,
  'watchFleet.batchMerge.cascadeTitle': (v) =>
    `Collision group follow-up (${v?.['count'] ?? 0} affected PRs)`,
  'watchFleet.batchMerge.cascadeRefresh': 'Refresh list to check conflicts',
  'watchFleet.batchMerge.cascadeWatch': (v) =>
    `Watch affected PRs (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.confirmSingle': 'Confirm merge',
  'watchFleet.batchMerge.confirmBatch': (v) =>
    `Confirm merge (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.stopRemaining': 'Stop remaining',
  'watchFleet.batchMerge.retryFailed': (v) =>
    `Retry failed (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.status.pending': 'Pending',
  'watchFleet.batchMerge.status.running': 'Merging…',
  'watchFleet.batchMerge.status.merged': 'Merged',
  'watchFleet.batchMerge.status.auto_merged': 'Auto-merge enabled',
  'watchFleet.batchMerge.status.failed': 'Failed',
  'watchFleet.batchMerge.summary': (v) =>
    `Merged ${v?.['merged'] ?? 0} · Auto-merge ${v?.['autoMerged'] ?? 0} · Failed ${v?.['failed'] ?? 0} / ${v?.['total'] ?? 0}`,
  'watchFleet.batchMerge.unavailable':
    'Daemon client is unavailable for merging.',
  'watchFleet.audit.phase.queued': 'Auditing (Queued)',
  'watchFleet.audit.phase.openEndedProgress': (v) =>
    `Auditing (Open-ended ${v?.['completed'] ?? 0}/${v?.['required'] ?? 0})`,
  'watchFleet.audit.phase.openEnded': 'Auditing (Open-ended)',
  'watchFleet.audit.phase.adversarial': 'Adversarial Audit',
  'watchFleet.audit.phase.clean': 'Audited ✓',
  'watchFleet.audit.phase.findingsDispatched': 'Audit Findings',
  'watchFleet.audit.phase.needsHuman': 'Audit Needs Human',
  'watchFleet.audit.phase.error': 'Audit Error',
  'watchFleet.audit.openSession': 'Audit session',
  'watchFleet.audit.reaudit': 'Re-audit',
  'watchFleet.audit.reauditing': 'Starting audit…',
  'watchFleet.audit.rounds': (v) =>
    `Round ${v?.['current'] ?? 0}/${v?.['max'] ?? 0}`,
  'watchFleet.audit.verdict': (v) => `Last verdict: ${v?.['verdict'] ?? ''}`,
  'watchFleet.audit.verdict.clean': 'Clean',
  'watchFleet.audit.verdict.findings': 'Findings',
  'watchFleet.audit.verdict.inconclusive': 'Inconclusive',
  'watchFleet.audit.adversarialPassed': 'Adversarial audit passed',
  'watchFleet.audit.collisionGroup': (v) =>
    `Shared files: ${v?.['files'] ?? 0} (${v?.['prs'] ?? 0} PRs)`,
  'watchFleet.audit.notice.started': 'Post-fix audit started.',
  'watchFleet.audit.notice.queued': 'Post-fix audit queued.',
  'watchFleet.audit.notice.alreadyRunning':
    'Audit is already running for this PR.',
  'watchFleet.audit.notice.alreadyClean':
    'This head commit is already audited clean.',
  'watchFleet.notice.batchStarted': (v) => {
    const count = Number(v?.['started'] ?? 0);
    return count === 1
      ? 'Started watching 1 open PR.'
      : `Started watching ${count} open PRs.`;
  },
  'watchFleet.notice.batchStartedWithQueue': (v) => {
    const started = Number(v?.['started'] ?? 0);
    const queued = Number(v?.['queued'] ?? 0);
    return `Started watching ${started} open ${started === 1 ? 'PR' : 'PRs'} (${queued} queued).`;
  },
  'watchFleet.notice.batchDegraded': (v) =>
    `Background direct start is unavailable on this daemon; dispatched ${v?.['started'] ?? 0}/${v?.['total'] ?? 0} PRs sequentially via session fallback.`,
  'watchFleet.notice.batchPartialFailure': (v) =>
    `Started ${v?.['started'] ?? 0}/${v?.['total'] ?? 0} PRs; ${v?.['failed'] ?? 0} failed.`,
  'watchFleet.notice.batchFailureLine': (v) =>
    `#${v?.['pr'] ?? ''}: ${v?.['error'] ?? ''}`,
  'watchFleet.notice.singleDegraded': (v) =>
    `Direct background start is unavailable on this daemon; started PR #${v?.['pr'] ?? ''} via session fallback.`,
  'watchFleet.notice.paused': 'All PR watches are paused.',
  'watchFleet.notice.resumed': 'PR watches have resumed.',
  'watchFleet.notice.controlUnsupported':
    'Fleet pause/resume is not supported by this daemon.',
  'watchFleet.notice.fleetActionFailed': (v) =>
    `Fleet action failed: ${v?.['error'] ?? ''}`,
  'watchFleet.notice.dismiss': 'Dismiss notice',
  'watchFleet.empty.filtered': 'No open PRs match this decision view.',
  'watchFleet.action.startDirectHint': (v) =>
    `Start watching PR #${v?.['number'] ?? ''} in the background without leaving this view`,
};
export const WATCH_FLEET_MESSAGES_JA: Record<string, MessageEntry> = {
  'watchFleet.regionLabel': 'Watch & Fix フリートコントロール',
  'watchFleet.selection.actionsLabel': 'PR 選択アクション',
  'watchFleet.selection.selectPr': (v) =>
    `PR #${v?.['pr']} を選択${v?.['repo'] ? ` (${v?.['repo']})` : ''}`,
  'watchFleet.selection.selectAll': (v) => `すべて選択 (${v?.['count'] ?? 0})`,
  'watchFleet.selection.selectedCount': (v) =>
    `${v?.['selected'] ?? 0}/${v?.['total'] ?? 0} 選択中`,
  'watchFleet.selection.startSelected': (v) =>
    `選択中の監視 (${v?.['count'] ?? 0})`,
  'watchFleet.selection.clear': '選択をクリア',
  'watchFleet.selection.retryFailed': (v) =>
    `再試行に失敗しました (${v?.['count'] ?? 0})`,
  'watchFleet.filterLabel': '決定状態で PR をフィルター',
  'watchFleet.filter.all': 'すべてオープン',
  'watchFleet.filter.readyToMerge': 'マージ可能',
  'watchFleet.filter.needsHuman': '人間の対応が必要',
  'watchFleet.filter.auditing': '監査中',
  'watchFleet.filter.active': 'アクティブ',
  'watchFleet.filter.unwatched': '未監視',
  'watchFleet.queue.status': (v) =>
    `実行中 ${v?.['running'] ?? 0}/${v?.['max'] ?? 0} · キュー待ち ${v?.['queued'] ?? 0}`,
  'watchFleet.queue.auditing': (v) => `監査中 ${v?.['count'] ?? 0}`,
  'watchFleet.queue.paused': '一時停止中',
  'watchFleet.action.watchAll': (v) =>
    `オープン中の PR をすべて監視 (${v?.['count'] ?? 0})`,
  'watchFleet.action.watchAllEmpty': 'オープン中のすべての PR を監視中',
  'watchFleet.action.watchAllUnavailable': '開始可能なオープン PR はありません',
  'watchFleet.action.watchAllRunning': (v) =>
    `開始中: ${v?.['completed'] ?? 0}/${v?.['total'] ?? 0}…`,
  'watchFleet.action.pauseAll': 'すべて一時停止',
  'watchFleet.action.pausing': '一時停止しています…',
  'watchFleet.action.resumeAll': 'すべて再開',
  'watchFleet.action.resuming': '再開中…',
  'watchFleet.mode.label': '監視の自動化モード',
  'watchFleet.mode.auto': '自動',
  'watchFleet.mode.autoHint': '確認を待たずに修正ラウンドを自律的に実行する',
  'watchFleet.mode.ask': '質問',
  'watchFleet.mode.askHint': '各ラウンドで変更を適用する前に確認を求める',
  'watchFleet.mode.directStartUnavailableHint':
    'このデーモンではバックグラウンドの直接起動は利用できません。Auto/Ask と起動時の監査は、直接起動がサポートされている場合にのみ適用されます',
  'watchFleet.option.strict': '厳格',
  'watchFleet.option.strictHint':
    '現在の HEAD に対してクリーンな監査と実環境での検証を必須にする',
  'watchFleet.option.strictUnavailable':
    'Strict には、リンクされたセッションと、Strict の直接起動をサポートするデーモンが必要です。',
  'watchFleet.audit.phase.realVerification': '実環境で検証中',
  'watchFleet.strict.blocked':
    'Strict: 現在の HEAD の監査、実際の証跡、PR チェックを待っています',
  'watchFleet.real.passed': '検証に合格しました',
  'watchFleet.real.failed': '検証に失敗しました',
  'watchFleet.real.blocked': '検証がブロックされました',
  'watchFleet.real.not_applicable': '検証は対象外',
  'watchFleet.real.inconclusive': '検証結果が不明',
  'watchFleet.option.auditOnStart': '開始時に監査',
  'watchFleet.option.auditOnStartHint':
    'ウォッチ開始時に初回のセルフ監査を実行する',
  'watchFleet.badge.readyToMerge': 'マージ可能',
  'watchFleet.badge.needsHuman': '人間の対応が必要',
  'watchFleet.badge.needsHumanCount': (v) =>
    `人間の対応が必要 (${v?.['count'] ?? 0})`,
  'watchFleet.badge.queued': '待機中',
  'watchFleet.badge.queuedPosition': (v) => `キュー #${v?.['position'] ?? 1}`,
  'watchFleet.badge.auto': '自動',
  'watchFleet.badge.ask': '質問',
  'watchFleet.badge.fixing': '修正中',
  'watchFleet.badge.auditing': '監査中',
  'watchFleet.badge.watching': '監視中',
  'watchFleet.badge.unwatched': '未監視',
  'watchFleet.badge.starting': '開始しています…',
  'watchFleet.badge.conflict': 'マージ競合',
  'watchFleet.badge.verificationFailed': '検証に失敗しました',
  'watchFleet.badge.blocked': 'ブロック済み',
  'watchFleet.badge.failed': '失敗',
  'watchFleet.stackAdvice.regionLabel': 'スタック監視の競合アドバイス',
  'watchFleet.stackAdvice.upstreamConflicts': (v) =>
    `上流の競合: ${v?.['prs'] ?? ''}`,
  'watchFleet.stackAdvice.upstreamMixed': (v) =>
    `上流の競合: ${v?.['prs'] ?? ''}（他の上流は未確認）`,
  'watchFleet.stackAdvice.upstreamClear': '上流の競合: 既知の競合なし',
  'watchFleet.stackAdvice.upstreamUnknown': '上流の競合: 未確認',
  'watchFleet.stackAdvice.currentConflict': 'この PR の競合: 競合あり',
  'watchFleet.stackAdvice.currentClear': 'この PR の競合: 既知の競合なし',
  'watchFleet.stackAdvice.currentUnknown': 'この PR の競合: 未確認',
  'watchFleet.stackAdvice.checkUpstream':
    '先に上流 PR を確認し、この PR の独立した確認も継続してください。',
  'watchFleet.stackAdvice.inspectIndependently':
    'この PR を独立して確認してください。ブロック状態、共有ファイル、dirty 状態から継承を推測しないでください。',
  'watchFleet.stackAdvice.readOnly':
    '読み取り専用の助言です。一時停止やマージは行いません。',
  'watchFleet.action.merge': 'マージ',
  'watchFleet.batchMerge.action': (v) => `一括マージ (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.titleSingle': (v) => `PR #${v?.['pr'] ?? ''} をマージ`,
  'watchFleet.batchMerge.titleBatch': (v) =>
    `PR を一括マージ (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.description':
    '各 PR は、最新の HEAD SHA とマージ可否を確認したうえで順にマージします。',
  'watchFleet.batchMerge.methodLabel': 'マージ方法',
  'watchFleet.batchMerge.method.squash': 'スカッシュ',
  'watchFleet.batchMerge.method.merge': 'マージコミット',
  'watchFleet.batchMerge.method.rebase': 'リベース',
  'watchFleet.batchMerge.autoMergeFallback':
    'ブランチ保護でブロックされた場合は自動マージを有効にする',
  'watchFleet.batchMerge.collisionSafeFirst': '衝突のない PR を優先してマージ',
  'watchFleet.batchMerge.collisionBadge': (v) =>
    `衝突 · ${v?.['prs'] ?? 2} 件の PR${v?.['files'] ? ` · 共有: ${v?.['files']}` : ''}`,
  'watchFleet.batchMerge.affectedByMerged': (v) =>
    `同じ衝突グループの PR #${v?.['pr'] ?? ''} がこのバッチでマージされたため、競合した可能性があります`,
  'watchFleet.batchMerge.cascadeTitle': (v) =>
    `衝突グループのフォローアップ (${v?.['count'] ?? 0} 件の影響 PR)`,
  'watchFleet.batchMerge.cascadeRefresh': '競合を確認するためにリストを更新',
  'watchFleet.batchMerge.cascadeWatch': (v) =>
    `影響を受けた PR を監視 (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.confirmSingle': 'マージを確認',
  'watchFleet.batchMerge.confirmBatch': (v) =>
    `マージを確認 (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.stopRemaining': '残りを停止',
  'watchFleet.batchMerge.retryFailed': (v) =>
    `失敗した項目を再試行 (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.status.pending': '待機中',
  'watchFleet.batchMerge.status.running': 'マージ中…',
  'watchFleet.batchMerge.status.merged': 'マージ済み',
  'watchFleet.batchMerge.status.auto_merged': '自動マージを有効にしました',
  'watchFleet.batchMerge.status.failed': '失敗',
  'watchFleet.batchMerge.summary': (v) =>
    `マージ済み ${v?.['merged'] ?? 0} · 自動マージ ${v?.['autoMerged'] ?? 0} · 失敗 ${v?.['failed'] ?? 0} / ${v?.['total'] ?? 0}`,
  'watchFleet.batchMerge.unavailable':
    'マージ用のデーモンクライアントを利用できません。',
  'watchFleet.audit.phase.queued': '監査中 (待機中)',
  'watchFleet.audit.phase.openEndedProgress': (v) =>
    `監査中 (オープンエンド ${v?.['completed'] ?? 0}/${v?.['required'] ?? 0})`,
  'watchFleet.audit.phase.openEnded': '監査中 (オープンエンド)',
  'watchFleet.audit.phase.adversarial': '敵対的監査',
  'watchFleet.audit.phase.clean': '監査済み ✓',
  'watchFleet.audit.phase.findingsDispatched': '監査の指摘事項',
  'watchFleet.audit.phase.needsHuman': '監査: 人の確認が必要',
  'watchFleet.audit.phase.error': '監査エラー',
  'watchFleet.audit.openSession': '監査セッション',
  'watchFleet.audit.reaudit': '再監査',
  'watchFleet.audit.reauditing': '監査を開始しています…',
  'watchFleet.audit.rounds': (v) =>
    `ラウンド ${v?.['current'] ?? 0}/${v?.['max'] ?? 0}`,
  'watchFleet.audit.verdict': (v) => `前回の判定: ${v?.['verdict'] ?? ''}`,
  'watchFleet.audit.verdict.clean': 'クリーン',
  'watchFleet.audit.verdict.findings': '検出結果',
  'watchFleet.audit.verdict.inconclusive': '判定不能',
  'watchFleet.audit.adversarialPassed': '敵対的監査に合格しました',
  'watchFleet.audit.collisionGroup': (v) =>
    `共有ファイル: ${v?.['files'] ?? 0} (${v?.['prs'] ?? 0} 件の PR)`,
  'watchFleet.audit.notice.started': '修正後監査を開始しました。',
  'watchFleet.audit.notice.queued': '修正後監査をキューに追加しました。',
  'watchFleet.audit.notice.alreadyRunning':
    'この PR の監査はすでに実行中です。',
  'watchFleet.audit.notice.alreadyClean':
    'この HEAD コミットはすでに監査済みで問題ありません。',
  'watchFleet.notice.batchStarted': (v) => {
    const count = Number(v?.['started'] ?? 0);
    return count === 1
      ? 'オープン中の PR 1 件の監視を開始しました。'
      : `監視を開始しました: ${count} 件のオープン PR。`;
  },
  'watchFleet.notice.batchStartedWithQueue': (v) => {
    const started = Number(v?.['started'] ?? 0);
    const queued = Number(v?.['queued'] ?? 0);
    return `監視を開始しました: ${started} 件オープン ${started === 1 ? 'PR' : 'PR'} (${queued} 件待機中)`;
  },
  'watchFleet.notice.batchDegraded': (v) =>
    `このデーモンではバックグラウンドの直接起動は利用できません。ディスパッチしました ${v?.['started'] ?? 0}/${v?.['total'] ?? 0} 件の PR をセッションのフォールバック経由で順次処理します。`,
  'watchFleet.notice.batchPartialFailure': (v) =>
    `開始: ${v?.['started'] ?? 0}/${v?.['total'] ?? 0} 件の PR; ${v?.['failed'] ?? 0} 失敗。`,
  'watchFleet.notice.batchFailureLine': (v) =>
    `#${v?.['pr'] ?? ''}：${v?.['error'] ?? ''}`,
  'watchFleet.notice.singleDegraded': (v) =>
    `このデーモンでは直接バックグラウンド開始は利用できません。開始した PR #${v?.['pr'] ?? ''} セッションのフォールバック経由。`,
  'watchFleet.notice.paused': 'すべての PR 監視が一時停止されています。',
  'watchFleet.notice.resumed': 'PR 監視を再開しました。',
  'watchFleet.notice.controlUnsupported':
    'このデーモンはフリートの一時停止/再開をサポートしていません。',
  'watchFleet.notice.fleetActionFailed': (v) =>
    `フリート操作に失敗しました: ${v?.['error'] ?? ''}`,
  'watchFleet.notice.dismiss': 'お知らせを閉じる',
  'watchFleet.empty.filtered':
    'この判断ビューに一致するオープン中の PR はありません。',
  'watchFleet.action.startDirectHint': (v) =>
    `監視を開始: PR #${v?.['number'] ?? ''} この画面を離れずにバックグラウンドで`,
};

export const WATCH_FLEET_MESSAGES_ZH: Record<string, MessageEntry> = {
  'watchFleet.regionLabel': 'PR 监视与修复机群控制',
  'watchFleet.selection.actionsLabel': 'PR 批量选择操作',
  'watchFleet.selection.selectPr': (v) =>
    `选择 PR #${v?.['pr']}${v?.['repo'] ? `（${v?.['repo']}）` : ''}`,
  'watchFleet.selection.selectAll': (v) => `全选（${v?.['count'] ?? 0}）`,
  'watchFleet.selection.selectedCount': (v) =>
    `已选 ${v?.['selected'] ?? 0}/${v?.['total'] ?? 0}`,
  'watchFleet.selection.startSelected': (v) =>
    `监视所选项（${v?.['count'] ?? 0}）`,
  'watchFleet.selection.clear': '清空选择',
  'watchFleet.selection.retryFailed': (v) =>
    `重试失败项（${v?.['count'] ?? 0}）`,
  'watchFleet.filterLabel': '按决策状态筛选 PR',
  'watchFleet.filter.all': '全部开放',
  'watchFleet.filter.readyToMerge': '可合并',
  'watchFleet.filter.needsHuman': '需人工介入',
  'watchFleet.filter.auditing': '审计中',
  'watchFleet.filter.active': '进行中',
  'watchFleet.filter.unwatched': '未监视',
  'watchFleet.queue.status': (v) =>
    `运行中 ${v?.['running'] ?? 0}/${v?.['max'] ?? 0} · 排队 ${v?.['queued'] ?? 0}`,
  'watchFleet.queue.auditing': (v) => `审计中 ${v?.['count'] ?? 0}`,
  'watchFleet.queue.paused': '已暂停',
  'watchFleet.action.watchAll': (v) =>
    `一键监视全部开放 PR (${v?.['count'] ?? 0})`,
  'watchFleet.action.watchAllEmpty': '全部开放 PR 已在监视中',
  'watchFleet.action.watchAllUnavailable': '暂无可启动的开放 PR',
  'watchFleet.action.watchAllRunning': (v) =>
    `正在启动 ${v?.['completed'] ?? 0}/${v?.['total'] ?? 0}…`,
  'watchFleet.action.pauseAll': '全部暂停',
  'watchFleet.action.pausing': '暂停中…',
  'watchFleet.action.resumeAll': '全部恢复',
  'watchFleet.action.resuming': '恢复中…',
  'watchFleet.mode.label': '监视自动化模式',
  'watchFleet.mode.auto': '自动',
  'watchFleet.mode.autoHint': '无人值守自动推进每轮修复，无需逐轮确认',
  'watchFleet.mode.ask': '询问',
  'watchFleet.mode.askHint': '每轮应用改动前先询问确认',
  'watchFleet.mode.directStartUnavailableHint':
    '当前守护进程不支持后台直启；自动/询问与启动时自审仅在后端支持直启时生效',
  'watchFleet.option.strict': '严格模式',
  'watchFleet.option.strictHint': '要求当前 HEAD 审计和真实环境验证均通过',
  'watchFleet.option.strictUnavailable':
    '严格模式需要已关联的会话和支持直接严格启动的服务端。',
  'watchFleet.audit.phase.realVerification': '真实环境验证中',
  'watchFleet.strict.blocked':
    '严格模式未就绪：需当前 HEAD 审计通过、真实验证证据及 PR 检查通过',
  'watchFleet.real.passed': '验证通过',
  'watchFleet.real.failed': '验证失败',
  'watchFleet.real.blocked': '验证受阻',
  'watchFleet.real.not_applicable': '验证不适用',
  'watchFleet.real.inconclusive': '验证无结论',
  'watchFleet.option.auditOnStart': '启动时自审',
  'watchFleet.option.auditOnStartHint': '启动监视时先执行一轮初始化自审',
  'watchFleet.badge.readyToMerge': '可合并',
  'watchFleet.badge.needsHuman': '需人工介入',
  'watchFleet.badge.needsHumanCount': (v) => `需人工 (${v?.['count'] ?? 0})`,
  'watchFleet.badge.queued': '排队中',
  'watchFleet.badge.queuedPosition': (v) => `排队 #${v?.['position'] ?? 1}`,
  'watchFleet.badge.auto': '自动',
  'watchFleet.badge.ask': '询问',
  'watchFleet.badge.fixing': '修复中',
  'watchFleet.badge.auditing': '审计中',
  'watchFleet.badge.watching': '监视中',
  'watchFleet.badge.unwatched': '未监视',
  'watchFleet.badge.starting': '启动中…',
  'watchFleet.badge.conflict': '合并冲突',
  'watchFleet.badge.verificationFailed': '验证失败',
  'watchFleet.badge.blocked': '已阻塞',
  'watchFleet.badge.failed': '失败',
  'watchFleet.stackAdvice.regionLabel': '堆叠看守冲突建议',
  'watchFleet.stackAdvice.upstreamConflicts': (v) =>
    `上游冲突：${v?.['prs'] ?? ''}`,
  'watchFleet.stackAdvice.upstreamMixed': (v) =>
    `上游冲突：${v?.['prs'] ?? ''}；其他上游未确认`,
  'watchFleet.stackAdvice.upstreamClear': '上游冲突：无已知冲突',
  'watchFleet.stackAdvice.upstreamUnknown': '上游冲突：未确认',
  'watchFleet.stackAdvice.currentConflict': '本 PR 冲突：存在冲突',
  'watchFleet.stackAdvice.currentClear': '本 PR 冲突：无已知冲突',
  'watchFleet.stackAdvice.currentUnknown': '本 PR 冲突：未确认',
  'watchFleet.stackAdvice.checkUpstream':
    '请先核查上游 PR，并保留对本 PR 的独立检查。',
  'watchFleet.stackAdvice.inspectIndependently':
    '请独立检查本 PR；勿从阻塞状态、共享文件或 dirty 状态推断冲突继承。',
  'watchFleet.stackAdvice.readOnly': '仅只读建议，不会暂停或合并。',
  'watchFleet.action.merge': '合并',
  'watchFleet.batchMerge.action': (v) => `批量合并 (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.titleSingle': (v) => `合并 PR #${v?.['pr'] ?? ''}`,
  'watchFleet.batchMerge.titleBatch': (v) =>
    `批量合并 PR (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.description':
    '将按顺序逐条核验最新 HEAD SHA 与可合并状态后再执行合并。',
  'watchFleet.batchMerge.methodLabel': '合并方式',
  'watchFleet.batchMerge.method.squash': '压缩合并',
  'watchFleet.batchMerge.method.merge': '合并提交',
  'watchFleet.batchMerge.method.rebase': '变基合并',
  'watchFleet.batchMerge.autoMergeFallback':
    '分支保护阻断时尝试开启自动合并 (Auto-Merge)',
  'watchFleet.batchMerge.collisionSafeFirst': '优先合并无碰撞 PR',
  'watchFleet.batchMerge.collisionBadge': (v) =>
    `碰撞组 · ${v?.['prs'] ?? 2} 个 PR${v?.['files'] ? ` · 共享：${v?.['files']}` : ''}`,
  'watchFleet.batchMerge.affectedByMerged': (v) =>
    `可能因同碰撞组 PR #${v?.['pr'] ?? ''} 刚合入导致冲突`,
  'watchFleet.batchMerge.cascadeTitle': (v) =>
    `同碰撞组受影响 PR（${v?.['count'] ?? 0} 个）`,
  'watchFleet.batchMerge.cascadeRefresh': '刷新列表核查冲突',
  'watchFleet.batchMerge.cascadeWatch': (v) =>
    `对受影响 PR 启动监视 (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.confirmSingle': '确认合并',
  'watchFleet.batchMerge.confirmBatch': (v) =>
    `确认合并 (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.stopRemaining': '停止剩余项',
  'watchFleet.batchMerge.retryFailed': (v) =>
    `重试失败项 (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.status.pending': '待执行',
  'watchFleet.batchMerge.status.running': '合并中…',
  'watchFleet.batchMerge.status.merged': '已合并',
  'watchFleet.batchMerge.status.auto_merged': '已开启自动合并',
  'watchFleet.batchMerge.status.failed': '失败',
  'watchFleet.batchMerge.summary': (v) =>
    `已合并 ${v?.['merged'] ?? 0} · 自动合并 ${v?.['autoMerged'] ?? 0} · 失败 ${v?.['failed'] ?? 0} / ${v?.['total'] ?? 0}`,
  'watchFleet.batchMerge.unavailable':
    '当前守护进程客户端不可用，无法执行合并。',
  'watchFleet.audit.phase.queued': '审计排队中',
  'watchFleet.audit.phase.openEndedProgress': (v) =>
    `审计中（无方向 ${v?.['completed'] ?? 0}/${v?.['required'] ?? 0}）`,
  'watchFleet.audit.phase.openEnded': '审计中（无方向）',
  'watchFleet.audit.phase.adversarial': '对抗审计中',
  'watchFleet.audit.phase.clean': '已审计 ✓',
  'watchFleet.audit.phase.findingsDispatched': '审计发现问题',
  'watchFleet.audit.phase.needsHuman': '审计需人工介入',
  'watchFleet.audit.phase.error': '审计异常',
  'watchFleet.audit.openSession': '查看审计会话',
  'watchFleet.audit.reaudit': '重新审计',
  'watchFleet.audit.reauditing': '正在发起审计…',
  'watchFleet.audit.rounds': (v) =>
    `第 ${v?.['current'] ?? 0}/${v?.['max'] ?? 0} 轮`,
  'watchFleet.audit.verdict': (v) => `最近判定：${v?.['verdict'] ?? ''}`,
  'watchFleet.audit.verdict.clean': '无问题',
  'watchFleet.audit.verdict.findings': '发现',
  'watchFleet.audit.verdict.inconclusive': '未定论',
  'watchFleet.audit.adversarialPassed': '对抗审计已通过',
  'watchFleet.audit.collisionGroup': (v) =>
    `重叠文件：${v?.['files'] ?? 0}（${v?.['prs'] ?? 0} 个 PR）`,
  'watchFleet.audit.notice.started': '已发起修复后审计。',
  'watchFleet.audit.notice.queued': '修复后审计已进入队列。',
  'watchFleet.audit.notice.alreadyRunning': '该 PR 已有进行中的审计。',
  'watchFleet.audit.notice.alreadyClean': '当前提交已通过审计。',
  'watchFleet.notice.batchStarted': (v) =>
    `已启动监视 ${v?.['started'] ?? 0} 个开放 PR。`,
  'watchFleet.notice.batchStartedWithQueue': (v) =>
    `已启动监视 ${v?.['started'] ?? 0} 个开放 PR（${v?.['queued'] ?? 0} 个已进入队列）。`,
  'watchFleet.notice.batchDegraded': (v) =>
    `当前守护进程暂不支持后台直启，已降级为会话顺序投递 ${v?.['started'] ?? 0}/${v?.['total'] ?? 0} 个 PR。`,
  'watchFleet.notice.batchPartialFailure': (v) =>
    `已启动 ${v?.['started'] ?? 0}/${v?.['total'] ?? 0} 个 PR；${v?.['failed'] ?? 0} 个失败。`,
  'watchFleet.notice.batchFailureLine': (v) =>
    `#${v?.['pr'] ?? ''}：${v?.['error'] ?? ''}`,
  'watchFleet.notice.singleDegraded': (v) =>
    `当前守护进程暂不支持后台直启，已降级在会话中启动 PR #${v?.['pr'] ?? ''}。`,
  'watchFleet.notice.paused': '已暂停全部 PR 监视。',
  'watchFleet.notice.resumed': '已恢复 PR 监视。',
  'watchFleet.notice.controlUnsupported': '当前守护进程不支持机群暂停/恢复。',
  'watchFleet.notice.fleetActionFailed': (v) =>
    `机群操作失败：${v?.['error'] ?? ''}`,
  'watchFleet.notice.dismiss': '关闭提示',
  'watchFleet.empty.filtered': '当前决策视图下没有符合条件的开放 PR。',
  'watchFleet.action.startDirectHint': (v) =>
    `在后台直接启动 PR #${v?.['number'] ?? ''} 的监视与修复，不离开当前界面`,
};

export const WATCH_FLEET_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'watchFleet.regionLabel': 'PR 監視與修復機群控制',
  'watchFleet.selection.actionsLabel': 'PR 批次選取操作',
  'watchFleet.selection.selectPr': (v) =>
    `選取 PR #${v?.['pr']}${v?.['repo'] ? `（${v?.['repo']}）` : ''}`,
  'watchFleet.selection.selectAll': (v) => `全選（${v?.['count'] ?? 0}）`,
  'watchFleet.selection.selectedCount': (v) =>
    `已選 ${v?.['selected'] ?? 0}/${v?.['total'] ?? 0}`,
  'watchFleet.selection.startSelected': (v) =>
    `監視所選項目（${v?.['count'] ?? 0}）`,
  'watchFleet.selection.clear': '清除選取',
  'watchFleet.selection.retryFailed': (v) =>
    `重試失敗項目（${v?.['count'] ?? 0}）`,
  'watchFleet.filterLabel': '依決策狀態篩選 PR',
  'watchFleet.filter.all': '全部開放',
  'watchFleet.filter.readyToMerge': '可合併',
  'watchFleet.filter.needsHuman': '需人工介入',
  'watchFleet.filter.auditing': '審計中',
  'watchFleet.filter.active': '進行中',
  'watchFleet.filter.unwatched': '未監視',
  'watchFleet.queue.status': (v) =>
    `執行中 ${v?.['running'] ?? 0}/${v?.['max'] ?? 0} · 排隊 ${v?.['queued'] ?? 0}`,
  'watchFleet.queue.auditing': (v) => `審計中 ${v?.['count'] ?? 0}`,
  'watchFleet.queue.paused': '已暫停',
  'watchFleet.action.watchAll': (v) =>
    `一鍵監視全部開放 PR (${v?.['count'] ?? 0})`,
  'watchFleet.action.watchAllEmpty': '全部開放 PR 皆在監視中',
  'watchFleet.action.watchAllUnavailable': '暫無可啟動的開放 PR',
  'watchFleet.action.watchAllRunning': (v) =>
    `正在啟動 ${v?.['completed'] ?? 0}/${v?.['total'] ?? 0}…`,
  'watchFleet.action.pauseAll': '全部暫停',
  'watchFleet.action.pausing': '暫停中…',
  'watchFleet.action.resumeAll': '全部恢復',
  'watchFleet.action.resuming': '恢復中…',
  'watchFleet.mode.label': '監視自動化模式',
  'watchFleet.mode.auto': '自動',
  'watchFleet.mode.autoHint': '無人值守自動推進每輪修復，無須逐輪確認',
  'watchFleet.mode.ask': '詢問',
  'watchFleet.mode.askHint': '每輪套用變更前先詢問確認',
  'watchFleet.mode.directStartUnavailableHint':
    '目前背景服務不支援背景直啟；自動／詢問與啟動時自審僅在後端支援直啟時生效',
  'watchFleet.option.strict': '嚴格模式',
  'watchFleet.option.strictHint': '要求目前 HEAD 審計和真實環境驗證均通過',
  'watchFleet.option.strictUnavailable':
    '嚴格模式需要已關聯的工作階段和支援直接嚴格啟動的伺服器。',
  'watchFleet.audit.phase.realVerification': '真實環境驗證中',
  'watchFleet.strict.blocked':
    '嚴格模式未就緒：需目前 HEAD 審計通過、真實驗證證據及 PR 檢查通過',
  'watchFleet.real.passed': '驗證通過',
  'watchFleet.real.failed': '驗證失敗',
  'watchFleet.real.blocked': '驗證受阻',
  'watchFleet.real.not_applicable': '驗證不適用',
  'watchFleet.real.inconclusive': '驗證無結論',
  'watchFleet.option.auditOnStart': '啟動時自審',
  'watchFleet.option.auditOnStartHint': '啟動監視時先執行一輪初始自審',
  'watchFleet.badge.readyToMerge': '可合併',
  'watchFleet.badge.needsHuman': '需人工介入',
  'watchFleet.badge.needsHumanCount': (v) => `需人工 (${v?.['count'] ?? 0})`,
  'watchFleet.badge.queued': '排隊中',
  'watchFleet.badge.queuedPosition': (v) => `排隊 #${v?.['position'] ?? 1}`,
  'watchFleet.badge.auto': '自動',
  'watchFleet.badge.ask': '詢問',
  'watchFleet.badge.fixing': '修復中',
  'watchFleet.badge.auditing': '審計中',
  'watchFleet.badge.watching': '監視中',
  'watchFleet.badge.unwatched': '未監視',
  'watchFleet.badge.starting': '啟動中…',
  'watchFleet.badge.conflict': '合併衝突',
  'watchFleet.badge.verificationFailed': '驗證失敗',
  'watchFleet.badge.blocked': '已阻塞',
  'watchFleet.badge.failed': '失敗',
  'watchFleet.stackAdvice.regionLabel': '堆疊看守衝突建議',
  'watchFleet.stackAdvice.upstreamConflicts': (v) =>
    `上游衝突：${v?.['prs'] ?? ''}`,
  'watchFleet.stackAdvice.upstreamMixed': (v) =>
    `上游衝突：${v?.['prs'] ?? ''}；其他上游未確認`,
  'watchFleet.stackAdvice.upstreamClear': '上游衝突：無已知衝突',
  'watchFleet.stackAdvice.upstreamUnknown': '上游衝突：未確認',
  'watchFleet.stackAdvice.currentConflict': '本 PR 衝突：存在衝突',
  'watchFleet.stackAdvice.currentClear': '本 PR 衝突：無已知衝突',
  'watchFleet.stackAdvice.currentUnknown': '本 PR 衝突：未確認',
  'watchFleet.stackAdvice.checkUpstream':
    '請先核查上游 PR，並保留對本 PR 的獨立檢查。',
  'watchFleet.stackAdvice.inspectIndependently':
    '請獨立檢查本 PR；勿從阻塞狀態、共享檔案或 dirty 狀態推斷衝突繼承。',
  'watchFleet.stackAdvice.readOnly': '僅唯讀建議，不會暫停或合併。',
  'watchFleet.action.merge': '合併',
  'watchFleet.batchMerge.action': (v) => `批次合併 (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.titleSingle': (v) => `合併 PR #${v?.['pr'] ?? ''}`,
  'watchFleet.batchMerge.titleBatch': (v) =>
    `批次合併 PR (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.description':
    '將依序逐條核驗最新 HEAD SHA 與可合併狀態後再執行合併。',
  'watchFleet.batchMerge.methodLabel': '合併方式',
  'watchFleet.batchMerge.method.squash': '壓縮合併',
  'watchFleet.batchMerge.method.merge': '合併提交',
  'watchFleet.batchMerge.method.rebase': '變基合併',
  'watchFleet.batchMerge.autoMergeFallback':
    '分支保護阻斷時嘗試開啟自動合併 (Auto-Merge)',
  'watchFleet.batchMerge.collisionSafeFirst': '優先合併無碰撞 PR',
  'watchFleet.batchMerge.collisionBadge': (v) =>
    `碰撞組 · ${v?.['prs'] ?? 2} 個 PR${v?.['files'] ? ` · 共享：${v?.['files']}` : ''}`,
  'watchFleet.batchMerge.affectedByMerged': (v) =>
    `可能因同碰撞組 PR #${v?.['pr'] ?? ''} 剛合併導致衝突`,
  'watchFleet.batchMerge.cascadeTitle': (v) =>
    `同碰撞組受影響 PR（${v?.['count'] ?? 0} 個）`,
  'watchFleet.batchMerge.cascadeRefresh': '重新整理清單檢查衝突',
  'watchFleet.batchMerge.cascadeWatch': (v) =>
    `對受影響 PR 啟動監視 (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.confirmSingle': '確認合併',
  'watchFleet.batchMerge.confirmBatch': (v) =>
    `確認合併 (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.stopRemaining': '停止剩餘項目',
  'watchFleet.batchMerge.retryFailed': (v) =>
    `重試失敗項目 (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.status.pending': '待執行',
  'watchFleet.batchMerge.status.running': '合併中…',
  'watchFleet.batchMerge.status.merged': '已合併',
  'watchFleet.batchMerge.status.auto_merged': '已開啟自動合併',
  'watchFleet.batchMerge.status.failed': '失敗',
  'watchFleet.batchMerge.summary': (v) =>
    `已合併 ${v?.['merged'] ?? 0} · 自動合併 ${v?.['autoMerged'] ?? 0} · 失敗 ${v?.['failed'] ?? 0} / ${v?.['total'] ?? 0}`,
  'watchFleet.batchMerge.unavailable':
    '目前背景服務用戶端無法使用，無法執行合併。',
  'watchFleet.audit.phase.queued': '審計排隊中',
  'watchFleet.audit.phase.openEndedProgress': (v) =>
    `審計中（無方向 ${v?.['completed'] ?? 0}/${v?.['required'] ?? 0}）`,
  'watchFleet.audit.phase.openEnded': '審計中（無方向）',
  'watchFleet.audit.phase.adversarial': '對抗審計中',
  'watchFleet.audit.phase.clean': '已審計 ✓',
  'watchFleet.audit.phase.findingsDispatched': '審計發現問題',
  'watchFleet.audit.phase.needsHuman': '審計需人工介入',
  'watchFleet.audit.phase.error': '審計異常',
  'watchFleet.audit.openSession': '檢視審計工作階段',
  'watchFleet.audit.reaudit': '重新審計',
  'watchFleet.audit.reauditing': '正在啟動審計…',
  'watchFleet.audit.rounds': (v) =>
    `第 ${v?.['current'] ?? 0}/${v?.['max'] ?? 0} 輪`,
  'watchFleet.audit.verdict': (v) => `最近判定：${v?.['verdict'] ?? ''}`,
  'watchFleet.audit.verdict.clean': '無問題',
  'watchFleet.audit.verdict.findings': '發現',
  'watchFleet.audit.verdict.inconclusive': '未定論',
  'watchFleet.audit.adversarialPassed': '對抗審計已通過',
  'watchFleet.audit.collisionGroup': (v) =>
    `重疊檔案：${v?.['files'] ?? 0}（${v?.['prs'] ?? 0} 個 PR）`,
  'watchFleet.audit.notice.started': '已啟動修復後審計。',
  'watchFleet.audit.notice.queued': '修復後審計已進入佇列。',
  'watchFleet.audit.notice.alreadyRunning': '該 PR 已有進行中的審計。',
  'watchFleet.audit.notice.alreadyClean': '目前提交已通過審計。',
  'watchFleet.notice.batchStarted': (v) =>
    `已啟動監視 ${v?.['started'] ?? 0} 個開放 PR。`,
  'watchFleet.notice.batchStartedWithQueue': (v) =>
    `已啟動監視 ${v?.['started'] ?? 0} 個開放 PR（${v?.['queued'] ?? 0} 個已進入佇列）。`,
  'watchFleet.notice.batchDegraded': (v) =>
    `目前背景服務暫不支援背景直啟，已降級為工作階段順序派發 ${v?.['started'] ?? 0}/${v?.['total'] ?? 0} 個 PR。`,
  'watchFleet.notice.batchPartialFailure': (v) =>
    `已啟動 ${v?.['started'] ?? 0}/${v?.['total'] ?? 0} 個 PR；${v?.['failed'] ?? 0} 個失敗。`,
  'watchFleet.notice.batchFailureLine': (v) =>
    `#${v?.['pr'] ?? ''}：${v?.['error'] ?? ''}`,
  'watchFleet.notice.singleDegraded': (v) =>
    `目前背景服務暫不支援背景直啟，已降級於工作階段中啟動 PR #${v?.['pr'] ?? ''}。`,
  'watchFleet.notice.paused': '已暫停全部 PR 監視。',
  'watchFleet.notice.resumed': '已恢復 PR 監視。',
  'watchFleet.notice.controlUnsupported': '目前背景服務不支援機群暫停／恢復。',
  'watchFleet.notice.fleetActionFailed': (v) =>
    `機群操作失敗：${v?.['error'] ?? ''}`,
  'watchFleet.notice.dismiss': '關閉提示',
  'watchFleet.empty.filtered': '目前決策檢視下沒有符合條件的開放 PR。',
  'watchFleet.action.startDirectHint': (v) =>
    `於背景直接啟動 PR #${v?.['number'] ?? ''} 的監視與修復，不離開目前畫面`,
};

export const WATCH_FLEET_MESSAGES_RU: Record<string, MessageEntry> = {
  'watchFleet.regionLabel': 'Управление флотом наблюдения PR',
  'watchFleet.selection.actionsLabel': 'Действия с выбранными PR',
  'watchFleet.selection.selectPr': (v) =>
    `Выбрать PR #${v?.['pr']}${v?.['repo'] ? ` (${v?.['repo']})` : ''}`,
  'watchFleet.selection.selectAll': (v) => `Выбрать все (${v?.['count'] ?? 0})`,
  'watchFleet.selection.selectedCount': (v) =>
    `Выбрано: ${v?.['selected'] ?? 0}/${v?.['total'] ?? 0}`,
  'watchFleet.selection.startSelected': (v) =>
    `Следить за выбранными (${v?.['count'] ?? 0})`,
  'watchFleet.selection.clear': 'Снять выделение',
  'watchFleet.selection.retryFailed': (v) =>
    `Повторить неудачные попытки (${v?.['count'] ?? 0})`,
  'watchFleet.filterLabel': 'Фильтр PR по статусу решения',
  'watchFleet.filter.all': 'Все открытые',
  'watchFleet.filter.readyToMerge': 'Готово к слиянию',
  'watchFleet.filter.needsHuman': 'Нужно решение',
  'watchFleet.filter.auditing': 'Аудит',
  'watchFleet.filter.active': 'Активные',
  'watchFleet.filter.unwatched': 'Без наблюдения',
  'watchFleet.queue.status': (v) =>
    `Выполняются ${v?.['running'] ?? 0}/${v?.['max'] ?? 0} · В очереди ${v?.['queued'] ?? 0}`,
  'watchFleet.queue.auditing': (v) => `Аудит: ${v?.['count'] ?? 0}`,
  'watchFleet.queue.paused': 'На паузе',
  'watchFleet.action.watchAll': (v) =>
    `Следить за всеми открытыми PR (${v?.['count'] ?? 0})`,
  'watchFleet.action.watchAllEmpty': 'Все открытые PR под наблюдением',
  'watchFleet.action.watchAllUnavailable': 'Нет открытых PR для запуска',
  'watchFleet.action.watchAllRunning': (v) =>
    `Запуск ${v?.['completed'] ?? 0}/${v?.['total'] ?? 0}…`,
  'watchFleet.action.pauseAll': 'Пауза для всех',
  'watchFleet.action.pausing': 'Приостановка…',
  'watchFleet.action.resumeAll': 'Возобновить все',
  'watchFleet.action.resuming': 'Возобновление…',
  'watchFleet.mode.label': 'Режим автоматизации наблюдения',
  'watchFleet.mode.auto': 'Авто',
  'watchFleet.mode.autoHint':
    'Автономно выполнять раунды исправления без ожидания подтверждения',
  'watchFleet.mode.ask': 'Спрашивать',
  'watchFleet.mode.askHint':
    'Запрашивать подтверждение перед применением изменений в каждом раунде',
  'watchFleet.mode.directStartUnavailableHint':
    'Прямой фоновый запуск недоступен в этом демоне; «Авто/Спрашивать» и «Аудит при запуске» применяются только при поддержке прямого запуска',
  'watchFleet.option.strict': 'Строгий режим',
  'watchFleet.option.strictHint':
    'Требовать аудит и проверку в реальной среде для текущего HEAD',
  'watchFleet.option.strictUnavailable':
    'Нужны привязанный сеанс и сервер с поддержкой прямого запуска в строгом режиме.',
  'watchFleet.audit.phase.realVerification': 'Проверка в реальной среде',
  'watchFleet.strict.blocked':
    'Строгий режим: ожидаются аудит HEAD, доказательства и проверки PR',
  'watchFleet.real.passed': 'Проверка пройдена',
  'watchFleet.real.failed': 'Проверка не пройдена',
  'watchFleet.real.blocked': 'Проверка заблокирована',
  'watchFleet.real.not_applicable': 'Проверка неприменима',
  'watchFleet.real.inconclusive': 'Нет однозначного результата',
  'watchFleet.option.auditOnStart': 'Аудит при запуске',
  'watchFleet.option.auditOnStartHint':
    'Выполнить первичный аудит при запуске наблюдения',
  'watchFleet.badge.readyToMerge': 'Готово к слиянию',
  'watchFleet.badge.needsHuman': 'Нужно решение',
  'watchFleet.badge.needsHumanCount': (v) =>
    `Нужно решение (${v?.['count'] ?? 0})`,
  'watchFleet.badge.queued': 'В очереди',
  'watchFleet.badge.queuedPosition': (v) =>
    `В очереди #${v?.['position'] ?? 1}`,
  'watchFleet.badge.auto': 'Авто',
  'watchFleet.badge.ask': 'Спрашивать',
  'watchFleet.badge.fixing': 'Исправление',
  'watchFleet.badge.auditing': 'Аудит',
  'watchFleet.badge.watching': 'Наблюдение',
  'watchFleet.badge.unwatched': 'Без наблюдения',
  'watchFleet.badge.starting': 'Запуск…',
  'watchFleet.badge.conflict': 'Конфликт слияния',
  'watchFleet.badge.verificationFailed': 'Ошибка проверки',
  'watchFleet.badge.blocked': 'Заблокировано',
  'watchFleet.badge.failed': 'Ошибка',
  'watchFleet.stackAdvice.regionLabel': 'Совет по конфликтам стека',
  'watchFleet.stackAdvice.upstreamConflicts': (v) =>
    `Конфликт вышестоящего PR: ${v?.['prs'] ?? ''}`,
  'watchFleet.stackAdvice.upstreamMixed': (v) =>
    `Конфликт вышестоящего PR: ${v?.['prs'] ?? ''}; состояние других вышестоящих PR не подтверждено`,
  'watchFleet.stackAdvice.upstreamClear':
    'Конфликт вышестоящего PR: известных нет',
  'watchFleet.stackAdvice.upstreamUnknown':
    'Конфликт вышестоящего PR: не подтверждён',
  'watchFleet.stackAdvice.currentConflict': 'Конфликт этого PR: есть',
  'watchFleet.stackAdvice.currentClear': 'Конфликт этого PR: известных нет',
  'watchFleet.stackAdvice.currentUnknown': 'Конфликт этого PR: не подтверждён',
  'watchFleet.stackAdvice.checkUpstream':
    'Сначала проверьте вышестоящий PR; независимые проверки этого PR сохраняются.',
  'watchFleet.stackAdvice.inspectIndependently':
    'Проверьте этот PR независимо; не выводите наследование из блокировки, общих файлов или состояния dirty.',
  'watchFleet.stackAdvice.readOnly':
    'Только рекомендация для чтения; ничего не приостанавливается и не сливается.',
  'watchFleet.action.merge': 'Слить',
  'watchFleet.batchMerge.action': (v) =>
    `Пакетное слияние (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.titleSingle': (v) => `Слияние PR #${v?.['pr'] ?? ''}`,
  'watchFleet.batchMerge.titleBatch': (v) =>
    `Пакетное слияние PR (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.description':
    'Перед последовательным слиянием для каждого PR проверяются актуальный HEAD SHA и возможность слияния.',
  'watchFleet.batchMerge.methodLabel': 'Способ слияния',
  'watchFleet.batchMerge.method.squash': 'Сжатие (Squash)',
  'watchFleet.batchMerge.method.merge': 'Коммит слияния',
  'watchFleet.batchMerge.method.rebase': 'Перебазирование',
  'watchFleet.batchMerge.autoMergeFallback':
    'Включить автослияние при блокировке защитой ветки',
  'watchFleet.batchMerge.collisionSafeFirst':
    'Сначала сливать PR без пересечений',
  'watchFleet.batchMerge.collisionBadge': (v) =>
    `Пересечение · ${v?.['prs'] ?? 2} PR${v?.['files'] ? ` · общие: ${v?.['files']}` : ''}`,
  'watchFleet.batchMerge.affectedByMerged': (v) =>
    `Вероятно, конфликт вызван недавним слиянием PR #${v?.['pr'] ?? ''} из той же группы`,
  'watchFleet.batchMerge.cascadeTitle': (v) =>
    `Затронутые PR из группы пересечений (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.cascadeRefresh':
    'Обновить список для проверки конфликтов',
  'watchFleet.batchMerge.cascadeWatch': (v) =>
    `Следить за затронутыми PR (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.confirmSingle': 'Подтвердить слияние',
  'watchFleet.batchMerge.confirmBatch': (v) =>
    `Подтвердить слияние (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.stopRemaining': 'Остановить оставшиеся',
  'watchFleet.batchMerge.retryFailed': (v) =>
    `Повторить ошибки (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.status.pending': 'В ожидании',
  'watchFleet.batchMerge.status.running': 'Слияние…',
  'watchFleet.batchMerge.status.merged': 'Слит',
  'watchFleet.batchMerge.status.auto_merged': 'Автослияние включено',
  'watchFleet.batchMerge.status.failed': 'Ошибка',
  'watchFleet.batchMerge.summary': (v) =>
    `Слито ${v?.['merged'] ?? 0} · Автослияние ${v?.['autoMerged'] ?? 0} · Ошибки ${v?.['failed'] ?? 0} / ${v?.['total'] ?? 0}`,
  'watchFleet.batchMerge.unavailable': 'Клиент демона недоступен для слияния.',
  'watchFleet.audit.phase.queued': 'Аудит (в очереди)',
  'watchFleet.audit.phase.openEndedProgress': (v) =>
    `Аудит (свободный ${v?.['completed'] ?? 0}/${v?.['required'] ?? 0})`,
  'watchFleet.audit.phase.openEnded': 'Аудит (свободный)',
  'watchFleet.audit.phase.adversarial': 'Антагонистический аудит',
  'watchFleet.audit.phase.clean': 'Проверено ✓',
  'watchFleet.audit.phase.findingsDispatched': 'Замечания аудита',
  'watchFleet.audit.phase.needsHuman': 'Аудит требует внимания',
  'watchFleet.audit.phase.error': 'Ошибка аудита',
  'watchFleet.audit.openSession': 'Сессия аудита',
  'watchFleet.audit.reaudit': 'Повторить аудит',
  'watchFleet.audit.reauditing': 'Запуск аудита…',
  'watchFleet.audit.rounds': (v) =>
    `Раунд ${v?.['current'] ?? 0}/${v?.['max'] ?? 0}`,
  'watchFleet.audit.verdict': (v) =>
    `Последний вердикт: ${v?.['verdict'] ?? ''}`,
  'watchFleet.audit.verdict.clean': 'Чисто',
  'watchFleet.audit.verdict.findings': 'Замечания',
  'watchFleet.audit.verdict.inconclusive': 'Неопределённо',
  'watchFleet.audit.adversarialPassed': 'Антагонистический аудит пройден',
  'watchFleet.audit.collisionGroup': (v) =>
    `Общие файлы: ${v?.['files'] ?? 0} (${v?.['prs'] ?? 0} PR)`,
  'watchFleet.audit.notice.started': 'Пост-фикс аудит запущен.',
  'watchFleet.audit.notice.queued': 'Пост-фикс аудит поставлен в очередь.',
  'watchFleet.audit.notice.alreadyRunning':
    'Для этого PR аудит уже выполняется.',
  'watchFleet.audit.notice.alreadyClean': 'Текущий коммит уже прошёл аудит.',
  'watchFleet.notice.batchStarted': (v) => {
    const count = v?.['started'] ?? 0;
    return `Запущено наблюдение за ${count} ${ruPlural(
      count,
      'открытым PR',
      'открытыми PR',
      'открытыми PR',
    )}.`;
  },
  'watchFleet.notice.batchStartedWithQueue': (v) =>
    `Запущено наблюдение для ${v?.['started'] ?? 0} PR (${v?.['queued'] ?? 0} в очереди).`,
  'watchFleet.notice.batchDegraded': (v) =>
    `Прямой фоновый запуск не поддерживается этим демоном; последовательно отправлено ${v?.['started'] ?? 0}/${v?.['total'] ?? 0} PR через сессию.`,
  'watchFleet.notice.batchPartialFailure': (v) =>
    `Запущено ${v?.['started'] ?? 0}/${v?.['total'] ?? 0} PR; ошибок: ${v?.['failed'] ?? 0}.`,
  'watchFleet.notice.batchFailureLine': (v) =>
    `#${v?.['pr'] ?? ''} — ${v?.['error'] ?? ''}`,
  'watchFleet.notice.singleDegraded': (v) =>
    `Прямой фоновый запуск недоступен в этом демоне; PR #${v?.['pr'] ?? ''} запущен через резервный режим сессии.`,
  'watchFleet.notice.paused': 'Наблюдение за всеми PR приостановлено.',
  'watchFleet.notice.resumed': 'Наблюдение за PR возобновлено.',
  'watchFleet.notice.controlUnsupported':
    'Пауза и возобновление флота не поддерживаются этим демоном.',
  'watchFleet.notice.fleetActionFailed': (v) =>
    `Ошибка управления флотом: ${v?.['error'] ?? ''}`,
  'watchFleet.notice.dismiss': 'Скрыть уведомление',
  'watchFleet.empty.filtered': 'Нет открытых PR для выбранного фильтра.',
  'watchFleet.action.startDirectHint': (v) =>
    `Запустить наблюдение за PR #${v?.['number'] ?? ''} в фоне без переключения экрана`,
};

export const WATCH_FLEET_MESSAGES_AR: Record<string, MessageEntry> = {
  'watchFleet.regionLabel': 'عناصر تحكم أسطول مراقبة وإصلاح PR',
  'watchFleet.selection.actionsLabel': 'إجراءات تحديد طلبات PR',
  'watchFleet.selection.selectPr': (v) =>
    `تحديد طلب PR #${v?.['pr']}${v?.['repo'] ? ` (${v?.['repo']})` : ''}`,
  'watchFleet.selection.selectAll': (v) => `تحديد الكل (${v?.['count'] ?? 0})`,
  'watchFleet.selection.selectedCount': (v) =>
    `المحدّد: ${v?.['selected'] ?? 0}/${v?.['total'] ?? 0}`,
  'watchFleet.selection.startSelected': (v) =>
    `مراقبة المحدّد (${v?.['count'] ?? 0})`,
  'watchFleet.selection.clear': 'إلغاء التحديد',
  'watchFleet.selection.retryFailed': (v) =>
    `إعادة محاولة ما فشل (${v?.['count'] ?? 0})`,
  'watchFleet.filterLabel': 'تصفية طلبات السحب حسب حالة القرار',
  'watchFleet.filter.all': 'كل المفتوحة',
  'watchFleet.filter.readyToMerge': 'جاهز للدمج',
  'watchFleet.filter.needsHuman': 'يحتاج تدخلاً بشرياً',
  'watchFleet.filter.auditing': 'قيد التدقيق',
  'watchFleet.filter.active': 'نشط',
  'watchFleet.filter.unwatched': 'غير مراقب',
  'watchFleet.queue.status': (v) =>
    `قيد التشغيل ${v?.['running'] ?? 0}/${v?.['max'] ?? 0} · في الانتظار ${v?.['queued'] ?? 0}`,
  'watchFleet.queue.auditing': (v) => `قيد التدقيق ${v?.['count'] ?? 0}`,
  'watchFleet.queue.paused': 'متوقف مؤقتاً',
  'watchFleet.action.watchAll': (v) =>
    `مراقبة جميع طلبات PR المفتوحة (${v?.['count'] ?? 0})`,
  'watchFleet.action.watchAllEmpty': 'جميع طلبات PR المفتوحة قيد المراقبة',
  'watchFleet.action.watchAllUnavailable':
    'لا توجد طلبات PR مفتوحة قابلة للبدء',
  'watchFleet.action.watchAllRunning': (v) =>
    `جارٍ البدء ${v?.['completed'] ?? 0}/${v?.['total'] ?? 0}…`,
  'watchFleet.action.pauseAll': 'إيقاف الكل مؤقتاً',
  'watchFleet.action.pausing': 'جارٍ الإيقاف المؤقت…',
  'watchFleet.action.resumeAll': 'استئناف الكل',
  'watchFleet.action.resuming': 'جارٍ الاستئناف…',
  'watchFleet.mode.label': 'وضع أتمتة المراقبة',
  'watchFleet.mode.auto': 'تلقائي',
  'watchFleet.mode.autoHint': 'تشغيل جولات الإصلاح تلقائياً دون انتظار التأكيد',
  'watchFleet.mode.ask': 'سؤال',
  'watchFleet.mode.askHint': 'طلب التأكيد قبل تطبيق التغييرات في كل جولة',
  'watchFleet.mode.directStartUnavailableHint':
    'البدء المباشر في الخلفية غير متاح في هذا الخادم؛ يُطبَّق الوضع التلقائي/السؤال وتدقيق البدء فقط عند دعم البدء المباشر',
  'watchFleet.option.strict': 'الوضع الصارم',
  'watchFleet.option.strictHint':
    'اشتراط اجتياز التدقيق والتحقق في بيئة حقيقية للإصدار HEAD الحالي',
  'watchFleet.option.strictUnavailable':
    'يتطلب الوضع الصارم جلسة مرتبطة وخادمًا يدعم التشغيل الصارم المباشر.',
  'watchFleet.audit.phase.realVerification': 'جارٍ التحقق في بيئة حقيقية',
  'watchFleet.strict.blocked':
    'الوضع الصارم: بانتظار تدقيق HEAD وأدلة التحقق وفحوصات طلب السحب',
  'watchFleet.real.passed': 'نجح التحقق',
  'watchFleet.real.failed': 'فشل التحقق',
  'watchFleet.real.blocked': 'التحقق محظور',
  'watchFleet.real.not_applicable': 'التحقق غير منطبق',
  'watchFleet.real.inconclusive': 'التحقق غير حاسم',
  'watchFleet.option.auditOnStart': 'تدقيق عند البدء',
  'watchFleet.option.auditOnStartHint':
    'تشغيل تدقيق ذاتي أولي عند بدء المراقبة',
  'watchFleet.badge.readyToMerge': 'جاهز للدمج',
  'watchFleet.badge.needsHuman': 'يحتاج تدخلاً',
  'watchFleet.badge.needsHumanCount': (v) =>
    `يحتاج تدخلاً (${v?.['count'] ?? 0})`,
  'watchFleet.badge.queued': 'في الانتظار',
  'watchFleet.badge.queuedPosition': (v) =>
    `في الانتظار #${v?.['position'] ?? 1}`,
  'watchFleet.badge.auto': 'تلقائي',
  'watchFleet.badge.ask': 'سؤال',
  'watchFleet.badge.fixing': 'قيد الإصلاح',
  'watchFleet.badge.auditing': 'قيد التدقيق',
  'watchFleet.badge.watching': 'قيد المراقبة',
  'watchFleet.badge.unwatched': 'غير مراقب',
  'watchFleet.badge.starting': 'جارٍ البدء…',
  'watchFleet.badge.conflict': 'تعارض دمج',
  'watchFleet.badge.verificationFailed': 'فشل التحقق',
  'watchFleet.badge.blocked': 'محظور',
  'watchFleet.badge.failed': 'فشل',
  'watchFleet.stackAdvice.regionLabel': 'إرشادات تعارض مراقبة الحزمة',
  'watchFleet.stackAdvice.upstreamConflicts': (v) =>
    `تعارض في PR الأعلى: ${v?.['prs'] ?? ''}`,
  'watchFleet.stackAdvice.upstreamMixed': (v) =>
    `تعارض في PR الأعلى: ${v?.['prs'] ?? ''}؛ حالة بقية الفروع الأعلى غير مؤكدة`,
  'watchFleet.stackAdvice.upstreamClear':
    'تعارض PR الأعلى: لا يوجد تعارض معروف',
  'watchFleet.stackAdvice.upstreamUnknown': 'تعارض PR الأعلى: غير مؤكد',
  'watchFleet.stackAdvice.currentConflict': 'تعارض هذا PR: يوجد تعارض',
  'watchFleet.stackAdvice.currentClear': 'تعارض هذا PR: لا يوجد تعارض معروف',
  'watchFleet.stackAdvice.currentUnknown': 'تعارض هذا PR: غير مؤكد',
  'watchFleet.stackAdvice.checkUpstream':
    'راجع PR الأعلى أولاً، مع الحفاظ على الفحوص المستقلة لهذا PR.',
  'watchFleet.stackAdvice.inspectIndependently':
    'افحص هذا PR بشكل مستقل؛ لا تستنتج التوريث من الحالة المحظورة أو الملفات المشتركة أو حالة dirty.',
  'watchFleet.stackAdvice.readOnly':
    'إرشاد للقراءة فقط؛ لا يتم إيقاف أو دمج أي شيء.',
  'watchFleet.action.merge': 'دمج',
  'watchFleet.batchMerge.action': (v) => `دمج جماعي (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.titleSingle': (v) =>
    `دمج طلب السحب #${v?.['pr'] ?? ''}`,
  'watchFleet.batchMerge.titleBatch': (v) =>
    `دمج جماعي لطلبات السحب (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.description':
    'يتم التحقق من أحدث HEAD SHA وإمكانية الدمج لكل طلب سحب قبل الدمج بالتتابع.',
  'watchFleet.batchMerge.methodLabel': 'طريقة الدمج',
  'watchFleet.batchMerge.method.squash': 'دمج مضغوط',
  'watchFleet.batchMerge.method.merge': 'التزام دمج',
  'watchFleet.batchMerge.method.rebase': 'إعادة أساس',
  'watchFleet.batchMerge.autoMergeFallback':
    'تفعيل الدمج التلقائي عند الحظر بحماية الفرع',
  'watchFleet.batchMerge.collisionSafeFirst':
    'دمج طلبات PR غير المتعارضة أولاً',
  'watchFleet.batchMerge.collisionBadge': (v) =>
    `تعارض · ${v?.['prs'] ?? 2} PR${v?.['files'] ? ` · مشترك: ${v?.['files']}` : ''}`,
  'watchFleet.batchMerge.affectedByMerged': (v) =>
    `يُحتمل حدوث تعارض بعد دمج PR الشقيق #${v?.['pr'] ?? ''} في هذه الدفعة`,
  'watchFleet.batchMerge.cascadeTitle': (v) =>
    `طلبات PR المتأثرة في مجموعة التعارض (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.cascadeRefresh': 'تحديث القائمة للتحقق من التعارضات',
  'watchFleet.batchMerge.cascadeWatch': (v) =>
    `مراقبة طلبات PR المتأثرة (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.confirmSingle': 'تأكيد الدمج',
  'watchFleet.batchMerge.confirmBatch': (v) =>
    `تأكيد الدمج (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.stopRemaining': 'إيقاف المتبقي',
  'watchFleet.batchMerge.retryFailed': (v) =>
    `إعادة محاولة الفاشل (${v?.['count'] ?? 0})`,
  'watchFleet.batchMerge.status.pending': 'قيد الانتظار',
  'watchFleet.batchMerge.status.running': 'جارٍ الدمج…',
  'watchFleet.batchMerge.status.merged': 'تم الدمج',
  'watchFleet.batchMerge.status.auto_merged': 'تم تفعيل الدمج التلقائي',
  'watchFleet.batchMerge.status.failed': 'فشل',
  'watchFleet.batchMerge.summary': (v) =>
    `تم الدمج ${v?.['merged'] ?? 0} · دمج تلقائي ${v?.['autoMerged'] ?? 0} · فشل ${v?.['failed'] ?? 0} / ${v?.['total'] ?? 0}`,
  'watchFleet.batchMerge.unavailable': 'عميل الخادم غير متاح للدمج.',
  'watchFleet.audit.phase.queued': 'التدقيق (في الانتظار)',
  'watchFleet.audit.phase.openEndedProgress': (v) =>
    `قيد التدقيق (مفتوح ${v?.['completed'] ?? 0}/${v?.['required'] ?? 0})`,
  'watchFleet.audit.phase.openEnded': 'قيد التدقيق (مفتوح)',
  'watchFleet.audit.phase.adversarial': 'تدقيق خصومي',
  'watchFleet.audit.phase.clean': 'تم التدقيق ✓',
  'watchFleet.audit.phase.findingsDispatched': 'نتائج التدقيق',
  'watchFleet.audit.phase.needsHuman': 'التدقيق يحتاج تدخلاً بشرياً',
  'watchFleet.audit.phase.error': 'خطأ في التدقيق',
  'watchFleet.audit.openSession': 'جلسة التدقيق',
  'watchFleet.audit.reaudit': 'إعادة التدقيق',
  'watchFleet.audit.reauditing': 'جارٍ بدء التدقيق…',
  'watchFleet.audit.rounds': (v) =>
    `الجولة ${v?.['current'] ?? 0}/${v?.['max'] ?? 0}`,
  'watchFleet.audit.verdict': (v) => `آخر حكم: ${v?.['verdict'] ?? ''}`,
  'watchFleet.audit.verdict.clean': 'سليم',
  'watchFleet.audit.verdict.findings': 'ملاحظات',
  'watchFleet.audit.verdict.inconclusive': 'غير حاسم',
  'watchFleet.audit.adversarialPassed': 'اجتاز التدقيق الخصوم',
  'watchFleet.audit.collisionGroup': (v) =>
    `ملفات مشتركة: ${v?.['files'] ?? 0} (${v?.['prs'] ?? 0} PR)`,
  'watchFleet.audit.notice.started': 'بدأ التدقيق بعد الإصلاح.',
  'watchFleet.audit.notice.queued':
    'تمت إضافة التدقيق بعد الإصلاح إلى قائمة الانتظار.',
  'watchFleet.audit.notice.alreadyRunning':
    'التدقيق قيد التشغيل بالفعل لهذا الـ PR.',
  'watchFleet.audit.notice.alreadyClean':
    'تم تدقيق الالتزام الحالي بنجاح بالفعل.',
  'watchFleet.notice.batchStarted': (v) => {
    const count = v?.['started'] ?? 0;
    return arPlural(
      count,
      'تم بدء مراقبة 0 طلب PR مفتوح.',
      'تم بدء مراقبة طلب PR مفتوح واحد.',
      'تم بدء مراقبة طلبي PR مفتوحين.',
      `تم بدء مراقبة ${count} طلبات PR مفتوحة.`,
      `تم بدء مراقبة ${count} طلب PR مفتوح.`,
      `تم بدء مراقبة ${count} طلب PR مفتوح.`,
    );
  },
  'watchFleet.notice.batchStartedWithQueue': (v) => {
    const started = Number(v?.['started'] ?? 0);
    const queued = Number(v?.['queued'] ?? 0);
    return arPlural(
      started,
      `تم بدء مراقبة ${started} طلب PR مفتوح (${queued} في الانتظار).`,
      `تم بدء مراقبة طلب PR مفتوح واحد (${queued} في الانتظار).`,
      `تم بدء مراقبة طلبي PR مفتوحين (${queued} في الانتظار).`,
      `تم بدء مراقبة ${started} طلبات PR مفتوحة (${queued} في الانتظار).`,
      `تم بدء مراقبة ${started} طلب PR مفتوح (${queued} في الانتظار).`,
      `تم بدء مراقبة ${started} طلب PR مفتوح (${queued} في الانتظار).`,
    );
  },
  'watchFleet.notice.batchDegraded': (v) =>
    `البدء المباشر في الخلفية غير مدعوم في هذا الخادم؛ تم إرسال ${v?.['started'] ?? 0}/${v?.['total'] ?? 0} طلبات PR بالتتابع عبر الجلسة.`,
  'watchFleet.notice.batchPartialFailure': (v) =>
    `تم بدء ${v?.['started'] ?? 0}/${v?.['total'] ?? 0} طلب PR؛ فشل ${v?.['failed'] ?? 0}.`,
  'watchFleet.notice.batchFailureLine': (v) =>
    `#${v?.['pr'] ?? ''} — ${v?.['error'] ?? ''}`,
  'watchFleet.notice.singleDegraded': (v) =>
    `البدء المباشر في الخلفية غير متاح؛ تم بدء PR #${v?.['pr'] ?? ''} عبر الوضع الاحتياطي للجلسة.`,
  'watchFleet.notice.paused': 'تم إيقاف جميع مراقبات PR مؤقتاً.',
  'watchFleet.notice.resumed': 'تم استئناف مراقبات PR.',
  'watchFleet.notice.controlUnsupported':
    'إيقاف/استئناف الأسطول مؤقتاً غير مدعوم في هذا الخادم.',
  'watchFleet.notice.fleetActionFailed': (v) =>
    `فشل إجراء الأسطول: ${v?.['error'] ?? ''}`,
  'watchFleet.notice.dismiss': 'إغلاق الإشعار',
  'watchFleet.empty.filtered': 'لا توجد طلبات PR مفتوحة تطابق عرض القرار هذا.',
  'watchFleet.action.startDirectHint': (v) =>
    `بدء مراقبة PR #${v?.['number'] ?? ''} في الخلفية دون مغادرة هذه الشاشة`,
};
