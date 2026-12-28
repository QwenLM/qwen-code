/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { arPlural, plural, ruPlural } from '../utils/plural.js';

export const MESSAGE_DELETION_MESSAGES_EN: Record<
  string,
  string | ((vars?: Record<string, string | number>) => string)
> = {
  'messageDelete.commandFailed': 'Command failed.',
  'messageDelete.entry': 'Delete messages',
  'messageDelete.selected': (vars) =>
    `${plural(vars?.['count'], 'group')} selected`,
  'messageDelete.delete': 'Delete selected',
  'messageDelete.confirm': 'Delete permanently',
  'messageDelete.confirmTitle': (vars) =>
    `Delete ${plural(vars?.['count'], 'message group')}?`,
  'messageDelete.confirmDescription':
    'This permanently deletes the selected original messages from history. Existing summaries, command effects and project files are preserved. Information already included in a summary may still influence future replies.',
  'messageDelete.selectGroup': 'Select message group',
  'messageDelete.processing': 'Processing…',
  'messageDelete.failed':
    'Unable to delete messages. Please reload and try again.',
  'messageDelete.unsupported':
    'Deleting saved messages is not supported for this session.',
  'messageDelete.conflict':
    'Session history changed. Select the messages again before deleting.',
  'messageDelete.reopenRequired':
    'Messages were deleted. Reopen this session before sending another message.',
  'messageDelete.busy':
    'The session is processing a turn. Try again when it finishes.',
  'messageDelete.invalidHistory':
    'This history lacks reliable identities needed to safely delete the selected messages.',
  'messageDelete.unavailable':
    'This message cannot be safely matched to its saved history. Please reload and try again.',
  'messageDelete.reloadFailed':
    'Messages were deleted, but history could not be reloaded. Reload the session to refresh the remaining messages.',
};
export const MESSAGE_DELETION_MESSAGES_JA: Record<
  string,
  string | ((vars?: Record<string, string | number>) => string)
> = {
  'messageDelete.commandFailed': 'コマンドが失敗しました。',
  'messageDelete.entry': 'メッセージを削除',
  'messageDelete.selected': (vars) =>
    `${`${vars?.['count'] ?? 0} グループ`} 選択中`,
  'messageDelete.delete': '選択項目を削除',
  'messageDelete.confirm': '完全に削除',
  'messageDelete.confirmTitle': (vars) =>
    `削除 ${`${vars?.['count'] ?? 0} メッセージグループ`}?`,
  'messageDelete.confirmDescription':
    '選択した元のメッセージを履歴から完全に削除します。既存の要約、コマンドの実行結果、プロジェクトファイルは保持されます。すでに要約に含まれている情報は、今後の返信に影響する可能性があります。',
  'messageDelete.selectGroup': 'メッセージグループを選択',
  'messageDelete.processing': '処理中…',
  'messageDelete.failed':
    'メッセージを削除できません。再読み込みしてもう一度お試しください。',
  'messageDelete.unsupported':
    'このセッションでは保存されたメッセージの削除はサポートされていません。',
  'messageDelete.conflict':
    'セッション履歴が変更されました。削除する前にメッセージを選択し直してください。',
  'messageDelete.reopenRequired':
    'メッセージは削除されました。別のメッセージを送信する前に、このセッションを開き直してください。',
  'messageDelete.busy':
    'セッションはターンを処理中です。完了してから再試行してください。',
  'messageDelete.invalidHistory':
    'この履歴には、選択したメッセージを安全に削除するために必要な信頼できる識別情報がありません。',
  'messageDelete.unavailable':
    'このメッセージを保存された履歴と安全に照合できません。再読み込みしてもう一度お試しください。',
  'messageDelete.reloadFailed':
    'メッセージは削除されましたが、履歴を再読み込みできませんでした。セッションを再読み込みして、残りのメッセージを更新してください。',
};

export const MESSAGE_DELETION_MESSAGES_ZH: Record<
  string,
  string | ((vars?: Record<string, string | number>) => string)
> = {
  'messageDelete.commandFailed': '命令执行失败。',
  'messageDelete.entry': '删除消息',
  'messageDelete.selected': (vars) => `已选 ${vars?.['count'] ?? 0} 组`,
  'messageDelete.delete': '删除所选',
  'messageDelete.confirm': '确认删除',
  'messageDelete.confirmTitle': (vars) =>
    `删除 ${vars?.['count'] ?? 0} 组消息？`,
  'messageDelete.confirmDescription':
    '所选原始消息将从历史中永久删除。已有摘要、命令执行效果和项目文件保持不变。已进入摘要的信息仍可能影响后续回复。',
  'messageDelete.selectGroup': '选择消息组',
  'messageDelete.processing': '处理中…',
  'messageDelete.failed': '无法删除消息，请刷新后重试。',
  'messageDelete.unsupported': '此会话不支持删除已保存的消息。',
  'messageDelete.conflict': '会话历史已变化，请重新选择要删除的消息。',
  'messageDelete.reopenRequired': '消息已删除，请重新打开此会话后再发送消息。',
  'messageDelete.busy': '会话正在处理消息，请结束后重试。',
  'messageDelete.invalidHistory':
    '当前历史缺少安全删除所需的可靠身份信息，无法删除所选消息。',
  'messageDelete.unavailable':
    '无法安全匹配此消息对应的历史记录，请刷新后重试。',
  'messageDelete.reloadFailed':
    '消息已删除，但历史重载失败。请重新加载会话以刷新其余消息。',
};

