/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { arPlural, plural, ruPlural } from '../../utils/plural.js';

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const WORKSPACE_PRS_S3_MESSAGES_EN: Record<string, MessageEntry> = {
  'githubPrDetail.back': 'Back to list',
  'githubPrDetail.fullDiff': 'Full PR diff',
  'githubPrDetail.comparison': 'Upstream vs. downstream',
  'githubPrDetail.compareScope':
    'GitHub compares from the merge base. The diff may include other changes.',
  'githubPrDetail.pinned': 'Compare pinned SHAs',
  'githubPrDetail.latest': 'Compare latest heads',
  'githubPrDetail.stale':
    'Snapshot may be stale: head or recorded base differs.',
  'githubPrDetail.unknown': 'Not enough evidence to compare pinned SHAs.',
  'githubPrDetail.openOnGitHub': 'Open on GitHub',
  'githubPrDetail.state.open': 'Open',
  'githubPrDetail.state.draft': 'Draft',
  'githubPrDetail.state.merged': 'Merged',
  'githubPrDetail.state.closed': 'Closed',
  'githubPrDetail.checks.none': 'No checks',
  'githubPrDetail.files.heading': 'Changed files',
  'githubPrDetail.files.count': (v) => plural(v?.['count'], 'file'),
  'githubPrDetail.files.loading': 'Loading changed files…',
  'githubPrDetail.files.empty':
    'No changed files reported for this pull request.',
  'githubPrDetail.files.unavailable':
    'Changed files are unavailable for this workspace.',
  'githubPrDetail.files.error': 'Failed to load changed files.',
  'githubPrDetail.files.retry': 'Retry',
  'githubPrDetail.files.filterPlaceholder': 'Filter files by path…',
  'githubPrDetail.files.filterAria': 'Filter changed files by path',
  'githubPrDetail.files.filterClear': 'Clear file filter',
  'githubPrDetail.files.filterMatches': (v) =>
    `${v?.['shown'] ?? 0} of ${v?.['total'] ?? 0} shown`,
  'githubPrDetail.files.filterMatchesLoaded': (v) =>
    `${v?.['shown'] ?? 0} of ${v?.['total'] ?? 0} loaded shown`,
  'githubPrDetail.files.filterNoMatches':
    'No changed files match that path filter.',
  'githubPrDetail.files.filterNoMatchesLoaded':
    'No loaded changed files match that path filter.',
  'githubPrDetail.files.truncated': (v) => {
    const n = Number(v?.['count'] ?? 0);
    return `+${n} more ${n === 1 ? 'file' : 'files'} not shown — open on GitHub to view all`;
  },
  'githubPrDetail.files.statusAdded': 'Additions only',
  'githubPrDetail.files.statusDeleted': 'Deletions only',
  'githubPrDetail.files.statusModified': 'Modified',
  'githubPrDetail.files.statusNeutral': 'No line diff',
  'githubPrDetail.headSha': (v) => `Commit ${v?.['sha'] ?? ''}`,
  'gitPrCreate.newPrButton': 'New PR',
  'gitPrCreate.draftCheckbox': 'Create as draft',
  'gitPrCreate.submitDraft': 'Create draft',
  'gitPrCreate.draftCreated': (v) =>
    `Draft Pull Request #${v?.['number'] ?? ''} created`,
  'gitPrCreate.templateLoaded': 'Repository PR template loaded',
};
export const WORKSPACE_PRS_S3_MESSAGES_JA: Record<string, MessageEntry> = {
  'githubPrDetail.back': '一覧に戻る',
  'githubPrDetail.openOnGitHub': 'GitHub で開く',
  'githubPrDetail.fullDiff': 'PR 全体の差分',
  'githubPrDetail.comparison': '上流と下流の比較',
  'githubPrDetail.compareScope':
    'GitHub は共通の祖先から比較するため、他の変更も含まれる場合があります。',
  'githubPrDetail.pinned': '固定 SHA を比較',
  'githubPrDetail.latest': '最新のコミットを比較',
  'githubPrDetail.stale':
    '先頭または記録されたベースが異なるため、古い可能性があります。',
  'githubPrDetail.unknown': '固定 SHA で比較する情報が不足しています。',
  'githubPrDetail.state.open': '開く',
  'githubPrDetail.state.draft': '下書き',
  'githubPrDetail.state.merged': 'マージ済み',
  'githubPrDetail.state.closed': 'クローズ済み',
  'githubPrDetail.checks.none': 'チェックなし',
  'githubPrDetail.files.heading': '変更されたファイル',
  'githubPrDetail.files.count': (v) => `${v?.['count'] ?? 0} ファイル`,
  'githubPrDetail.files.loading': '変更されたファイルを読み込み中…',
  'githubPrDetail.files.empty':
    'このプルリクエストで報告された変更ファイルはありません。',
  'githubPrDetail.files.unavailable':
    'このワークスペースでは変更されたファイルを利用できません。',
  'githubPrDetail.files.error': '変更されたファイルの読み込みに失敗しました。',
  'githubPrDetail.files.retry': '再試行',
  'githubPrDetail.files.filterPlaceholder': 'ファイルをパスでフィルター…',
  'githubPrDetail.files.filterAria': '変更されたファイルをパスでフィルター',
  'githubPrDetail.files.filterClear': 'ファイルフィルターをクリア',
  'githubPrDetail.files.filterMatches': (v) =>
    `${v?.['shown'] ?? 0} / ${v?.['total'] ?? 0} 表示中`,
  'githubPrDetail.files.filterMatchesLoaded': (v) =>
    `${v?.['shown'] ?? 0} / ${v?.['total'] ?? 0} 件読み込み済みを表示中`,
  'githubPrDetail.files.filterNoMatches':
    'そのパスフィルターに一致する変更ファイルはありません。',
  'githubPrDetail.files.filterNoMatchesLoaded':
    '読み込まれた変更ファイルの中で、そのパスフィルターに一致するものはありません。',
  'githubPrDetail.files.truncated': (v) => {
    const n = Number(v?.['count'] ?? 0);
    return `さらに ${n} 件のファイルは非表示 — GitHub で開いてすべて表示`;
  },
  'githubPrDetail.files.statusAdded': '追加のみ',
  'githubPrDetail.files.statusDeleted': '削除のみ',
  'githubPrDetail.files.statusModified': '変更済み',
  'githubPrDetail.files.statusNeutral': '行差分なし',
  'githubPrDetail.headSha': (v) => `コミット ${v?.['sha'] ?? ''}`,
  'gitPrCreate.newPrButton': '新しいPR',
  'gitPrCreate.draftCheckbox': '下書きとして作成',
  'gitPrCreate.submitDraft': '下書きを作成',
  'gitPrCreate.draftCreated': (v) =>
    `ドラフトプルリクエスト #${v?.['number'] ?? ''} を作成しました`,
  'gitPrCreate.templateLoaded': 'リポジトリの PR テンプレートを読み込みました',
};

