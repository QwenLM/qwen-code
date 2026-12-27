/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const OVERVIEW_PR_BATCH_MESSAGES_EN: Record<string, MessageEntry> = {
  'sessionsOverview.progress.prFailingVerification': 'Verification failed',
  'sessionsOverview.prSubFilter.label': 'PR blockers',
  'sessionsOverview.prSubFilter.toggle': 'PR filters',
  'sessionsOverview.prSubFilter.all': 'All PRs',
  'sessionsOverview.prSubFilter.conflict': 'Conflicts',
  'sessionsOverview.prSubFilter.failingCi': 'CI failing',
  'sessionsOverview.prSubFilter.failingVerification': 'Verification failed',
  'sessionsOverview.prSubFilter.review': 'Review comments',
  'sessionsOverview.prSubFilter.mergeReady': 'Ready to merge',
  'sessionsOverview.prBatch.trigger': 'Batch PR dispatch',
  'sessionsOverview.prBatch.title': 'Batch PR dispatch',
  'sessionsOverview.prBatch.description':
    'Send a PR maintenance prompt to selected idle sessions. Optional model switching applies only to this session and does not change your default model.',
  'sessionsOverview.prBatch.templateLabel': 'Prompt template',
  'sessionsOverview.prBatch.template.triple_fix': 'Full 3-step fix',
  'sessionsOverview.prBatch.template.conflict': 'Resolve conflicts',
  'sessionsOverview.prBatch.template.ci_and_verify': 'Fix CI & verification',
  'sessionsOverview.prBatch.template.review_comments':
    'Address review comments',
  'sessionsOverview.prBatch.template.custom': 'Custom',
  'sessionsOverview.prBatch.promptLabel': 'Prompt preview',
  'sessionsOverview.prBatch.promptPlaceholder':
    'Enter the instruction to send to each eligible session…',
  'sessionsOverview.prBatch.modelLabel': 'Execution model (optional)',
  'sessionsOverview.prBatch.modelHint':
    'Applies only to this session; default model stays unchanged.',
  'sessionsOverview.prBatch.keepCurrentModel': 'Keep current session model',
  'sessionsOverview.prBatch.sessionsLabel': (v) =>
    `Target sessions (${v?.['count'] ?? 0})`,
  'sessionsOverview.prBatch.summary': (v) =>
    `${v?.['succeeded'] ?? 0} of ${v?.['total'] ?? 0} dispatched, ${v?.['failed'] ?? 0} failed${
      Number(v?.['pending'] ?? 0) > 0 ? `, ${v?.['pending']} unconfirmed` : ''
    }`,
  'sessionsOverview.prBatch.confirm': (v) => `Dispatch (${v?.['count'] ?? 0})`,
  'sessionsOverview.prBatch.abort': 'Stop remaining',
  'sessionsOverview.prBatch.retryFailed': (v) =>
    `Retry failed (${v?.['count'] ?? 0})`,
  'sessionsOverview.prBatch.status.eligible': 'Ready',
  'sessionsOverview.prBatch.status.running': 'Dispatching…',
  'sessionsOverview.prBatch.status.succeeded': 'Dispatched',
  'sessionsOverview.prBatch.status.failed': 'Failed',
  'sessionsOverview.prBatch.status.pending': 'Unconfirmed',
  'sessionsOverview.prBatch.status.aborted': 'Stopped',
  'sessionsOverview.prBatch.skip.busy': 'Skipped: busy or waiting',
  'sessionsOverview.prBatch.skip.managed_only': 'Skipped: unavailable here',
  'sessionsOverview.prBatch.skip.no_owned_pr':
    'Skipped: no PR owned by this session',
  'sessionsOverview.prBatch.skip.no_workspace': 'Skipped: no workspace',
  'sessionsOverview.prBatch.fail.modelSwitch':
    'Model switch failed; prompt was not sent',
  'sessionsOverview.prBatch.fail.prompt': 'Failed to send prompt',
  'sessionsOverview.prBatch.pending.modelSwitch':
    'Model switch unconfirmed; the model may already have changed and the prompt was not sent',
  'sessionsOverview.prBatch.pending.prompt':
    'Prompt delivery unconfirmed; the session may already be running this prompt',
};

