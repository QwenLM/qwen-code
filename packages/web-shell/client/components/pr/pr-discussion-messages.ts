/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MessageValue } from '../../i18n.js';
import { arPlural } from '../../utils/plural.js';

export const PR_DISCUSSION_MESSAGES_EN: Record<string, MessageValue> = {
  'prDiscussion.inspect': 'View discussion',
  'prDiscussion.inspectAriaLabel': (v) =>
    `View discussion for PR #${v?.number ?? ''}`,
  'prDiscussion.inspectHint': (v) =>
    `View verification report, unresolved reviews, and comments for PR #${v?.number ?? ''}`,
  'prDiscussion.title': (v) => `PR #${v?.number ?? ''} Discussion`,
  'prDiscussion.refresh': 'Refresh',
  'prDiscussion.refreshing': 'Refreshing…',
  'prDiscussion.openOnGitHub': 'Open on GitHub',
  'prDiscussion.openOnGitHubItem': (v) => `Open on GitHub — ${v?.item ?? ''}`,
  'prDiscussion.retry': 'Retry',
  'prDiscussion.close': 'Close',
  'prDiscussion.loading': 'Loading pull request discussion…',
  'prDiscussion.loadFailed': 'Failed to load PR discussion',
  'prDiscussion.unavailableTitle': 'PR discussion unavailable',
  'prDiscussion.unavailableDescription':
    'This workspace is not a Git repository or cannot query GitHub from the daemon host.',
  'prDiscussion.tabs.verification': 'Verification',
  'prDiscussion.tabs.threads': 'Unresolved reviews',
  'prDiscussion.tabs.comments': 'Recent comments',
  'prDiscussion.state.open': 'Open',
  'prDiscussion.state.merged': 'Merged',
  'prDiscussion.state.closed': 'Closed',
  'prDiscussion.reviewDecision.approved': 'Approved',
  'prDiscussion.reviewDecision.changes_requested': 'Changes requested',
  'prDiscussion.reviewDecision.review_required': 'Review required',
  'prDiscussion.verification.empty':
    'No sandboxed verification report found in the recent PR comments.',
  'prDiscussion.verification.emptyWindowTruncated':
    'No sandboxed verification report found in the newest 20 PR comments; older comments exist on GitHub.',
  'prDiscussion.verification.status.running': 'Verification running',
  'prDiscussion.verification.status.passed': 'Verification passed',
  'prDiscussion.verification.status.passed_with_findings':
    'Passed with findings',
  'prDiscussion.verification.status.failed': 'Verification failed',
  'prDiscussion.verification.status.inconclusive': 'Verification inconclusive',
  'prDiscussion.verification.status.incomplete': 'Verification incomplete',
  'prDiscussion.verification.reason.merge_ready': 'Merge ready',
  'prDiscussion.verification.reason.findings': 'Findings detected',
  'prDiscussion.verification.reason.blocked': 'Blocked',
  'prDiscussion.verification.reason.flaky': 'Flakiness gate failed',
  'prDiscussion.verification.reason.build_failed': 'Build failed',
  'prDiscussion.verification.reason.cancelled': 'Cancelled',
  'prDiscussion.verification.reason.timeout': 'Timed out',
  'prDiscussion.verification.reason.infra_error': 'Infrastructure error',
  'prDiscussion.verification.reason.skipped': 'Skipped',
  'prDiscussion.verification.reason.unavailable': 'Unavailable',
  'prDiscussion.verification.reason.inconclusive': 'Inconclusive',
  'prDiscussion.verification.headMatch': (v) =>
    `Matches current HEAD (${v?.sha ?? ''})`,
  'prDiscussion.verification.headMismatch': (v) =>
    `Report is for ${v?.reportSha ?? 'older commit'}, current HEAD is ${v?.headSha ?? ''}`,
  'prDiscussion.verification.headUnrecorded':
    'Report did not record a commit SHA',
  'prDiscussion.verification.summaryHeading': 'Summary',
  'prDiscussion.verification.findingsHeading': 'Findings',
  'prDiscussion.verification.truncated':
    'Report excerpt was truncated for display. Open on GitHub for the full report.',
  'prDiscussion.threads.empty':
    'No unresolved review threads in the latest window.',
  'prDiscussion.threads.emptyWindowTruncated':
    'No unresolved review threads in the newest 50 threads; older threads exist on GitHub.',
  'prDiscussion.threads.capped': (v) =>
    `Showing ${v?.shown ?? 0} of ${v?.total ?? 0} unresolved threads. Open on GitHub to view all.`,
  'prDiscussion.threads.windowTruncated': (v) =>
    `Showing all ${v?.shown ?? 0} unresolved threads in the newest 50 threads; older threads exist on GitHub.`,
  'prDiscussion.threads.truncated': (v) =>
    `Showing ${v?.shown ?? 0} of ${v?.total ?? 0}+ unresolved threads. Open on GitHub to view all.`,
  'prDiscussion.threads.severity.critical': 'Critical',
  'prDiscussion.threads.severity.suggestion': 'Suggestion',
  'prDiscussion.threads.outdated': 'Outdated',
  'prDiscussion.threads.commentCount': (v) => `${v?.count ?? 1} comments`,
  'prDiscussion.threads.latestReply': 'Latest reply',
  'prDiscussion.threads.commentTruncated':
    'Comment truncated. Open on GitHub for full text.',
  'prDiscussion.comments.empty': 'No recent comments or submitted reviews.',
  'prDiscussion.comments.truncated':
    'Showing the latest comments only. Open on GitHub for full history.',
  'prDiscussion.comments.kind.verify': 'Verification',
  'prDiscussion.comments.kind.review': 'Review',
  'prDiscussion.comments.kind.comment': 'Comment',
  'prDiscussion.comments.reviewState.APPROVED': 'Approved',
  'prDiscussion.comments.reviewState.CHANGES_REQUESTED': 'Changes requested',
  'prDiscussion.comments.reviewState.COMMENTED': 'Commented',
  'prDiscussion.comments.reviewState.DISMISSED': 'Dismissed',
  'prDiscussion.comments.reviewState.PENDING': 'Pending',
  'prDiscussion.comments.commentTruncated':
    'Comment truncated. Open on GitHub for full text.',
  'prDiscussion.prefill.button': 'Insert into session',
  'prDiscussion.prefill.buttonItem': (v) =>
    `Insert into session — ${v?.item ?? ''}`,
  'prDiscussion.prefill.verificationIntro': (v) =>
    `Please investigate and fix the sandboxed verification findings on PR #${v?.number ?? ''} (${v?.url ?? ''}):`,
  'prDiscussion.prefill.threadIntro': (v) =>
    `Please address this unresolved review comment on PR #${v?.number ?? ''} (${v?.location ?? ''}):`,
  'prDiscussion.prefill.severity': (v) => `Severity: ${v?.value ?? ''}`,
  'prDiscussion.prefill.link': (v) => `Link: ${v?.url ?? ''}`,
  'prDiscussion.prefill.latestReply': (v) =>
    `Latest reply (${v?.author ?? ''}):`,
  'prDiscussion.prefill.outdatedNote':
    'Note: this review thread is marked outdated on GitHub.',
  'prDiscussion.prefill.truncatedNote':
    'Note: this excerpt was truncated; check GitHub for full context.',
  'prDiscussion.prefill.omittedMiddleNote': (v) =>
    `Note: this thread has ${v?.count ?? 0} comments; only the first and latest are included.`,
  'prDiscussion.prefill.omittedLaterNote': (v) =>
    `Note: this thread has ${v?.count ?? 0} later comments; only the first is included.`,
  'prDiscussion.prefill.staleHeadNote': (v) =>
    `Note: report was generated for ${v?.reportSha ?? ''}, while current HEAD is ${v?.headSha ?? ''}.`,
  'prDiscussion.prefill.defaultAuthor': 'reviewer',
};