export const WORKSPACE_PRS_S3_MESSAGES_ZH: Record<string, MessageEntry> = {
  'githubPrDetail.back': '返回列表',
  'githubPrDetail.openOnGitHub': '在 GitHub 打开',
  'githubPrDetail.fullDiff': '完整 PR 差异',
  'githubPrDetail.comparison': '上下游对比',
  'githubPrDetail.compareScope':
    'GitHub 从共同祖先开始比较，结果可能包含其他变更。',
  'githubPrDetail.pinned': '比较固定 SHA',
  'githubPrDetail.latest': '比较最新提交',
  'githubPrDetail.stale': '快照可能已过期：最新提交或记录的基线不一致。',
  'githubPrDetail.unknown': '证据不足，无法按固定 SHA 比较。',
  'githubPrDetail.state.open': '开放',
  'githubPrDetail.state.draft': '草稿',
  'githubPrDetail.state.merged': '已合并',
  'githubPrDetail.state.closed': '已关闭',
  'githubPrDetail.checks.none': '无检查',
  'githubPrDetail.files.heading': '改动文件',
  'githubPrDetail.files.count': (v) => `${v?.['count'] ?? 0} 个文件`,
  'githubPrDetail.files.loading': '正在加载改动文件…',
  'githubPrDetail.files.empty': '此拉取请求未报告改动文件。',
  'githubPrDetail.files.unavailable': '此工作区无法读取改动文件。',
  'githubPrDetail.files.error': '加载改动文件失败。',
  'githubPrDetail.files.retry': '重试',
  'githubPrDetail.files.filterPlaceholder': '按路径筛选文件…',
  'githubPrDetail.files.filterAria': '按路径筛选改动文件',
  'githubPrDetail.files.filterClear': '清空文件筛选',
  'githubPrDetail.files.filterMatches': (v) =>
    `显示 ${v?.['shown'] ?? 0} / ${v?.['total'] ?? 0}`,
  'githubPrDetail.files.filterMatchesLoaded': (v) =>
    `显示 ${v?.['shown'] ?? 0} / ${v?.['total'] ?? 0} 个已加载文件`,
  'githubPrDetail.files.filterNoMatches': '没有符合该路径筛选的改动文件。',
  'githubPrDetail.files.filterNoMatchesLoaded':
    '已加载的改动文件中没有符合该路径筛选的文件。',
  'githubPrDetail.files.truncated': (v) =>
    `另有 ${v?.['count'] ?? 0} 个改动文件未显示——可在 GitHub 查看全部`,
  'githubPrDetail.files.statusAdded': '仅新增行',
  'githubPrDetail.files.statusDeleted': '仅删除行',
  'githubPrDetail.files.statusModified': '已修改',
  'githubPrDetail.files.statusNeutral': '无行级差异',
  'githubPrDetail.headSha': (v) => `提交 ${v?.['sha'] ?? ''}`,
  'gitPrCreate.newPrButton': '新建 PR',
  'gitPrCreate.draftCheckbox': '创建为草稿 PR',
  'gitPrCreate.submitDraft': '创建草稿',
  'gitPrCreate.draftCreated': (v) => `已创建草稿 PR #${v?.['number'] ?? ''}`,
  'gitPrCreate.templateLoaded': '已加载仓库 PR 模板',
};