export const OVERVIEW_PR_BATCH_MESSAGES_ZH: Record<string, MessageEntry> = {
  'sessionsOverview.progress.prFailingVerification': '验证失败',
  'sessionsOverview.prSubFilter.label': 'PR 阻塞细分',
  'sessionsOverview.prSubFilter.toggle': 'PR 细分',
  'sessionsOverview.prSubFilter.all': '全部 PR',
  'sessionsOverview.prSubFilter.conflict': '冲突',
  'sessionsOverview.prSubFilter.failingCi': 'CI 失败',
  'sessionsOverview.prSubFilter.failingVerification': '验证失败',
  'sessionsOverview.prSubFilter.review': '待处理评论',
  'sessionsOverview.prSubFilter.mergeReady': '可合并',
  'sessionsOverview.prBatch.trigger': '批量派发 PR 指令',
  'sessionsOverview.prBatch.title': '批量派发 PR 修复指令',
  'sessionsOverview.prBatch.description':
    '向选中的空闲会话批量发送 PR 维护指令。如指定执行模型，仅对本次会话瞬态生效，不会修改工作区默认模型。',
  'sessionsOverview.prBatch.templateLabel': '指令模板',
  'sessionsOverview.prBatch.template.triple_fix': '完整三段式修复',
  'sessionsOverview.prBatch.template.conflict': '解冲突并合 main',
  'sessionsOverview.prBatch.template.ci_and_verify': '修 CI 与验证报错',
  'sessionsOverview.prBatch.template.review_comments': '处理评审评论',
  'sessionsOverview.prBatch.template.custom': '自定义',
  'sessionsOverview.prBatch.promptLabel': '指令预览（可编辑）',
  'sessionsOverview.prBatch.promptPlaceholder':
    '输入要发送给每个可执行会话的指令…',
  'sessionsOverview.prBatch.modelLabel': '执行模型（可选）',
  'sessionsOverview.prBatch.modelHint': '仅本次会话生效，不改默认模型。',
  'sessionsOverview.prBatch.keepCurrentModel': '保持当前会话模型',
  'sessionsOverview.prBatch.sessionsLabel': (v) =>
    `待派发会话（${v?.['count'] ?? 0}）`,
  'sessionsOverview.prBatch.summary': (v) =>
    `已派发 ${v?.['succeeded'] ?? 0}/${v?.['total'] ?? 0}，失败 ${v?.['failed'] ?? 0}${
      Number(v?.['pending'] ?? 0) > 0 ? `，未确认 ${v?.['pending']}` : ''
    }`,
  'sessionsOverview.prBatch.confirm': (v) => `确认派发（${v?.['count'] ?? 0}）`,
  'sessionsOverview.prBatch.abort': '中断剩余项',
  'sessionsOverview.prBatch.retryFailed': (v) =>
    `重试失败项（${v?.['count'] ?? 0}）`,
  'sessionsOverview.prBatch.status.eligible': '可执行',
  'sessionsOverview.prBatch.status.running': '派发中…',
  'sessionsOverview.prBatch.status.succeeded': '已派发',
  'sessionsOverview.prBatch.status.failed': '失败',
  'sessionsOverview.prBatch.status.pending': '未确认',
  'sessionsOverview.prBatch.status.aborted': '已中断',
  'sessionsOverview.prBatch.skip.busy': '已跳过：会话忙碌或等待输入',
  'sessionsOverview.prBatch.skip.managed_only': '已跳过：当前视图受限',
  'sessionsOverview.prBatch.skip.no_owned_pr': '已跳过：该会话没有自有 PR',
  'sessionsOverview.prBatch.skip.no_workspace': '已跳过：缺少工作区',
  'sessionsOverview.prBatch.fail.modelSwitch': '切模失败，已跳过发送指令',
  'sessionsOverview.prBatch.fail.prompt': '发送指令失败',
  'sessionsOverview.prBatch.pending.modelSwitch':
    '切模结果未确认，模型可能已切换，未发送指令',
  'sessionsOverview.prBatch.pending.prompt':
    '指令发送结果未确认，会话可能已在执行该指令',
};

