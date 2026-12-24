/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n-language';

export interface PrActionTemplatesMessages {
  readonly empty: string;
  readonly addTemplate: string;
  readonly keyLabel: string;
  readonly templateLabel: string;
  readonly templatePlaceholder: string;
  readonly variablesHint: string;
  readonly save: string;
  readonly saving: string;
  readonly cancel: string;
  readonly remove: string;
  readonly confirmRemove: string;
  readonly emptyError: string;
  readonly tooLongError: string;
  readonly invalidKeyError: string;
  readonly allKeysConfigured: string;
  readonly modeSwitchWarning: string;
  readonly modeSwitchConfirm: string;
}

export const prActionTemplatesMessages: Record<
  WebShellLanguage,
  PrActionTemplatesMessages
> = {
  en: {
    empty: 'No custom templates yet. Built-in prompts are active.',
    addTemplate: 'Add template',
    keyLabel: 'Event / role key',
    templateLabel: 'Prompt template',
    templatePlaceholder: 'e.g. Inspect %repo% #%pr% and verify before pushing.',
    variablesHint: 'Variables: %repo% %pr% %url% %event% %sender% %role% %%',
    save: 'Save',
    saving: 'Saving…',
    cancel: 'Cancel',
    remove: 'Remove',
    confirmRemove: 'Confirm remove',
    emptyError: 'Prompt template cannot be empty.',
    tooLongError: 'Prompt template cannot exceed 2000 characters.',
    invalidKeyError: 'Unrecognized PR event or role key.',
    allKeysConfigured: 'All supported keys are already configured.',
    modeSwitchWarning:
      'Adding the first template switches PR watch delivery to template-mapped mode. Events without a matching template will no longer be delivered to role-bound sessions.',
    modeSwitchConfirm: 'Add and switch',
  },
  'zh-CN': {
    empty: '暂未配置自定义模板，当前使用内置默认提示词。',
    addTemplate: '新增模板',
    keyLabel: '事件 / 角色键',
    templateLabel: '提示词模板',
    templatePlaceholder: '例如：检查 %repo% #%pr% 并验证修复后再推送。',
    variablesHint: '可用变量：%repo% %pr% %url% %event% %sender% %role% %%',
    save: '保存',
    saving: '保存中…',
    cancel: '取消',
    remove: '删除',
    confirmRemove: '确认删除',
    emptyError: '提示词模板不能为空。',
    tooLongError: '提示词模板不能超过 2000 个字符。',
    invalidKeyError: '无法识别的 PR 事件或角色键。',
    allKeysConfigured: '所有支持的键均已配置。',
    modeSwitchWarning:
      '新增第一个模板会将 PR 看守投递切换为模板映射模式；没有匹配模板的事件将不再投递给已绑定角色。',
    modeSwitchConfirm: '新增并切换',
  },
  'zh-TW': {
    empty: '尚未設定自訂範本，目前使用內建預設提示詞。',
    addTemplate: '新增範本',
    keyLabel: '事件 / 角色鍵',
    templateLabel: '提示詞範本',
    templatePlaceholder: '例如：檢查 %repo% #%pr% 並驗證修復後再推送。',
    variablesHint: '可用變數：%repo% %pr% %url% %event% %sender% %role% %%',
    save: '儲存',
    saving: '儲存中…',
    cancel: '取消',
    remove: '移除',
    confirmRemove: '確認移除',
    emptyError: '提示詞範本不可為空。',
    tooLongError: '提示詞範本不可超過 2000 個字元。',
    invalidKeyError: '無法識別的 PR 事件或角色鍵。',
    allKeysConfigured: '所有支援的鍵皆已設定。',
    modeSwitchWarning:
      '新增第一個範本會將 PR 看守投遞切換為範本對應模式；沒有符合範本的事件將不再投遞給已綁定角色。',
    modeSwitchConfirm: '新增並切換',
  },
  ru: {
    empty: 'Пользовательские шаблоны не заданы — используются встроенные.',
    addTemplate: 'Добавить шаблон',
    keyLabel: 'Ключ события / роли',
    templateLabel: 'Шаблон промпта',
    templatePlaceholder:
      'Например: проверь %repo% #%pr% и прогони тесты перед push.',
    variablesHint: 'Переменные: %repo% %pr% %url% %event% %sender% %role% %%',
    save: 'Сохранить',
    saving: 'Сохранение…',
    cancel: 'Отмена',
    remove: 'Удалить',
    confirmRemove: 'Подтвердить удаление',
    emptyError: 'Шаблон промпта не может быть пустым.',
    tooLongError: 'Шаблон промпта не может превышать 2000 символов.',
    invalidKeyError: 'Неизвестный ключ события PR или роли.',
    allKeysConfigured: 'Все поддерживаемые ключи уже настроены.',
    modeSwitchWarning:
      'Добавление первого шаблона переключает доставку PR-наблюдения на режим шаблонов. События без подходящего шаблона больше не будут доставляться сессиям с привязанными ролями.',
    modeSwitchConfirm: 'Добавить и переключить',
  },
  ar: {
    empty: 'لا توجد قوالب مخصصة بعد؛ القوالب الافتراضية المدمجة قيد الاستخدام.',
    addTemplate: 'إضافة قالب',
    keyLabel: 'مفتاح الحدث / الدور',
    templateLabel: 'قالب الموجه',
    templatePlaceholder: 'مثال: افحص %repo% #%pr% وتأكد من التحقق قبل الدفع.',
    variablesHint: 'المتغيرات: %repo% %pr% %url% %event% %sender% %role% %%',
    save: 'حفظ',
    saving: 'جارٍ الحفظ…',
    cancel: 'إلغاء',
    remove: 'حذف',
    confirmRemove: 'تأكيد الحذف',
    emptyError: 'لا يمكن أن يكون قالب الموجه فارغاً.',
    tooLongError: 'لا يمكن أن يتجاوز قالب الموجه 2000 حرف.',
    invalidKeyError: 'مفتاح حدث أو دور PR غير معروف.',
    allKeysConfigured: 'تم تكوين جميع المفاتيح المدعومة بالفعل.',
    modeSwitchWarning:
      'تؤدي إضافة القالب الأول إلى تحويل تسليم مراقبة PR إلى وضع القوالب؛ لن تُسلَّم الأحداث التي لا تطابق قالباً إلى الجلسات المرتبطة بالأدوار.',
    modeSwitchConfirm: 'إضافة وتبديل',
  },
  ja: {
    empty:
      'カスタムテンプレートはまだありません。組み込みのプロンプトが使用されています。',
    addTemplate: 'テンプレートを追加',
    keyLabel: 'イベント / ロールキー',
    templateLabel: 'プロンプトテンプレート',
    templatePlaceholder:
      '例: %repo% #%pr% を確認し、プッシュ前に修正を検証する。',
    variablesHint: '変数: %repo% %pr% %url% %event% %sender% %role% %%',
    save: '保存',
    saving: '保存中…',
    cancel: 'キャンセル',
    remove: '削除',
    confirmRemove: '削除を確認',
    emptyError: 'プロンプトテンプレートは空にできません。',
    tooLongError: 'プロンプトテンプレートは 2000 文字を超えられません。',
    invalidKeyError: '認識されない PR イベントまたはロールキーです。',
    allKeysConfigured: 'サポートされるすべてのキーが設定済みです。',
    modeSwitchWarning:
      '最初のテンプレートを追加すると、PR ウォッチの配信がテンプレートマッピングモードに切り替わります。一致するテンプレートのないイベントは、ロールが紐付けられたセッションに配信されなくなります。',
    modeSwitchConfirm: '追加して切り替え',
  },
};