export const WORKSPACE_PRS_S3_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'githubPrDetail.back': '返回清單',
  'githubPrDetail.openOnGitHub': '在 GitHub 開啟',
  'githubPrDetail.fullDiff': '完整 PR 差異',
  'githubPrDetail.comparison': '上下游比較',
  'githubPrDetail.compareScope':
    'GitHub 從共同祖先開始比較，結果可能包含其他變更。',
  'githubPrDetail.pinned': '比較固定 SHA',
  'githubPrDetail.latest': '比較最新提交',
  'githubPrDetail.stale': '快照可能已過期：最新提交或記錄的基準不一致。',
  'githubPrDetail.unknown': '證據不足，無法按固定 SHA 比較。',
  'githubPrDetail.state.open': '開啟中',
  'githubPrDetail.state.draft': '草稿',
  'githubPrDetail.state.merged': '已合併',
  'githubPrDetail.state.closed': '已關閉',
  'githubPrDetail.checks.none': '無檢查',
  'githubPrDetail.files.heading': '變更檔案',
  'githubPrDetail.files.count': (v) => `${v?.['count'] ?? 0} 個檔案`,
  'githubPrDetail.files.loading': '正在載入變更檔案…',
  'githubPrDetail.files.empty': '此拉取請求未回報變更檔案。',
  'githubPrDetail.files.unavailable': '此工作區無法讀取變更檔案。',
  'githubPrDetail.files.error': '載入變更檔案失敗。',
  'githubPrDetail.files.retry': '重試',
  'githubPrDetail.files.filterPlaceholder': '依路徑篩選檔案…',
  'githubPrDetail.files.filterAria': '依路徑篩選變更檔案',
  'githubPrDetail.files.filterClear': '清除檔案篩選',
  'githubPrDetail.files.filterMatches': (v) =>
    `顯示 ${v?.['shown'] ?? 0} / ${v?.['total'] ?? 0}`,
  'githubPrDetail.files.filterMatchesLoaded': (v) =>
    `顯示 ${v?.['shown'] ?? 0} / ${v?.['total'] ?? 0} 個已載入檔案`,
  'githubPrDetail.files.filterNoMatches': '沒有符合該路徑篩選的變更檔案。',
  'githubPrDetail.files.filterNoMatchesLoaded':
    '已載入的變更檔案中沒有符合該路徑篩選的檔案。',
  'githubPrDetail.files.truncated': (v) =>
    `另有 ${v?.['count'] ?? 0} 個變更檔案未顯示——可在 GitHub 檢視全部`,
  'githubPrDetail.files.statusAdded': '僅新增行',
  'githubPrDetail.files.statusDeleted': '僅刪除行',
  'githubPrDetail.files.statusModified': '已修改',
  'githubPrDetail.files.statusNeutral': '無行級差異',
  'githubPrDetail.headSha': (v) => `提交 ${v?.['sha'] ?? ''}`,
  'gitPrCreate.newPrButton': '新增 PR',
  'gitPrCreate.draftCheckbox': '建立為草稿 PR',
  'gitPrCreate.submitDraft': '建立草稿',
  'gitPrCreate.draftCreated': (v) => `已建立草稿 PR #${v?.['number'] ?? ''}`,
  'gitPrCreate.templateLoaded': '已載入儲存庫 PR 範本',
};