export const OVERVIEW_PR_BATCH_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'sessionsOverview.progress.prFailingVerification': '驗證失敗',
  'sessionsOverview.prSubFilter.label': 'PR 阻塞細分',
  'sessionsOverview.prSubFilter.toggle': 'PR 細分',
  'sessionsOverview.prSubFilter.all': '全部 PR',
  'sessionsOverview.prSubFilter.conflict': '衝突',
  'sessionsOverview.prSubFilter.failingCi': 'CI 失敗',
  'sessionsOverview.prSubFilter.failingVerification': '驗證失敗',
  'sessionsOverview.prSubFilter.review': '待處理評論',
  'sessionsOverview.prSubFilter.mergeReady': '可合併',
  'sessionsOverview.prBatch.trigger': '批次派發 PR 指令',
  'sessionsOverview.prBatch.title': '批次派發 PR 修復指令',
  'sessionsOverview.prBatch.description':
    '向選中的閒置工作階段批次發送 PR 維護指令。若指定執行模型，僅對本次工作階段生效，不會更改工作區預設模型。',
  'sessionsOverview.prBatch.templateLabel': '指令範本',
  'sessionsOverview.prBatch.template.triple_fix': '完整三段式修復',
  'sessionsOverview.prBatch.template.conflict': '解衝突並合併 main',
  'sessionsOverview.prBatch.template.ci_and_verify': '修復 CI 與驗證錯誤',
  'sessionsOverview.prBatch.template.review_comments': '處理審查評論',
  'sessionsOverview.prBatch.template.custom': '自訂',
  'sessionsOverview.prBatch.promptLabel': '指令預覽（可編輯）',
  'sessionsOverview.prBatch.promptPlaceholder':
    '輸入要發送給每個可執行工作階段的指令…',
  'sessionsOverview.prBatch.modelLabel': '執行模型（可選）',
  'sessionsOverview.prBatch.modelHint': '僅本次工作階段生效，不改預設模型。',
  'sessionsOverview.prBatch.keepCurrentModel': '維持目前工作階段模型',
  'sessionsOverview.prBatch.sessionsLabel': (v) =>
    `待派發工作階段（${v?.['count'] ?? 0}）`,
  'sessionsOverview.prBatch.summary': (v) =>
    `已派發 ${v?.['succeeded'] ?? 0}/${v?.['total'] ?? 0}，失敗 ${v?.['failed'] ?? 0}${
      Number(v?.['pending'] ?? 0) > 0 ? `，未確認 ${v?.['pending']}` : ''
    }`,
  'sessionsOverview.prBatch.confirm': (v) => `確認派發（${v?.['count'] ?? 0}）`,
  'sessionsOverview.prBatch.abort': '中斷剩餘項目',
  'sessionsOverview.prBatch.retryFailed': (v) =>
    `重試失敗項目（${v?.['count'] ?? 0}）`,
  'sessionsOverview.prBatch.status.eligible': '可執行',
  'sessionsOverview.prBatch.status.running': '派發中…',
  'sessionsOverview.prBatch.status.succeeded': '已派發',
  'sessionsOverview.prBatch.status.failed': '失敗',
  'sessionsOverview.prBatch.status.pending': '未確認',
  'sessionsOverview.prBatch.status.aborted': '已中斷',
  'sessionsOverview.prBatch.skip.busy': '已略過：工作階段忙碌或等待輸入',
  'sessionsOverview.prBatch.skip.managed_only': '已略過：目前檢視受限',
  'sessionsOverview.prBatch.skip.no_owned_pr': '已略過：此工作階段沒有自有 PR',
  'sessionsOverview.prBatch.skip.no_workspace': '已略過：缺少工作區',
  'sessionsOverview.prBatch.fail.modelSwitch': '切換模型失敗，已略過發送指令',
  'sessionsOverview.prBatch.fail.prompt': '發送指令失敗',
  'sessionsOverview.prBatch.pending.modelSwitch':
    '切換模型結果未確認，模型可能已切換，未發送指令',
  'sessionsOverview.prBatch.pending.prompt':
    '指令發送結果未確認，工作階段可能已在執行此指令',
};