export const PR_DISCUSSION_MESSAGES_JA: Record<string, MessageValue> = {
  'prDiscussion.inspect': 'ディスカッションを表示',
  'prDiscussion.inspectAriaLabel': (v) =>
    `PR #${v?.number ?? ''} のディスカッションを表示`,
  'prDiscussion.inspectHint': (v) =>
    `PR #${v?.number ?? ''} の検証レポート、未解決のレビュー、コメントを表示`,
  'prDiscussion.title': (v) => `PR #${v?.number ?? ''} ディスカッション`,
  'prDiscussion.refresh': '更新',
  'prDiscussion.refreshing': '更新中…',
  'prDiscussion.openOnGitHub': 'GitHub で開く',
  'prDiscussion.openOnGitHubItem': (v) => `GitHub で開く — ${v?.item ?? ''}`,
  'prDiscussion.retry': '再試行',
  'prDiscussion.close': '閉じる',
  'prDiscussion.loading': 'プルリクエストのディスカッションを読み込み中…',
  'prDiscussion.loadFailed': 'PR ディスカッションの読み込みに失敗しました',
  'prDiscussion.unavailableTitle': 'PR ディスカッションを利用できません',
  'prDiscussion.unavailableDescription':
    'このワークスペースは Git リポジトリではないか、デーモンホストから GitHub を照会できません。',
  'prDiscussion.tabs.verification': '検証',
  'prDiscussion.tabs.threads': '未解決レビュー',
  'prDiscussion.tabs.comments': '最近のコメント',
  'prDiscussion.state.open': 'オープン',
  'prDiscussion.state.merged': 'マージ済み',
  'prDiscussion.state.closed': 'クローズ',
  'prDiscussion.reviewDecision.approved': '承認済み',
  'prDiscussion.reviewDecision.changes_requested': '変更リクエストあり',
  'prDiscussion.reviewDecision.review_required': 'レビュー待ち',
  'prDiscussion.verification.empty':
    '最近の PR コメントにサンドボックス検証レポートが見つかりません。',
  'prDiscussion.verification.emptyWindowTruncated':
    '最新 20 件の PR コメントにサンドボックス検証レポートが見つかりません。GitHub にさらに古いコメントがあります。',
  'prDiscussion.verification.status.running': '検証実行中',
  'prDiscussion.verification.status.passed': '検証成功',
  'prDiscussion.verification.status.passed_with_findings': '指摘ありで通過',
  'prDiscussion.verification.status.failed': '検証失敗',
  'prDiscussion.verification.status.inconclusive': '検証は結論なし',
  'prDiscussion.verification.status.incomplete': '検証未完了',
  'prDiscussion.verification.reason.merge_ready': 'マージ可能',
  'prDiscussion.verification.reason.findings': '指摘を検出',
  'prDiscussion.verification.reason.blocked': 'ブロックされました',
  'prDiscussion.verification.reason.flaky': '不安定テストゲート失敗',
  'prDiscussion.verification.reason.build_failed': 'ビルド失敗',
  'prDiscussion.verification.reason.cancelled': 'キャンセル',
  'prDiscussion.verification.reason.timeout': 'タイムアウト',
  'prDiscussion.verification.reason.infra_error': 'インフラ障害',
  'prDiscussion.verification.reason.skipped': 'スキップ',
  'prDiscussion.verification.reason.unavailable': '利用不可',
  'prDiscussion.verification.reason.inconclusive': '結論なし',
  'prDiscussion.verification.headMatch': (v) =>
    `現在の HEAD (${v?.sha ?? ''}) と一致`,
  'prDiscussion.verification.headMismatch': (v) =>
    `レポートは ${v?.reportSha ?? '以前のコミット'} 向けで、現在の HEAD は ${v?.headSha ?? ''} です`,
  'prDiscussion.verification.headUnrecorded':
    'レポートにコミット SHA が記録されていません',
  'prDiscussion.verification.summaryHeading': '概要',
  'prDiscussion.verification.findingsHeading': '指摘事項',
  'prDiscussion.verification.truncated':
    'レポートの抜粋は表示用に切り詰められました。完全なレポートは GitHub で開いてください。',
  'prDiscussion.threads.empty':
    '最新のウィンドウに未解決のレビュースレッドはありません。',
  'prDiscussion.threads.emptyWindowTruncated':
    '最新 50 件のスレッドに未解決のレビュースレッドはありません。GitHub にさらに古いスレッドがあります。',
  'prDiscussion.threads.capped': (v) =>
    `未解決スレッド ${v?.total ?? 0} 件中 ${v?.shown ?? 0} 件を表示しています。すべて表示するには GitHub で開いてください。`,
  'prDiscussion.threads.windowTruncated': (v) =>
    `最新 50 件のスレッドから未解決 ${v?.shown ?? 0} 件をすべて表示しています。GitHub にさらに古いスレッドがあります。`,
  'prDiscussion.threads.truncated': (v) =>
    `未解決スレッド ${v?.total ?? 0}+ 件中 ${v?.shown ?? 0} 件を表示しています。すべて表示するには GitHub で開いてください。`,
  'prDiscussion.threads.severity.critical': '重大',
  'prDiscussion.threads.severity.suggestion': '提案',
  'prDiscussion.threads.outdated': '古い位置',
  'prDiscussion.threads.commentCount': (v) => `${v?.count ?? 1} 件のコメント`,
  'prDiscussion.threads.latestReply': '最新の返信',
  'prDiscussion.threads.commentTruncated':
    'コメントは切り詰められました。全文は GitHub で開いて確認してください。',
  'prDiscussion.comments.empty':
    '最近のコメントや投稿済みレビューはありません。',
  'prDiscussion.comments.truncated':
    '最新のコメントのみ表示しています。完全な履歴は GitHub で開いてください。',
  'prDiscussion.comments.kind.verify': '検証',
  'prDiscussion.comments.kind.review': 'レビュー',
  'prDiscussion.comments.kind.comment': 'コメント',
  'prDiscussion.comments.reviewState.APPROVED': '承認済み',
  'prDiscussion.comments.reviewState.CHANGES_REQUESTED': '変更リクエストあり',
  'prDiscussion.comments.reviewState.COMMENTED': 'コメント済み',
  'prDiscussion.comments.reviewState.DISMISSED': '却下',
  'prDiscussion.comments.reviewState.PENDING': '保留中',
  'prDiscussion.comments.commentTruncated':
    'コメントは切り詰められました。全文は GitHub で開いて確認してください。',
  'prDiscussion.prefill.button': 'セッションに挿入',
  'prDiscussion.prefill.buttonItem': (v) =>
    `セッションに挿入 — ${v?.item ?? ''}`,
  'prDiscussion.prefill.verificationIntro': (v) =>
    `PR #${v?.number ?? ''} (${v?.url ?? ''}) のサンドボックス検証の指摘を調査して修正してください:`,
  'prDiscussion.prefill.threadIntro': (v) =>
    `PR #${v?.number ?? ''} (${v?.location ?? ''}) の未解決のレビューコメントに対応してください:`,
  'prDiscussion.prefill.severity': (v) => `重要度: ${v?.value ?? ''}`,
  'prDiscussion.prefill.link': (v) => `リンク: ${v?.url ?? ''}`,
  'prDiscussion.prefill.latestReply': (v) => `最新の返信 (${v?.author ?? ''}):`,
  'prDiscussion.prefill.outdatedNote':
    '注: このレビュースレッドは GitHub で古い位置としてマークされています。',
  'prDiscussion.prefill.truncatedNote':
    '注: この抜粋は切り詰められています。完全なコンテキストは GitHub で確認してください。',
  'prDiscussion.prefill.omittedMiddleNote': (v) =>
    `注: このスレッドには ${v?.count ?? 0} 件のコメントがありますが、最初と最新のみを含めています。`,
  'prDiscussion.prefill.omittedLaterNote': (v) =>
    `注: このスレッドには ${v?.count ?? 0} 件の後続コメントがありますが、最初のみを含めています。`,
  'prDiscussion.prefill.staleHeadNote': (v) =>
    `注: レポートは ${v?.reportSha ?? ''} 用に生成されましたが、現在の HEAD は ${v?.headSha ?? ''} です。`,
  'prDiscussion.prefill.defaultAuthor': 'レビュアー',
};