export const WORKSPACE_PRS_S3_MESSAGES_RU: Record<string, MessageEntry> = {
  'githubPrDetail.back': 'К списку',
  'githubPrDetail.openOnGitHub': 'Открыть на GitHub',
  'githubPrDetail.fullDiff': 'Все изменения PR',
  'githubPrDetail.comparison': 'Сравнение исходного и зависимого PR',
  'githubPrDetail.compareScope':
    'GitHub сравнивает с общим предком. В разницу могут попасть и другие изменения.',
  'githubPrDetail.pinned': 'Сравнить по SHA',
  'githubPrDetail.latest': 'Сравнить последние коммиты',
  'githubPrDetail.stale':
    'Снимок мог устареть: отличается последний коммит или исходная база.',
  'githubPrDetail.unknown': 'Недостаточно данных для сравнения по SHA.',
  'githubPrDetail.state.open': 'Открыт',
  'githubPrDetail.state.draft': 'Черновик',
  'githubPrDetail.state.merged': 'Слит',
  'githubPrDetail.state.closed': 'Закрыт',
  'githubPrDetail.checks.none': 'Нет проверок',
  'githubPrDetail.files.heading': 'Изменённые файлы',
  'githubPrDetail.files.count': (v) => {
    const n = Number(v?.['count'] ?? 0);
    return `${n} ${ruPlural(n, 'файл', 'файла', 'файлов')}`;
  },
  'githubPrDetail.files.loading': 'Загрузка изменённых файлов…',
  'githubPrDetail.files.empty':
    'Для этого pull request не найдено изменённых файлов.',
  'githubPrDetail.files.unavailable':
    'Изменённые файлы недоступны для этой рабочей области.',
  'githubPrDetail.files.error': 'Не удалось загрузить изменённые файлы.',
  'githubPrDetail.files.retry': 'Повторить',
  'githubPrDetail.files.filterPlaceholder': 'Фильтр файлов по пути…',
  'githubPrDetail.files.filterAria': 'Фильтровать изменённые файлы по пути',
  'githubPrDetail.files.filterClear': 'Сбросить фильтр файлов',
  'githubPrDetail.files.filterMatches': (v) =>
    `Показано ${v?.['shown'] ?? 0} из ${v?.['total'] ?? 0}`,
  'githubPrDetail.files.filterMatchesLoaded': (v) =>
    `Показано ${v?.['shown'] ?? 0} из ${v?.['total'] ?? 0} загруженных`,
  'githubPrDetail.files.filterNoMatches':
    'Нет изменённых файлов, подходящих под фильтр.',
  'githubPrDetail.files.filterNoMatchesLoaded':
    'Среди загруженных изменённых файлов совпадений нет.',
  'githubPrDetail.files.truncated': (v) => {
    const n = Number(v?.['count'] ?? 0);
    const predicate = ruPlural(n, 'Скрыт ещё', 'Скрыты ещё', 'Скрыто ещё');
    return `${predicate} ${n} ${ruPlural(n, 'файл', 'файла', 'файлов')} — откройте на GitHub`;
  },
  'githubPrDetail.files.statusAdded': 'Только добавления',
  'githubPrDetail.files.statusDeleted': 'Только удаления',
  'githubPrDetail.files.statusModified': 'Изменён',
  'githubPrDetail.files.statusNeutral': 'Без строчного diff',
  'githubPrDetail.headSha': (v) => `Коммит ${v?.['sha'] ?? ''}`,
  'gitPrCreate.newPrButton': 'Новый PR',
  'gitPrCreate.draftCheckbox': 'Создать как черновик',
  'gitPrCreate.submitDraft': 'Создать черновик',
  'gitPrCreate.draftCreated': (v) =>
    `Черновик PR #${v?.['number'] ?? ''} создан`,
  'gitPrCreate.templateLoaded': 'Загружен шаблон PR репозитория',
};