export const OVERVIEW_PR_BATCH_MESSAGES_RU: Record<string, MessageEntry> = {
  'sessionsOverview.progress.prFailingVerification': 'Проверка не пройдена',
  'sessionsOverview.prSubFilter.label': 'Блокеры PR',
  'sessionsOverview.prSubFilter.toggle': 'Фильтры PR',
  'sessionsOverview.prSubFilter.all': 'Все PR',
  'sessionsOverview.prSubFilter.conflict': 'Конфликты',
  'sessionsOverview.prSubFilter.failingCi': 'Сбой CI',
  'sessionsOverview.prSubFilter.failingVerification': 'Сбой проверки',
  'sessionsOverview.prSubFilter.review': 'Комментарии ревью',
  'sessionsOverview.prSubFilter.mergeReady': 'Готово к слиянию',
  'sessionsOverview.prBatch.trigger': 'Массовая отправка PR',
  'sessionsOverview.prBatch.title': 'Массовая отправка инструкций PR',
  'sessionsOverview.prBatch.description':
    'Отправьте инструкцию обслуживания PR в выбранные свободные сессии. Выбор модели действует только для текущей сессии и не меняет модель по умолчанию.',
  'sessionsOverview.prBatch.templateLabel': 'Шаблон инструкции',
  'sessionsOverview.prBatch.template.triple_fix': 'Полный 3-шаговый цикл',
  'sessionsOverview.prBatch.template.conflict': 'Разрешить конфликты',
  'sessionsOverview.prBatch.template.ci_and_verify': 'Исправить CI и проверку',
  'sessionsOverview.prBatch.template.review_comments':
    'Обработать комментарии ревью',
  'sessionsOverview.prBatch.template.custom': 'Свой текст',
  'sessionsOverview.prBatch.promptLabel': 'Текст инструкции',
  'sessionsOverview.prBatch.promptPlaceholder':
    'Введите инструкцию для выбранных сессий…',
  'sessionsOverview.prBatch.modelLabel': 'Модель выполнения (необязательно)',
  'sessionsOverview.prBatch.modelHint':
    'Действует только в этой сессии; модель по умолчанию не меняется.',
  'sessionsOverview.prBatch.keepCurrentModel': 'Оставить текущую модель сессии',
  'sessionsOverview.prBatch.sessionsLabel': (v) =>
    `Целевые сессии (${v?.['count'] ?? 0})`,
  'sessionsOverview.prBatch.summary': (v) =>
    `Отправлено ${v?.['succeeded'] ?? 0} из ${v?.['total'] ?? 0}, ошибок: ${v?.['failed'] ?? 0}${
      Number(v?.['pending'] ?? 0) > 0
        ? `, не подтверждено: ${v?.['pending']}`
        : ''
    }`,
  'sessionsOverview.prBatch.confirm': (v) => `Отправить (${v?.['count'] ?? 0})`,
  'sessionsOverview.prBatch.abort': 'Остановить оставшиеся',
  'sessionsOverview.prBatch.retryFailed': (v) =>
    `Повторить ошибки (${v?.['count'] ?? 0})`,
  'sessionsOverview.prBatch.status.eligible': 'Готово',
  'sessionsOverview.prBatch.status.running': 'Отправка…',
  'sessionsOverview.prBatch.status.succeeded': 'Отправлено',
  'sessionsOverview.prBatch.status.failed': 'Ошибка',
  'sessionsOverview.prBatch.status.pending': 'Не подтверждено',
  'sessionsOverview.prBatch.status.aborted': 'Остановлено',
  'sessionsOverview.prBatch.skip.busy': 'Пропущено: сессия занята или ожидает',
  'sessionsOverview.prBatch.skip.managed_only':
    'Пропущено: недоступно в этом режиме',
  'sessionsOverview.prBatch.skip.no_owned_pr':
    'Пропущено: нет PR, принадлежащего этой сессии',
  'sessionsOverview.prBatch.skip.no_workspace':
    'Пропущено: нет рабочей области',
  'sessionsOverview.prBatch.fail.modelSwitch':
    'Сбой смены модели; инструкция не отправлена',
  'sessionsOverview.prBatch.fail.prompt': 'Не удалось отправить инструкцию',
  'sessionsOverview.prBatch.pending.modelSwitch':
    'Смена модели не подтверждена; модель могла уже измениться, инструкция не отправлена',
  'sessionsOverview.prBatch.pending.prompt':
    'Доставка инструкции не подтверждена; сессия могла уже выполнять эту инструкцию',
};

