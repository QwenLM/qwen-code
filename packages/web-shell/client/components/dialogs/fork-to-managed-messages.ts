/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const FORK_TO_MANAGED_MESSAGES_EN: Record<string, MessageEntry> = {
  'sidebar.forkToManaged': 'Fork to Managed',
  'forkToManaged.title': 'Fork to Managed session',
  'forkToManaged.description':
    'Create a new Managed session seeded with a concise, redacted context handoff from this Local session.',
  'forkToManaged.readOnlyNoticeTitle': 'Original Local session stays unchanged',
  'forkToManaged.readOnlyNoticeBody':
    'The Local JSONL transcript is read strictly read-only and will not be modified, archived, or deleted.',
  'forkToManaged.loadingPreview': 'Extracting bounded context summary…',
  'forkToManaged.retryPreview': 'Retry',
  'forkToManaged.sourceSessionLabel': 'Source Local session',
  'forkToManaged.targetWorkspaceLabel': 'Target Managed workspace',
  'forkToManaged.targetWorkspacePlaceholder': 'Select a Managed workspace',
  'forkToManaged.matchExactPath': 'Matched by directory path',
  'forkToManaged.matchDisplayName': 'Suggested by workspace name',
  'forkToManaged.matchDefault': 'No exact directory match — default selected',
  'forkToManaged.matchNone':
    'No matching directory — choose a target workspace',
  'forkToManaged.noWorkspaces':
    'No Managed workspace is ready to create sessions. Import or create a Managed workspace first.',
  'forkToManaged.sessionTitleLabel': 'New Managed session title',
  'forkToManaged.sessionTitlePlaceholder':
    'Enter a title for the Managed session',
  'forkToManaged.handoffContextLabel': 'Handoff context preview',
  'forkToManaged.handoffContextHint':
    'Review or edit the summary before creating the Managed session.',
  'forkToManaged.byteCounter': (vars) =>
    `${vars?.used ?? '0 B'} / ${vars?.limit ?? '32 KiB'}`,
  'forkToManaged.byteLimitExceeded': (vars) =>
    `Context exceeds the ${vars?.limit ?? '32 KiB'} serialized limit. Shorten the text before continuing.`,
  'forkToManaged.badgeTruncated': 'Truncated to budget',
  'forkToManaged.badgeWindowed': 'Recent tail window',
  'forkToManaged.badgeMessages': (vars) =>
    `${vars?.included ?? 0} of ${vars?.total ?? 0} messages`,
  'forkToManaged.badgeRedacted': (vars) =>
    `${vars?.count ?? 0} credentials redacted`,
  'forkToManaged.badgeToolOutputsStripped': (vars) =>
    `${vars?.count ?? 0} tool outputs stripped`,
  'forkToManaged.deliveryModeLabel': 'How to start the Managed session',
  'forkToManaged.deliveryModeDraftTitle':
    'Open as composer draft (recommended)',
  'forkToManaged.deliveryModeDraftDesc':
    'Creates a clean Managed session and places the handoff summary into its input box so you can review or add instructions before sending.',
  'forkToManaged.deliveryModeSubmitTitle': 'Create and send immediately',
  'forkToManaged.deliveryModeSubmitDesc':
    'Creates the Managed session and submits the handoff summary as its first turn right away.',
  'forkToManaged.cancel': 'Cancel',
  'forkToManaged.confirmDraft': 'Fork & open draft',
  'forkToManaged.confirmSubmit': 'Fork & send',
  'forkToManaged.forking': 'Creating Managed session…',
  'forkToManaged.errorPreviewFailed':
    'Could not load fork preview for this Local session.',
  'forkToManaged.errorSubmitFailed': 'Could not create the Managed session.',
  'forkToManaged.errorUntrustedWorkspace':
    'This Local workspace is untrusted and cannot be forked to Managed.',
  'forkToManaged.errorSessionNotFound':
    'The Local session transcript could not be found in this workspace.',
  'forkToManaged.errorInvalidSource':
    'The Local session transcript is not a regular readable file.',
  'forkToManaged.errorTargetUnavailable':
    'The selected Managed workspace cannot accept new sessions right now.',
  'forkToManaged.errorIdempotencyConflict':
    'A fork request with different parameters already used this submission key. Review your edits and try again.',
  'forkToManaged.errorManagedUnavailable':
    'The local Managed service is currently unavailable.',
};
export const FORK_TO_MANAGED_MESSAGES_JA: Record<string, MessageEntry> = {
  'sidebar.forkToManaged': 'Managed にフォーク',
  'forkToManaged.title': 'Managed セッションにフォーク',
  'forkToManaged.description':
    'この Local セッションのコンテキストを簡潔にまとめ、機密情報を伏せた引き継ぎをもとに、新しい Managed セッションを作成します。',
  'forkToManaged.readOnlyNoticeTitle': '元のローカルセッションは変更されません',
  'forkToManaged.readOnlyNoticeBody':
    'ローカル JSONL トランスクリプトは厳密に読み取り専用で、変更・アーカイブ・削除はされません。',
  'forkToManaged.loadingPreview': '限定コンテキストの要約を抽出中…',
  'forkToManaged.retryPreview': '再試行',
  'forkToManaged.sourceSessionLabel': 'ソース ローカルセッション',
  'forkToManaged.targetWorkspaceLabel': '対象の Managed ワークスペース',
  'forkToManaged.targetWorkspacePlaceholder': 'マネージドワークスペースを選択',
  'forkToManaged.matchExactPath': 'ディレクトリパスによる一致',
  'forkToManaged.matchDisplayName': 'ワークスペース名による提案',
  'forkToManaged.matchDefault':
    '完全に一致するディレクトリがありません — デフォルトを選択しました',
  'forkToManaged.matchNone':
    '一致するディレクトリがありません — 対象のワークスペースを選択してください',
  'forkToManaged.noWorkspaces':
    'セッションを作成できる Managed ワークスペースがありません。まず Managed ワークスペースをインポートまたは作成してください。',
  'forkToManaged.sessionTitleLabel': '新しいManagedセッションのタイトル',
  'forkToManaged.sessionTitlePlaceholder':
    'Managed セッションのタイトルを入力してください',
  'forkToManaged.handoffContextLabel': '引き継ぎコンテキストのプレビュー',
  'forkToManaged.handoffContextHint':
    'マネージドセッションを作成する前に、要約を確認または編集してください。',
  'forkToManaged.byteCounter': (vars) =>
    `使用 ${vars?.used ?? '0 B'} / 上限 ${vars?.limit ?? '32 KiB'}`,
  'forkToManaged.byteLimitExceeded': (vars) =>
    `コンテキストがシリアライズ上限 ${vars?.limit ?? '32 KiB'} を超えています。続行する前にテキストを短くしてください。`,
  'forkToManaged.badgeTruncated': '割り当て上限に切り詰めました',
  'forkToManaged.badgeWindowed': '最近のテールウィンドウ',
  'forkToManaged.badgeMessages': (vars) =>
    `${vars?.included ?? 0} / ${vars?.total ?? 0} 件のメッセージ`,
  'forkToManaged.badgeRedacted': (vars) =>
    `${vars?.count ?? 0} 件の認証情報をマスキングしました`,
  'forkToManaged.badgeToolOutputsStripped': (vars) =>
    `${vars?.count ?? 0} 件のツール出力を除去`,
  'forkToManaged.deliveryModeLabel': 'Managed セッションの開始方法',
  'forkToManaged.deliveryModeDraftTitle': '入力欄に下書きとして開く（推奨）',
  'forkToManaged.deliveryModeDraftDesc':
    'クリーンな Managed セッションを作成し、引き継ぎサマリーを入力欄に配置します。送信前に内容を確認したり、指示を追加したりできます。',
  'forkToManaged.deliveryModeSubmitTitle': '作成してすぐに送信',
  'forkToManaged.deliveryModeSubmitDesc':
    'Managed セッションを作成し、引き継ぎサマリーを最初のターンとしてすぐに送信します。',
  'forkToManaged.cancel': 'キャンセル',
  'forkToManaged.confirmDraft': 'フォークして下書きを開く',
  'forkToManaged.confirmSubmit': 'フォークして送信',
  'forkToManaged.forking': 'Managed セッションを作成中…',
  'forkToManaged.errorPreviewFailed':
    'この Local セッションのフォークプレビューを読み込めませんでした。',
  'forkToManaged.errorSubmitFailed':
    'Managed セッションを作成できませんでした。',
  'forkToManaged.errorUntrustedWorkspace':
    'このローカルワークスペースは信頼されていないため、マネージドにフォークできません。',
  'forkToManaged.errorSessionNotFound':
    'このワークスペースにローカルセッションのトランスクリプトが見つかりませんでした。',
  'forkToManaged.errorInvalidSource':
    'ローカルセッションのトランスクリプトは読み取り可能な通常ファイルではありません。',
  'forkToManaged.errorTargetUnavailable':
    '選択した Managed ワークスペースは、現在新しいセッションを受け付けられません。',
  'forkToManaged.errorIdempotencyConflict':
    'この送信キーは、異なるパラメーターのフォーク要求で既に使用されています。編集内容を確認して再試行してください。',
  'forkToManaged.errorManagedUnavailable':
    'ローカルの Managed サービスは現在利用できません。',
};

