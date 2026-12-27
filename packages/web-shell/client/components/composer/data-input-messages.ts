import type { WebShellLanguage } from '../../i18n-language';

interface DataInputMessages {
  title: string;
  preview: (rows: number, columns: number) => string;
  table: string;
  text: string;
  fold: string;
  attach: string;
  upload: (limit: string) => string;
  excel: string;
  large: string;
  split: string;
}

export const dataInputMessages: Record<WebShellLanguage, DataInputMessages> = {
  en: {
    title: 'Paste spreadsheet cells',
    preview: (r, c) => `${r} rows × ${c} columns · Preview`,
    table: 'Attach table (.tsv)',
    text: 'Paste as text',
    fold: 'Attach text (.txt)',
    attach:
      'Message: up to 8 MiB per file. Managed: UTF-8 text files only, 8 MiB per encoded message.',
    upload: (limit) =>
      `Workspace: save the file and insert a reference (up to ${limit}).`,
    excel: 'For Excel, paste cells or export UTF-8 CSV/TSV.',
    large: 'Files too large to attach can go in the workspace.',
    split: 'Split files that exceed the limit.',
  },
  'zh-CN': {
    title: '粘贴表格数据',
    preview: (r, c) => `${r} 行 × ${c} 列 · 预览`,
    table: '附加表格 (.tsv)',
    text: '粘贴为文本',
    fold: '附加文本 (.txt)',
    attach:
      '随消息附加：每个文件最多 8 MiB。Managed 仅支持 UTF-8 文本文件，整条消息编码后最多 8 MiB。',
    upload: (limit) =>
      `上传到工作区：保存原文件并插入引用，单文件最多 ${limit}。`,
    excel: 'Excel 可复制单元格粘贴，或导出 UTF-8 CSV/TSV。',
    large: '超出附件上限的文件可上传到工作区。',
    split: '超限文件请先拆分。',
  },
  'zh-TW': {
    title: '貼上表格資料',
    preview: (r, c) => `${r} 列 × ${c} 欄 · 預覽`,
    table: '附加表格 (.tsv)',
    text: '貼上為文字',
    fold: '附加文字 (.txt)',
    attach:
      '隨訊息附加：每個檔案最多 8 MiB。Managed 僅支援 UTF-8 文字檔，整則訊息編碼後最多 8 MiB。',
    upload: (limit) =>
      `上傳到工作區：儲存原始檔案並插入參照，每個檔案最多 ${limit}。`,
    excel: 'Excel 可複製儲存格貼上，或匯出 UTF-8 CSV/TSV。',
    large: '超過附件限制的檔案可上傳到工作區。',
    split: '超過限制的檔案請先分割。',
  },
  ru: {
    title: 'Вставить ячейки',
    preview: (r, c) => `Строк: ${r} × столбцов: ${c} · Просмотр`,
    table: 'Таблица (.tsv)',
    text: 'Вставить текст',
    fold: 'Текст (.txt)',
    attach:
      'В сообщении: до 8 МиБ на файл. Managed: только текстовые файлы UTF-8, до 8 МиБ на всё сообщение после кодирования.',
    upload: (limit) =>
      `Рабочая область: сохранить файл и вставить ссылку (до ${limit}).`,
    excel: 'Для Excel вставьте ячейки или экспортируйте CSV/TSV в UTF-8.',
    large: 'Большие вложения можно загрузить в рабочую область.',
    split: 'Разделите слишком большие файлы.',
  },
  ar: {
    title: 'لصق خلايا الجدول',
    preview: (r, c) => `الصفوف: ${r} × الأعمدة: ${c} · معاينة`,
    table: 'إرفاق جدول (‎.tsv)',
    text: 'لصق كنص',
    fold: 'إرفاق نص (‎.txt)',
    attach:
      'مع الرسالة: حتى 8 MiB لكل ملف. في Managed تُقبل ملفات نصية UTF-8 فقط، بحد 8 MiB للرسالة بعد الترميز.',
    upload: (limit) =>
      `مساحة العمل: حفظ الملف وإدراج مرجع إليه (حتى ${limit}).`,
    excel: 'في Excel، الصق الخلايا أو صدّر CSV/TSV بترميز UTF-8.',
    large: 'يمكن رفع الملفات الأكبر من حد المرفقات إلى مساحة العمل.',
    split: 'قسّم الملفات التي تتجاوز الحد.',
  },
  ja: {
    title: '表のセルを貼り付け',
    preview: (r, c) => `${r} 行 × ${c} 列 · プレビュー`,
    table: '表を添付 (.tsv)',
    text: 'テキストで貼り付け',
    fold: 'テキストを添付 (.txt)',
    attach:
      'メッセージに添付：1 ファイル最大 8 MiB。Managed は UTF-8 テキストファイルのみ、エンコード後のメッセージ全体で最大 8 MiB。',
    upload: (limit) =>
      `ワークスペース：元のファイルを保存し、参照を挿入（最大 ${limit}）。`,
    excel:
      'Excel はセルを貼り付けるか、UTF-8 の CSV/TSV に書き出してください。',
    large: '添付上限を超えるファイルはワークスペースにアップロードできます。',
    split: '上限を超えるファイルは分割してください。',
  },
};