export const OVERVIEW_PR_BATCH_MESSAGES_AR: Record<string, MessageEntry> = {
  'sessionsOverview.progress.prFailingVerification': 'فشل التحقق',
  'sessionsOverview.prSubFilter.label': 'عوائق طلبات الدمج',
  'sessionsOverview.prSubFilter.toggle': 'عوامل تصفية PR',
  'sessionsOverview.prSubFilter.all': 'كل PR',
  'sessionsOverview.prSubFilter.conflict': 'تعارضات',
  'sessionsOverview.prSubFilter.failingCi': 'فشل CI',
  'sessionsOverview.prSubFilter.failingVerification': 'فشل التحقق',
  'sessionsOverview.prSubFilter.review': 'تعليقات المراجعة',
  'sessionsOverview.prSubFilter.mergeReady': 'جاهز للدمج',
  'sessionsOverview.prBatch.trigger': 'إرسال جماعي لأوامر PR',
  'sessionsOverview.prBatch.title': 'إرسال جماعي لأوامر صيانة PR',
  'sessionsOverview.prBatch.description':
    'أرسل أمر صيانة PR إلى الجلسات الخاملة المحددة. ينطبق تبديل النموذج الاختياري على هذه الجلسة فقط ولا يغيّر النموذج الافتراضي.',
  'sessionsOverview.prBatch.templateLabel': 'قالب الأمر',
  'sessionsOverview.prBatch.template.triple_fix': 'إصلاح كامل من 3 مراحل',
  'sessionsOverview.prBatch.template.conflict': 'حل التعارضات',
  'sessionsOverview.prBatch.template.ci_and_verify': 'إصلاح CI والتحقق',
  'sessionsOverview.prBatch.template.review_comments':
    'معالجة تعليقات المراجعة',
  'sessionsOverview.prBatch.template.custom': 'مخصص',
  'sessionsOverview.prBatch.promptLabel': 'معاينة الأمر',
  'sessionsOverview.prBatch.promptPlaceholder':
    'أدخل الأمر لإرساله إلى كل جلسة مؤهلة…',
  'sessionsOverview.prBatch.modelLabel': 'نموذج التنفيذ (اختياري)',
  'sessionsOverview.prBatch.modelHint':
    'يسري على هذه الجلسة فقط؛ لا يتغير النموذج الافتراضي.',
  'sessionsOverview.prBatch.keepCurrentModel': 'الاحتفاظ بنموذج الجلسة الحالي',
  'sessionsOverview.prBatch.sessionsLabel': (v) =>
    `الجلسات المستهدفة (${v?.['count'] ?? 0})`,
  'sessionsOverview.prBatch.summary': (v) =>
    `تم إرسال ${v?.['succeeded'] ?? 0} من ${v?.['total'] ?? 0}، وفشل ${v?.['failed'] ?? 0}${
      Number(v?.['pending'] ?? 0) > 0 ? `، غير مؤكد ${v?.['pending']}` : ''
    }`,
  'sessionsOverview.prBatch.confirm': (v) => `إرسال (${v?.['count'] ?? 0})`,
  'sessionsOverview.prBatch.abort': 'إيقاف البقية',
  'sessionsOverview.prBatch.retryFailed': (v) =>
    `إعادة محاولة الفاشلة (${v?.['count'] ?? 0})`,
  'sessionsOverview.prBatch.status.eligible': 'جاهز',
  'sessionsOverview.prBatch.status.running': 'جارٍ الإرسال…',
  'sessionsOverview.prBatch.status.succeeded': 'تم الإرسال',
  'sessionsOverview.prBatch.status.failed': 'فشل',
  'sessionsOverview.prBatch.status.pending': 'غير مؤكد',
  'sessionsOverview.prBatch.status.aborted': 'متوقف',
  'sessionsOverview.prBatch.skip.busy': 'تم التخطي: الجلسة مشغولة أو تنتظر',
  'sessionsOverview.prBatch.skip.managed_only':
    'تم التخطي: غير متاح في هذا العرض',
  'sessionsOverview.prBatch.skip.no_owned_pr':
    'تم التخطي: لا يوجد PR مملوك لهذه الجلسة',
  'sessionsOverview.prBatch.skip.no_workspace': 'تم التخطي: لا توجد مساحة عمل',
  'sessionsOverview.prBatch.fail.modelSwitch':
    'فشل تبديل النموذج؛ تم تخطي إرسال الأمر',
  'sessionsOverview.prBatch.fail.prompt': 'فشل إرسال الأمر',
  'sessionsOverview.prBatch.pending.modelSwitch':
    'تغيير النموذج غير مؤكد؛ ربما تغيّر النموذج بالفعل ولم يُرسل الأمر',
  'sessionsOverview.prBatch.pending.prompt':
    'إرسال الأمر غير مؤكد؛ ربما تنفذ الجلسة هذا الأمر بالفعل',
};