export const FORK_TO_MANAGED_MESSAGES_ZH: Record<string, MessageEntry> = {
  'sidebar.forkToManaged': 'Fork 到托管会话',
  'forkToManaged.title': 'Fork 到托管会话',
  'forkToManaged.description':
    '从当前本地会话安全提取精简脱敏的上下文摘要，并创建一条新的托管（Managed）会话继续工作。',
  'forkToManaged.readOnlyNoticeTitle': '原本地会话保持只读不变',
  'forkToManaged.readOnlyNoticeBody':
    '本地 JSONL 转录仅以只读方式提取摘要，不会被修改、归档或删除。',
  'forkToManaged.loadingPreview': '正在提取有界上下文摘要…',
  'forkToManaged.retryPreview': '重试',
  'forkToManaged.sourceSessionLabel': '源本地会话',
  'forkToManaged.targetWorkspaceLabel': '目标托管工作区',
  'forkToManaged.targetWorkspacePlaceholder': '请选择目标托管工作区',
  'forkToManaged.matchExactPath': '已按目录路径匹配',
  'forkToManaged.matchDisplayName': '已按工作区名称推荐',
  'forkToManaged.matchDefault': '未找到同目录托管工作区，已预选默认工作区',
  'forkToManaged.matchNone': '未匹配到同目录工作区，请手动选择目标工作区',
  'forkToManaged.noWorkspaces':
    '当前没有可创建会话的托管工作区，请先在托管模式中导入或创建一个工作区。',
  'forkToManaged.sessionTitleLabel': '新托管会话标题',
  'forkToManaged.sessionTitlePlaceholder': '请输入新托管会话的标题',
  'forkToManaged.handoffContextLabel': '待带入的精简上下文预览',
  'forkToManaged.handoffContextHint':
    '可在创建托管会话前审阅或微调上下文摘要。',
  'forkToManaged.byteCounter': (vars) =>
    `已用 ${vars?.used ?? '0 B'} / 上限 ${vars?.limit ?? '32 KiB'}`,
  'forkToManaged.byteLimitExceeded': (vars) =>
    `上下文内容超过 ${vars?.limit ?? '32 KiB'} 序列化字节上限，请精简后再继续。`,
  'forkToManaged.badgeTruncated': '已按预算截断',
  'forkToManaged.badgeWindowed': '已取近期尾部窗口',
  'forkToManaged.badgeMessages': (vars) =>
    `已包含 ${vars?.included ?? 0} / ${vars?.total ?? 0} 条消息`,
  'forkToManaged.badgeRedacted': (vars) => `已脱敏 ${vars?.count ?? 0} 处凭据`,
  'forkToManaged.badgeToolOutputsStripped': (vars) =>
    `已剥离 ${vars?.count ?? 0} 条工具输出`,
  'forkToManaged.deliveryModeLabel': '启动新托管会话的方式',
  'forkToManaged.deliveryModeDraftTitle': '作为草稿打开（推荐）',
  'forkToManaged.deliveryModeDraftDesc':
    '创建干净的托管会话并将上下文摘要填入输入框，便于您先审阅或补充具体指令再发送。',
  'forkToManaged.deliveryModeSubmitTitle': '创建并立即发送',
  'forkToManaged.deliveryModeSubmitDesc':
    '创建托管会话并立即将上下文摘要作为首条消息提交给托管 Agent。',
  'forkToManaged.cancel': '取消',
  'forkToManaged.confirmDraft': 'Fork 并打开草稿',
  'forkToManaged.confirmSubmit': 'Fork 并立即发送',
  'forkToManaged.forking': '正在创建托管会话…',
  'forkToManaged.errorPreviewFailed': '无法加载该本地会话的 Fork 预览。',
  'forkToManaged.errorSubmitFailed': '创建托管会话失败。',
  'forkToManaged.errorUntrustedWorkspace':
    '该本地工作区尚未受信任，无法 Fork 到托管会话。',
  'forkToManaged.errorSessionNotFound':
    '在所选工作区中未找到该本地会话的转录文件。',
  'forkToManaged.errorInvalidSource':
    '源本地会话转录不是可安全读取的常规文件。',
  'forkToManaged.errorTargetUnavailable': '所选托管工作区当前无法创建新会话。',
  'forkToManaged.errorIdempotencyConflict':
    '该提交幂等键已被不同参数使用，请确认修改后重试。',
  'forkToManaged.errorManagedUnavailable':
    '本地托管服务当前不可用，请检查服务状态后重试。',
};

