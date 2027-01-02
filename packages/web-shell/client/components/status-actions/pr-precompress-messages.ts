/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n-language';

export interface PrPrecompressStripMessages {
  readonly ariaLabel: string;
  readonly compressingContextRatio: (
    percent: number,
    actionLabel: string,
  ) => string;
  readonly compressingModelSwitch: (
    percent: number,
    actionLabel: string,
  ) => string;
  readonly dispatching: (actionLabel: string) => string;
  readonly sendingFallback: (actionLabel: string) => string;
  readonly skippingAndSending: (actionLabel: string) => string;
  readonly cancelling: string;
  readonly skipAndSend: string;
  readonly cancel: string;
}

export const prPrecompressMessages: Record<
  WebShellLanguage,
  PrPrecompressStripMessages
> = {
  en: {
    ariaLabel: 'PR action context pre-compression',
    compressingContextRatio: (percent, actionLabel) =>
      `Context at ${percent}% — compressing before sending: ${actionLabel}`,
    compressingModelSwitch: (percent, actionLabel) =>
      `Model switched (${percent}% context) — compressing before sending: ${actionLabel}`,
    dispatching: (actionLabel) => `Sending after compression: ${actionLabel}`,
    sendingFallback: (actionLabel) => `Sending: ${actionLabel}`,
    skippingAndSending: (actionLabel) =>
      `Skipping compression and sending: ${actionLabel}`,
    cancelling: 'Cancelling…',
    skipAndSend: 'Skip & send now',
    cancel: 'Cancel',
  },
  'zh-CN': {
    ariaLabel: 'PR 操作前置上下文压缩',
    compressingContextRatio: (percent, actionLabel) =>
      `上下文已占 ${percent}%，正在自动压缩；完成后将自动发送：${actionLabel}`,
    compressingModelSwitch: (percent, actionLabel) =>
      `切换模型后上下文占 ${percent}%，正在自动压缩；完成后将自动发送：${actionLabel}`,
    dispatching: (actionLabel) => `压缩完成，正在自动发送：${actionLabel}`,
    sendingFallback: (actionLabel) => `正在发送：${actionLabel}`,
    skippingAndSending: (actionLabel) => `正在跳过压缩并发送：${actionLabel}`,
    cancelling: '正在取消…',
    skipAndSend: '跳过压缩，立即发送',
    cancel: '取消',
  },
  'zh-TW': {
    ariaLabel: 'PR 操作前置上下文壓縮',
    compressingContextRatio: (percent, actionLabel) =>
      `上下文已佔 ${percent}%，正在自動壓縮；完成後將自動送出：${actionLabel}`,
    compressingModelSwitch: (percent, actionLabel) =>
      `切換模型後上下文佔 ${percent}%，正在自動壓縮；完成後將自動送出：${actionLabel}`,
    dispatching: (actionLabel) => `壓縮完成，正在自動送出：${actionLabel}`,
    sendingFallback: (actionLabel) => `正在送出：${actionLabel}`,
    skippingAndSending: (actionLabel) => `正在略過壓縮並送出：${actionLabel}`,
    cancelling: '正在取消…',
    skipAndSend: '略過壓縮，立即送出',
    cancel: '取消',
  },
  ja: {
    ariaLabel: 'PR操作前のコンテキスト圧縮',
    compressingContextRatio: (percent, actionLabel) =>
      `コンテキスト ${percent}% — 圧縮後に自動送信します: ${actionLabel}`,
    compressingModelSwitch: (percent, actionLabel) =>
      `モデル切替後（コンテキスト ${percent}%）— 圧縮後に自動送信します: ${actionLabel}`,
    dispatching: (actionLabel) => `圧縮完了、送信しています: ${actionLabel}`,
    sendingFallback: (actionLabel) => `送信しています: ${actionLabel}`,
    skippingAndSending: (actionLabel) =>
      `圧縮をスキップして送信しています: ${actionLabel}`,
    cancelling: 'キャンセル中…',
    skipAndSend: '圧縮をスキップして送信',
    cancel: 'キャンセル',
  },
  ru: {
    ariaLabel: 'Предварительное сжатие контекста перед PR-действием',
    compressingContextRatio: (percent, actionLabel) =>
      `Контекст заполнен на ${percent}% — сжатие перед отправкой: ${actionLabel}`,
    compressingModelSwitch: (percent, actionLabel) =>
      `После смены модели (${percent}% контекста) — сжатие перед отправкой: ${actionLabel}`,
    dispatching: (actionLabel) => `Отправка после сжатия: ${actionLabel}`,
    sendingFallback: (actionLabel) => `Отправка: ${actionLabel}`,
    skippingAndSending: (actionLabel) =>
      `Пропуск сжатия и отправка: ${actionLabel}`,
    cancelling: 'Отмена…',
    skipAndSend: 'Пропустить и отправить',
    cancel: 'Отмена',
  },
  ar: {
    ariaLabel: 'ضغط السياق تلقائيًا قبل إجراء طلب السحب',
    compressingContextRatio: (percent, actionLabel) =>
      `السياق عند ${percent}% — جارٍ الضغط قبل الإرسال: ${actionLabel}`,
    compressingModelSwitch: (percent, actionLabel) =>
      `بعد تبديل النموذج (${percent}% من السياق) — جارٍ الضغط قبل الإرسال: ${actionLabel}`,
    dispatching: (actionLabel) => `جارٍ الإرسال بعد الضغط: ${actionLabel}`,
    sendingFallback: (actionLabel) => `جارٍ الإرسال: ${actionLabel}`,
    skippingAndSending: (actionLabel) =>
      `جارٍ تخطي الضغط والإرسال: ${actionLabel}`,
    cancelling: 'جارٍ الإلغاء…',
    skipAndSend: 'تخطي الضغط والإرسال الآن',
    cancel: 'إلغاء',
  },
};
