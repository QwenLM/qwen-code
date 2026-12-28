/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Text for the trusted card frame. The host's locale selects the catalog;
// generated content and messages sent to the session are not translated.
const EN = {
  'title.placeholder': 'Interactive view',
  'view.label': 'Generated interactive content',
  'status.waiting': 'Waiting for the completed view…',
  'status.starting': 'Starting the interactive view…',
  'status.stopped': 'Stopped',
  'status.error': 'The view runtime failed. Use the summary.',
  'stopped.title': 'This view is stopped.',
  'stopped.body': 'Reopen the view to start it again.',
  'notice.superseded':
    'An older update was skipped. Your newer inputs were kept.',
  'notice.outdated': 'The displayed update may still use earlier parameters.',
  'notice.queue':
    'Some interactions were not processed because the queue was full. Wait for the update, then repeat the intended action.',
  'notice.effectDropped':
    'Nothing was copied, downloaded or sent because the values changed. Click again.',
  'notice.effectUnavailable': 'This host does not support this action.',
  'continue.label': 'Continue analysis with current parameters',
  'continue.again': 'Review again after checking the session',
  'continue.tooLarge': 'The current parameters are too large to send.',
  'fix.label': 'Ask the assistant to fix this view',
  'fix.again': 'Ask again after checking the conversation',
  'message.waitingFix': 'Review the message before it is sent.',
  'message.accepted': 'Sent. Follow the reply in the conversation.',
  'message.notSent': 'Not sent.',
  'message.notSentEarlier':
    'Not sent. An earlier message may still be on its way; check the conversation before sending again.',
  'message.expired': 'The review timed out. Nothing was sent.',
  'message.unconfirmed':
    'Could not confirm whether the message was sent. Check the conversation before sending again, so it is not sent twice.',
} as const;

export type MessageKey = keyof typeof EN;

const ZH_CN: Record<MessageKey, string> = {
  'title.placeholder': '交互视图',
  'view.label': '生成的交互内容',
  'status.waiting': '正在等待完整视图…',
  'status.starting': '正在启动交互视图…',
  'status.stopped': '已停止',
  'status.error': '视图运行失败，请参考摘要。',
  'stopped.title': '此视图已停止。',
  'stopped.body': '重新打开视图即可重新开始。',
  'notice.superseded': '已跳过一次较早的更新，保留了你较新的输入。',
  'notice.outdated': '当前显示的结果可能仍基于之前的参数。',
  'notice.queue': '队列已满，部分操作未被处理。请等待更新完成后重新操作。',
  'notice.effectDropped': '值已经变化，所以没有复制、下载或发送。请再点一次。',
  'notice.effectUnavailable': '此宿主不支持这个操作。',
  'continue.label': '用当前参数继续分析',
  'continue.again': '确认会话状态后重新审阅',
  'continue.tooLarge': '当前参数太多，无法发送。',
  'fix.label': '请助手修复此视图',
  'fix.again': '查看对话后再次请求',
  'message.waitingFix': '发送前请先审阅消息。',
  'message.accepted': '已发送，请在对话中查看回复。',
  'message.notSent': '未发送。',
  'message.notSentEarlier':
    '未发送。之前的一条消息可能仍在发送中，请先查看对话再发送。',
  'message.expired': '审阅已超时，没有发送任何内容。',
  'message.unconfirmed':
    '无法确认消息是否已发送。请先查看对话再重新发送，以免重复。',
};

// Failures the frame itself reports. Errors from the generated document
// (script errors, rejected markup) are shown as written.
const ZH_CN_ERRORS: Record<string, string> = {
  'The interactive host is unavailable. Use the summary.':
    '交互宿主不可用，请参考摘要。',
  'This browser cannot run the view. Use the summary.':
    '此浏览器无法运行该视图，请参考摘要。',
  'This browser cannot display the view.': '此浏览器无法显示该视图。',
  'This card changed unexpectedly. Open a new view.':
    '此卡片发生了意外变化，请打开新的视图。',
  'The generated view returned an invalid update.':
    '生成的视图返回了无效的更新。',
  'The view runtime failed. The summary is still available.':
    '视图运行失败，摘要仍然可用。',
  'The saved view is invalid or unsupported.': '保存的视图无效或不受支持。',
  'The view could not read its current inputs.': '视图无法读取当前输入。',
  'The view runtime could not receive an interaction.':
    '视图运行时无法接收交互。',
  'The view exceeded its execution time limit.': '视图超出了执行时间限制。',
  'The view exceeded its input limit.': '视图超出了输入限制。',
};

export interface Translate {
  (key: MessageKey): string;
  /** The frame's own failures in the host locale; other errors unchanged. */
  error(message: string): string;
}

export function translator(locale: string | undefined): Translate {
  const zh = /^zh(-|$)/i.test(locale ?? '');
  const catalog: Record<MessageKey, string> = zh ? ZH_CN : EN;
  const translate = (key: MessageKey) => catalog[key];
  translate.error = (message: string) =>
    (zh && Object.hasOwn(ZH_CN_ERRORS, message)
      ? ZH_CN_ERRORS[message]
      : undefined) ?? message;
  return translate;
}