export const FORK_TO_MANAGED_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'sidebar.forkToManaged': 'Fork 到託管工作階段',
  'forkToManaged.title': 'Fork 到託管工作階段',
  'forkToManaged.description':
    '從目前本地工作階段安全提取精簡且去敏的上下文摘要，並建立新的託管（Managed）工作階段繼續工作。',
  'forkToManaged.readOnlyNoticeTitle': '原本地工作階段保持唯讀不變',
  'forkToManaged.readOnlyNoticeBody':
    '本地 JSONL 轉錄僅以唯讀方式提取摘要，不會被修改、封存或刪除。',
  'forkToManaged.loadingPreview': '正在提取有界上下文摘要…',
  'forkToManaged.retryPreview': '重試',
  'forkToManaged.sourceSessionLabel': '來源本地工作階段',
  'forkToManaged.targetWorkspaceLabel': '目標託管工作區',
  'forkToManaged.targetWorkspacePlaceholder': '請選擇目標託管工作區',
  'forkToManaged.matchExactPath': '已依目錄路徑配對',
  'forkToManaged.matchDisplayName': '已依工作區名稱建議',
  'forkToManaged.matchDefault': '找不到同目錄託管工作區，已預選預設工作區',
  'forkToManaged.matchNone': '未配對到同目錄工作區，請手動選擇目標工作區',
  'forkToManaged.noWorkspaces':
    '目前沒有可建立工作階段的託管工作區，請先在託管模式匯入或建立工作區。',
  'forkToManaged.sessionTitleLabel': '新託管工作階段標題',
  'forkToManaged.sessionTitlePlaceholder': '請輸入新託管工作階段的標題',
  'forkToManaged.handoffContextLabel': '待帶入的精簡上下文預覽',
  'forkToManaged.handoffContextHint':
    '可在建立託管工作階段前檢視或微調上下文摘要。',
  'forkToManaged.byteCounter': (vars) =>
    `已使用 ${vars?.used ?? '0 B'} ／ 上限 ${vars?.limit ?? '32 KiB'}`,
  'forkToManaged.byteLimitExceeded': (vars) =>
    `上下文內容超過 ${vars?.limit ?? '32 KiB'} 序列化位元組上限，請精簡後再繼續。`,
  'forkToManaged.badgeTruncated': '已依預算截斷',
  'forkToManaged.badgeWindowed': '已取近期尾端視窗',
  'forkToManaged.badgeMessages': (vars) =>
    `已包含 ${vars?.included ?? 0} / ${vars?.total ?? 0} 則訊息`,
  'forkToManaged.badgeRedacted': (vars) => `已去敏 ${vars?.count ?? 0} 處憑證`,
  'forkToManaged.badgeToolOutputsStripped': (vars) =>
    `已移除 ${vars?.count ?? 0} 筆工具輸出`,
  'forkToManaged.deliveryModeLabel': '啟動新託管工作階段的方式',
  'forkToManaged.deliveryModeDraftTitle': '以草稿開啟（建議）',
  'forkToManaged.deliveryModeDraftDesc':
    '建立乾淨的託管工作階段並將上下文摘要填入輸入框，方便您先檢視或補充指令再送出。',
  'forkToManaged.deliveryModeSubmitTitle': '建立並立即送出',
  'forkToManaged.deliveryModeSubmitDesc':
    '建立託管工作階段並立即將上下文摘要作為首則訊息送交託管 Agent。',
  'forkToManaged.cancel': '取消',
  'forkToManaged.confirmDraft': 'Fork 並開啟草稿',
  'forkToManaged.confirmSubmit': 'Fork 並立即送出',
  'forkToManaged.forking': '正在建立託管工作階段…',
  'forkToManaged.errorPreviewFailed': '無法載入此本地工作階段的 Fork 預覽。',
  'forkToManaged.errorSubmitFailed': '建立託管工作階段失敗。',
  'forkToManaged.errorUntrustedWorkspace':
    '此本地工作區尚未受信任，無法 Fork 到託管工作階段。',
  'forkToManaged.errorSessionNotFound':
    '在所選工作區中找不到該本地工作階段的轉錄檔案。',
  'forkToManaged.errorInvalidSource':
    '來源本地工作階段轉錄不是可安全讀取的一般檔案。',
  'forkToManaged.errorTargetUnavailable':
    '所選託管工作區目前無法建立新工作階段。',
  'forkToManaged.errorIdempotencyConflict':
    '此提交冪等金鑰已被不同參數使用，請確認修改後重試。',
  'forkToManaged.errorManagedUnavailable':
    '本地託管服務目前無法使用，請確認服務狀態後重試。',
};

