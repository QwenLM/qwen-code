/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { arPlural, plural, ruPlural } from '../../utils/plural.js';

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const SPREADSHEET_MESSAGES_EN: Record<string, MessageEntry> = {
  'spreadsheet.inspectorLabel': 'Cell details',
  'spreadsheet.formulaBarPlaceholder':
    'Select a cell to inspect its value or formula',
  'spreadsheet.cellAddress': (v) => `Cell ${v?.['address'] ?? ''}`,
  'spreadsheet.formulaLabel': 'Formula',
  'spreadsheet.valueLabel': 'Value',
  'spreadsheet.emptyCell': 'Empty cell',
  'spreadsheet.copyValue': 'Copy value',
  'spreadsheet.copyFormula': 'Copy formula',
  'spreadsheet.copied': 'Copied',
  'spreadsheet.expandCell': 'Expand cell',
  'spreadsheet.cellDetailTitle': (v) => `Cell ${v?.['address'] ?? ''}`,
  'spreadsheet.resizeColumn': (v) => `Resize column ${v?.['column'] ?? ''}`,
  'spreadsheet.clearSelection': 'Clear selection',
  'csv.viewMode': 'View mode',
  'csv.viewTable': 'Table',
  'csv.viewSource': 'Source',
  'csv.firstRowHeader': 'Header row',
  'csv.searchPlaceholder': 'Filter rows…',
  'csv.clearSearch': 'Clear filter',
  'csv.copyTable': 'Copy table',
  'csv.searchPreview': 'Filter preview…',
  'csv.copyPreview': 'Copy preview',
  'csv.previewCopied': 'Preview copied',
  'csv.previewCount': (v) =>
    `Preview: ${v?.['matched'] === undefined ? '' : `${v['matched']} / `}${plural(v?.['count'], 'row')} · ${plural(v?.['columns'], 'column')}`,
  'csv.noPreviewMatches': 'No matching rows in the preview.',
  'csv.previewWithHeader':
    'The header is copied with preview results, not counted or filtered.',
  'csv.previewWithoutHeader':
    'The first row is data. Only preview results are copied.',
  'spreadsheet.previewRange': (v) =>
    `Showing only ${v?.['range']} on this sheet. Formulas are not recalculated.`,
  'csv.rowCount': (v) => plural(v?.['count'], 'row'),
  'csv.filteredRowCount': (v) =>
    `${v?.['matched'] ?? 0} / ${plural(v?.['total'], 'row')}`,
  'csv.noMatches': 'No rows match the current filter.',
  'csv.empty': 'This file is empty.',
  'csv.tooLarge':
    'Table preview supports CSV/TSV files up to 10 MiB. Download the original to open it.',
  'csv.sourceTooLarge':
    'Source view supports files up to 4 MiB. Stay in Table view or download the original.',
  'csv.truncatedCells': (v) =>
    `Rows omitted (limit: ${v?.['cells'] ?? 0} cells). Download the original for all data.`,
  'csv.truncatedColumns': (v) =>
    `Columns omitted (limit: ${v?.['columns'] ?? 0} columns). Download the original for all data.`,
  'csv.truncatedRows': (v) =>
    `Rows omitted (limit: ${v?.['rows'] ?? 0} rows). Download the original for all data.`,
  'csv.sortColumn': (v) => `Sort by ${v?.['column'] ?? ''}`,
  'csv.tableRegion': (v) => `Table preview of ${v?.['name'] ?? ''}`,
};
export const SPREADSHEET_MESSAGES_JA: Record<string, MessageEntry> = {
  'spreadsheet.inspectorLabel': 'セルの詳細',
  'spreadsheet.formulaBarPlaceholder': 'セルを選択して値や数式を確認',
  'spreadsheet.cellAddress': (v) => `セル ${v?.['address'] ?? ''}`,
  'spreadsheet.formulaLabel': '数式',
  'spreadsheet.valueLabel': '値',
  'spreadsheet.emptyCell': '空のセル',
  'spreadsheet.copyValue': '値をコピー',
  'spreadsheet.copyFormula': '数式をコピー',
  'spreadsheet.copied': 'コピーしました',
  'spreadsheet.expandCell': 'セルを展開',
  'spreadsheet.cellDetailTitle': (v) => `セル ${v?.['address'] ?? ''}`,
  'spreadsheet.resizeColumn': (v) => `列のサイズ変更 ${v?.['column'] ?? ''}`,
  'spreadsheet.clearSelection': '選択をクリア',
  'csv.viewMode': '表示モード',
  'csv.viewTable': 'テーブル',
  'csv.viewSource': 'ソース',
  'csv.firstRowHeader': 'ヘッダー行',
  'csv.searchPlaceholder': '行を絞り込む…',
  'csv.clearSearch': 'フィルターをクリア',
  'csv.copyTable': '表をコピー',
  'csv.searchPreview': 'プレビューを絞り込む…',
  'csv.copyPreview': 'プレビューをコピー',
  'csv.previewCopied': 'プレビューをコピーしました',
  'csv.previewCount': (v) =>
    `プレビュー: ${v?.['matched'] === undefined ? '' : `${v['matched']} / `}${v?.['count'] ?? 0} 行 · ${v?.['columns'] ?? 0} 列`,
  'csv.noPreviewMatches': 'プレビュー内に一致する行はありません。',
  'csv.previewWithHeader':
    'ヘッダー行は行数と絞り込みの対象外ですが、プレビュー結果と一緒にコピーされます。',
  'csv.previewWithoutHeader':
    '先頭行もデータです。プレビュー結果のみコピーされます。',
  'spreadsheet.previewRange': (v) =>
    `このシートでは ${v?.['range']} のみ表示します。数式は再計算されません。`,
  'csv.rowCount': (v) => `${v?.['count'] ?? 0} 行`,
  'csv.filteredRowCount': (v) =>
    `${v?.['matched'] ?? 0} / ${`${v?.['total'] ?? 0} 行`}`,
  'csv.noMatches': '現在のフィルターに一致する行はありません。',
  'csv.empty': 'このファイルは空です。',
  'csv.tooLarge':
    'テーブルプレビューは 10 MiB までの CSV/TSV ファイルに対応しています。開くには元のファイルをダウンロードしてください。',
  'csv.sourceTooLarge':
    'ソースビューは 4 MiB までのファイルに対応しています。テーブルビューのままにするか、元のファイルをダウンロードしてください。',
  'csv.truncatedCells': (v) =>
    `一部の行を省略しています（上限 ${v?.['cells'] ?? 0} セル）。全データは元のファイルをダウンロードして確認してください。`,
  'csv.truncatedColumns': (v) =>
    `一部の列を省略しています（上限 ${v?.['columns'] ?? 0} 列）。全データは元のファイルをダウンロードして確認してください。`,
  'csv.truncatedRows': (v) =>
    `一部の行を省略しています（上限 ${v?.['rows'] ?? 0} 行）。全データは元のファイルをダウンロードして確認してください。`,
  'csv.sortColumn': (v) => `並べ替え基準 ${v?.['column'] ?? ''}`,
  'csv.tableRegion': (v) => `テーブルプレビュー: ${v?.['name'] ?? ''}`,
};