export const PR_DISCUSSION_MESSAGES_ZH: Record<string, MessageValue> = {
  'prDiscussion.inspect': '查看讨论',
  'prDiscussion.inspectAriaLabel': (v) => `查看讨论（PR #${v?.number ?? ''}）`,
  'prDiscussion.inspectHint': (v) =>
    `查看 PR #${v?.number ?? ''} 的沙箱验证报告、未解决评审与最近评论`,
  'prDiscussion.title': (v) => `PR #${v?.number ?? ''} 讨论与验证`,
  'prDiscussion.refresh': '刷新',
  'prDiscussion.refreshing': '刷新中…',
  'prDiscussion.openOnGitHub': '在 GitHub 打开',
  'prDiscussion.openOnGitHubItem': (v) => `在 GitHub 打开 — ${v?.item ?? ''}`,
  'prDiscussion.retry': '重试',
  'prDiscussion.close': '关闭',
  'prDiscussion.loading': '正在加载 PR 讨论与验证报告…',
  'prDiscussion.loadFailed': '加载 PR 讨论失败',
  'prDiscussion.unavailableTitle': '无法读取 PR 讨论',
  'prDiscussion.unavailableDescription':
    '当前工作区不是 Git 仓库，或宿主机无法访问 GitHub。',
  'prDiscussion.tabs.verification': '沙箱验证',
  'prDiscussion.tabs.threads': '未解决评审',
  'prDiscussion.tabs.comments': '最近评论',
  'prDiscussion.state.open': '开放中',
  'prDiscussion.state.merged': '已合并',
  'prDiscussion.state.closed': '已关闭',
  'prDiscussion.reviewDecision.approved': '已批准',
  'prDiscussion.reviewDecision.changes_requested': '请求修改',
  'prDiscussion.reviewDecision.review_required': '待评审',
  'prDiscussion.verification.empty': '最近 PR 评论中未找到沙箱验证报告。',
  'prDiscussion.verification.emptyWindowTruncated':
    '最近 20 条 PR 评论中未找到沙箱验证报告，更早的评论请在 GitHub 查看。',
  'prDiscussion.verification.status.running': '验证运行中',
  'prDiscussion.verification.status.passed': '验证通过',
  'prDiscussion.verification.status.passed_with_findings': '通过但有发现',
  'prDiscussion.verification.status.failed': '验证未通过',
  'prDiscussion.verification.status.inconclusive': '验证无定论',
  'prDiscussion.verification.status.incomplete': '验证未完成',
  'prDiscussion.verification.reason.merge_ready': '可合入',
  'prDiscussion.verification.reason.findings': '存在待处理发现',
  'prDiscussion.verification.reason.blocked': '已阻断',
  'prDiscussion.verification.reason.flaky': '抖动门禁未通过',
  'prDiscussion.verification.reason.build_failed': '构建失败',
  'prDiscussion.verification.reason.cancelled': '已取消',
  'prDiscussion.verification.reason.timeout': '执行超时',
  'prDiscussion.verification.reason.infra_error': '基础设施错误',
  'prDiscussion.verification.reason.skipped': '已跳过',
  'prDiscussion.verification.reason.unavailable': '不可用',
  'prDiscussion.verification.reason.inconclusive': '无法判定',
  'prDiscussion.verification.headMatch': (v) =>
    `对应当前 HEAD（${v?.sha ?? ''}）`,
  'prDiscussion.verification.headMismatch': (v) =>
    `此报告针对旧提交 ${v?.reportSha ?? '未知'}，当前 HEAD 为 ${v?.headSha ?? ''}`,
  'prDiscussion.verification.headUnrecorded': '此报告未记录对应提交 SHA',
  'prDiscussion.verification.summaryHeading': '摘要',
  'prDiscussion.verification.findingsHeading': '发现（Findings）',
  'prDiscussion.verification.truncated':
    '报告已按上限裁剪，完整内容请在 GitHub 查看。',
  'prDiscussion.threads.empty': '最新窗口内没有未解决的行内评审线程。',
  'prDiscussion.threads.emptyWindowTruncated':
    '最新 50 条评审线程中没有未解决项，更早的线程请在 GitHub 查看。',
  'prDiscussion.threads.capped': (v) =>
    `当前展示 ${v?.shown ?? 0} / 共 ${v?.total ?? 0} 条未解决评审，全部请前往 GitHub 查看。`,
  'prDiscussion.threads.windowTruncated': (v) =>
    `已展示最新 50 条线程中的全部 ${v?.shown ?? 0} 条未解决评审，更早的线程请在 GitHub 查看。`,
  'prDiscussion.threads.truncated': (v) =>
    `当前展示 ${v?.shown ?? 0} / 共 ${v?.total ?? 0}+ 条未解决评审，全部请前往 GitHub 查看。`,
  'prDiscussion.threads.severity.critical': '严重',
  'prDiscussion.threads.severity.suggestion': '建议',
  'prDiscussion.threads.outdated': '已过期',
  'prDiscussion.threads.commentCount': (v) => `共 ${v?.count ?? 1} 条回复`,
  'prDiscussion.threads.latestReply': '最新回复',
  'prDiscussion.threads.commentTruncated':
    '评论已裁剪，完整内容请在 GitHub 查看。',
  'prDiscussion.comments.empty': '暂无最近评论或已提交的评审意见。',
  'prDiscussion.comments.truncated':
    '仅展示最新评论窗口，完整历史请在 GitHub 查看。',
  'prDiscussion.comments.kind.verify': '验证报告',
  'prDiscussion.comments.kind.review': '评审',
  'prDiscussion.comments.kind.comment': '评论',
  'prDiscussion.comments.reviewState.APPROVED': '已批准',
  'prDiscussion.comments.reviewState.CHANGES_REQUESTED': '请求修改',
  'prDiscussion.comments.reviewState.COMMENTED': '已评论',
  'prDiscussion.comments.reviewState.DISMISSED': '已驳回',
  'prDiscussion.comments.reviewState.PENDING': '待提交',
  'prDiscussion.comments.commentTruncated':
    '评论已裁剪，完整内容请在 GitHub 查看。',
  'prDiscussion.prefill.button': '带入会话',
  'prDiscussion.prefill.buttonItem': (v) => `带入会话 — ${v?.item ?? ''}`,
  'prDiscussion.prefill.verificationIntro': (v) =>
    `请排查并修复 PR #${v?.number ?? ''}（${v?.url ?? ''}）的沙箱验证发现：`,
  'prDiscussion.prefill.threadIntro': (v) =>
    `请处理 PR #${v?.number ?? ''} 的未解决评审意见（${v?.location ?? ''}）：`,
  'prDiscussion.prefill.severity': (v) => `严重级别：${v?.value ?? ''}`,
  'prDiscussion.prefill.link': (v) => `链接：${v?.url ?? ''}`,
  'prDiscussion.prefill.latestReply': (v) => `最新回复（${v?.author ?? ''}）：`,
  'prDiscussion.prefill.outdatedNote':
    '提示：该行内评审线程在 GitHub 上已标记为过期。',
  'prDiscussion.prefill.truncatedNote':
    '提示：此处内容已裁剪，完整上下文请查看 GitHub。',
  'prDiscussion.prefill.omittedMiddleNote': (v) =>
    `提示：该线程共 ${v?.count ?? 0} 条评论，此处仅包含首条与最新一条。`,
  'prDiscussion.prefill.omittedLaterNote': (v) =>
    `提示：该线程另有 ${v?.count ?? 0} 条后续评论，此处仅包含首条。`,
  'prDiscussion.prefill.staleHeadNote': (v) =>
    `提示：此验证报告对应旧提交 ${v?.reportSha ?? ''}，当前 HEAD 为 ${v?.headSha ?? ''}。`,
  'prDiscussion.prefill.defaultAuthor': '评审人',
};