export const FORK_TO_MANAGED_MESSAGES_RU: Record<string, MessageEntry> = {
  'sidebar.forkToManaged': 'Форкнуть в Managed',
  'forkToManaged.title': 'Форк в Managed-сессию',
  'forkToManaged.description':
    'Создайте новую Managed-сессию с компактной очищенной сводкой контекста из этой локальной сессии.',
  'forkToManaged.readOnlyNoticeTitle':
    'Исходная локальная сессия не изменяется',
  'forkToManaged.readOnlyNoticeBody':
    'Локальный JSONL-файл читается строго в режиме только для чтения и не будет изменён, архивирован или удалён.',
  'forkToManaged.loadingPreview': 'Извлечение ограниченной сводки контекста…',
  'forkToManaged.retryPreview': 'Повторить',
  'forkToManaged.sourceSessionLabel': 'Исходная локальная сессия',
  'forkToManaged.targetWorkspaceLabel': 'Целевое Managed-пространство',
  'forkToManaged.targetWorkspacePlaceholder': 'Выберите Managed-пространство',
  'forkToManaged.matchExactPath': 'Совпадение по пути каталога',
  'forkToManaged.matchDisplayName': 'Рекомендовано по имени пространства',
  'forkToManaged.matchDefault':
    'Точного совпадения пути нет — выбрано пространство по умолчанию',
  'forkToManaged.matchNone':
    'Совпадающий каталог не найден — выберите пространство вручную',
  'forkToManaged.noWorkspaces':
    'Нет доступных Managed-пространств для создания сессии. Сначала импортируйте или создайте пространство.',
  'forkToManaged.sessionTitleLabel': 'Название новой Managed-сессии',
  'forkToManaged.sessionTitlePlaceholder': 'Введите название Managed-сессии',
  'forkToManaged.handoffContextLabel': 'Предпросмотр передаваемого контекста',
  'forkToManaged.handoffContextHint':
    'Проверьте или отредактируйте сводку перед созданием Managed-сессии.',
  'forkToManaged.byteCounter': (vars) =>
    `Использовано ${vars?.used ?? '0 B'} из ${vars?.limit ?? '32 KiB'}`,
  'forkToManaged.byteLimitExceeded': (vars) =>
    `Контекст превышает сериализованный лимит ${vars?.limit ?? '32 KiB'}. Сократите текст перед продолжением.`,
  'forkToManaged.badgeTruncated': 'Усечено по лимиту',
  'forkToManaged.badgeWindowed': 'Недавний хвост истории',
  'forkToManaged.badgeMessages': (vars) =>
    `${vars?.included ?? 0} из ${vars?.total ?? 0} сообщений`,
  'forkToManaged.badgeRedacted': (vars) =>
    `Скрыто учётных данных: ${vars?.count ?? 0}`,
  'forkToManaged.badgeToolOutputsStripped': (vars) =>
    `Исключено выводов инструментов: ${vars?.count ?? 0}`,
  'forkToManaged.deliveryModeLabel': 'Способ запуска Managed-сессии',
  'forkToManaged.deliveryModeDraftTitle':
    'Открыть как черновик (рекомендуется)',
  'forkToManaged.deliveryModeDraftDesc':
    'Создаёт чистую Managed-сессию и помещает сводку в поле ввода, чтобы вы могли проверить или дополнить её перед отправкой.',
  'forkToManaged.deliveryModeSubmitTitle': 'Создать и отправить сразу',
  'forkToManaged.deliveryModeSubmitDesc':
    'Создаёт Managed-сессию и немедленно отправляет сводку контекста первым сообщением.',
  'forkToManaged.cancel': 'Отмена',
  'forkToManaged.confirmDraft': 'Форкнуть и открыть черновик',
  'forkToManaged.confirmSubmit': 'Форкнуть и отправить',
  'forkToManaged.forking': 'Создание Managed-сессии…',
  'forkToManaged.errorPreviewFailed':
    'Не удалось загрузить предпросмотр форка для этой локальной сессии.',
  'forkToManaged.errorSubmitFailed': 'Не удалось создать Managed-сессию.',
  'forkToManaged.errorUntrustedWorkspace':
    'Локальное рабочее пространство не является доверенным и не может быть форкнуто в Managed.',
  'forkToManaged.errorSessionNotFound':
    'Файл транскрипта локальной сессии не найден в выбранном пространстве.',
  'forkToManaged.errorInvalidSource':
    'Транскрипт локальной сессии не является обычным читаемым файлом.',
  'forkToManaged.errorTargetUnavailable':
    'Выбранное Managed-пространство сейчас не может создавать новые сессии.',
  'forkToManaged.errorIdempotencyConflict':
    'Этот ключ идемпотентности уже использован с другими параметрами. Проверьте изменения и повторите.',
  'forkToManaged.errorManagedUnavailable':
    'Локальный сервис Managed сейчас недоступен.',
};