export const OVERVIEW_PR_BATCH_MESSAGES_JA: Record<string, MessageEntry> = {
  'sessionsOverview.progress.prFailingVerification': '検証に失敗',
  'sessionsOverview.prSubFilter.label': 'PR のブロック要因',
  'sessionsOverview.prSubFilter.toggle': 'PR フィルター',
  'sessionsOverview.prSubFilter.all': 'すべての PR',
  'sessionsOverview.prSubFilter.conflict': '競合',
  'sessionsOverview.prSubFilter.failingCi': 'CI 失敗',
  'sessionsOverview.prSubFilter.failingVerification': '検証に失敗',
  'sessionsOverview.prSubFilter.review': 'レビューコメント',
  'sessionsOverview.prSubFilter.mergeReady': 'マージ可能',
  'sessionsOverview.prBatch.trigger': 'PR 指示を一括送信',
  'sessionsOverview.prBatch.title': 'PR 指示を一括送信',
  'sessionsOverview.prBatch.description':
    '選択したアイドル状態のセッションに、PR メンテナンス用のプロンプトを送信します。モデルの切り替え (任意) はこのセッションにのみ適用され、デフォルトモデルは変更されません。',
  'sessionsOverview.prBatch.templateLabel': 'プロンプトテンプレート',
  'sessionsOverview.prBatch.template.triple_fix': '3段階の完全修正',
  'sessionsOverview.prBatch.template.conflict': '競合を解決',
  'sessionsOverview.prBatch.template.ci_and_verify': 'CI と検証を修正',
  'sessionsOverview.prBatch.template.review_comments': 'レビューコメントに対応',
  'sessionsOverview.prBatch.template.custom': 'カスタム',
  'sessionsOverview.prBatch.promptLabel': 'プロンプトのプレビュー',
  'sessionsOverview.prBatch.promptPlaceholder':
    '対象の各セッションに送信する指示を入力…',
  'sessionsOverview.prBatch.modelLabel': '実行モデル (任意)',
  'sessionsOverview.prBatch.modelHint':
    'このセッションにのみ適用されます。デフォルトモデルは変更されません。',
  'sessionsOverview.prBatch.keepCurrentModel': '現在のセッションモデルを維持',
  'sessionsOverview.prBatch.sessionsLabel': (v) =>
    `対象セッション (${v?.['count'] ?? 0})`,
  'sessionsOverview.prBatch.summary': (v) =>
    `${v?.['total'] ?? 0} 件中 ${v?.['succeeded'] ?? 0} 件を送信、${v?.['failed'] ?? 0} 件が失敗${
      Number(v?.['pending'] ?? 0) > 0 ? `、${v?.['pending']} 件が未確認` : ''
    }`,
  'sessionsOverview.prBatch.confirm': (v) => `送信 (${v?.['count'] ?? 0})`,
  'sessionsOverview.prBatch.abort': '残りを停止',
  'sessionsOverview.prBatch.retryFailed': (v) =>
    `失敗分を再試行 (${v?.['count'] ?? 0})`,
  'sessionsOverview.prBatch.status.eligible': '送信可能',
  'sessionsOverview.prBatch.status.running': '送信中…',
  'sessionsOverview.prBatch.status.succeeded': '送信済み',
  'sessionsOverview.prBatch.status.failed': '失敗',
  'sessionsOverview.prBatch.status.pending': '未確認',
  'sessionsOverview.prBatch.status.aborted': '停止済み',
  'sessionsOverview.prBatch.skip.busy': 'スキップ: 使用中または入力待ち',
  'sessionsOverview.prBatch.skip.managed_only':
    'スキップ: ここでは利用できません',
  'sessionsOverview.prBatch.skip.no_owned_pr':
    'スキップ: このセッションが所有する PR がありません',
  'sessionsOverview.prBatch.skip.no_workspace': 'スキップ: ワークスペースなし',
  'sessionsOverview.prBatch.fail.modelSwitch':
    'モデルの切り替えに失敗したため、プロンプトは送信されませんでした',
  'sessionsOverview.prBatch.fail.prompt': 'プロンプトの送信に失敗しました',
  'sessionsOverview.prBatch.pending.modelSwitch':
    'モデルの切り替えを確認できません。モデルはすでに変更されている可能性があり、プロンプトは送信されていません',
  'sessionsOverview.prBatch.pending.prompt':
    'プロンプトの送信を確認できません。セッションがすでにこのプロンプトを実行している可能性があります',
};
