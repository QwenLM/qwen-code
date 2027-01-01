/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { WebShellLanguage } from '../../i18n-language';

export const reportMessages = {
  en: {
    notice:
      'Snapshots are saved on this session’s server. After saving, edits save automatically.',
    paused: 'Editing is paused until this session is ready.',
    title: 'Title',
    up: 'Move up',
    down: 'Move down',
    preview: 'Preview saved version',
    download: 'Download HTML',
    discard: 'Discard unsaved changes?',
    remove: 'Delete report?',
    legacy:
      'This saved draft can’t be opened. Starting a new draft leaves the old one unchanged until you confirm replacement.',
    start: 'Start new draft',
    deleteOld: 'Delete old draft',
    confirmDelete: 'Permanently delete the old draft from the server?',
    replaceNotice:
      'This draft is local. Saving will ask you to replace the old draft.',
    replace:
      'Replace the old server draft with this draft? This cannot be undone.',
    conflict:
      'The server version changed. Your edits are still here. Copy them before reloading.',
    reloadFailed: 'Reload failed. Your edits are still here.',
    reload: 'Reload server version',
    failed: 'Request failed. Check permissions and limits.',
    limit:
      'Check titles and limits: 30 blocks, 4,000 characters per field, 5 MiB total.',
    removeBlock: 'Delete block {block}?',
    headerLimit:
      'Block {block}, column {column} has a header longer than 4,000 characters.',
    textLimit:
      'Block {block} exceeds 4,000 characters. Shorten the text before saving.',
    cellLimit:
      'Block {block}, row {row}, column {column} exceeds 4,000 characters. Remove this block or shorten the source text and add the table again.',
    available: 'Available',
    empty: 'Select text in a reply or add a snapshot from Table analysis.',
  },
  'zh-CN': {
    notice: '快照将保存在此会话所属的服务端。保存后，后续编辑会自动保存。',
    paused: '会话就绪前，编辑已暂停。',
    title: '标题',
    up: '上移',
    down: '下移',
    preview: '预览已保存版本',
    download: '下载 HTML',
    discard: '放弃未保存的更改？',
    remove: '删除报表？',
    legacy: '无法打开旧草稿。可以先起草新报表，确认替换前不会改动旧草稿。',
    start: '新建草稿',
    deleteOld: '删除旧草稿',
    confirmDelete: '确定永久删除服务端的旧草稿？',
    replaceNotice: '新草稿仅在本地编辑。保存时将请你确认是否替换旧草稿。',
    replace: '确定用新草稿替换服务端的旧草稿？此操作无法撤销。',
    conflict: '服务端版本已更新，本地编辑仍保留。请先复制再重新加载。',
    reloadFailed: '重新加载失败，本地编辑仍保留。',
    reload: '重新加载服务端版本',
    failed: '请求失败，请检查权限和容量限制。',
    limit: '请检查标题和限制：最多 30 块，每项 4,000 字，总计 5 MiB。',
    removeBlock: '删除第 {block} 块？',
    headerLimit: '第 {block} 块第 {column} 列的表头超过 4,000 个字符。',
    textLimit: '第 {block} 块超过 4,000 个字符，请缩短文本后再保存。',
    cellLimit:
      '第 {block} 块第 {row} 行第 {column} 列超过 4,000 个字符。请移除此块，如需保留表格，请缩短源文本后重新添加。',
    available: '可用',
    empty: '可在回复中选取文本，或从表格分析添加快照。',
  },
  'zh-TW': {
    notice: '快照將儲存在此工作階段的伺服器。儲存後，後續編輯會自動儲存。',
    paused: '工作階段就緒前，編輯已暫停。',
    title: '標題',
    up: '上移',
    down: '下移',
    preview: '預覽已儲存版本',
    download: '下載 HTML',
    discard: '捨棄未儲存的變更？',
    remove: '刪除報表？',
    legacy: '無法開啟舊草稿。可以先起草新報表，確認取代前不會變更舊草稿。',
    start: '新增草稿',
    deleteOld: '刪除舊草稿',
    confirmDelete: '確定永久刪除伺服器上的舊草稿？',
    replaceNotice: '新草稿僅在本機編輯。儲存時將請你確認是否取代舊草稿。',
    replace: '確定以新草稿取代伺服器上的舊草稿？此操作無法復原。',
    conflict: '伺服器版本已更新，本機編輯仍保留。請先複製再重新載入。',
    reloadFailed: '重新載入失敗，本機編輯仍保留。',
    reload: '重新載入伺服器版本',
    failed: '請求失敗，請檢查權限和容量限制。',
    limit: '請檢查標題和限制：最多 30 塊，每項 4,000 字，總計 5 MiB。',
    available: '可用',
    removeBlock: '刪除第 {block} 個區塊？',
    headerLimit: '第 {block} 個區塊第 {column} 欄的標題超過 4,000 個字元。',
    textLimit: '第 {block} 個區塊超過 4,000 個字元，請縮短文字後再儲存。',
    cellLimit:
      '第 {block} 個區塊第 {row} 列第 {column} 欄超過 4,000 個字元。請移除此區塊，如需保留表格，請縮短原文後重新加入。',
    empty: '在回覆中選取文字，或從表格分析加入快照。',
  },
  ja: {
    notice:
      'スナップショットはセッションのサーバーに保存されます。保存後は自動保存されます。',
    paused: 'このセッションの準備が整うまで編集を一時停止しています。',
    title: 'タイトル',
    up: '上へ',
    down: '下へ',
    preview: '保存版をプレビュー',
    download: 'HTML をダウンロード',
    discard: '未保存の変更を破棄しますか？',
    remove: 'レポートを削除しますか？',
    legacy:
      '古い下書きを開けません。新しい下書きを作成しても、置き換えを確認するまで古い下書きは変更されません。',
    start: '下書きを新規作成',
    deleteOld: '古い下書きを削除',
    confirmDelete: 'サーバーの古い下書きを完全に削除しますか？',
    replaceNotice:
      '新しい下書きはローカルで編集中です。保存時に置き換えの確認が表示されます。',
    replace:
      'サーバーの古い下書きをこの下書きで置き換えますか？元に戻せません。',
    conflict:
      'サーバー版が変更されました。再読み込み前に編集内容をコピーしてください。',
    reloadFailed: '再読み込みに失敗しました。編集内容は残っています。',
    reload: 'サーバー版を再読み込み',
    failed: '権限と上限を確認してください。',
    limit: 'タイトルと上限を確認：30 ブロック、各 4,000 文字、合計 5 MiB。',
    removeBlock: 'ブロック {block} を削除しますか？',
    headerLimit:
      'ブロック {block} の {column} 列目の見出しが 4,000 文字を超えています。',
    textLimit:
      'ブロック {block} が 4,000 文字を超えています。保存する前にテキストを短くしてください。',
    cellLimit:
      'ブロック {block} の {row} 行 {column} 列のセルが 4,000 文字を超えています。このブロックを削除し、必要なら元のテキストを短くして表を追加し直してください。',
    available: '利用可能',
    empty: '返信のテキストを選択するか、表の分析から追加してください。',
  },
  ru: {
    notice:
      'Снимки сохраняются на сервере сеанса. После сохранения правки сохраняются автоматически.',
    paused: 'Редактирование приостановлено, пока сеанс не будет готов.',
    title: 'Заголовок',
    up: 'Выше',
    down: 'Ниже',
    preview: 'Просмотр сохранённой версии',
    download: 'Скачать HTML',
    discard: 'Отменить несохранённые изменения?',
    remove: 'Удалить отчёт?',
    legacy:
      'Не удалось открыть старый черновик. Он останется без изменений, пока вы не подтвердите замену новым.',
    start: 'Новый черновик',
    deleteOld: 'Удалить старый черновик',
    confirmDelete: 'Навсегда удалить старый черновик с сервера?',
    replaceNotice:
      'Черновик пока только на этом устройстве. При сохранении потребуется подтвердить замену.',
    replace:
      'Заменить старый черновик на сервере этим черновиком? Действие необратимо.',
    conflict:
      'Версия на сервере изменилась. Скопируйте свои правки перед перезагрузкой.',
    reloadFailed: 'Не удалось загрузить. Ваши правки всё ещё здесь.',
    reload: 'Загрузить с сервера',
    failed: 'Ошибка запроса. Проверьте права и лимиты.',
    limit:
      'Проверьте заголовки и лимиты: 30 блоков, 4000 символов на поле, всего 5 МиБ.',
    removeBlock: 'Удалить блок {block}?',
    headerLimit:
      'Блок {block}, столбец {column}: заголовок длиннее 4000 символов.',
    textLimit:
      'В блоке {block} больше 4000 символов. Сократите текст перед сохранением.',
    cellLimit:
      'Блок {block}, строка {row}, столбец {column}: более 4000 символов. Удалите блок. Если таблица нужна, сократите исходный текст и добавьте её снова.',
    available: 'Доступно',
    empty: 'Выберите текст ответа или добавьте снимок из анализа таблицы.',
  },
  ar: {
    notice:
      'تُحفظ اللقطات على خادم الجلسة. بعد الحفظ تُحفظ التعديلات تلقائيًا.',
    paused: 'التعديل متوقف مؤقتًا حتى تصبح الجلسة جاهزة.',
    title: 'العنوان',
    up: 'نقل لأعلى',
    down: 'نقل لأسفل',
    preview: 'معاينة النسخة المحفوظة',
    download: 'تنزيل HTML',
    discard: 'تجاهل التغييرات غير المحفوظة؟',
    remove: 'حذف التقرير؟',
    legacy:
      'تعذّر فتح المسودة القديمة. يمكنك بدء مسودة جديدة دون تغيير القديمة حتى تؤكد الاستبدال.',
    start: 'بدء مسودة جديدة',
    deleteOld: 'حذف المسودة القديمة',
    confirmDelete: 'هل تريد حذف المسودة القديمة نهائيًا من الخادم؟',
    replaceNotice:
      'المسودة الجديدة محلية فقط. سيُطلب منك تأكيد الاستبدال عند الحفظ.',
    replace:
      'هل تريد إحلال هذه المسودة محل المسودة القديمة على الخادم؟ لا يمكن التراجع عن ذلك.',
    conflict: 'تغيرت نسخة الخادم. انسخ تعديلاتك قبل إعادة التحميل.',
    reloadFailed: 'فشلت إعادة التحميل. تعديلاتك ما زالت هنا.',
    reload: 'إعادة تحميل نسخة الخادم',
    failed: 'فشل الطلب. تحقق من الأذونات والحدود.',
    limit:
      'تحقق من العناوين والحدود: 30 كتلة، 4000 حرف لكل حقل، 5 MiB إجمالاً.',
    removeBlock: 'هل تريد حذف الكتلة {block}؟',
    headerLimit: 'يتجاوز عنوان العمود {column} في الكتلة {block} حد 4000 حرف.',
    textLimit: 'تتجاوز الكتلة {block} حد 4000 حرف. اختصر النص قبل الحفظ.',
    cellLimit:
      'الكتلة {block}، الصف {row}، العمود {column}: تتجاوز الخلية 4000 حرف. احذف الكتلة، وإذا احتجت إلى الجدول فاختصر النص الأصلي وأضف الجدول مجددًا.',
    available: 'المتاح',
    empty: 'حدد نصًا من الرد أو أضف لقطة من تحليل الجدول.',
  },
} satisfies Record<WebShellLanguage, Record<string, string>>;