export const FORK_TO_MANAGED_MESSAGES_AR: Record<string, MessageEntry> = {
  'sidebar.forkToManaged': 'التفريع إلى جلسة مُدارة',
  'forkToManaged.title': 'التفريع إلى جلسة مُدارة',
  'forkToManaged.description':
    'إنشاء جلسة مُدارة جديدة مزوّدة بملخص سياق مختصر ومنقّح من هذه الجلسة المحلية.',
  'forkToManaged.readOnlyNoticeTitle': 'تبقى الجلسة المحلية الأصلية دون تغيير',
  'forkToManaged.readOnlyNoticeBody':
    'تتم قراءة سجل JSONL المحلي للعرض فقط ولن يتم تعديله أو أرشفته أو حذفه.',
  'forkToManaged.loadingPreview': 'جارٍ استخراج ملخص السياق المحدود…',
  'forkToManaged.retryPreview': 'إعادة المحاولة',
  'forkToManaged.sourceSessionLabel': 'الجلسة المحلية المصدر',
  'forkToManaged.targetWorkspaceLabel': 'مساحة العمل المُدارة المستهدفة',
  'forkToManaged.targetWorkspacePlaceholder': 'اختر مساحة عمل مُدارة',
  'forkToManaged.matchExactPath': 'مطابقة حسب مسار المجلد',
  'forkToManaged.matchDisplayName': 'مقترح حسب اسم مساحة العمل',
  'forkToManaged.matchDefault':
    'لا يوجد مجلد مطابق — تم اختيار المساحة الافتراضية',
  'forkToManaged.matchNone':
    'لا يوجد مجلد مطابق — اختر مساحة العمل المستهدفة يدويًا',
  'forkToManaged.noWorkspaces':
    'لا توجد مساحة عمل مُدارة جاهزة لإنشاء الجلسات. استورد أو أنشئ مساحة عمل مُدارة أولًا.',
  'forkToManaged.sessionTitleLabel': 'عنوان الجلسة المُدارة الجديدة',
  'forkToManaged.sessionTitlePlaceholder': 'أدخل عنوانًا للجلسة المُدارة',
  'forkToManaged.handoffContextLabel': 'معاينة سياق التسليم',
  'forkToManaged.handoffContextHint':
    'راجع الملخص أو عدّله قبل إنشاء الجلسة المُدارة.',
  'forkToManaged.byteCounter': (vars) =>
    `المستخدم ${vars?.used ?? '0 B'} من ${vars?.limit ?? '32 KiB'}`,
  'forkToManaged.byteLimitExceeded': (vars) =>
    `يتجاوز السياق الحد التسلسلي البالغ ${vars?.limit ?? '32 KiB'}. اختصر النص قبل المتابعة.`,
  'forkToManaged.badgeTruncated': 'تم الاقتطاع ضمن الميزانية',
  'forkToManaged.badgeWindowed': 'نافذة الرسائل الأخيرة',
  'forkToManaged.badgeMessages': (vars) =>
    `${vars?.included ?? 0} من ${vars?.total ?? 0} رسالة`,
  'forkToManaged.badgeRedacted': (vars) =>
    `تم حجب ${vars?.count ?? 0} من بيانات الاعتماد`,
  'forkToManaged.badgeToolOutputsStripped': (vars) =>
    `تمت إزالة ${vars?.count ?? 0} من مخرجات الأدوات`,
  'forkToManaged.deliveryModeLabel': 'طريقة بدء الجلسة المُدارة',
  'forkToManaged.deliveryModeDraftTitle': 'فتح كمسودة في المحرر (موصى به)',
  'forkToManaged.deliveryModeDraftDesc':
    'ينشئ جلسة مُدارة جديدة ويضع ملخص السياق في مربع الإدخال لتراجعه أو تضيف تعليماتك قبل الإرسال.',
  'forkToManaged.deliveryModeSubmitTitle': 'إنشاء وإرسال فورًا',
  'forkToManaged.deliveryModeSubmitDesc':
    'ينشئ الجلسة المُدارة ويرسل ملخص السياق فورًا كأول دورة محادثة.',
  'forkToManaged.cancel': 'إلغاء',
  'forkToManaged.confirmDraft': 'تفريع وفتح المسودة',
  'forkToManaged.confirmSubmit': 'تفريع وإرسال',
  'forkToManaged.forking': 'جارٍ إنشاء الجلسة المُدارة…',
  'forkToManaged.errorPreviewFailed':
    'تعذر تحميل معاينة التفريع لهذه الجلسة المحلية.',
  'forkToManaged.errorSubmitFailed': 'تعذر إنشاء الجلسة المُدارة.',
  'forkToManaged.errorUntrustedWorkspace':
    'مساحة العمل المحلية غير موثوقة ولا يمكن تفريعها إلى جلسة مُدارة.',
  'forkToManaged.errorSessionNotFound':
    'تعذر العثور على سجل الجلسة المحلية في مساحة العمل المحددة.',
  'forkToManaged.errorInvalidSource':
    'سجل الجلسة المحلية ليس ملفًا عاديًا صالحًا للقراءة.',
  'forkToManaged.errorTargetUnavailable':
    'مساحة العمل المُدارة المحددة لا تقبل جلسات جديدة حاليًا.',
  'forkToManaged.errorIdempotencyConflict':
    'تم استخدام مفتاح عدم التكرار هذا مع معلمات مختلفة. راجع تعديلاتك وحاول مرة أخرى.',
  'forkToManaged.errorManagedUnavailable':
    'خدمة الوكيل المُدار المحلية غير متاحة حاليًا.',
};
