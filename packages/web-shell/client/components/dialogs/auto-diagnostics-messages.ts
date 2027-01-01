/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const en = {
  title: 'Auto diagnostics',
  unavailable: 'Diagnostics unavailable for this session or version.',
  stage1: 'Fast review',
  stage2: 'Second review',
  mainFallback: 'Timeout fallback',
  hidden: 'Unavailable',
  disabled: 'Disabled',
  closed: 'Circuit closed',
  failure: 'Service failure recorded; circuit still closed',
  cooldown: 'Circuit open · Next attempt possible from',
  eligible: 'Cooldown elapsed; next review can try again',
  probing: 'Retry in progress',
  noHealth: 'Circuit status unavailable for this configuration',
  error: 'Error',
  warning: 'Warning',
  info: 'Note',
  blank_model_override: 'Remove the blank override or specify a model.',
  invalid_model_override: 'Correct the model ID or remove the override.',
  incompatible_model_override: 'Select a text model for classification.',
  unregistered_model_override:
    'Check the model ID and register it in modelProviders.',
  timeout_below_floor: 'Remove the invalid timeout to use the default.',
  timeout_too_high: 'Reduce the timeout to avoid long waits.',
  stage2_timeout_shorter_than_stage1:
    'Give stage 2 at least as much time as stage 1.',
  stage2_thinking_enabled_tight_timeout:
    'Allow at least 15 seconds for stage 2 thinking.',
  stage1_same_as_main_no_fallback:
    'Choose a different fast model to enable timeout fallback.',
  classify_all_shell_allow_conflict:
    'Review broad shell allowances alongside classifyAllShell.',
  conflicting_hints: 'Remove conflicting allow and deny hints.',
  deprecated_deny_hints: 'Move deny hints to softDeny or hardDeny.',
  hint_length_exceeded:
    'Shorten long hints or environment entries to prevent truncation.',
  hint_count_exceeded: 'Reduce the number of hints or environment entries.',
  mcp_arguments_not_forwarded:
    'MCP arguments are hidden. Check explicit tool rules.',
  cross_provider_data_flow:
    'A different endpoint receives review data. Check its privacy policy.',
};

const zh: typeof en = {
  title: 'Auto 健康与配置',
  unavailable: '当前会话或版本无法提供诊断。',
  stage1: '快速初审',
  stage2: '二次复审',
  mainFallback: '超时回退',
  hidden: '不可用',
  disabled: '未启用',
  closed: '未熔断',
  failure: '已记录服务失败，尚未熔断',
  cooldown: '已熔断 · 下次最早可尝试时间：',
  eligible: '冷却已结束，下次审查可重试',
  probing: '正在重试',
  noHealth: '当前配置暂无可用熔断状态',
  error: '错误',
  warning: '警告',
  info: '提示',
  blank_model_override: '删除空的模型覆盖项或指定模型。',
  invalid_model_override: '修正模型 ID 或删除覆盖项。',
  incompatible_model_override: '请选择支持文本分类的模型。',
  unregistered_model_override: '检查模型 ID 并在 modelProviders 中注册。',
  timeout_below_floor: '移除无效超时值以使用默认值。',
  timeout_too_high: '缩短超时时间，避免长时间等待。',
  stage2_timeout_shorter_than_stage1: '复审超时应不短于初审。',
  stage2_thinking_enabled_tight_timeout: '请为复审思考预留至少 15 秒。',
  stage1_same_as_main_no_fallback: '选择与主模型不同的快速模型以启用超时回退。',
  classify_all_shell_allow_conflict:
    '请核对宽泛的 Shell 放行规则与 classifyAllShell。',
  conflicting_hints: '删除互相冲突的允许和拒绝提示。',
  deprecated_deny_hints: '将 deny 提示迁移到 softDeny 或 hardDeny。',
  hint_length_exceeded: '缩短提示或环境条目，避免被截断。',
  hint_count_exceeded: '减少提示或环境条目数量。',
  mcp_arguments_not_forwarded: '未转发 MCP 参数，请核对显式工具规则。',
  cross_provider_data_flow: '审查数据将发往不同端点，请核对隐私政策。',
};