export const PR_DISCUSSION_MESSAGES_ZH_TW: Record<string, MessageValue> = {
  'prDiscussion.inspect': '檢視討論',
  'prDiscussion.inspectAriaLabel': (v) => `檢視討論（PR #${v?.number ?? ''}）`,
  'prDiscussion.inspectHint': (v) =>
    `檢視 PR #${v?.number ?? ''} 的沙箱驗證報告、未解決評審與最近評論`,
  'prDiscussion.title': (v) => `PR #${v?.number ?? ''} 討論與驗證`,
  'prDiscussion.refresh': '重新整理',
  'prDiscussion.refreshing': '重新整理中…',
  'prDiscussion.openOnGitHub': '在 GitHub 開啟',
  'prDiscussion.openOnGitHubItem': (v) => `在 GitHub 開啟 — ${v?.item ?? ''}`,
  'prDiscussion.retry': '重試',
  'prDiscussion.close': '關閉',
  'prDiscussion.loading': '正在載入 PR 討論與驗證報告…',
  'prDiscussion.loadFailed': '載入 PR 討論失敗',
  'prDiscussion.unavailableTitle': '無法讀取 PR 討論',
  'prDiscussion.unavailableDescription':
    '目前工作區不是 Git 儲存庫，或主機無法存取 GitHub。',
  'prDiscussion.tabs.verification': '沙箱驗證',
  'prDiscussion.tabs.threads': '未解決評審',
  'prDiscussion.tabs.comments': '最近評論',
  'prDiscussion.state.open': '開放中',
  'prDiscussion.state.merged': '已合併',
  'prDiscussion.state.closed': '已關閉',
  'prDiscussion.reviewDecision.approved': '已核准',
  'prDiscussion.reviewDecision.changes_requested': '請求修改',
  'prDiscussion.reviewDecision.review_required': '待評審',
  'prDiscussion.verification.empty': '最近 PR 評論中未找到沙箱驗證報告。',
  'prDiscussion.verification.emptyWindowTruncated':
    '最近 20 則 PR 評論中未找到沙箱驗證報告，更早的評論請在 GitHub 檢視。',
  'prDiscussion.verification.status.running': '驗證執行中',
  'prDiscussion.verification.status.passed': '驗證通過',
  'prDiscussion.verification.status.passed_with_findings': '通過但有發現',
  'prDiscussion.verification.status.failed': '驗證未通過',
  'prDiscussion.verification.status.inconclusive': '驗證無定論',
  'prDiscussion.verification.status.incomplete': '驗證未完成',
  'prDiscussion.verification.reason.merge_ready': '可合併',
  'prDiscussion.verification.reason.findings': '存在待處理發現',
  'prDiscussion.verification.reason.blocked': '已阻斷',
  'prDiscussion.verification.reason.flaky': '抖動門檻未通過',
  'prDiscussion.verification.reason.build_failed': '建置失敗',
  'prDiscussion.verification.reason.cancelled': '已取消',
  'prDiscussion.verification.reason.timeout': '執行逾時',
  'prDiscussion.verification.reason.infra_error': '基礎設施錯誤',
  'prDiscussion.verification.reason.skipped': '已略過',
  'prDiscussion.verification.reason.unavailable': '不可用',
  'prDiscussion.verification.reason.inconclusive': '無法判定',
  'prDiscussion.verification.headMatch': (v) =>
    `對應目前 HEAD（${v?.sha ?? ''}）`,
  'prDiscussion.verification.headMismatch': (v) =>
    `此報告針對舊提交 ${v?.reportSha ?? '未知'}，目前 HEAD 為 ${v?.headSha ?? ''}`,
  'prDiscussion.verification.headUnrecorded': '此報告未記錄對應提交 SHA',
  'prDiscussion.verification.summaryHeading': '摘要',
  'prDiscussion.verification.findingsHeading': '發現（Findings）',
  'prDiscussion.verification.truncated':
    '報告已依上限裁剪，完整內容請在 GitHub 檢視。',
  'prDiscussion.threads.empty': '最新視窗內沒有未解決的行內評審討論串。',
  'prDiscussion.threads.emptyWindowTruncated':
    '最新 50 筆評審討論串中沒有未解決項目，更早的討論串請在 GitHub 檢視。',
  'prDiscussion.threads.capped': (v) =>
    `目前顯示 ${v?.shown ?? 0} / 共 ${v?.total ?? 0} 筆未解決評審，全部請前往 GitHub 檢視。`,
  'prDiscussion.threads.windowTruncated': (v) =>
    `已顯示最新 50 筆討論串中的全部 ${v?.shown ?? 0} 筆未解決評審，更早的討論串請在 GitHub 檢視。`,
  'prDiscussion.threads.truncated': (v) =>
    `目前顯示 ${v?.shown ?? 0} / 共 ${v?.total ?? 0}+ 筆未解決評審，全部請前往 GitHub 檢視。`,
  'prDiscussion.threads.severity.critical': '嚴重',
  'prDiscussion.threads.severity.suggestion': '建議',
  'prDiscussion.threads.outdated': '已過期',
  'prDiscussion.threads.commentCount': (v) => `共 ${v?.count ?? 1} 則回覆`,
  'prDiscussion.threads.latestReply': '最新回覆',
  'prDiscussion.threads.commentTruncated':
    '評論已裁剪，完整內容請在 GitHub 檢視。',
  'prDiscussion.comments.empty': '暫無最近評論或已提交的評審意見。',
  'prDiscussion.comments.truncated':
    '僅顯示最新評論視窗，完整歷史請在 GitHub 檢視。',
  'prDiscussion.comments.kind.verify': '驗證報告',
  'prDiscussion.comments.kind.review': '評審',
  'prDiscussion.comments.kind.comment': '評論',
  'prDiscussion.comments.reviewState.APPROVED': '已核准',
  'prDiscussion.comments.reviewState.CHANGES_REQUESTED': '請求修改',
  'prDiscussion.comments.reviewState.COMMENTED': '已評論',
  'prDiscussion.comments.reviewState.DISMISSED': '已駁回',
  'prDiscussion.comments.reviewState.PENDING': '待提交',
  'prDiscussion.comments.commentTruncated':
    '評論已裁剪，完整內容請在 GitHub 檢視。',
  'prDiscussion.prefill.button': '帶入工作階段',
  'prDiscussion.prefill.buttonItem': (v) => `帶入工作階段 — ${v?.item ?? ''}`,
  'prDiscussion.prefill.verificationIntro': (v) =>
    `請排查並修復 PR #${v?.number ?? ''}（${v?.url ?? ''}）的沙箱驗證發現：`,
  'prDiscussion.prefill.threadIntro': (v) =>
    `請處理 PR #${v?.number ?? ''} 的未解決評審意見（${v?.location ?? ''}）：`,
  'prDiscussion.prefill.severity': (v) => `嚴重等級：${v?.value ?? ''}`,
  'prDiscussion.prefill.link': (v) => `連結：${v?.url ?? ''}`,
  'prDiscussion.prefill.latestReply': (v) => `最新回覆（${v?.author ?? ''}）：`,
  'prDiscussion.prefill.outdatedNote':
    '提示：此行內評審討論串在 GitHub 上已標記為過期。',
  'prDiscussion.prefill.truncatedNote':
    '提示：此處內容已裁剪，完整上下文請檢視 GitHub。',
  'prDiscussion.prefill.omittedMiddleNote': (v) =>
    `提示：該執行緒共 ${v?.count ?? 0} 則留言，此處僅包含首則與最新一則。`,
  'prDiscussion.prefill.omittedLaterNote': (v) =>
    `提示：該執行緒另有 ${v?.count ?? 0} 則後續留言，此處僅包含首則。`,
  'prDiscussion.prefill.staleHeadNote': (v) =>
    `提示：此驗證報告對應舊提交 ${v?.reportSha ?? ''}，目前 HEAD 為 ${v?.headSha ?? ''}。`,
  'prDiscussion.prefill.defaultAuthor': '評審人',
};

