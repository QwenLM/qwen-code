/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MessageValue } from '../../i18n.js';

export const PR_DISCUSSION_MESSAGES_EN: Record<string, MessageValue> = {
  'prDiscussion.inspect': 'View discussion',
  'prDiscussion.inspectHint': (v) =>
    `View verification report, unresolved reviews, and comments for PR #${v?.number ?? ''}`,
  'prDiscussion.title': (v) => `PR #${v?.number ?? ''} Discussion`,
  'prDiscussion.refresh': 'Refresh',
  'prDiscussion.refreshing': 'Refreshing…',
  'prDiscussion.openOnGitHub': 'Open on GitHub',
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
  'prDiscussion.verification.summaryHeading': 'Summary',
  'prDiscussion.verification.findingsHeading': 'Findings',
  'prDiscussion.verification.truncated':
    'Report excerpt was truncated for display. Open on GitHub for the full report.',
  'prDiscussion.threads.empty':
    'No unresolved review threads in the latest window.',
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
  'prDiscussion.comments.commentTruncated':
    'Comment truncated. Open on GitHub for full text.',
  'prDiscussion.prefill.button': 'Insert into session',
  'prDiscussion.prefill.verificationIntro': (v) =>
    `Please investigate and fix the sandboxed verification findings on PR #${v?.number ?? ''} (${v?.url ?? ''}):`,
  'prDiscussion.prefill.threadIntro': (v) =>
    `Please address this unresolved review comment on PR #${v?.number ?? ''} (${v?.location ?? ''}):`,
};

export const PR_DISCUSSION_MESSAGES_ZH: Record<string, MessageValue> = {
  'prDiscussion.inspect': '查看讨论',
  'prDiscussion.inspectHint': (v) =>
    `查看 PR #${v?.number ?? ''} 的沙箱验证报告、未解决评审与最近评论`,
  'prDiscussion.title': (v) => `PR #${v?.number ?? ''} 讨论与验证`,
  'prDiscussion.refresh': '刷新',
  'prDiscussion.refreshing': '刷新中…',
  'prDiscussion.openOnGitHub': '在 GitHub 打开',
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
  'prDiscussion.verification.summaryHeading': '摘要',
  'prDiscussion.verification.findingsHeading': '发现（Findings）',
  'prDiscussion.verification.truncated':
    '报告已按上限裁剪，完整内容请在 GitHub 查看。',
  'prDiscussion.threads.empty': '最新窗口内没有未解决的行内评审线程。',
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
  'prDiscussion.comments.commentTruncated':
    '评论已裁剪，完整内容请在 GitHub 查看。',
  'prDiscussion.prefill.button': '带入会话',
  'prDiscussion.prefill.verificationIntro': (v) =>
    `请排查并修复 PR #${v?.number ?? ''}（${v?.url ?? ''}）的沙箱验证发现：`,
  'prDiscussion.prefill.threadIntro': (v) =>
    `请处理 PR #${v?.number ?? ''} 的未解决评审意见（${v?.location ?? ''}）：`,
};

export const PR_DISCUSSION_MESSAGES_ZH_TW: Record<string, MessageValue> = {
  'prDiscussion.inspect': '檢視討論',
  'prDiscussion.inspectHint': (v) =>
    `檢視 PR #${v?.number ?? ''} 的沙箱驗證報告、未解決評審與最近評論`,
  'prDiscussion.title': (v) => `PR #${v?.number ?? ''} 討論與驗證`,
  'prDiscussion.refresh': '重新整理',
  'prDiscussion.refreshing': '重新整理中…',
  'prDiscussion.openOnGitHub': '在 GitHub 開啟',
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
  'prDiscussion.verification.summaryHeading': '摘要',
  'prDiscussion.verification.findingsHeading': '發現（Findings）',
  'prDiscussion.verification.truncated':
    '報告已依上限裁剪，完整內容請在 GitHub 檢視。',
  'prDiscussion.threads.empty': '最新視窗內沒有未解決的行內評審討論串。',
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
  'prDiscussion.comments.commentTruncated':
    '評論已裁剪，完整內容請在 GitHub 檢視。',
  'prDiscussion.prefill.button': '帶入工作階段',
  'prDiscussion.prefill.verificationIntro': (v) =>
    `請排查並修復 PR #${v?.number ?? ''}（${v?.url ?? ''}）的沙箱驗證發現：`,
  'prDiscussion.prefill.threadIntro': (v) =>
    `請處理 PR #${v?.number ?? ''} 的未解決評審意見（${v?.location ?? ''}）：`,
};

