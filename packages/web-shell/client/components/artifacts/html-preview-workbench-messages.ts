/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Messages } from '../../i18n.js';

/**
 * Interactive-only HTML preview workbench strings.
 *
 * Replaced with `html-preview-workbench-messages.transcript-stub.ts` during
 * `--mode transcript` builds so exported HTML documents do not pay for
 * interactive artifact-workbench copy.
 */
export const HTML_PREVIEW_WORKBENCH_MESSAGES_EN: Messages = {
  'artifact.previewDesktop': 'Desktop',
  'artifact.previewTablet': 'Tablet',
  'artifact.previewMobile': 'Mobile',
  'artifact.previewCustom': 'Custom',
  'artifact.previewViewport': 'Preview viewport',
  'artifact.previewWidth': 'Width (px)',
  'artifact.previewHeight': 'Height (px)',
  'artifact.previewScale': 'Scale',
  'artifact.previewFit': 'fit to panel',
  'artifact.previewStatus': (v) =>
    `${v?.viewport ?? ''} · ${v?.dimensions ?? ''} · ${v?.scale ?? 100}%`,
};

export const HTML_PREVIEW_WORKBENCH_MESSAGES_ZH: Messages = {
  'artifact.previewDesktop': '桌面',
  'artifact.previewTablet': '平板',
  'artifact.previewMobile': '手机',
  'artifact.previewCustom': '自定义',
  'artifact.previewViewport': '预览视口',
  'artifact.previewWidth': '宽度（px）',
  'artifact.previewHeight': '高度（px）',
  'artifact.previewScale': '缩放',
  'artifact.previewFit': '适应面板',
  'artifact.previewStatus': (v) =>
    `${v?.viewport ?? ''} · ${v?.dimensions ?? ''} · ${v?.scale ?? 100}%`,
};

export const HTML_PREVIEW_WORKBENCH_MESSAGES_ZH_TW: Messages = {
  'artifact.previewDesktop': '桌面',
  'artifact.previewTablet': '平板',
  'artifact.previewMobile': '手機',
  'artifact.previewCustom': '自訂',
  'artifact.previewViewport': '預覽視口',
  'artifact.previewWidth': '寬度（px）',
  'artifact.previewHeight': '高度（px）',
  'artifact.previewScale': '縮放',
  'artifact.previewFit': '符合面板',
  'artifact.previewStatus': (v) =>
    `${v?.viewport ?? ''} · ${v?.dimensions ?? ''} · ${v?.scale ?? 100}%`,
};

export const HTML_PREVIEW_WORKBENCH_MESSAGES_RU: Messages = {
  'artifact.previewDesktop': 'Компьютер',
  'artifact.previewTablet': 'Планшет',
  'artifact.previewMobile': 'Телефон',
  'artifact.previewCustom': 'Свободный',
  'artifact.previewViewport': 'Область просмотра',
  'artifact.previewWidth': 'Ширина (px)',
  'artifact.previewHeight': 'Высота (px)',
  'artifact.previewScale': 'Масштаб',
  'artifact.previewFit': 'по размеру панели',
  'artifact.previewStatus': (v) =>
    `${v?.viewport ?? ''} · ${v?.dimensions ?? ''} · ${v?.scale ?? 100}%`,
};

export const HTML_PREVIEW_WORKBENCH_MESSAGES_AR: Messages = {
  'artifact.previewDesktop': 'سطح المكتب',
  'artifact.previewTablet': 'جهاز لوحي',
  'artifact.previewMobile': 'هاتف',
  'artifact.previewCustom': 'مخصص',
  'artifact.previewViewport': 'نافذة المعاينة',
  'artifact.previewWidth': 'العرض (بكسل)',
  'artifact.previewHeight': 'الارتفاع (بكسل)',
  'artifact.previewScale': 'المقياس',
  'artifact.previewFit': 'ملاءمة اللوحة',
  'artifact.previewStatus': (v) =>
    `${v?.viewport ?? ''} · ${v?.dimensions ?? ''} · ${v?.scale ?? 100}%`,
};

export const HTML_PREVIEW_WORKBENCH_MESSAGES_JA: Messages = {
  'artifact.previewDesktop': 'デスクトップ',
  'artifact.previewTablet': 'タブレット',
  'artifact.previewMobile': 'モバイル',
  'artifact.previewCustom': 'カスタム',
  'artifact.previewViewport': 'プレビューのビューポート',
  'artifact.previewWidth': '幅 (px)',
  'artifact.previewHeight': '高さ (px)',
  'artifact.previewScale': '倍率',
  'artifact.previewFit': 'パネルに合わせる',
  'artifact.previewStatus': (v) =>
    `${v?.viewport ?? ''} · ${v?.dimensions ?? ''} · ${v?.scale ?? 100}%`,
};