export const PR_DISCUSSION_MESSAGES_RU: Record<string, MessageValue> = {
  'prDiscussion.inspect': 'Обсуждение PR',
  'prDiscussion.inspectAriaLabel': (v) => `Обсуждение PR #${v?.number ?? ''}`,
  'prDiscussion.inspectHint': (v) =>
    `Открыть отчёт проверки, нерешённые замечания и комментарии PR #${v?.number ?? ''}`,
  'prDiscussion.title': (v) => `Обсуждение PR #${v?.number ?? ''}`,
  'prDiscussion.refresh': 'Обновить',
  'prDiscussion.refreshing': 'Обновление…',
  'prDiscussion.openOnGitHub': 'Открыть на GitHub',
  'prDiscussion.openOnGitHubItem': (v) =>
    `Открыть на GitHub — ${v?.item ?? ''}`,
  'prDiscussion.retry': 'Повторить',
  'prDiscussion.close': 'Закрыть',
  'prDiscussion.loading': 'Загрузка обсуждения PR…',
  'prDiscussion.loadFailed': 'Не удалось загрузить обсуждение PR',
  'prDiscussion.unavailableTitle': 'Обсуждение PR недоступно',
  'prDiscussion.unavailableDescription':
    'Рабочая область не является Git-репозиторием или хост не может обратиться к GitHub.',
  'prDiscussion.tabs.verification': 'Проверка',
  'prDiscussion.tabs.threads': 'Нерешённые ревью',
  'prDiscussion.tabs.comments': 'Комментарии',
  'prDiscussion.state.open': 'Открыт',
  'prDiscussion.state.merged': 'Слит',
  'prDiscussion.state.closed': 'Закрыт',
  'prDiscussion.reviewDecision.approved': 'Одобрен',
  'prDiscussion.reviewDecision.changes_requested': 'Нужны правки',
  'prDiscussion.reviewDecision.review_required': 'Требуется ревью',
  'prDiscussion.verification.empty':
    'В последних комментариях PR нет отчёта песочной проверки.',
  'prDiscussion.verification.emptyWindowTruncated':
    'В последних 20 комментариях PR нет отчёта песочной проверки; более ранние комментарии доступны на GitHub.',
  'prDiscussion.verification.status.running': 'Проверка выполняется',
  'prDiscussion.verification.status.passed': 'Проверка пройдена',
  'prDiscussion.verification.status.passed_with_findings':
    'Пройдено с замечаниями',
  'prDiscussion.verification.status.failed': 'Проверка не пройдена',
  'prDiscussion.verification.status.inconclusive': 'Нет однозначного вывода',
  'prDiscussion.verification.status.incomplete': 'Проверка не завершена',
  'prDiscussion.verification.reason.merge_ready': 'Готов к слиянию',
  'prDiscussion.verification.reason.findings': 'Обнаружены замечания',
  'prDiscussion.verification.reason.blocked': 'Заблокировано',
  'prDiscussion.verification.reason.flaky': 'Сбой проверки стабильности',
  'prDiscussion.verification.reason.build_failed': 'Ошибка сборки',
  'prDiscussion.verification.reason.cancelled': 'Отменено',
  'prDiscussion.verification.reason.timeout': 'Превышено время ожидания',
  'prDiscussion.verification.reason.infra_error': 'Ошибка инфраструктуры',
  'prDiscussion.verification.reason.skipped': 'Пропущено',
  'prDiscussion.verification.reason.unavailable': 'Недоступно',
  'prDiscussion.verification.reason.inconclusive': 'Неопределённо',
  'prDiscussion.verification.headMatch': (v) =>
    `Соответствует текущему HEAD (${v?.sha ?? ''})`,
  'prDiscussion.verification.headMismatch': (v) =>
    `Отчёт относится к ${v?.reportSha ?? 'старому коммиту'}, текущий HEAD — ${v?.headSha ?? ''}`,
  'prDiscussion.verification.headUnrecorded': 'В отчёте не указан SHA коммита',
  'prDiscussion.verification.summaryHeading': 'Сводка',
  'prDiscussion.verification.findingsHeading': 'Замечания',
  'prDiscussion.verification.truncated':
    'Фрагмент отчёта сокращён. Откройте GitHub для полной версии.',
  'prDiscussion.threads.empty': 'В последнем окне нет нерешённых веток ревью.',
  'prDiscussion.threads.emptyWindowTruncated':
    'Среди последних 50 веток ревью нет нерешённых; более ранние ветки доступны на GitHub.',
  'prDiscussion.threads.capped': (v) =>
    `Показано ${v?.shown ?? 0} из ${v?.total ?? 0} нерешённых веток. Откройте GitHub, чтобы увидеть все.`,
  'prDiscussion.threads.windowTruncated': (v) =>
    `Показаны все ${v?.shown ?? 0} нерешённых веток среди последних 50; более ранние ветки доступны на GitHub.`,
  'prDiscussion.threads.truncated': (v) =>
    `Показано ${v?.shown ?? 0} из ${v?.total ?? 0}+ нерешённых веток. Откройте GitHub, чтобы увидеть все.`,
  'prDiscussion.threads.severity.critical': 'Критично',
  'prDiscussion.threads.severity.suggestion': 'Предложение',
  'prDiscussion.threads.outdated': 'Устарело',
  'prDiscussion.threads.commentCount': (v) => `Сообщений: ${v?.count ?? 1}`,
  'prDiscussion.threads.latestReply': 'Последний ответ',
  'prDiscussion.threads.commentTruncated':
    'Комментарий сокращён. Откройте GitHub для полного текста.',
  'prDiscussion.comments.empty':
    'Нет недавних комментариев или отправленных ревью.',
  'prDiscussion.comments.truncated':
    'Показаны только последние комментарии. Полная история доступна на GitHub.',
  'prDiscussion.comments.kind.verify': 'Проверка',
  'prDiscussion.comments.kind.review': 'Ревью',
  'prDiscussion.comments.kind.comment': 'Комментарий',
  'prDiscussion.comments.reviewState.APPROVED': 'Одобрен',
  'prDiscussion.comments.reviewState.CHANGES_REQUESTED': 'Нужны правки',
  'prDiscussion.comments.reviewState.COMMENTED': 'Комментарий',
  'prDiscussion.comments.reviewState.DISMISSED': 'Отклонён',
  'prDiscussion.comments.reviewState.PENDING': 'Черновик',
  'prDiscussion.comments.commentTruncated':
    'Комментарий сокращён. Откройте GitHub для полного текста.',
  'prDiscussion.prefill.button': 'Вставить в сессию',
  'prDiscussion.prefill.buttonItem': (v) =>
    `Вставить в сессию — ${v?.item ?? ''}`,
  'prDiscussion.prefill.verificationIntro': (v) =>
    `Разберись и исправь замечания песочной проверки в PR #${v?.number ?? ''} (${v?.url ?? ''}):`,
  'prDiscussion.prefill.threadIntro': (v) =>
    `Обработай нерешённое замечание ревью в PR #${v?.number ?? ''} (${v?.location ?? ''}):`,
  'prDiscussion.prefill.severity': (v) => `Важность: ${v?.value ?? ''}`,
  'prDiscussion.prefill.link': (v) => `Ссылка: ${v?.url ?? ''}`,
  'prDiscussion.prefill.latestReply': (v) =>
    `Последний ответ (${v?.author ?? ''}):`,
  'prDiscussion.prefill.outdatedNote':
    'Примечание: эта ветка ревью отмечена на GitHub как устаревшая.',
  'prDiscussion.prefill.truncatedNote':
    'Примечание: фрагмент сокращён; полный контекст доступен на GitHub.',
  'prDiscussion.prefill.omittedMiddleNote': (v) =>
    `Примечание: в цепочке ${v?.count ?? 0} комментариев; включены только первый и последний.`,
  'prDiscussion.prefill.omittedLaterNote': (v) =>
    `Примечание: в цепочке ещё ${v?.count ?? 0} более поздних комментариев; включён только первый.`,
  'prDiscussion.prefill.staleHeadNote': (v) =>
    `Примечание: отчёт относится к ${v?.reportSha ?? ''}, текущий HEAD — ${v?.headSha ?? ''}.`,
  'prDiscussion.prefill.defaultAuthor': 'ревьюер',
};