export const PR_DISCUSSION_MESSAGES_RU: Record<string, MessageValue> = {
  'prDiscussion.inspect': 'Обсуждение PR',
  'prDiscussion.inspectHint': (v) =>
    `Открыть отчёт проверки, нерешённые замечания и комментарии PR #${v?.number ?? ''}`,
  'prDiscussion.title': (v) => `Обсуждение PR #${v?.number ?? ''}`,
  'prDiscussion.refresh': 'Обновить',
  'prDiscussion.refreshing': 'Обновление…',
  'prDiscussion.openOnGitHub': 'Открыть на GitHub',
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
  'prDiscussion.verification.summaryHeading': 'Сводка',
  'prDiscussion.verification.findingsHeading': 'Замечания',
  'prDiscussion.verification.truncated':
    'Фрагмент отчёта сокращён. Откройте GitHub для полной версии.',
  'prDiscussion.threads.empty': 'В последнем окне нет нерешённых веток ревью.',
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
  'prDiscussion.comments.commentTruncated':
    'Комментарий сокращён. Откройте GitHub для полного текста.',
  'prDiscussion.prefill.button': 'Вставить в сессию',
  'prDiscussion.prefill.verificationIntro': (v) =>
    `Разберись и исправь замечания песочной проверки в PR #${v?.number ?? ''} (${v?.url ?? ''}):`,
  'prDiscussion.prefill.threadIntro': (v) =>
    `Обработай нерешённое замечание ревью в PR #${v?.number ?? ''} (${v?.location ?? ''}):`,
};

export const PR_DISCUSSION_MESSAGES_AR: Record<string, MessageValue> = {
  'prDiscussion.inspect': 'عرض المناقشة',
  'prDiscussion.inspectHint': (v) =>
    `عرض تقرير التحقق والمراجعات غير المحلولة والتعليقات لطلب السحب #${v?.number ?? ''}`,
  'prDiscussion.title': (v) => `مناقشة طلب السحب #${v?.number ?? ''}`,
  'prDiscussion.refresh': 'تحديث',
  'prDiscussion.refreshing': 'جارٍ التحديث…',
  'prDiscussion.openOnGitHub': 'فتح في GitHub',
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
  'prDiscussion.verification.summaryHeading': 'الملخص',
  'prDiscussion.verification.findingsHeading': 'الملاحظات',
  'prDiscussion.verification.truncated':
    'تم اقتطاع مقتطف التقرير للعرض. افتح GitHub لقراءة التقرير الكامل.',
  'prDiscussion.threads.empty':
    'لا توجد سلاسل مراجعة غير محلولة في النافذة الأخيرة.',
  'prDiscussion.threads.truncated': (v) =>
    `عرض ${v?.shown ?? 0} من أصل ${v?.total ?? 0}+ سلسلة غير محلولة. افتح GitHub لعرض الكل.`,
  'prDiscussion.threads.severity.critical': 'حرج',
  'prDiscussion.threads.severity.suggestion': 'اقتراح',
  'prDiscussion.threads.outdated': 'قديم',
  'prDiscussion.threads.commentCount': (v) => `${v?.count ?? 1} تعليقات`,
  'prDiscussion.threads.latestReply': 'أحدث رد',
  'prDiscussion.threads.commentTruncated':
    'تم اقتطاع التعليق. افتح GitHub للنص الكامل.',
  'prDiscussion.comments.empty': 'لا توجد تعليقات حديثة أو مراجعات مُرسلة.',
  'prDiscussion.comments.truncated':
    'يتم عرض أحدث التعليقات فقط. افتح GitHub للسجل الكامل.',
  'prDiscussion.comments.kind.verify': 'تحقق',
  'prDiscussion.comments.kind.review': 'مراجعة',
  'prDiscussion.comments.kind.comment': 'تعليق',
  'prDiscussion.comments.commentTruncated':
    'تم اقتطاع التعليق. افتح GitHub للنص الكامل.',
  'prDiscussion.prefill.button': 'إدراج في الجلسة',
  'prDiscussion.prefill.verificationIntro': (v) =>
    `يرجى فحص وإصلاح ملاحظات التحقق المعزول في طلب السحب #${v?.number ?? ''} (${v?.url ?? ''}):`,
  'prDiscussion.prefill.threadIntro': (v) =>
    `يرجى معالجة تعليق المراجعة غير المحلول في طلب السحب #${v?.number ?? ''} (${v?.location ?? ''}):`,
};