export const SPREADSHEET_MESSAGES_ZH: Record<string, MessageEntry> = {
  'spreadsheet.inspectorLabel': '单元格详情',
  'spreadsheet.formulaBarPlaceholder': '点击单元格查看完整内容或公式',
  'spreadsheet.cellAddress': (v) => `单元格 ${v?.['address'] ?? ''}`,
  'spreadsheet.formulaLabel': '公式',
  'spreadsheet.valueLabel': '值',
  'spreadsheet.emptyCell': '空单元格',
  'spreadsheet.copyValue': '复制值',
  'spreadsheet.copyFormula': '复制公式',
  'spreadsheet.copied': '已复制',
  'spreadsheet.expandCell': '查看完整内容',
  'spreadsheet.cellDetailTitle': (v) => `单元格 ${v?.['address'] ?? ''}`,
  'spreadsheet.resizeColumn': (v) => `调整列 ${v?.['column'] ?? ''} 宽度`,
  'spreadsheet.clearSelection': '取消选中',
  'csv.viewMode': '视图模式',
  'csv.viewTable': '表格',
  'csv.viewSource': '源码',
  'csv.firstRowHeader': '首行作表头',
  'csv.searchPlaceholder': '搜索表格内容…',
  'csv.clearSearch': '清除搜索',
  'csv.copyTable': '复制表格',
  'csv.searchPreview': '筛选预览数据…',
  'csv.copyPreview': '复制预览结果',
  'csv.previewCopied': '已复制预览结果',
  'csv.previewCount': (v) =>
    `预览${v?.['matched'] === undefined ? '' : `内匹配 ${v['matched']} /`} ${v?.['count'] ?? 0} 行 · ${v?.['columns'] ?? 0} 列`,
  'csv.noPreviewMatches': '预览范围内没有匹配的行。',
  'csv.previewWithHeader':
    '表头不计入行数、不参与筛选，复制预览结果时包含表头。',
  'csv.previewWithoutHeader': '首行作为数据，复制仅限预览结果。',
  'spreadsheet.previewRange': (v) =>
    `当前工作表仅显示 ${v?.['range']}，预览不重算公式。`,
  'csv.rowCount': (v) => `共 ${v?.['count'] ?? 0} 行`,
  'csv.filteredRowCount': (v) =>
    `匹配 ${v?.['matched'] ?? 0} / ${v?.['total'] ?? 0} 行`,
  'csv.noMatches': '没有匹配当前搜索条件的行。',
  'csv.empty': '该文件为空。',
  'csv.tooLarge': '表格预览支持最大 10 MiB 的 CSV/TSV 文件，请下载原文件查看。',
  'csv.sourceTooLarge':
    '源码视图支持最大 4 MiB 的文件，请留在表格视图或下载原文件查看。',
  'csv.truncatedCells': (v) =>
    `部分行未显示（预览上限为 ${v?.['cells'] ?? 0} 个单元格）。请下载原文件查看完整数据。`,
  'csv.truncatedColumns': (v) =>
    `部分列未显示（预览上限为 ${v?.['columns'] ?? 0} 列）。请下载原文件查看完整数据。`,
  'csv.truncatedRows': (v) =>
    `部分行未显示（预览上限为 ${v?.['rows'] ?? 0} 行）。请下载原文件查看完整数据。`,
  'csv.sortColumn': (v) => `按 ${v?.['column'] ?? ''} 排序`,
  'csv.tableRegion': (v) => `${v?.['name'] ?? ''} 表格预览`,
};