export const PR_DISCUSSION_MESSAGES_AR: Record<string, MessageValue> = {
  'prDiscussion.inspect': 'عرض المناقشة',
  'prDiscussion.inspectAriaLabel': (v) =>
    `عرض المناقشة لطلب السحب #${v?.number ?? ''}`,
  'prDiscussion.inspectHint': (v) =>
    `عرض تقرير التحقق والمراجعات غير المحلولة والتعليقات لطلب السحب #${v?.number ?? ''}`,
  'prDiscussion.title': (v) => `مناقشة طلب السحب #${v?.number ?? ''}`,
  'prDiscussion.refresh': 'تحديث',
  'prDiscussion.refreshing': 'جارٍ التحديث…',
  'prDiscussion.openOnGitHub': 'فتح في GitHub',
  'prDiscussion.openOnGitHubItem': (v) => `فتح في GitHub — ${v?.item ?? ''}`,
  'prDiscussion.retry': 'إعادة المحاولة',
  'prDiscussion.close': 'إغلاق',
  'prDiscussion.loading': 'جارٍ تحميل مناقشة طلب السحب…',
  'prDiscussion.loadFailed': 'تعذّر تحميل مناقشة طلب السحب',
  'prDiscussion.unavailableTitle': 'مناقشة طلب السحب غير متاحة',
  'prDiscussion.unavailableDescription':
    'مساحة العمل الحالية ليست مستودع Git أو لا يمكن للخادم الاستعلام من GitHub.',
  'prDiscussion.tabs.verification': 'التحقق المعزول',
  'prDiscussion.tabs.threads': 'مراجعات غير محلولة',
  'prDiscussion.tabs.comments': 'أحدث التعليقات',
  'prDiscussion.state.open': 'مفتوح',
  'prDiscussion.state.merged': 'مدمج',
  'prDiscussion.state.closed': 'مغلق',
  'prDiscussion.reviewDecision.approved': 'موافق عليه',
  'prDiscussion.reviewDecision.changes_requested': 'تغييرات مطلوبة',
  'prDiscussion.reviewDecision.review_required': 'مراجعة مطلوبة',
  'prDiscussion.verification.empty':
    'لم يُعثر على تقرير تحقق معزول في تعليقات طلب السحب الأخيرة.',
  'prDiscussion.verification.emptyWindowTruncated':
    'لم يُعثر على تقرير تحقق معزول في أحدث 20 تعليقاً؛ توجد تعليقات أقدم على GitHub.',
  'prDiscussion.verification.status.running': 'التحقق قيد التشغيل',
  'prDiscussion.verification.status.passed': 'نجح التحقق',
  'prDiscussion.verification.status.passed_with_findings': 'نجح مع ملاحظات',
  'prDiscussion.verification.status.failed': 'فشل التحقق',
  'prDiscussion.verification.status.inconclusive': 'نتيجة غير حاسمة',
  'prDiscussion.verification.status.incomplete': 'تحقق غير مكتمل',
  'prDiscussion.verification.reason.merge_ready': 'جاهز للدمج',
  'prDiscussion.verification.reason.findings': 'تم رصد ملاحظات',
  'prDiscussion.verification.reason.blocked': 'محظور',
  'prDiscussion.verification.reason.flaky': 'فشل فحص الاستقرار',
  'prDiscussion.verification.reason.build_failed': 'فشل البناء',
  'prDiscussion.verification.reason.cancelled': 'تم الإلغاء',
  'prDiscussion.verification.reason.timeout': 'انتهت المهلة',
  'prDiscussion.verification.reason.infra_error': 'خطأ في البنية التحتية',
  'prDiscussion.verification.reason.skipped': 'تم التخطي',
  'prDiscussion.verification.reason.unavailable': 'غير متاح',
  'prDiscussion.verification.reason.inconclusive': 'غير حاسم',
  'prDiscussion.verification.headMatch': (v) =>
    `يطابق HEAD الحالي (${v?.sha ?? ''})`,
  'prDiscussion.verification.headMismatch': (v) =>
    `التقرير لإيداع أقدم (${v?.reportSha ?? 'غير معروف'})، وHEAD الحالي هو ${v?.headSha ?? ''}`,
  'prDiscussion.verification.headUnrecorded':
    'لم يُسجّل هذا التقرير معرّف الإيداع (SHA)',
  'prDiscussion.verification.summaryHeading': 'الملخص',
  'prDiscussion.verification.findingsHeading': 'الملاحظات',
  'prDiscussion.verification.truncated':
    'تم اقتطاع مقتطف التقرير للعرض. افتح GitHub لقراءة التقرير الكامل.',
  'prDiscussion.threads.empty':
    'لا توجد سلاسل مراجعة غير محلولة في النافذة الأخيرة.',
  'prDiscussion.threads.emptyWindowTruncated':
    'لا توجد سلاسل مراجعة غير محلولة ضمن أحدث 50 سلسلة؛ توجد سلاسل أقدم على GitHub.',
  'prDiscussion.threads.capped': (v) =>
    `عرض ${v?.shown ?? 0} من أصل ${v?.total ?? 0} سلسلة غير محلولة. افتح GitHub لعرض الكل.`,
  'prDiscussion.threads.windowTruncated': (v) =>
    `عرض جميع السلاسل غير المحلولة (${v?.shown ?? 0}) ضمن أحدث 50 سلسلة؛ توجد سلاسل أقدم على GitHub.`,
  'prDiscussion.threads.truncated': (v) =>
    `عرض ${v?.shown ?? 0} من أصل ${v?.total ?? 0}+ سلسلة غير محلولة. افتح GitHub لعرض الكل.`,
  'prDiscussion.threads.severity.critical': 'حرج',
  'prDiscussion.threads.severity.suggestion': 'اقتراح',
  'prDiscussion.threads.outdated': 'قديم',
  'prDiscussion.threads.commentCount': (v) => {
    const c = v?.count ?? 1;
    return arPlural(
      c,
      `${c} تعليق`,
      'تعليق واحد',
      'تعليقان',
      `${c} تعليقات`,
      `${c} تعليقاً`,
      `${c} تعليق`,
    );
  },
  'prDiscussion.threads.latestReply': 'أحدث رد',
  'prDiscussion.threads.commentTruncated':
    'تم اقتطاع التعليق. افتح GitHub للنص الكامل.',
  'prDiscussion.comments.empty': 'لا توجد تعليقات حديثة أو مراجعات مُرسلة.',
  'prDiscussion.comments.truncated':
    'يتم عرض أحدث التعليقات فقط. افتح GitHub للسجل الكامل.',
  'prDiscussion.comments.kind.verify': 'تحقق',
  'prDiscussion.comments.kind.review': 'مراجعة',
  'prDiscussion.comments.kind.comment': 'تعليق',
  'prDiscussion.comments.reviewState.APPROVED': 'موافق عليه',
  'prDiscussion.comments.reviewState.CHANGES_REQUESTED': 'تغييرات مطلوبة',
  'prDiscussion.comments.reviewState.COMMENTED': 'تعليق',
  'prDiscussion.comments.reviewState.DISMISSED': 'مرفوض',
  'prDiscussion.comments.reviewState.PENDING': 'قيد الانتظار',
  'prDiscussion.comments.commentTruncated':
    'تم اقتطاع التعليق. افتح GitHub للنص الكامل.',
  'prDiscussion.prefill.button': 'إدراج في الجلسة',
  'prDiscussion.prefill.buttonItem': (v) =>
    `إدراج في الجلسة — ${v?.item ?? ''}`,
  'prDiscussion.prefill.verificationIntro': (v) =>
    `يرجى فحص وإصلاح ملاحظات التحقق المعزول في طلب السحب #${v?.number ?? ''} (${v?.url ?? ''}):`,
  'prDiscussion.prefill.threadIntro': (v) =>
    `يرجى معالجة تعليق المراجعة غير المحلول في طلب السحب #${v?.number ?? ''} (${v?.location ?? ''}):`,
  'prDiscussion.prefill.severity': (v) => `الأهمية: ${v?.value ?? ''}`,
  'prDiscussion.prefill.link': (v) => `الرابط: ${v?.url ?? ''}`,
  'prDiscussion.prefill.latestReply': (v) => `أحدث رد (${v?.author ?? ''}):`,
  'prDiscussion.prefill.outdatedNote':
    'ملاحظة: هذه السلسلة مُعلَّمة كقديمة على GitHub.',
  'prDiscussion.prefill.truncatedNote':
    'ملاحظة: تم اقتطاع هذا المقتطف؛ راجع GitHub للسياق الكامل.',
  'prDiscussion.prefill.omittedMiddleNote': (v) =>
    `ملاحظة: تضم هذه السلسلة ${v?.count ?? 0} تعليقات؛ تم تضمين الأول والأحدث فقط.`,
  'prDiscussion.prefill.omittedLaterNote': (v) =>
    `ملاحظة: تضم هذه السلسلة ${v?.count ?? 0} تعليقات لاحقة؛ تم تضمين الأول فقط.`,
  'prDiscussion.prefill.staleHeadNote': (v) =>
    `ملاحظة: التقرير لإيداع أقدم (${v?.reportSha ?? ''}) بينما HEAD الحالي هو ${v?.headSha ?? ''}.`,
  'prDiscussion.prefill.defaultAuthor': 'مراجع',
};