export const MESSAGE_DELETION_MESSAGES_RU: Record<
  string,
  string | ((vars?: Record<string, string | number>) => string)
> = {
  'messageDelete.commandFailed': 'Команда не выполнена.',
  'messageDelete.entry': 'Удалить сообщения',
  'messageDelete.selected': (vars) =>
    `${vars?.['count'] ?? 0} ${ruPlural(vars?.['count'], 'группа выбрана', 'группы выбраны', 'групп выбрано')}`,
  'messageDelete.delete': 'Удалить выбранное',
  'messageDelete.confirm': 'Удалить безвозвратно',
  'messageDelete.confirmTitle': (vars) =>
    `Удалить ${vars?.['count'] ?? 0} ${ruPlural(vars?.['count'], 'группу сообщений', 'группы сообщений', 'групп сообщений')}?`,
  'messageDelete.confirmDescription':
    'Это безвозвратно удалит выбранные исходные сообщения из истории. Существующие сводки, эффекты команд и файлы проекта сохраняются. Информация, уже попавшая в сводку, может по-прежнему влиять на будущие ответы.',
  'messageDelete.selectGroup': 'Выбрать группу сообщений',
  'messageDelete.processing': 'Обработка…',
  'messageDelete.failed':
    'Не удалось удалить сообщения. Перезагрузите и попробуйте снова.',
  'messageDelete.unsupported':
    'Удаление сохранённых сообщений для этой сессии не поддерживается.',
  'messageDelete.conflict':
    'История сессии изменилась. Снова выберите сообщения перед удалением.',
  'messageDelete.reopenRequired':
    'Сообщения удалены. Откройте эту сессию заново, прежде чем отправлять следующее сообщение.',
  'messageDelete.busy':
    'Сессия обрабатывает ход. Повторите, когда он завершится.',
  'messageDelete.invalidHistory':
    'В этой истории нет надёжных идентификаторов, необходимых для безопасного удаления выбранных сообщений.',
  'messageDelete.unavailable':
    'Это сообщение нельзя безопасно сопоставить с сохранённой историей. Перезагрузите и попробуйте снова.',
  'messageDelete.reloadFailed':
    'Сообщения удалены, но историю не удалось перезагрузить. Перезагрузите сессию, чтобы обновить оставшиеся сообщения.',
};

export const MESSAGE_DELETION_MESSAGES_AR: Record<
  string,
  string | ((vars?: Record<string, string | number>) => string)
> = {
  'messageDelete.commandFailed': 'فشل تنفيذ الأمر.',
  'messageDelete.entry': 'حذف الرسائل',
  'messageDelete.selected': (vars) => {
    const c = vars?.['count'] ?? 0;
    return `تم تحديد ${arPlural(c, '0 مجموعات', 'مجموعة واحدة', 'مجموعتين', `${c} مجموعات`, `${c} مجموعة`, `${c} مجموعة`)}`;
  },
  'messageDelete.delete': 'حذف المحدد',
  'messageDelete.confirm': 'حذف نهائي',
  'messageDelete.confirmTitle': (vars) => {
    const c = vars?.['count'] ?? 0;
    return `حذف ${arPlural(c, '0 مجموعات رسائل', 'مجموعة رسائل واحدة', 'مجموعتي رسائل', `${c} مجموعات رسائل`, `${c} مجموعة رسائل`, `${c} مجموعة رسائل`)}؟`;
  },
  'messageDelete.confirmDescription':
    'يحذف هذا الإجراء الرسائل الأصلية المحددة نهائياً من السجل. وتبقى الملخصات الحالية وتأثيرات الأوامر وملفات المشروع كما هي. قد تستمر المعلومات المضمنة بالفعل في أي ملخص في التأثير على الردود المستقبلية.',
  'messageDelete.selectGroup': 'تحديد مجموعة الرسائل',
  'messageDelete.processing': 'جارٍ المعالجة…',
  'messageDelete.failed':
    'تعذر حذف الرسائل. يُرجى إعادة التحميل والمحاولة مجدداً.',
  'messageDelete.unsupported': 'حذف الرسائل المحفوظة غير مدعوم لهذه الجلسة.',
  'messageDelete.conflict': 'تغيّر سجل الجلسة. أعد تحديد الرسائل قبل الحذف.',
  'messageDelete.reopenRequired':
    'تم حذف الرسائل. أعد فتح هذه الجلسة قبل إرسال رسالة أخرى.',
  'messageDelete.busy': 'تعالج الجلسة دوراً حالياً. حاول مرة أخرى عند انتهائه.',
  'messageDelete.invalidHistory':
    'يفتقر هذا السجل إلى معرّفات موثوقة لازمة لحذف الرسائل المحددة بأمان.',
  'messageDelete.unavailable':
    'تعذرت مطابقة هذه الرسالة بأمان مع سجلها المحفوظ. يُرجى إعادة التحميل والمحاولة مجدداً.',
  'messageDelete.reloadFailed':
    'تم حذف الرسائل، ولكن تعذر إعادة تحميل السجل. أعد تحميل الجلسة لتحديث الرسائل المتبقية.',
};