export const SPREADSHEET_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'spreadsheet.inspectorLabel': '儲存格詳情',
  'spreadsheet.formulaBarPlaceholder': '點擊儲存格檢視完整內容或公式',
  'spreadsheet.cellAddress': (v) => `儲存格 ${v?.['address'] ?? ''}`,
  'spreadsheet.formulaLabel': '公式',
  'spreadsheet.valueLabel': '值',
  'spreadsheet.emptyCell': '空儲存格',
  'spreadsheet.copyValue': '複製值',
  'spreadsheet.copyFormula': '複製公式',
  'spreadsheet.copied': '已複製',
  'spreadsheet.expandCell': '檢視完整內容',
  'spreadsheet.cellDetailTitle': (v) => `儲存格 ${v?.['address'] ?? ''}`,
  'spreadsheet.resizeColumn': (v) => `調整欄 ${v?.['column'] ?? ''} 寬度`,
  'spreadsheet.clearSelection': '取消選取',
  'csv.viewMode': '檢視模式',
  'csv.viewTable': '表格',
  'csv.viewSource': '原始碼',
  'csv.firstRowHeader': '首列作表頭',
  'csv.searchPlaceholder': '搜尋表格內容…',
  'csv.clearSearch': '清除搜尋',
  'csv.copyTable': '複製表格',
  'csv.searchPreview': '篩選預覽資料…',
  'csv.copyPreview': '複製預覽結果',
  'csv.previewCopied': '已複製預覽結果',
  'csv.previewCount': (v) =>
    `預覽${v?.['matched'] === undefined ? '' : `內符合 ${v['matched']} /`} ${v?.['count'] ?? 0} 列 · ${v?.['columns'] ?? 0} 欄`,
  'csv.noPreviewMatches': '預覽範圍內沒有符合條件的列。',
  'csv.previewWithHeader':
    '表頭不計入列數、不參與篩選，複製預覽結果時包含表頭。',
  'csv.previewWithoutHeader': '首列視為資料，僅複製預覽結果。',
  'spreadsheet.previewRange': (v) =>
    `目前工作表僅顯示 ${v?.['range']}，預覽不會重新計算公式。`,
  'csv.rowCount': (v) => `共 ${v?.['count'] ?? 0} 列`,
  'csv.filteredRowCount': (v) =>
    `符合 ${v?.['matched'] ?? 0} / ${v?.['total'] ?? 0} 列`,
  'csv.noMatches': '沒有符合當前搜尋條件的列。',
  'csv.empty': '該檔案為空。',
  'csv.tooLarge': '表格預覽支援最大 10 MiB 的 CSV/TSV 檔案，請下載原檔案檢視。',
  'csv.sourceTooLarge':
    '原始碼檢視支援最大 4 MiB 的檔案，請留在表格檢視或下載原檔案檢視。',
  'csv.truncatedCells': (v) =>
    `部分列未顯示（預覽上限為 ${v?.['cells'] ?? 0} 個儲存格）。請下載原檔案檢視完整資料。`,
  'csv.truncatedColumns': (v) =>
    `部分欄未顯示（預覽上限為 ${v?.['columns'] ?? 0} 欄）。請下載原檔案檢視完整資料。`,
  'csv.truncatedRows': (v) =>
    `部分列未顯示（預覽上限為 ${v?.['rows'] ?? 0} 列）。請下載原檔案檢視完整資料。`,
  'csv.sortColumn': (v) => `依 ${v?.['column'] ?? ''} 排序`,
  'csv.tableRegion': (v) => `${v?.['name'] ?? ''} 表格預覽`,
};