const tw: typeof en = {
  title: 'Auto 健康與設定',
  unavailable: '目前的工作階段或版本無法提供診斷。',
  stage1: '快速初審',
  stage2: '複審',
  mainFallback: '逾時備援',
  hidden: '無法使用',
  disabled: '未啟用',
  closed: '未熔斷',
  failure: '已記錄服務失敗，尚未熔斷',
  cooldown: '已熔斷 · 最早可重試時間：',
  eligible: '冷卻已結束，下次審查可重試',
  probing: '正在重試',
  noHealth: '目前設定暫無熔斷狀態',
  error: '錯誤',
  warning: '警告',
  info: '提示',
  blank_model_override: '移除空白設定或指定模型。',
  invalid_model_override: '修正模型 ID 或移除覆寫設定。',
  incompatible_model_override: '請選擇支援文字分類的模型。',
  unregistered_model_override: '檢查模型 ID 並在 modelProviders 中註冊。',
  timeout_below_floor: '移除無效的逾時設定以使用預設值。',
  timeout_too_high: '縮短逾時時間，避免久候。',
  stage2_timeout_shorter_than_stage1: '複審時間不應短於初審。',
  stage2_thinking_enabled_tight_timeout: '請為複審思考預留至少 15 秒。',
  stage1_same_as_main_no_fallback: '選擇與主模型不同的快速模型以啟用逾時備援。',
  classify_all_shell_allow_conflict:
    '請核對寬鬆的 Shell 放行規則與 classifyAllShell。',
  conflicting_hints: '刪除互相衝突的允許與拒絕提示。',
  deprecated_deny_hints: '將 deny 提示移至 softDeny 或 hardDeny。',
  hint_length_exceeded: '縮短提示或環境項目，避免遭到截斷。',
  hint_count_exceeded: '減少提示或環境項目數量。',
  mcp_arguments_not_forwarded: '未轉送 MCP 參數，請核對工具規則。',
  cross_provider_data_flow: '審查資料將傳至其他端點，請核對隱私權政策。',
};
const ja: typeof en = {
  title: '自動承認の診断',
  unavailable: 'このセッションまたはバージョンでは診断を利用できません。',
  stage1: '高速チェック',
  stage2: '再審査',
  mainFallback: 'タイムアウト時の代替',
  hidden: '利用不可',
  disabled: '無効',
  closed: '遮断なし',
  failure: 'サービス障害を記録しました。まだ遮断されていません',
  cooldown: '遮断中 · 再試行可能になる日時：',
  eligible: '待機終了。次の審査で再試行できます',
  probing: '再試行中',
  noHealth: '現在の設定では遮断状態を確認できません',
  error: 'エラー',
  warning: '警告',
  info: '注記',
  blank_model_override: '空の設定を削除するかモデルを指定してください。',
  invalid_model_override: 'モデル ID を修正するか設定を削除してください。',
  incompatible_model_override:
    'テキスト分類に対応したモデルを選択してください。',
  unregistered_model_override:
    'モデル ID を確認し、modelProviders に登録してください。',
  timeout_below_floor:
    '無効なタイムアウト設定を削除し既定値を使用してください。',
  timeout_too_high: '待ち時間を短くするにはタイムアウトを縮めてください。',
  stage2_timeout_shorter_than_stage1: '再審査の時間を初回以上にしてください。',
  stage2_thinking_enabled_tight_timeout:
    '再審査の思考時間を 15 秒以上確保してください。',
  stage1_same_as_main_no_fallback:
    '代替処理にはメインと異なる高速モデルを選択してください。',
  classify_all_shell_allow_conflict:
    '広範なシェル許可と classifyAllShell を確認してください。',
  conflicting_hints: '競合する許可と拒否のヒントを削除してください。',
  deprecated_deny_hints:
    'deny のヒントを softDeny または hardDeny に移してください。',
  hint_length_exceeded:
    '切り捨てを防ぐためヒントや環境項目を短くしてください。',
  hint_count_exceeded: 'ヒントや環境項目を減らしてください。',
  mcp_arguments_not_forwarded:
    'MCP 引数は転送されません。ツールの規則を確認してください。',
  cross_provider_data_flow:
    '審査データが別のエンドポイントに送られます。プライバシーポリシーを確認してください。',
};
const ru: typeof en = {
  title: 'Диагностика автоодобрения',
  unavailable: 'Диагностика недоступна для этого сеанса или версии.',
  stage1: 'Быстрая проверка',
  stage2: 'Повторная проверка',
  mainFallback: 'Резерв при тайм-ауте',
  hidden: 'Недоступно',
  disabled: 'Отключено',
  closed: 'Блокировки нет',
  failure: 'Сбой сервиса зарегистрирован, блокировки пока нет',
  cooldown: 'Заблокировано · Повтор возможен с',
  eligible: 'Пауза завершена, следующая проверка возможна',
  probing: 'Повторная попытка',
  noHealth: 'Нет данных о блокировке для этой конфигурации',
  error: 'Ошибка',
  warning: 'Предупреждение',
  info: 'Примечание',
  blank_model_override: 'Удалите пустое значение или укажите модель.',
  invalid_model_override: 'Исправьте ID модели или удалите настройку.',
  incompatible_model_override: 'Выберите текстовую модель для классификации.',
  unregistered_model_override:
    'Проверьте ID модели и зарегистрируйте её в modelProviders.',
  timeout_below_floor: 'Удалите неверный тайм-аут для возврата к стандартному.',
  timeout_too_high: 'Сократите тайм-аут, чтобы не ждать слишком долго.',
  stage2_timeout_shorter_than_stage1:
    'Отведите на второй этап не меньше времени, чем на первый.',
  stage2_thinking_enabled_tight_timeout:
    'Выделите минимум 15 секунд на рассуждение на втором этапе.',
  stage1_same_as_main_no_fallback:
    'Для резерва выберите быструю модель, отличную от основной.',
  classify_all_shell_allow_conflict:
    'Проверьте широкие разрешения оболочки и classifyAllShell.',
  conflicting_hints: 'Удалите противоречивые подсказки разрешения и запрета.',
  deprecated_deny_hints: 'Перенесите подсказки deny в softDeny или hardDeny.',
  hint_length_exceeded:
    'Сократите подсказки или записи окружения во избежание обрезки.',
  hint_count_exceeded: 'Уменьшите число подсказок или записей окружения.',
  mcp_arguments_not_forwarded:
    'Аргументы MCP скрыты. Проверьте правила инструментов.',
  cross_provider_data_flow:
    'Данные проверки отправляются на другой адрес. Проверьте политику конфиденциальности.',
};
const ar: typeof en = {
  title: 'تشخيص الموافقة التلقائية',
  unavailable: 'التشخيص غير متاح لهذه الجلسة أو النسخة.',
  stage1: 'فحص سريع',
  stage2: 'مراجعة ثانية',
  mainFallback: 'البديل عند انتهاء المهلة',
  hidden: 'غير متاح',
  disabled: 'معطّل',
  closed: 'الدائرة مغلقة',
  failure: 'سُجل عطل في الخدمة والدائرة ما زالت مغلقة',
  cooldown: 'الدائرة مفتوحة · يمكن إعادة المحاولة بدءًا من',
  eligible: 'انتهى الانتظار ويمكن إعادة المحاولة في المراجعة التالية',
  probing: 'جارٍ إعادة المحاولة',
  noHealth: 'حالة الدائرة غير متاحة لهذا الإعداد',
  error: 'خطأ',
  warning: 'تحذير',
  info: 'ملاحظة',
  blank_model_override: 'احذف القيمة الفارغة أو حدد نموذجًا.',
  invalid_model_override: 'صحح معرّف النموذج أو احذف الإعداد.',
  incompatible_model_override: 'اختر نموذجًا نصيًا للتصنيف.',
  unregistered_model_override: 'تحقق من معرّف النموذج وسجله في modelProviders.',
  timeout_below_floor: 'احذف المهلة غير الصالحة للعودة إلى القيمة الافتراضية.',
  timeout_too_high: 'قلل المهلة لتجنب الانتظار الطويل.',
  stage2_timeout_shorter_than_stage1:
    'امنح المرحلة الثانية وقتًا لا يقل عن الأولى.',
  stage2_thinking_enabled_tight_timeout:
    'خصص 15 ثانية على الأقل للتفكير في المرحلة الثانية.',
  stage1_same_as_main_no_fallback:
    'اختر نموذجًا سريعًا يختلف عن الرئيسي لتفعيل البديل.',
  classify_all_shell_allow_conflict:
    'راجع أذونات الصدفة الواسعة مع classifyAllShell.',
  conflicting_hints: 'احذف تلميحات السماح والمنع المتعارضة.',
  deprecated_deny_hints: 'انقل تلميحات deny إلى softDeny أو hardDeny.',
  hint_length_exceeded: 'اختصر التلميحات أو عناصر البيئة لتجنب الاقتطاع.',
  hint_count_exceeded: 'قلل عدد التلميحات أو عناصر البيئة.',
  mcp_arguments_not_forwarded: 'لم تُمرر وسائط MCP. راجع قواعد الأدوات.',
  cross_provider_data_flow:
    'تُرسل بيانات المراجعة إلى نقطة اتصال أخرى. تحقق من سياسة الخصوصية.',
};

const catalogs = new Map([
  ['zh-CN', zh],
  ['zh-TW', tw],
  ['ja', ja],
  ['ru', ru],
  ['ar', ar],
]);
export const autoDiagnosticsMessages = (language: string) =>
  catalogs.get(language) ?? en;