export const WORKSPACE_PRS_S3_MESSAGES_AR: Record<string, MessageEntry> = {
  'githubPrDetail.back': 'العودة إلى القائمة',
  'githubPrDetail.openOnGitHub': 'فتح على GitHub',
  'githubPrDetail.fullDiff': 'كامل تغييرات الطلب',
  'githubPrDetail.comparison': 'مقارنة الطلب الأصلي بالطلب التابع',
  'githubPrDetail.compareScope':
    'يبدأ GitHub المقارنة من السلف المشترك، وقد تشمل النتيجة تغييرات أخرى.',
  'githubPrDetail.pinned': 'مقارنة معرّفات SHA المثبتة',
  'githubPrDetail.latest': 'مقارنة أحدث التغييرات',
  'githubPrDetail.stale':
    'قد تكون اللقطة قديمة لاختلاف الرأس أو القاعدة المسجّلة.',
  'githubPrDetail.unknown': 'لا تتوفر أدلة كافية للمقارنة بمعرّفات SHA مثبتة.',
  'githubPrDetail.state.open': 'مفتوح',
  'githubPrDetail.state.draft': 'مسودة',
  'githubPrDetail.state.merged': 'مدمج',
  'githubPrDetail.state.closed': 'مغلق',
  'githubPrDetail.checks.none': 'لا توجد فحوصات',
  'githubPrDetail.files.heading': 'الملفات المعدّلة',
  'githubPrDetail.files.count': (v) => {
    const n = Number(v?.['count'] ?? 0);
    return arPlural(
      n,
      '0 ملفات',
      'ملف واحد',
      'ملفان',
      `${n} ملفات`,
      `${n} ملفاً`,
      `${n} ملف`,
    );
  },
  'githubPrDetail.files.loading': 'جارٍ تحميل الملفات المعدّلة…',
  'githubPrDetail.files.empty':
    'لم يتم الإبلاغ عن ملفات معدّلة لطلب السحب هذا.',
  'githubPrDetail.files.unavailable':
    'الملفات المعدّلة غير متاحة لمساحة العمل هذه.',
  'githubPrDetail.files.error': 'تعذّر تحميل الملفات المعدّلة.',
  'githubPrDetail.files.retry': 'إعادة المحاولة',
  'githubPrDetail.files.filterPlaceholder': 'تصفية الملفات حسب المسار…',
  'githubPrDetail.files.filterAria': 'تصفية الملفات المعدّلة حسب المسار',
  'githubPrDetail.files.filterClear': 'مسح تصفية الملفات',
  'githubPrDetail.files.filterMatches': (v) =>
    `عرض ${v?.['shown'] ?? 0} من ${v?.['total'] ?? 0}`,
  'githubPrDetail.files.filterMatchesLoaded': (v) =>
    `عرض ${v?.['shown'] ?? 0} من ${v?.['total'] ?? 0} محمّل`,
  'githubPrDetail.files.filterNoMatches':
    'لا توجد ملفات معدّلة تطابق هذا المرشح.',
  'githubPrDetail.files.filterNoMatchesLoaded':
    'لا توجد ملفات معدّلة محمّلة تطابق هذا المرشح.',
  'githubPrDetail.files.truncated': (v) => {
    const n = Number(v?.['count'] ?? 0);
    const label = arPlural(
      n,
      '0 ملفات إضافية',
      'ملف واحد إضافي',
      'ملفان إضافيان',
      `${n} ملفات إضافية`,
      `${n} ملفاً إضافياً`,
      `${n} ملف إضافي`,
    );
    return `${label} غير معروض — افتح على GitHub لعرض الكل`;
  },
  'githubPrDetail.files.statusAdded': 'إضافات فقط',
  'githubPrDetail.files.statusDeleted': 'حذف فقط',
  'githubPrDetail.files.statusModified': 'معدّل',
  'githubPrDetail.files.statusNeutral': 'بدون فرق سطري',
  'githubPrDetail.headSha': (v) => `الالتزام ${v?.['sha'] ?? ''}`,
  'gitPrCreate.newPrButton': 'طلب سحب جديد',
  'gitPrCreate.draftCheckbox': 'إنشاء كمسودة',
  'gitPrCreate.submitDraft': 'إنشاء مسودة',
  'gitPrCreate.draftCreated': (v) =>
    `تم إنشاء مسودة طلب السحب #${v?.['number'] ?? ''}`,
  'gitPrCreate.templateLoaded': 'تم تحميل قالب طلب السحب للمستودع',
};