export const SPREADSHEET_MESSAGES_RU: Record<string, MessageEntry> = {
  'spreadsheet.inspectorLabel': 'Сведения о ячейке',
  'spreadsheet.formulaBarPlaceholder':
    'Выберите ячейку, чтобы посмотреть значение или формулу',
  'spreadsheet.cellAddress': (v) => `Ячейка ${v?.['address'] ?? ''}`,
  'spreadsheet.formulaLabel': 'Формула',
  'spreadsheet.valueLabel': 'Значение',
  'spreadsheet.emptyCell': 'Пустая ячейка',
  'spreadsheet.copyValue': 'Копировать значение',
  'spreadsheet.copyFormula': 'Копировать формулу',
  'spreadsheet.copied': 'Скопировано',
  'spreadsheet.expandCell': 'Развернуть ячейку',
  'spreadsheet.cellDetailTitle': (v) => `Ячейка ${v?.['address'] ?? ''}`,
  'spreadsheet.resizeColumn': (v) =>
    `Изменить ширину столбца ${v?.['column'] ?? ''}`,
  'spreadsheet.clearSelection': 'Снять выделение',
  'csv.viewMode': 'Режим просмотра',
  'csv.viewTable': 'Таблица',
  'csv.viewSource': 'Исходный код',
  'csv.firstRowHeader': 'Первая строка — заголовок',
  'csv.searchPlaceholder': 'Фильтр строк…',
  'csv.clearSearch': 'Очистить фильтр',
  'csv.copyTable': 'Копировать таблицу',
  'csv.searchPreview': 'Фильтр превью…',
  'csv.copyPreview': 'Копировать превью',
  'csv.previewCopied': 'Превью скопировано',
  'csv.previewCount': (v) =>
    `В превью: ${v?.['matched'] === undefined ? '' : `${v['matched']} / `}${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'строка', 'строки', 'строк')} · ${v?.['columns'] ?? 0} ${ruPlural(v?.['columns'], 'столбец', 'столбца', 'столбцов')}`,
  'csv.noPreviewMatches': 'В превью нет строк, соответствующих фильтру.',
  'csv.previewWithHeader':
    'Заголовок не участвует в подсчёте и фильтрации, но копируется вместе с результатами превью.',
  'csv.previewWithoutHeader':
    'Первая строка содержит данные. Копируются только результаты превью.',
  'spreadsheet.previewRange': (v) =>
    `На этом листе показан только диапазон ${v?.['range']}. Формулы не пересчитываются.`,
  'csv.rowCount': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'строка', 'строки', 'строк')}`,
  'csv.filteredRowCount': (v) =>
    `Найдено ${v?.['matched'] ?? 0} из ${v?.['total'] ?? 0}`,
  'csv.noMatches': 'Нет строк, соответствующих фильтру.',
  'csv.empty': 'Этот файл пуст.',
  'csv.tooLarge':
    'Предпросмотр таблиц поддерживает файлы CSV/TSV до 10 MiB. Скачайте оригинал, чтобы открыть его.',
  'csv.sourceTooLarge':
    'Просмотр исходного кода поддерживает файлы до 4 MiB. Оставайтесь в табличном виде или скачайте оригинал.',
  'csv.truncatedCells': (v) =>
    `Часть строк не показана (лимит: ${v?.['cells'] ?? 0} ячеек). Скачайте оригинал для просмотра всех данных.`,
  'csv.truncatedColumns': (v) =>
    `Часть столбцов не показана (лимит: ${v?.['columns'] ?? 0} столбцов). Скачайте оригинал для просмотра всех данных.`,
  'csv.truncatedRows': (v) =>
    `Часть строк не показана (лимит: ${v?.['rows'] ?? 0} строк). Скачайте оригинал для просмотра всех данных.`,
  'csv.sortColumn': (v) => `Сортировать по «${v?.['column'] ?? ''}»`,
  'csv.tableRegion': (v) => `Табличный предпросмотр ${v?.['name'] ?? ''}`,
};

export const SPREADSHEET_MESSAGES_AR: Record<string, MessageEntry> = {
  'spreadsheet.inspectorLabel': 'تفاصيل الخلية',
  'spreadsheet.formulaBarPlaceholder': 'اختر خلية لعرض قيمتها أو صيغتها',
  'spreadsheet.cellAddress': (v) => `الخلية ${v?.['address'] ?? ''}`,
  'spreadsheet.formulaLabel': 'الصيغة',
  'spreadsheet.valueLabel': 'القيمة',
  'spreadsheet.emptyCell': 'خلية فارغة',
  'spreadsheet.copyValue': 'نسخ القيمة',
  'spreadsheet.copyFormula': 'نسخ الصيغة',
  'spreadsheet.copied': 'تم النسخ',
  'spreadsheet.expandCell': 'توسيع الخلية',
  'spreadsheet.cellDetailTitle': (v) => `الخلية ${v?.['address'] ?? ''}`,
  'spreadsheet.resizeColumn': (v) => `تغيير عرض العمود ${v?.['column'] ?? ''}`,
  'spreadsheet.clearSelection': 'مسح التحديد',
  'csv.viewMode': 'وضع العرض',
  'csv.viewTable': 'جدول',
  'csv.viewSource': 'المصدر',
  'csv.firstRowHeader': 'الصف الأول كعنوان',
  'csv.searchPlaceholder': 'تصفية الصفوف…',
  'csv.clearSearch': 'مسح التصفية',
  'csv.copyTable': 'نسخ الجدول',
  'csv.searchPreview': 'تصفية المعاينة…',
  'csv.copyPreview': 'نسخ المعاينة',
  'csv.previewCopied': 'تم نسخ المعاينة',
  'csv.previewCount': (v) =>
    `المعاينة: ${v?.['matched'] === undefined ? '' : `${v['matched']} من `}${v?.['count'] ?? 0} ${arPlural(v?.['count'], 'صف', 'صف', 'صفان', 'صفوف', 'صفًا', 'صف')} · ${v?.['columns'] ?? 0} ${arPlural(v?.['columns'], 'عمود', 'عمود', 'عمودان', 'أعمدة', 'عمودًا', 'عمود')}`,
  'csv.noPreviewMatches': 'لا توجد صفوف مطابقة في المعاينة.',
  'csv.previewWithHeader':
    'لا يدخل صف العناوين في العدد أو التصفية، لكنه يُنسخ مع نتائج المعاينة.',
  'csv.previewWithoutHeader':
    'الصف الأول من البيانات. تُنسخ نتائج المعاينة فقط.',
  'spreadsheet.previewRange': (v) =>
    `يظهر النطاق ${v?.['range']} فقط من هذه الورقة. لا يُعاد حساب الصيغ.`,
  'csv.rowCount': (v) =>
    `${v?.['count'] ?? 0} ${arPlural(v?.['count'], 'صف', 'صف', 'صفان', 'صفوف', 'صفًا', 'صف')}`,
  'csv.filteredRowCount': (v) =>
    `${v?.['matched'] ?? 0} / ${v?.['total'] ?? 0} ${arPlural(v?.['total'], 'صف', 'صف', 'صفان', 'صفوف', 'صفًا', 'صف')}`,
  'csv.noMatches': 'لا توجد صفوف تطابق التصفية الحالية.',
  'csv.empty': 'هذا الملف فارغ.',
  'csv.tooLarge':
    'تدعم معاينة الجدول ملفات CSV/TSV حتى 10 MiB. نزّل الملف الأصلي لفتحه.',
  'csv.sourceTooLarge':
    'يدعم عرض المصدر ملفات حتى 4 MiB. ابقَ في عرض الجدول أو نزّل الملف الأصلي.',
  'csv.truncatedCells': (v) =>
    `لم تُعرض بعض الصفوف (الحد: ${v?.['cells'] ?? 0} خلية). نزّل الملف الأصلي لعرض كل البيانات.`,
  'csv.truncatedColumns': (v) =>
    `لم تُعرض بعض الأعمدة (الحد: ${v?.['columns'] ?? 0} عمود). نزّل الملف الأصلي لعرض كل البيانات.`,
  'csv.truncatedRows': (v) =>
    `لم تُعرض بعض الصفوف (الحد: ${v?.['rows'] ?? 0} صف). نزّل الملف الأصلي لعرض كل البيانات.`,
  'csv.sortColumn': (v) => `ترتيب حسب ${v?.['column'] ?? ''}`,
  'csv.tableRegion': (v) => `معاينة جدول ${v?.['name'] ?? ''}`,
};
