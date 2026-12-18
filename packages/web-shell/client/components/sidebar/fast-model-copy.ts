/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonFastModelDiagnostic,
  DaemonFastModelIssue,
} from '../../daemon/index.js';
import type { WebShellLanguage } from '../../i18n.js';

export interface FastModelCopy {
  readonly stripLabel: string;
  readonly issueDetail: (diagnostic: DaemonFastModelDiagnostic) => string;
}

const ISSUE_REASONS: Record<
  WebShellLanguage,
  Record<DaemonFastModelIssue, string>
> = {
  en: {
    malformed_selector: 'invalid selector format',
    no_active_auth: 'no active model authentication',
    model_not_found: 'model is not configured',
    unsupported_role: 'model does not support text generation',
    endpoint_pin_mismatch: 'pinned endpoint is no longer configured',
    missing_credential: 'missing API key',
  },
  'zh-CN': {
    malformed_selector: '选择器格式无效',
    no_active_auth: '未检测到可用的模型认证',
    model_not_found: '模型未配置',
    unsupported_role: '模型不支持文本生成',
    endpoint_pin_mismatch: '固定端点已失效',
    missing_credential: '缺少 API Key',
  },
  'zh-TW': {
    malformed_selector: '選擇器格式無效',
    no_active_auth: '未偵測到可用的模型驗證',
    model_not_found: '模型未設定',
    unsupported_role: '模型不支援文字產生',
    endpoint_pin_mismatch: '固定端點已失效',
    missing_credential: '缺少 API Key',
  },
  ru: {
    malformed_selector: 'недопустимый формат селектора',
    no_active_auth: 'нет активной аутентификации модели',
    model_not_found: 'модель не настроена',
    unsupported_role: 'модель не поддерживает генерацию текста',
    endpoint_pin_mismatch: 'закреплённая конечная точка больше не настроена',
    missing_credential: 'отсутствует API-ключ',
  },
  ar: {
    malformed_selector: 'تنسيق المحدد غير صالح',
    no_active_auth: 'لا توجد مصادقة نموذج نشطة',
    model_not_found: 'النموذج غير مضبوط',
    unsupported_role: 'النموذج لا يدعم توليد النص',
    endpoint_pin_mismatch: 'نقطة النهاية المثبتة لم تعد مضبوطة',
    missing_credential: 'مفتاح API مفقود',
  },
};

const STRIP_LABEL: Record<WebShellLanguage, string> = {
  en: 'Fast model unavailable',
  'zh-CN': '快速模型不可用',
  'zh-TW': '快速模型無法使用',
  ru: 'Быстрая модель недоступна',
  ar: 'النموذج السريع غير متاح',
};

function formatDetail(
  language: WebShellLanguage,
  diagnostic: DaemonFastModelDiagnostic,
): string {
  const reason = diagnostic.issue
    ? ISSUE_REASONS[language][diagnostic.issue]
    : ISSUE_REASONS[language].malformed_selector;
  const model = diagnostic.model ? ` (${diagnostic.model})` : '';
  switch (language) {
    case 'zh-CN':
      return `快速模型不可用${model}：${reason}。点击打开模型设置。`;
    case 'zh-TW':
      return `快速模型無法使用${model}：${reason}。點選開啟模型設定。`;
    case 'ru':
      return `Быстрая модель недоступна${model}: ${reason}. Откройте настройки модели.`;
    case 'ar':
      return `النموذج السريع غير متاح${model}: ${reason}. افتح إعدادات النموذج.`;
    default:
      return `Fast model unavailable${model}: ${reason}. Open model settings.`;
  }
}

export function getFastModelCopy(language: WebShellLanguage): FastModelCopy {
  return {
    stripLabel: STRIP_LABEL[language],
    issueDetail: (diagnostic) => formatDetail(language, diagnostic),
  };
}
